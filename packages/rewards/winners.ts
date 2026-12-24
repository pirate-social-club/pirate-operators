import type { PaymentRow, RewardStore } from "./store.ts";
import { isRewardCreditExpired, REWARD_CLAIM_EXPIRY_MS } from "./validation.ts";

export const WINNERS_PAGE = 100;

export interface RewardWinnerView {
  id: string;
  /** The name of their profile, or null. */
  name: string | null;
  /** Their own address, shortened: enough to find their ready claim. */
  wallet: string;
  amountAtomic: string;
  state: "unclaimed" | "ready" | "paying" | "paid" | "expired";
  /** When the time to claim ends or ended, while nothing was claimed. */
  claimBy: number | null;
}
export interface DrawingWinners {
  offerId: string;
  songKey: string;
  drawnAt: number;
  winners: RewardWinnerView[];
}
interface WinnerRow {
  credit_id: string;
  offer_id: string;
  song_key: string;
  cutoff_at: number;
  claim_start_at: number | null;
  wallet: string;
  amount_atomic: string;
  paid_atomic: string;
  claim_state: "unclaimed" | "accepted" | "subject_conflict";
  payment_id: string | null;
  payment_state: PaymentRow["state"] | null;
  name: string | null;
}

function winnerState(row: WinnerRow, now: number): RewardWinnerView["state"] {
  if (row.paid_atomic !== "0" || row.payment_state === "confirmed") return "paid";
  // A cancelled payment lets go of its claims, so any other one is still open.
  if (row.payment_id !== null) return "paying";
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
  // Each listed drawing has a winner, except that the one the last page ended in
  // may have no more: this many drawings always fill a page and its next row.
  const { results } = await store
    .statement(
      `WITH drawn AS (
         SELECT o.offer_id,o.song_key,o.cutoff_at,o.${store.claimStartColumn} AS claim_start_at
         FROM reward_offers o
         WHERE o.program_id=?1 AND o.state='settled' AND (o.cutoff_at,o.offer_id)<=(?2,?3)
           AND EXISTS (SELECT 1 FROM reward_credits x WHERE x.program_id=o.program_id AND x.offer_id=o.offer_id)
         ORDER BY o.cutoff_at DESC,o.offer_id DESC LIMIT ${WINNERS_PAGE + 2})
       SELECT c.credit_id,d.offer_id,d.song_key,d.cutoff_at,d.claim_start_at,c.wallet,c.amount_atomic,
         c.paid_atomic,c.claim_state,c.payment_id,p.state AS payment_state,f.display_name AS name
       FROM drawn d
       JOIN reward_credits c ON c.program_id=?1 AND c.offer_id=d.offer_id
       LEFT JOIN reward_payments p ON p.payment_id=c.payment_id
       LEFT JOIN community_profiles f ON f.community_id=?5 AND f.account_id=c.account_id
       WHERE d.offer_id<>?3 OR c.credit_id>?4
       ORDER BY d.cutoff_at DESC,d.offer_id DESC,c.credit_id LIMIT ${WINNERS_PAGE + 1}`,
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
