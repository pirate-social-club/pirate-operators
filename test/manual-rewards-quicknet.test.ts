import { installedEvidence } from "./quicknet-installed-evidence.ts";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { bytes32, CommunityError, hashJson, hashText, object } from "../packages/community/common.ts";
import { groupAnchors } from "../packages/rewards/group-anchors.ts";
import { guardedRewardCall } from "../packages/rewards/guard-call.ts";
import { paymentGuardNonce } from "../packages/rewards/guard-chain.ts";
import { PAY_ONCE } from "../packages/rewards/pay-once.ts";
import { minedPaymentGuard } from "./fixtures/quicknet-payment-guard.ts";
import { RewardPayments } from "../packages/rewards/payments.ts";
import { RewardTreasury } from "../packages/rewards/treasury.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import type { RewardSources } from "../packages/rewards/contracts.ts";
import { manualRewardsFixture, rewardHash } from "./manual-rewards-fixture.ts";

async function slotSchema(db: D1Database) {
  await db.prepare(await readFile(new URL("./fixtures/quicknet-slots.sql", import.meta.url), "utf8")).run();
}

async function operatorApi(
  f: Awaited<ReturnType<typeof manualRewardsFixture>>, sources: RewardSources,
) {
  const context = {
    communityId: rewardHash(700) as `0x${string}`,
    origin: "https://community.example",
  };
  const tokens = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
  for (const i of [0, 2])
    await f.db.prepare(
      "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
    ).bind(hashText(tokens[i]), context.communityId, context.origin,
      f.principals[i].accountId, "binding_" + i, "csrf_" + i, Date.now() + 1000000).run();

  return async (path: string, body: object, status = 200, variant = "operator") => {
    const i = variant === "member" ? 0 : 2;
    const headers = new Headers({
      origin: variant === "foreign" ? "https://foreign.example" : context.origin,
      "content-type": "application/json",
    });
    if (variant !== "anonymous") headers.set("cookie", "__Host-community_session=" + tokens[i]);
    if (variant !== "no-csrf") headers.set("x-csrf-token", "csrf_" + i);
    const request = new Request(context.origin + "/api/operator/rewards/offers" + path, {
      headers, ...(variant === "get" ? { method: "GET" } : { method: "POST", body: JSON.stringify(body) }),
    });
    let response;
    try {
      response = await rewardsCommunityApi(request, {
        db: f.db, profile: f.store.profile, chain: f.chain, verification: f.provider,
        sources: variant === "unqualified" ? f.sources : sources,
        songs: async () => [{ songKey: rewardHash(500), title: "Fixture song" }], now: f.now,
      }, context, new Headers());
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      response = Response.json({ error: error.code }, { status: error.status });
    }
    assert.ok(response);
    const result = await response.json();
    assert.equal(response.status, status, path + " " + variant + " " + JSON.stringify(result));
    return result;
  };
}

// The wallet page is told who sang while a draw is undecided. Ways to fail: a
// member who never sang is told to wait, a singer is told nothing, another
// member's take or one outside the window counts, or the chance is not said.
test("6343 the wallet knows who sang before the entries close, and the offer says its chance", async () => {
  const f = await manualRewardsFixture({ mode: "quicknet-6343", ticketWallet: "", quicknet: {
    numerator: "1", denominator: "2", prizeAtomic: "500", delayMs: 600000, sealMarginMs: 60000,
    verifierCodeHash: rewardHash(11),
  } });
  try {
    const context = { communityId: rewardHash(700) as `0x${string}`, origin: "https://community.example" };
    const [singer, other] = f.principals;
    for (const [i, p] of [singer, other].entries())
      await f.db.prepare(
        "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
      ).bind(hashText(String(i).repeat(64)), context.communityId, context.origin,
        p.accountId, "binding_" + i, "csrf_" + i, Date.now() + 1000000).run();
    const opensAt = f.now() - 60_000, cutoffAt = f.now() + 60_000;
    await f.store.init();
    for (const [id, song, entries] of [
      ["offer_open_1", 500, null], ["offer_open_2", 501, null],
      ["offer_shut_1", 502, JSON.stringify([{ accountId: singer.accountId }])],
    ] as const)
      await f.db.prepare(
        "INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,entries_json) VALUES(?,?,?,?,?,?,?,'[]',?,'{}',?,?)",
      ).bind(f.store.program, id, String(song), rewardHash(song), cutoffAt, opensAt, rewardHash(300),
        rewardHash(song + 1000), entries ? "closed" : "open", entries).run();
    const take = (
      wallet: string,
      song: number,
      ended: number,
      n: number,
      extra: { status?: string; lastAudioAt?: number | null; lines?: { status: string; scoreBps: number | null }[] } = {},
    ) => f.db.prepare(
      "INSERT INTO karaoke_state(key,value) VALUES(?,?)",
    ).bind(`publicKaraokeResult:${wallet}:${rewardHash(1)}:${rewardHash(n)}`, JSON.stringify({
      postId: rewardHash(1),
      result: {
        body: {
          songHash: rewardHash(song),
          endedAt: ended / 1000,
          mode: "performance",
          status: extra.status ?? "completed",
          lastAudioAt: extra.lastAudioAt === undefined ? ended / 1000 : extra.lastAudioAt,
          lines: extra.lines ?? [{ status: "assessed", scoreBps: 9000 }],
        },
      },
    })).run();
    const read = async (i: number, path: string) => {
      const response = await rewardsCommunityApi(new Request(context.origin + path, {
        headers: { cookie: "__Host-community_session=" + String(i).repeat(64) },
      }), {
        db: f.db, profile: f.store.profile, chain: f.chain, verification: f.provider,
        sources: f.sources, now: f.now, songs: async () => [],
      }, context, new Headers());
      assert.equal(response!.status, 200);
      return await response!.json() as Record<string, unknown>;
    };
    const drawings = async (i: number) => Object.fromEntries(
      ((await read(i, "/api/rewards/wallet")).drawings as
        { offerId: string; qualified: boolean | null; sung?: boolean; takeDidNotCount?: boolean }[])
        .map((d) => [d.offerId, [d.qualified, d.sung, d.takeDidNotCount]]));
    const nobody = {
      offer_open_1: [null, false, undefined],
      offer_open_2: [null, false, undefined],
      offer_shut_1: [false, undefined, undefined],
    };
    assert.deepEqual(await drawings(1), nobody);
    // Too early and too late never mark a drawing.
    await take(singer.wallet, 501, opensAt - 1000, 1);
    await take(singer.wallet, 501, cutoffAt, 2);
    // An abandoned take or an unscored take in window does not count as Checking.
    await take(singer.wallet, 501, opensAt + 500, 3, { status: "abandoned" });
    await take(singer.wallet, 500, opensAt + 500, 4, { lines: [{ status: "silent", scoreBps: null }] });
    assert.deepEqual(await drawings(0), {
      offer_open_1: [null, false, true],
      offer_open_2: [null, false, true],
      offer_shut_1: [true, undefined, undefined],
    });
    // A later completed take with an assessed line counts for that drawing.
    await take(singer.wallet, 500, opensAt + 1000, 5);
    assert.deepEqual(await drawings(0), {
      offer_open_1: [null, true, undefined],
      offer_open_2: [null, false, true],
      offer_shut_1: [true, undefined, undefined],
    });
    assert.deepEqual(await drawings(1), nobody);
    const { offers } = await read(1, "/api/rewards/offers") as { offers: { chance: unknown }[] };
    assert.equal(offers.length, 2);
    for (const offer of offers) assert.deepEqual(offer.chance, { numerator: "1", denominator: "2" });
  } finally {
    await f.dispose();
  }
});

