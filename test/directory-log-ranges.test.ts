import assert from "node:assert/strict";
import test from "node:test";
import { createPublicClient, custom, encodeEventTopics, type RpcLog } from "viem";
import { configurationLogPages } from "../packages/community/directory-log-pages.ts";
import { readConfiguration } from "../packages/community/directory-reader.ts";
import { directoryAbi } from "../packages/community/directory-wire.ts";
import { directoryFixture } from "./fixtures/directory-reader.ts";

// A sparse cold scan can exhaust an RPC call budget; catch lost boundary events,
// retries of the same window, outage fan-out, and duplicate/unsorted dense pages.
function provider(f: Awaited<ReturnType<typeof directoryFixture>>,
  respond: (from: bigint, to: bigint, logs: RpcLog[]) => RpcLog[]) {
  const ranges: [bigint, bigint][] = [];
  const topics = encodeEventTopics({ abi: directoryAbi, eventName: "ConfigurationPublished",
    args: { communityId: f.profile.communityId } });
  const client = createPublicClient({ transport: custom({
    async request(input) {
      if (input.method !== "eth_getLogs") return f.client.request(input);
      const filter = input.params[0];
      assert.equal(filter.address, f.profile.directory);
      assert.deepEqual(filter.topics, topics);
      const from = BigInt(filter.fromBlock), to = BigInt(filter.toBlock);
      ranges.push([from, to]);
      return respond(from, to, await f.client.request({ method: "eth_getLogs", params: [filter] }));
    },
  }, { retryCount: 0 }) });
  return { ranges, read: () => readConfiguration(client, f.profile, f.transport),
    async pages(from: bigint, to: bigint) {
      const pages = [];
      for await (const page of configurationLogPages(client, f.profile, from, to)) pages.push(page);
      return pages;
    } };
}

test("sparse directory history authenticates across a long span with one filtered log request", async () => {
  const f = await directoryFixture();
  f.state.head = 25051n;
  await f.extend();
  const p = provider(f, (_from, _to, logs) => logs.reverse());
  assert.equal((await p.read()).configurationRevision, 2);
  assert.deepEqual(p.ranges, [[50n, 25050n]]);
  assert.deepEqual(await p.pages(25051n, 25050n), []);
  assert.equal(p.ranges.length, 1);
});

const spanError = () => Object.assign(new Error("block range is too wide"), { code: -32602 });
const resultError = () => Object.assign(new Error("query returned more than 10000 results"), { code: -32005 });

test("an explicit span or result refusal falls back to disjoint inclusive 10k windows", async () => {
  for (const refusal of [spanError, resultError]) {
    const f = await directoryFixture();
    for (const block of [10049n, 10050n, 20049n, 20050n]) {
      f.state.head = block + 1n;
      await f.extend();
    }
    const p = provider(f, (first, last, logs) => {
      if (last - first >= 10000n) throw refusal();
      return logs.reverse();
    });
    assert.equal((await p.read()).configurationRevision, 5);
    assert.deepEqual(p.ranges, [[50n, 20050n], [50n, 10049n], [10050n, 20049n], [20050n, 20050n]]);
  }
});

test("an explicit result-size refusal in a bounded window splits, stopping at an indivisible block", async () => {
  const f = await directoryFixture();
  const p = provider(f, (first, last, logs) => {
    if (last - first >= 10000n) throw spanError();
    if (last - first >= 5000n) throw resultError();
    return logs;
  });
  assert.equal((await p.pages(50n, 10050n)).flat().length, 1);
  assert.deepEqual(p.ranges, [[50n, 10050n], [50n, 10049n], [50n, 5049n], [5050n, 10049n], [10050n, 10050n]]);
  const blocked = provider(f, () => { throw resultError(); });
  await assert.rejects(blocked.pages(50n, 51n), /query returned more/);
  assert.deepEqual(blocked.ranges, [[50n, 51n], [50n, 50n]]);
});

