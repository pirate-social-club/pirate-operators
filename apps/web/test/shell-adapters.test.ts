// Queued source assertions. The correction actor does not execute checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommunityFeed } from "../src/api-contract.ts";
import type { ShellPublicVideo } from "../src/shell/interfaces.ts";
import { communityChrome } from "../src/shell/chrome-adapter.ts";
import {
  handleInitial,
  safeAccountHandle,
} from "../src/shell/reference/account-handle.ts";
import {
  createPostProjector,
  projectSongPosts,
  songLibrary,
} from "../src/shell/decentralized-adapter.ts";

const feed = {
  schema: "pirate.community-feed/1",
  communityId: "community-a",
  posts: ["a", "b", "c"].map((postId) => ({
    manifest: {
      schema: "pirate.community-post/3",
      postId,
      authorId: "publisher-id",
      title: `Song ${postId}`,
      language: "en",
      rating: "general",
    },
    audioUrl: `/audio/${postId}`,
    postUrl: `/posts/${postId}`,
    transactionHash: "receipt",
    lyricsText: "Published lyrics",
  })),
} as CommunityFeed;
const input = {
  feed,
  communityId: "community-a",
  account: "0xAbC",
  currentUrl: new URL(
    "https://community.example/?language=en&lesson=old#/songs",
  ),
  study: true,
};
const progress = {
  communityId: "community-a",
  account: "0xabc",
  rows: [
    { postId: "a", currentStreak: 2 },
    { postId: "b", currentStreak: 0 },
    { postId: "c", currentStreak: 4 },
  ],
};

test("only a complete account/community-bound projection supplies streaks", () => {
  const collection = songLibrary({ ...input, progress });
  assert.equal(collection.state, "ready");
  assert.deepEqual(
    collection.active.map((song) => [song.id, song.currentStreak]),
    [
      ["c", 4],
      ["a", 2],
    ],
  );
  assert.deepEqual(
    collection.remaining.map((song) => song.id),
    ["b"],
  );
  assert.equal(
    new URL(collection.active[0]!.studyPath!).searchParams.get("study"),
    "c",
  );
  assert.equal(
    new URL(collection.active[0]!.studyPath!).searchParams.has("lesson"),
    false,
  );
  assert.equal(
    new URL(collection.active[0]!.studyPath!).searchParams.get("language"),
    "en",
  );
});

test("missing, stale, partial and invalid streak facts never become zero-day histories", () => {
  for (const invalid of [
    undefined,
    { ...progress, communityId: "elsewhere" },
    { ...progress, account: "different-account" },
    { ...progress, rows: progress.rows.slice(1) },
    { ...progress, rows: [...progress.rows, progress.rows[0]!] },
    {
      ...progress,
      rows: progress.rows.map((row) => ({ ...row, currentStreak: -1 })),
    },
    {
      ...progress,
      rows: progress.rows.map((row) => ({ ...row, currentStreak: 1.5 })),
    },
  ]) {
    const collection = songLibrary({ ...input, progress: invalid });
    assert.equal(collection.state, "not-yet-available");
    assert.deepEqual(collection.active, []);
    assert.equal(collection.remaining.length, 3);
    assert.ok(
      collection.remaining.every((song) => song.currentStreak === undefined),
    );
  }
  assert.equal(
    songLibrary({ ...input, account: undefined, progress }).state,
    "not-yet-available",
  );
});

test("published songs preserve server order and do not invent social/timing facts", () => {
  const posts = projectSongPosts(feed);
  assert.deepEqual(
    posts.map((post) => post.id),
    ["a", "b", "c"],
  );
  assert.ok(posts.every((post) => post.technicalAuthorId === "publisher-id"));
  assert.ok(
    posts.every(
      (post) =>
        // No public label: the fallback name only (pinned literal for
        // "publisher-id" from shell/fallback-name.ts), never an avatar.
        post.authorHandle === "User B58AJA" && post.authorAvatarSrc === undefined,
    ),
  );
  assert.ok(posts.every((post) => post.body === ""));
  assert.ok(
    posts.every(
      (post) => post.publishedAt === undefined && post.authorHref === undefined,
    ),
  );
  assert.ok(
    songLibrary({ ...input, study: false }).remaining.every(
      (song) => !song.studyPath && song.activities?.join() === "karaoke",
    ),
  );
});

