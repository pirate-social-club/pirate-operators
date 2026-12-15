// The production Web2 host reads its configuration through readHistory with the
// isolate's verified configuration bytes. Failure cases: a warm request still
// fetching the gateway, a warm request skipping a chain read, a new revision
// served from an old entry, and a warm cache answering through an RPC outage.
import test from "node:test";
import assert from "node:assert/strict";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

function meter() {
  const original = globalThis.fetch, ipfs: string[] = [], rpc: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.startsWith("/ipfs/")) ipfs.push(url.pathname);
    return original(input, init);
  }) as typeof fetch;
  return { ipfs, rpc, restore: () => { globalThis.fetch = original; } };
}
const byMethod = (methods: string[]) => methods.reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {});

test("the Web2 host reuses verified configuration bytes while every chain read stays live", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture();
  t.after(f.close);
  const m = meter();
  t.after(m.restore);
  const request = async () => {
    const ipfs = m.ipfs.length, rpc = f.chain.rpcMethods.length,
      response = await f.application.fetch("/api/capabilities");
    assert.equal(response.status, 200, await response.clone().text());
    return { ipfs: m.ipfs.slice(ipfs), rpc: byMethod(f.chain.rpcMethods.slice(rpc)) };
  };
  const cold = await request();
  assert.equal(cold.rpc.eth_getLogs, 1, "cold discovery");
  const first = await request(), second = await request();
  assert.deepEqual(first.ipfs, [], "warm: no gateway read");
  assert.deepEqual(second.rpc, first.rpc, "the same chain reads by method on every request");
  assert.equal(first.rpc.eth_getLogs ?? 0, 0, "no repeat search at the same head");
  for (const method of ["eth_getTransactionReceipt", "eth_call", "eth_getCode"]) {
    assert.ok(cold.rpc[method]! > 0, method);
    assert.equal(first.rpc[method], cold.rpc[method], method);
  }
  // A new revision is a new URI: exactly one gateway read, then warm again.
  await f.chain.nextRevision();
  const changed = await request();
  assert.equal(changed.rpc.eth_getLogs, 1, "the new head needs discovery");
  assert.equal(changed.ipfs.length, 1);
  assert.equal(f.application.configuration().configurationRevision, 2);
  const repeated = await request();
  assert.deepEqual(repeated.ipfs, []);
  assert.equal(repeated.rpc.eth_getLogs ?? 0, 0);
  assert.equal(repeated.rpc.eth_getTransactionReceipt, 2);
  // The cache never answers for the chain.
  f.chain.unavailable(true);
  const outage = await f.application.fetch("/api/capabilities");
  f.chain.unavailable(false);
  assert.notEqual(outage.status, 200);
});

// Failure case: the header reporting a second timer that no chain call uses.
test("server-timing reports the chain calls its own request made", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture();
  t.after(f.close);
  for (const phase of ["initial", "repeat"]) {
    const start = f.chain.rpcMethods.length;
    const response = await f.application.fetch("/api/capabilities");
    assert.equal(response.status, 200, await response.clone().text());
    const rpc = byMethod(f.chain.rpcMethods.slice(start));
    const timing = response.headers.get("server-timing") ?? "";
    for (const name of ["total", "configuration", "rpc_eth_getTransactionReceipt"])
      assert.match(timing, new RegExp(`(?:^|, )${name};dur=`), name);
    if (phase === "initial") assert.ok(rpc.eth_getLogs! > 0, "initial discovery");
    else assert.equal(rpc.eth_getLogs ?? 0, 0, "unchanged head");
    assert.equal(/(?:^|, )rpc_eth_getLogs;dur=/.test(timing), Boolean(rpc.eth_getLogs), phase);
  }
});
