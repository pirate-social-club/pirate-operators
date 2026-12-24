import { test } from "node:test";
import assert from "node:assert/strict";
import {
  manualRewardsFixture,
  rewardHash,
  rewardTestProfile,
} from "./manual-rewards-fixture.ts";
import {
  rewardProgramScope,
  rewardProfile,
} from "../packages/rewards/validation.ts";
import { RewardTreasury } from "../packages/rewards/treasury.ts";
import { MAX_REWARD_ENTRIES } from "../packages/rewards/offers.ts";
import { resolveRewardQualifiers } from "../services/reward-sources.ts";

test("daily credits remain held until verified; several credits reconcile to one exact payment", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a, b] = f.principals;
    await f.settle("offer_0001", "1");
    f.setPrize("120000");
    await f.settle("offer_0002", "2");
    const credits = await f.store.credits(a.accountId);
    assert.equal(credits.length, 2);
    assert.equal(
      credits.reduce((s, c) => s + BigInt(c.amount_atomic), 0n),
      615000n,
    );
    assert.equal(
      (await f.claims.claim(a, credits[0].credit_id)).outcome,
      "verification_missing",
    );
    await assert.rejects(
      f.claims.claim(b, credits[0].credit_id),
      /reward_credit_not_found/,
    );
    const intent = await f.claims.intent(a);
    assert.equal(f.openings(), 1);
    assert.equal((await f.claims.intent(a)).intent_id, intent.intent_id);
    f.subjects.set("provider_1", "77");
    assert.equal(
      (await f.claims.readIntent(a, intent.intent_id)).state,
      "verified",
    );
    for (const c of credits) {
      assert.equal((await f.claims.claim(a, c.credit_id)).outcome, "accepted");
      assert.equal((await f.claims.claim(a, c.credit_id)).outcome, "accepted");
    }
    await assert.rejects(
      f.payments.prepare("payment_001", a.accountId),
      /reward_reserve_not_funded/,
    );
    const fundingHash = rewardHash(200);
    f.transfers.set(fundingHash, {
      ...f.receipt(fundingHash, rewardTestProfile.payoutWallet, "2000000"),
      blockNumber: "90",
      sender: `0x${"77".repeat(20)}`,
    });
    await f.payments.fund("funding_001", fundingHash, 2, {
      kind: "prefunding",
      sourceUsdcAtomic: "0",
      sourceTransactionHash: null,
      feeUsdcAtomic: "0",
    });
    const prepared = await f.payments.prepare("payment_001", a.accountId);
    assert.equal(prepared.amountAtomic, "615000");
    assert.equal(prepared.creditIds.length, 2);
    await assert.rejects(
      f.payments.prepare("payment_002", a.accountId),
      /reward_payout_account_busy/,
    );
    const cancelled = await f.payments.cancelPrepared(prepared.paymentId);
    assert.equal(cancelled.creditIds.length, 2);
    const payment = await f.payments.prepare("payment_003", a.accountId);
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    assert.equal(
      (await f.store.paymentView(await f.store.payment(payment.paymentId)))
        .attempts.length,
      1,
    );
    await assert.rejects(
      f.payments.cancelPrepared(payment.paymentId),
      /reward_payment_cancellation_needs_reconciliation/,
    );
    const hash = rewardHash(201);
    await assert.rejects(
      f.payments.recover(payment.paymentId, rewardHash(202)),
      /reward_recovery_guard_not_confirmed/,
    );
    assert.equal(
      (await f.store.payment(payment.paymentId)).transaction_hash,
      null,
    );
    await f.payments.attach(payment.paymentId, hash, "attempt_001");
    assert.equal(
      (await f.payments.reconcile(payment.paymentId)).state,
      "submitted",
    );
    f.guard(payment, hash, [f.receipt(hash, a.wallet, "1")]);
    await assert.rejects(
      f.payments.reconcile(payment.paymentId),
      /reward_payment_receipt_mismatch/,
    );
    f.guard(payment, hash, [f.receipt(hash, a.wallet, payment.amountAtomic)]);
    assert.equal(
      (await f.payments.reconcile(payment.paymentId)).state,
      "confirmed",
    );
    await f.payments.reconcile(payment.paymentId);
    const paid = await f.store.credits(a.accountId);
    assert.ok(paid.every((c) => c.paid_atomic === c.amount_atomic));
    assert.equal(
      (await f.store.credits(b.accountId)).reduce(
        (s, c) => s + BigInt(c.paid_atomic),
        0n,
      ),
      0n,
    );
  } finally {
    await f.dispose();
  }
});

