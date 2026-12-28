import { requireReleased, returnReleaseApi } from "../services/return-hold.ts";
import { plansFolder, returnFiles, returnPermit } from "./fixtures/return-files.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { hashText, CommunityError } from "../packages/community/common.ts";
import type { RewardPayment } from "../packages/rewards/contracts.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import {
  manualRewardsFixture,
  rewardHash,
  rewardTestProfile,
} from "./manual-rewards-fixture.ts";
import {
  rewardCutoffBlock,
  rewardOfferBlocks,
} from "../services/reward-sources.ts";

test("actual account cookies, Origin and CSRF protect credits, verification intents and operator actions", async () => {
  const f = await manualRewardsFixture();
  try {
    const context = {
      communityId: rewardHash(700) as `0x${string}`,
      origin: "https://community.example",
    };
    const tokens = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
    for (const [i, p] of f.principals.entries())
      await f.db
        .prepare(
          "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(
          hashText(tokens[i]),
          context.communityId,
          context.origin,
          p.accountId,
          `binding_${i}`,
          `csrf_${i}`,
          Date.now() + 1000000,
        )
        .run();
    let purchases = 0;
    const hold = { schema: "pirate.community-return-hold/1" as const, copySha256: "a".repeat(64), returnId: "b".repeat(64) };
    const held = { DB: f.db, UPGRADE_HOLD: plansFolder(returnFiles(hold)) };
    // The same site after its hold was lost.
    const lost = { DB: f.db, UPGRADE_HOLD: plansFolder(returnFiles(undefined, returnPermit(hold))) };
    const ports = {
      db: f.db,
      profile: rewardTestProfile,
      chain: f.chain,
      verification: f.provider,
      sources: {
        ...f.sources,
        purchase: (...args: Parameters<typeof f.sources.purchase>) => {
          purchases++;
          return f.sources.purchase(...args);
        },
      },
      now: f.now,
      songs: async () => [{ songKey: rewardHash(500), title: "Fixture song" }],
    };
    async function call(
      who: number | undefined,
      path: string,
      method = "GET",
      body: unknown = {},
      csrf = true,
      origin = context.origin,
      using = ports,
    ) {
      const headers = new Headers();
      if (who !== undefined)
        headers.set("cookie", `__Host-community_session=${tokens[who]}`);
      if (method !== "GET") {
        headers.set("origin", origin);
        headers.set("content-type", "application/json");
        if (csrf && who !== undefined)
          headers.set("x-csrf-token", `csrf_${who}`);
      }
      try {
        return (await rewardsCommunityApi(
          new Request(context.origin + path, {
            method,
            headers,
            ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
          }),
          using,
          context,
          new Headers(),
        ))!;
      } catch (error) {
        if (error instanceof CommunityError)
          return Response.json({ error: error.code }, { status: error.status });
        throw error;
      }
    }
    assert.equal((await call(undefined, "/api/rewards/credits")).status, 401);
    assert.equal((await call(0, "/api/operator/rewards")).status, 403);
    // Operator writes still require CSRF and the canonical origin.
    assert.equal(
      (await call(2, "/api/operator/rewards/audit", "POST", {}, false)).status,
      403,
    );
    assert.equal(
      (
        await call(
          2,
          "/api/operator/rewards/audit",
          "POST",
          {},
          true,
          "https://other.example",
        )
      ).status,
      403,
    );
    // No participant approval route exists: anyone with an account may earn.
    assert.equal(
      (
        await call(2, "/api/operator/rewards/participants", "POST", {
          wallet: f.principals[0].wallet,
        })
      ).status,
      404,
    );
    // A draw request must never be interpreted as a ticket operation.
    const offersPath = "/api/operator/rewards/offers";
    const draw = { mode: "quicknet-6343", round: "34932144" };
    const mixed = await call(2, offersPath, "POST", {
      ...draw,
      offerId: "offer_mixed_01",
      drawingId: "77",
      songKey: rewardHash(500),
      opensAt: f.now() + 1000,
      cutoffAt: f.now() + 10000,
      purchaseHash: rewardHash(1077),
      ticketIds: ["77"],
    });
    assert.equal(mixed.status, 400);
    assert.equal(purchases, 0);
    const state = (id: string) =>
      f.db
        .prepare("SELECT state FROM reward_offers WHERE offer_id=?")
        .bind(id)
        .first<string>("state");
    assert.equal(await state("offer_mixed_01"), null);

    const legacy = await f.offer("offer_legacy_01", "78");
    f.setNow(legacy.cutoffAt);
    const legacyPath = `${offersPath}/${legacy.offerId}`;
    assert.equal(
      (await call(2, legacyPath + "/close", "POST", draw)).status,
      400,
    );
    assert.equal(await state(legacy.offerId), "open");
    // After a return, the attended routes are held as well. Nothing is read from the chain.
    const holding = { ...ports, requireReleased: (work: "drawings" | "payouts") => requireReleased(held, work) };
    const holdLost = { ...ports, requireReleased: (work: "drawings" | "payouts") => requireReleased(lost, work) };
    const fresh = { offerId: "offer_held_01", drawingId: "79", songKey: rewardHash(500), opensAt: f.now() + 1000,
      cutoffAt: f.now() + 10000, purchaseHash: rewardHash(1079), ticketIds: ["79"] };
    const asked = purchases;
    for (const [path, body] of [["", fresh], ["/reserve", {}], ["/resolve-missed", {}], [`/${legacy.offerId}/seal-plan`, {}],
      [`/${legacy.offerId}/confirm-seal`, {}], [`/${legacy.offerId}/close`, {}], [`/${legacy.offerId}/settle`, {}]] as const) {
      const refused = await call(2, offersPath + path, "POST", body, true, context.origin, holding);
      assert.deepEqual([refused.status, await refused.json()], [409, { error: "community_return_drawings_held" }], path);
    }
    assert.deepEqual([purchases, await state(legacy.offerId), await state(fresh.offerId)], [asked, "open", null]);
    // The owner sees every unfinished drawing, although this server signs none.
    const seen = async () => (await returnReleaseApi(new Request(context.origin + "/api/operator/return",
      { headers: { cookie: `__Host-community_session=${tokens[2]}` } }), held, { context, rewards: () => f.store, now: f.now,
      freshController: async () => rewardTestProfile.operatorWallet }))!.drawings;
    assert.deepEqual(await seen(), [{ offerId: legacy.offerId, songKey: legacy.songKey, cutoffAt: legacy.cutoffAt, entries: null }]);
    await f.offers.close(legacy.offerId);
    assert.notEqual((await seen())[0]!.entries, null);
    assert.equal(
      (await call(2, legacyPath + "/settle", "POST", draw)).status,
      400,
    );
    assert.equal(await state(legacy.offerId), "closed");

    await f.settle("offer_0001", "1");
    // The owner blocks the winner: only the way to the prize stays open.
    await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')")
      .bind("blocked:" + f.principals[0].accountId).run();
    const shut = await call(0, "/api/rewards/offers");
    assert.deepEqual([shut.status, await shut.json()], [403, { error: "account_blocked" }]);
    assert.equal((await call(0, "/api/rewards/wallet")).status, 200);
    const page = (await (
      await call(0, "/api/rewards/credits?limit=1")
    ).json()) as { items: { credit_id: string; claim: { status: string } }[] };
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].claim.status, "unclaimed");
    const path = `/api/rewards/credits/${page.items[0].credit_id}/claim`;
    assert.equal((await call(1, path, "POST")).status, 404);
    assert.equal((await call(0, path, "POST", {}, false)).status, 403);
    const intent = (await (
      await call(0, "/api/rewards/claim-verification-intents", "POST")
    ).json()) as { intent_id: string };
    assert.equal(
      (await call(1, `/api/rewards/verification-intents/${intent.intent_id}`))
        .status,
      404,
    );
    f.subjects.set("provider_1", "99");
    assert.equal(
      (
        await call(
          0,
          `/api/rewards/verification-intents/${intent.intent_id}/complete`,
          "POST",
        )
      ).status,
      200,
    );
    const accepted = (await (await call(0, path, "POST")).json()) as {
      outcome: string;
      credit: { paid_atomic: string; claim: { payout_status: string } };
    };
    assert.equal(accepted.outcome, "accepted");
    assert.equal(accepted.credit.paid_atomic, "0");
    assert.equal(accepted.credit.claim.payout_status, "awaiting_payment");
    const overview = (await (
      await call(2, "/api/operator/rewards")
    ).json()) as {
      liabilities: {
        total: string;
        unclaimed: string;
        held: string;
        accepted: string;
      };
    };
    assert.deepEqual(overview.liabilities, {
      total: "1110000",
      unclaimed: "555000",
      held: "0",
      accepted: "555000",
    });
    const fundingHash = rewardHash(250);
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
    const prepared = (await (
      await call(2, "/api/operator/rewards/payments", "POST", {
        id: "payment_001",
        accountId: f.principals[0].accountId,
      })
    ).json()) as RewardPayment;
    const base = `/api/operator/rewards/payments/${prepared.paymentId}`;
    const payout = async () =>
      ((await (await call(0, "/api/rewards/credits")).json()) as {
        items: { claim: { payout_status: string } }[];
      }).items[0].claim.payout_status;
    assert.equal(await payout(), "awaiting_payment");
    // A win names its song and the end of its drawing.
    const [won] = ((await (await call(0, "/api/rewards/credits")).json()) as {
      items: { song_title: string | null; won_at: number }[];
    }).items;
    assert.equal(won.song_title, "Fixture song");
    assert.ok(Number.isSafeInteger(won.won_at) && won.won_at > 0);
    const attempt = { action: "pay", attemptId: "attempt_001" };
    // After a return from a copy, no payout begins until the owner releases them.
    for (const using of [holding, holdLost]) {
      const refused = await call(2, base + "/dispatch", "POST", attempt, true, context.origin, using);
      assert.deepEqual([refused.status, await refused.json()], [409, { error: "community_return_payouts_held" }]);
      assert.equal(await payout(), "awaiting_payment");
    }
    assert.equal(
      (await call(0, base + "/dispatch", "POST", attempt)).status,
      403,
    );
    assert.equal(
      (await call(2, base + "/dispatch", "POST", attempt, false)).status,
      403,
    );
    assert.equal((await call(2, base + "/dispatch", "POST", {})).status, 400);
    const dispatched = (await (
      await call(2, base + "/dispatch", "POST", attempt)
    ).json()) as RewardPayment;
    assert.equal(dispatched.attempts[0].action, "pay");
    // The operator's page can be gone before it saves what the wallet answered.
    assert.equal(await payout(), "unconfirmed");
    const declined = (await (
      await call(2, base + "/outcome", "POST", {
        attemptId: attempt.attemptId,
        outcome: "cancelled",
      })
    ).json()) as RewardPayment;
    assert.equal(declined.state, "review_required");
    assert.equal(await payout(), "unconfirmed");
    // A retry opens the wallet again while the first attempt is still open.
    const again = { action: "pay", attemptId: "attempt_002" };
    assert.equal((await call(2, base + "/dispatch", "POST", again)).status, 200);
    assert.equal(await payout(), "unconfirmed");
    // The payout account cancels it. That moves no money to the member.
    const cancel = { action: "cancel", attemptId: "attempt_003" };
    // What the wallet did is still recorded, and cancelled, while the hold is lost.
    assert.equal((await call(2, base + "/outcome", "POST", { attemptId: "attempt_002", outcome: "unknown" }, true, context.origin, holdLost)).status, 200);
    assert.equal((await call(2, base + "/dispatch", "POST", cancel, true, context.origin, holdLost)).status, 200);
    const cancelling = (await (
      await call(2, base + "/outcome", "POST", { attemptId: "attempt_003", outcome: "approved", hash: rewardHash(251) })
    ).json()) as RewardPayment;
    assert.equal(cancelling.state, "submitted");
    assert.equal(await payout(), "unconfirmed");
    assert.equal((await call(2, base + "/cancel", "POST")).status, 409);
    f.guard(prepared, rewardHash(251));
    assert.equal(
      (
        (await (
          await call(2, base + "/reconcile", "POST")
        ).json()) as RewardPayment
      ).state,
      "cancelled",
    );
    assert.equal(
      (await f.store.credits(f.principals[0].accountId))[0].payment_id,
      null,
    );
    const wallet = (await (await call(0, "/api/rewards/wallet")).json()) as {
      balanceAtomic: string;
      practiceOnly: boolean;
      drawings: { qualified: boolean }[];
    };
    assert.equal(wallet.balanceAtomic, "10000000");
    assert.equal(wallet.practiceOnly, true);
    assert.equal(wallet.drawings[0].qualified, true);
  } finally {
    await f.dispose();
  }
});

