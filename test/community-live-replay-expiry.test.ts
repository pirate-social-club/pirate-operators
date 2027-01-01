import assert from "node:assert/strict";
import test from "node:test";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { hashJson } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  communityFetch,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { cleanupExpiredLiveReplayMedia } from "../services/community-live-retention.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { communityRuntime } from "./community-runtime.ts";
import { ownerController } from "./fixtures/owner-song-job.ts";
import {
  configuration as baselineConfiguration,
  publisher,
} from "./fixtures/release-admission.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";

const HOUR_MS = 60 * 60 * 1000;
const REPLAY_WINDOW_MS = 72 * HOUR_MS;

async function setupCommunityFixture() {
  const community = await communityRuntime();
  try {
    const configuration = validateConfig({
      ...baselineConfiguration,
      controller: ownerController.address.toLowerCase(),
      policies: {
        ...baselineConfiguration.policies,
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
      },
    });
    const context = {
      communityId: configuration.communityId,
      origin: configuration.app.origin,
    };
    let nowMs = 1_790_000_000_000;
    const now = () => nowMs;
    const setNow = (next: number) => {
      nowMs = next;
    };
    const nowSec = Math.floor(nowMs / 1000);
    const authorizationBody = {
      schema: "pirate.owner-publishing-authorization/1",
      communityId: configuration.communityId,
      ownerWallet: publisher.address.toLowerCase(),
      policy: configuration.policies.admission,
      validFrom: nowSec - 60,
      expiresAt: nowSec + 3600,
    };
    const ownerAuthorization = {
      authorization: authorizationBody,
      signature: await ownerController.signMessage({
        message: { raw: hashJson(authorizationBody) as `0x${string}` },
      }),
    };
    const challenge = await loginChallenge(community.db, context, publisher.address);
    const login = await loginVerify(
      community.db,
      context,
      challenge.id,
      await publisher.signMessage({ message: challenge.message }),
      verifyLoginOffline,
    );
    const cookie = login.cookie.split(";")[0]!;
    const session = await accountSession(
      new Request(context.origin + "/api/session", { headers: { cookie } }),
      community.db,
      context,
    );
    const hostHeaders = {
      cookie,
      "x-csrf-token": login.csrf,
      origin: context.origin,
      "x-live-capture": crypto.randomUUID(),
    };
    const postsFixture = releasePostsFixture(publisher, configuration);
    const deployment = {
      ...firstSong,
      origin: context.origin,
      posts: { ...firstSong.posts, address: configuration.postsContract },
      directoryProfile: {
        ...firstSong.directoryProfile,
        communityId: configuration.communityId,
        directory: configuration.directory,
        registry: configuration.registry,
      },
    };
    const ports: CommunityDependencies = {
      deployment,
      now,
      configuration: async () => configuration,
      freshConfiguration: async () => configuration,
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
      publicReads: { client: postsFixture.client, profile: postsFixture.profile },
      releaseRuntime: (() => ({
        ownerAuthorization,
        allowLocalDiskFixture: true,
      })) as unknown as NonNullable<CommunityDependencies["releaseRuntime"]>,
    };
    const makeEnv = (media: R2Bucket = community.media): CommunityEnv =>
      ({
        DB: community.db,
        MEDIA: media,
        JOBS: { send: async () => undefined },
        ASSETS: {
          fetch: async () => new Response("<html>live-shell</html>", { status: 200 }),
        },
        COMMUNITY_NAME: "Live Expiry Fixture",
        LIVE_HOST_WALLET: publisher.address,
      }) as unknown as CommunityEnv;

    const call = (
      path: string,
      init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {},
      media: R2Bucket = community.media,
    ) =>
      communityFetch(
        new Request(context.origin + path, {
          method: init.method ?? "GET",
          headers: init.headers,
          body: init.body,
        }),
        makeEnv(media),
        ports,
      );

    return {
      community,
      configuration,
      context,
      hostHeaders,
      ports,
      makeEnv,
      call,
      now,
      setNow,
      accountId: session.account_id,
    };
  } catch (error) {
    await community.dispose();
    throw error;
  }
}

