import { test } from "node:test";
import assert from "node:assert/strict";
import { RewardPayments } from "../packages/rewards/payments.ts";
import {
  manualRewardsFixture,
  rewardHash,
  rewardTestProfile,
} from "./manual-rewards-fixture.ts";

async function ready(latest?: string) {
  const f = await manualRewardsFixture();
  try {
    if (latest) f.chain.position = async () => latest;
    const [learner] = f.principals;
    await f.settle("offer_0001", "1");
    const intent = await f.claims.intent(learner);
    f.subjects.set("provider_1", "77");
    await f.claims.readIntent(learner, intent.intent_id);
    await f.claims.claim(
      learner,
      (await f.store.credits(learner.accountId))[0].credit_id,
    );
    const hash = rewardHash(200);
    f.transfers.set(hash, {
      ...f.receipt(hash, rewardTestProfile.payoutWallet, "2000000"),
      blockNumber: "90",
      sender: `0x${"77".repeat(20)}`,
    });
    await f.payments.fund("funding_001", hash, 2, {
      kind: "prefunding",
      sourceUsdcAtomic: "0",
      sourceTransactionHash: null,
      feeUsdcAtomic: "0",
    });
    return {
      f,
      learner,
      payment: await f.payments.prepare("payment_001", learner.accountId),
    };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

test("declines, errors and unknown results preserve reservations; explicit retries retain the same guard and all attempt hashes", async () => {
  const { f, learner, payment } = await ready();
  try {
    for (const [i, outcome] of ["cancelled", "error", "unknown"].entries()) {
      const id = `attempt_00${i}`;
      const dispatch = await f.payments.dispatch(payment.paymentId, "pay", id);
      assert.equal(dispatch.guardNonce, payment.guardNonce);
      assert.equal(
        (
          await f.payments.outcome(
            payment.paymentId,
            id,
            outcome as "cancelled" | "error" | "unknown",
          )
        ).state,
        "review_required",
      );
      await assert.rejects(
        f.payments.cancelPrepared(payment.paymentId),
        /needs_reconciliation/,
      );
      await assert.rejects(
        f.payments.prepare("payment_002", learner.accountId),
        /account_busy/,
      );
    }
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_003");
    await f.payments.attach(payment.paymentId, rewardHash(203), "attempt_003");
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_004");
    // The oldest unknown attempt wins; the newer callback's hash is not substituted for the actual receipt.
    f.guard(payment, rewardHash(202), [
      f.receipt(rewardHash(202), learner.wallet, payment.amountAtomic),
    ]);
    const result = await f.payments.reconcile(payment.paymentId);
    assert.equal(result.state, "confirmed");
    assert.equal(result.transactionHash, rewardHash(202));
    assert.equal(result.attempts.length, 5);
    assert.equal(
      result.attempts.find((a) => a.attemptId === "attempt_003")
        ?.transactionHash,
      rewardHash(203),
    );
    await f.payments.outcome(payment.paymentId, "attempt_004", "cancelled");
    assert.equal(
      (await f.payments.reconcile(payment.paymentId)).state,
      "confirmed",
    );
    const inventory = await f.store
      .statement("SELECT reserved_atomic,paid_atomic FROM reward_inventory")
      .first();
    assert.deepEqual(inventory, {
      reserved_atomic: "0",
      paid_atomic: payment.amountAtomic,
    });
    await assert.rejects(
      f.payments.dispatch(payment.paymentId, "pay", "attempt_005"),
      /already_resolved/,
    );
  } finally {
    await f.dispose();
  }
});

test("only a consumed on-chain guard releases a postdispatch cancellation, even after a lost cancellation callback", async () => {
  const { f, learner, payment } = await ready();
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    await f.payments.outcome(payment.paymentId, "attempt_001", "unknown");
    await f.payments.dispatch(payment.paymentId, "cancel", "attempt_002");
    await f.payments.outcome(payment.paymentId, "attempt_002", "cancelled");
    assert.equal(
      (await f.store.credits(learner.accountId))[0].payment_id,
      payment.paymentId,
    );
    assert.equal(
      (await f.store.credits(learner.accountId))[0].paid_atomic,
      "0",
    );
    f.guard(payment, rewardHash(210));
    const result = await f.payments.reconcile(payment.paymentId);
    assert.equal(result.state, "cancelled");
    assert.equal(result.transactionHash, rewardHash(210));
    assert.equal(
      (await f.store.credits(learner.accountId))[0].payment_id,
      null,
    );
    assert.equal(
      (await f.store.credits(learner.accountId))[0].paid_atomic,
      "0",
    );
    await f.payments.outcome(
      payment.paymentId,
      "attempt_001",
      "approved",
      rewardHash(211),
    );
    const next = await f.payments.prepare("payment_002", learner.accountId);
    assert.notEqual(next.guardNonce, payment.guardNonce);
    assert.equal(next.amountAtomic, payment.amountAtomic);
  } finally {
    await f.dispose();
  }
});

test("a payment prepared for the old account call is refused by name before any chain read, and can be cancelled if never opened", async () => {
  const { f, learner, payment } = await ready();
  try {
    const old = (((0x5052n << 176n) | 17n) << 64n).toString();
    await f.store
      .statement(
        "UPDATE reward_payments SET guard_nonce=? WHERE payment_id=?",
        old,
        payment.paymentId,
      )
      .run();
    f.guards.set(old, {
      ...f.guard(payment, rewardHash(230)),
      nonce: old,
    });
    for (const action of ["pay", "cancel"] as const)
      await assert.rejects(
        f.payments.dispatch(payment.paymentId, action, `attempt_${action}`),
        /reward_payment_old_wallet_check/,
      );
    await assert.rejects(
      f.payments.reconcile(payment.paymentId),
      /reward_payment_old_wallet_check/,
    );
    const held = await f.store.payment(payment.paymentId);
    assert.equal(held.state, "prepared");
    assert.equal(held.dispatch_at, null);
    assert.equal(
      (await f.payments.cancelPrepared(payment.paymentId)).state,
      "cancelled",
    );
    const next = await f.payments.prepare("payment_002", learner.accountId);
    assert.equal(BigInt(next.guardNonce) >> 240n, 0x5053n);
  } finally {
    await f.dispose();
  }
});

test("a payment that lands below a replaced latest block still settles and frees the payout account", async () => {
  // Safe is 100. The latest block was 105 when the payment was prepared.
  const { f, learner, payment } = await ready("105");
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    const hash = rewardHash(250);
    f.guard(payment, hash, [
      f.receipt(hash, learner.wallet, payment.amountAtomic),
    ]);
    const paid = await f.payments.outcome(
      payment.paymentId, "attempt_001", "approved", hash,
    );
    assert.equal(paid.state, "confirmed");
    await assert.rejects(
      f.payments.prepare("payment_002", learner.accountId),
      /reward_payment_credit_limit/,
    );
  } finally {
    await f.dispose();
  }
});

