import type {
  RewardCredit,
  RewardWalletView,
} from "../../../../packages/rewards/contracts.ts";

import {
  assertRewardCreditOwner,
  rewardWalletOwner,
} from "./private-reward-scope.ts";

export function rewardSummary(view: RewardWalletView, credits: RewardCredit[]) {
  assertRewardCreditOwner(credits, rewardWalletOwner(view));
  let earned = 0n,
    pending = 0n,
    claimable = 0n,
    held = 0n,
    awaiting = 0n;
  const seen = new Set<string>();
  for (const credit of credits) {
    if (seen.has(credit.credit_id)) throw Error("Duplicate reward credit.");
    seen.add(credit.credit_id);
    if (
      credit.chain_id !== view.chainId ||
      credit.token_address.toLowerCase() !== view.token.toLowerCase() ||
      credit.token_decimals !== view.decimals ||
      !/^(0|[1-9][0-9]*)$/.test(credit.amount_atomic) ||
      !/^(0|[1-9][0-9]*)$/.test(credit.paid_atomic)
    )
      throw Error("Reward currency changed. Reload to check again.");
    const amount = BigInt(credit.amount_atomic),
      paid = BigInt(credit.paid_atomic);
    if (paid > amount) throw Error("Invalid reward accounting.");
    if (credit.claim.status === "expired") {
      if (paid > 0n) throw Error("Invalid reward accounting.");
      continue;
    }
    const unpaid = amount - paid;
    earned += amount;
    pending += unpaid;
    if (credit.claim.status === "unclaimed") claimable += unpaid;
    else if (credit.claim.status === "subject_conflict") held += unpaid;
    else awaiting += unpaid;
  }
  return Object.fromEntries(
    Object.entries({ earned, pending, claimable, held, awaiting }).map(
      ([key, value]) => [key, value.toString()],
    ),
  ) as Record<"earned" | "pending" | "claimable" | "held" | "awaiting", string>;
}

/** One word about a drawing. Null when there is nothing to say: the member did
 * not sing for this one. What was won is a row of its own, so no word here
 * speaks of a win. */
export function drawingStatus(
  drawing: RewardWalletView["drawings"][number],
): "entered" | "notEntered" | "noPrize" | "checking" | null {
  if (drawing.qualified === false) return "notEntered";
  if (drawing.state === "no_prize") return "noPrize";
  if (drawing.qualified === null) {
    if (drawing.sung === false)
      return drawing.takeDidNotCount ? "notEntered" : null;
    return "checking";
  }
  return "entered";
}