async function seedBroadcastRow(
  db: D1Database,
  row: {
    communityId: string;
    broadcastId: string;
    setupId: string;
    accountId: string;
    postId: string;
    slug: string;
    admissionState: "preparing" | "live" | "ended" | "unpublished";
    title: string;
    state: "live" | "ended";
    startedAtMs: number;
    endedAtMs?: number;
    replayUntilMs: number;
    replayPending?: boolean;
  },
) {
  const broadcast = {
    schema: "pirate.community-live-broadcast/1",
    id: row.broadcastId,
    setupId: row.setupId,
    communityId: row.communityId,
    accountId: row.accountId,
    postId: row.postId,
    slug: row.slug,
    postPath: `/posts/${row.slug}/`,
    title: row.title,
    state: row.state,
    startedAtMs: row.startedAtMs,
    ...(row.endedAtMs !== undefined ? { endedAtMs: row.endedAtMs } : {}),
    replayUntilMs: row.replayUntilMs,
    ...(row.replayPending ? { replayPending: true } : {}),
    playlistPath: "live.m3u8",
    mediaTransport: "local-service",
    createdAtMs: row.startedAtMs,
    updatedAtMs: row.endedAtMs ?? row.startedAtMs,
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts
       (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,0,?,?,?)`,
    )
    .bind(
      row.communityId,
      row.broadcastId,
      row.setupId,
      row.accountId,
      row.postId,
      row.slug,
      row.admissionState,
      JSON.stringify(broadcast),
      row.admissionState === "live" || row.admissionState === "ended"
        ? row.startedAtMs
        : null,
      row.startedAtMs,
      row.endedAtMs ?? row.startedAtMs,
    )
    .run();
  return broadcast;
}

test("lost replay media stays expired after a clock correction and pending media expires on time", async () => {
  const f = await setupCommunityFixture();
  try {
    const postId = "0x" + "5".repeat(64), until = f.now() + REPLAY_WINDOW_MS;
    const broadcastId = crypto.randomUUID(), communityId = f.configuration.communityId;
    await seedBroadcastRow(f.community.db, {
      communityId, broadcastId, setupId: crypto.randomUUID(), accountId: f.accountId, postId, slug: "set-5",
      admissionState: "ended", title: "Missing close", state: "ended", startedAtMs: f.now() - 10_000,
      endedAtMs: f.now() - 5_000, replayUntilMs: until, replayPending: true,
    });
    const media = () => f.call(`/api/public/live/${postId}/segment-1.m4s`);
    // The post keeps its place while nobody can watch it, and says why.
    const listed = async (replay: string) => {
      for (const path of ["/api/feed", "/api/live/posts", "/api/public/community"]) {
        const page = await f.call(path);
        assert.equal(page.status, 200);
        const body = await page.json() as { livePosts: { postId: string; replay?: string }[] };
        assert.deepEqual(body.livePosts.filter(row => row.postId === postId).map(row => row.replay), [replay], path);
      }
    };
    assert.equal((await media()).status, 503);
    await listed("preparing");
    f.setNow(until);
    assert.equal((await media()).status, 410);
    await listed("ended");
    await f.community.db.prepare(
      "UPDATE live_broadcasts SET broadcast_json=json_set(json_remove(broadcast_json,'$.replayPending'),'$.replayLostAtMs',?) " +
      "WHERE community_id=? AND broadcast_id=?",
    ).bind(until, communityId, broadcastId).run();
    f.setNow(until - 60_000);
    const response = await media();
    assert.equal(response.status, 410);
    assert.deepEqual(await response.json(), { error: "live_replay_expired" });
    await listed("ended");
  } finally {
    await f.community.dispose();
  }
});

test("the first community read lists the same Live posts as the feed", async () => {
  const f = await setupCommunityFixture();
  try {
    const row = {
      communityId: f.configuration.communityId, accountId: f.accountId,
      startedAtMs: f.now() - 10_000, replayUntilMs: f.now() + REPLAY_WINDOW_MS,
    };
    const seed = (digit: string, title: string, rest: Pick<Parameters<typeof seedBroadcastRow>[1], "state" | "admissionState" | "endedAtMs">) =>
      seedBroadcastRow(f.community.db, { ...row, ...rest, title, broadcastId: crypto.randomUUID(), setupId: crypto.randomUUID(),
        postId: `0x${digit.repeat(64)}`, slug: `set-${digit}` });
    await seed("2", "On now", { state: "live", admissionState: "live" });
    // The table keeps one broadcast in progress, so what stays private here has ended.
    await seed("3", "Replay", { state: "ended", admissionState: "ended", endedAtMs: f.now() - 5_000 });
    await seed("4", "Taken down", { state: "ended", admissionState: "unpublished", endedAtMs: f.now() - 5_000 });
    const read = async (path: string) => {
      const response = await f.call(path);
      assert.equal(response.status, 200);
      return (await response.json()) as { posts: unknown[]; livePosts: { title: string; state: string }[] };
    };
    const [community, feed] = [await read("/api/public/community"), await read("/api/feed")];
    assert.deepEqual(community.livePosts.map(({ title, state }) => [title, state]).sort(), [["On now", "live"], ["Replay", "ended"]]);
    assert.deepEqual(community.livePosts, feed.livePosts);
    assert.deepEqual(community.posts, feed.posts);
  } finally {
    await f.community.dispose();
  }
});

test("feed and scheduled cleanup honor the 72-hour cutoff for owned replay media only while preserving playback semantics", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();

    // Create, admit, and end a real broadcast through the HTTP API.
    const setupRes = await f.call("/api/live/setup", {
      method: "POST",
      headers: { ...f.hostHeaders, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "expiry-live-setup-1", title: "Expiring replay" }),
    });
    assert.equal(setupRes.status, 201);
    const { setup } = (await setupRes.json()) as { setup: { id: string } };

    const startRes = await f.call(`/api/live/setup/${setup.id}/go-live`, {
      method: "POST",
      headers: f.hostHeaders,
    });
    assert.equal(startRes.status, 201);
    const { broadcast: expired } = (await startRes.json()) as {
      broadcast: { id: string; postId: string; slug: string; replayUntilMs: number };
    };
    assert.equal(expired.replayUntilMs, t0 + REPLAY_WINDOW_MS);
    // Heartbeats follow the real clock, not the one of this test.
    await f.community.db.prepare(
      "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture.lastAtMs',?) WHERE broadcast_id=?",
    ).bind(Date.now(), expired.id).run();

    const upload = async (broadcastId: string, name: string, content: string) => {
      const bytes = new TextEncoder().encode(content);
      const res = await f.call(`/api/live/broadcast/${broadcastId}/file/${name}`, {
        method: "PUT",
        headers: {
          ...f.hostHeaders,
          "content-type": "application/octet-stream",
          "content-length": String(bytes.byteLength),
        },
        body: bytes,
      });
      assert.equal(res.status, 201);
    };
    await upload(expired.id, "init.m4s", "expired-init");
    await upload(expired.id, "segment-1.m4s", "expired-seg-1");
    await upload(
      expired.id,
      "live.m3u8",
      '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\n#EXTINF:1.0,\nsegment-1.m4s\n#EXT-X-ENDLIST\n',
    );
    // Also place a Swarm-staged owned media object and an unrelated sibling under the same broadcast prefix.
    const expiredSwarmKey = `live/${cid}/broadcast/${expired.id}/swarm-version/00000001/segment-1.m4s`;
    const expiredMetadataKey = `live/${cid}/broadcast/${expired.id}/broadcast.json`;
    const expiredUnrelatedKey = `live/${cid}/broadcast/${expired.id}/keep-unrelated.bin`;
    await f.community.media.put(expiredSwarmKey, "expired-swarm-seg");
    await f.community.media.put(expiredMetadataKey, JSON.stringify({ preserve: true }));
    await f.community.media.put(expiredUnrelatedKey, "not-owned-replay-media");

    const endRes = await f.call(`/api/live/broadcast/${expired.id}/end`, {
      method: "POST",
      headers: { ...f.hostHeaders, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(endRes.status, 200);

    // Seed an active live broadcast whose replayUntilMs is already in the past to verify active broadcasts are never touched.
    const activeId = crypto.randomUUID();
    const activePostId = `0x${"2".repeat(64)}`;
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: activeId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: activePostId,
      slug: `active-live-${"2".repeat(64)}`,
      admissionState: "live",
      title: "Still live",
      state: "live",
      startedAtMs: t0 - 10_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS - 1_000,
    });
    const activeMediaKey = `live/${cid}/broadcast/${activeId}/media/segment-1.m4s`;
    const activeSwarmKey = `live/${cid}/broadcast/${activeId}/swarm-version/00000001/segment-1.m4s`;
    await f.community.media.put(activeMediaKey, "active-live-seg");
    await f.community.media.put(activeSwarmKey, "active-swarm-seg");

    // Seed an unexpired replay (expires 1 hour after the first broadcast).
    const unexpiredId = crypto.randomUUID();
    const unexpiredPostId = `0x${"3".repeat(64)}`;
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: unexpiredId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: unexpiredPostId,
      slug: `unexpired-live-${"3".repeat(64)}`,
      admissionState: "ended",
      title: "Fresh replay",
      state: "ended",
      startedAtMs: t0 + HOUR_MS,
      endedAtMs: t0 + HOUR_MS + 10_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS + HOUR_MS,
    });
    const unexpiredMediaKey = `live/${cid}/broadcast/${unexpiredId}/media/segment-1.m4s`;
    await f.community.media.put(unexpiredMediaKey, "fresh-replay-seg");

    // Seed an expired replay that still has replayPending=true (must not be deleted while Swarm recovery owns it).
    const pendingId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: pendingId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"4".repeat(64)}`,
      slug: `pending-live-${"4".repeat(64)}`,
      admissionState: "ended",
      title: "Pending replay",
      state: "ended",
      startedAtMs: t0 - 5_000,
      endedAtMs: t0,
      replayUntilMs: t0 + REPLAY_WINDOW_MS - 5_000,
      replayPending: true,
    });
    const pendingSwarmKey = `live/${cid}/broadcast/${pendingId}/swarm-version/00000001/segment-1.m4s`;
    await f.community.media.put(pendingSwarmKey, "pending-swarm-seg");

    // Seed an expired unpublished broadcast (owned media should also be reclaimed once expired).
    const unpublishedId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: unpublishedId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"5".repeat(64)}`,
      slug: `unpublished-live-${"5".repeat(64)}`,
      admissionState: "unpublished",
      title: "Unpublished live",
      state: "ended",
      startedAtMs: t0 - 2_000,
      endedAtMs: t0,
      replayUntilMs: t0 + REPLAY_WINDOW_MS - 2_000,
    });
    const unpublishedMediaKey = `live/${cid}/broadcast/${unpublishedId}/media/init.m4s`;
    await f.community.media.put(unpublishedMediaKey, "unpublished-init");

    // Seed a legacy R2 broadcast whose D1 row is expired, while its stale R2 JSON still says state="live".
    const legacyId = crypto.randomUUID();
    const legacyPostId = `0x${"6".repeat(64)}`;
    const legacySlug = `legacy-live-${"6".repeat(64)}`;
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: legacyId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: legacyPostId,
      slug: legacySlug,
      admissionState: "ended",
      title: "Legacy expired",
      state: "ended",
      startedAtMs: t0 - 1_000,
      endedAtMs: t0,
      replayUntilMs: t0 + REPLAY_WINDOW_MS - 1_000,
    });
    await f.community.media.put(
      `live/${cid}/broadcast/${legacyId}/broadcast.json`,
      JSON.stringify({
        schema: "pirate.community-live-broadcast/1",
        id: legacyId,
        setupId: crypto.randomUUID(),
        communityId: cid,
        accountId: f.accountId,
        postId: legacyPostId,
        slug: legacySlug,
        postPath: `/posts/${legacySlug}/`,
        title: "Legacy expired",
        state: "live",
        startedAtMs: t0 - 1_000,
        replayUntilMs: t0 + REPLAY_WINDOW_MS - 1_000,
        playlistPath: "live.m3u8",
        mediaTransport: "local-service",
        createdAtMs: t0 - 1_000,
        updatedAtMs: t0 - 1_000,
      }),
    );

    // Seed shared media, other community media, and unrelated objects.
    const otherCommunityId = `0x${"f".repeat(64)}`;
    const sharedSongKey = "songs/shared-track/audio.mp3";
    const profileAvatarKey = "profiles/avatar.png";
    const otherCommunityMediaKey = `live/${otherCommunityId}/broadcast/${expired.id}/media/segment-1.m4s`;
    const setupObjectKey = `live/${cid}/setup/${setup.id}.json`;
    await f.community.media.put(sharedSongKey, "shared-song-bytes");
    await f.community.media.put(profileAvatarKey, "avatar-bytes");
    await f.community.media.put(otherCommunityMediaKey, "other-community-live-seg");

    // 1 ms before the 72-hour cutoff: replay is still in feed and playable, cleanup does not delete it.
    f.setNow(expired.replayUntilMs - 1);
    const metaBefore = await f.call(`/api/public/live/${expired.postId}`);
    assert.equal(metaBefore.status, 200);
    assert.ok(metaBefore.headers.get("date"));
    assert.equal(((await metaBefore.json()) as { broadcast: { replayRemainingMs: number } }).broadcast.replayRemainingMs, 1);
    const feedBefore = (await (await f.call("/api/feed")).json()) as {
      livePosts: Array<{ postId: string }>;
    };
    assert.ok(
      feedBefore.livePosts.some((row) => row.postId === expired.postId),
      "unexpired replay must stay in /api/feed",
    );
    const livePiece = await f.call(`/api/public/live/${expired.postId}/segment-1.m4s`);
    assert.equal(livePiece.status, 200);
    assert.equal(livePiece.headers.get("cache-control"), "no-store");
    await communityScheduled(f.makeEnv(), f.ports);
    assert.ok(
      await f.community.media.head(`live/${cid}/broadcast/${expired.id}/media/segment-1.m4s`),
      "unexpired replay media must not be deleted before cutoff",
    );

    // At the exact 72-hour cutoff: marked as ended in /api/feed, media endpoint returns 410, metadata stays 200.
    f.setNow(expired.replayUntilMs);
    const feedAtCutoff = (await (await f.call("/api/feed")).json()) as {
      livePosts: Array<{ postId: string; state: string; replay?: string }>;
    };
    const feedIds = feedAtCutoff.livePosts.map((row) => row.postId);
    const replayOf = (postId: string) => feedAtCutoff.livePosts.find((row) => row.postId === postId)?.replay;
    assert.equal(replayOf(expired.postId), "ended", "an expired replay keeps its post and says that it ended");
    assert.equal(replayOf(unexpiredPostId), undefined, "a replay that can be watched carries no mark");
    assert.deepEqual(
      feedAtCutoff.livePosts.filter((row) => row.postId === legacyPostId).map(({ state, replay }) => [state, replay]),
      [["ended", "ended"]],
      "expired legacy replay must not come back as live from stale R2 JSON",
    );
    assert.ok(feedIds.includes(activePostId), "active live broadcast must remain in /api/feed");
    assert.ok(feedIds.includes(unexpiredPostId), "unexpired replay must remain in /api/feed");

    const metaAtCutoff = await f.call(`/api/public/live/${expired.postId}`);
    assert.equal(metaAtCutoff.status, 200);
    assert.equal(((await metaAtCutoff.json()) as { broadcast: { replayRemainingMs: number } }).broadcast.replayRemainingMs, 0);
    const slugMetaAtCutoff = await f.call(`/api/public/live-post/${expired.slug}`);
    assert.equal(slugMetaAtCutoff.status, 200);
    assert.equal(((await slugMetaAtCutoff.json()) as { broadcast: { replayRemainingMs: number } }).broadcast.replayRemainingMs, 0);
    assert.equal((await f.call(`/posts/${expired.slug}/`)).status, 200);
    const expiredMediaBefore = await f.call(`/api/public/live/${expired.postId}/segment-1.m4s`);
    assert.equal(expiredMediaBefore.status, 410);
    assert.deepEqual(await expiredMediaBefore.json(), { error: "live_replay_expired" });

    // Run scheduled cleanup: reclaims owned replay media only.
    await communityScheduled(f.makeEnv(), f.ports);

    assert.equal(await f.community.media.head(`live/${cid}/broadcast/${expired.id}/media/init.m4s`), null);
    assert.equal(await f.community.media.head(`live/${cid}/broadcast/${expired.id}/media/segment-1.m4s`), null);
    assert.equal(await f.community.media.head(`live/${cid}/broadcast/${expired.id}/media/live.m3u8`), null);
    assert.equal(await f.community.media.head(expiredSwarmKey), null);
    assert.equal(await f.community.media.head(unpublishedMediaKey), null);

    // Non-media metadata, active broadcast, unexpired replay, replayPending, other community, and shared media all survive.
    assert.ok(await f.community.media.head(expiredMetadataKey));
    assert.ok(await f.community.media.head(expiredUnrelatedKey));
    assert.ok(await f.community.media.head(setupObjectKey));
    assert.ok(await f.community.media.head(activeMediaKey));
    assert.ok(await f.community.media.head(activeSwarmKey));
    assert.ok(await f.community.media.head(unexpiredMediaKey));
    assert.ok(await f.community.media.head(pendingSwarmKey));
    assert.ok(await f.community.media.head(sharedSongKey));
    assert.ok(await f.community.media.head(profileAvatarKey));
    assert.ok(await f.community.media.head(otherCommunityMediaKey));

    // Playback semantics remain intact after reclamation.
    assert.equal((await f.call(`/api/public/live/${expired.postId}`)).status, 200);
    assert.equal((await f.call(`/api/public/live-post/${expired.slug}`)).status, 200);
    const expiredPlaylistAfter = await f.call(`/api/public/live/${expired.postId}/live.m3u8`);
    assert.equal(expiredPlaylistAfter.status, 410);
    assert.deepEqual(await expiredPlaylistAfter.json(), { error: "live_replay_expired" });
    assert.equal((await f.call(`/api/public/live/${activePostId}/segment-1.m4s`)).status, 200);
    assert.equal((await f.call(`/api/public/live/${unexpiredPostId}/segment-1.m4s`)).status, 200);

    // Second scheduled run is a clean idempotent no-op.
    const secondPass = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
    );
    assert.deepEqual(secondPass, {
      broadcastsChecked: 0,
      broadcastsCleaned: 0,
      objectsDeleted: 0,
      truncated: false,
    });
  } finally {
    await f.community.dispose();
  }
});

test("scheduled replay cleanup is bounded per tick and finishes across subsequent ticks", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();
    const broadcastId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"7".repeat(64)}`,
      slug: `bounded-live-${"7".repeat(64)}`,
      admissionState: "ended",
      title: "Many segments",
      state: "ended",
      startedAtMs: t0,
      endedAtMs: t0 + 10_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS,
    });
    for (let i = 1; i <= 5; i++) {
      await f.community.media.put(
        `live/${cid}/broadcast/${broadcastId}/media/segment-${i}.m4s`,
        `seg-${i}`,
      );
    }
    for (let i = 1; i <= 2; i++) {
      await f.community.media.put(
        `live/${cid}/broadcast/${broadcastId}/swarm-version/0000000${i}/segment-${i}.m4s`,
        `swarm-${i}`,
      );
    }
    f.setNow(t0 + REPLAY_WINDOW_MS);

    const tick1 = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
      { objectLimit: 3, pageLimit: 2 },
    );
    assert.deepEqual(tick1, {
      broadcastsChecked: 1,
      broadcastsCleaned: 0,
      objectsDeleted: 3,
      truncated: true,
    });

    const tick2 = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
      { objectLimit: 3, pageLimit: 2 },
    );
    assert.deepEqual(tick2, {
      broadcastsChecked: 1,
      broadcastsCleaned: 0,
      objectsDeleted: 3,
      truncated: true,
    });

    const tick3 = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
      { objectLimit: 3, pageLimit: 2 },
    );
    assert.deepEqual(tick3, {
      broadcastsChecked: 1,
      broadcastsCleaned: 1,
      objectsDeleted: 1,
      truncated: false,
    });

    const tick4 = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
      { objectLimit: 3, pageLimit: 2 },
    );
    assert.deepEqual(tick4, {
      broadcastsChecked: 0,
      broadcastsCleaned: 0,
      objectsDeleted: 0,
      truncated: false,
    });
  } finally {
    await f.community.dispose();
  }
});