const third = `0x${"99".repeat(20)}`;
type Ready = Awaited<ReturnType<typeof ready>>;
/** PayOnce shows that a third account paid. An extra transfer must not hide it. */
function paidByThird({ f, learner, payment }: Ready, hash: string) {
  const row = {
    ...f.receipt(hash, learner.wallet, payment.amountAtomic),
    sender: third,
  };
  const proof = {
    ...f.guard(payment, hash, [row]),
    account: third,
    transfers: [row, { ...row, logIndex: 3, amountAtomic: "0" }],
  };
  f.guards.set(payment.guardNonce, proof);
  return proof;
}
async function settledByThird({ f, learner, payment }: Ready, hash: string) {
  const row = await f.store.payment(payment.paymentId);
  assert.equal(row.state, "confirmed");
  assert.equal(row.transaction_hash, hash);
  assert.equal(
    await f.store
      .statement(
        "SELECT json_extract(receipt_json,'$.account') AS account FROM reward_payments WHERE payment_id=?",
        payment.paymentId,
      )
      .first("account"),
    third,
  );
  const [credit] = await f.store.credits(learner.accountId);
  assert.equal(credit.payment_id, payment.paymentId);
  assert.equal(credit.paid_atomic, payment.amountAtomic);
  assert.deepEqual(
    await f.store
      .statement("SELECT reserved_atomic,paid_atomic FROM reward_inventory")
      .first(),
    { reserved_atomic: "0", paid_atomic: "0" },
  );
  await assert.rejects(
    f.payments.prepare("payment_009", learner.accountId),
    /reward_payment_credit_limit/,
  );
}