test("dense successful single-block results stay sorted and paged; removed logs fail", async () => {
  const f = await directoryFixture();
  const p = provider(f, (_first, _last, logs) => logs.flatMap(log =>
    Array.from({ length: 65 }, (_, index) => ({ ...log, logIndex: `0x${(64 - index).toString(16)}` as const }))));
  const pages = await p.pages(50n, 51n);
  assert.deepEqual(p.ranges, [[50n, 51n], [50n, 50n], [51n, 51n]]);
  assert.deepEqual(pages.map(page => page.length), [8, 8, 8, 8, 8, 8, 8, 8, 1]);
  assert.deepEqual(pages.flat().map(log => log.logIndex), Array.from({ length: 65 }, (_, index) => index));
  const removed = provider(f, (_from, _to, logs) => logs.map(log => ({ ...log, removed: true })));
  await assert.rejects(removed.pages(51n, 51n), /removed_configuration_event/);
});

test("span restrictions at or below 10k propagate without an identical retry or bisection", async () => {
  const f = await directoryFixture();
  const p = provider(f, () => { throw spanError(); });
  await assert.rejects(p.pages(50n, 10049n), /block range is too wide/);
  assert.deepEqual(p.ranges, [[50n, 10049n]]);
  p.ranges.length = 0;
  await assert.rejects(p.pages(50n, 20050n), /block range is too wide/);
  assert.deepEqual(p.ranges, [[50n, 20050n], [50n, 10049n]]);
});

test("ambiguous limits, invalid ranges, service, auth and rate failures never fan out", async () => {
  const f = await directoryFixture();
  for (const error of [
    Object.assign(new Error("limit exceeded"), { code: -32005 }),
    new Error("invalid block range"),
    Object.assign(new Error("block range is too wide"), { status: 429 }),
    Object.assign(new Error("block range is too wide"), { status: 503 }),
    Object.assign(new Error("block range is too wide"), { status: 403 }),
    new Error("rate limit exceeded; try a smaller block range"),
    new Error("service unavailable"),
    Object.assign(new Error("response size exceeded"), { code: 4100 }),
    new Error("HTTP 429: try a smaller block range"),
  ]) {
    const p = provider(f, () => { throw error; });
    await assert.rejects(p.pages(50n, 20050n), (failure: Error) => failure.message.includes(error.message));
    assert.deepEqual(p.ranges, [[50n, 20050n]], error.message);
  }
});