for (const mode of ["simulated", "live-testnet"] as const) {
  test(mode + " refuses authenticated anchor operations before provider access", async () => {
    const f = await manualRewardsFixture({ mode });
    try {
      const call = await operatorApi(f, {
        ...f.sources,
        purchase: async () => assert.fail("unexpected ticket purchase"),
        winnings: async () => assert.fail("unexpected provider settlement"),
        qualifiers: async () => assert.fail("unexpected roster read"),
      });
      await call("/reserve", { offerId: "group_song_01", songKey: rewardHash(500),
        opensAt: 1794068460000, cutoffAt: 1794070260000, round: "33755832" }, 404);
      await call("/resolve-missed", {}, 404);
      await call("/group_song_01/seal-plan", {}, 404);
      await call("/group_song_01/confirm-seal", { sealHash: rewardHash(301) }, 404);
    } finally {
      await f.dispose();
    }
  });
}

// Independent SHA-256 of canonical JSON arrays, even residue wins at fixture odds.
for (const [output, expected, digest] of [
  [4, "settled", "627e4418d2117ab8712eae6a8c7dd84be32c876373a1f876353c8f1ef4c89ef2"],
  [1, "no_prize", "724382ad37873137452149468837c230f1828ff764c10ba3dc92d145dbbc3f03"],
] as const) {
  test(`6343 group draw: ${expected}, seal restart, frozen entries and palm claim`, { timeout: 60000 }, async () => {
    const f = await manualRewardsFixture({
      mode: "quicknet-6343",
      ticketWallet: "",
      quicknet: {
        numerator: "1",
        denominator: "2",
        prizeAtomic: "500",
        delayMs: 600000, sealMarginMs: 60000,
        verifierCodeHash: rewardHash(11),
      },
    });
    try {
      const sql = await readFile(
        new URL("../apps/community-wizard/infra/migrations/0014_reward_closure_snapshots.sql", import.meta.url),
        "utf8",
      );
      await f.db.prepare(sql.trim()).run();
      await slotSchema(f.db);
      const pin = f.store.profile.resultSourceHash;
      // 30 minutes to sing and 10 minutes from cutoff to the fixed round.
      f.setNow(1794068400000);
      const input = {
        offerId: "group_song_01",
        drawingId: "33755832",
        songKey: rewardHash(500),
        purchaseHash: rewardHash(300),
        ticketIds: [],
        opensAt: 1794068460000,
        cutoffAt: 1794070260000,
      };
      const [a, b] = f.principals;
      const entries = [a, b, a].map((p, i) => ({
        ...p,
        completedAt: input.opensAt + i,
        evidenceHash: rewardHash(i + 1),
      }));
      const proof = {
        chainId: 6343,
        round: input.drawingId,
        signature: "0x" + "aa".repeat(48),
        blockNumber: "123",
        blockHash: rewardHash(50),
        timestampMs: 1794070860000,
        verifierCodeHash: rewardHash(11),
        verified: true,
        chainOutput: rewardHash(output),
      };
      let fault = "", payload = "", scans = 0;
      let next = 7;
      const operator = f.store.profile.operatorWallet;
      const rpc: typeof fetch = async (_url, init) => {
        const { method, params, id } = JSON.parse(String(init?.body));
        const opening = params?.[0] === input.purchaseHash;
        const block = opening ? 90 : 122;
        const sender = fault === "sender" ? a.wallet : operator;
        const common = {
          from: sender, to: operator, blockHash: rewardHash(block),
          blockNumber: "0x" + block.toString(16), transactionIndex: "0x0",
        };
        let result;
        switch (method) {
          case "eth_chainId": result = fault === "chain" ? "0x2105" : "0x18c7"; break;
          case "eth_getTransactionCount": {
            assert.equal(params[0], operator);
            const pending = params[1] === "pending";
            assert.ok(pending || params[1] === "latest" || /^0x[0-9a-f]+$/.test(params[1]));
            result = "0x" + (next + (pending && fault === "busy" ? 1 : 0)).toString(16);
            break;
          }
          case "eth_getBlockByNumber": {
            const n = params[0] === "safe" ? (f.now() < input.opensAt ? 90 : fault === "unsafe" ? 121 : 123) : Number(params[0]);
            const seconds = n === 90 ? 1794068400 : n === 122 ?
              (fault === "late" ? 1794070800 : fault === "after" ? 1794070801 : 1794070320) :
              Math.floor(f.now() / 1000);
            result = {
              number: "0x" + n.toString(16), timestamp: "0x" + seconds.toString(16),
              hash: rewardHash(fault === "fork" && n === 122 ? 999 : n),
              transactions: [n === 90 ? input.purchaseHash : rewardHash(301)],
            };
            break;
          }
          case "eth_getTransactionReceipt":
            result = fault === "missing" ? null : {
              ...common, transactionHash: params[0], status: fault === "failed" ? "0x0" : "0x1",
            };
            break;
          case "eth_getTransactionByHash":
            result = {
              ...common, chainId: "0x18c7", hash: params[0], value: "0x0",
              nonce: opening ? "0x7" : fault === "nonce" ? "0x9" : "0x8",
              input: opening ? hashJson(["pirate.group-open/1", hashJson(f.store.profile), {
                offerId: input.offerId, drawingId: input.drawingId, songKey: input.songKey,
                opensAt: input.opensAt, cutoffAt: input.cutoffAt, resultSources: [pin],
              }]) : fault === "roster" ? rewardHash(5) : payload,
            };
            break;
          default: assert.fail("unexpected method " + method);
        }
        return Response.json({ id, jsonrpc: "2.0", result });
      };
      const source: RewardSources = {
        ...f.sources,
        resultSources: { accepted: [pin], current: pin },
        purchase: async () => assert.fail("ticket purchase"),
        winnings: async () => assert.fail("operator winnings"),
        closure: {
          requires: () => true,
          scan: async () => ({
            entries: ++scans === 1 ? entries : [],
            captured: new Set<string>(),
            evidence: {
              chainId: 6343,
              cutoffNumber: "120",
              cutoffHash: rewardHash(51),
              cutoffTimestampSeconds: "1794070259",
              sources: [{ sourceHash: pin, policyEvidenceHash: rewardHash(1) }],
            },
          }),
          verify: async () => {},
        },
        quicknet: {
          chain: {
            ...f.chain,
            balanceAt: async (p, owner, block) => {
              assert.equal(block, await f.chain.confirmedPosition(p));
              if (fault === "consumedDuringAudit") next = 9;
              return f.chain.balance(p, owner);
            },
          },
          ...groupAnchors(f.store.profile, rpc),
          verifyRound: async () => ({ ...proof }),
        },
      };
      const offers = new RewardOffers(f.store, source, f.now);
      await assert.rejects(offers.attach({ ...input, drawingId: "33755833" }));
      const reserved = () => f.db.prepare(
        "SELECT reserved_atomic FROM reward_inventory",
      ).first<string>("reserved_atomic");
      const { purchaseHash: _receipt, ...terms } = input;
      const competing = { ...terms, offerId: "another_song", songKey: rewardHash(999) };
      const call = await operatorApi(f, source);
      const opening = {
        offerId: input.offerId, songKey: input.songKey, round: input.drawingId,
        opensAt: input.opensAt, cutoffAt: input.cutoffAt,
      };
      const planPath = "/" + input.offerId + "/seal-plan";
      const confirmPath = "/" + input.offerId + "/confirm-seal";
      const confirmation = { sealHash: rewardHash(301) };
      if (expected === "settled") {
        for (const [path, body] of [
          ["/reserve", opening], [planPath, {}], [confirmPath, confirmation],
        ] as const) {
          await call(path, body, 401, "anonymous");
          for (const variant of ["member", "no-csrf", "foreign"])
            await call(path, body, 403, variant);
          await call(path, body, 405, "get");
          await call(path, body, 503, "unqualified");
          await call(path, { ...body, commitment: rewardHash(42) }, 400);
        }
        await call("/reserve", { ...opening, songKey: rewardHash(999) }, 409);
        await call("/reserve", { ...opening, anchorHash: input.purchaseHash }, 400);
        await call("/reserve", { ...opening, round: "33755833" }, 409);
        assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_anchor_slots")
          .first<number>("n"), 0);
      }
      fault = "busy";
      await assert.rejects(offers.reserveOpening(terms), /reward_anchor_nonce/);
      fault = "";
      // Drop the successful response and retry through a fresh handler.
      await call("/reserve", opening);
      const retry = await call("/reserve", opening);
      const reservation = await offers.reserveOpening(terms);
      assert.deepEqual(retry, reservation);
      assert.equal(reservation.openingNonce, "7");
      assert.equal(reservation.sealNonce, "8");
      const resumed = new RewardOffers(f.store, source, f.now);
      assert.deepEqual(await resumed.reserveOpening(terms), reservation);
      await assert.rejects(resumed.reserveOpening(competing), /reward_anchor_busy/);
      next = 8;
      await assert.rejects(offers.attach(input), /reward_reserve_not_funded/);
      const funding = rewardHash(200);
      f.transfers.set(funding, {
        ...f.receipt(funding, f.store.profile.payoutWallet, "500"),
        blockNumber: "90",
        sender: f.store.profile.operatorWallet,
      });
      await f.payments.fund("funding_001", funding, 2, {
        kind: "prefunding", sourceUsdcAtomic: "0",
        sourceTransactionHash: null, feeUsdcAtomic: "0",
      });
      f.setBalance("499");
      await assert.rejects(offers.attach(input), /reward_reserve_not_funded/);
      f.setBalance("500");
      next = 9; // an unrelated transaction has already consumed the reserved seal nonce
      await assert.rejects(offers.attach(input), /reward_anchor_nonce/);
      assert.equal(await reserved(), "0");
      next = 8;
      fault = "busy";
      await assert.rejects(offers.attach(input), /reward_anchor_nonce/);
      fault = "";
      fault = "consumedDuringAudit";
      await assert.rejects(offers.attach(input), /reward_anchor_nonce/);
      assert.equal(await reserved(), "0");
      next = 8;
      fault = "";
      // Simulate interruption after opening inclusion, before local confirmation.
      await call("/reserve", opening, 409);
      await call("", { ...opening, anchorHash: input.purchaseHash });
      await call(planPath, {}, 409);
      await resumed.attach(input);
      await offers.attach(input);
      assert.equal(await reserved(), "500");
      await assert.rejects(offers.attach({
        ...input, offerId: "group_song_02", songKey: rewardHash(501), purchaseHash: rewardHash(400),
      }), /reward_anchor/);
      await assert.rejects(offers.attach({ ...input, offerId: "duplicate_song" }));
      f.setNow(input.cutoffAt);
      const id = input.offerId;
      const closed = await offers.close(id);
      assert.deepEqual(closed.entries, entries.slice(0, 2));
      await assert.rejects(offers.settle(id));
      await call(planPath, {});
      const replayedPlan = await call(planPath, {});
      const plan = await offers.sealPlan(id);
      assert.deepEqual(replayedPlan, plan);
      await call(confirmPath, { ...confirmation, verified: true }, 400);
      payload = plan.commitment;
      f.setNow(1794070340000);
      fault = "fork";
      assert.deepEqual(await call(confirmPath, confirmation, 409), { error: "reward_anchor_inclusion" });
      assert.equal(await f.db.prepare("SELECT seal_hash FROM reward_anchor_slots").first("seal_hash"), null);
      assert.equal((await f.store.offer(id)).settlement_evidence, null);
      fault = "";
      const recovered = new RewardOffers(f.store, source, f.now);
      await recovered.close(id);
      assert.equal(scans, 1);
      assert.deepEqual(await recovered.sealPlan(id), plan);
      assert.equal(plan.beforeMs, 1794070800000);
      for (fault of ["missing", "failed", "chain", "sender", "nonce", "unsafe", "fork", "roster", "late"]) {
        await assert.rejects(recovered.confirmSeal(id, rewardHash(301)), /reward_/, fault);
        assert.equal((await f.store.offer(id)).settlement_evidence, null);
      }
      // Inclusion succeeded but its receipt was unavailable until after reveal.
      fault = "missing";
      await assert.rejects(recovered.confirmSeal(id, rewardHash(301)), /reward_anchor_receipt/);
      f.setNow(proof.timestampMs + 1000);
      const restarted = new RewardOffers(f.store, source, f.now);
      await assert.rejects(restarted.settle(id), /reward_seal_missing/);
      for (fault of ["late", "after", "nonce", "roster", "unsafe", "fork", "missing"]) {
        await assert.rejects(restarted.confirmSeal(id, rewardHash(301)), /reward_anchor_/, fault);
        assert.equal((await f.store.offer(id)).settlement_evidence, null);
        assert.equal(await f.db.prepare("SELECT seal_hash FROM reward_anchor_slots").first("seal_hash"), null);
      }
      fault = "";
      assert.equal(await reserved(), "500");
      assert.equal((await f.store.credits(a.accountId)).length, 0);
      // The receipt already exists remotely. A restart may recover this seal
      // but cannot reserve the sender for another offer until local confirmation.
      next = 9;
      const later = { ...competing, drawingId: "33757032",
        opensAt: input.opensAt + 3600000, cutoffAt: input.cutoffAt + 3600000 };
      await assert.rejects(restarted.reserveOpening(later), /reward_anchor_busy/);
      const [viaRoute, sealed] = await Promise.all([
        call(confirmPath, confirmation), restarted.confirmSeal(id, rewardHash(301)),
      ]);
      assert.deepEqual(viaRoute, sealed);
      assert.equal(sealed.timestampMs, 1794070320000);
      assert.equal(sealed.nonce, reservation.sealNonce);
      assert.equal(scans, 1);
      assert.equal(await reserved(), "500");
      assert.equal(await f.db.prepare("SELECT seal_hash FROM reward_anchor_slots").first("seal_hash"),
        confirmation.sealHash);
      await assert.rejects(restarted.reserveOpening({ ...terms, offerId: "duplicate_draw" }),
        /reward_duplicate_group_draw/);
      const following = await restarted.reserveOpening(later);
      assert.deepEqual(await call(confirmPath, confirmation), sealed);
      await call(confirmPath, { sealHash: rewardHash(302) }, 409);
      assert.equal(following.openingNonce, "9");
      assert.equal(following.sealNonce, "10");
      assert.equal(sealed.blockNumber, "122");
      assert.deepEqual(await offers.confirmSeal(id, rewardHash(301)), sealed);
      await assert.rejects(offers.confirmSeal(id, rewardHash(302)), /reward_seal_conflict/);
      fault = "fork";
      await assert.rejects(offers.settle(id), /reward_anchor/);
      assert.equal(await reserved(), "500");
      fault = "";
      await assert.rejects(offers.settle(id, rewardHash(12)));
      for (const bad of [
        { chainId: 8453 },
        { round: "33755833" },
        { verified: false },
        { verifierCodeHash: rewardHash(12) },
        { timestampMs: proof.timestampMs - 1 },
      ]) {
        const saved = { ...proof };
        Object.assign(proof, bad);
        await assert.rejects(offers.settle(id));
        Object.assign(proof, saved);
        assert.equal((await f.store.offer(id)).state, "closed");
      }
      await call("/" + id + "/settle", { claimHash: rewardHash(12) }, 400);
      await call("/" + id + "/settle", {});
      const result = await offers.settle(id);
      assert.equal(result.state, expected);
      assert.equal(result.winningsUsdcAtomic, null);
      const row = await f.store.offer(id);
      assert.equal(JSON.parse(row.settlement_evidence!).digest, "0x" + digest);
      assert.equal(await reserved(), expected === "settled" ? "500" : "0");
      const restart = new RewardOffers(f.store, source, f.now);
      assert.equal((await restart.settle(id)).state, expected);
      for (const p of [a, b]) {
        const credits = await f.store.credits(p.accountId);
        assert.deepEqual(
          credits.map((c) => c.amount_atomic),
          expected === "settled" ? ["250"] : [],
        );
        if (credits.length) {
          const claim = await f.claims.claim(p, credits[0].credit_id);
          assert.equal(claim.outcome, "verification_missing");
          assert.equal(f.store.creditView(credits[0], input.cutoffAt + 30 * 86400000).claim.status, "expired");
        }
      }
      if (expected === "settled") {
        const intent = await f.claims.intent(a);
        f.subjects.set("provider_1", "77");
        assert.equal((await f.claims.readIntent(a, intent.intent_id)).state, "verified");
        const [credit] = await f.store.credits(a.accountId);
        assert.equal((await f.claims.claim(a, credit.credit_id)).outcome, "accepted");
        const payments = new RewardPayments(f.store, source.quicknet!.chain, f.now, source);
        await payments.prepare("payment_001", a.accountId);
        await payments.cancelPrepared("payment_001");
        assert.equal(await reserved(), "500");
        const payment = await payments.prepare("payment_002", a.accountId);
        // A late receipt rewinds the cursor but cannot erase the completed scan through 100.
        const late = rewardHash(205);
        f.transfers.set(late, {
          ...f.receipt(late, f.store.profile.payoutWallet, "1"),
          sender: f.store.profile.operatorWallet, blockNumber: "99",
        });
        await payments.fund("funding_late", late, 2, {
          kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
        });
        f.setPosition("99");
        await assert.rejects(payments.dispatch(payment.paymentId, "pay", "stale_001"),
          /reward_audit_head_regressed/);
        assert.equal((await payments.reconcile(payment.paymentId)).attempts.length, 0);
        f.setPosition("100");
        // Enough for this payment is insufficient for both liabilities.
        f.setBalance("250");
        await assert.rejects(payments.dispatch(payment.paymentId, "pay", "blocked_001"),
          /reward_reserve_not_funded/);
        assert.equal((await f.store.payment(payment.paymentId)).dispatch_at, null);
        assert.equal(await reserved(), "500");
        f.setBalance("500");
        const dispatched = await payments.dispatch(payment.paymentId, "pay", "attempt_001");
        const nonce = paymentGuardNonce(f.store.program, payment.sender, payment.paymentId);
        assert.equal(dispatched.guardNonce, nonce);
        assert.deepEqual(guardedRewardCall(dispatched, "pay").map((call) => call.address),
          [payment.token, PAY_ONCE.address]);
        assert.equal((await payments.reconcile(payment.paymentId)).state, "awaiting_signature");
        await assert.rejects(payments.prepare("payment_003", a.accountId), /reward_payout_account_busy/);
        await payments.outcome(payment.paymentId, "attempt_001", "unknown");
        assert.equal(await reserved(), "500");
        const outflow = rewardHash(204);
        f.transfers.set(outflow, f.receipt(outflow, b.wallet, "250"));
        f.setPosition("101");
        f.setBalance("250");
        await new RewardTreasury(f.store, f.chain).audit();
        for (const attempt of ["attempt_001", "blocked_002"]) {
          await assert.rejects(payments.dispatch(payment.paymentId, "pay", attempt),
            /reward_unmatched_outgoing/);
        }
        const waiting = await payments.reconcile(payment.paymentId);
        assert.equal(waiting.attempts.length, 1);
        assert.equal(waiting.state, "review_required");
        const cancel = await payments.dispatch(payment.paymentId, "cancel", "cancel_001");
        assert.equal(cancel.attempts.length, 2);
        assert.equal(await reserved(), "500");
        // Original guard proof still wins the race against cancellation.
        const hash = rewardHash(203);
        const transfer = f.receipt(hash, a.wallet, "250");
        const guard = await minedPaymentGuard(transfer, nonce);
        const otherNonce = paymentGuardNonce(f.store.program, payment.sender, "payment_003");
        const wrongGuard = await minedPaymentGuard(transfer, otherNonce);
        const mismatch = new RewardPayments(f.store, {
          ...f.chain, guard: (profile, _requested, minimum, terms) => wrongGuard(profile, otherNonce, minimum, terms),
        }, f.now);
        await assert.rejects(mismatch.recover(payment.paymentId, hash), /reward_guard_receipt_mismatch/);
        const reader = new RewardPayments(f.store, { ...f.chain, guard }, f.now);
        await assert.rejects(reader.recover(payment.paymentId, rewardHash(205)),
          /reward_recovery_guard_not_confirmed/);
        assert.equal((await f.store.payment(payment.paymentId)).state, "awaiting_signature");
        assert.equal(await reserved(), "500");

        // No cancellation callback. Both readers observe the original mined payment
        // before either may commit. Reject a second lookup by either caller.
        const both = Promise.withResolvers<void>();
        let arrivals = 0;
        const restartPayments = () => {
          let used = false;
          return new RewardPayments(f.store, {
            ...f.chain,
            guard: async (profile, requested, minimum, terms) => {
              assert.equal(used, false);
              used = true;
              const evidence = await guard(profile, requested, minimum, terms);
              if (++arrivals === 2) both.resolve();
              await both.promise;
              return evidence;
            },
          }, f.now);
        };
        const manual = restartPayments(), scheduled = restartPayments();
        const [paid, reconciled] = await Promise.all([
          manual.recover(payment.paymentId, hash), scheduled.reconcile(payment.paymentId),
        ]);
        assert.equal(arrivals, 2);
        assert.equal(paid.state, "confirmed");
        assert.equal(paid.transactionHash, hash);
        assert.deepEqual(paid.creditIds, [credit.credit_id]);
        assert.equal(paid.attempts.length, 2);
        assert.deepEqual(reconciled, paid);
        assert.deepEqual(await manual.recover(payment.paymentId, hash), paid);
        await assert.rejects(manual.recover(payment.paymentId, rewardHash(205)),
          /reward_recovery_guard_not_confirmed/);
        assert.equal((await f.store.credits(a.accountId))[0].paid_atomic, "250");
        assert.equal((await f.store.credits(b.accountId))[0].paid_atomic, "0");
        assert.equal(await reserved(), "250");
        f.setNow(input.cutoffAt + 30 * 86400000);
        const [unclaimed] = await f.store.credits(b.accountId);
        await assert.rejects(f.claims.claim(b, unclaimed.credit_id), /reward_credit_expired/);
        await f.claims.expire(async () => f.now());
        await f.claims.expire(async () => f.now());
        assert.equal(await reserved(), "0");
        assert.equal(await f.db.prepare("SELECT paid_atomic FROM reward_inventory")
          .first<string>("paid_atomic"), "250");
      } else {
        assert.equal(await reserved(), "0");
        assert.equal((await restart.close(id)).state, "no_prize");
      }
    } finally {
      await f.dispose();
    }
  });
}