test("a prize paid from a third account settles at the retry, records that account and is never paid again", async () => {
  const context = await ready();
  const { f, payment } = context;
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    await f.payments.outcome(payment.paymentId, "attempt_001", "unknown", rewardHash(240));
    const proof = paidByThird(context, rewardHash(240));
    for (const patch of [
      { paid: null, transfers: [] },
      { transfers: [{ ...proof.transfers[0], sender: payment.sender }] },
    ]) {
      f.guards.set(payment.guardNonce, { ...proof, ...patch });
      await assert.rejects(
        f.payments.reconcile(payment.paymentId),
        /reward_(payment|guard)_receipt_mismatch/,
      );
    }
    f.guards.set(payment.guardNonce, proof);
    for (const action of ["pay", "cancel"] as const)
      await assert.rejects(
        f.payments.dispatch(payment.paymentId, action, `attempt_${action}`),
        /reward_payment_already_resolved/,
      );
    await settledByThird(context, rewardHash(240));
  } finally {
    await f.dispose();
  }
});

test("a failed search for other payers refuses the retry, the cancellation and a new payment", async () => {
  const { f, learner, payment } = await ready();
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    const read = f.chain.guard;
    // A payment that was never sent needs no search.
    const fail: typeof read = async (...args) => {
      if (args[3]) throw Error("search failed");
      return read(...args);
    };
    f.chain.guard = fail;
    for (const action of ["pay", "cancel"] as const)
      await assert.rejects(
        f.payments.dispatch(payment.paymentId, action, `attempt_${action}`),
        /search failed/,
      );
    f.chain.guard = read;
    f.guard(payment, rewardHash(241));
    assert.equal((await f.payments.reconcile(payment.paymentId)).state, "cancelled");
    f.chain.guard = fail;
    await assert.rejects(
      f.payments.prepare("payment_002", learner.accountId),
      /search failed/,
    );
    f.chain.guard = read;
    assert.equal(
      (await f.payments.prepare("payment_002", learner.accountId)).state,
      "prepared",
    );
  } finally {
    await f.dispose();
  }
});

test("a third account's payment found after the cancellation settles before a new payment", async () => {
  const context = await ready();
  const { f, learner, payment } = context;
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    f.guard(payment, rewardHash(242));
    assert.equal((await f.payments.reconcile(payment.paymentId)).state, "cancelled");
    paidByThird(context, rewardHash(243));
    await assert.rejects(
      f.payments.prepare("payment_002", learner.accountId),
      /reward_payment_credit_limit/,
    );
    await settledByThird(context, rewardHash(243));
  } finally {
    await f.dispose();
  }
});

test("a third account's payment found after the next payment was prepared stops that one, and cancelling it settles the prize", async () => {
  const context = await ready();
  const { f, learner, payment } = context;
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    f.guard(payment, rewardHash(244));
    await f.payments.reconcile(payment.paymentId);
    const next = await f.payments.prepare("payment_002", learner.accountId);
    paidByThird(context, rewardHash(245));
    await assert.rejects(
      f.payments.dispatch(next.paymentId, "pay", "attempt_002"),
      /reward_payment_earlier_paid/,
    );
    await f.payments.dispatch(next.paymentId, "cancel", "attempt_003");
    f.guard(next, rewardHash(246));
    assert.equal((await f.payments.reconcile(next.paymentId)).state, "cancelled");
    await assert.rejects(
      f.payments.prepare("payment_003", learner.accountId),
      /reward_payment_credit_limit/,
    );
    await settledByThird(context, rewardHash(245));
  } finally {
    await f.dispose();
  }
});

