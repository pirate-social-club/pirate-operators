import assert from "node:assert/strict";
import test from "node:test";
import { allOperations } from "../packages/community/hosted-enrollment-store.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

// A zero priority fee is encoded as the empty integer. It must authenticate,
// while even a one-wei change must leave the original plan unsent.
for (const expired of [false, true]) {
  const approval = expired ? "renewed enrollment" : "original enrollment";
  test(`planned zero-tip registration resumes once with ${approval} and the original installation`, async (t) => {
    const f = await hostedFixture({
      registrationGas: "8000000",
      maxFeePerGas: "2000000",
      maxPriorityFeePerGas: "0",
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    }, { chainId: 6343, lowFeeQuote: true });
    t.after(() => f.close());
    const input = await f.permissionless();
    const p = await f.prepare(input);
    const changed = createHostedEnrollmentService({
      ...f.runtime,
      registrar: {
        ...f.runtime.registrar,
        signTransaction: tx => f.runtime.registrar.signTransaction({ ...tx, maxPriorityFeePerGas: 1n }),
      },
    });
    const refused = await f.post("/redeem", p.registrationAuth, changed);
    assert.equal(refused.body.error, "hosted_original_payload_mismatch");
    const [planned] = await allOperations(f.db, p.e.id);
    assert.equal(planned?.state, "planned");
    assert.equal(planned.raw, null);
    assert.equal(planned.tx_hash, null);
    assert.equal(planned.attempts, 0);
    assert.equal(f.state.sendCount, 0);

    let current = p;
    if (expired) {
      await f.rpc("evm_increaseTime", [f.policy.challengeSeconds + 60]);
      await f.mine();
      assert.equal((await f.post("/redeem", p.registrationAuth)).body.error, "enrollment_inactive");
      current = await f.prepare(input);
      assert.equal(current.e.id, p.e.id);
      assert(current.e.expiresAt > p.e.expiresAt);
      assert.equal(f.state.sendCount, 0);
    }
    const originalInstall = {
      ...current.auth,
      installationCommitment: p.registrationAuth.installationCommitment,
    };
    const resumed = await f.post("/redeem", originalInstall);
    assert.equal(resumed.status, 200, String(resumed.body.error));
    await f.mine();
    assert.equal((await f.post("/status", current.auth)).status, 200);
    assert.equal((await f.post("/redeem", originalInstall)).status, 200);
    const ops = await allOperations(f.db, p.e.id);
    assert.equal(ops.length, 1);
    const settled = ops[0]!;
    assert.equal(settled.state, "consumed");
    assert.equal(settled.nonce, planned.nonce);
    assert.equal(settled.request_hash, planned.request_hash);
    assert.equal(settled.attempts, 1);
    assert.equal(f.state.sendCount, 1);
  });
}
