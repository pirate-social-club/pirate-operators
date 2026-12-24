import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import {
  REWARD_CLAIM_EXPIRY_MS,
  isRewardCreditExpired,
} from "../packages/rewards/validation.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { communityRuntime } from "./community-runtime.ts";
import {
  manualRewardsFixture,
  rewardHash,
  rewardTestProfile,
} from "./manual-rewards-fixture.ts";

test("settled_at is stamped once in the settlement batch and preserved across retried settlement", async () => {
  const f = await manualRewardsFixture();
  try {
    const input = await f.offer("offer_retry_01", "11");
    f.setCandidates(
      f.principals.slice(0, 2).map((p, i) => ({
        ...p,
        evidenceHash: rewardHash(700 + i),
        completedAt: input.opensAt + 1000,
      })),
    );
    f.setNow(input.cutoffAt + 10_000);
    await f.offers.close(input.offerId);
    const settledAt = input.cutoffAt + 20_000;
    f.setNow(settledAt);
    const first = await f.offers.settle(input.offerId);
    assert.equal(first.state, "settled");
    assert.equal(first.settledAt, settledAt);

    // Advance the clock and retry settlement: original settled_at must stay intact.
    f.setNow(settledAt + 5 * 24 * 60 * 60 * 1000);
    const retried = await f.offers.settle(input.offerId);
    assert.equal(retried.settledAt, settledAt);
    const row = await f.store.offer(input.offerId);
    assert.equal(row.settled_at, settledAt);
  } finally {
    await f.dispose();
  }
});

