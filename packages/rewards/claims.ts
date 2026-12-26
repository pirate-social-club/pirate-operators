import { releaseExpired } from "./group-reserve.ts";
import { CommunityError, insist, token } from "../community/common.ts";
import type {
  ClaimOutcome,
  RewardPrincipal,
  RewardVerificationProvider,
  VerificationIntent,
} from "./contracts.ts";
import { PAYMENT_ACTION, RewardStore, WON_WITH, type CreditRow } from "./store.ts";
import {
  isRewardCreditExpired,
  REWARD_CLAIM_EXPIRY_MS,
  rewardId,
  rewardProgramScope,
  rewardSubject,
} from "./validation.ts";

interface IntentRow {
  intent_id: string;
  account_id: string;
  wallet: string;
  challenge: string;
  key_hex: string;
  provider_id: string;
  launch_url: string;
  state: VerificationIntent["state"];
  expires_at: number;
}
// Opening TTL exceeds the 15s provider timeout in very-transport.ts while
// keeping recovery short after an uncertain open failure.
const OPENING_INTENT_TTL_MS = 30_000;
const PENDING_INTENT_TTL_MS = 300_000;
// Each scan writes about three times, and a closing or a payout must get its turn
// between them. A second scan is free. From the third on, an account waits since
// it opened its last one: 10, 20, 40, then 60 seconds, until ten minutes pass.
const SCAN_WINDOW_MS = 600_000;
const scanPause = (recent: number) =>
  recent < 2 ? 0 : Math.min(60_000, 10_000 * 2 ** (recent - 2));
