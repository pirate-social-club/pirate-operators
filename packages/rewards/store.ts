import { CommunityError, hashJson, insist, token } from "../community/common.ts";
import { rewardProfileAncestors } from "./rehearsal.ts";
import { isRewardCreditExpired, REWARD_CLAIM_EXPIRY_MS } from "./validation.ts";
import type {
  RewardsProfile,
  RewardPayment,
  RewardCredit,
  RewardOffer,
} from "./contracts.ts";

export interface CreditRow {
  credit_id: string;
  offer_id: string;
  account_id: string;
  wallet: string;
  amount_atomic: string;
  paid_atomic: string;
  claim_state: "unclaimed" | "accepted" | "subject_conflict";
  payment_id: string | null;
  payment_state: RewardPayment["state"] | null;
  /** What the wallet was last opened for: to pay, or to cancel the payment. */
  payment_action?: "pay" | "cancel" | null;
  claim_start_at?: number | null;
  song_key: string;
  won_at: number;
}
/** Needs the offer as `o`. */
export const WON_WITH = "o.song_key,o.cutoff_at AS won_at";
/** Needs the payment as `p`. */
export const PAYMENT_ACTION = `(SELECT a.action FROM reward_payment_attempts a
  WHERE a.payment_id=p.payment_id AND a.attempt_id=p.latest_attempt_id) AS payment_action`;