test("unclaimed credit expires 30 days after settled_at, refusing claim and palm verification while accepted credits stay payable", async () => {
  const f = await manualRewardsFixture();
  try {
    const [singer1, singer2] = f.principals;
    const context = {
      communityId: rewardHash(710) as `0x${string}`,
      origin: "https://community.example",
    };
    const tokens = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
    for (const [i, p] of f.principals.entries()) {
      await f.db
        .prepare(
          "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(
          hashText(tokens[i]!),
          context.communityId,
          context.origin,
          p.accountId,
          `binding_${i}`,
          `csrf_${i}`,
          Date.now() + 365 * 24 * 60 * 60 * 1000,
        )
        .run();
    }
    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: f.provider,
      sources: f.sources,
      now: f.now,
      songs: async () => [{ songKey: rewardHash(500), title: "Expiry song" }],
    };
    async function call(
      who: number,
      path: string,
      method = "GET",
      body: unknown = {},
    ) {
      const headers = new Headers({
        cookie: `__Host-community_session=${tokens[who]!}`,
      });
      if (method !== "GET") {
        headers.set("origin", context.origin);
        headers.set("content-type", "application/json");
        headers.set("x-csrf-token", `csrf_${who}`);
      }
      try {
        return (await rewardsCommunityApi(
          new Request(context.origin + path, {
            method,
            headers,
            ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
          }),
          ports,
          context,
          new Headers(),
        ))!;
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    }

    await f.settle("offer_exp_01", "21");
    const offer = await f.store.offer("offer_exp_01");
    assert.equal(typeof offer.settled_at, "number");
    const settledAt = offer.settled_at!;

    const s1Credits = (await (
      await call(0, "/api/rewards/credits")
    ).json()) as { items: { credit_id: string; claim: { status: string } }[] };
    const s2Credits = (await (
      await call(1, "/api/rewards/credits")
    ).json()) as { items: { credit_id: string; claim: { status: string } }[] };
    assert.equal(s1Credits.items[0]!.claim.status, "unclaimed");
    assert.equal(s2Credits.items[0]!.claim.status, "unclaimed");

    // Singer 1 verifies palm and claims just before the 30-day boundary.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS - 1);
    const intent1Res = await call(
      0,
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(intent1Res.status, 200);
    const intent1 = (await intent1Res.json()) as { intent_id: string };
    f.subjects.set("provider_1", "1001");
    assert.equal(
      (
        await call(
          0,
          `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
          "POST",
        )
      ).status,
      200,
    );
    const claim1Res = await call(
      0,
      `/api/rewards/credits/${s1Credits.items[0]!.credit_id}/claim`,
      "POST",
    );
    assert.equal(claim1Res.status, 200);
    assert.equal(
      ((await claim1Res.json()) as { outcome: string }).outcome,
      "accepted",
    );

    // Operator liabilities before expiry include both accepted and unclaimed.
    const beforeOverview = (await (
      await call(2, "/api/operator/rewards")
    ).json()) as {
      liabilities: {
        total: string;
        unclaimed: string;
        held: string;
        accepted: string;
      };
    };
    assert.deepEqual(beforeOverview.liabilities, {
      total: "1110000",
      unclaimed: "555000",
      held: "0",
      accepted: "555000",
    });

    // Advance exactly 30 days from settled_at: Singer 2's unclaimed share expires.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS);
    assert.equal(
      isRewardCreditExpired(
        "unclaimed",
        settledAt,
        settledAt + REWARD_CLAIM_EXPIRY_MS,
      ),
      true,
    );
    assert.equal(
      isRewardCreditExpired(
        "accepted",
        settledAt,
        settledAt + REWARD_CLAIM_EXPIRY_MS,
      ),
      false,
    );

    const openingsBefore = f.openings();
    const expiredIntentRes = await call(
      1,
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(expiredIntentRes.status, 410);
    assert.deepEqual(await expiredIntentRes.json(), {
      error: "reward_credit_expired",
    });
    assert.equal(
      f.openings(),
      openingsBefore,
      "expired palm verification request must not open a provider session",
    );

    const expiredClaimRes = await call(
      1,
      `/api/rewards/credits/${s2Credits.items[0]!.credit_id}/claim`,
      "POST",
    );
    assert.equal(expiredClaimRes.status, 410);
    assert.deepEqual(await expiredClaimRes.json(), {
      error: "reward_credit_expired",
    });

    // Even if Singer 2 already held a verified subject binding, claiming an expired credit is refused.
    await f.db
      .prepare(
        "INSERT INTO reward_subjects(program_id,account_id,wallet,subject_hash,verified_at) VALUES(?,?,?,?,?)",
      )
      .bind(
        rewardTestProfile.programId,
        singer2.accountId,
        singer2.wallet,
        rewardHash(888),
        settledAt,
      )
      .run();
    const expiredWithSubjectRes = await call(
      1,
      `/api/rewards/credits/${s2Credits.items[0]!.credit_id}/claim`,
      "POST",
    );
    assert.equal(expiredWithSubjectRes.status, 410);
    assert.deepEqual(await expiredWithSubjectRes.json(), {
      error: "reward_credit_expired",
    });

    // Credits API projects expired for Singer 2 and keeps accepted for Singer 1.
    const s2After = (await (
      await call(1, "/api/rewards/credits")
    ).json()) as {
      items: {
        credit_id: string;
        paid_atomic: string;
        claim: { status: string };
      }[];
    };
    assert.equal(s2After.items[0]!.claim.status, "expired");
    assert.equal(s2After.items[0]!.paid_atomic, "0");

    const s1After = (await (
      await call(0, "/api/rewards/credits")
    ).json()) as { items: { claim: { status: string } }[] };
    assert.equal(s1After.items[0]!.claim.status, "accepted");

    // Operator liabilities drop the expired credit while retaining Singer 1's accepted credit.
    const afterOverview = (await (
      await call(2, "/api/operator/rewards")
    ).json()) as {
      liabilities: {
        total: string;
        unclaimed: string;
        held: string;
        accepted: string;
      };
    };
    assert.deepEqual(afterOverview.liabilities, {
      total: "555000",
      unclaimed: "0",
      held: "0",
      accepted: "555000",
    });

    // Singer 1's accepted credit remains payable after Singer 2's credit expires; Singer 2 cannot be paid.
    const fundingHash = rewardHash(255);
    f.transfers.set(fundingHash, {
      ...f.receipt(fundingHash, rewardTestProfile.payoutWallet, "1000000"),
      blockNumber: "90",
      sender: `0x${"77".repeat(20)}`,
    });
    await f.payments.fund("fund_exp_01", fundingHash, 2, {
      kind: "prefunding",
      sourceUsdcAtomic: "0",
      sourceTransactionHash: null,
      feeUsdcAtomic: "0",
    });
    const payment = await f.payments.prepare("pay_exp_s1", singer1.accountId);
    assert.equal(payment.amountAtomic, "555000");
    await f.payments.dispatch(payment.paymentId, "pay", "att_exp_01");
    const payHash = rewardHash(256);
    f.guard(payment, payHash, [f.receipt(payHash, singer1.wallet, "555000")]);
    await f.payments.attach(payment.paymentId, payHash, "att_exp_01");
    assert.equal((await f.payments.reconcile(payment.paymentId)).state, "confirmed");
    await assert.rejects(
      f.payments.prepare("payment_exp_02", singer2.accountId),
      /reward_payment_credit_limit/,
    );
  } finally {
    await f.dispose();
  }
});

test("crossing the 30-day deadline closes already-open intents without polling provider.subject and handles mid-poll crossing cleanly", async () => {
  const f = await manualRewardsFixture();
  try {
    const [singer1, singer2] = f.principals;
    await f.settle("offer_boundary_01", "25");
    const offer = await f.store.offer("offer_boundary_01");
    const settledAt = offer.settled_at!;

    let subjectCalls = 0;
    let advanceDuringPoll = false;
    const claims = new RewardClaims(
      f.store,
      {
        open: f.provider.open,
        subject: async (...args) => {
          subjectCalls += 1;
          if (advanceDuringPoll) {
            // Cross the 30-day deadline while provider.subject is in flight.
            f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS);
          }
          return f.provider.subject(...args);
        },
      },
      f.now,
    );

    // Case A: Singer 2 opens a pending intent 10 seconds before the 30-day deadline
    // (so the 5-minute intent TTL extends PAST the 30-day credit deadline).
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS - 10_000);
    const openIntent = await claims.intent(singer2);
    assert.equal(openIntent.state, "pending");
    f.subjects.set("provider_1", "2002");

    // Cross the 30-day deadline BEFORE calling readIntent(poll=true):
    // must expire the open intent, refuse with 410 reward_credit_expired, and NEVER call provider.subject.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS);
    await assert.rejects(
      claims.readIntent(singer2, openIntent.intent_id, true),
      /reward_credit_expired/,
    );
    assert.equal(
      subjectCalls,
      0,
      "readIntent must not poll provider.subject after the last eligible credit expires",
    );
    const closedRow = await f.store
      .statement(
        "SELECT state, key_hex, launch_url FROM reward_verification_intents WHERE intent_id=?",
        openIntent.intent_id,
      )
      .first<{ state: string; key_hex: string; launch_url: string }>();
    assert.deepEqual(closedRow, { state: "expired", key_hex: "", launch_url: "" });
    const subjectRow = await f.store
      .statement(
        "SELECT 1 AS present FROM reward_subjects WHERE program_id=? AND account_id=?",
        rewardTestProfile.programId,
        singer2.accountId,
      )
      .first();
    assert.equal(subjectRow, null);

    // Case B: Singer 1 opens a pending intent before the deadline, starts polling before
    // the deadline, and the clock crosses the 30-day deadline DURING provider.subject().
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS - 5_000);
    const raceIntent = await claims.intent(singer1);
    assert.equal(raceIntent.state, "pending");
    f.subjects.set("provider_2", "1002");
    advanceDuringPoll = true;
    await assert.rejects(
      claims.readIntent(singer1, raceIntent.intent_id, true),
      /reward_credit_expired/,
    );
    assert.equal(subjectCalls, 1);
    const raceRow = await f.store
      .statement(
        "SELECT state, key_hex, launch_url FROM reward_verification_intents WHERE intent_id=?",
        raceIntent.intent_id,
      )
      .first<{ state: string; key_hex: string; launch_url: string }>();
    assert.deepEqual(raceRow, { state: "expired", key_hex: "", launch_url: "" });
    const raceSubject = await f.store
      .statement(
        "SELECT 1 AS present FROM reward_subjects WHERE program_id=? AND account_id=?",
        rewardTestProfile.programId,
        singer1.accountId,
      )
      .first();
    assert.equal(raceSubject, null);
  } finally {
    await f.dispose();
  }
});

test("pre-0024 database fails closed with reward_schema_migration_required, and 0024 applies migration-time 30-day grace", async () => {
  const runtime = await communityRuntime();
  try {
    const sql0011 = await readFile(
      new URL(
        "../apps/community-wizard/infra/migrations/0011_manual_rewards.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await runtime.db.batch(
      sql0011
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => runtime.db.prepare(s)),
    );
    const wallet = `0x${"55".repeat(20)}`;
    const principal = { accountId: "legacy_winner_01", wallet };
    await runtime.db.batch([
      runtime.db
        .prepare(
          "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,0)",
        )
        .bind(principal.accountId, rewardHash(401)),
      runtime.db
        .prepare(
          "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES('b_legacy',?,'moss',6343,?,0)",
        )
        .bind(principal.accountId, wallet),
    ]);

    // Pre-0024 DB without settled_at column fails closed cleanly on init.
    const store = new RewardStore(runtime.db, rewardTestProfile);
    await assert.rejects(store.init(), /reward_schema_migration_required/);

    // Simulate a legacy settled offer created before 0024 existed (cutoff 90 days ago).
    const oldCutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    await runtime.db.batch([
      runtime.db
        .prepare(
          "INSERT INTO reward_programs(program_id,profile_hash) VALUES(?,?)",
        )
        .bind(rewardTestProfile.programId, hashJson(rewardTestProfile)),
      runtime.db
        .prepare(
          `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,entries_json,winnings_usdc_atomic,payout_atomic,remainder_atomic,settlement_evidence)
           VALUES(?,?,?,?,?,?,?,?,?,?,'settled',?,'500000','500000','0','{}')`,
        )
        .bind(
          rewardTestProfile.programId,
          "offer_legacy_01",
          "7",
          rewardHash(500),
          oldCutoff - 10_000,
          oldCutoff,
          rewardHash(501),
          JSON.stringify(["7"]),
          rewardHash(502),
          JSON.stringify({ mode: "simulated", receiptHash: rewardHash(503) }),
          JSON.stringify([
            {
              accountId: principal.accountId,
              wallet,
              evidenceHash: rewardHash(504),
              completedAt: oldCutoff - 5000,
            },
          ]),
        ),
      runtime.db
        .prepare(
          "INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic) VALUES('credit_legacy_01',?,?,?,?,?)",
        )
        .bind(
          rewardTestProfile.programId,
          "offer_legacy_01",
          principal.accountId,
          wallet,
          "500000",
        ),
    ]);

    const beforeMigration = Date.now();
    const sql0024 = await readFile(
      new URL(
        "../apps/community-wizard/infra/migrations/0024_reward_claim_expiry.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await runtime.db.batch(
      sql0024
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => runtime.db.prepare(s)),
    );
    const afterMigration = Date.now();

    // Verify store.init() succeeds after 0024 applies.
    await store.init();

    const migrated = await store.offer("offer_legacy_01");
    assert.equal(typeof migrated.settled_at, "number");
    assert.ok(
      migrated.settled_at! >= beforeMigration - 2000 &&
        migrated.settled_at! <= afterMigration + 2000,
      "migration-time grace must stamp settled_at at migration time rather than old cutoff_at",
    );

    let now = migrated.settled_at! + REWARD_CLAIM_EXPIRY_MS - 1000;
    let openings = 0;
    const claims = new RewardClaims(
      store,
      {
        open: async () => ({
          id: `prov_${++openings}`,
          launchUrl: `veros://verify?sessionId=prov_${openings}`,
        }),
        subject: async () => null,
      },
      () => now,
    );

    // Still claimable (palm intent allowed) during the 30-day migration grace window.
    const creditBefore = store.creditView(
      (await store.credits(principal.accountId))[0]!,
      now,
    );
    assert.equal(creditBefore.claim.status, "unclaimed");
    const graceIntent = await claims.intent(principal);
    assert.equal(graceIntent.state, "pending");
    assert.equal(openings, 1);

    // Past 30 days from migration time: both claim and palm intent are refused.
    now = migrated.settled_at! + REWARD_CLAIM_EXPIRY_MS;
    const creditAfter = store.creditView(
      (await store.credits(principal.accountId))[0]!,
      now,
    );
    assert.equal(creditAfter.claim.status, "expired");
    await assert.rejects(claims.intent(principal), /reward_credit_expired/);
    assert.equal(openings, 1);
    await assert.rejects(
      claims.claim(principal, "credit_legacy_01"),
      /reward_credit_expired/,
    );
  } finally {
    await runtime.dispose();
  }
});

