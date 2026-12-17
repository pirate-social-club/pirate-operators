import assert from "node:assert/strict";
import test from "node:test";
import { stagingEnrollment } from "../harness/staging-enrollment.ts";
import { allOperations } from "../packages/community/hosted-enrollment-store.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

test("staging resumes overnight with the original approvals and exactly one zero-tip registration", async (t) => {
  const f = await hostedFixture({
    ...stagingEnrollment, registrationGas: "8000000", maxFeePerGas: "2000000",
  }, { chainId: 6343, lowFeeQuote: true });
  t.after(() => f.close());
  const before = f.state.clock;
  const input = await f.permissionless();
  const p = await f.prepare(input);
  assert.equal(p.e.expiresAt, before + 604800);
  await f.rpc("evm_increaseTime", [8 * 3600]);
  await f.mine();
  // Re-read the preparation without invoking the signer again.
  const resumed = await f.post("/prepare", input.body);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.enrollmentId, p.e.id);
  assert.equal(resumed.body.expiresAt, p.e.expiresAt);
  assert.equal(f.state.sendCount, 0);
  const sent = await f.post("/redeem", p.registrationAuth);
  assert.equal(sent.status, 200, String(sent.body.error));
  await f.mine();
  assert.equal((await f.post("/status", p.auth)).status, 200);
  assert.equal((await f.post("/redeem", p.registrationAuth)).status, 200);
  const saved = await allOperations(f.db, p.e.id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.state, "consumed");
  assert.equal(saved[0]!.attempts, 1);
  assert.equal(f.state.sendCount, 1);
});
