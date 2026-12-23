// Focused contract for the instance-scoped stable projector: author-only
// refreshes reuse post and reader identity inside one mounted view, separate
// views never interfere, and genuine post changes replace identity.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPostProjector,
  projectSongPosts,
} from "../src/shell/decentralized-adapter.ts";
import { renewFeed, sameJson } from "../src/shell/renew-feed.ts";
import type { ShellPublicVideo } from "../src/shell/interfaces.ts";

const feed = {
  schema: "pirate.community-feed/1",
  communityId: "0xcommunity",
  posts: [
    {
      manifest: {
        schema: "pirate.community-post/4",
        postId: "0xpost",
        authorId: "0xauthor",
        title: "Song",
        language: "en",
        rating: "general",
      },
      audioUrl: "/api/public/posts/0xpost/audio",
      postUrl: "/#song-0xpost",
      transactionHash: "0xtx",
    },
  ],
} as unknown as Parameters<typeof projectSongPosts>[0];
type Feed = Parameters<typeof projectSongPosts>[0];
const named = {
  communityId: "0xcommunity",
  rows: [{ authorId: "0xauthor", displayName: "Author One" }],
} as unknown as NonNullable<Parameters<typeof projectSongPosts>[1]>;

test("one instance: authors-only refresh reuses object and reader, updates join", () => {
  const project = createPostProjector();
  const first = project(feed, undefined);
  const second = project(feed, named);
  assert.equal(second[0], first[0]);
  assert.equal(second[0]!.readPlayback, first[0]!.readPlayback);
  assert.equal(first[0]!.authorHandle, "Author One");
});

test("separate instances do not interfere", () => {
  const a = createPostProjector();
  const b = createPostProjector();
  const aFirst = a(feed, named);
  const bRows = b(feed, undefined);
  assert.notEqual(bRows[0], aFirst[0]);
  assert.equal(bRows[0]!.authorHandle, "User 6Q5JFR"); // fallback for "0xauthor"
  // Projecting later in instance A must never mutate instance B rows.
  a(feed, undefined);
  assert.equal(bRows[0]!.authorHandle, "User 6Q5JFR"); // fallback for "0xauthor"
  assert.equal(aFirst[0]!.authorHandle, "User 6Q5JFR");
});

test("genuine post change replaces identity", () => {
  const project = createPostProjector();
  const first = project(feed, undefined);
  const changed = {
    ...feed,
    posts: [{ ...feed.posts[0], audioUrl: "/api/public/posts/0xpost/other" }],
  } as Feed;
  const second = project(changed, undefined);
  assert.notEqual(second[0], first[0]);
  assert.notEqual(second[0]!.readPlayback, first[0]!.readPlayback);
});

test("projectSongPosts stays pure: callers never share or mutate rows", () => {
  const first = projectSongPosts(feed, named);
  const second = projectSongPosts(feed, undefined);
  assert.notEqual(second[0], first[0]);
  assert.equal(first[0]!.authorHandle, "Author One");
  assert.equal(second[0]!.authorHandle, "User 6Q5JFR");
});

test("a feed read again keeps its unchanged songs, and only those", () => {
  const project = createPostProjector();
  const song = (postId: string, title = postId) => ({
    ...feed.posts[0]!,
    manifest: { ...feed.posts[0]!.manifest, postId, title },
  });
  const read = (...posts: Feed["posts"]) =>
    JSON.parse(JSON.stringify({ ...feed, posts })) as Feed;
  const before = read(song("0xa"), song("0xb"), song("0xc"));
  const [a, , c] = project(before);
  const next = renewFeed(before, {
    ...read(song("0xnew"), song("0xc"), song("0xa"), song("0xb", "Renamed")),
    livePosts: [],
  });
  assert.deepEqual(next.livePosts, []);
  const after = project(next);
  assert.deepEqual(
    after.map(({ id, title }) => [id, title]),
    [
      ["0xnew", "0xnew"],
      ["0xc", "0xc"],
      ["0xa", "0xa"],
      ["0xb", "Renamed"],
    ],
  );
  assert.equal(after[1], c);
  assert.equal(after[2], a);
  const elsewhere = { ...read(song("0xa")), communityId: "0xother" };
  assert.equal(renewFeed(before, elsewhere), elsewhere);
  assert.equal(renewFeed(null, before), before);
});

test("a broadcast whose replay is over stands at its own time, and every other one first", () => {
  const day = (n: number) => Date.UTC(2026, 11, n);
  const song = (postId: string, at?: number) => ({
    ...feed.posts[0]!,
    manifest: { ...feed.posts[0]!.manifest, postId, ...(at ? { publishedAt: at / 1000 } : {}) },
  });
  const live = (postId: string, startedAtMs: number, state: "live" | "ended", replay?: "preparing" | "ended") => ({
    schema: "pirate.community-live-post/1", postId, slug: postId, title: postId, state,
    postUrl: `/posts/${postId}/`, startedAtMs, replayUntilMs: startedAtMs + 1, ...(replay ? { replay } : {}),
  });
  const read = {
    ...feed,
    posts: [song("new", day(9)), song("undated"), song("old", day(3))],
    livePosts: [live("on", day(8), "live"), live("soon", day(7), "ended", "preparing"), live("watch", day(2), "ended"),
      live("over", day(6), "ended", "ended"), live("oldest", day(1), "ended", "ended")],
  } as unknown as Feed;
  for (const posts of [projectSongPosts(read), createPostProjector()(read)])
    assert.deepEqual(posts.map((post) => post.id), ["on", "soon", "watch", "new", "undated", "over", "old", "oldest"]);
  const video = (id: string, readyAt: number) =>
    ({ id, title: id, readyAt, picture: () => undefined, menuActions: () => [] }) as unknown as ShellPublicVideo;
  assert.deepEqual(
    createPostProjector()({ ...read, posts: [song("new", day(9)), song("old", day(3))] }, undefined, [
      video("newest", day(10)), video("between", day(4)),
    ]).map((post) => post.id),
    ["on", "soon", "watch", "newest", "new", "over", "between", "old", "oldest"],
  );
});

test("a song whose keys come in another order has not changed", () => {
  const reversed = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(reversed)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([key, inner]) => [key, reversed(inner)]),
          )
        : value;
  const again = reversed(feed) as Feed;
  assert.notEqual(JSON.stringify(again), JSON.stringify(feed));
  assert.equal(renewFeed(feed, again), feed);
  const grown = { ...again, livePosts: [] };
  assert.equal(renewFeed(feed, grown).posts[0], feed.posts[0]);
});

test("JSON is the same only when all of it is", () => {
  assert.ok(sameJson({ a: [1, { b: null }], c: "" }, { c: "", a: [1, { b: null }] }));
  for (const [a, b] of [
    [[1, 2], [2, 1]],
    [[1], [1, 2]],
    [[], {}],
    [{ a: 1 }, { a: 1, b: 1 }],
    [{ a: undefined }, { b: undefined }],
    [{ a: null }, { a: {} }],
    [{ a: 0 }, { a: "0" }],
    [{ a: { b: [{ c: 1 }] } }, { a: { b: [{ c: 2 }] } }],
  ])
    assert.ok(!sameJson(a, b), JSON.stringify([a, b]));
});