test("unmatched outgoing transfers stop new payments; exact operator cost records debit inventory once", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a] = f.principals;
    await f.settle("offer_0001", "1");
    const intent = await f.claims.intent(a);
    f.subjects.set("provider_1", "77");
    await f.claims.readIntent(a, intent.intent_id);
    await f.claims.claim(a, (await f.store.credits(a.accountId))[0].credit_id);
    const fundingHash = rewardHash(210);
    f.transfers.set(fundingHash, {
      ...f.receipt(fundingHash, rewardTestProfile.payoutWallet, "2000000"),
      blockNumber: "90",
      sender: `0x${"77".repeat(20)}`,
    });
    await f.payments.fund("funding_001", fundingHash, 2, {
      kind: "prefunding",
      sourceUsdcAtomic: "0",
      sourceTransactionHash: null,
      feeUsdcAtomic: "0",
    });
    const expenseHash = rewardHash(211);
    f.transfers.set(expenseHash, {
      ...f.receipt(expenseHash, `0x${"88".repeat(20)}`, "1000"),
      blockNumber: "95",
    });
    await assert.rejects(
      f.payments.prepare("payment_001", a.accountId),
      /reward_unmatched_outgoing/,
    );
    const treasury = new RewardTreasury(f.store, f.chain);
    // Rows that an earlier audit stored for empty and self transfers block nothing.
    for (const [n, recipient, amount] of [
      [213, `0x${"88".repeat(20)}`, "0"],
      [214, rewardTestProfile.payoutWallet, "1000"],
    ] as const)
      await f.store
        .statement(
          "INSERT INTO reward_outgoing(program_id,transaction_hash,log_index,receipt_json) VALUES(?,?,2,?)",
          f.store.program,
          rewardHash(n),
          JSON.stringify(f.receipt(rewardHash(n), recipient, amount)),
        )
        .run();
    assert.equal((await treasury.unmatched()).length, 1);
    await treasury.cost("cost_0001", expenseHash, 2);
    await treasury.cost("cost_0001", expenseHash, 2);
    assert.equal((await treasury.unmatched()).length, 0);
    assert.equal(
      (
        await f.store
          .statement("SELECT cost_atomic FROM reward_inventory")
          .first<{ cost_atomic: string }>()
      )?.cost_atomic,
      "1000",
    );
    const payment = await f.payments.prepare("payment_001", a.accountId);
    await f.payments.dispatch(payment.paymentId, "pay", "attempt_001");
    const hash = rewardHash(212);
    f.guard(payment, hash, [f.receipt(hash, a.wallet, payment.amountAtomic)]);
    f.setPosition("101");
    await treasury.audit();
    await assert.rejects(
      treasury.cost("cost_0002", hash, 2),
      /reward_cost_matches_payment/,
    );
    await f.payments.attach(payment.paymentId, hash, "attempt_001");
    await f.payments.reconcile(payment.paymentId);
    assert.equal((await treasury.unmatched()).length, 0);
  } finally {
    await f.dispose();
  }
});

test("one program subject cannot claim another account's allocations; held money is not recycled", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a, b] = f.principals;
    await f.settle("offer_0001", "1");
    for (const [index, p] of [a, b].entries()) {
      const intent = await f.claims.intent(p);
      f.subjects.set(`provider_${index + 1}`, "123");
      const view = await f.claims.readIntent(p, intent.intent_id);
      assert.equal(view.state, index === 0 ? "verified" : "subject_conflict");
    }
    const row = (await f.store.credits(b.accountId))[0];
    assert.equal(
      (await f.claims.claim(b, row.credit_id)).outcome,
      "verification_missing",
    );
    assert.equal(row.amount_atomic, "555000");
    assert.equal(row.paid_atomic, "0");
    const held = await f.claims.intent(a);
    f.setNow(held.expires_at + 1);
    await f.claims.expire();
    const expired = await f.store
      .statement(
        "SELECT key_hex,launch_url,state FROM reward_verification_intents WHERE intent_id=?",
        held.intent_id,
      )
      .first<{ key_hex: string; launch_url: string; state: string }>();
    assert.equal(expired?.key_hex, "");
    assert.equal(expired?.launch_url, "");
    assert.equal(expired?.state, "expired");
  } finally {
    await f.dispose();
  }
});