test("scheduled replay cleanup survives partial deletion failure without blocking other expired broadcasts and retries cleanly", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: firstId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"8".repeat(64)}`,
      slug: `partial-a-${"8".repeat(64)}`,
      admissionState: "ended",
      title: "Partial failure A",
      state: "ended",
      startedAtMs: t0,
      endedAtMs: t0 + 1_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS,
    });
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: secondId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"9".repeat(64)}`,
      slug: `partial-b-${"9".repeat(64)}`,
      admissionState: "ended",
      title: "Healthy expired B",
      state: "ended",
      startedAtMs: t0 + 1_000,
      endedAtMs: t0 + 2_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS + 1_000,
    });

    const failingKey = `live/${cid}/broadcast/${firstId}/media/segment-1.m4s`;
    const healthyKeyA = `live/${cid}/broadcast/${firstId}/media/segment-2.m4s`;
    const swarmKeyA = `live/${cid}/broadcast/${firstId}/swarm-version/00000001/segment-1.m4s`;
    const healthyKeyB = `live/${cid}/broadcast/${secondId}/media/segment-1.m4s`;
    const sharedKey = "songs/do-not-delete.mp3";

    await f.community.media.put(failingKey, "a-seg-1");
    await f.community.media.put(healthyKeyA, "a-seg-2");
    await f.community.media.put(swarmKeyA, "a-swarm-1");
    await f.community.media.put(healthyKeyB, "b-seg-1");
    await f.community.media.put(sharedKey, "shared");

    let failSpecificKey = true;
    const listedPrefixes: string[] = [];
    const faultedMedia = new Proxy(f.community.media, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return async (options?: R2ListOptions) => {
            if (options?.prefix) listedPrefixes.push(options.prefix);
            return target.list(options);
          };
        }
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            if (failSpecificKey && list.includes(failingKey)) {
              throw new Error("injected_r2_delete_failure");
            }
            return target.delete(keys);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    f.setNow(t0 + REPLAY_WINDOW_MS + 2_000);

    await assert.rejects(
      () => communityScheduled(f.makeEnv(faultedMedia), f.ports),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.some(
          (entry) =>
            entry instanceof Error && entry.message === "injected_r2_delete_failure",
        ),
    );

    // Partial progress: non-failing keys of A and all keys of B were deleted; faulted key of A remains.
    assert.ok(await f.community.media.head(failingKey), "faulted key remains for retry");
    assert.equal(await f.community.media.head(healthyKeyA), null, "other key in A was reclaimed");
    assert.equal(await f.community.media.head(swarmKeyA), null, "swarm key in A was reclaimed");
    assert.equal(await f.community.media.head(healthyKeyB), null, "broadcast B was reclaimed despite A failing");
    assert.ok(await f.community.media.head(sharedKey), "shared media untouched");

    // Clear fault and rerun scheduled tick: retries A only (B is already marked cleaned).
    failSpecificKey = false;
    listedPrefixes.length = 0;
    await communityScheduled(f.makeEnv(faultedMedia), f.ports);

    assert.equal(await f.community.media.head(failingKey), null, "retried faulted key is now reclaimed");
    assert.ok(
      listedPrefixes.some((p) => p.includes(`/broadcast/${firstId}/`)),
      "failed broadcast A was retried",
    );
    assert.ok(
      !listedPrefixes.some((p) => p.includes(`/broadcast/${secondId}/`)),
      "already cleaned broadcast B was not re-listed",
    );
    assert.ok(await f.community.media.head(sharedKey), "shared media still untouched");
  } finally {
    await f.community.dispose();
  }
});

