import type { CommunityFeed } from "../api-contract.ts";

/** The feed, read again. A song that has not changed stays the same object:
 * its card is rebuilt, and lets go of what it is playing, when it is not. */
export function renewFeed(
  before: CommunityFeed | null,
  next: CommunityFeed,
): CommunityFeed {
  if (!before || before.communityId !== next.communityId) return next;
  const kept = new Map(
    before.posts.map((song) => [JSON.stringify(song), song]),
  );
  return {
    ...next,
    posts: next.posts.map((song) => kept.get(JSON.stringify(song)) ?? song),
  };
}