test("offer windows, duplicate tickets, zero prizes and indivisible remainders preserve accounting", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a, b] = f.principals;
    const input = await f.offer("offer_0001", "1");
    await assert.rejects(
      f.offers.close(input.offerId),
      /reward_cutoff_not_reached/,
    );
    await assert.rejects(
      f.offers.attach({
        ...input,
        offerId: "offer_0002",
        songKey: rewardHash(501),
      }),
      /UNIQUE constraint/,
    );
    f.setCandidates(
      [a, b, a].map((p, i) => ({
        ...p,
        evidenceHash: rewardHash(600 + i),
        completedAt: input.opensAt + 1000,
      })),
    );
    f.setNow(input.cutoffAt);
    f.setPrize("1110001");
    const closed = await f.offers.close(input.offerId);
    assert.equal(closed.entries?.length, 2);
    const settled = await f.offers.settle(input.offerId);
    assert.equal(settled.remainderAtomic, "1");
    assert.equal((await f.offers.attach(input)).state, "settled");
    await f.offers.settle(input.offerId);
    assert.equal((await f.store.credits(a.accountId)).length, 1);
    f.setPrize("0");
    const loss = await f.settle("offer_0003", "3");
    assert.equal((await f.offers.settle(loss.offerId)).state, "no_prize");
    assert.equal((await f.store.credits(a.accountId)).length, 1);
  } finally {
    await f.dispose();
  }
});

test("program scope is stable across claims and profile rejects unsupported networks", () => {
  const scope = rewardProgramScope(rewardTestProfile.programId);
  assert.equal(
    scope.externalNullifier,
    rewardProgramScope(rewardTestProfile.programId).externalNullifier,
  );
  assert.notEqual(scope.scope, rewardProgramScope(rewardHash(5)).scope);
  assert.throws(
    () =>
      rewardProfile(JSON.stringify({ ...rewardTestProfile, chainId: 84532 })),
    /rewards_profile_invalid/,
  );
  assert.deepEqual(
    rewardProfile(JSON.stringify(rewardTestProfile)),
    rewardTestProfile,
  );
});

test("racing payment preparations reserve the learner's credits exactly once", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a] = f.principals;
    await f.settle("offer_0001", "1");
    const intent = await f.claims.intent(a);
    f.subjects.set("provider_1", "77");
    await f.claims.readIntent(a, intent.intent_id);
    await f.claims.claim(a, (await f.store.credits(a.accountId))[0].credit_id);
    const hash = rewardHash(220);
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
    const outcomes = await Promise.allSettled([
      f.payments.prepare("payment_001", a.accountId),
      f.payments.prepare("payment_002", a.accountId),
    ]);
    const wins = outcomes.filter((r) => r.status === "fulfilled");
    assert.equal(wins.length, 1);
    const paid = wins[0];
    assert.equal(paid.status, "fulfilled");
    if (paid.status !== "fulfilled") throw Error("missing result");
    assert.equal(
      (
        await f.store
          .statement("SELECT reserved_atomic FROM reward_inventory")
          .first<{ reserved_atomic: string }>()
      )?.reserved_atomic,
      paid.value.amountAtomic,
    );
    await f.payments.cancelPrepared(paid.value.paymentId);
    assert.equal(
      (
        await f.store
          .statement("SELECT reserved_atomic FROM reward_inventory")
          .first<{ reserved_atomic: string }>()
      )?.reserved_atomic,
      "0",
    );
    assert.equal((await f.store.credits(a.accountId))[0].payment_id, null);
  } finally {
    await f.dispose();
  }
});

