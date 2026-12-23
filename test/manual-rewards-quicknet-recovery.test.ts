import assert from "node:assert/strict";
import { test } from "node:test";
import { manualRewardsFixture, rewardHash } from "./manual-rewards-fixture.ts";

// Resume at the durable two-singer settlement boundary, as in the scheduled
// reconciliation fixture. The full draw suite verifies generation of these shares.
async function settledPair() {
  const f = await manualRewardsFixture({ mode: "quicknet-6343", ticketWallet: "" });
  try {
    const cutoff = f.now() - 600000;
    const { store } = f;
    await f.db.batch([
      store.statement(
        `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,
          purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,settled_at)
         VALUES(?,'offer_001','1',?,?,?,?,'[]',?,'{}','settled',?)`,
        store.program, rewardHash(500), cutoff, cutoff - 1800000, rewardHash(300), rewardHash(301), f.now(),
      ),
      store.statement(
        "UPDATE reward_inventory SET received_atomic='500',reserved_atomic='500' WHERE program_id=?",
        store.program,
      ),
      ...f.principals.slice(0, 2).map((p, i) => store.statement(
        `INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic)
         VALUES(?,?,'offer_001',?,?,'250')`,
        "credit_00" + i, store.program, p.accountId, p.wallet,
      )),
    ]);
    return { f, deadline: cutoff + 30 * 86400000 };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

test("6343 delayed settlement never extends the cutoff window or releases an accepted share", async () => {
  const { f, deadline } = await settledPair();
  try {
    const [a, b] = f.principals;
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "verification_missing");
    assert.equal(f.openings(), 0);
    const intent = await f.claims.intent(a);
    f.subjects.set("provider_1", "77");
    assert.equal((await f.claims.readIntent(a, intent.intent_id)).state, "verified");
    f.setNow(deadline - 1);
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
    const pending = await f.claims.intent(b);
    const [other] = await f.store.credits(b.accountId);
    assert.equal(f.store.creditView(other, f.now()).claim.status, "unclaimed");
    f.setNow(deadline);
    assert.equal(f.store.creditView(other, f.now()).claim.status, "expired");
    await assert.rejects(f.claims.claim(b, other.credit_id), /reward_credit_expired/);
    await assert.rejects(f.claims.readIntent(b, pending.intent_id), /reward_credit_expired/);
    await assert.rejects(f.claims.intent(b), /reward_credit_expired/);
    assert.equal(f.openings(), 2);
    await f.claims.expire();
    await f.claims.expire();
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
    assert.equal(await f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic"), "250");
  } finally {
    await f.dispose();
  }
});

test("6343 a share held for a palm conflict returns to the reserve once, 30 days after the cutoff", async () => {
  const { f, deadline } = await settledPair();
  try {
    const [a, b] = f.principals;
    const reserved = () => f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic");
    for (const [i, p] of [a, b].entries()) {
      const intent = await f.claims.intent(p);
      f.subjects.set("provider_" + (i + 1), "77");
      assert.equal((await f.claims.readIntent(p, intent.intent_id)).state,
        i === 0 ? "verified" : "subject_conflict");
    }
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
    const [held] = await f.store.credits(b.accountId);
    f.setNow(deadline - 1);
    await f.claims.expire();
    assert.equal(await reserved(), "500");
    assert.equal(f.store.creditView(held, f.now()).claim.status, "subject_conflict");
    assert.equal((await f.claims.claim(b, held.credit_id)).outcome, "subject_conflict");
    f.setNow(deadline);
    await f.claims.expire();
    await f.claims.expire();
    // Only the accepted share is still owed.
    assert.equal(await reserved(), "250");
    assert.equal(f.store.creditView(held, f.now()).claim.status, "expired");
    await assert.rejects(f.claims.claim(b, held.credit_id), /reward_credit_expired/);
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
  } finally {
    await f.dispose();
  }
});
