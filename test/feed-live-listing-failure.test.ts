// Focused regression for ordinary /api/feed tolerance of optional Live listing
// failures, matching the /api/public/community opening-page precedent.
//
// Ways this can fail:
// - /api/feed rejects when Live broadcast listing fails, blocking song
//   confirmation reads and post-publish feed refreshes;
// - /api/feed omits livePosts when Live listing succeeds (empty or populated),
//   or fails to recover once Live listing returns;
// - /api/live/posts stops failing when Live broadcast listing fails;
// - /api/feed swallows genuine song-feed or chain failures;
// - song confirmation retries or duplicates a published post during a Live
//   listing outage.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { CommunityFeed, CommunityLivePosts } from "../apps/web/src/api-contract.ts";
import { LIVE_BROADCAST_VERSION } from "../packages/community/live.ts";
import { page } from "./fixtures/song-page.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("ordinary feed tolerates optional Live listing failure while preserving song confirmation, genuine failures and Live behavior", { timeout: 180_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "error", () => {});
  const { env, db } = f.application;
  const owner = await f.login();
  const song = await f.publish(owner);
  const { communityId } = f.application.configuration();
  const postId = (await db
    .prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
    .bind(song.submissionId)
    .first<string>("post_id"))!;

  await db.batch(
    (await readFile(new URL("../apps/community-wizard/infra/migrations/0026_live_broadcast_admission.sql", import.meta.url), "utf8"))
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((sql) => sql.trim())
      .filter(Boolean)
      .map((sql) => db.prepare(sql)),
  );

  const baseMedia = env.MEDIA;
  let failLiveListing = false;
  env.MEDIA = new Proxy(baseMedia, {
    get(target, prop) {
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          if (failLiveListing && options?.prefix === `live/${communityId}/broadcast/`) {
            throw new Error("fixture live listing unavailable");
          }
          return target.list(options);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  await t.test("healthy empty Live listing keeps an explicit empty livePosts array on /api/feed", async () => {
    const feedRes = await f.application.fetch("/api/feed");
    assert.equal(feedRes.status, 200);
    const feed = (await feedRes.json()) as CommunityFeed;
    assert.equal(feed.schema, "pirate.community-feed/1");
    assert.equal(feed.communityId, communityId);
    assert.deepEqual(feed.posts.map((post) => post.manifest.postId), [postId]);
    assert.equal(Object.hasOwn(feed, "livePosts"), true);
    assert.deepEqual(feed.livePosts, []);
  });

  const startedAtMs = Date.now();
  const livePostId = `0x${"cd".repeat(32)}`;
  const broadcast = {
    schema: LIVE_BROADCAST_VERSION,
    id: "fixture-live-broadcast",
    setupId: "fixture-live-setup",
    communityId,
    accountId: "fixture-live-host",
    postId: livePostId,
    slug: "fixture-live-slug",
    title: "Fixture live broadcast",
    state: "live",
    startedAtMs,
    replayUntilMs: startedAtMs + 3_600_000,
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,
        broadcast_json,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,'live',?,?,?)`,
    )
    .bind(
      communityId,
      broadcast.id,
      broadcast.setupId,
      broadcast.accountId,
      livePostId,
      broadcast.slug,
      JSON.stringify(broadcast),
      startedAtMs,
      startedAtMs,
    )
    .run();

  await t.test("healthy Live listing is returned by /api/feed, /api/public/community and /api/live/posts", async () => {
    const feedRes = await f.application.fetch("/api/feed");
    assert.equal(feedRes.status, 200);
    const feed = (await feedRes.json()) as CommunityFeed;
    assert.deepEqual(feed.posts.map((post) => post.manifest.postId), [postId]);
    assert.deepEqual(feed.livePosts?.map((post) => post.postId), [livePostId]);

    const openingRes = await f.application.fetch("/api/public/community");
    assert.equal(openingRes.status, 200);
    const opening = (await openingRes.json()) as { posts: { manifest: { postId: string } }[]; livePosts?: { postId: string }[] };
    assert.deepEqual(opening.posts.map((post) => post.manifest.postId), [postId]);
    assert.deepEqual(opening.livePosts?.map((post) => post.postId), [livePostId]);

    const liveRes = await f.application.fetch("/api/live/posts");
    assert.equal(liveRes.status, 200);
    const live = (await liveRes.json()) as CommunityLivePosts;
    assert.equal(live.schema, "pirate.community-live-posts/1");
    assert.deepEqual(live.livePosts.map((post) => post.postId), [livePostId]);
  });

  await t.test("Live listing failure omits livePosts from /api/feed, confirms the song without retry, and keeps /api/live/posts strict", async () => {
    failLiveListing = true;
    try {
      const openingRes = await f.application.fetch("/api/public/community");
      assert.equal(openingRes.status, 200);
      const opening = (await openingRes.json()) as { posts: { manifest: { postId: string } }[]; livePosts?: { postId: string }[] };
      assert.deepEqual(opening.posts.map((post) => post.manifest.postId), [postId]);
      assert.equal(Object.hasOwn(opening, "livePosts"), false);

      const feedRes = await f.application.fetch("/api/feed");
      assert.equal(feedRes.status, 200);
      const feed = (await feedRes.json()) as CommunityFeed;
      assert.equal(feed.schema, "pirate.community-feed/1");
      assert.equal(feed.communityId, communityId);
      assert.deepEqual(feed.posts.map((post) => post.manifest.postId), [postId]);
      assert.equal(Object.hasOwn(feed, "livePosts"), false);

      const { controller, asked } = await page(f, owner, {
        jobId: song.jobId,
        submissionId: song.submissionId,
        audio: song.audio,
      });
      const view = await controller.observe();
      assert.deepEqual(view, {
        status: "published",
        submissionId: song.submissionId,
        postId,
        postHref: `/#song-${postId}`,
      });
      assert.ok(asked.includes("GET /api/feed"));
      assert.ok(asked.every((entry) => entry.startsWith("GET ")), `unexpected write request: ${asked.join(", ")}`);
      await assert.rejects(controller.resume(), /cannot be resumed/);

      const jobCount = (await db
        .prepare("SELECT COUNT(*) AS n FROM publication_jobs WHERE submission_id=?")
        .bind(song.submissionId)
        .first<{ n: number }>())!;
      const postCount = (await db
        .prepare("SELECT COUNT(*) AS n FROM public_post_revisions WHERE community_id=? AND post_id=?")
        .bind(communityId, postId)
        .first<{ n: number }>())!;
      assert.equal(jobCount.n, 1);
      assert.equal(postCount.n, 1);

      const liveRes = await f.application.fetch("/api/live/posts");
      assert.equal(liveRes.status, 503);
    } finally {
      failLiveListing = false;
    }
  });

  await t.test("ordinary Live listing recovers once storage is healthy again", async () => {
    const feedRes = await f.application.fetch("/api/feed");
    assert.equal(feedRes.status, 200);
    const feed = (await feedRes.json()) as CommunityFeed;
    assert.deepEqual(feed.posts.map((post) => post.manifest.postId), [postId]);
    assert.deepEqual(feed.livePosts?.map((post) => post.postId), [livePostId]);

    const liveRes = await f.application.fetch("/api/live/posts");
    assert.equal(liveRes.status, 200);
    const live = (await liveRes.json()) as CommunityLivePosts;
    assert.deepEqual(live.livePosts.map((post) => post.postId), [livePostId]);
  });

  await t.test("genuine feed failure is not swallowed", async () => {
    f.chain.unavailable(true);
    try {
      const feedRes = await f.application.fetch("/api/feed");
      assert.equal(feedRes.status, 503);
    } finally {
      f.chain.unavailable(false);
    }
    const recoveredRes = await f.application.fetch("/api/feed");
    assert.equal(recoveredRes.status, 200);
    const recovered = (await recoveredRes.json()) as CommunityFeed;
    assert.deepEqual(recovered.posts.map((post) => post.manifest.postId), [postId]);
    assert.deepEqual(recovered.livePosts?.map((post) => post.postId), [livePostId]);
  });
});