test("any signed-in account earns without operator approval, but only from its own MOSS wallet", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a, b] = f.principals;
    const open = await f.offer("offer_open_01", "7");
    f.setCandidates([
      {
        ...a,
        evidenceHash: rewardHash(700),
        completedAt: open.opensAt + 1000,
      },
    ]);
    f.setNow(open.cutoffAt);
    const closed = await f.offers.close("offer_open_01");
    assert.deepEqual(
      closed.entries!.map((e) => e.accountId),
      [a.accountId],
    );
    const approvals = await f.db
      .prepare("SELECT count(*) AS n FROM reward_participants")
      .first<{ n: number }>();
    assert.equal(approvals!.n, 0);
    const foreign = await f.offer("offer_open_02", "8");
    f.setCandidates([
      {
        ...b,
        wallet: a.wallet,
        evidenceHash: rewardHash(701),
        completedAt: foreign.opensAt + 1000,
      },
    ]);
    f.setNow(foreign.cutoffAt);
    await assert.rejects(
      f.offers.close("offer_open_02"),
      /reward_qualifier_wallet_changed/,
    );
  } finally {
    await f.dispose();
  }
});

test("an offer always closes: repeats collapse per account and past the limit the earliest accounts enter, all credited in one settlement", async () => {
  const f = await manualRewardsFixture();
  try {
    const extra = Array.from({ length: MAX_REWARD_ENTRIES + 2 }, (_, i) => ({
      accountId: `singer_${String(i).padStart(4, "0")}`,
      wallet: `0x${(BigInt(i + 1) + 0x1000n).toString(16).padStart(40, "0")}`,
    }));
    for (let i = 0; i < extra.length; i += 50)
      await f.db.batch(
        extra
          .slice(i, i + 50)
          .flatMap((p, j) => [
            f.db
              .prepare(
                "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,0)",
              )
              .bind(p.accountId, rewardHash(5000 + i + j)),
            f.db
              .prepare(
                "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,0)",
              )
              .bind(`binding_singer_${i + j}`, p.accountId, p.wallet),
          ]),
      );
    const open = await f.offer("offer_crowd_01", "9");
    // The last two accounts sang latest; one early account repeats many times.
    const results = extra.map((p, i) => ({
      ...p,
      evidenceHash: rewardHash(10000 + i),
      completedAt: open.opensAt + 10 + i,
    }));
    for (let k = 0; k < 2000; k++)
      results.push({
        ...extra[0],
        evidenceHash: rewardHash(20000 + k),
        completedAt: open.opensAt + 5000 + k,
      });
    f.setCandidates(results);
    f.setNow(open.cutoffAt);
    const closed = await f.offers.close("offer_crowd_01");
    const ids = closed.entries!.map((e) => e.accountId);
    assert.equal(ids.length, MAX_REWARD_ENTRIES);
    assert.deepEqual(
      ids,
      extra
        .slice(0, MAX_REWARD_ENTRIES)
        .map((p) => p.accountId)
        .sort(),
    );
    assert.equal(
      closed.entries!.find((e) => e.accountId === extra[0].accountId)!
        .evidenceHash,
      rewardHash(10000),
      "an account's earliest result is the one entered",
    );
    const settled = await f.offers.settle("offer_crowd_01");
    assert.equal(settled.state, "settled");
    const credits = await f.db
      .prepare("SELECT count(*) AS n FROM reward_credits WHERE offer_id=?")
      .bind("offer_crowd_01")
      .first<{ n: number }>();
    assert.equal(credits!.n, MAX_REWARD_ENTRIES);
  } finally {
    await f.dispose();
  }
});

