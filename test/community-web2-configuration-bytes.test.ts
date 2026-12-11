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
  await request();
  const first = await request(), second = await request();
  assert.deepEqual(first.ipfs, [], "warm: no gateway read");
  assert.deepEqual(second.rpc, first.rpc, "the same chain reads by method on every request");
  for (const method of ["eth_getLogs", "eth_getTransactionReceipt", "eth_call"]) assert.ok(first.rpc[method]! > 0, method);
  // A new revision is a new URI: exactly one gateway read, then warm again.
  await f.chain.nextRevision();
  const changed = await request();
  assert.equal(changed.ipfs.length, 1);
  assert.equal(f.application.configuration().configurationRevision, 2);
  assert.deepEqual((await request()).ipfs, []);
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
  const response = await f.application.fetch("/api/capabilities");
  assert.equal(response.status, 200, await response.clone().text());
  const timing = response.headers.get("server-timing") ?? "";
  for (const name of ["total", "configuration", "rpc_eth_getLogs", "rpc_eth_getTransactionReceipt"])
    assert.match(timing, new RegExp(`(?:^|, )${name};dur=`), name);
});
