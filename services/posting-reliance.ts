// A new community may post before its registration, or its first activation, is
// in a safe block. This remembers the block that such a post stood on. If the
// chain replaces it, the site says so in its log and posts nothing more until
// a safe block holds the community. In memory: after a restart only the
// registration's own block is still compared, with the one in the signed plan.
import type { Hex, PublicClient } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { logUnnamedError } from "../packages/community/unnamed-error-log.ts";

interface Relied {
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  replaced: boolean;
}
const relied = new Map<string, Relied>();

export function sayRegistrationReplaced() {
  logUnnamedError("posting", new CommunityError("community_registration_replaced", 503));
}

/** Whether the block that posts stood on has been replaced. Costs nothing
 * unless something was posted before the safe block. A failed read is no answer. */
export async function reliedBlockReplaced(client: PublicClient, communityId: string) {
  const held = relied.get(communityId);
  if (!held) return false;
  if (!held.replaced)
    held.replaced = (await client.getBlock({ blockNumber: held.blockNumber })).hash !== held.blockHash;
  if (held.replaced) sayRegistrationReplaced();
  return held.replaced;
}
/** Whether a running post stands on a block that is not known to be safe yet. */
export const postingOnInclusion = (communityId: string) => relied.has(communityId);
/** What was found so far, without asking the chain. */
export const knownReplaced = (communityId: string) => relied.get(communityId)?.replaced === true;
export function relyOn(communityId: string, block: { blockNumber: bigint; blockHash: Hex }) {
  if (!knownReplaced(communityId))
    relied.set(communityId, { blockNumber: block.blockNumber, blockHash: block.blockHash, replaced: false });
}
/** A safe block holds the community again. */
export const registrationSettled = (communityId: string) => void relied.delete(communityId);
