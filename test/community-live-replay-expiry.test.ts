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
    const feedBefore = (await (await f.call("/api/feed")).json()) as {
      livePosts: Array<{ postId: string }>;
    };
    assert.ok(
      feedBefore.livePosts.some((row) => row.postId === expired.postId),
      "unexpired replay must stay in /api/feed",
    );
    assert.equal(
      (await f.call(`/api/public/live/${expired.postId}/segment-1.m4s`)).status,
      200,
    );
    await communityScheduled(f.makeEnv(), f.ports);
    assert.ok(
      await f.community.media.head(`live/${cid}/broadcast/${expired.id}/media/segment-1.m4s`),
      "unexpired replay media must not be deleted before cutoff",
    );

    // At the exact 72-hour cutoff: excluded from /api/feed, media endpoint returns 410, metadata stays 200.
    f.setNow(expired.replayUntilMs);
    const feedAtCutoff = (await (await f.call("/api/feed")).json()) as {
      livePosts: Array<{ postId: string }>;
    };
    const feedIds = feedAtCutoff.livePosts.map((row) => row.postId);
    assert.ok(!feedIds.includes(expired.postId), "expired replay must be excluded from /api/feed");
    assert.ok(!feedIds.includes(legacyPostId), "expired legacy replay must not reappear from stale R2 JSON");
    assert.ok(feedIds.includes(activePostId), "active live broadcast must remain in /api/feed");
    assert.ok(feedIds.includes(unexpiredPostId), "unexpired replay must remain in /api/feed");

    assert.equal((await f.call(`/api/public/live/${expired.postId}`)).status, 200);
    assert.equal((await f.call(`/api/public/live-post/${expired.slug}`)).status, 200);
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