test("the payout account takes no share of a drawing, and a drawing closed before keeps its result", async () => {
  const f = await manualRewardsFixture();
  try {
    const payout = { accountId: "payout_01", wallet: rewardTestProfile.payoutWallet };
    const crowd = Array.from({ length: MAX_REWARD_ENTRIES }, (_, i) => ({
      accountId: `singer_${String(i).padStart(4, "0")}`,
      wallet: `0x${(i + 0x1000).toString(16).padStart(40, "0")}`,
    }));
    await f.db.batch([payout, ...crowd].flatMap((p, i) => [
      f.db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,0)")
        .bind(p.accountId, rewardHash(5000 + i)),
      f.db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,0)")
        .bind(`binding_payout_${i}`, p.accountId, p.wallet),
    ]));
    const draw = async (id: string, ticket: string, singers: typeof crowd) => {
      const open = await f.offer(id, ticket);
      f.setCandidates(singers.map((p, i) => ({
        ...p, evidenceHash: rewardHash(10000 + i), completedAt: open.opensAt + 10 + i,
      })));
      f.setNow(open.cutoffAt);
      return (await f.offers.close(id)).entries!.map((entry) => entry.accountId);
    };
    const credits = async (id: string) => (await f.db.prepare(
      "SELECT account_id,amount_atomic FROM reward_credits WHERE offer_id=? ORDER BY account_id",
    ).bind(id).all<{ account_id: string; amount_atomic: string }>()).results
      .map((row) => [row.account_id, row.amount_atomic]);

    // It sang first, and pushes nobody out of a full drawing.
    assert.deepEqual(await draw("offer_payout_01", "61", [payout, ...crowd]),
      crowd.map((p) => p.accountId));

    // The others share what it would have taken.
    assert.deepEqual(await draw("offer_payout_02", "62", [payout, ...crowd.slice(0, 2)]),
      ["singer_0000", "singer_0001"]);
    await f.offers.settle("offer_payout_02");
    assert.deepEqual(await credits("offer_payout_02"),
      [["singer_0000", "555000"], ["singer_0001", "555000"]]);

    // Alone, it leaves the whole prize undivided.
    assert.deepEqual(await draw("offer_payout_03", "63", [payout]), []);
    assert.equal((await f.offers.settle("offer_payout_03")).remainderAtomic, "1110000");
    assert.deepEqual(await credits("offer_payout_03"), []);

    // Closed by an earlier release, with the payout account among the entries.
    assert.deepEqual(await draw("offer_payout_04", "64", crowd.slice(0, 1)), ["singer_0000"]);
    const row = await f.store.offer("offer_payout_04");
    const entries = [{ ...JSON.parse(row.entries_json!)[0], ...payout }, ...JSON.parse(row.entries_json!)];
    await f.db.prepare("UPDATE reward_offers SET entries_json=? WHERE offer_id=?")
      .bind(JSON.stringify(entries), "offer_payout_04").run();
    assert.deepEqual((await f.offers.close("offer_payout_04")).entries, entries);
    await f.offers.settle("offer_payout_04");
    assert.deepEqual(await credits("offer_payout_04"),
      [["payout_01", "555000"], ["singer_0000", "555000"]]);
  } finally {
    await f.dispose();
  }
});

test("the live result reader collapses repeats per wallet and resolves accounts in batched reads", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a, b] = f.principals;
    let reads = 0;
    const counted = {
      prepare: (sql: string) => (reads++, f.db.prepare(sql)),
    } as unknown as D1Database;
    const results = [];
    for (let k = 0; k < 3000; k++)
      results.push({
        wallet: a.wallet,
        evidenceHash: rewardHash(30000 + k),
        completedAt: 5000 + k,
      });
    results.push(
      { wallet: b.wallet, evidenceHash: rewardHash(2), completedAt: 4000 },
      { wallet: b.wallet, evidenceHash: rewardHash(1), completedAt: 4000 },
      {
        wallet: `0x${"77".repeat(20)}`,
        evidenceHash: rewardHash(3),
        completedAt: 1,
      },
    );
    const entries = await resolveRewardQualifiers(counted, results);
    assert.equal(reads, 1, "one batched read for three wallets");
    assert.deepEqual(
      entries.map((e) => [e.accountId, e.evidenceHash, e.completedAt]).sort(),
      [
        [a.accountId, rewardHash(30000), 5000],
        [b.accountId, rewardHash(1), 4000],
      ].sort(),
      "unbound wallets are dropped; each wallet keeps its earliest result",
    );
  } finally {
    await f.dispose();
  }
});

