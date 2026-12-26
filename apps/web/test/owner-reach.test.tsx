// Unnamed members remain reachable from a video, a song and a live post on a
// phone so the community owner can open their profile to block them.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import type { CommunityFeed } from "../src/api-contract.ts";
import { HomeFeed } from "../src/media/home-feed.tsx";
import {
  authorJoinResolver,
  createPostProjector,
} from "../src/shell/decentralized-adapter.ts";
import { CommunityPostCard } from "../src/shell/reference/community-post-card.tsx";
import { SongDetailScreen } from "../src/shell/song-detail-screen.tsx";

const communityId = "0x" + "1".repeat(64);
const unnamedId = "0x" + "8".repeat(64);
const songPostId = "0x" + "2".repeat(64);
const livePostId = "0x" + "3".repeat(64);
const profileHref = `/#profile-${unnamedId}`;
const avatarRef = `/api/public/authors/${unnamedId}/media/avatar/${"a".repeat(64)}.png`;

const authors = {
  communityId,
  rows: [{ authorId: unnamedId, avatarRef, profileHref }],
};

const feed: CommunityFeed = {
  schema: "pirate.community-feed/1",
  communityId,
  posts: [
    {
      manifest: {
        schema: "pirate.community-post/4",
        postId: songPostId,
        authorId: unnamedId,
        title: "Harbor Beat",
        language: "en",
        rating: "general",
      },
      audioUrl: `/api/public/posts/${songPostId}/audio`,
      postUrl: `/#song-${songPostId}`,
      transactionHash: "0x" + "4".repeat(64),
    },
  ],
  livePosts: [
    {
      schema: "pirate.community-live-post/1",
      postId: livePostId,
      slug: "unnamed-live",
      title: "Evening Broadcast",
      authorId: unnamedId,
      state: "live",
      postUrl: "/posts/unnamed-live/",
      startedAtMs: Date.UTC(2026, 11, 25),
      replayUntilMs: Date.UTC(2026, 11, 26),
    },
  ],
};

let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        onchange: null,
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("phone Home video links an unnamed author to their profile without showing their picture", async () => {
  const videoId = "00000000-0000-4000-8000-000000000009";
  const navigated: string[] = [];
  const transport: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("/api/media/feed")) {
      return Response.json({
        version: MEDIA_VERSION,
        items: [
          {
            id: videoId,
            authorId: unnamedId,
            songKey: "0x" + "5".repeat(64),
            songRevision: 1,
            title: "Harbor Beat",
            readyAt: Date.UTC(2026, 11, 25),
            playbackUrl: `/api/media/${videoId}/playback`,
            durationMs: 4_000,
          },
        ],
        nextCursor: null,
      });
    }
    return new Response(null, { status: 503 });
  };
  const joinOf = authorJoinResolver({ communityId }, authors);
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <HomeFeed
        communityId={communityId}
        songs={feed.posts}
        authorOf={joinOf}
        activities={() => []}
        navigate={(href) => navigated.push(href)}
        transport={transport}
      />
    ),
    host,
  );
  const authorButton = await vi.waitFor(() => {
    flush();
    const button = host.querySelector<HTMLButtonElement>("button[data-feed-author]");
    expect(button).not.toBeNull();
    return button!;
  });
  expect(authorButton.textContent).toMatch(/^User [0-9A-Z]{6}$/);
  const avatarButton = host.querySelector<HTMLButtonElement>('button[data-feed-action="author"]');
  expect(avatarButton).not.toBeNull();
  expect(host.querySelector(`img[src="${avatarRef}"]`)).toBeNull();
  authorButton.click();
  avatarButton!.click();
  expect(navigated).toEqual([profileHref, profileHref]);
});

test("song card, song detail and live post link an unnamed author to their profile without showing their picture", () => {
  const posts = createPostProjector()(feed, authors);
  const songPost = posts.find((post) => post.id === songPostId)!;
  const livePost = posts.find((post) => post.id === livePostId)!;

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <div>
        <div data-test-song-card>
          <CommunityPostCard post={songPost} titleHref={`/#song-${songPostId}`} />
        </div>
        <div data-test-live-card>
          <CommunityPostCard post={livePost} titleHref={livePost.live!.postUrl} />
        </div>
        <div data-test-song-detail>
          <SongDetailScreen
            communityName="Harbor Club"
            post={songPost}
            language="en"
            onBack={() => {}}
            onOpenCommunity={() => {}}
          />
        </div>
      </div>
    ),
    host,
  );
  flush();
  for (const selector of ["[data-test-song-card]", "[data-test-live-card]", "[data-test-song-detail]"]) {
    const scope = host.querySelector(selector)!;
    const link = scope.querySelector<HTMLAnchorElement>(`a[href="${profileHref}"]`);
    expect(link, selector).not.toBeNull();
    expect(link!.textContent).toMatch(/^User [0-9A-Z]{6}$/);
    expect(scope.querySelector(`img[src="${avatarRef}"]`), selector).toBeNull();
  }
});
