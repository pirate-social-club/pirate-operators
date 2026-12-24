import { backing, requireBacking } from "./group-reserve.ts";
import { bytes32, insist } from "../community/common.ts";
import type {
  RewardChain,
  RewardPayment,
  RewardPaymentAttempt,
  RewardSources,
} from "./contracts.ts";
import { RewardStore, type PaymentRow } from "./store.ts";
import { rewardAmount, rewardId } from "./validation.ts";
import { verifyPaymentRewardClosures } from "./offers.ts";
import { isOldPaymentId, isPayOnceId, PAY_ONCE } from "./pay-once.ts";

const terminal = (row: PaymentRow) =>
  row.state === "confirmed" || row.state === "cancelled";
export class RewardPaymentLifecycle {
  readonly store: RewardStore;
  readonly chain: RewardChain;
  readonly now: () => number;
  readonly source?: RewardSources;
  constructor(
    store: RewardStore,
    chain: RewardChain,
    now: () => number,
    source?: RewardSources,
  ) {
    this.store = store;
    this.chain = chain;
    this.now = now;
    this.source = source;
  }
  async dispatch(
    id: string,
    action: "pay" | "cancel",
    attemptId: string,
  ): Promise<RewardPayment> {
    rewardId(id);
    rewardId(attemptId);
    insist(
      action === "pay" || action === "cancel",
      "invalid_reward_payment_action",
    );
    const reconciled = await this.reconcile(id);
    insist(reconciled.state !== "confirmed" && reconciled.state !== "cancelled", "reward_payment_already_resolved", 409);
    if (action === "pay") {
      // Cancelling stays possible. It frees the credits, and the next prepare
      // then settles them with the earlier payment.
      for (const row of await this.earlier("c.payment_id=?", id))
        insist(!(await this.guard(row))?.paid, "reward_payment_earlier_paid", 409);
    }
    const checked = action === "pay" && this.store.profile.mode === "quicknet-6343"
      ? await backing(this.store, this.chain) : undefined;
    await this.store.atomic(async () => {
      const row = await this.store.payment(id);
      insist(!terminal(row), "reward_payment_already_resolved", 409);
      const prior = await this.store
        .statement(
          "SELECT payment_id,action FROM reward_payment_attempts WHERE attempt_id=?",
          attemptId,
        )
        .first<{ payment_id: string; action: string }>();
      // Opening or retrying a signing request is a new opportunity to pay.
      // A consumed guard is instead reconciled above from its chain receipt.
      if (action === "pay")
        await verifyPaymentRewardClosures(this.store, this.source, id);
      if (checked) {
        const inventory = await this.store.statement(
          "SELECT * FROM reward_inventory WHERE program_id=?", this.store.program,
        ).first<Parameters<typeof requireBacking>[0]>();
        insist(inventory, "reward_inventory_missing", 503);
        requireBacking(inventory, checked, rewardAmount(row.amount_atomic));
      }
      if (prior) {
        insist(
          prior.payment_id === id && prior.action === action,
          "reward_attempt_conflict",
          409,
        );
        return { value: null, statements: [] };
      }
      return {
        value: null,
        statements: [
          this.store.statement(
            "INSERT INTO reward_payment_attempts(attempt_id,payment_id,action,outcome,created_at) VALUES(?,?,?,'opening',?)",
            attemptId,
            id,
            action,
            this.now(),
          ),
          this.store.statement(
            "UPDATE reward_payments SET state='awaiting_signature',dispatch_at=COALESCE(dispatch_at,?),latest_attempt_id=? WHERE payment_id=?",
            this.now(),
            attemptId,
            id,
          ),
        ],
      };
    });
    return this.store.paymentView(await this.store.payment(id));
  }
  async outcome(
    id: string,
    attemptId: string,
    outcome: Exclude<RewardPaymentAttempt["outcome"], "opening">,
    hash?: string,
  ) {
    rewardId(id);
    rewardId(attemptId);
    insist(
      ["approved", "cancelled", "error", "unknown"].includes(outcome),
      "invalid_reward_wallet_outcome",
    );
    if (hash) bytes32(hash);
    insist(outcome !== "approved" || hash, "reward_payment_hash_required", 409);
    await this.store.atomic(async () => {
      const row = await this.store.payment(id),
        attempt = await this.store
          .statement(
            "SELECT outcome,transaction_hash FROM reward_payment_attempts WHERE payment_id=? AND attempt_id=?",
            id,
            attemptId,
          )
          .first<{ outcome: string; transaction_hash: string | null }>();
      insist(attempt, "reward_attempt_not_found", 404);
      insist(
        !attempt.transaction_hash || attempt.transaction_hash === hash,
        "reward_attempt_transaction_conflict",
        409,
      );
      insist(
        attempt.outcome === "opening" ||
          attempt.outcome === "unknown" ||
          attempt.outcome === outcome,
        "reward_attempt_outcome_conflict",
        409,
      );
      return {
        value: null,
        statements: [
          this.store.statement(
            "UPDATE reward_payment_attempts SET outcome=?,transaction_hash=COALESCE(transaction_hash,?) WHERE payment_id=? AND attempt_id=?",
            outcome,
            hash ?? null,
            id,
            attemptId,
          ),
          ...(!terminal(row) && row.latest_attempt_id === attemptId
            ? [
                this.store.statement(
                  "UPDATE reward_payments SET state=? WHERE payment_id=?",
                  outcome === "approved" ? "submitted" : "review_required",
                  id,
                ),
              ]
            : []),
        ],
      };
    });
    return this.reconcile(id);
  }
  async reconcile(id: string) {
    return this.resolveGuard(id);
  }
  private guard(row: PaymentRow) {
    return this.chain.guard(
      this.store.profile, row.guard_nonce, row.minimum_block,
      { recipient: row.recipient, amountAtomic: row.amount_atomic },
    );
  }
  /** Cancelled payments that were once opened in a wallet, for the chosen credits. */
  private async earlier(credits: "c.payment_id=?" | "c.payment_id IS NULL AND c.account_id=?", value: string) {
    const rows = await this.store
      .statement(
        `SELECT * FROM reward_payments WHERE program_id=? AND state='cancelled' AND dispatch_at IS NOT NULL
         AND payment_id IN (SELECT i.payment_id FROM reward_payment_items i
           JOIN reward_credits c ON c.credit_id=i.credit_id
           WHERE c.program_id=? AND c.paid_atomic='0' AND ${credits})
         ORDER BY prepared_at,payment_id`,
        this.store.program,
        this.store.program,
        value,
      )
      .all<PaymentRow>();
    return rows.results.filter((row) => isPayOnceId(row.guard_nonce));
  }
  /**
   * The payout account cancelled these, but another account can still have paid
   * one. Settle that before its credits enter a new payment.
   */
  async settleEarlier(accountId: string) {
    const active = await this.store
      .statement(
        "SELECT payment_id FROM reward_payments WHERE program_id=? AND sender=? AND state IN ('prepared','awaiting_signature','submitted','review_required')",
        this.store.program,
        this.store.profile.payoutWallet,
      )
      .first();
    // The caller refuses a second open payment.
    if (active) return;
    for (const row of await this.earlier("c.payment_id IS NULL AND c.account_id=?", accountId))
      await this.resolveGuard(row.payment_id, undefined, true);
  }
  private async resolveGuard(id: string, expectedHash?: string, reopen = false) {
    // A lost response can be retried against the committed guard receipt.
    const requireMatch = (actual: string | null | undefined) => {
      insist(expectedHash === undefined || actual === expectedHash,
        "reward_recovery_guard_not_confirmed", 409);
    };
    const input = await this.store.payment(rewardId(id));
    const settled = (row: PaymentRow) =>
      row.state === "confirmed" || (row.state === "cancelled" && !reopen);
    if (settled(input)) {
      requireMatch(input.transaction_hash);
      return this.store.paymentView(input);
    }
    insist(
      !isOldPaymentId(input.guard_nonce),
      "reward_payment_old_wallet_check",
      409,
    );
    const proof = await this.guard(input);
    requireMatch(proof?.transactionHash);
    if (!proof || (reopen && !proof.paid)) return this.store.paymentView(input);
    const other = proof.account !== input.sender;
    insist(
      proof.chainId === 6343 &&
        (!other || proof.paid !== null) &&
        proof.nonce === input.guard_nonce &&
        proof.contract === PAY_ONCE.address &&
        rewardAmount(proof.blockNumber) >= rewardAmount(input.minimum_block),
      "reward_guard_receipt_mismatch",
      409,
    );
    bytes32(proof.transactionHash);
    bytes32(proof.blockHash);
    insist(
      Number.isSafeInteger(proof.logIndex) && proof.logIndex >= 0,
      "reward_guard_receipt_mismatch",
      409,
    );
    for (const e of proof.transfers)
      insist(
        e.chainId === 6343 &&
          e.transactionHash === proof.transactionHash &&
          e.blockHash === proof.blockHash &&
          e.blockNumber === proof.blockNumber &&
          e.token === this.store.profile.token,
        "reward_guard_receipt_mismatch",
        409,
      );
    const recipientTransfers = proof.transfers.filter(
      (e) => e.sender === proof.account && e.recipient === input.recipient,
    );
    // A stranger's transaction can hold more transfers. They must not make its
    // payment unreadable, so find the one that PayOnce made.
    const transfer = other
      ? recipientTransfers.find(
          (e) =>
            e.amountAtomic === input.amount_atomic &&
            e.logIndex > proof.logIndex,
        )
      : recipientTransfers[0];
    // The event says whether it paid. A missing transfer is never a cancellation.
    insist(
      proof.paid
        ? proof.paid.token === this.store.profile.token &&
            proof.paid.recipient === input.recipient &&
            proof.paid.amountAtomic === input.amount_atomic &&
            (other || recipientTransfers.length === 1) &&
            transfer !== undefined &&
            transfer.amountAtomic === input.amount_atomic &&
            transfer.logIndex > proof.logIndex
        : recipientTransfers.length === 0,
      "reward_payment_receipt_mismatch",
      409,
    );
    const paid = proof.paid !== null,
      group = this.store.profile.mode === "quicknet-6343";
    await this.store.atomic(async () => {
      const row = await this.store.payment(id);
      if (settled(row)) {
        requireMatch(row.transaction_hash);
        return { value: null, statements: [] };
      }
      insist(row.guard_nonce === proof.nonce, "reward_guard_changed", 409);
      const inventory = await this.store
        .statement(
          "SELECT reserved_atomic,paid_atomic FROM reward_inventory WHERE program_id=?",
          this.store.program,
        )
        .first<{ reserved_atomic: string; paid_atomic: string }>();
      let held = rewardAmount(row.amount_atomic),
        released = !paid && group ? 0n : held;
      if (reopen) {
        // A payment prepared meanwhile holds one of its credits. While this one
        // stays cancelled, dispatch finds it and does not open the newer one.
        const taken = await this.store
          .statement(
            "SELECT 1 FROM reward_payment_items i JOIN reward_credits c ON c.credit_id=i.credit_id WHERE i.payment_id=? AND c.payment_id<>i.payment_id AND c.paid_atomic='0' LIMIT 1",
            id,
          )
          .first();
        insist(!taken, "reward_payout_account_busy", 409);
        // Its cancellation freed the credits, and outside a group draw their
        // reserve too. Credits that a later payment settled stay with that one.
        const free = await this.store
          .statement(
            "SELECT i.amount_atomic FROM reward_payment_items i JOIN reward_credits c ON c.credit_id=i.credit_id WHERE i.payment_id=? AND c.payment_id IS NULL AND c.paid_atomic='0'",
            id,
          )
          .all<{ amount_atomic: string }>();
        held = released = group
          ? free.results.reduce((n, c) => n + rewardAmount(c.amount_atomic), 0n)
          : 0n;
      }
      insist(
        inventory &&
          rewardAmount(inventory.reserved_atomic) >= held,
        "reward_reservation_corrupt",
        503,
      );
      if (paid) {
        const cost = await this.store
          .statement(
            "SELECT cost_id FROM reward_costs WHERE program_id=? AND transaction_hash=? AND log_index=?",
            this.store.program,
            proof.transactionHash,
            transfer!.logIndex,
          )
          .first();
        insist(!cost, "reward_payment_event_already_classified", 409);
      }
      return {
        value: null,
        statements: [
          this.store.statement(
            "UPDATE reward_payments SET state=?,transaction_hash=?,guard_log_index=?,transfer_log_index=?,receipt_json=? WHERE payment_id=?",
            paid ? "confirmed" : "cancelled",
            proof.transactionHash,
            proof.logIndex,
            paid ? transfer!.logIndex : null,
            JSON.stringify(proof),
            id,
          ),
          ...(reopen
            ? [
                this.store.statement(
                  "UPDATE reward_credits SET payment_id=? WHERE program_id=? AND payment_id IS NULL AND paid_atomic='0' AND credit_id IN (SELECT credit_id FROM reward_payment_items WHERE payment_id=?)",
                  id,
                  this.store.program,
                  id,
                ),
              ]
            : []),
          paid
            ? this.store.statement(
                "UPDATE reward_credits SET paid_atomic=amount_atomic WHERE program_id=? AND payment_id=?",
                this.store.program,
                id,
              )
            : this.store.statement(
                "UPDATE reward_credits SET payment_id=NULL WHERE program_id=? AND payment_id=?",
                this.store.program,
                id,
              ),
          this.store.statement(
            "UPDATE reward_inventory SET reserved_atomic=?,paid_atomic=? WHERE program_id=?",
            (rewardAmount(inventory.reserved_atomic) - released).toString(),
            (
              rewardAmount(inventory.paid_atomic) +
              // Another account's payment took nothing out of the payout account.
              (paid && !other ? rewardAmount(row.amount_atomic) : 0n)
            ).toString(),
            this.store.program,
          ),
        ],
      };
    });
    return this.store.paymentView(await this.store.payment(id));
  }
  async recover(id: string, hash: string) {
    bytes32(hash);
    return this.resolveGuard(id, hash);
  }
}
