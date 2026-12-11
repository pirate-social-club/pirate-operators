// Focused contract for the instance-scoped stable projector: author-only
// refreshes reuse post and reader identity inside one mounted view, separate
// views never interfere, and genuine post changes replace identity.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPostProjector,
  projectSongPosts,
} from "../src/shell/decentralized-adapter.ts";
import { renewFeed } from "../src/shell/renew-feed.ts";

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
