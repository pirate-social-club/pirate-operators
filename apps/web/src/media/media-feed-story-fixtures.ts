import clip1Url from "../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4";
import clip2Url from "../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-2.mp4";
import clip3Url from "../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-3.mp4";
import {
  MEDIA_VERSION,
  type MediaFeedItem,
  type MediaFeedPage,
} from "../../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../../packages/protocol/records.ts";
import type { MediaClient } from "./client.ts";
import type { MediaFeedCardMeta } from "./MediaFeed.tsx";

const STORY_COMMUNITY_ID = `0x${"a".repeat(64)}` as const;
const STORY_POSTS_CONTRACT = `0x${"1".repeat(40)}` as const;
const storySongKey = (postId: `0x${string}`) =>
  songKeyOf({
    chainId: 6343,
    posts: STORY_POSTS_CONTRACT,
    communityId: STORY_COMMUNITY_ID,
    postId,
  });

/** Cleared public fixture clips conforming to pirate.community-media/1. */
export const danceHomeFixtureItems: readonly MediaFeedItem[] = [
  {
    id: "00000000-0000-4000-8000-000000000101",
    songKey: storySongKey(`0x${"1".repeat(64)}`),
    songRevision: 1,
    title: "Midnight Waves",
    readyAt: 1796582400000,
    playbackUrl: clip1Url,
    durationMs: 4000,
  },
  {
    id: "00000000-0000-4000-8000-000000000102",
    songKey: storySongKey(`0x${"2".repeat(64)}`),
    songRevision: 1,
    title: "Harbor Lights",
    readyAt: 1796582100000,
    playbackUrl: clip2Url,
    durationMs: 4000,
  },
  {
    id: "00000000-0000-4000-8000-000000000103",
    songKey: storySongKey(`0x${"3".repeat(64)}`),
    songRevision: 1,
    title: "Low Tide",
    readyAt: 1796581800000,
    playbackUrl: clip3Url,
    durationMs: 4000,
  },
];

/** Fixture-only presentation metadata for Paper Screens/Posts/Feed (8YJ-0).
 * Production media feed items omit social/author fields when unavailable. */
export function createFixtureMetaForItem(
  onAction: (action: string, item: MediaFeedItem) => void,
): (item: MediaFeedItem) => MediaFeedCardMeta | undefined {
  const details: Record<
    string,
    { authorName: string; caption: string; artist: string }
  > = {
    "00000000-0000-4000-8000-000000000101": {
      authorName: "wavemaker",
      caption: "Late-night loop, take two.",
      artist: "The Tidewater",
    },
    "00000000-0000-4000-8000-000000000102": {
      authorName: "harbor.8s28",
      caption: "Chorus footwork rehearsal in one take.",
      artist: "The Tidewater",
    },
    "00000000-0000-4000-8000-000000000103": {
      authorName: "nightowl.8s28",
      caption: "Slow groove warm-up.",
      artist: "Breakwater Trio",
    },
  };
  return (item) => {
    const entry = details[item.id];
    if (!entry) return undefined;
    return {
      authorName: entry.authorName,
      caption: entry.caption,
      artist: entry.artist,
      onAuthorClick: () => onAction("author", item),
      onShareClick: () => onAction("share", item),
      activities: [
        {
          id: "study",
          label: "Study",
          onClick: () => onAction("study", item),
        },
        {
          id: "karaoke",
          label: "Karaoke",
          onClick: () => onAction("karaoke", item),
        },
        {
          id: "dance",
          label: "Dance",
          onClick: () => onAction("dance", item),
        },
      ],
    };
  };
}

export function createFixtureMediaClient(
  mode: "ready" | "empty" | "error" = "ready",
): MediaClient {
  const unsupported = (): never => {
    throw new Error("Preview story client only serves GET /api/media/feed.");
  };
  return {
    async feed(cursor?: string): Promise<MediaFeedPage> {
      if (mode === "error") throw new Error("Feed unavailable");
      if (mode === "empty") {
        return { version: MEDIA_VERSION, items: [], cursor: null };
      }
      if (!cursor) {
        return {
          version: MEDIA_VERSION,
          items: danceHomeFixtureItems.slice(0, 2),
          cursor: "page-2",
        };
      }
      return {
        version: MEDIA_VERSION,
        items: danceHomeFixtureItems.slice(2),
        cursor: null,
      };
    },
    capability: unsupported,
    reserve: unsupported,
    upload: unsupported,
    status: unsupported,
    retry: unsupported,
    withdraw: unsupported,
  };
}
