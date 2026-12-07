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

test("ambiguous limits, invalid ranges, timeouts, service, auth and rate failures never fan out", async () => {
  const f = await directoryFixture();
  for (const error of [
    Object.assign(new Error("limit exceeded"), { code: -32005 }),
    new Error("invalid block range"),
    new Error("request timed out"),
    Object.assign(new Error("block range is too wide"), { status: 429 }),
    Object.assign(new Error("block range is too wide"), { status: 503 }),
    Object.assign(new Error("block range is too wide"), { status: 403 }),
    new Error("rate limit exceeded; try a smaller block range"),
    new Error("service unavailable"),
    Object.assign(new Error("response size exceeded"), { code: 4100 }),
    new Error("timeout: try a smaller block range"),
    new Error("HTTP 429: try a smaller block range"),
  ]) {
    const p = provider(f, () => { throw error; });
    await assert.rejects(p.pages(50n, 20050n), (failure: Error) => failure.message.includes(error.message));
    assert.deepEqual(p.ranges, [[50n, 20050n]], error.message);
  }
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
