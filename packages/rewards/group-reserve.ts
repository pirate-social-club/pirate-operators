import { CommunityError, insist } from "../community/common.ts";
import type { RewardChain } from "./contracts.ts";
import type { RewardStore } from "./store.ts";
import { RewardTreasury } from "./treasury.ts";
import { REWARD_CLAIM_EXPIRY_MS, rewardAmount } from "./validation.ts";

interface Inventory {
  audit_cursor: string | null;
  received_atomic: string;
  cost_atomic: string;
  reserved_atomic: string;
  paid_atomic: string;
}

export async function backing(store: RewardStore, chain: RewardChain) {
  const treasury = new RewardTreasury(store, chain);
  for (let attempt = 0; attempt < 3; attempt++) {
    let audit;
    try {
      audit = await treasury.audit();
    } catch (error) {
      if (error instanceof CommunityError && error.code === "reward_audit_changed") continue;
      throw error;
    }
    insist(audit.complete, "reward_audit_catching_up", 409);
    insist(!audit.unmatched.length, "reward_unmatched_outgoing", 409);
    insist(audit.range && chain.balanceAt, "reward_reserve_not_funded", 409);
    const { cursor, received, through } = audit.range;
    const current = await store.statement(
      "SELECT audit_cursor,received_atomic FROM reward_inventory WHERE program_id=?", store.program,
    ).first<Pick<Inventory, "audit_cursor" | "received_atomic">>();
    if (current?.audit_cursor !== cursor || current.received_atomic !== received) continue;
    const balance = rewardAmount(await chain.balanceAt(store.profile, store.profile.payoutWallet, through));
    return { cursor, received, balance };
  }
  throw new CommunityError("reward_audit_changed", 409);
}

// Recheck inside the revision-guarded batch, including retries of the same attempt.
export function requireBacking(
  inventory: Inventory, checked: Awaited<ReturnType<typeof backing>>,
  minimum: bigint, increase = 0n,
) {
  const reserved = rewardAmount(inventory.reserved_atomic) + increase;
  insist(checked.cursor === inventory.audit_cursor && checked.received === inventory.received_atomic &&
    reserved >= minimum && checked.balance >= reserved &&
    rewardAmount(inventory.received_atomic) >= reserved +
      rewardAmount(inventory.cost_atomic) + rewardAmount(inventory.paid_atomic),
    "reward_reserve_not_funded", 409);
}

export async function reserveChange(
  store: RewardStore, delta: bigint,
  checked?: Awaited<ReturnType<typeof backing>>,
) {
  const inventory = await store.statement(
    "SELECT * FROM reward_inventory WHERE program_id=?", store.program,
  ).first<Inventory>();
  insist(inventory, "reward_inventory_missing", 503);
  const reserved = rewardAmount(inventory.reserved_atomic) + delta;
  insist(reserved >= 0n, "reward_reservation_corrupt", 503);
  if (delta > 0n) {
    insist(checked, "reward_reserve_not_funded", 409);
    requireBacking(inventory, checked, delta, delta);
  }
  return store.statement("UPDATE reward_inventory SET reserved_atomic=? WHERE program_id=?",
    String(reserved), store.program);
}

// Bound maintenance to one expired roster (at most 500 entries) per tick.
// The marker and reservation decrement share the program revision guard.
// Uses the chain's confirmed time, never later than the server's own; if no
// confirmed time is available, nothing is released.
export async function releaseExpired(
  store: RewardStore,
  serverNow: number,
  confirmedNow?: number,
) {
  if (
    typeof confirmedNow !== "number" ||
    !Number.isSafeInteger(confirmedNow) ||
    confirmedNow < 0 ||
    !Number.isSafeInteger(serverNow)
  )
    return [];
  const effectiveNow = Math.min(confirmedNow, serverNow);
  const offer = await store.statement(
    `SELECT offer_id FROM reward_offers WHERE program_id=? AND state='settled'
     AND cutoff_at<=? AND json_extract(purchase_evidence,'$.releasedAt') IS NULL
     ORDER BY cutoff_at,offer_id LIMIT 1`, store.program, effectiveNow - REWARD_CLAIM_EXPIRY_MS,
  ).first<string>("offer_id");
  if (!offer) return [];
  const credits = await store.statement(
    `SELECT amount_atomic FROM reward_credits WHERE program_id=? AND offer_id=?
     AND claim_state IN ('unclaimed','subject_conflict') AND payment_id IS NULL AND paid_atomic='0'`,
    store.program, offer,
  ).all<{ amount_atomic: string }>();
  const amount = credits.results.reduce((n, c) => n + rewardAmount(c.amount_atomic), 0n);
  return [
    await reserveChange(store, -amount),
    store.statement(
      `UPDATE reward_offers SET purchase_evidence=json_set(purchase_evidence,'$.releasedAt',?)
       WHERE program_id=? AND offer_id=?`, effectiveNow, store.program, offer,
    ),
  ];
}
