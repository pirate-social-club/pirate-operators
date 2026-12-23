// How a batched read could go wrong, written before the batching code:
// 1. An answer is missing, repeated or unknown and a caller gets another call's result.
// 2. Answers arrive in another order and are paired by position.
// 3. One call fails inside a 200 answer and its caller sees a value or a default.
// 4. A submission joins a batch, and is then retried or delayed with it.
// 5. A transient status is no longer retried, or is retried without bound.
// 6. A slow log search holds up every other read.
// 7. Per-method timing loses the calls that travelled together.
// 8. One caller leaving cancels the others.
// 9. A read whose caller left before the batch went out is still sent.
// 10. A client without batching proves a long history as a burst of single requests.
// 11. An endpoint that takes no batches fails every page, or single calls multiply a rate limit.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { megaethReadClient, readBatchingFetch } from "../packages/community/chain.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { web2DirectoryFixture } from "./fixtures/web2-directory.ts";

interface Call { id: number; method: string; params: unknown[] }
interface Answer { id: number | null; result?: unknown; error?: { code: number; message: string } }
const answer = (call: Call): Answer => ({
  id: call.id,
  result: call.method === "eth_chainId" ? "0x18c7"
    : call.method === "eth_getBalance" ? `0x${BigInt(String(call.params[0])).toString(16)}`
    : call.method === "eth_getLogs" ? [] : "0x1",
});
const account = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;

async function node(
  t: TestContext,
  reply: (calls: Call[], request: number) => { status?: number; answers?: Answer[]; body?: string } = (calls) => ({ answers: calls.map(answer) }),
) {
  const requests: { batch: boolean; methods: string[] }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const parsed = JSON.parse(text) as Call | Call[], batch = Array.isArray(parsed);
    const calls = batch ? parsed : [parsed];
    requests.push({ batch, methods: calls.map((call) => call.method) });
    const { status = 200, answers = [], body } = reply(calls, requests.length);
    const out = answers.map((item) => ({ jsonrpc: "2.0", ...item }));
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body ?? JSON.stringify(batch ? out : out[0]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

test("reads asked together share one request, each gets its own answer, and timing counts every call", async (t) => {
  const rpc = await node(t, (calls) => ({ answers: calls.map(answer).reverse() }));
  const timed: string[] = [];
  const client = megaethReadClient((method) => timed.push(method), rpc.url, true);
  const [chain, ...balances] = await Promise.all([
    client.getChainId(),
    ...Array.from({ length: 12 }, (_, n) => client.getBalance({ address: account(n + 1) })),
  ]);
  assert.equal(chain, 6343);
  assert.deepEqual(balances, Array.from({ length: 12 }, (_, n) => BigInt(n + 1)));
  assert.equal(rpc.requests.length, 1);
  assert.deepEqual(timed.sort(), ["eth_chainId", ...Array(12).fill("eth_getBalance")]);
});

test("a full batch is split and a lone read keeps the ordinary single-call form", async (t) => {
  const rpc = await node(t);
  const client = megaethReadClient(undefined, rpc.url, true);
  const values = await Promise.all(Array.from({ length: 45 }, (_, n) => client.getBalance({ address: account(n) })));
  assert.deepEqual(values, Array.from({ length: 45 }, (_, n) => BigInt(n)));
  assert.deepEqual(rpc.requests.map(({ methods }) => methods.length).sort((a, b) => b - a), [20, 20, 5]);
  await client.getChainId();
  assert.equal(rpc.requests.at(-1)!.batch, false);
});

test("an incomplete, repeated, unknown or malformed batch answer fails every read in it", async (t) => {
  const faults: Record<string, (answers: Answer[]) => { answers?: Answer[]; body?: string }> = {
    missing: (answers) => ({ answers: answers.slice(1) }),
    repeated: (answers) => ({ answers: [answers[0]!, answers[0]!, answers[2]!] }),
    unknown: (answers) => ({ answers: [{ ...answers[0]!, id: 999_999 }, answers[1]!, answers[2]!] }),
    extra: (answers) => ({ answers: [...answers, { id: 999_999, result: "0x1" }] }),
    "no result or error": (answers) => ({ answers: [{ id: answers[0]!.id }, answers[1]!, answers[2]!] }),
    "not JSON": () => ({ body: "<html>" }),
  };
  for (const [name, fault] of Object.entries(faults)) {
    const rpc = await node(t, (calls) => fault(calls.map(answer)));
    const client = megaethReadClient(undefined, rpc.url, true);
    const results = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
    assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected", "rejected"], name);
    assert.equal(rpc.requests.length, 1, name);
  }
});

test("a call refused inside a 200 batch answer rejects only that read, with the node's own error", async (t) => {
  const rpc = await node(t, (calls) => ({
    answers: calls.map((call, n) => n === 1 ? { id: call.id, error: { code: -32000, message: "header not found" } } : answer(call)),
  }));
  const client = megaethReadClient(undefined, rpc.url, true);
  const [first, second, third] = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
  assert.deepEqual([first, third], [{ status: "fulfilled", value: 1n }, { status: "fulfilled", value: 3n }]);
  assert.equal(second!.status, "rejected");
  assert.match(String((second as PromiseRejectedResult).reason), /header not found/);
});

test("a transient status retries the whole read batch, and a lasting one fails every read", async (t) => {
  const recovering = await node(t, (calls, request) => request === 1 ? { status: 503, body: "{}" } : { answers: calls.map(answer) });
  const client = megaethReadClient(undefined, recovering.url, true);
  assert.deepEqual(await Promise.all([client.getChainId(), client.getBalance({ address: account(7) })]), [6343, 7n]);
  assert.equal(recovering.requests.length, 2);

  const down = await node(t, () => ({ status: 503, body: "{}" }));
  const failing = megaethReadClient(undefined, down.url, true);
  const results = await Promise.allSettled([failing.getChainId(), failing.getBalance({ address: account(7) })]);
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected"]);
  assert.equal(down.requests.length, 3);
});

test("submissions and log searches never join a batch, and a submission is sent once", async (t) => {
  const rpc = await node(t, (calls) => calls.some((call) => call.method === "eth_sendRawTransaction")
    ? { status: 503, body: "{}" } : { answers: calls.map(answer) });
  const client = megaethReadClient(undefined, rpc.url, true);
  const [sent] = await Promise.allSettled([
    client.request({ method: "eth_sendRawTransaction", params: ["0x01"] }),
    client.getLogs({ fromBlock: 1n, toBlock: 2n }),
    client.getChainId(),
    client.getBalance({ address: account(1) }),
  ]);
  assert.equal(sent.status, "rejected");
  assert.deepEqual(rpc.requests.map(({ methods }) => methods.join()).sort(),
    ["eth_chainId,eth_getBalance", "eth_getLogs", "eth_sendRawTransaction"]);
});

test("a caller that leaves does not cancel the reads travelling with it", async () => {
  let signal: AbortSignal | null | undefined, release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const send = readBatchingFetch(async (_url, init) => {
    signal = init?.signal;
    await held;
    const calls = JSON.parse(String(init?.body)) as Call[];
    return Response.json(calls.map((call) => ({ jsonrpc: "2.0", ...answer(call) })));
  });
  const leaving = new AbortController(), staying = new AbortController();
  const ask = (id: number, controller: AbortController) => send("http://node.invalid", {
    method: "POST", signal: controller.signal,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "eth_getBalance", params: [account(id)] }),
  });
  const left = ask(3, leaving), stayed = ask(4, staying);
  await new Promise((resolve) => setTimeout(resolve, 5));
  leaving.abort(new Error("caller left"));
  await assert.rejects(left, /caller left/);
  assert.equal(signal!.aborted, false);
  release();
  assert.deepEqual(await (await stayed).json(), { jsonrpc: "2.0", id: 4, result: "0x4" });
});