for (const costDuringRead of [false, true]) {
test(costDuringRead
  ? "a cost observed during two in-flight admissions invalidates both balance reads"
  : "one funded pool cannot back two songs or an observed cost at once",
  { timeout: 30000 }, async () => {
  const f = await manualRewardsFixture({
    mode: "quicknet-6343", ticketWallet: "",
    quicknet: {
      numerator: "1", denominator: "2", prizeAtomic: "500", delayMs: 50000, sealMarginMs: 5000,
      verifierCodeHash: rewardHash(11),
    },
  });
  try {
    await slotSchema(f.db);
    const p = f.store.profile;
    const hash = rewardHash(80);
    f.transfers.set(hash, {
      ...f.receipt(hash, p.payoutWallet, "500"), sender: p.operatorWallet, blockNumber: "90",
    });
    await f.payments.fund("funding_001", hash, 2, {
      kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
    });
    const treasury = new RewardTreasury(f.store, f.chain);
    await treasury.audit();
    const cost = rewardHash(81);
    let arrivals = 0;
    const gate = Promise.withResolvers<void>();
    let senderNonce = "7";
    const source: RewardSources = {
      ...f.sources,
      resultSources: { accepted: [p.resultSourceHash], current: p.resultSourceHash },
      closure: {
        requires: () => true,
        scan: async () => assert.fail("no close"),
        verify: async () => assert.fail("no verification"),
      },
      quicknet: {
        chain: {
          ...f.chain,
          async balanceAt(_p, _owner, block) {
            if (costDuringRead) {
              assert.equal(block, "100");
              if (++arrivals === 2) {
                try {
                  f.transfers.set(cost, f.receipt(cost, f.principals[1].wallet, "1"));
                  f.setPosition("101");
                  await treasury.audit();
                  await treasury.cost("expense_01", cost, 2);
                } finally {
                  gate.resolve();
                }
              }
              await gate.promise;
            }
            return "500";
          },
        },
        nextNonce: async () => senderNonce,
        admit: async (offer) => ({ transactionHash: offer.purchaseHash, nonce: "7" }),
        verifySeal: async () => assert.fail("no seal"),
        verifyRound: async () => assert.fail("no draw"),
      },
    };
    const offers = new RewardOffers(f.store, source, f.now);
    const attach = (i: number) => offers.attach({
      offerId: "group_song_" + i, drawingId: "33755832", songKey: rewardHash(i),
      purchaseHash: rewardHash(100 + i), ticketIds: [],
      opensAt: f.now() + 1000, cutoffAt: f.now() + 10000,
    });
    await offers.reserveOpening({
      offerId: "group_song_1", drawingId: "33755832", songKey: rewardHash(1),
      ticketIds: [], opensAt: f.now() + 1000, cutoffAt: f.now() + 10000,
    });
    senderNonce = "8";
    const race = await Promise.allSettled([attach(1), attach(2)]);
    if (costDuringRead) {
      assert.equal(arrivals, 2);
      for (const result of race) {
        assert.equal(result.status, "rejected");
        if (result.status === "rejected") assert.match(String(result.reason), /reward_reserve_not_funded/);
      }
      assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_offers").first<number>("n"), 0);
      const inventory = await f.db.prepare("SELECT cost_atomic,reserved_atomic FROM reward_inventory").first();
      assert.deepEqual(inventory, { cost_atomic: "1", reserved_atomic: "0" });
      return;
    }
    assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
    f.transfers.set(cost, f.receipt(cost, f.principals[1].wallet, "1"));
    f.setPosition("101");
    await treasury.audit();
    await assert.rejects(treasury.cost("expense_01", cost, 2), /reward_cost_exceeds/);
    await assert.rejects(attach(3), /reward_unmatched_outgoing/);
    assert.equal(await f.db.prepare("SELECT COUNT(*) FROM reward_offers").first<number>("COUNT(*)"), 1);
  } finally {
    await f.dispose();
  }
});
}


