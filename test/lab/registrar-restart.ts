// Detached, disposable Worker recovery. No provider traffic or credentials.
import assert from "node:assert/strict";
import test from "node:test";
import { allOperations } from "../../packages/community/hosted-enrollment-store.ts";
import { hostedFixture } from "../fixtures/hosted-community-enrollment.ts";

test("packaged Worker resumes a zero-tip plan after key removal and settles it once", async (t) => {
  const f = await hostedFixture({
    registrationGas: "8000000",
    maxFeePerGas: "2000000",
    maxPriorityFeePerGas: "0",
    controllerInitialWei: "0",
    publisherInitialWei: "0",
  }, { packaged: true, lowFeeQuote: true });
  t.after(() => f.close());
  assert(f.worker);
  await f.worker.restart({ registrar: null, funder: null });
  const p = await f.prepare(await f.permissionless());
  assert.equal((await f.post("/redeem", p.registrationAuth)).status, 503);
  const [planned] = await allOperations(f.db, p.e.id);
  assert.equal(planned?.state, "planned");
  assert.equal(planned.tx_hash, null);
  assert.equal(planned.raw, null);
  assert.equal(planned.attempts, 0);
  assert.equal(f.state.sendCount, 0);
  await f.worker.restart({ funder: null });
  const resumed = await f.post("/redeem", p.registrationAuth);
  assert.equal(resumed.status, 200, String(resumed.body.error));
  await f.mine();
  await f.worker.restart({ registrar: null, funder: null });
  assert.equal((await f.post("/status", p.auth)).status, 200);
  const ops = await allOperations(f.db, p.e.id);
  assert.equal(ops.length, 1);
  const settled = ops[0]!;
  assert.equal(settled.state, "consumed");
  assert.equal(settled.nonce, planned.nonce);
  assert.equal(settled.request_hash, planned.request_hash);
  assert.equal(settled.attempts, 1);
  assert.equal(f.state.sendCount, 1);
});
