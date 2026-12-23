// A page published under an ENS name stays online after its site is upgraded.
// So the first shipped page must still understand this server. Its frozen
// reader runs here against the real installed route and a local chain.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  canonicalAudioUrl,
  fetchListenerCommunity,
  parseListenerConfig,
} from "../apps/web/test/fixtures/listener-page-v1.mjs";
import type { PostSchema } from "../packages/community/post-manifest.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

// A new kind of song post does not compile until it is added here. If the old
// page then skips it, visitors under an ENS name would silently miss songs.
const KINDS: Record<PostSchema, true> = {
  "pirate.community-post/1": true,
  "pirate.community-post/2": true,
  "pirate.community-post/3": true,
  "pirate.community-post/4": true,
};

test("the first shipped page under an ENS name still reads this server", { timeout: 180_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { db, deployment } = f.application,
    owner = await f.login();
  await f.publish(owner);
  const tables = await db
    .prepare("SELECT name FROM sqlite_master WHERE name='community_profiles'")
    .first();
  if (!tables) {
    const sql = await readFile(
      new URL("../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url),
      "utf8",
    );
    await db.batch(
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => db.prepare(part)),
    );
  }
  const named = await owner.write(
    "/api/profile/owner",
    "PUT",
    JSON.stringify({
      mutationId: "22222222-2222-4222-8222-222222222222",
      expectedRevision: 0,
      displayName: "Fixture author",
      bio: null,
      avatarRef: null,
      coverRef: null,
    }),
    { "content-type": "application/json" },
  );
  assert.equal(named.status, 200, await named.clone().text());

  const community = (await (await f.application.fetch("/api/public/community")).json()) as {
      communityId: string;
      name: string;
    },
    listed = (await (await f.application.fetch("/api/feed")).json()) as {
      posts: { manifest: { schema: PostSchema; postId: string } }[];
    };
  assert.equal(listed.posts.length, 1);
  assert.ok(Object.hasOwn(KINDS, listed.posts[0]!.manifest.schema));

  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin: deployment.origin,
    expectedCommunityId: community.communityId,
  });
  /** The page's own requests, answered by the server. A browser on another
   * origin hides every answer without this header. */
  const paths: string[] = [];
  const reader =
    (change?: (feed: { posts: { manifest: { schema: string } }[] }) => void): typeof fetch =>
    async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      assert.equal(url.origin, deployment.origin);
      paths.push(url.pathname);
      const response = await f.application.fetch(url.pathname + url.search, {
        method: init?.method,
        headers: init?.headers,
      });
      assert.equal(response.headers.get("access-control-allow-origin"), "*", url.pathname);
      if (!change || url.pathname !== "/api/feed") return response;
      const feed = (await response.json()) as Parameters<typeof change>[0];
      change(feed);
      return Response.json(feed, { status: response.status });
    };

  await t.test("it shows the community, every song and the author's name", async () => {
    const page = await fetchListenerCommunity(config, reader());
    assert.deepEqual([...new Set(paths)].sort(), [
      "/.well-known/pirate-client.json",
      "/api/feed",
      "/api/public/authors",
      "/api/public/community",
    ]);
    assert.ok(community.name.trim());
    assert.equal(page.community.name, community.name);
    assert.equal(page.skippedPostCount, 0);
    assert.deepEqual(
      page.feed.posts.map((song) => song.manifest.postId),
      listed.posts.map((post) => post.manifest.postId),
    );
    assert.ok(page.feed.posts[0]!.lyricsText);
    assert.ok(page.authors, "the page could not read the author names");
    assert.deepEqual(
      page.authors.rows.map((row) => [row.authorId, row.displayName]),
      [[page.feed.posts[0]!.manifest.authorId, "Fixture author"]],
    );
  });

  await t.test("it can play a song and jump inside it from another origin", async () => {
    const page = await fetchListenerCommunity(config, reader());
    for (const song of page.feed.posts) {
      const url = new URL(canonicalAudioUrl(deployment.origin, song.manifest.postId, song.audioUrl)),
        part = await f.application.fetch(url.pathname, { headers: { range: "bytes=100-199" } });
      assert.equal(part.status, 206, await part.clone().text());
      assert.equal(part.headers.get("access-control-allow-origin"), "*");
      assert.match(part.headers.get("content-range") ?? "", /^bytes 100-199\/\d+$/);
      assert.equal((await part.arrayBuffer()).byteLength, 100);
    }
  });

  // One installed server publishes one kind, by its policy. The others get the
  // same answer with their own schema, the only field in it that names the kind.
  await t.test("it skips no kind of song post that a server can publish", async () => {
    for (const kind of Object.keys(KINDS)) {
      const page = await fetchListenerCommunity(
        config,
        reader((feed) => feed.posts.forEach((post) => { post.manifest.schema = kind; })),
      );
      assert.equal(page.skippedPostCount, 0, kind);
      assert.deepEqual(page.feed.posts.map((song) => song.manifest.schema), [kind]);
    }
    const unknown = await fetchListenerCommunity(
      config,
      reader((feed) => feed.posts.forEach((post) => { post.manifest.schema = "pirate.community-post/99"; })),
    );
    assert.equal(unknown.skippedPostCount, 1, "the check above would notice a skipped song");
  });
});