test("total R2 delete outage across multiple pages terminates at per-tick attempted-work cap without false completion", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: firstId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"a".repeat(64)}`,
      slug: `outage-a-${"a".repeat(64)}`,
      admissionState: "ended",
      title: "Outage A",
      state: "ended",
      startedAtMs: t0,
      endedAtMs: t0 + 1_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS,
    });
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: secondId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"b".repeat(64)}`,
      slug: `outage-b-${"b".repeat(64)}`,
      admissionState: "ended",
      title: "Outage B",
      state: "ended",
      startedAtMs: t0 + 1_000,
      endedAtMs: t0 + 2_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS + 1_000,
    });
    for (let i = 1; i <= 6; i++) {
      await f.community.media.put(
        `live/${cid}/broadcast/${firstId}/media/segment-${i}.m4s`,
        `a-seg-${i}`,
      );
    }
    for (let i = 1; i <= 2; i++) {
      await f.community.media.put(
        `live/${cid}/broadcast/${firstId}/swarm-version/0000000${i}/segment-${i}.m4s`,
        `a-swarm-${i}`,
      );
    }
    for (let i = 1; i <= 3; i++) {
      await f.community.media.put(
        `live/${cid}/broadcast/${secondId}/media/segment-${i}.m4s`,
        `b-seg-${i}`,
      );
    }

    let listCalls = 0;
    let deleteCalls = 0;
    const outageMedia = new Proxy(f.community.media, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return async (options?: R2ListOptions) => {
            listCalls += 1;
            return target.list(options);
          };
        }
        if (prop === "delete") {
          return async () => {
            deleteCalls += 1;
            throw new Error("r2_total_delete_outage");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    f.setNow(t0 + REPLAY_WINDOW_MS + 5_000);

    await assert.rejects(
      () =>
        cleanupExpiredLiveReplayMedia(
          f.community.db,
          outageMedia,
          cid,
          f.now,
          { objectLimit: 4, pageLimit: 2 },
        ),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.every(
          (entry) => entry instanceof Error && entry.message === "r2_total_delete_outage",
        ),
    );

    assert.ok(
      deleteCalls <= 4,
      `expected total delete calls (including fallback) <= objectLimit (4), got ${deleteCalls}`,
    );
    assert.ok(
      listCalls <= 4,
      `expected list calls to stay bounded at cap, got ${listCalls}`,
    );

    const rowA = await f.community.db
      .prepare(`SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`)
      .bind(cid, firstId)
      .first<{ broadcast_json: string }>();
    const rowB = await f.community.db
      .prepare(`SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`)
      .bind(cid, secondId)
      .first<{ broadcast_json: string }>();
    const parsedA = JSON.parse(rowA!.broadcast_json) as {
      replayMediaCleanedAtMs?: number;
      replayCleanupAttempts?: number;
    };
    const parsedB = JSON.parse(rowB!.broadcast_json) as {
      replayMediaCleanedAtMs?: number;
      replayCleanupAttempts?: number;
    };
    assert.equal(parsedA.replayMediaCleanedAtMs, undefined, "broadcast A must not be marked cleaned");
    assert.equal(parsedA.replayCleanupAttempts, 1, "broadcast A must record cleanup attempt");
    assert.equal(parsedB.replayMediaCleanedAtMs, undefined, "broadcast B must not be marked cleaned");
    assert.equal(parsedB.replayCleanupAttempts, undefined, "broadcast B should not be scanned past cap");
  } finally {
    await f.community.dispose();
  }
});

