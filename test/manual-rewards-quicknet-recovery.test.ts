import assert from "node:assert/strict";
import { test } from "node:test";
import { paymentGuardNonce } from "../packages/rewards/guard-chain.ts";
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
    await f.claims.expire(async () => f.now());
    await f.claims.expire(async () => f.now());
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
    assert.equal(await f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic"), "250");
  } finally {
    await f.dispose();
  }
});

test("6343 settling a cancelled payment that a third account paid releases only that share", async () => {
  const { f } = await settledPair();
  try {
    const [a] = f.principals, { store } = f, id = "payment_001";
    const nonce = paymentGuardNonce(store.program, store.profile.payoutWallet, id);
    await f.db.batch([
      store.statement("UPDATE reward_credits SET claim_state='accepted' WHERE credit_id='credit_000'"),
      store.statement(
        `INSERT INTO reward_payments(payment_id,program_id,account_id,sender,recipient,amount_atomic,
          state,minimum_block,prepared_at,dispatch_at,guard_nonce)
         VALUES(?,?,?,?,?,'250','cancelled','101',1,1,?)`,
        id, store.program, a.accountId, store.profile.payoutWallet, a.wallet, nonce,
      ),
      store.statement("INSERT INTO reward_payment_items VALUES(?,'credit_000','250')", id),
    ]);
    const third = "0x" + "99".repeat(20), hash = rewardHash(260);
    const row = { ...f.receipt(hash, a.wallet, "250"), sender: third };
    f.guards.set(nonce, {
      ...f.guard(await store.paymentView(await store.payment(id)), hash, [row]), account: third,
    });
    // Nothing funds this fixture, so the new payment stops after the settlement.
    await assert.rejects(f.payments.prepare("payment_002", a.accountId), /reward_reserve_not_funded/);
    assert.equal((await store.payment(id)).state, "confirmed");
    assert.equal((await store.credits(a.accountId))[0].paid_atomic, "250");
    assert.deepEqual(
      await store.statement("SELECT reserved_atomic,paid_atomic FROM reward_inventory").first(),
      { reserved_atomic: "250", paid_atomic: "0" },
    );
  } finally {
    await f.dispose();
  }
});

test("6343 a refused scan leaves the reserve and the last day alone; the share returns once, 30 days after the cutoff", async () => {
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
      assert.equal(await reserved(), "500");
    }
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
    const [open] = await f.store.credits(b.accountId);
    assert.equal(f.store.creditView(open, f.now()).claim.claim_by, deadline);
    f.setNow(deadline - 1);
    await f.claims.expire(async () => f.now());
    assert.equal(await reserved(), "500");
    assert.equal(f.store.creditView(open, f.now()).claim.status, "unclaimed");
    assert.equal((await f.claims.claim(b, open.credit_id)).outcome, "verification_missing");
    f.setNow(deadline);
    await f.claims.expire(async () => f.now());
    await f.claims.expire(async () => f.now());
    // Only the accepted share is still owed.
    assert.equal(await reserved(), "250");
    assert.equal(f.store.creditView(open, f.now()).claim.status, "expired");
    await assert.rejects(f.claims.claim(b, open.credit_id), /reward_credit_expired/);
    await assert.rejects(f.claims.intent(b), /reward_credit_expired/);
    assert.equal((await f.claims.claim(a, "credit_000")).outcome, "accepted");
  } finally {
    await f.dispose();
  }
});

test("6343 a share an older release marked for a palm conflict stays held and still returns to the reserve", async () => {
  const { f, deadline } = await settledPair();
  try {
    const [, b] = f.principals;
    const reserved = () => f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic");
    await f.store.statement(
      "UPDATE reward_credits SET claim_state='subject_conflict' WHERE credit_id='credit_001'").run();
    assert.equal((await f.claims.claim(b, "credit_001")).outcome, "subject_conflict");
    await assert.rejects(f.claims.intent(b), /reward_claim_not_available/);
    f.setNow(deadline);
    await f.claims.expire(async () => f.now());
    await f.claims.expire(async () => f.now());
    // Neither share was accepted, so both return.
    assert.equal(await reserved(), "0");
    await assert.rejects(f.claims.claim(b, "credit_001"), /reward_credit_expired/);
  } finally {
    await f.dispose();
  }
});

test("6343 releaseExpired uses confirmed chain time, never later than server time, and releases nothing when unreadable", async () => {
  const { f, deadline } = await settledPair();
  try {
    const reserved = () => f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic");
    const releasedAt = () => f.db.prepare(
      "SELECT json_extract(purchase_evidence,'$.releasedAt') AS released FROM reward_offers",
    ).first<number | null>("released");

    // Server clock ahead of the 30-day deadline while confirmed chain time is still behind.
    f.setNow(deadline + 60_000);
    await f.claims.expire(async () => deadline - 1);
    assert.equal(await reserved(), "500");
    assert.equal(await releasedAt(), null);

    // Chain cannot be read (missing clock or throwing RPC): nothing is released.
    await f.claims.expire();
    await f.claims.expire(async () => { throw new Error("rpc_down"); });
    assert.equal(await reserved(), "500");
    assert.equal(await releasedAt(), null);

    // Confirmed chain time ahead of the 30-day deadline while server clock is behind: never later than server's own.
    f.setNow(deadline - 1);
    await f.claims.expire(async () => deadline + 60_000);
    assert.equal(await reserved(), "500");
    assert.equal(await releasedAt(), null);

    // Once both reach the deadline, release uses the smaller of confirmed time and server time.
    f.setNow(deadline + 5_000);
    await f.claims.expire(async () => deadline);
    assert.equal(await reserved(), "0");
    assert.equal(await releasedAt(), deadline);
  } finally {
    await f.dispose();
  }
});