test("subject_conflict on an active credit never resurrects an already-expired credit into held", async () => {
  const f = await manualRewardsFixture();
  try {
    const [a, b] = f.principals;
    await f.settle("offer_old_01", "31");
    const oldOffer = await f.store.offer("offer_old_01");
    // Advance 31 days so offer_old_01 credits expire, then settle a fresh offer.
    f.setNow(oldOffer.settled_at! + REWARD_CLAIM_EXPIRY_MS + 1000);
    await f.settle("offer_new_01", "32");

    // Singer A verifies palm with subject "777".
    const intentA = await f.claims.intent(a);
    f.subjects.set("provider_1", "777");
    assert.equal(
      (await f.claims.readIntent(a, intentA.intent_id)).state,
      "verified",
    );

    // Singer B scans the same palm ("777") on the fresh offer: conflict holds ONLY the unexpired credit.
    const intentB = await f.claims.intent(b);
    f.subjects.set("provider_2", "777");
    assert.equal(
      (await f.claims.readIntent(b, intentB.intent_id)).state,
      "subject_conflict",
    );

    const bCredits = (await f.store.credits(b.accountId)).map((row) =>
      f.store.creditView(row, f.now()),
    );
    const oldCredit = bCredits.find((c) => c.offer_id === "offer_old_01")!;
    const newCredit = bCredits.find((c) => c.offer_id === "offer_new_01")!;
    assert.equal(oldCredit.claim.status, "expired");
    assert.equal(newCredit.claim.status, "subject_conflict");
  } finally {
    await f.dispose();
  }
});