test("zero-progress paginated listing terminates at the scanned-page cap without false completion", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();
    const broadcastId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"c".repeat(64)}`,
      slug: `zero-progress-${"c".repeat(64)}`,
      admissionState: "ended",
      title: "Zero progress",
      state: "ended",
      startedAtMs: t0,
      endedAtMs: t0 + 1_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS,
    });
    const mediaKey = `live/${cid}/broadcast/${broadcastId}/media/segment-1.m4s`;
    await f.community.media.put(mediaKey, "seg-1");

    let listCalls = 0;
    const zeroProgressMedia = new Proxy(f.community.media, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return async () => {
            listCalls += 1;
            if (listCalls > 20) {
              throw new Error("unbounded_zero_progress_scan");
            }
            return {
              objects: [],
              truncated: true,
              cursor: `cursor-${listCalls}`,
              delimitedPrefixes: [],
            };
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    f.setNow(t0 + REPLAY_WINDOW_MS + 1_000);

    const result = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      zeroProgressMedia,
      cid,
      f.now,
      { objectLimit: 10, pageLimit: 2, scanPageLimit: 3 },
    );

    assert.deepEqual(result, {
      broadcastsChecked: 1,
      broadcastsCleaned: 0,
      objectsDeleted: 0,
      truncated: true,
    });
    assert.equal(listCalls, 3, "must terminate exactly at scanPageLimit");

    const row = await f.community.db
      .prepare(`SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`)
      .bind(cid, broadcastId)
      .first<{ broadcast_json: string }>();
    const parsed = JSON.parse(row!.broadcast_json) as { replayMediaCleanedAtMs?: number };
    assert.equal(parsed.replayMediaCleanedAtMs, undefined, "zero-progress broadcast must not be marked cleaned");
    assert.ok(await f.community.media.head(mediaKey), "unlisted object remains untouched");
  } finally {
    await f.community.dispose();
  }
});

test("broadcast-limit truncation is reported accurately when more expired broadcasts remain", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();
    for (let i = 1; i <= 3; i++) {
      const broadcastId = crypto.randomUUID();
      await seedBroadcastRow(f.community.db, {
        communityId: cid,
        broadcastId,
        setupId: crypto.randomUUID(),
        accountId: f.accountId,
        postId: `0x${String(i).repeat(64)}`,
        slug: `limit-b-${i}-${String(i).repeat(64)}`,
        admissionState: "ended",
        title: `Limit broadcast ${i}`,
        state: "ended",
        startedAtMs: t0 + i * 1_000,
        endedAtMs: t0 + i * 1_000 + 500,
        replayUntilMs: t0 + REPLAY_WINDOW_MS + i * 1_000,
      });
      await f.community.media.put(
        `live/${cid}/broadcast/${broadcastId}/media/segment-1.m4s`,
        `seg-${i}`,
      );
    }

    f.setNow(t0 + REPLAY_WINDOW_MS + 10_000);

    const tick1 = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
      { broadcastLimit: 2, objectLimit: 10, pageLimit: 10 },
    );
    assert.deepEqual(tick1, {
      broadcastsChecked: 2,
      broadcastsCleaned: 2,
      objectsDeleted: 2,
      truncated: true,
    });

    const tick2 = await cleanupExpiredLiveReplayMedia(
      f.community.db,
      f.community.media,
      cid,
      f.now,
      { broadcastLimit: 2, objectLimit: 10, pageLimit: 10 },
    );
    assert.deepEqual(tick2, {
      broadcastsChecked: 1,
      broadcastsCleaned: 1,
      objectsDeleted: 1,
      truncated: false,
    });
  } finally {
    await f.community.dispose();
  }
});

test("broadcasts that the cleanup cannot read do not keep it from the readable ones", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId, until = f.now() + REPLAY_WINDOW_MS;
    const seed = async (index: number, broadcastId: string) => {
      const postId = "0x" + index.toString(16).padStart(64, "0");
      await seedBroadcastRow(f.community.db, {
        communityId: cid, broadcastId, setupId: crypto.randomUUID(), accountId: f.accountId, postId,
        slug: `unreadable-${postId}`, admissionState: "ended", title: "Replay", state: "ended",
        startedAtMs: f.now(), endedAtMs: f.now() + 1_000, replayUntilMs: until,
      });
      await f.community.media.put(`live/${cid}/broadcast/${broadcastId}/media/segment-1.m4s`, "segment");
    };
    const faults = [["$.id", '"another"'], ["$.communityId", '"another"'], ["$.state", '"live"'], ["$.replayUntilMs", "true"]] as const;
    const bodyOf = (id: string) => f.community.db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?")
      .bind(id).first<string>("broadcast_json");
    const unreadable: [string, string | null][] = [];
    for (let index = 0; index < 25; index++) {
      const id = index % 5 === 4 ? `unsafe/${index}` : crypto.randomUUID(), fault = faults[index % 5];
      await seed(index + 1, id);
      // Each of them would come before the readable one.
      await f.community.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.replayUntilMs',1) WHERE broadcast_id=?")
        .bind(id).run();
      if (fault) await f.community.db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,?,json(?)) WHERE broadcast_id=?")
        .bind(...fault, id).run();
      unreadable.push([id, await bodyOf(id)]);
    }
    const readable = crypto.randomUUID();
    await seed(99, readable);
    f.setNow(until);

    const result = await cleanupExpiredLiveReplayMedia(f.community.db, f.community.media, cid, f.now);
    assert.deepEqual(result, { broadcastsChecked: 1, broadcastsCleaned: 1, objectsDeleted: 1, truncated: false });
    assert.equal(await f.community.media.head(`live/${cid}/broadcast/${readable}/media/segment-1.m4s`), null);
    for (const [id, body] of unreadable) {
      assert.ok(await f.community.media.head(`live/${cid}/broadcast/${id}/media/segment-1.m4s`), "its files stay");
      assert.equal(await bodyOf(id), body, "its record stays");
    }
  } finally {
    await f.community.dispose();
  }
});

test("the journal of a cleaned replay goes, and what a recording, a repair or a claim needs stays", async () => {
  const f = await setupCommunityFixture();
  try {
    const { db, media } = f.community, cid = f.configuration.communityId, until = f.now() + REPLAY_WINDOW_MS;
    let index = 0;
    const seed = async (
      admissionState: "live" | "ended" | "unpublished",
      over: { replayUntilMs?: number; replayPending?: boolean; retired?: boolean; cleaned?: boolean; last?: string; events?: number } = {},
    ) => {
      const broadcastId = crypto.randomUUID(), setupId = crypto.randomUUID(), postId = "0x" + (++index).toString(16).padStart(64, "0");
      await seedBroadcastRow(db, {
        communityId: cid, broadcastId, setupId: over.retired ? `${setupId}:retired:${broadcastId}` : setupId,
        accountId: f.accountId, postId, slug: `journal-${postId}`, admissionState, title: "Replay",
        state: admissionState === "live" ? "live" : "ended", startedAtMs: f.now(), endedAtMs: f.now() + 1_000,
        replayUntilMs: over.replayUntilMs ?? until, replayPending: over.replayPending,
      });
      // An earlier release cleaned the files and left the journal.
      if (over.cleaned) await db.prepare("UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.replayMediaCleanedAtMs',1) WHERE broadcast_id=?")
        .bind(broadcastId).run();
      await db.prepare(`INSERT INTO live_swarm_publications
        (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,final_sequence,created_at_ms,updated_at_ms)
        VALUES(?,?,'owner','topic','https://gateway.example',9,8,1,1)`).bind(cid, broadcastId).run();
      const count = over.events ?? 2;
      await db.batch(Array.from({ length: count }, (_, at) => db.prepare(`INSERT INTO live_swarm_publication_events
        (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms) VALUES(?,?,?,?,?,?,7,1)`)
        .bind(cid, broadcastId, at + 1, at === count - 1 ? "live.m3u8" : `segment-${at + 1}.m4s`, at === count - 1 ? "playlist" : "media",
          at === count - 1 ? over.last ?? "confirmed" : "confirmed")));
      return broadcastId;
    };
    const events = (id: string) => db.prepare("SELECT count(*) AS n FROM live_swarm_publication_events WHERE broadcast_id=?")
      .bind(id).first<number>("n");
    const gone = {
      "expired now": await seed("ended"),
      "cleaned by an earlier release": await seed("ended", { cleaned: true }),
      "a failed start whose order is free again": await seed("unpublished", { retired: true }),
    };
    const stays = {
      "still recording": await seed("live"),
      "can still be watched": await seed("ended", { replayUntilMs: until + HOUR_MS }),
      "its replay is still being finished": await seed("ended", { replayPending: true }),
      "a file is still on its way": await seed("ended", { last: "uploading" }),
      "proof for the order that paid for it": await seed("unpublished"),
    };
    f.setNow(until);
    await cleanupExpiredLiveReplayMedia(db, media, cid, f.now);
    for (const [what, id] of Object.entries(gone)) assert.equal(await events(id), 0, what);
    for (const [what, id] of Object.entries(stays)) assert.equal(await events(id), 2, what);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM live_swarm_publications WHERE final_sequence=8").first<number>("n"), index,
      "how each feed ended stays");

    const long = await seed("ended", { events: 5 });
    await cleanupExpiredLiveReplayMedia(db, media, cid, f.now, { eventLimit: 3 });
    assert.equal(await events(long), 2, "a long journal goes in steps");
    await cleanupExpiredLiveReplayMedia(db, media, cid, f.now, { eventLimit: 3 });
    assert.equal(await events(long), 0);

    // A site can have the broadcasts without this journal.
    await db.prepare("DROP TABLE live_swarm_publication_events").run();
    await cleanupExpiredLiveReplayMedia(db, media, cid, f.now);
  } finally {
    await f.community.dispose();
  }
});

test("Web2 communityScheduled bounds live replay cleanup on total R2 delete outage without starving sibling scheduled tasks", async () => {
  const f = await setupCommunityFixture();
  try {
    const cid = f.configuration.communityId;
    const t0 = f.now();
    const expiredId = crypto.randomUUID();
    const unexpiredId = crypto.randomUUID();
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: expiredId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"d".repeat(64)}`,
      slug: `web2-outage-${"d".repeat(64)}`,
      admissionState: "ended",
      title: "Web2 expired broadcast",
      state: "ended",
      startedAtMs: t0,
      endedAtMs: t0 + 1_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS,
    });
    await seedBroadcastRow(f.community.db, {
      communityId: cid,
      broadcastId: unexpiredId,
      setupId: crypto.randomUUID(),
      accountId: f.accountId,
      postId: `0x${"e".repeat(64)}`,
      slug: `web2-fresh-${"e".repeat(64)}`,
      admissionState: "ended",
      title: "Web2 fresh broadcast",
      state: "ended",
      startedAtMs: t0 + HOUR_MS,
      endedAtMs: t0 + HOUR_MS + 1_000,
      replayUntilMs: t0 + REPLAY_WINDOW_MS + HOUR_MS,
    });
    // Seed 260 media objects across 3+ default pages (default pageLimit=100, objectLimit=250).
    for (let i = 1; i <= 260; i++) {
      await f.community.media.put(
        `live/${cid}/broadcast/${expiredId}/media/segment-${String(i).padStart(4, "0")}.m4s`,
        `seg-${i}`,
      );
    }
    const freshKey = `live/${cid}/broadcast/${unexpiredId}/media/segment-1.m4s`;
    await f.community.media.put(freshKey, "fresh-seg");

    const web2Deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin: f.context.origin,
      name: "Web2 Live Expiry Fixture",
      planId: "a".repeat(64),
      postingPeriod: "test-period",
      rpcUrl: firstSong.rpcUrl,
      ipfsGateways: firstSong.ipfsGateways,
      managedOrigin: firstSong.managedOrigin,
      directoryProfile: {
        schema: "pirate.web2-directory/3" as const,
        chainId: 6343 as const,
        directory: f.configuration.directory as `0x${string}`,
        directoryCodeHash: `0x${"55".repeat(32)}` as `0x${string}`,
        directoryAbiSha256: `0x${"56".repeat(32)}` as `0x${string}`,
        sourceCommit: "0".repeat(40),
        deploymentBlock: "1",
        communityKey: `0x${"66".repeat(32)}` as `0x${string}`,
        communityId: cid as `0x${string}`,
        installationId: `0x${"88".repeat(32)}` as `0x${string}`,
      },
      posts: { ...firstSong.posts, address: f.configuration.postsContract as `0x${string}` },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    };
    const web2Config = {
      schema: "pirate.community-config/4" as const,
      chainId: 6343 as const,
      directory: web2Deployment.directoryProfile.directory,
      communityKey: web2Deployment.directoryProfile.communityKey,
      communityId: cid as `0x${string}`,
      installationId: web2Deployment.directoryProfile.installationId,
      configurationRevision: 1,
      postsContract: web2Deployment.posts.address,
      controller: f.configuration.controller as `0x${string}`,
      publisher: f.configuration.publisher as `0x${string}`,
      operatorPayments: "0x0000000000000000000000000000000000000000" as `0x${string}`,
      learningRecords: "0x0000000000000000000000000000000000000000" as `0x${string}`,
      app: { label: "Web2 Live Expiry Fixture", origin: f.context.origin },
      feed: { endpoint: `${f.context.origin}/api/feed`, signingKeyId: "k1" },
      policies: {
        admission: f.configuration.policies.admission,
        moderationSigner: `0x${"99".repeat(20)}` as `0x${string}`,
      },
      publisherRevocations: [],
    };

    const dancePolicyHash = `0x${"77".repeat(32)}`;
    let danceTicks = 0;
    let studyRetentionQueried = 0;
    let listCalls = 0;
    let deleteCalls = 0;
    let failDeletes = true;

    const observedDb = new Proxy(f.community.db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("FROM study_lessons")) {
              studyRetentionQueried += 1;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const observedMedia = new Proxy(f.community.media, {
      get(target, prop, receiver) {
        if (prop === "list") {
          return async (options?: R2ListOptions) => {
            listCalls += 1;
            return target.list(options);
          };
        }
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            deleteCalls += 1;
            if (failDeletes) {
              throw new Error("web2_r2_delete_outage");
            }
            return target.delete(keys);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const web2Ports: CommunityDependencies = {
      ...f.ports,
      deployment: web2Deployment,
      configuration: async () => web2Config as never,
      freshConfiguration: async () => web2Config as never,
      privateDance: async () =>
        ({
          communityId: cid,
          privateV2: { policyHash: dancePolicyHash },
          requireSpace: async () => {},
          tick: async () => {
            danceTicks += 1;
          },
        }) as never,
    };

    const makeWeb2Env = (): CommunityEnv =>
      ({
        ...f.makeEnv(observedMedia),
        DB: observedDb,
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(web2Deployment),
        COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
          schema: "pirate.community-private-practice/1",
          communityId: cid,
          installationId: web2Deployment.directoryProfile.installationId,
          deploymentDigest: hashJson(web2Deployment),
          activities: {
            study: null,
            karaoke: null,
            dance: { kind: "private-v2", policyHash: dancePolicyHash },
          },
        }),
      }) as unknown as CommunityEnv;

    f.setNow(t0 + REPLAY_WINDOW_MS + 1_000);

    await assert.rejects(
      () => communityScheduled(makeWeb2Env(), web2Ports),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.some(
          (entry) => entry instanceof Error && entry.message === "web2_r2_delete_outage",
        ),
    );

    assert.ok(
      deleteCalls <= 250,
      `Web2 scheduled tick must cap delete calls at default objectLimit (250), got ${deleteCalls}`,
    );
    assert.ok(
      listCalls <= 50,
      `Web2 scheduled tick must cap list calls at default scanPageLimit (50), got ${listCalls}`,
    );
    assert.equal(danceTicks, 1, "maintainWeb2Media must not be starved by Live cleanup outage");
    assert.ok(
      studyRetentionQueried >= 1,
      "deleteExpiredStudyHistory must not be starved by Live cleanup outage",
    );

    const rowDuringOutage = await f.community.db
      .prepare(`SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`)
      .bind(cid, expiredId)
      .first<{ broadcast_json: string }>();
    const parsedDuringOutage = JSON.parse(rowDuringOutage!.broadcast_json) as {
      replayMediaCleanedAtMs?: number;
      replayCleanupAttempts?: number;
    };
    assert.equal(parsedDuringOutage.replayMediaCleanedAtMs, undefined);
    assert.equal(parsedDuringOutage.replayCleanupAttempts, 1);

    // Recover R2 and drain across two Web2 scheduled ticks (250 objects, then remaining 10).
    failDeletes = false;
    await communityScheduled(makeWeb2Env(), web2Ports);
    const rowAfterTick1 = await f.community.db
      .prepare(`SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`)
      .bind(cid, expiredId)
      .first<{ broadcast_json: string }>();
    assert.equal(
      (JSON.parse(rowAfterTick1!.broadcast_json) as { replayMediaCleanedAtMs?: number })
        .replayMediaCleanedAtMs,
      undefined,
      "must not mark cleaned while 10 objects remain",
    );

    // The same tick removes a song upload left unfinished for over a week.
    await f.community.db
      .prepare(
        `INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,
          captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,created_at)
        SELECT ?,account_id,author_id,?,'unfinished-upload','x','{}','x','null','x',1,'staging/none','reserved',?
        FROM community_accounts LIMIT 1`,
      )
      .bind(crypto.randomUUID(), `0x${"e".repeat(64)}`, f.now() - 8 * 24 * HOUR_MS)
      .run();
    const unfinished = () =>
      f.community.db.prepare("SELECT COUNT(*) AS n FROM media_submissions").first<number>("n");
    assert.equal(await unfinished(), 1);
    await communityScheduled(makeWeb2Env(), web2Ports);
    assert.equal(await unfinished(), 0);
    const rowAfterTick2 = await f.community.db
      .prepare(`SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`)
      .bind(cid, expiredId)
      .first<{ broadcast_json: string }>();
    assert.equal(
      (JSON.parse(rowAfterTick2!.broadcast_json) as { replayMediaCleanedAtMs?: number })
        .replayMediaCleanedAtMs,
      f.now(),
      "must mark cleaned once all owned objects are reclaimed",
    );
    assert.equal(
      await f.community.media.head(`live/${cid}/broadcast/${expiredId}/media/segment-0260.m4s`),
      null,
    );
    assert.ok(await f.community.media.head(freshKey), "unexpired broadcast media survives Web2 cleanup");
  } finally {
    await f.community.dispose();
  }
});
