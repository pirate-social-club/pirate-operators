import type { Hex } from "viem";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { songKeyOf } from "../packages/protocol/records.ts";

/** A song key is a hash that names one post for ever, so what was found stays. */
const postsBySongKey = new Map<string, Hex>();
/** The posts behind these song keys, for the ones that are indexed. The feed
 * lists only the newest 100 songs, and a song is not gone because it is older.
 * This names the post and nothing more: whether it may be shown is still
 * proved for that one song. */
export async function songPosts(
  db: D1Database,
  config: CommunityConfig,
  songKeys: readonly string[],
) {
  const wanted = new Set(songKeys);
  if ([...wanted].some((key) => !postsBySongKey.has(key))) {
    const { results } = await db
      .prepare("SELECT DISTINCT post_id FROM public_post_revisions WHERE community_id=?")
      .bind(config.communityId)
      .all<{ post_id: Hex }>();
    for (const { post_id: postId } of results) {
      const key = songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId,
      });
      if (wanted.has(key)) postsBySongKey.set(key, postId);
    }
  }
  const found = new Map<string, Hex>();
  for (const key of wanted) {
    const postId = postsBySongKey.get(key);
    if (postId) found.set(key, postId);
  }
  return found;
}