test("operator overview adds up more than 5,000 active credits, and leaves out the expired ones", async () => {
  const f = await manualRewardsFixture();
  try {
    const context = {
      communityId: rewardHash(601) as `0x${string}`,
      origin: "https://community.example",
      chainId: 6343,
      controller: rewardTestProfile.operatorWallet,
    };
    const singer = f.principals[0]!;
    const operator = f.principals[2]!;
    const opToken = "d".repeat(64);
    await f.db
      .prepare(
        "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        hashText(opToken),
        context.communityId,
        context.origin,
        operator.accountId,
        "binding_2",
        "csrf_op_cap",
        Date.now() + 365 * 24 * 60 * 60 * 1000,
      )
      .run();
    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: f.provider,
      sources: f.sources,
      now: f.now,
      songs: async () => [{ songKey: rewardHash(602), title: "Cap song" }],
    };
    async function operatorOverview() {
      try {
        return (await rewardsCommunityApi(
          new Request(`${context.origin}/api/operator/rewards`, {
            method: "GET",
            headers: { cookie: `__Host-community_session=${opToken}` },
          }),
          ports,
          context,
          new Headers(),
        ))!;
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    }

    // Settle an offer for two singers, then verify and accept only singer 0 (555000 atomic units)
    // and insert 5,001 additional unclaimed credits on that settled offer.
    await f.settle("offer_cap_01", "41");
    const offer = await f.store.offer("offer_cap_01");
    const settledAt = offer.settled_at!;
    const s0Credits = await f.store.credits(singer.accountId);
    assert.equal(s0Credits.length, 1);
    const intent = await f.claims.intent(singer);
    f.subjects.set("provider_1", "9001");
    assert.equal((await f.claims.readIntent(singer, intent.intent_id)).state, "verified");
    assert.equal(
      (await f.claims.claim(singer, s0Credits[0]!.credit_id)).outcome,
      "accepted",
    );

    await f.db.batch([
      f.db.prepare(
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 5001)
         INSERT INTO community_accounts(account_id, author_id, created_at)
         SELECT printf('acct_stale_%05d', n), printf('author_stale_%05d', n), 1 FROM seq`,
      ),
      f.db
        .prepare(
          `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 5001)
           INSERT INTO reward_credits(credit_id, program_id, offer_id, account_id, wallet, amount_atomic, paid_atomic, claim_state)
           SELECT printf('000_cred_stale_%05d', n), ?, 'offer_cap_01', printf('acct_stale_%05d', n),
                  printf('0x%040x', n + 1000), '100000', '0', 'unclaimed' FROM seq`,
        )
        .bind(f.store.program),
    ]);

    // Before expiry every active unpaid credit is owed: 5,001 stale ones and two shares of the drawing.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS - 1000);
    const activeRes = await operatorOverview();
    assert.equal(activeRes.status, 200, await activeRes.clone().text());
    assert.deepEqual(((await activeRes.json()) as { liabilities: unknown }).liabilities, {
      total: "501210000",
      unclaimed: "500655000",
      held: "0",
      accepted: "555000",
    });

    // After 30 days from settled_at, expired unclaimed credits are left out,
    // so the operator overview reports the 555000 accepted payable liability accurately.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS);
    const expiredRes = await operatorOverview();
    assert.equal(expiredRes.status, 200, await expiredRes.clone().text());
    const overview = (await expiredRes.json()) as {
      liabilities: Record<string, string>;
    };
    assert.deepEqual(overview.liabilities, {
      total: "555000",
      unclaimed: "0",
      held: "0",
      accepted: "555000",
    });
  } finally {
    await f.dispose();
  }
});

test("opening intent on poll=true and pending intent on poll=false expire with HTTP 410 after 30 days while preserving pre-expiry opening non-replay", async () => {
  const f = await manualRewardsFixture();
  try {
    const [singer1, singer2] = f.principals;
    const context = {
      communityId: rewardHash(720) as `0x${string}`,
      origin: "https://community.example",
    };
    const cookies = ["e".repeat(64), "f".repeat(64)];
    await f.settle("offer_intent_exp_01", "51");
    const offer = await f.store.offer("offer_intent_exp_01");
    const settledAt = offer.settled_at!;
    const sessionExpiry = Date.now() + 365 * 24 * 60 * 60 * 1000;
    for (const [i, p] of [singer1, singer2].entries()) {
      await f.db
        .prepare(
          "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(
          hashText(cookies[i]!),
          context.communityId,
          context.origin,
          p.accountId,
          `binding_${i}`,
          `csrf_exp_${i}`,
          sessionExpiry,
        )
        .run();
    }

    let openCalls = 0;
    let failOpen = false;
    let subjectCalls = 0;
    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: {
        open: async (
          ...args: Parameters<typeof f.provider.open>
        ) => {
          openCalls += 1;
          if (failOpen) {
            throw new CommunityError("very_transport_uncertain", 503);
          }
          return f.provider.open(...args);
        },
        subject: async (
          ...args: Parameters<typeof f.provider.subject>
        ) => {
          subjectCalls += 1;
          return f.provider.subject(...args);
        },
      },
      sources: f.sources,
      now: f.now,
      songs: async () => [{ songKey: rewardHash(500), title: "Intent expiry" }],
    };
    async function call(
      who: number,
      path: string,
      method = "GET",
      body: unknown = {},
    ) {
      const headers = new Headers({
        cookie: `__Host-community_session=${cookies[who]!}`,
      });
      if (method !== "GET") {
        headers.set("origin", context.origin);
        headers.set("content-type", "application/json");
        headers.set("x-csrf-token", `csrf_exp_${who}`);
      }
      try {
        return (await rewardsCommunityApi(
          new Request(context.origin + path, {
            method,
            headers,
            ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
          }),
          ports,
          context,
          new Headers(),
        ))!;
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    }

    // 10 seconds before the 30-day deadline so the 5-minute intent TTL extends past expiry.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS - 10_000);

    // Singer 1 hits an uncertain open failure, leaving a durable opening row.
    failOpen = true;
    const failedOpenRes = await call(
      0,
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(failedOpenRes.status, 503);
    assert.equal(openCalls, 1);

    // Immediate retry before expiry preserves non-replay state='opening' without calling open() again.
    const retryOpenRes = await call(
      0,
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(retryOpenRes.status, 200);
    const openingView = (await retryOpenRes.json()) as {
      intent_id: string;
      state: string;
      launch_url: string | null;
    };
    assert.equal(openingView.state, "opening");
    assert.equal(openingView.launch_url, null);
    assert.equal(openCalls, 1);
    assert.equal(subjectCalls, 0);

    // Singer 2 opens a pending intent before the deadline.
    failOpen = false;
    const pendingRes = await call(
      1,
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(pendingRes.status, 200);
    const pendingView = (await pendingRes.json()) as {
      intent_id: string;
      state: string;
      launch_url: string | null;
    };
    assert.equal(pendingView.state, "pending");
    assert.ok(pendingView.launch_url?.startsWith("veros://verify?"));
    f.subjects.set("provider_1", "3003");

    // Cross the 30-day expiry boundary while both intents are still within their 5-minute TTL.
    f.setNow(settledAt + REWARD_CLAIM_EXPIRY_MS);

    // Opening intent on poll=true (POST .../complete) must expire in D1 and return 410.
    const openingCompleteRes = await call(
      0,
      `/api/rewards/verification-intents/${openingView.intent_id}/complete`,
      "POST",
    );
    assert.equal(openingCompleteRes.status, 410);
    assert.deepEqual(await openingCompleteRes.json(), {
      error: "reward_credit_expired",
    });

    // Pending intent on poll=false (GET .../verification-intents/:id) must expire in D1 and return 410.
    const pendingReadRes = await call(
      1,
      `/api/rewards/verification-intents/${pendingView.intent_id}`,
      "GET",
    );
    assert.equal(pendingReadRes.status, 410);
    assert.deepEqual(await pendingReadRes.json(), {
      error: "reward_credit_expired",
    });

    assert.equal(
      subjectCalls,
      0,
      "expired opening/pending intent reads must never call provider.subject",
    );

    const openingRow = await f.store
      .statement(
        "SELECT state, key_hex, launch_url FROM reward_verification_intents WHERE intent_id=?",
        openingView.intent_id,
      )
      .first<{ state: string; key_hex: string; launch_url: string }>();
    assert.deepEqual(openingRow, {
      state: "expired",
      key_hex: "",
      launch_url: "",
    });

    const pendingRow = await f.store
      .statement(
        "SELECT state, key_hex, launch_url FROM reward_verification_intents WHERE intent_id=?",
        pendingView.intent_id,
      )
      .first<{ state: string; key_hex: string; launch_url: string }>();
    assert.deepEqual(pendingRow, {
      state: "expired",
      key_hex: "",
      launch_url: "",
    });

    const subjectCount = await f.store
      .statement(
        "SELECT COUNT(*) AS n FROM reward_subjects WHERE program_id=?",
        rewardTestProfile.programId,
      )
      .first<{ n: number }>();
    assert.equal(subjectCount?.n, 0);
  } finally {
    await f.dispose();
  }
});

test("stuck opening intent blocks replay through 29s and recovers at 31s into a fresh 5-minute pending intent and accepted claim", async () => {
  const f = await manualRewardsFixture();
  try {
    const singer = f.principals[0]!;
    const context = {
      communityId: rewardHash(730) as `0x${string}`,
      origin: "https://community.example",
    };
    const sessionCookie = "9".repeat(64);
    await f.settle("offer_opening_ttl_01", "61");
    const offer = await f.store.offer("offer_opening_ttl_01");
    const settledAt = offer.settled_at!;
    await f.db
      .prepare(
        "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        hashText(sessionCookie),
        context.communityId,
        context.origin,
        singer.accountId,
        "binding_0",
        "csrf_opening_ttl",
        Date.now() + 365 * 24 * 60 * 60 * 1000,
      )
      .run();

    let openCalls = 0;
    let failOpen = true;
    const openedExpiresAt: number[] = [];
    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: {
        open: async (...args: Parameters<typeof f.provider.open>) => {
          openCalls += 1;
          openedExpiresAt.push(args[4]);
          if (failOpen) {
            throw new CommunityError("very_transport_uncertain", 503);
          }
          return f.provider.open(...args);
        },
        subject: f.provider.subject,
      },
      sources: f.sources,
      now: f.now,
      songs: async () => [{ songKey: rewardHash(500), title: "Opening TTL song" }],
    };
    async function call(path: string, method = "GET", body: unknown = {}) {
      const headers = new Headers({
        cookie: `__Host-community_session=${sessionCookie}`,
      });
      if (method !== "GET") {
        headers.set("origin", context.origin);
        headers.set("content-type", "application/json");
        headers.set("x-csrf-token", "csrf_opening_ttl");
      }
      try {
        return (await rewardsCommunityApi(
          new Request(context.origin + path, {
            method,
            headers,
            ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
          }),
          ports,
          context,
          new Headers(),
        ))!;
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    }

    const t0 = settledAt + 60_000;
    f.setNow(t0);
    const creditsRes = await call("/api/rewards/credits");
    assert.equal(creditsRes.status, 200);
    const creditsBody = (await creditsRes.json()) as {
      items: { credit_id: string }[];
    };
    const creditId = creditsBody.items[0]!.credit_id;

    // Uncertain provider.open() 503 leaves a durable opening intent with a 30s TTL.
    const failedOpenRes = await call(
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(failedOpenRes.status, 503);
    assert.equal(openCalls, 1);
    assert.equal(openedExpiresAt[0], t0 + 300_000);

    // Even once the provider is healthy, immediate and repeated click-storm retries
    // at +0s, +5s, and +29s return state='opening', launch_url=null without replaying open().
    failOpen = false;
    let stuckIntentId: string | null = null;
    for (const offsetMs of [0, 5_000, 5_000, 29_000]) {
      f.setNow(t0 + offsetMs);
      const retryRes = await call(
        "/api/rewards/claim-verification-intents",
        "POST",
      );
      assert.equal(retryRes.status, 200);
      const retryView = (await retryRes.json()) as {
        intent_id: string;
        state: string;
        launch_url: string | null;
        expires_at: number;
      };
      if (stuckIntentId === null) stuckIntentId = retryView.intent_id;
      assert.equal(retryView.intent_id, stuckIntentId);
      assert.equal(retryView.state, "opening");
      assert.equal(retryView.launch_url, null);
      assert.equal(retryView.expires_at, t0 + 30_000);
      assert.equal(openCalls, 1);
    }

    // At +31s, a new intent request expires the stuck opening row (clearing key_hex)
    // and opens a fresh pending intent with the 5-minute scan window.
    const tRecover = t0 + 31_000;
    f.setNow(tRecover);
    const freshRes = await call(
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(freshRes.status, 200);
    const freshView = (await freshRes.json()) as {
      intent_id: string;
      state: string;
      launch_url: string | null;
      expires_at: number;
    };
    assert.notEqual(freshView.intent_id, stuckIntentId);
    assert.equal(freshView.state, "pending");
    assert.ok(freshView.launch_url?.startsWith("veros://verify?"));
    assert.equal(freshView.expires_at, tRecover + 300_000);
    assert.equal(openCalls, 2);
    assert.equal(openedExpiresAt[1], tRecover + 300_000);

    const expiredOpeningRow = await f.store
      .statement(
        "SELECT state, key_hex, launch_url FROM reward_verification_intents WHERE intent_id=?",
        stuckIntentId!,
      )
      .first<{ state: string; key_hex: string; launch_url: string }>();
    assert.deepEqual(expiredOpeningRow, {
      state: "expired",
      key_hex: "",
      launch_url: "",
    });

    // Complete verification on the fresh intent and claim the reward credit.
    f.subjects.set("provider_1", "4004");
    const completeRes = await call(
      `/api/rewards/verification-intents/${freshView.intent_id}/complete`,
      "POST",
    );
    assert.equal(completeRes.status, 200);
    assert.equal(
      ((await completeRes.json()) as { state: string }).state,
      "verified",
    );

    const claimRes = await call(
      `/api/rewards/credits/${creditId}/claim`,
      "POST",
    );
    assert.equal(claimRes.status, 200);
    assert.equal(
      ((await claimRes.json()) as { outcome: string }).outcome,
      "accepted",
    );
  } finally {
    await f.dispose();
  }
});

test("late provider.open() resolving after the 30s opening window cannot revive an expired opening intent into pending", async () => {
  const f = await manualRewardsFixture();
  try {
    const singer = f.principals[0]!;
    const context = {
      communityId: rewardHash(731) as `0x${string}`,
      origin: "https://community.example",
    };
    const sessionCookie = "8".repeat(64);
    await f.settle("offer_opening_late_01", "62");
    const offer = await f.store.offer("offer_opening_late_01");
    const settledAt = offer.settled_at!;
    await f.db
      .prepare(
        "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        hashText(sessionCookie),
        context.communityId,
        context.origin,
        singer.accountId,
        "binding_0",
        "csrf_opening_late",
        Date.now() + 365 * 24 * 60 * 60 * 1000,
      )
      .run();

    let openCalls = 0;
    let markFirstOpenStarted!: () => void;
    const firstOpenStarted = new Promise<void>((resolve) => {
      markFirstOpenStarted = resolve;
    });
    let releaseFirstOpen!: () => void;
    const firstOpenGate = new Promise<void>((resolve) => {
      releaseFirstOpen = resolve;
    });

    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: {
        open: async (...args: Parameters<typeof f.provider.open>) => {
          openCalls += 1;
          if (openCalls === 1) {
            markFirstOpenStarted();
            await firstOpenGate;
          }
          return f.provider.open(...args);
        },
        subject: f.provider.subject,
      },
      sources: f.sources,
      now: f.now,
      songs: async () => [{ songKey: rewardHash(500), title: "Late open song" }],
    };
    async function call(path: string, method = "GET", body: unknown = {}) {
      const headers = new Headers({
        cookie: `__Host-community_session=${sessionCookie}`,
      });
      if (method !== "GET") {
        headers.set("origin", context.origin);
        headers.set("content-type", "application/json");
        headers.set("x-csrf-token", "csrf_opening_late");
      }
      try {
        return (await rewardsCommunityApi(
          new Request(context.origin + path, {
            method,
            headers,
            ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
          }),
          ports,
          context,
          new Headers(),
        ))!;
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    }

    // Start first claim intent at t0; provider.open() stalls past the 30s opening TTL.
    const t0 = settledAt + 60_000;
    f.setNow(t0);
    const firstPostPromise = call(
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    await firstOpenStarted;

    // Advance to t0 + 31s before releasing the stalled open() (non-raced late return).
    const tLate = t0 + 31_000;
    f.setNow(tLate);
    releaseFirstOpen();

    const firstRes = await firstPostPromise;
    assert.equal(firstRes.status, 200);
    const firstView = (await firstRes.json()) as {
      intent_id: string;
      state: string;
      launch_url: string | null;
      expires_at: number;
    };
    assert.equal(firstView.state, "expired");
    assert.equal(firstView.launch_url, null);
    assert.equal(firstView.expires_at, t0 + 30_000);
    assert.equal(openCalls, 1);

    // The late open() must not revive the expired opening row into pending.
    const firstRowBeforeRetry = await f.store
      .statement(
        "SELECT state, key_hex, launch_url, provider_id FROM reward_verification_intents WHERE intent_id=?",
        firstView.intent_id,
      )
      .first<{
        state: string;
        key_hex: string;
        launch_url: string;
        provider_id: string;
      }>();
    assert.deepEqual(firstRowBeforeRetry, {
      state: "expired",
      key_hex: "",
      launch_url: "",
      provider_id: "",
    });
    const pendingBeforeRetry = await f.store
      .statement(
        "SELECT intent_id FROM reward_verification_intents WHERE program_id=? AND account_id=? AND state='pending'",
        rewardTestProfile.programId,
        singer.accountId,
      )
      .all<{ intent_id: string }>();
    assert.deepEqual(pendingBeforeRetry.results, []);

    // A subsequent Claim at 31s creates a second pending intent while the first stays expired.
    const secondRes = await call(
      "/api/rewards/claim-verification-intents",
      "POST",
    );
    assert.equal(secondRes.status, 200);
    const secondView = (await secondRes.json()) as {
      intent_id: string;
      state: string;
      launch_url: string | null;
      expires_at: number;
    };
    assert.notEqual(secondView.intent_id, firstView.intent_id);
    assert.equal(secondView.state, "pending");
    assert.ok(secondView.launch_url?.startsWith("veros://verify?"));
    assert.equal(secondView.expires_at, tLate + 300_000);
    assert.equal(openCalls, 2);

    const firstRowAfterRetry = await f.store
      .statement(
        "SELECT state, key_hex, launch_url, provider_id FROM reward_verification_intents WHERE intent_id=?",
        firstView.intent_id,
      )
      .first<{
        state: string;
        key_hex: string;
        launch_url: string;
        provider_id: string;
      }>();
    assert.deepEqual(firstRowAfterRetry, {
      state: "expired",
      key_hex: "",
      launch_url: "",
      provider_id: "",
    });
    const pendingAfterRetry = await f.store
      .statement(
        "SELECT intent_id FROM reward_verification_intents WHERE program_id=? AND account_id=? AND state='pending'",
        rewardTestProfile.programId,
        singer.accountId,
      )
      .all<{ intent_id: string }>();
    assert.deepEqual(pendingAfterRetry.results, [
      { intent_id: secondView.intent_id },
    ]);
  } finally {
    await f.dispose();
  }
});