test("a prize transfer is no expense while a drawing is being opened", async () => {
  const f = await manualRewardsFixture({
    mode: "quicknet-6343", ticketWallet: "",
    quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500",
      delayMs: 50000, sealMarginMs: 5000, verifierCodeHash: rewardHash(11) },
  });
  try {
    await slotSchema(f.db);
    const p = f.store.profile, funding = rewardHash(220), paid = rewardHash(221);
    f.transfers.set(funding, {
      ...f.receipt(funding, p.payoutWallet, "1000"), sender: p.operatorWallet, blockNumber: "90",
    });
    await f.payments.fund("funding_003", funding, 2, {
      kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
    });
    // The copy knows the reserved pair. The chain had not confirmed the opening yet.
    const offers = new RewardOffers(f.store, { ...f.sources,
      resultSources: { accepted: [p.resultSourceHash], current: p.resultSourceHash },
      closure: {
        requires: () => true,
        scan: async () => assert.fail("no close"),
        verify: async () => assert.fail("no verification"),
      },
      quicknet: {
        chain: { ...f.chain, balanceAt: async () => "1000" },
        nextNonce: async () => "7",
        admit: async () => assert.fail("no admission"),
        verifySeal: async () => assert.fail("no seal"),
        verifyRound: async () => assert.fail("no draw"),
      },
    }, f.now);
    const opening = { offerId: "group_song_1", drawingId: "33755832", songKey: rewardHash(1),
      ticketIds: [], opensAt: f.now() + 1000, cutoffAt: f.now() + 10000 };
    await offers.reserveOpening(opening);
    f.transfers.set(paid, { ...f.receipt(paid, f.principals[1].wallet, "500"), payOnce: true });
    f.setPosition("101");
    const treasury = new RewardTreasury(f.store, f.chain);
    assert.equal((await treasury.audit()).unmatched.length, 1);
    await assert.rejects(treasury.cost("expense_02", paid, 2), { code: "reward_cost_drawing_unfinished", status: 409 });
    await f.store.statement(
      `INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
       VALUES(?,?,?,?,?,?,?,'[]',?,'{}','no_prize')`, f.store.program, opening.offerId, opening.drawingId,
      opening.songKey, opening.cutoffAt, opening.opensAt, rewardHash(222), rewardHash(223)).run();
    await treasury.cost("expense_02", paid, 2);
    assert.deepEqual(await treasury.unmatched(), []);
  } finally {
    await f.dispose();
  }
});


