import type { Hex } from "viem";
import { unresolvedKey } from "./lost-files.ts";
import type { PostsProfile } from "./post-chain.ts";

// Not in post-index.ts: the hosted recognition Worker contains that file, and
// its bytes are pinned.

/** Where to look for a song's publications up to a block, oldest first, however
 * old the Posts contract is. The saved index holds the block of every song event
 * before its cursor, so only those blocks and what it has not read yet are left.
 * It only says where to look: the caller proves each event on chain. Without an
 * index every block since the deployment is left. */
export async function songLogRanges(
  db: D1Database | undefined,
  profile: PostsProfile,
  song: { communityId: Hex; postId: Hex },
  through: bigint,
) {
  const ranges: { from: bigint; to: bigint }[] = [];
  // The cursor that syncPublicPosts keeps for this contract.
  const cursor = await db
    ?.prepare("SELECT next_block FROM chain_scan_state WHERE chain_id=? AND contract_address=?")
    .bind(6343, profile.address)
    .first<{ next_block: string }>();
  let from = profile.deploymentBlock;
  if (db && cursor) {
    const { results } = await db
      .prepare(
        "SELECT DISTINCT block_number FROM public_post_revisions WHERE community_id IN (?,?) AND post_id=?",
      )
      .bind(song.communityId.toLowerCase(), unresolvedKey(song.communityId.toLowerCase()), song.postId.toLowerCase())
      .all<{ block_number: string }>();
    const next = BigInt(cursor.next_block);
    if (next > from) from = next;
    ranges.push(
      ...results
        .map((row) => BigInt(row.block_number))
        .filter((block) => block >= profile.deploymentBlock && block < from && block <= through)
        .sort((a, b) => (a < b ? -1 : 1))
        .map((block) => ({ from: block, to: block })),
    );
  }
  for (; from <= through; from += 10000n)
    ranges.push({ from, to: from + 9999n < through ? from + 9999n : through });
  return ranges;
}