test("a third account's payment found while another preparation took the credit stops that one, and is never paid twice", async () => {
  const context = await ready();
  const { f, learner, payment } = context;
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    f.guard(payment, rewardHash(250));
    await f.payments.reconcile(payment.paymentId);
    // The first preparation waits in its search for the cancelled payment.
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }),
      searching = new Promise<void>((resolve) => { started = resolve; });
    const slow = new RewardPayments(f.store, {
      ...f.chain,
      async guard(...args) {
        if (args[1] === payment.guardNonce) {
          started();
          await gate;
        }
        return f.chain.guard(...args);
      },
    }, f.now);
    const first = slow.prepare("payment_002", learner.accountId);
    const refused = assert.rejects(first, /reward_payout_account_busy/);
    await searching;
    const next = await f.payments.prepare("payment_003", learner.accountId);
    paidByThird(context, rewardHash(251));
    release();
    await refused;
    assert.equal((await f.store.payment(payment.paymentId)).state, "cancelled");
    await assert.rejects(
      f.payments.dispatch(next.paymentId, "pay", "attempt_002"),
      /reward_payment_earlier_paid/,
    );
    await f.payments.cancelPrepared(next.paymentId);
    await assert.rejects(
      f.payments.prepare("payment_004", learner.accountId),
      /reward_payment_credit_limit/,
    );
    await settledByThird(context, rewardHash(251));
  } finally {
    await f.dispose();
  }
});

test("a payment winning the cancellation race is paid once; ambiguous or malformed guard receipts cannot release money", async () => {
  const { f, learner, payment } = await ready();
  try {
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    await f.payments.dispatch(payment.paymentId, "cancel", "attempt_002");
    const hash = rewardHash(220),
      row = f.receipt(hash, learner.wallet, payment.amountAtomic);
    const proof = f.guard(payment, hash, [row]);
    for (const patch of [
      { transfers: [row, { ...row, logIndex: 3 }] },
      { transfers: [{ ...row, amountAtomic: "1" }] },
      { transfers: [{ ...row, logIndex: 0 }] },
      // Paid without its transfer is not a cancellation, and a cancellation never pays.
      { transfers: [] },
      { paid: null },
      { paid: { ...proof.paid!, amountAtomic: "1" } },
      { paid: { ...proof.paid!, recipient: rewardTestProfile.token } },
      { paid: { ...proof.paid!, token: rewardTestProfile.payoutWallet } },
      { nonce: "0" },
      { contract: rewardTestProfile.token },
      { blockNumber: "100" },
    ]) {
      f.guards.set(payment.guardNonce, { ...proof, ...patch });
      await assert.rejects(
        f.payments.reconcile(payment.paymentId),
        /reward_(payment|guard)_receipt_mismatch/,
      );
      assert.equal(
        (await f.store.credits(learner.accountId))[0].payment_id,
        payment.paymentId,
      );
    }
    f.guards.set(payment.guardNonce, proof);
    const results = await Promise.all([
      f.payments.reconcile(payment.paymentId),
      f.payments.outcome(payment.paymentId, "attempt_002", "error"),
    ]);
    assert.ok(results.every((r) => r.state === "confirmed"));
    assert.equal(
      (await f.store.credits(learner.accountId))[0].paid_atomic,
      payment.amountAtomic,
    );
    assert.equal(
      (
        await f.store
          .statement("SELECT paid_atomic FROM reward_inventory")
          .first()
      )?.paid_atomic,
      payment.amountAtomic,
    );
  } finally {
    await f.dispose();
  }
});

test("an invariant that fails on a torn read is retried after another batch commits, and stands otherwise", async () => {
  const f = await manualRewardsFixture();
  try {
    // A build without statements commits nothing, so the other writer writes.
    const another = async () => ({
      value: null,
      statements: [
        f.store.statement("UPDATE reward_inventory SET cost_atomic=cost_atomic"),
      ],
    });
    let calls = 0;
    const value = await f.store.atomic(async () => {
      calls++;
      if (calls === 1) {
        // Another writer commits between this build's reads.
        await f.store.atomic(another);
        throw new Error("reward_reservation_corrupt");
      }
      return { value: "retried", statements: [] };
    });
    assert.equal(value, "retried");
    assert.equal(calls, 2);
    let stable = 0;
    await assert.rejects(
      f.store.atomic(async () => {
        stable++;
        throw new Error("reward_reservation_corrupt");
      }),
      /reward_reservation_corrupt/,
    );
    assert.equal(stable, 1);
    // Under sustained contention the invariant itself is reported.
    let contended = 0;
    await assert.rejects(
      f.store.atomic(async () => {
        contended++;
        await f.store.atomic(another);
        throw new Error("reward_reservation_corrupt");
      }),
      /reward_reservation_corrupt/,
    );
    assert.equal(contended, 12);
  } finally {
    await f.dispose();
  }
});
