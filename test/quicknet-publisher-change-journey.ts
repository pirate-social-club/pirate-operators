import assert from "node:assert/strict";
import { hashText } from "../packages/community/common.ts";
import type { RewardChain, RewardPayment } from "../packages/rewards/contracts.ts";
import { minedPaymentGuard } from "./fixtures/quicknet-payment-guard.ts";

type Session = { accountId: string; wallet: string; cookie: string; csrf: string };
type Send = (request: Request, chain: RewardChain) => Promise<Response>;
export interface PublisherChange {
  /** The new publisher is not in the history that the program was signed with. */
  unknown: Send;
  /** The owner changed the publisher. The installed release is still the old one. */
  changed: Send;
  /** The operator then installed a release for the new publisher. */
  upgraded: Send;
  /** Replaces the block that the drawing closed at. */
  fork(on: boolean): void;
  reserve: object;
}

/** One accepted claim, paid once across a publisher change and an upgrade. */
export async function publisherChangeJourney(input: {
  origin: string; signer: Session; learner: Session; peer: Session; db: D1Database;
  pool: RewardChain; change: PublisherChange; creditId: string; unclaimedId: string;
}) {
  const { signer, learner, peer, db, change } = input;
  const base = "/api/operator/rewards", payments = base + "/payments";
  const conflict = "web2_quicknet_publication_authority_conflict";
  let landed: { nonce: string; guard: RewardChain["guard"] } | undefined;
  const chain: RewardChain = {
    ...input.pool,
    guard: async (profile, nonce, minimum, terms) =>
      landed?.nonce === nonce ? landed.guard(profile, nonce, minimum, terms) : null,
  };
  async function call<T>(send: Send, user: Session, path: string, body: object, status = 200): Promise<T> {
    const response = await send(new Request(input.origin + path, {
      method: "POST", headers: { cookie: user.cookie, origin: input.origin, "x-csrf-token": user.csrf,
        "content-type": "application/json" }, body: JSON.stringify(body),
    }), chain);
    const text = await response.text();
    assert.equal(response.status, status, path + " " + text);
    return JSON.parse(text) as T;
  }
  const refused = async (send: Send, user: Session, path: string, body: object, status: number, code: string) =>
    assert.equal((await call<{ error: string }>(send, user, path, body, status)).error, code);
  const count = (table: string) => db.prepare("SELECT COUNT(*) AS n FROM " + table).first("n");
  const inventory = () => db.prepare("SELECT reserved_atomic,paid_atomic FROM reward_inventory").first();
  // Nothing new may open or be claimed under a publisher that has gone.
  async function closedToNewWork(send: Send) {
    const slots = await count("reward_anchor_slots");
    await refused(send, signer, base + "/offers/reserve", change.reserve, 503, conflict);
    await refused(send, peer, "/api/rewards/credits/" + input.unclaimedId + "/claim", {}, 503, conflict);
    assert.equal(await count("reward_anchor_slots"), slots);
  }

  const prepare = { id: "pay_changed_001", accountId: learner.accountId };
  const second = { ...prepare, id: "pay_changed_002" };
  await refused(change.unknown, signer, payments, prepare, 503, conflict);
  change.fork(true);
  await refused(change.changed, signer, payments, prepare, 503, "reward_cutoff_changed");
  change.fork(false);
  assert.equal(await count("reward_payments"), 0);
  await closedToNewWork(change.changed);
  await call(change.changed, signer, base + "/audit", {});

  const payment = await call<RewardPayment>(change.changed, signer, payments, prepare);
  assert.equal(payment.state, "prepared");
  assert.equal(payment.recipient, learner.wallet);
  assert.equal(payment.amountAtomic, "250");
  assert.deepEqual(payment.creditIds, [input.creditId]);

  // The site restarts on the new release between preparing and sending.
  assert.deepEqual(await call(change.upgraded, signer, payments, prepare), payment);
  await closedToNewWork(change.upgraded);
  const path = payments + "/" + payment.paymentId;
  const open = { attemptId: "attempt_changed_01", action: "pay" };
  const opened = await call<RewardPayment>(change.upgraded, signer, path + "/dispatch", open);
  assert.equal(opened.state, "awaiting_signature");
  assert.deepEqual(await call(change.upgraded, signer, path + "/dispatch", open), opened);

  // The wallet's answer is lost. That is not a failure, and nothing else may be paid.
  const unknown = await call<RewardPayment>(change.upgraded, signer, path + "/outcome",
    { attemptId: open.attemptId, outcome: "unknown" });
  assert.equal(unknown.state, "review_required");
  await refused(change.upgraded, signer, payments, second, 409, "reward_payout_account_busy");
  await refused(change.upgraded, signer, path + "/cancel", {}, 409,
    "reward_payment_cancellation_needs_reconciliation");
  assert.deepEqual(await inventory(), { reserved_atomic: "500", paid_atomic: "0" });

  // It had landed. Asking to send again finds it instead.
  landed = { nonce: payment.guardNonce, guard: await minedPaymentGuard({
    chainId: 6343, sender: payment.sender, recipient: learner.wallet, token: payment.token,
    transactionHash: hashText("changed-payout"), blockHash: hashText("block-37893626"),
    blockNumber: "37893626", logIndex: 2, amountAtomic: "250",
  }, payment.guardNonce) };
  await refused(change.upgraded, signer, path + "/dispatch",
    { attemptId: "attempt_changed_02", action: "pay" }, 409, "reward_payment_already_resolved");
  const paid = await call<RewardPayment>(change.upgraded, signer, path + "/reconcile", {});
  assert.equal(paid.state, "confirmed");
  assert.equal(paid.attempts.length, 1);
  assert.deepEqual(await call(change.upgraded, signer, payments, prepare), paid);
  await refused(change.upgraded, signer, payments, second, 409, "reward_payment_credit_limit");
  assert.equal(await count("reward_payments"), 1);
  assert.deepEqual(await inventory(), { reserved_atomic: "250", paid_atomic: "250" });
  assert.deepEqual(await db.prepare("SELECT payment_id,paid_atomic FROM reward_credits WHERE credit_id=?")
    .bind(input.creditId).first(), { payment_id: payment.paymentId, paid_atomic: "250" });
}
