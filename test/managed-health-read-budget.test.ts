import assert from "node:assert/strict";
import test from "node:test";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";

// Failure cases: scoped /health walking the Directory twice, and a cheaper
// /health that answers from something other than this request's own live read.
// The Worker runs in workerd against a real node, so each count is what one
// request actually sent.
test("one scoped managed health request reads the Directory once and still refuses changed or unavailable authority", { timeout: 180000 }, async () => {
  const f = await managedServicesFixture();
  try {
    const start = f.chain.rpcMethods.length;
    assert.equal((await f.prepare()).status, 200);
    const preparation = f.chain.rpcMethods.slice(start);
    assert.equal(preparation.filter(method => method === "eth_getLogs").length, 1, "cold preparation discovers history once");
    assert.equal((await f.attach()).status, 200);
    const measured = async (expectedStatus = 200) => {
      const start = f.chain.rpcMethods.length, response = await f.ownerRequest();
      assert.equal(response.status, expectedStatus, await response.clone().text());
      const sent = f.chain.rpcMethods.slice(start);
      return {
        response,
        count: (method: string) => sent.filter((name) => name === method).length,
      };
    };
    const checkHealthy = async (label: string) => {
      const { count } = await measured(200);
      assert.equal(count("eth_getLogs"), 0, `${label}: preparation already proved this head`);
      assert.equal(count("eth_call"), 12, `${label}: one full set of live Directory getters`);
      // Both verifiers use one client and ask for the same revision-1
      // registration receipt. Viem shares the in-flight call only when the
      // requests overlap. Every health request needs a fresh read.
      const receipts = count("eth_getTransactionReceipt");
      assert.ok(receipts >= 1 && receipts <= 2, `${label}: expected 1-2 fresh receipt RPCs, got ${receipts}`);
    };
    for (const attempt of ["first", "second"]) await checkHealthy(attempt);
    f.chain.unavailable(true);
    assert.equal((await f.ownerRequest()).status, 503, "an outage is never answered from an earlier read");
    f.chain.unavailable(false);
    await checkHealthy("recovered");
    await f.chain.nextRevision();
    const { response: changed, count: changedCount } = await measured(409);
    assert.deepEqual(await changed.json(), { error: "managed_canonical_scope_changed" });
    assert.equal(changedCount("eth_getLogs"), 1, "changed: one event search");
    // Distinct revision-2 receipt plus revision 1 / original registration (1-2).
    const changedReceipts = changedCount("eth_getTransactionReceipt");
    assert.ok(changedReceipts >= 2 && changedReceipts <= 3, `changed: expected 2-3 fresh receipt RPCs, got ${changedReceipts}`);
  } finally {
    await f.close();
  }
});
