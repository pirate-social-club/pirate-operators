import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CommunityError, hashText } from "../packages/community/common.ts";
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

test("unclaimed credit expires 30 days after settled_at, refusing claim and palm verification while accepted credits stay claim-safe", async () => {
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
      isRewardCreditExpired("unclaimed", settledAt, settledAt + REWARD_CLAIM_EXPIRY_MS),
      true,
    );
    assert.equal(
      isRewardCreditExpired("accepted", settledAt, settledAt + REWARD_CLAIM_EXPIRY_MS),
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
      items: { credit_id: string; paid_atomic: string; claim: { status: string } }[];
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

    // Singer 1's accepted credit can still be prepared and paid; Singer 2 cannot.
    const s1ClaimRepeat = await call(
      0,
      `/api/rewards/credits/${s1Credits.items[0]!.credit_id}/claim`,
      "POST",
    );
    assert.equal(s1ClaimRepeat.status, 200);
    assert.equal(
      ((await s1ClaimRepeat.json()) as { outcome: string }).outcome,
      "accepted",
    );
    await assert.rejects(
      f.payments.prepare("payment_exp_01", singer2.accountId),
      /reward_payment_credit_limit/,
    );
    assert.equal(singer1.accountId, "learner_01");
  } finally {
    await f.dispose();
  }
});

test("0024_reward_claim_expiry gives previously settled offers a one-time 30-day migration-time grace period", async () => {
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

    const store = new RewardStore(runtime.db, rewardTestProfile);
    await store.init();
    // Simulate a legacy settled offer created before 0024 existed (cutoff 90 days ago).
    const oldCutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    await runtime.db.batch([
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
    await assert.rejects(
      claims.intent(principal),
      /reward_credit_expired/,
    );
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
    assert.equal((await f.claims.readIntent(a, intentA.intent_id)).state, "verified");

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
