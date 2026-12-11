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
    assert.equal((await f.prepare()).status, 200);
    assert.equal((await f.attach()).status, 200);
    const measured = async () => {
      const start = f.chain.rpcMethods.length, response = await f.ownerRequest();
      assert.equal(response.status, 200, await response.clone().text());
      const sent = f.chain.rpcMethods.slice(start);
      return (method: string) => sent.filter((name) => name === method).length;
    };
    for (const attempt of ["first", "second"]) {
      const count = await measured();
      assert.equal(count("eth_getLogs"), 1, `${attempt}: one event search`);
      // Revision 1's event, and the original registration it must match.
      assert.equal(count("eth_getTransactionReceipt"), 2, `${attempt}: each receipt once`);
    }
    f.chain.unavailable(true);
    assert.equal((await f.ownerRequest()).status, 503, "an outage is never answered from an earlier read");
    f.chain.unavailable(false);
    await measured();
    await f.chain.nextRevision();
    const changed = await f.ownerRequest();
    assert.equal(changed.status, 409);
    assert.deepEqual(await changed.json(), { error: "managed_canonical_scope_changed" });
  } finally {
    await f.close();
  }
});