test("only an unambiguous bound public projection supplies an author display identity", () => {
  const authors = {
    communityId: "community-a",
    rows: [
      {
        authorId: "publisher-id",
        publicHandle: "public-fixture-handle",
        avatarRef: "/profile/avatar",
        profileHref: "/u/public-fixture-handle",
      },
    ],
  };
  const known = projectSongPosts(feed, authors);
  assert.equal(known[0]!.authorHandle, "public-fixture-handle");
  assert.equal(known[0]!.authorAvatarSrc, "/profile/avatar");
  assert.equal(known[0]!.technicalAuthorId, "publisher-id");
  for (const unavailable of [
    { ...authors, communityId: "different-community" },
    { ...authors, rows: [...authors.rows, authors.rows[0]!] },
    {
      ...authors,
      rows: [{ authorId: "unrelated-author", displayName: "Fixture profile" }],
    },
  ]) {
    const unknown = projectSongPosts(feed, unavailable);
    assert.equal(unknown[0]!.authorHandle, "User B58AJA");
    assert.equal(unknown[0]!.authorHref, undefined);
  }
});

test("an unnamed member keeps their profile link without an avatar across song, live and video posts", () => {
  const unnamedId = "0x" + "8".repeat(64);
  const profileHref = `/#profile-${unnamedId}`;
  const avatarRef = `/api/public/authors/${unnamedId}/media/avatar/${"a".repeat(64)}.png`;
  const authors = {
    communityId: "community-a",
    rows: [
      {
        authorId: unnamedId,
        displayName: "   ",
        avatarRef,
        profileHref,
      },
    ],
  };
  const mixedFeed = {
    schema: "pirate.community-feed/1",
    communityId: "community-a",
    posts: [
      {
        manifest: {
          schema: "pirate.community-post/4",
          postId: "0x" + "1".repeat(64),
          authorId: unnamedId,
          title: "Unnamed Song",
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${"0x" + "1".repeat(64)}/audio`,
        postUrl: `/#song-${"0x" + "1".repeat(64)}`,
        transactionHash: "0x" + "2".repeat(64),
      },
    ],
    livePosts: [
      {
        schema: "pirate.community-live-post/1",
        postId: "0x" + "3".repeat(64),
        slug: "unnamed-live",
        title: "Unnamed Live",
        authorId: unnamedId,
        state: "live",
        postUrl: "/posts/unnamed-live/",
        startedAtMs: Date.UTC(2026, 11, 25),
        replayUntilMs: Date.UTC(2026, 11, 26),
      },
    ],
  } as CommunityFeed;
  const video = {
    id: "00000000-0000-4000-8000-000000000001",
    authorId: unnamedId,
    title: "Unnamed Video",
    readyAt: Date.UTC(2026, 11, 25, 1),
    picture: () => undefined,
    menuActions: () => [],
  } as unknown as ShellPublicVideo;

  const projected = createPostProjector()(mixedFeed, authors, [video]);
  const live = projected.find((post) => post.id === "0x" + "3".repeat(64))!;
  const song = projected.find((post) => post.id === "0x" + "1".repeat(64))!;
  const clip = projected.find((post) => post.id === video.id)!;
  for (const post of [live, song, clip]) {
    assert.match(post.authorHandle ?? "", /^User [0-9A-Z]{6}$/);
    assert.equal(post.authorAvatarSrc, undefined);
    assert.equal(post.authorHref, profileHref);
  }
  const pureSong = projectSongPosts(mixedFeed, authors).find(
    (post) => post.id === "0x" + "1".repeat(64),
  )!;
  assert.equal(pureSong.authorAvatarSrc, undefined);
  assert.equal(pureSong.authorHref, profileHref);

  // Unsafe profile paths stay rejected even for an unambiguous row.
  for (const unsafe of ["//evil.example/p", "https://evil.example/p", "/a\\b"]) {
    const [rejected] = projectSongPosts(mixedFeed, {
      communityId: "community-a",
      rows: [{ authorId: unnamedId, profileHref: unsafe }],
    });
    assert.equal(rejected!.authorHref, undefined);
  }
});

test("community and post chrome retain their own mobile header policy", () => {
  const home = communityChrome("home", "/", false, "community-a");
  assert.equal(home.mode, "standard");
  assert.equal(home.hideMobileHeader, true);
  assert.notEqual(home.hideMobileFooter, true);
  const detail = communityChrome("song", "/", false, "community-a");
  assert.equal(detail.hideMobileHeader, true);
  assert.equal(detail.hideMobileFooter, true);
  assert.equal(detail.activeItemId, "none");
  assert.equal(
    communityChrome("songs", "/", false, "community-a").mobileTitle,
    "Your songs",
  );
  assert.equal(
    communityChrome("notifications", "/", false, "community-a").activeItemId,
    "notifications",
  );
  assert.equal(
    communityChrome("notifications", "/", false, "community-a").mobileActiveItem,
    "notifications",
  );
  assert.equal(
    communityChrome("settings", "/", false, "community-a").activeItemId,
    "settings",
  );
});

test("account handles ignore raw hex addresses and derive initials only from handles", () => {
  assert.equal(
    safeAccountHandle("0x2222222222222222222222222222222222222222"),
    undefined,
  );
  assert.equal(
    handleInitial("0x2222222222222222222222222222222222222222"),
    undefined,
  );
  assert.equal(safeAccountHandle("harbor.8s28"), "harbor.8s28");
  assert.equal(handleInitial("harbor.8s28"), "H");
  assert.equal(handleInitial("@wavemaker"), "W");
});

test("activity/verification/operator takeover routes never inherit app navigation", () => {
  assert.equal(communityChrome("home", "/", true, "community-a").mode, "bare");
  assert.equal(
    communityChrome("home", "/verify", false, "community-a").mode,
    "bare",
  );
  assert.equal(
    communityChrome("home", "/operator", false, "community-a").mode,
    "bare",
  );
  assert.equal(
    communityChrome("home", "/wallet", false, "community-a").activeItemId,
    "wallet",
  );
});

test("song artworkUrl is projected only when bound to the canonical post artwork path", () => {
  const postWithCover = "0x" + "1".repeat(64);
  const postWithoutCover = "0x" + "2".repeat(64);
  const postWithSpoofedCover = "0x" + "3".repeat(64);
  const artworkFeed = {
    schema: "pirate.community-feed/1",
    communityId: "community-a",
    posts: [
      {
        manifest: {
          schema: "pirate.community-post/4",
          postId: postWithCover,
          authorId: "publisher-id",
          title: "Harbor Lights",
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${postWithCover}/audio`,
        artworkUrl: `/api/public/posts/${postWithCover}/artwork`,
        postUrl: `/#song-${postWithCover}`,
        transactionHash: "receipt-1",
      },
      {
        manifest: {
          schema: "pirate.community-post/4",
          postId: postWithoutCover,
          authorId: "publisher-id",
          title: "Low Tide",
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${postWithoutCover}/audio`,
        postUrl: `/#song-${postWithoutCover}`,
        transactionHash: "receipt-2",
      },
      {
        manifest: {
          schema: "pirate.community-post/4",
          postId: postWithSpoofedCover,
          authorId: "publisher-id",
          title: "Spoofed Cover",
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${postWithSpoofedCover}/audio`,
        artworkUrl: "https://evil.example/cover.jpg",
        postUrl: `/#song-${postWithSpoofedCover}`,
        transactionHash: "receipt-3",
      },
    ],
  } as CommunityFeed;

  const projected = projectSongPosts(artworkFeed);
  assert.equal(
    projected[0]!.mediaSrc,
    `/api/public/posts/${postWithCover}/artwork`,
  );
  assert.equal(projected[1]!.mediaSrc, undefined);
  assert.equal(projected[2]!.mediaSrc, undefined);

  const projector = createPostProjector();
  const memoProjected = projector(artworkFeed);
  assert.equal(
    memoProjected[0]!.mediaSrc,
    `/api/public/posts/${postWithCover}/artwork`,
  );
  assert.equal(memoProjected[1]!.mediaSrc, undefined);
  assert.equal(memoProjected[2]!.mediaSrc, undefined);

  const library = songLibrary({
    feed: artworkFeed,
    communityId: "community-a",
    currentUrl: new URL("https://community.example/#/songs"),
    study: false,
  });
  assert.equal(
    library.remaining[0]!.artwork,
    `/api/public/posts/${postWithCover}/artwork`,
  );
  assert.equal(library.remaining[1]!.artwork, undefined);
  assert.equal(library.remaining[2]!.artwork, undefined);
});