test("eligibility readback excludes publications after cutoff even when a lesson completed earlier", async () => {
  const block = await rewardCutoffBlock(
    1n,
    { number: 100n, timestamp: 100n },
    50000,
    async (number) => ({
      number,
      timestamp: number,
      hash: rewardHash(Number(number)) as `0x${string}`,
    }),
  );
  assert.equal(block.number, 49n);
  await assert.rejects(
    rewardCutoffBlock(
      1n,
      { number: 10n, timestamp: 10n },
      50000,
      async (number) => ({
        number,
        timestamp: number,
        hash: rewardHash(1) as `0x${string}`,
      }),
    ),
    /reward_cutoff_not_confirmed/,
  );
});

test("daily publication windows exclude early blocks and do not grow with the program's age", async () => {
  const read = async (number: bigint) => ({
    number,
    timestamp: number,
    hash: rewardHash(Number(number)) as `0x${string}`,
  });
  const range = await rewardOfferBlocks(
    1n,
    { number: 10000000n, timestamp: 10000000n },
    { opensAt: 9000000000, cutoffAt: 9000010000 },
    read,
  );
  assert.equal(range.fromBlock, 9000000n);
  assert.equal(range.head.number, 9000009n);
  const first = await rewardOfferBlocks(
    1n,
    { number: 10n, timestamp: 10n },
    { opensAt: 1000, cutoffAt: 3000 },
    read,
  );
  assert.equal(first.fromBlock, 1n);
  assert.equal(first.head.number, 2n);
  await assert.rejects(
    rewardOfferBlocks(
      1n,
      { number: 2n, timestamp: 10n },
      { opensAt: 1000, cutoffAt: 2000 },
      async (number) => ({
        number,
        timestamp: number === 1n ? 0n : 10n,
        hash: rewardHash(Number(number)) as `0x${string}`,
      }),
    ),
    /reward_window_has_no_confirmed_blocks/,
  );
  await assert.rejects(
    rewardOfferBlocks(
      2n,
      { number: 10n, timestamp: 10n },
      { opensAt: 1000, cutoffAt: 3000 },
      read,
    ),
    /reward_history_starts_after_offer/,
  );
});