test("a read whose caller left before the batch went out is not sent", async () => {
  const sent: string[] = [];
  const send = readBatchingFetch(async (_url, init) => {
    sent.push(String(init?.body));
    const body = JSON.parse(String(init?.body)) as Call | Call[];
    return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
  });
  const ask = (id: number, signal?: AbortSignal) => send("http://node.invalid", {
    method: "POST", signal: signal ?? null,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "eth_getBalance", params: [account(id)] }),
  });
  const leaving = new AbortController();
  const all = [ask(1, leaving.signal), ask(2, leaving.signal)].map((read) => assert.rejects(read, /caller left/));
  leaving.abort(new Error("caller left"));
  await Promise.all(all);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sent.length, 0);

  const later = new AbortController();
  const left = assert.rejects(ask(3, later.signal), /caller left/), stayed = ask(4);
  later.abort(new Error("caller left"));
  await left;
  assert.equal((await (await stayed).json() as { result: unknown }).result, "0x4");
  assert.deepEqual(sent.map((body) => JSON.parse(body).id), [4]);
});

test("only a batching client proves several revisions at once", async (t) => {
  for (const batching of [false, true]) {
    const f = await web2DirectoryFixture(5);
    let open = 0, mostOpen = 0, mostTogether = 0, receipts = 0;
    const server = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const parsed = JSON.parse(text) as Call | Call[], calls = Array.isArray(parsed) ? parsed : [parsed];
      const mine = calls.filter((call) => call.method === "eth_getTransactionReceipt").length;
      receipts += mine;
      mostTogether = Math.max(mostTogether, mine);
      mostOpen = Math.max(mostOpen, open += mine);
      const answers = await Promise.all(calls.map(async ({ id, method, params }) =>
        ({ jsonrpc: "2.0", id, result: await f.client.request({ method, params } as never) })));
      await new Promise((resolve) => setTimeout(resolve, 5));
      open -= mine;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const client = megaethReadClient(undefined, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, batching);
    const read = await readWeb2Community(client, f.profile, f.policy, f.transport);
    assert.equal(read.config.configurationRevision, 5);
    assert.equal(receipts, 5);
    if (batching) assert(mostTogether > 1, "a page of revisions shares requests");
    else assert.equal(mostOpen, 1, "one revision after another, as before");
  }
});

