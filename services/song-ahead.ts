import { accountSession, type AuthContext } from "../packages/community/accounts.ts";
import { bytes32, canonical, jsonBody } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import { songChanges } from "./song-changes.ts";

/** Proves the song of a new lesson on the chain beside the live configuration,
 * not after it. `expected` is the configuration kept for reading, and it only
 * says what to ask under: the proof is used when the live configuration, read
 * by this same request, is exactly that one. In any other case, and after any
 * failure, the song is proved again under the live one. So a lesson still
 * starts only on what the chain has said to this request. */
export function songAhead(input: {
  request: Request;
  db: D1Database;
  context: AuthContext;
  reads: PublicReadPorts;
  expected: readonly CommunityConfig[];
}) {
  const { db, reads, expected, context } = input,
    // Copied now: the request's own body is read once the configuration is in.
    copy = input.request.clone();
  const early = (async () => {
    await accountSession(input.request, db, context);
    const { song } = (await jsonBody(copy)) as { song?: { postId?: unknown } },
      postId = bytes32(song?.postId);
    const songs = await publicSongs(
      db,
      expected.at(-1)!,
      { ...reads, configurationHistory: async () => expected },
      postId,
    );
    return { postId, songs };
  })().catch(() => undefined);
  return async (postId: string, config: CommunityConfig) => {
    const [found, live] = await Promise.all([early, reads.configurationHistory?.()]);
    if (
      found?.postId === postId &&
      found.songs.length === 1 &&
      live &&
      canonical(live) === canonical(expected) &&
      canonical(live.at(-1)) === canonical(config) &&
      // It may have been withdrawn while the configuration was still on its way.
      !(await songChanges(db, context.communityId)).get(postId)?.withdrawnAt
    )
      return found.songs;
    return publicSongs(db, config, reads, postId);
  };
}