test("cold-cache RPC timeouts recover via bounded retry and adaptive narrowing without unbounded fan-out", async () => {
  const f = await directoryFixture();
  f.state.head = 20051n;
  await f.extend();

  // Transient timeout succeeds on retry without splitting.
  let transientFailures = 2;
  const transient = provider(f, (_first, _last, logs) => {
    if (transientFailures > 0) {
      transientFailures--;
      throw new Error("request timed out");
    }
    return logs;
  });
  const transientPages = [];
  for await (const page of configurationLogPages(
    createPublicClient({ transport: custom({
      async request(input) {
        if (input.method !== "eth_getLogs") return f.client.request(input);
        const filter = input.params[0];
        const from = BigInt(filter.fromBlock), to = BigInt(filter.toBlock);
        transient.ranges.push([from, to]);
        if (transientFailures > 0) {
          transientFailures--;
          throw new Error("request timed out");
        }
        return f.client.request({ method: "eth_getLogs", params: [filter] });
      },
    }, { retryCount: 0 }) }),
    f.profile,
    50n,
    20050n,
    { sleep: async () => {} },
  )) transientPages.push(page);
  assert.equal(transientPages.flat().length, 2);
  assert.deepEqual(transient.ranges, [[50n, 20050n], [50n, 20050n], [50n, 20050n]]);

  // Persistent wide-span timeout narrows adaptively and remembers the working span.
  const narrowedRanges: [bigint, bigint][] = [];
  const narrowedPages = [];
  for await (const page of configurationLogPages(
    createPublicClient({ transport: custom({
      async request(input) {
        if (input.method !== "eth_getLogs") return f.client.request(input);
        const filter = input.params[0];
        const from = BigInt(filter.fromBlock), to = BigInt(filter.toBlock);
        narrowedRanges.push([from, to]);
        if (to - from >= 10001n) throw new Error("timeout: try a smaller block range");
        return f.client.request({ method: "eth_getLogs", params: [filter] });
      },
    }, { retryCount: 0 }) }),
    f.profile,
    50n,
    20050n,
    { maxTimeoutRetries: 1, sleep: async () => {} },
  )) narrowedPages.push(page);
  assert.equal(narrowedPages.flat().length, 2);
  assert.deepEqual(narrowedRanges, [
    [50n, 20050n],
    [50n, 20050n],
    [50n, 10050n],
    [10051n, 20050n],
  ]);

  // Persistent outage aborts cleanly after bounded retries and halvings.
  const outageRanges: [bigint, bigint][] = [];
  await assert.rejects(async () => {
    for await (const _page of configurationLogPages(
      createPublicClient({ transport: custom({
        async request(input) {
          if (input.method !== "eth_getLogs") return f.client.request(input);
          const filter = input.params[0];
          outageRanges.push([BigInt(filter.fromBlock), BigInt(filter.toBlock)]);
          throw new Error("request timed out");
        },
      }, { retryCount: 0 }) }),
      f.profile,
      50n,
      20050n,
      { maxTimeoutRetries: 1, maxTimeoutSplits: 2, sleep: async () => {} },
    )) {}
  }, /request timed out/);
  assert.deepEqual(outageRanges, [
    [50n, 20050n],
    [50n, 20050n],
    [50n, 10050n],
    [50n, 5050n],
  ]);
});


test("narrowedSpan shrinking mid-loop never re-scans covered blocks or emits duplicate configuration logs", async () => {
  const f = await directoryFixture();
  for (const block of [14000n, 18000n]) {
    f.state.head = block + 1n;
    await f.extend();
  }
  const ranges: [bigint, bigint][] = [];
  const client = createPublicClient({
    transport: custom(
      {
        async request(input) {
          if (input.method !== "eth_getLogs") return f.client.request(input);
          const filter = input.params[0];
          const from = BigInt(filter.fromBlock);
          const to = BigInt(filter.toBlock);
          ranges.push([from, to]);
          const span = to - from + 1n;
          // First half narrows to 5001n / 5000n; inside the second half's first
          // narrowed chunk [10051n, 15050n], timeout forces a further shrink to 2500n.
          if (span > 5001n) throw new Error("request timed out");
          if (from >= 10051n && span > 2500n) throw new Error("request timed out");
          return f.client.request({ method: "eth_getLogs", params: [filter] });
        },
      },
      { retryCount: 0 },
    ),
  });

  const logs = [];
  for await (const page of configurationLogPages(
    client,
    f.profile,
    50n,
    20050n,
    { maxTimeoutRetries: 0, sleep: async () => {} },
  )) {
    logs.push(...page);
  }

  assert.deepEqual(ranges, [
    [50n, 20050n],
    [50n, 10050n],
    [50n, 5050n],
    [5051n, 10050n],
    [10051n, 15050n],
    [10051n, 12550n],
    [12551n, 15050n],
    [15051n, 17550n],
    [17551n, 20050n],
  ]);
  const blocks = logs.map((log) => log.blockNumber);
  assert.deepEqual(blocks, [51n, 14000n, 18000n]);
});

test("after one window succeeds a service failure aborts without replaying its events", async () => {
  const f = await directoryFixture();
  f.state.head = 20051n;
  const p = provider(f, (first, last, logs) => {
    if (last - first >= 10000n) throw spanError();
    if (first > 10000n) throw new Error("service unavailable");
    return logs;
  });
  await assert.rejects(p.read(), /service unavailable/);
  assert.deepEqual(p.ranges, [[50n, 20050n], [50n, 10049n], [10050n, 20049n]]);
  assert.equal(f.state.downloads, 1);
});
