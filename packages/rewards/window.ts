import type { PublicClient } from "viem";
import { insist } from "../community/common.ts";

/** Most blocks read for the results of one offer. */
export const MAX_RESULT_BLOCKS = 5_000_000n;
/** About a day of blocks shows how fast the chain is. */
const MEASURED_BLOCKS = 100_000n;
const HOUR_MS = 3_600_000n;

/**
 * The longest an offer may stay open and still be read afterwards, in whole
 * hours. Blocks are counted but offers are set in time, so the chain's present
 * speed is measured. A tenth is kept back in case it becomes faster.
 */
export async function longestResultWindow(
  client: Pick<PublicClient, "getBlock">,
  from: bigint,
): Promise<number> {
  // The speed is the chain's and not the contract's, which may be minutes old.
  const head = await client.getBlock({ blockTag: "latest" });
  insist(head.number > 0n, "reward_window_unmeasured", 503);
  const low = head.number > MEASURED_BLOCKS ? head.number - MEASURED_BLOCKS
    : from < head.number ? from : head.number - 1n;
  const first = await client.getBlock({ blockNumber: low });
  const elapsedMs = (head.timestamp - first.timestamp) * 1000n;
  insist(first.number === low && elapsedMs > 0n, "reward_window_unmeasured", 503);
  const longest = (MAX_RESULT_BLOCKS * elapsedMs * 9n) / ((head.number - low) * 10n);
  return Number((longest / HOUR_MS) * HOUR_MS);
}
