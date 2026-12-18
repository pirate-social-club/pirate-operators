// A real Karaoke take qualifies through the packaged rewards routes. The
// reward chain, drawing, funding and verification providers are simulated.
// Stop at a durable prepared payment and prove no dispatch across restart.
import assert from "node:assert/strict";
import type { Address } from "viem";
import type { Web2PrivatePracticeRewardsSelection } from "../../deploy/linux/web2-private-practice-release.ts";
import { hashText } from "../../packages/community/common.ts";
import type {
  RewardCredit,
  RewardOffer,
  RewardPayment,
  RewardsProfile,
  RewardWalletView,
  VerificationIntent,
} from "../../packages/rewards/contracts.ts";
import { createSimulatedRewardExternals } from "./simulated-rewards-externals.ts";

/** A signed-in community account as the activation e2e's signIn() returns it. */
export interface RewardUser {
  wallet: string;
  accountId: string;
  cookie: string;
  csrf: string;
}
type Call = (path: string, init?: RequestInit) => Promise<Response>;
type FixtureReply = { status: number; body: string };

const ORIGINS = {
  chain: "https://reward-chain.test",
  bridge: "https://very-bridge.test",
  verify: "https://very-verify.test",
} as const;
const PREFIX = {
  chain: "/fixture/reward-chain",
  bridge: "/fixture/very-bridge",
  verify: "/fixture/very-verify",
} as const;
const PRIZE_ATOMIC = 5_000_000n;
const FUNDING_FEE_ATOMIC = 50_000n;
// Local six-decimal asset and wallets on the in-process reward ledger.
const address = (byte: string) => ("0x" + byte.repeat(20)) as Address;
const [token, payoutWallet, ticketWallet, conversionSender] = [
  address("71"), address("72"), address("73"), address("79"),
] as const;
const currency = { token, decimals: 6, payoutWallet, ticketWallet };
const VERY_SUBJECT = "9010001";