// The page asks every three seconds. Anything quicker gets the last answer.
const PROVIDER_PAUSE_MS = 2_000;
const MAX_ASKED = 4096;
/** When Very was last asked about each open scan, in this process only. */
const askedAt = new Map<string, number>();
export class RewardClaims {
  readonly store: RewardStore;
  readonly provider: RewardVerificationProvider;
  readonly now: () => number;
  readonly asked: Map<string, number>;
  constructor(
    store: RewardStore,
    provider: RewardVerificationProvider,
    now: () => number = Date.now,
    asked: Map<string, number> = askedAt,
  ) {
    this.store = store;
    this.provider = provider;
    this.now = now;
    this.asked = asked;
  }
  /** False while the last question about this scan is too recent to repeat. */
  private mayAsk(intentId: string) {
    const at = this.now(),
      last = this.asked.get(intentId);
    if (last !== undefined && at >= last && at - last < PROVIDER_PAUSE_MS)
      return false;
    this.asked.delete(intentId);
    if (this.asked.size >= MAX_ASKED)
      this.asked.delete(this.asked.keys().next().value!);
    this.asked.set(intentId, at);
    return true;
  }
  private async owned(principal: RewardPrincipal, id: string) {
    const row = await this.store
      .statement(
        `SELECT c.*,p.state AS payment_state,${PAYMENT_ACTION},${WON_WITH},o.${this.store.claimStartColumn} AS claim_start_at FROM reward_credits c JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id LEFT JOIN reward_payments p ON p.payment_id=c.payment_id WHERE c.program_id=? AND c.credit_id=? AND c.account_id=? AND c.wallet=?`,
        this.store.program,
        rewardId(id),
        principal.accountId,
        principal.wallet,
      )
      .first<CreditRow>();
    insist(row, "reward_credit_not_found", 404);
    return row;
  }
  private async unclaimedStatus(
    principal: RewardPrincipal,
    at: number,
  ): Promise<"eligible" | "expired" | "none"> {
    const eligible = await this.store
      .statement(
        `SELECT 1 AS present
         FROM reward_credits c
         JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
         WHERE c.program_id=? AND c.account_id=? AND c.wallet=?
           AND c.claim_state='unclaimed'
           AND (o.${this.store.claimStartColumn} IS NULL OR o.${this.store.claimStartColumn} + ? > ?)
         LIMIT 1`,
        this.store.program,
        principal.accountId,
        principal.wallet,
        REWARD_CLAIM_EXPIRY_MS,
        at,
      )
      .first();
    if (eligible) return "eligible";
    const expired = await this.store
      .statement(
        `SELECT 1 AS present
         FROM reward_credits c
         JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
         WHERE c.program_id=? AND c.account_id=? AND c.wallet=?
           AND c.claim_state='unclaimed'
           AND o.${this.store.claimStartColumn} IS NOT NULL AND o.${this.store.claimStartColumn} + ? <= ?
         LIMIT 1`,
        this.store.program,
        principal.accountId,
        principal.wallet,
        REWARD_CLAIM_EXPIRY_MS,
        at,
      )
      .first();
    return expired ? "expired" : "none";
  }
  private refuseIneligible(status: "expired" | "none"): never {
    insist(status !== "expired", "reward_credit_expired", 410);
    insist(false, "reward_claim_not_available", 409);
  }
  /** Counts the saved scans of the account, so that neither a new id, another
   * wallet nor a restart ends the pause. */
  private async refuseHurriedScan(accountId: string, at: number) {
    const rows = await this.store
      .statement(
        "SELECT provider_id,expires_at FROM reward_verification_intents WHERE program_id=? AND account_id=? AND expires_at>?",
        this.store.program,
        accountId,
        at - SCAN_WINDOW_MS,
      )
      .all<{ provider_id: string; expires_at: number }>();
    // A scan runs out a fixed time after it was opened, longer once Very has it.
    const opened = rows.results
      .map((row) =>
        row.expires_at - (row.provider_id ? PENDING_INTENT_TTL_MS : OPENING_INTENT_TTL_MS))
      .filter((time) => time <= at && time > at - SCAN_WINDOW_MS);
    const left = Math.max(0, ...opened) + scanPause(opened.length) - at;
    // The pause must never cost a prize whose last minutes are running.
    if (left <= 0 || (await this.prizeEndsSoon(accountId, at))) return;
    throw new CommunityError("reward_scan_too_soon", 429, {
      retryAfterSeconds: Math.ceil(left / 1000),
    });
  }
  /** Any wallet of the account counts, as it does for the pause. */
  private async prizeEndsSoon(accountId: string, at: number) {
    const start = `o.${this.store.claimStartColumn}`;
    return !!(await this.store
      .statement(
        `SELECT 1 AS present
         FROM reward_credits c
         JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
         WHERE c.program_id=? AND c.account_id=? AND c.claim_state='unclaimed'
           AND ${start} + ? > ? AND ${start} + ? <= ?
         LIMIT 1`,
        this.store.program,
        accountId,
        REWARD_CLAIM_EXPIRY_MS,
        at,
        REWARD_CLAIM_EXPIRY_MS,
        at + SCAN_WINDOW_MS,
      )
      .first());
  }
  private async expireIntent(intentId: string) {
    await this.store.atomic(async () => {
      const open = await this.store
        .statement(
          "SELECT 1 AS yes FROM reward_verification_intents WHERE intent_id=? AND program_id=? AND state IN ('opening','pending')",
          intentId,
          this.store.program,
        )
        .first();
      return {
        value: null,
        statements: open
          ? [
              this.store.statement(
                "UPDATE reward_verification_intents SET state='expired',key_hex='',launch_url='' WHERE intent_id=? AND program_id=? AND state IN ('opening','pending')",
                intentId,
                this.store.program,
              ),
            ]
          : [],
      };
    });
  }
  async claim(principal: RewardPrincipal, id: string) {
    const outcome = await this.store.atomic(async () => {
      const at = this.now();
      const row = await this.owned(principal, id);
      insist(
        !isRewardCreditExpired(row.claim_state, row.claim_start_at, at),
        "reward_credit_expired",
        410,
      );
      if (this.store.profile.mode === "quicknet-6343" && row.claim_state === "unclaimed") {
        const offer = await this.store.offer(row.offer_id);
        insist(!JSON.parse(offer.purchase_evidence).releasedAt, "reward_credit_expired", 410);
      }
      if (row.claim_state !== "unclaimed")
        return {
          value:
            row.claim_state === "accepted"
              ? ("accepted" as const)
              : ("subject_conflict" as const),
          statements: [],
        };
      const binding = await this.store
        .statement(
          "SELECT wallet FROM reward_subjects WHERE program_id=? AND account_id=?",
          this.store.program,
          principal.accountId,
        )
        .first<{ wallet: string }>();
      if (!binding)
        return { value: "verification_missing" as const, statements: [] };
      insist(
        binding.wallet === principal.wallet,
        "reward_claim_wallet_changed",
        409,
      );
      const acceptGuard = token();
      return {
        value: "accepted" as ClaimOutcome,
        statements: [
          this.store.statement(
            `UPDATE reward_credits
             SET claim_state='accepted'
             WHERE program_id=? AND credit_id=? AND account_id=? AND claim_state='unclaimed'
               AND EXISTS (
                 SELECT 1 FROM reward_offers o
                 WHERE o.program_id=reward_credits.program_id
                   AND o.offer_id=reward_credits.offer_id
                   AND (o.${this.store.claimStartColumn} IS NULL OR o.${this.store.claimStartColumn} + ? > ?)
               )`,
            this.store.program,
            id,
            principal.accountId,
            REWARD_CLAIM_EXPIRY_MS,
            at,
          ),
          this.store.statement(
            "INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN changes()=1 THEN 1 ELSE 0 END)",
            acceptGuard,
          ),
          this.store.statement(
            "DELETE FROM transaction_guards WHERE guard_id=?",
            acceptGuard,
          ),
        ],
      };
    });
    return {
      outcome,
      credit: this.store.creditView(await this.owned(principal, id), this.now()),
    };
  }
  async intent(principal: RewardPrincipal): Promise<VerificationIntent> {
    const intentId = crypto.randomUUID(),
      key = token(),
      challenge = BigInt(`0x${token().slice(0, 32)}`).toString();
    const selected = await this.store.atomic(async () => {
      const at = this.now();
      const status = await this.unclaimedStatus(principal, at);
      if (status !== "eligible") this.refuseIneligible(status);
      this.provider.assertConfigured?.();
      const open = await this.store
        .statement(
          "SELECT * FROM reward_verification_intents WHERE program_id=? AND account_id=? AND wallet=? AND state IN ('opening','pending') AND expires_at>? ORDER BY expires_at DESC LIMIT 1",
          this.store.program,
          principal.accountId,
          principal.wallet,
          at,
        )
        .first<IntentRow>();
      if (open)
        return {
          value: { row: open, create: false, pendingExpires: open.expires_at },
          statements: [],
        };
      await this.refuseHurriedScan(principal.accountId, at);
      const openingExpires = at + OPENING_INTENT_TTL_MS;
      const pendingExpires = at + PENDING_INTENT_TTL_MS;
      const row: IntentRow = {
        intent_id: intentId,
        account_id: principal.accountId,
        wallet: principal.wallet,
        challenge,
        key_hex: key,
        provider_id: "",
        launch_url: "",
        state: "opening",
        expires_at: openingExpires,
      };
      const insertGuard = token();
      return {
        value: { row, create: true, pendingExpires },
        statements: [
          this.lapse(at),
          this.store.statement(
            `INSERT INTO reward_verification_intents(intent_id,program_id,account_id,wallet,challenge,key_hex,provider_id,launch_url,state,expires_at)
             SELECT ?,?,?,?,?,?,'','','opening',?
             WHERE EXISTS (
               SELECT 1 FROM reward_credits c
               JOIN reward_offers o ON o.program_id=c.program_id AND o.offer_id=c.offer_id
               WHERE c.program_id=? AND c.account_id=? AND c.wallet=?
                 AND c.claim_state='unclaimed'
                 AND (o.${this.store.claimStartColumn} IS NULL OR o.${this.store.claimStartColumn} + ? > ?)
             )`,
            intentId,
            this.store.program,
            principal.accountId,
            principal.wallet,
            challenge,
            key,
            openingExpires,
            this.store.program,
            principal.accountId,
            principal.wallet,
            REWARD_CLAIM_EXPIRY_MS,
            at,
          ),
          this.store.statement(
            "INSERT INTO transaction_guards(guard_id,valid) VALUES(?,CASE WHEN changes()=1 THEN 1 ELSE 0 END)",
            insertGuard,
          ),
          this.store.statement(
            "DELETE FROM transaction_guards WHERE guard_id=?",
            insertGuard,
          ),
        ],
      };
    });
    if (selected.create) {
      const dispatchStatus = await this.unclaimedStatus(principal, this.now());
      if (dispatchStatus !== "eligible") {
        await this.expireIntent(intentId);
        this.refuseIneligible(dispatchStatus);
      }
      const { externalNullifier } = rewardProgramScope(this.store.program);
      // Durable opening intent precedes provider dispatch. An unknown response is not replayed.
      const opened = await this.provider.open(
        this.store.profile.veryAppId,
        externalNullifier,
        challenge,
        Uint8Array.from(Buffer.from(key, "hex")),
        selected.pendingExpires,
      );
      insist(
        /^[a-zA-Z0-9_-]{1,256}$/.test(opened.id) &&
          opened.launchUrl.startsWith("veros://verify?"),
        "invalid_reward_verification_session",
        503,
      );
      await this.store.atomic(async () => ({
        value: null,
        statements: [
          this.store.statement(
            "UPDATE reward_verification_intents SET provider_id=?,launch_url=?,state='pending',expires_at=? WHERE intent_id=? AND program_id=? AND state='opening' AND expires_at>?",
            opened.id,
            opened.launchUrl,
            selected.pendingExpires,
            intentId,
            this.store.program,
            this.now(),
          ),
        ],
      }));
    }
    return this.readIntent(principal, selected.row.intent_id, false);
  }
  private lapse(at: number) {
    return this.store.statement(
      "UPDATE reward_verification_intents SET state='expired',key_hex='',launch_url='' WHERE program_id=? AND state IN ('opening','pending') AND expires_at<=?",
      this.store.program,
      at,
    );
  }
  /** Closes lapsed scans and returns lapsed shares to the reserve. Run by the
   * schedule, never by a member's request; it writes only if something lapsed. */
  async expire(confirmedNow?: () => Promise<number>) {
    let confirmedAt: number | undefined;
    if (this.store.profile.mode === "quicknet-6343" && confirmedNow) {
      const candidate = await this.store
        .statement(
          `SELECT 1 AS yes FROM reward_offers WHERE program_id=? AND state='settled'
           AND cutoff_at<=? AND json_extract(purchase_evidence,'$.releasedAt') IS NULL LIMIT 1`,
          this.store.program,
          this.now() - REWARD_CLAIM_EXPIRY_MS,
        )
        .first();
      if (candidate) {
        try {
          confirmedAt = await confirmedNow();
        } catch {
          confirmedAt = undefined;
        }
      }
    }
    await this.store.atomic(async () => {
      const at = this.now();
      const lapsed = await this.store
        .statement(
          "SELECT 1 AS yes FROM reward_verification_intents WHERE program_id=? AND state IN ('opening','pending') AND expires_at<=? LIMIT 1",
          this.store.program,
          at,
        )
        .first();
      return {
        value: null,
        statements: [
          ...(this.store.profile.mode === "quicknet-6343"
            ? await releaseExpired(this.store, at, confirmedAt) : []),
          ...(lapsed ? [this.lapse(at)] : []),
        ],
      };
    });
  }
  async readIntent(
    principal: RewardPrincipal,
    id: string,
    poll = true,
  ): Promise<VerificationIntent> {
    let row = await this.store
      .statement(
        "SELECT * FROM reward_verification_intents WHERE program_id=? AND intent_id=? AND account_id=? AND wallet=?",
        this.store.program,
        rewardId(id),
        principal.accountId,
        principal.wallet,
      )
      .first<IntentRow>();
    insist(row, "reward_intent_not_found", 404);
    if (
      ["opening", "pending"].includes(row.state) &&
      row.expires_at <= this.now()
    ) {
      await this.expireIntent(id);
      row = { ...row, state: "expired", launch_url: "" };
    }
    if (row.state === "opening" || row.state === "pending") {
      // Never retain or poll an already-open intent after the last eligible
      // unclaimed credit is no longer available.
      const status = await this.unclaimedStatus(principal, this.now());
      if (status !== "eligible") {
        await this.expireIntent(id);
        this.refuseIneligible(status);
      }
    }
    if (poll && row.state === "pending" && this.mayAsk(id)) {
      const { scope, externalNullifier } = rewardProgramScope(
        this.store.program,
      );
      let subject: string | null;
      try {
        subject = await this.provider.subject(
          row.provider_id,
          Uint8Array.from(Buffer.from(row.key_hex, "hex")),
          externalNullifier,
          row.challenge,
          row.expires_at,
        );
      } catch (error) {
        if (error instanceof CommunityError) throw error;
        // No answer from Very says nothing about the scan, so the code stays open.
        insist(
          !(error instanceof Error && error.message === "provider_unavailable_or_invalid"),
          "reward_verification_unavailable",
          503,
        );
        // Very answered: the scan was cancelled, failed or does not prove this
        // request. The session is finished, so free the winner to start another.
        await this.expireIntent(id);
        return this.readIntent(principal, id, false);
      }
      if (subject !== null) {
        const subjectHash = rewardSubject(scope, subject),
          current = row;
        const result = await this.store.atomic(async () => {
          const at = this.now();
          const saved = await this.store
            .statement(
              "SELECT state,expires_at FROM reward_verification_intents WHERE intent_id=?",
              id,
            )
            .first<{ state: IntentRow["state"]; expires_at: number }>();
          insist(saved, "reward_intent_not_found", 404);
          if (saved.state !== "pending")
            return {
              value: {
                state: saved.state,
                ineligible: null as "expired" | "none" | null,
              },
              statements: [],
            };
          insist(saved.expires_at > at, "reward_verification_expired", 409);
          const postPollStatus = await this.unclaimedStatus(principal, at);
          if (postPollStatus !== "eligible") {
            return {
              value: {
                state: "expired" as const,
                ineligible: postPollStatus as "expired" | "none",
              },
              statements: [
                this.store.statement(
                  "UPDATE reward_verification_intents SET state='expired',key_hex='',launch_url='' WHERE intent_id=? AND program_id=? AND state='pending'",
                  id,
                  this.store.program,
                ),
              ],
            };
          }
          const bindings = await this.store
            .statement(
              "SELECT account_id,subject_hash,wallet FROM reward_subjects WHERE program_id=? AND (account_id=? OR subject_hash=?)",
              this.store.program,
              principal.accountId,
              subjectHash,
            )
            .all<{
              account_id: string;
              subject_hash: string;
              wallet: string;
            }>();
          const conflict = bindings.results.some(
            (b) =>
              b.account_id !== principal.accountId ||
              b.subject_hash !== subjectHash ||
              b.wallet !== principal.wallet,
          );
          // A refused scan closes only itself: it links nothing and the prizes stay
          // unclaimed until their last day, so the winner can scan again.
          const state = conflict
            ? ("subject_conflict" as const)
            : ("verified" as const);
          return {
            value: {
              state,
              ineligible: null as "expired" | "none" | null,
            },
            statements: [
              ...(conflict
                ? []
                : [
                    this.store.statement(
                      "INSERT INTO reward_subjects(program_id,account_id,wallet,subject_hash,verified_at) VALUES(?,?,?,?,?) ON CONFLICT(program_id,account_id) DO NOTHING",
                      this.store.program,
                      principal.accountId,
                      principal.wallet,
                      subjectHash,
                      at,
                    ),
                  ]),
              this.store.statement(
                "UPDATE reward_verification_intents SET state=?,key_hex='',launch_url='' WHERE intent_id=?",
                state,
                id,
              ),
            ],
          };
        });
        if (result.ineligible !== null) this.refuseIneligible(result.ineligible);
        row = { ...current, state: result.state, launch_url: "" };
      }
    }
    return {
      intent_id: row.intent_id,
      state: row.state,
      expires_at: row.expires_at,
      launch_url: row.state === "pending" ? row.launch_url : null,
    };
  }
}
