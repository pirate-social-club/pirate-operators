import type { CommunityFeed } from "../api-contract.ts";

/** Whether two values read from JSON say the same, in whatever order their
 * keys came. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>,
    keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]),
    )
  );
}

/** The feed, read again. A song that has not changed stays the same object:
 * its card is rebuilt, and lets go of what it is playing, when it is not. */
export function renewFeed(
  before: CommunityFeed | null,
  next: CommunityFeed,
): CommunityFeed {
  if (!before || before.communityId !== next.communityId) return next;
  const known = new Map(
    before.posts.map((song) => [song.manifest.postId, song]),
  );
  const feed = {
    ...next,
    posts: next.posts.map((song) => {
      const old = known.get(song.manifest.postId);
      return old && sameJson(old, song) ? old : song;
    }),
  };
  return sameJson(before, feed) ? before : feed;
}