const ok = async (response: Response, status = 200) => {
  if (response.status !== status) {
    const reply = await response.clone().json().catch(() => ({})) as { error?: string };
    const detail = typeof reply.error === "string" && /^[a-z0-9_]+$/.test(reply.error) ? reply.error : "unexpected_reply";
    assert.equal(response.status, status, detail);
  }
  return response;
};
const json = async <T>(response: Response, status = 200) =>
  (await (await ok(response, status)).json()) as T;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function createPairedRewards(input: {
  operatorWallet: Address;
}) {
  const label = "paired-rewards/1";
  const externals = await createSimulatedRewardExternals(currency);
  const profile: RewardsProfile = {
    schema: "pirate.manual-rewards/1",
    programId: hashText(label + ":program"),
    mode: "simulated",
    chainId: 6343,
    ...currency,
    operatorWallet: input.operatorWallet.toLowerCase(),
    veryAppId: "offline-paired-rewards",
    rpcUrl: ORIGINS.chain + "/rpc",
    // Becomes the Karaoke source. The release builder refuses overlap with
    // the derived Study source and the Dance source hash.
    resultSourceHash: hashText(label + ":karaoke-source"),
  };
  const selection: Web2PrivatePracticeRewardsSelection = {
    profile,
    simulatedPrizeUsdcAtomic: PRIZE_ATOMIC.toString(),
    simulatedVeryBridgeUrl: ORIGINS.bridge + "/api/v1",
    simulatedVeryVerifierUrl: ORIGINS.verify + "/api/v1/verify",
  };
  // Same write headers the installed rewards test uses for these routes.
  const post = (call: Call, origin: string, u: RewardUser, path: string, body: unknown = {}) =>
    call(path, {
      method: "POST",
      headers: { origin, cookie: u.cookie, "x-csrf-token": u.csrf, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const get = (call: Call, u: RewardUser, path: string) =>
    call(path, { headers: { cookie: u.cookie } });

  return {
    selection,
    allowedOrigins: [ORIGINS.chain, ORIGINS.bridge, ORIGINS.verify] as string[],
    routes: (base: string) =>
      (Object.keys(ORIGINS) as Array<keyof typeof ORIGINS>).map((k) => ({
        origin: ORIGINS[k],
        upstream: base + PREFIX[k],
      })),
    async handle(pathname: string, method: string, body: Buffer): Promise<FixtureReply | undefined> {
      if (pathname === PREFIX.chain + "/rpc" && method === "POST") return externals.handleRewardChainRpc(body);
      if (pathname.startsWith(PREFIX.bridge + "/"))
        return externals.handleVeryBridge(method, pathname.slice(PREFIX.bridge.length) || "/", body);
      if (pathname.startsWith(PREFIX.verify + "/"))
        return externals.handleVeryVerify(method, pathname.slice(PREFIX.verify.length) || "/", body);
      return undefined;
    },

    // The take starts after attachment and must finish before the actual cutoff.
    window(takeMs: number, slackMs = 15_000) {
      assert.ok(takeMs > 0 && slackMs >= 2_000 && slackMs <= 30_000, "paired_rewards_window_invalid");
      const opensAt = Date.now() + 4_000;
      return { opensAt, cutoffAt: opensAt + takeMs + slackMs };
    },

    // Restrict this offer to the newly uploaded song and Karaoke result source.
    async attachOffer(p: {
      call: Call; origin: string; operator: RewardUser; learner: RewardUser;
      offerId: string; songKey: string; opensAt: number; cutoffAt: number;
    }) {
      // A learner cannot create an offer or prepare payment.
      await ok(await post(p.call, p.origin, p.learner, "/api/operator/rewards/offers", {}), 403);
      const offer = await json<RewardOffer>(await post(p.call, p.origin, p.operator, "/api/operator/rewards/offers", {
        offerId: p.offerId,
        drawingId: "1",
        songKey: p.songKey,
        opensAt: p.opensAt,
        cutoffAt: p.cutoffAt,
        purchaseHash: hashText(label + ":purchase:" + p.offerId),
        ticketIds: ["1"],
        resultSources: [profile.resultSourceHash],
      }));
      assert.equal(offer.state, "open");
      assert.equal(offer.evidenceMode, "simulated");
      assert.deepEqual(offer.resultSources, [profile.resultSourceHash]);
      const beforeStart = p.opensAt + 1_100 - Date.now();
      if (beforeStart > 0) await sleep(beforeStart);
    },


    async settleClaimPrepare(p: {
      call: Call; origin: string; operator: RewardUser; learner: RewardUser;
      offerId: string; cutoffAt: number;
    }) {
      const wait = p.cutoffAt + 1_100 - Date.now();
      assert.ok(wait <= 30_000, `paired_rewards_cutoff_wait_exceeded:${wait}`);
      if (wait > 0) await sleep(wait);

      const closed = await json<RewardOffer>(
        await post(p.call, p.origin, p.operator, `/api/operator/rewards/offers/${p.offerId}/close`));
      assert.equal(closed.state, "closed");
      assert.deepEqual(closed.entries?.map((e) => [e.accountId, e.wallet]), [[p.learner.accountId, p.learner.wallet]],
        "only the learner's in-window Karaoke take qualifies");
      const settled = await json<RewardOffer>(
        await post(p.call, p.origin, p.operator, `/api/operator/rewards/offers/${p.offerId}/settle`));
      assert.equal(settled.state, "settled");
      assert.equal(settled.payoutAtomic, PRIZE_ATOMIC.toString());
      assert.equal(settled.remainderAtomic, "0");

      // Simulated conversion arrives at the payout wallet on the reward chain.
      const conversionHash = hashText(label + ":conversion:" + p.offerId);
      externals.balances.set(ticketWallet, PRIZE_ATOMIC);
      externals.balances.set(payoutWallet, PRIZE_ATOMIC);
      externals.recordTransfer({
        txHash: conversionHash, blockNumber: externals.headBlock() - 5n, logIndex: 0,
        from: conversionSender, to: payoutWallet, amountAtomic: PRIZE_ATOMIC,
      });
      await ok(await post(p.call, p.origin, p.operator, "/api/operator/rewards/funding", {
        id: "conv_" + p.offerId,
        kind: "conversion",
        hash: conversionHash,
        logIndex: 0,
        sourceUsdcAtomic: (PRIZE_ATOMIC + FUNDING_FEE_ATOMIC).toString(),
        sourceTransactionHash: hashText(label + ":conversion-source:" + p.offerId),
        feeUsdcAtomic: FUNDING_FEE_ATOMIC.toString(),
      }));

      const credits = await json<{ items: RewardCredit[] }>(await get(p.call, p.learner, "/api/rewards/credits"));
      assert.equal(credits.items.length, 1);
      const credit = credits.items[0]!;
      assert.equal(credit.offer_id, p.offerId);
      assert.equal(credit.amount_atomic, PRIZE_ATOMIC.toString());
      assert.equal(credit.claim.status, "unclaimed");

      const intent = await json<VerificationIntent>(
        await post(p.call, p.origin, p.learner, "/api/rewards/claim-verification-intents"));
      assert.ok(intent.launch_url, "verification intent has no launch URL");
      externals.completeVerySession(intent.launch_url, VERY_SUBJECT);
      const verified = await json<VerificationIntent>(await post(p.call, p.origin, p.learner,
        `/api/rewards/verification-intents/${intent.intent_id}/complete`));
      assert.equal(verified.state, "verified");
      const claimed = await json<{ outcome: string }>(await post(p.call, p.origin, p.learner,
        `/api/rewards/credits/${credit.credit_id}/claim`));
      assert.equal(claimed.outcome, "accepted");

      const paymentId = "pay_" + p.offerId;
      await ok(await post(p.call, p.origin, p.learner, "/api/operator/rewards/payments",
        { id: paymentId, accountId: p.learner.accountId }), 403);
      const payment = await json<RewardPayment>(await post(p.call, p.origin, p.operator,
        "/api/operator/rewards/payments", { id: paymentId, accountId: p.learner.accountId }));
      assertPrepared(payment, paymentId, p.learner, credit.credit_id);
      return { paymentId, creditId: credit.credit_id };
    },

    async readBack(p: {
      call: Call; operator: RewardUser; learner: RewardUser;
      offerId: string; paymentId: string; creditId: string;
    }) {
      const wallet = await json<RewardWalletView>(await get(p.call, p.learner, "/api/rewards/wallet"));
      assert.equal(wallet.address, p.learner.wallet);
      assert.equal(wallet.operator, false);
      assert.ok(wallet.drawings.some((d) => d.offerId === p.offerId && d.state === "settled" && d.qualified === true),
        "the learner must qualify for the settled drawing");
      const credits = await json<{ items: RewardCredit[] }>(await get(p.call, p.learner, "/api/rewards/credits"));
      assert.equal(credits.items.length, 1);
      assert.equal(credits.items[0]!.credit_id, p.creditId);
      assert.equal(credits.items[0]!.claim.status, "accepted");
      assert.equal(credits.items[0]!.claim.payout_status, "awaiting_payment");
      assert.equal(credits.items[0]!.payment_id, p.paymentId);
      assert.equal(credits.items[0]!.paid_atomic, "0");
      const overview = await json<{ payments: RewardPayment[]; ready: unknown[] }>(
        await get(p.call, p.operator, "/api/operator/rewards"));
      const payment = overview.payments.find((x) => x.paymentId === p.paymentId);
      assert.ok(payment, "prepared payment missing from the operator overview");
      assertPrepared(payment, p.paymentId, p.learner, p.creditId);
      assert.equal(overview.ready.length, 0, "the accepted credit is already reserved by the payment");
    },
  };
}

function assertPrepared(payment: RewardPayment, paymentId: string, learner: RewardUser, creditId: string) {
  assert.equal(payment.paymentId, paymentId);
  assert.equal(payment.accountId, learner.accountId);
  assert.equal(payment.recipient, learner.wallet);
  assert.equal(payment.sender, payoutWallet);
  assert.equal(payment.amountAtomic, PRIZE_ATOMIC.toString());
  assert.deepEqual(payment.creditIds, [creditId]);
  assert.equal(payment.state, "prepared");
  assert.equal(payment.everDispatched, false);
  assert.equal(payment.transactionHash, null);
  assert.deepEqual(payment.attempts, []);
}
