import assert from "node:assert/strict";
import { activityViews, claimCard } from "../apps/web/src/wallet/established/winnings-model.ts";
import { hashText } from "../packages/community/common.ts";
import type {
  RewardChain, RewardCreditList, RewardPayment, RewardsProfile, RewardWalletView, VerificationIntent,
} from "../packages/rewards/contracts.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import { minedPaymentGuard } from "./fixtures/quicknet-payment-guard.ts";
import { publisherChangeJourney, type PublisherChange } from "./quicknet-publisher-change-journey.ts";

type Session = { accountId: string; wallet: string; cookie: string; csrf: string };

export async function walletJourney(input: {
  origin: string; signer: Session; learner: Session; peer: Session; offerId: string;
  cutoffAt: number; state: { now: number }; pool: RewardChain; veryUrls: string[];
  checkPending: (chain: RewardChain, nonce: string) => Promise<void>;
  db: D1Database; profile: RewardsProfile; send: (request: Request, chain: RewardChain, away: boolean) => Promise<Response>;
  /** How often the Karaoke operator was asked. */
  probes: () => number;
  /** Set when the community changes its publisher after the claim is accepted. */
  publisherChange?: PublisherChange;
}) {
  const { origin, signer, learner, peer, offerId, cutoffAt, state, veryUrls, db } = input;
  let mined: RewardChain["guard"] | undefined;
  const chain: RewardChain = {
    ...input.pool,
    position: async () => "37893625",
    guard: async (...args) => mined ? mined(...args) : null,
    balance: async (profile, owner) => {
      if (owner === profile.payoutWallet) return mined ? "250" : "500";
      assert.ok(owner === learner.wallet || owner === peer.wallet);
      return mined && owner === learner.wallet ? "250" : "0";
    },
  };
  function send(user: Session, path: string, body?: object, owner = user.accountId, away = false) {
    return input.send(new Request(origin + path, {
      method: body ? "POST" : "GET",
      headers: { cookie: user.cookie, origin, "x-csrf-token": user.csrf,
        ...(body ? { "content-type": "application/json" } : { "x-pirate-reward-owner": owner }) },
      body: body ? JSON.stringify(body) : undefined,
    }), chain, away);
  }
  async function call<T>(user: Session, path: string, body?: object, status = 200,
    owner = user.accountId): Promise<T> {
    const response = await send(user, path, body, owner);
    assert.equal(response.status, status, path + " returned " + response.status);
    return await response.json() as T;
  }
  const credits = "/api/rewards/credits?limit=100";
  async function credit(user: Session) {
    const list = await call<RewardCreditList & { accountId: string }>(user, credits);
    assert.equal(list.accountId, user.accountId);
    assert.equal(list.object, "reward_credit_list");
    assert.equal(list.next_cursor, null);
    assert.equal(list.items.length, 1);
    const row = list.items[0]!;
    assert.equal(row.account_id, user.accountId);
    assert.equal(row.offer_id, offerId);
    assert.equal(row.amount_atomic, "250");
    assert.equal(row.chain_id, 6343);
    return row;
  }
  async function wallet(user: Session, balance: string) {
    const view = await call<RewardWalletView & { accountId: string }>(user, "/api/rewards/wallet");
    assert.equal(view.accountId, user.accountId);
    assert.equal(view.address, user.wallet);
    assert.equal(view.chainId, 6343);
    assert.equal(view.operator, false);
    assert.equal(view.balanceAtomic, balance);
    assert.equal(view.drawings.find(d => d.offerId === offerId)?.qualified, true);
  }
  const reserved = () => db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic");
  await wallet(learner, "0");
  await wallet(peer, "0");
  const first = await credit(learner), omitted = await credit(peer);
  assert.notEqual(first.credit_id, omitted.credit_id);
  for (const row of [first, omitted]) {
    assert.equal(row.claim.status, "unclaimed");
    assert.equal(row.paid_atomic, "0");
    assert.equal(row.payment_id, null);
  }
  await call(peer, credits, undefined, 403, learner.accountId);
  const claim = (id: string) => "/api/rewards/credits/" + id + "/claim";
  await call(peer, claim(first.credit_id), {}, 404);
  const submit = () => call<{ outcome: string }>(learner, claim(first.credit_id), {});
  assert.equal((await submit()).outcome, "verification_missing");
  assert.deepEqual(veryUrls, []);
  const open = "/api/rewards/claim-verification-intents";
  // Missing the palm session does not forfeit the share before the offer deadline.
  const abandoned = await call<VerificationIntent>(learner, open, {});
  const deadline = cutoffAt + 30 * 86400000;
  state.now = deadline - 2;
  assert.ok(abandoned.expires_at < state.now);
  const intent = await call<VerificationIntent>(learner, open, {});
  assert.notEqual(intent.intent_id, abandoned.intent_id);
  const stale = await call<VerificationIntent>(learner,
    "/api/rewards/verification-intents/" + abandoned.intent_id + "/complete", {});
  assert.equal(stale.state, "expired");
  assert.equal(stale.launch_url, null);
  assert.equal((await call<VerificationIntent>(learner, open, {})).intent_id, intent.intent_id);
  const read = "/api/rewards/verification-intents/" + intent.intent_id;
  assert.equal((await call<VerificationIntent>(learner, read)).state, "pending");
  for (let n = 0; n < 2; n++)
    assert.equal((await call<VerificationIntent>(learner, read + "/complete", {})).state, "verified");
  for (let n = 0; n < 2; n++) assert.equal((await submit()).outcome, "accepted");
  assert.equal((await credit(learner)).claim.status, "accepted");
  if (input.publisherChange)
    return publisherChangeJourney({
      origin, signer, learner, peer, db, pool: input.pool, change: input.publisherChange,
      creditId: first.credit_id, unclaimedId: omitted.credit_id,
    });
  const payments = "/api/operator/rewards/payments";
  const prepare = { id: "pay_group_001", accountId: learner.accountId };
  await call(learner, payments, prepare, 403);
  const prepareAgain = () => call<RewardPayment>(signer, payments, prepare);
  const payment = await prepareAgain();
  assert.equal(payment.state, "prepared");
  assert.equal(payment.chainId, 6343);
  assert.equal(payment.recipient, learner.wallet);
  assert.equal(payment.amountAtomic, "250");
  assert.deepEqual(payment.creditIds, [first.credit_id]);
  assert.deepEqual(await prepareAgain(), payment);
  const path = payments + "/" + payment.paymentId;
  const attemptId = "attempt_group_01", hash = hashText("group-payout");
  await call(signer, path + "/dispatch", { attemptId, action: "pay" });
  const ack = { attemptId, outcome: "approved", hash };
  const acknowledge = () => call<RewardPayment>(signer, path + "/outcome", ack);
  const submitted = await acknowledge();
  assert.deepEqual(await acknowledge(), submitted);
  assert.equal(submitted.state, "submitted");
  assert.equal(submitted.transactionHash, null);
  assert.equal(submitted.attempts.length, 1);
  assert.equal(submitted.attempts[0]!.transactionHash, hash);
  await call(signer, path + "/outcome", { ...ack, hash: hashText("different") }, 409);
  const waiting = await credit(learner);
  assert.equal(waiting.claim.payout_status, "sending");
  assert.equal(waiting.paid_atomic, "0");
  assert.equal(await reserved(), "500");

  await input.checkPending(chain, payment.guardNonce);
  assert.deepEqual(await credit(learner), waiting);
  assert.equal(await reserved(), "500");

  // While the Karaoke operator is away, a sent payment can still be followed,
  // cancelled and settled. No new payment or claim is taken.
  async function away<T>(user: Session, route: string, body?: object, status = 200): Promise<T> {
    const response = await send(user, route, body, user.accountId, true);
    assert.equal(response.status, status, route + " returned " + response.status);
    return await response.json() as T;
  }
  assert.deepEqual((await away<RewardCreditList>(learner, credits)).items, [waiting]);
  assert.equal((await away<RewardWalletView>(learner, "/api/rewards/wallet")).address, learner.wallet);
  const page = await away<{ payments: RewardPayment[] }>(signer, "/api/operator/rewards");
  assert.deepEqual(page.payments, [submitted]);
  // The list of winners never asks the operator, whether it is there or not.
  const asked = input.probes();
  const prizes = async (read: typeof call) => (await read<{ drawings: { winners: { id: string; state: string }[] }[] }>(
    signer, "/api/operator/rewards/winners")).drawings.flatMap((drawing) => drawing.winners)
    .find((winner) => winner.id === waiting.credit_id)?.state;
  assert.equal(await prizes(call), "paying");
  assert.equal(await prizes(away), "paying");
  assert.equal(input.probes(), asked);
  assert.deepEqual(await away(signer, path + "/outcome", ack), submitted);
  assert.deepEqual(await away(signer, path + "/reconcile", {}), submitted);
  for (const [user, route, body] of [
    [signer, path + "/dispatch", { attemptId: "attempt_group_02", action: "pay" }],
    [signer, payments, prepare],
    [peer, claim(omitted.credit_id), {}],
  ] as const)
    assert.equal((await away<{ error: string }>(user, route, body, 503)).error,
      "web2_quicknet_publication_authority_conflict");
  const cancelling = await away<RewardPayment>(signer, path + "/dispatch",
    { attemptId: "attempt_group_03", action: "cancel" });
  assert.equal(cancelling.attempts.length, 2);
  assert.equal(await prizes(away), "finish");

  // Only a confirmed guard receipt can turn acknowledgement into payment.
  mined = await minedPaymentGuard({
    chainId: 6343, sender: payment.sender, recipient: learner.wallet, token: payment.token,
    transactionHash: hash, blockHash: hashText("block-37893626"), blockNumber: "37893626",
    logIndex: 2, amountAtomic: "250",
  }, payment.guardNonce);
  // The server commits, but the operator loses the response before decoding it.
  const lost = await send(signer, path + "/outcome", ack, signer.accountId, true);
  await lost.body?.cancel();
  assert.equal((await credit(learner)).claim.payout_status, "confirmed");
  assert.equal(await reserved(), "250");
  const paid = await acknowledge();
  assert.equal(paid.state, "confirmed");
  assert.equal(paid.transactionHash, hash);
  assert.equal(paid.guardNonce, payment.guardNonce);
  assert.equal(paid.attempts.length, 2);
  assert.deepEqual(await acknowledge(), paid);
  assert.deepEqual(await call(signer, path + "/reconcile", {}), paid);
  assert.deepEqual(await prepareAgain(), paid);
  const settled = await credit(learner);
  assert.equal(settled.payment_id, payment.paymentId);
  assert.equal(settled.paid_atomic, "250");
  assert.equal(settled.claim.payout_status, "confirmed");
  await wallet(learner, "250");
  await wallet(peer, "0");
  state.now = deadline - 1;
  const held = await credit(peer);
  assert.deepEqual(held, omitted);
  assert.deepEqual(claimCard([held])?.creditIds, [held.credit_id]);
  assert.equal(held.claim.claim_by, deadline);
  assert.equal(claimCard([held], "en", deadline - 1)?.line, "Less than an hour left");
  assert.equal(await reserved(), "250");
  const pending = await call<VerificationIntent>(peer, open, {});
  assert.equal(pending.state, "pending");
  assert.ok(pending.expires_at > deadline);
  const complete = "/api/rewards/verification-intents/" + pending.intent_id + "/complete";
  state.now = deadline;
  const denied = await call<{ error: string }>(peer, complete, {}, 410);
  assert.equal(denied.error, "reward_credit_expired");
  const retry = await call<VerificationIntent>(peer, complete, {});
  assert.equal(retry.state, "expired");
  assert.equal(retry.launch_url, null);
  const expired = await credit(peer);
  assert.equal(expired.claim.status, "expired");
  assert.equal(claimCard([expired]), null);
  assert.deepEqual(activityViews([expired]).map(({ state }) => state), ["expired"]);
  for (const route of [claim(omitted.credit_id), open]) {
    const late = await call<{ error: string }>(peer, route, {}, 410);
    assert.equal(late.error, "reward_credit_expired");
  }
  assert.deepEqual(await acknowledge(), paid);
  // Only the schedule returns a lapsed share; a member's request does not.
  assert.equal(await reserved(), "250");
  await new RewardClaims(new RewardStore(db, input.profile), rewardVeryProvider(), () => state.now)
    .expire(async () => state.now);
  assert.equal(await reserved(), "0");
  assert.equal(await db.prepare("SELECT paid_atomic FROM reward_inventory").first("paid_atomic"), "250");
  assert.equal((await credit(peer)).payment_id, null);
  assert.deepEqual(await credit(learner), settled);
  // Only the successful scan is polled. Neither expired session is verified.
  assert.deepEqual(veryUrls, [
    "https://bridge.very.org/api/v1/sessions",
    "https://bridge.very.org/api/v1/sessions",
    "https://bridge.very.org/api/v1/session/very_prod_session_1",
    "https://verify.very.org/api/v1/verify",
    "https://bridge.very.org/api/v1/sessions",
  ]);
}