const oneError = (code: number, message: string) => JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } });

test("an endpoint that refuses batches gets single reads, a few at a time, and no second batch", async () => {
  for (const refusal of [
    { status: 400, body: "batch requests are not supported" },
    { status: 413, body: "" },
    { body: oneError(-32600, "Invalid Request") },
    { body: oneError(-32601, "Method not found") },
    { body: oneError(-32000, "Batch calls are disabled") },
  ]) {
    let open = 0, most = 0;
    const requests: boolean[] = [];
    const send = readBatchingFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Call | Call[], batch = Array.isArray(body);
      requests.push(batch);
      if (batch) return new Response(refusal.body, { status: refusal.status ?? 200 });
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 2));
      open--;
      return Response.json({ jsonrpc: "2.0", ...answer(body) });
    });
    const ask = async (id: number) => (await (await send("http://node.invalid", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "eth_getBalance", params: [account(id)] }),
    })).json() as { result: unknown }).result;
    const ids = Array.from({ length: 15 }, (_, n) => n + 1), wanted = ids.map((id) => `0x${id.toString(16)}`);
    assert.deepEqual(await Promise.all(ids.map(ask)), wanted);
    assert.deepEqual(await Promise.all(ids.map(ask)), wanted);
    assert.equal(requests.filter((batch) => batch).length, 1);
    assert.equal(requests.length, 31);
    assert.equal(most, 6);
  }
});

test("a rate-limited batch is retried and then fails, never split into single reads", async (t) => {
  const limited = await node(t, () => ({ status: 429, body: "{}" }));
  const client = megaethReadClient(undefined, limited.url, true);
  const results = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected", "rejected"]);
  assert.deepEqual(limited.requests.map(({ batch }) => batch), [true, true, true]);
});

test("a rate limit told in one error instead of the list is retried like status 429, and never split", async (t) => {
  await Promise.all(([
    [-32005, "slow down"], [-32600, "rate reached"], [-32000, "daily limit exceeded"], [-32000, "Too Many Requests in this batch"],
  ] as const).map(async ([code, message]) => {
    const rpc = await node(t, () => ({ body: oneError(code, message) }));
    const client = megaethReadClient(undefined, rpc.url, true);
    const results = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
    assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected", "rejected"], message);
    assert.deepEqual(rpc.requests.map(({ batch }) => batch), [true, true, true], message);
  }));
  const passing = await node(t, (calls, request) => request === 1 ? { body: oneError(-32005, "slow down") } : { answers: calls.map(answer) });
  const client = megaethReadClient(undefined, passing.url, true);
  assert.deepEqual(await Promise.all([1, 2].map((n) => client.getBalance({ address: account(n) }))), [1n, 2n]);
});

test("a status that says nothing about batches fails the batch and is not repeated by single reads", async (t) => {
  for (const status of [401, 402, 403, 404, 408]) {
    const rpc = await node(t, () => ({ status, body: "{}" }));
    const client = megaethReadClient(undefined, rpc.url, true);
    const results = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
    assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected", "rejected"]);
    assert.deepEqual(rpc.requests.map(({ batch }) => batch), [true]);
  }
});

// Node's fetch never delivers status 407. It fails like a lost connection, and
// a read is sent again after that.
test("status 407 arrives as a network failure: the batch is retried and never split into single reads", async (t) => {
  const rpc = await node(t, () => ({ status: 407, body: "{}" }));
  const client = megaethReadClient(undefined, rpc.url, true);
  const results = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected", "rejected"]);
  assert.deepEqual(rpc.requests.map(({ batch }) => batch), [true, true, true]);
});

test("any other single error instead of the list fails every read", async (t) => {
  const rpc = await node(t, () => ({ body: oneError(-32603, "internal error") }));
  const client = megaethReadClient(undefined, rpc.url, true);
  const results = await Promise.allSettled([1, 2, 3].map((n) => client.getBalance({ address: account(n) })));
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected", "rejected"]);
  assert.deepEqual(rpc.requests.map(({ batch }) => batch), [true]);
});

test("a caller that leaves while its single read waits is answered and never sent", async () => {
  const leaving = new AbortController(), singles: number[] = [];
  const send = readBatchingFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Call | Call[];
    if (Array.isArray(body)) return new Response("", { status: 400 });
    singles.push(body.id);
    leaving.abort(new Error("caller left"));
    await new Promise((resolve) => setTimeout(resolve, 2));
    return Response.json({ jsonrpc: "2.0", ...answer(body) });
  });
  const reads = Array.from({ length: 8 }, (_, n) => send("http://node.invalid", {
    method: "POST", signal: n === 7 ? leaving.signal : null,
    body: JSON.stringify({ jsonrpc: "2.0", id: n + 1, method: "eth_getBalance", params: [account(n + 1)] }),
  }));
  const last = assert.rejects(reads.pop()!, /caller left/);
  await Promise.all(reads);
  await last;
  assert.deepEqual(singles, [1, 2, 3, 4, 5, 6, 7]);
});
