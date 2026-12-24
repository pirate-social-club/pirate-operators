import type { CommunityFeed, PublicLivePostView } from "../api-contract.ts";

/** The feed a page opens with, from whichever read brought its songs. The feed
 * is read again a second later; a broadcast that is on should not wait for that. */
export function openingFeed(
  communityId: string,
  posts: CommunityFeed["posts"],
  source: { readonly livePosts?: unknown; readonly older?: unknown },
): CommunityFeed {
  return {
    schema: "pirate.community-feed/1",
    communityId,
    posts,
    ...(typeof source.older === "string" ? { older: source.older } : {}),
    ...(Array.isArray(source.livePosts)
      ? { livePosts: source.livePosts as PublicLivePostView[] }
      : {}),
  };
}