export interface OfferRow {
  offer_id: string;
  drawing_id: string;
  song_key: string;
  cutoff_at: number;
  opens_at: number;
  purchase_hash: string;
  ticket_ids_json: string;
  input_hash: string;
  purchase_evidence: string;
  state: RewardOffer["state"];
  entries_json: string | null;
  winnings_usdc_atomic: string | null;
  payout_atomic: string | null;
  remainder_atomic: string | null;
  settlement_evidence: string | null;
  settled_at?: number | null;
}
export interface PaymentRow {
  payment_id: string;
  account_id: string;
  sender: string;
  recipient: string;
  amount_atomic: string;
  state: RewardPayment["state"];
  transaction_hash: string | null;
  transfer_log_index: number | null;
  minimum_block: string;
  prepared_at: number;
  dispatch_at: number | null;
  guard_nonce: string;
  guard_log_index: number | null;
  latest_attempt_id: string | null;
}
/** Where the payment of a prize stands, for the winner and for the wallet that pays. */
export function payoutStatus(
  row: Pick<CreditRow, "payment_state" | "payment_action">,
): RewardCredit["claim"]["payout_status"] {
  if (row.payment_state === "confirmed") return "confirmed";
  if (row.payment_state === "submitted" && row.payment_action !== "cancel") return "sending";
  // Opened in a wallet: it may be out, whether or not an answer came.
  return row.payment_state === "submitted" ||
    row.payment_state === "awaiting_signature" ||
    row.payment_state === "review_required"
    ? "unconfirmed"
    : "awaiting_payment";
}
/** Each lost try means that somebody else's write went through. */
const ATOMIC_TRIES = 12;
export class RewardStore {
  readonly db: D1Database;
  readonly profile: RewardsProfile;
  constructor(db: D1Database, profile: RewardsProfile) {
    this.db = db;
    this.profile = profile;
  }
  get program() {
    return this.profile.programId;
  }
  // Shared draws use the singing cutoff even when settlement arrives late.
  // Only these fixed identifiers are interpolated into the offer joins.
  get claimStartColumn() {
    return this.profile.mode === "quicknet-6343" ? "cutoff_at" : "settled_at";
  }
  statement(sql: string, ...values: (string | number | null)[]) {
    return this.db.prepare(sql).bind(...values);
  }
  async init() {
    const expiryColumn = await this.statement(
      "SELECT 1 AS present FROM pragma_table_info('reward_offers') WHERE name='settled_at' LIMIT 1",
    ).first<{ present: number }>();
    insist(expiryColumn?.present === 1, "reward_schema_migration_required", 503);
    const hash = hashJson(this.profile);
    // Every request comes through here, so it writes only the first time.
    const stored = () =>
      this.statement(
        `SELECT p.profile_hash,i.program_id AS inventory FROM reward_programs p
         LEFT JOIN reward_inventory i ON i.program_id=p.program_id WHERE p.program_id=?`,
        this.program,
      ).first<{ profile_hash: string; inventory: string | null }>();
    let row = await stored();
    if (!row) {
      await this.statement(
        "INSERT INTO reward_programs(program_id,profile_hash) VALUES(?,?) ON CONFLICT DO NOTHING",
        this.program,
        hash,
      ).run();
      row = await stored();
    }
    // The stored hash is never rewritten. A reviewed rehearsal rollover is
    // accepted only when the stored profile is derivable from this one exactly.
    const accepted: string[] = [
      hash,
      ...rewardProfileAncestors(this.profile).map(hashJson),
    ];
    insist(
      !!row && accepted.includes(row.profile_hash),
      "reward_program_configuration_changed",
      503,
    );
    if (row.inventory === null)
      await this.statement(
        "INSERT INTO reward_inventory(program_id) VALUES(?) ON CONFLICT DO NOTHING",
        this.program,
      ).run();
  }
  /** Program revision serializes read/compute/write batches without SQL numeric money casts.
   * A build without statements writes nothing and holds nobody up. */
  async atomic<T>(
    build: () => Promise<{ statements: D1PreparedStatement[]; value: T; closeBeforeMs?: number }>,
  ): Promise<T> {
    await this.init();
    let lastError: unknown;
    for (let retry = 0; retry < ATOMIC_TRIES; retry++) {
      // Another writer was first. An uneven pause lets each one through in turn.
      if (retry > 0)
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * Math.min(400, 10 * 2 ** retry)),
        );
      const row = await this.statement(
        "SELECT revision FROM reward_programs WHERE program_id=?",
        this.program,
      ).first<{ revision: number }>();
      insist(row, "reward_program_missing", 503);
      let built: Awaited<ReturnType<typeof build>>;
      try {
        built = await build();
      } catch (error) {
        // Reads inside build are not one snapshot. If another batch committed
        // meanwhile, a failed invariant may only reflect that torn read, so it
        // is retried against the new revision; otherwise it stands.
        const now = await this.statement(
          "SELECT revision FROM reward_programs WHERE program_id=?",
          this.program,
        ).first<{ revision: number }>();
        if (now?.revision !== row.revision) {
          lastError = error;
          continue;
        }
        throw error;
      }
      const { statements, value } = built;
      lastError = undefined;
      if (statements.length === 0 && built.closeBeforeMs === undefined) {
        // Nothing to write: the reads stand if nobody committed meanwhile.
        const now = await this.statement(
          "SELECT revision FROM reward_programs WHERE program_id=?",
          this.program,
        ).first<{ revision: number }>();
        if (now?.revision === row.revision) return value;
        continue;
      }
      const guard = token();
      try {
        await this.db.batch([
          this.statement(
            "UPDATE reward_programs SET revision=revision+1 WHERE program_id=? AND revision=?",
            this.program,
            row.revision,
          ),
          this.statement(
            "INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN changes()=1 THEN 1 ELSE 0 END)",
            guard,
          ),
          ...statements,
          // Check the database clock after both roster writes. Failing the
          // existing CHECK rolls back the revision and the entire batch.
          ...(built.closeBeforeMs === undefined ? [] : [this.statement(
            `UPDATE transaction_guards SET valid=CASE
               WHEN ROUND(unixepoch('subsec') * 1000) < ? THEN 1 ELSE 0 END WHERE guard_id=?`,
            built.closeBeforeMs, guard,
          )]),
          this.statement(
            "DELETE FROM transaction_guards WHERE guard_id=?",
            guard,
          ),
        ]);
        return value;
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            error.message.includes("CHECK constraint failed: valid = 1")
          )
        )
          throw error;
        if (built.closeBeforeMs !== undefined) {
          // A concurrent on-time close can still win. Retry that revision
          // so the caller receives the frozen roster without closing again.
          const latest = await this.statement(
            `SELECT revision, ROUND(unixepoch('subsec') * 1000) AS db_ms
             FROM reward_programs WHERE program_id=?`, this.program,
          ).first<{ revision: number; db_ms: number | null }>();
          if (latest?.revision === row.revision) {
            insist(latest.db_ms !== null, "reward_clock_unavailable", 503);
            insist(latest.db_ms < built.closeBeforeMs, "reward_group_close_late", 409);
          }
        }
      }
    }
    // Under sustained contention, report the invariant that kept failing.
    // Otherwise this build wrote nothing. An earlier write of the same request stands.
    // The page sends a claim or a new scan again by itself.
    throw lastError ?? new CommunityError("reward_program_busy", 503);
  }
  async offer(id: string): Promise<OfferRow> {
    const row = await this.statement(
      "SELECT * FROM reward_offers WHERE program_id=? AND offer_id=?",
      this.program,
      id,
    ).first<OfferRow>();
    insist(row, "reward_offer_not_found", 404);
    return row;
  }
  async payment(id: string): Promise<PaymentRow> {
    const row = await this.statement(
      "SELECT * FROM reward_payments WHERE program_id=? AND payment_id=?",
      this.program,
      id,
    ).first<PaymentRow>();
    insist(row, "reward_payment_not_found", 404);
    return row;
  }
  async credits(
    account: string,
    cursor = "",
    limit = 100,
  ): Promise<CreditRow[]> {
    const rows = await this.statement(
      `SELECT c.*,p.state AS payment_state,${PAYMENT_ACTION},${WON_WITH},o.${this.claimStartColumn} AS claim_start_at FROM reward_credits c
      JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
      LEFT JOIN reward_payments p ON p.payment_id=c.payment_id
      WHERE c.program_id=? AND c.account_id=? AND c.credit_id>? ORDER BY c.credit_id LIMIT ?`,
      this.program,
      account,
      cursor,
      limit,
    ).all<CreditRow>();
    return rows.results;
  }
  /** Reserve a place for the next expiry, then display the selection newest first. */
  async claimable(account: string, wallet: string, now: number, limit: number) {
    const rows = await this.statement(
      `WITH eligible AS (
        SELECT c.credit_id,c.amount_atomic,COALESCE(o.settled_at,o.cutoff_at) AS ready_at,
          o.${this.claimStartColumn} AS claim_start_at
        FROM reward_credits c
        JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
        WHERE c.program_id=? AND c.account_id=? AND c.wallet=? AND c.claim_state='unclaimed' AND c.amount_atomic<>'0'
          AND (o.${this.claimStartColumn} IS NULL OR o.${this.claimStartColumn}+?>?)
      ), selected AS (
        SELECT credit_id,amount_atomic,ready_at FROM eligible
        ORDER BY credit_id=(
          SELECT credit_id FROM eligible WHERE claim_start_at IS NOT NULL
          ORDER BY claim_start_at,credit_id LIMIT 1
        ) DESC,ready_at DESC,credit_id LIMIT ?
      )
      SELECT * FROM selected ORDER BY ready_at DESC,credit_id`,
      this.program,
      account,
      wallet,
      REWARD_CLAIM_EXPIRY_MS,
      now,
      limit,
    ).all<{ credit_id: string; amount_atomic: string; ready_at: number }>();
    return rows.results;
  }
  /** Claimed prizes still waiting for payment, newest first. */
  async claimedUnpaid(limit: number) {
    const rows = await this.statement(
      `SELECT c.credit_id,c.amount_atomic,COALESCE(o.settled_at,o.cutoff_at) AS ready_at
      FROM reward_credits c
      JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
      LEFT JOIN reward_payments p ON p.payment_id=c.payment_id
      WHERE c.program_id=? AND c.claim_state='accepted' AND c.paid_atomic='0' AND c.amount_atomic<>'0'
        AND o.state='settled' AND (p.state IS NULL OR p.state<>'confirmed')
      ORDER BY ready_at DESC,c.credit_id LIMIT ?`,
      this.program,
      limit,
    ).all<{ credit_id: string; amount_atomic: string; ready_at: number }>();
    return rows.results;
  }
  creditView(row: CreditRow, now: number = Date.now()): RewardCredit {
    const status: RewardCredit["claim"]["status"] = isRewardCreditExpired(
      row.claim_state,
      row.claim_start_at,
      now,
    )
      ? "expired"
      : row.claim_state;
    return {
      credit_id: row.credit_id,
      offer_id: row.offer_id,
      account_id: row.account_id,
      chain_id: 6343,
      token_address: this.profile.token,
      token_decimals: this.profile.decimals,
      amount_atomic: row.amount_atomic,
      paid_atomic: row.paid_atomic,
      song_key: row.song_key,
      won_at: row.won_at,
      claim: {
        status,
        payout_status: payoutStatus(row),
        claim_by:
          (status === "unclaimed" || status === "subject_conflict") &&
          typeof row.claim_start_at === "number"
            ? row.claim_start_at + REWARD_CLAIM_EXPIRY_MS
            : null,
      },
      payment_id: row.payment_id,
    };
  }
  async paymentView(row: PaymentRow): Promise<RewardPayment> {
    const credits = await this.statement(
      "SELECT credit_id FROM reward_payment_items WHERE payment_id=? ORDER BY credit_id",
      row.payment_id,
    ).all<{ credit_id: string }>();
    const attempts = await this.statement(
      "SELECT attempt_id,action,outcome,transaction_hash,created_at FROM reward_payment_attempts WHERE payment_id=? ORDER BY created_at DESC,attempt_id DESC LIMIT 100",
      row.payment_id,
    ).all<{
      attempt_id: string;
      action: "pay" | "cancel";
      outcome: import("./contracts.ts").RewardPaymentAttempt["outcome"];
      transaction_hash: string | null;
      created_at: number;
    }>();
    return {
      paymentId: row.payment_id,
      accountId: row.account_id,
      sender: row.sender,
      recipient: row.recipient,
      chainId: 6343,
      token: this.profile.token,
      decimals: this.profile.decimals,
      amountAtomic: row.amount_atomic,
      creditIds: credits.results.map((c) => c.credit_id),
      state: row.state,
      transactionHash: row.transaction_hash,
      preparedAt: row.prepared_at,
      guardNonce: row.guard_nonce,
      everDispatched: row.dispatch_at !== null,
      latestAttemptId: row.latest_attempt_id,
      attempts: attempts.results.map((a) => ({
        attemptId: a.attempt_id,
        action: a.action,
        outcome: a.outcome,
        transactionHash: a.transaction_hash,
        createdAt: a.created_at,
      })),
    };
  }
}