test("two funded songs cannot consume the same sender pair or open on a seal slot", async () => {
  const f = await manualRewardsFixture({
    mode: "quicknet-6343", ticketWallet: "",
    quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500",
      delayMs: 50000, sealMarginMs: 5000, verifierCodeHash: rewardHash(11) },
  });
  try {
    await slotSchema(f.db);
    const p = f.store.profile;
    const funding = rewardHash(210);
    f.transfers.set(funding, {
      ...f.receipt(funding, p.payoutWallet, "1000"), sender: p.operatorWallet, blockNumber: "90",
    });
    await f.payments.fund("funding_002", funding, 2, {
      kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
    });
    let senderNonce = "7";
    const source: RewardSources = {
      ...f.sources,
      resultSources: { accepted: [p.resultSourceHash], current: p.resultSourceHash },
      closure: {
        requires: () => true, scan: async () => assert.fail(), verify: async () => assert.fail(),
      },
      quicknet: {
        chain: { ...f.chain, balanceAt: async () => "1000" },
        nextNonce: async () => senderNonce,
        admit: async (offer) => ({ transactionHash: offer.purchaseHash,
          nonce: offer.purchaseHash === rewardHash(88) ? "8" : "7" }),
        verifySeal: async () => assert.fail(), verifyRound: async () => assert.fail(),
      },
    };
    const offers = new RewardOffers(f.store, source, f.now);
    const songs = [1, 2].map(i => ({
      offerId: "funded_song_" + i, drawingId: "33755832", songKey: rewardHash(i),
      ticketIds: [], opensAt: f.now() + 1000, cutoffAt: f.now() + 10000,
    }));
    const slots = await Promise.allSettled(songs.map(song => offers.reserveOpening(song)));
    assert.equal(slots.filter(s => s.status === "fulfilled").length, 1);
    senderNonce = "8";
    const winner = slots.findIndex(s => s.status === "fulfilled");
    const other = songs[1 - winner];
    await assert.rejects(offers.attach({ ...songs[winner], purchaseHash: rewardHash(88) }),
      /reward_anchor_slot/);
    await offers.attach({ ...songs[winner], purchaseHash: rewardHash(87) });
    await assert.rejects(offers.attach({ ...other, purchaseHash: rewardHash(88) }),
      /reward_anchor_slot/);
    assert.equal(await f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic"), "500");
    assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_offers").first<number>("n"), 1);
  } finally {
    await f.dispose();
  }
});