test("52 accepted unpaid credits for one account prepare and reconcile cleanly across two sequential batches of 50 and 2", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a] = f.principals;
    for (let i = 1; i <= 52; i++) {
      f.setPrize(String(20000 + i * 200));
      await f.settle(
        `offer_batch_${String(i).padStart(3, "0")}`,
        String(100 + i),
      );
    }
    const intent = await f.claims.intent(a);
    f.subjects.set("provider_1", "5201");
    assert.equal(
      (await f.claims.readIntent(a, intent.intent_id)).state,
      "verified",
    );

    const credits = await f.store.credits(a.accountId);
    assert.equal(credits.length, 52);
    for (const c of credits) {
      assert.equal((await f.claims.claim(a, c.credit_id)).outcome, "accepted");
    }

    const firstExpectedIds = credits.slice(0, 50).map((c) => c.credit_id);
    const secondExpectedIds = credits.slice(50).map((c) => c.credit_id);
    const firstTotal = credits
      .slice(0, 50)
      .reduce((sum, c) => sum + BigInt(c.amount_atomic), 0n);
    const secondTotal = credits
      .slice(50)
      .reduce((sum, c) => sum + BigInt(c.amount_atomic), 0n);
    const grandTotal = firstTotal + secondTotal;

    const fundingHash = rewardHash(400);
    f.transfers.set(fundingHash, {
      ...f.receipt(fundingHash, rewardTestProfile.payoutWallet, "2000000"),
      blockNumber: "90",
      sender: `0x${"77".repeat(20)}`,
    });
    await f.payments.fund("funding_batch_01", fundingHash, 2, {
      kind: "prefunding",
      sourceUsdcAtomic: "0",
      sourceTransactionHash: null,
      feeUsdcAtomic: "0",
    });

    const batch1 = await f.payments.prepare("payment_batch_01", a.accountId);
    assert.equal(batch1.creditIds.length, 50);
    assert.deepEqual(batch1.creditIds, firstExpectedIds);
    assert.equal(batch1.amountAtomic, firstTotal.toString());
    await f.payments.dispatch(batch1.paymentId, "pay", "attempt_batch_01");
    const hash1 = rewardHash(401);
    f.guard(batch1, hash1, [f.receipt(hash1, a.wallet, batch1.amountAtomic)]);
    await f.payments.attach(batch1.paymentId, hash1, "attempt_batch_01");
    assert.equal(
      (await f.payments.reconcile(batch1.paymentId)).state,
      "confirmed",
    );

    const batch2 = await f.payments.prepare("payment_batch_02", a.accountId);
    assert.equal(batch2.creditIds.length, 2);
    assert.deepEqual(batch2.creditIds, secondExpectedIds);
    assert.equal(batch2.amountAtomic, secondTotal.toString());
    assert.notEqual(batch2.guardNonce, batch1.guardNonce);
    const batch1Set = new Set(batch1.creditIds);
    assert.ok(batch2.creditIds.every((id) => !batch1Set.has(id)));
    await f.payments.dispatch(batch2.paymentId, "pay", "attempt_batch_02");
    const hash2 = rewardHash(402);
    f.guard(batch2, hash2, [f.receipt(hash2, a.wallet, batch2.amountAtomic)]);
    await f.payments.attach(batch2.paymentId, hash2, "attempt_batch_02");
    assert.equal(
      (await f.payments.reconcile(batch2.paymentId)).state,
      "confirmed",
    );

    await assert.rejects(
      f.payments.prepare("payment_batch_03", a.accountId),
      /reward_payment_credit_limit/,
    );

    const paidCredits = await f.store.credits(a.accountId);
    assert.equal(paidCredits.length, 52);
    assert.ok(paidCredits.every((c) => c.paid_atomic === c.amount_atomic));
    assert.equal(
      paidCredits.reduce((sum, c) => sum + BigInt(c.paid_atomic), 0n),
      grandTotal,
    );

    const items = await f.store
      .statement(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT credit_id) AS distinct_credits FROM reward_payment_items WHERE payment_id IN (?,?)",
        batch1.paymentId,
        batch2.paymentId,
      )
      .first<{ total: number; distinct_credits: number }>();
    assert.deepEqual(items, { total: 52, distinct_credits: 52 });

    const inventory = await f.store
      .statement(
        "SELECT reserved_atomic, paid_atomic FROM reward_inventory WHERE program_id=?",
        f.store.program,
      )
      .first<{ reserved_atomic: string; paid_atomic: string }>();
    assert.deepEqual(inventory, {
      reserved_atomic: "0",
      paid_atomic: grandTotal.toString(),
    });
  } finally {
    await f.dispose();
  }
});
