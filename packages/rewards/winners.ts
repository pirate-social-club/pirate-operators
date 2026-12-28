import { isHeldProfileText } from "../community-profile/store.ts";
import type { RewardWinnerView } from "./contracts.ts";
import { isOldPaymentId } from "./pay-once.ts";
import { PAYMENT_ACTION, payoutStatus, type CreditRow, type RewardStore } from "./store.ts";
import { isRewardCreditExpired, REWARD_CLAIM_EXPIRY_MS } from "./validation.ts";

export const WINNERS_PAGE = 100;

export interface DrawingWinners {
  offerId: string;
  songKey: string;
  drawnAt: number;
  winners: RewardWinnerView[];
}
type WinnerRow = Pick<CreditRow,
  | "credit_id" | "offer_id" | "song_key" | "wallet" | "amount_atomic" | "paid_atomic"
  | "claim_state" | "payment_state" | "payment_action"
> & {
  cutoff_at: number;
  claim_start_at: number | null;
  guard_nonce: string | null;
  name: string | null;
};

function winnerState(row: WinnerRow, now: number): RewardWinnerView["state"] {
  const payout = payoutStatus(row);
  if (row.paid_atomic !== "0" || payout === "confirmed") return "paid";
  // Only a payment that went out is on its way. One that was never sent, was
  // refused, is being cancelled or is blocked waits for the owner, and nobody
  // else can be paid before. A cancelled payment lets go of its prizes.
  if (payout === "sending" && !(row.guard_nonce && isOldPaymentId(row.guard_nonce))) return "paying";
  if (row.payment_state !== null) return "finish";
  if (row.claim_state === "accepted") return "ready";
  return isRewardCreditExpired(row.claim_state, row.claim_start_at, now) ? "expired" : "unclaimed";
}

/** Who won, newest drawing first. Reads only. A long drawing goes on in the next page. */
export async function rewardWinners(
  store: RewardStore,
  communityId: string,
  now: number,
  after?: { cutoffAt: number; offerId: string; creditId: string },
): Promise<{ drawings: DrawingWinners[]; next: string | null }> {
  const cutoffAt = after?.cutoffAt ?? Number.MAX_SAFE_INTEGER,
    offerId = after?.offerId ?? "",
    creditId = after?.creditId ?? "";
  // CROSS JOIN keeps this order of the tables: the drawings come from their index
  // and the reading ends with the page. Left to choose, SQLite reads every credit.
  const { results } = await store
    .statement(
      `SELECT c.credit_id,o.offer_id,o.song_key,o.cutoff_at,o.${store.claimStartColumn} AS claim_start_at,
         c.wallet,c.amount_atomic,c.paid_atomic,c.claim_state,p.state AS payment_state,p.guard_nonce,${PAYMENT_ACTION},
         CASE WHEN f.display_name IS NOT NULL AND NOT ${isHeldProfileText("f.community_id", "f.account_id")} THEN f.display_name END AS name
       FROM reward_offers o
       CROSS JOIN reward_credits c ON c.program_id=o.program_id AND c.offer_id=o.offer_id
       LEFT JOIN reward_payments p ON p.payment_id=c.payment_id
       LEFT JOIN community_profiles f ON f.community_id=?5 AND f.account_id=c.account_id
       WHERE o.program_id=?1 AND o.state='settled' AND (o.cutoff_at,o.offer_id)<=(?2,?3)
         AND (o.offer_id<>?3 OR c.credit_id>?4)
       ORDER BY o.cutoff_at DESC,o.offer_id DESC,c.credit_id LIMIT ${WINNERS_PAGE + 1}`,
      store.program,
      cutoffAt,
      offerId,
      creditId,
      communityId,
    )
    .all<WinnerRow>();
  const rows = results.slice(0, WINNERS_PAGE),
    last = rows.at(-1);
  const drawings = new Map<string, DrawingWinners>();
  for (const row of rows) {
    const state = winnerState(row, now);
    const drawing = drawings.get(row.offer_id) ?? {
      offerId: row.offer_id,
      songKey: row.song_key,
      drawnAt: row.cutoff_at,
      winners: [],
    };
    drawing.winners.push({
      id: row.credit_id,
      name: row.name?.trim() || null,
      wallet: `${row.wallet.slice(0, 6)}…${row.wallet.slice(-4)}`,
      amountAtomic: row.amount_atomic,
      state,
      claimBy:
        (state === "unclaimed" || state === "expired") && row.claim_start_at !== null
          ? row.claim_start_at + REWARD_CLAIM_EXPIRY_MS
          : null,
    });
    drawings.set(row.offer_id, drawing);
  }
  return {
    drawings: [...drawings.values()],
    next:
      results.length > WINNERS_PAGE && last
        ? `${last.cutoff_at}.${last.offer_id}.${last.credit_id}`
        : null,
  };
}