for (const phase of ["opening", "close", "seal"] as const) {
  test("6343 missed " + phase + " requires consumed pair and releases once", async () => {
    const f = await manualRewardsFixture({
      mode: "quicknet-6343", ticketWallet: "",
      quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500",
        delayMs: 600000, sealMarginMs: 60000, verifierCodeHash: rewardHash(11) },
    });
    try {
      await slotSchema(f.db);
      await f.db.prepare((await readFile(new URL(
        "../apps/community-wizard/infra/migrations/0014_reward_closure_snapshots.sql",
        import.meta.url), "utf8")).trim()).run();
      const e = await installedEvidence(f.store.profile, f.chain);
      const { state, opensAt, cutoffAt } = e;
      const pin = f.store.profile.resultSourceHash;
      let fault = "";
      const request: typeof fetch = async (url, init) => {
        const { method, params } = JSON.parse(String(init?.body));
        const body = object(await (await e.request(url, init)).json());
        if (method === "eth_getBlockByNumber" && params[0] === "0x7a") {
          const block = object(body.result);
          block.timestamp = "0x" + ((cutoffAt + 540000) / 1000 - Number(fault === "timely")).toString(16);
          if (fault === "fork") block.hash = rewardHash(92);
        }
        if (method === "eth_getTransactionReceipt" && params[0] === e.seal && fault === "missing")
          body.result = null;
        if (method === "eth_getTransactionByHash" && params[0] === e.seal && fault === "nonce")
          object(body.result).nonce = "0x9";
        return Response.json(body);
      };
      const call = await operatorApi(f, {
        ...f.sources, resultSources: { accepted: [pin], current: pin },
        closure: {
          requires: () => true, verify: async () => {},
          scan: async () => ({ entries: [], captured: new Set<string>(), evidence: {
            chainId: 6343, cutoffNumber: "120", cutoffHash: rewardHash(51),
            cutoffTimestampSeconds: String(cutoffAt / 1000 - 1),
            sources: [{ sourceHash: pin, policyEvidenceHash: rewardHash(1) }],
          } }),
        },
        quicknet: { chain: e.pool, ...groupAnchors(f.store.profile, request),
          verifyRound: async () => assert.fail("no draw for a missed window") },
      });
      const terms = { offerId: "missed_group", songKey: rewardHash(500), opensAt, cutoffAt, round: "34933571" };
      const attach = { ...terms, anchorHash: e.opening };
      const body = { ...attach, nextHash: e.seal };
      const path = "/resolve-missed";
      const future = { ...terms, offerId: "future_group", opensAt: opensAt + 3600000,
        cutoffAt: cutoffAt + 3600000, round: "34934771" };
      f.setNow(state.now);
      state.opening = bytes32(object(await call("/reserve", terms)).commitment);
      state.next = 8;
      state.seal = rewardHash(9);
      if (phase !== "opening") {
        await new RewardPayments(f.store, e.pool, f.now).fund("prefund_missed", e.deposit, 2, {
          kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
        });
        await call("", attach);
        if (phase === "seal") {
          f.setNow(state.now = cutoffAt);
          await call("/missed_group/close", {});
          state.seal = bytes32(object(await call("/missed_group/seal-plan", {})).commitment);
        }
      }
      const held = () => f.db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic");
      f.setNow(state.now = 1797604081000);
      await call(path, body, 403, "member");
      await call(path, { ...body, releasedAtomic: "500" }, 400);
      await call(path, body, 409); // numbered count still 8
      state.next = 9;
      await call(path, { ...body, opensAt: opensAt + 1 }, 409);
      for (fault of ["missing", "nonce", "fork", "timely"]) await call(path, body, 409);
      fault = "";
      await call("/reserve", future, 409);
      const released = phase === "opening" ? "0" : "500";
      assert.equal(await held(), released);
      const [result, retry] = await Promise.all([call(path, body), call(path, body)]);
      const audit = object(result);
      const second = object(audit.second);
      assert.deepEqual(retry, audit);
      assert.equal(audit.reason, "missed_" + phase);
      assert.equal(audit.releasedAtomic, released);
      assert.equal(object(audit.first).transactionHash, e.opening);
      assert.equal(second.transactionHash, e.seal);
      assert.equal(second.timestampMs, cutoffAt + 540000);
      const row = await f.store.offer(terms.offerId);
      assert.deepEqual(JSON.parse(row.settlement_evidence!), audit);
      assert.equal(row.state, "no_prize");
      assert.equal(await held(), "0");
      await call("/missed_group/settle", {}, 409);
      await call("/missed_group/confirm-seal", { sealHash: e.seal }, 409);
      assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_credits").first("n"), 0);
      state.next = 8;
      await call("/reserve", future, 409);
      state.next = 9;
      const next = object(await call("/reserve", future));
      assert.equal(next.openingNonce, "9");
      assert.deepEqual(await call(path, body), audit);
      await call(path, { ...body, nextHash: rewardHash(11) }, 409);
      assert.deepEqual(await call("/reserve", future), next);
      assert.equal(await held(), "0");
    } finally {
      await f.dispose();
    }
  });
}
