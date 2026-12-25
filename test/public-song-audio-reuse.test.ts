// Public song audio proof reuse over the real installed application routes and
// a local chain, on a fake clock for the reuse only. Covers:
// 1. Feed pre-warming + warm GET Range, end-seek, HEAD, and 304 take 0 chain RPCs
//    and preserve Cache-Control: no-store; X-Pirate-Setup-Nonce bypasses reuse.
// 2. /proof stays on live chain reads even while /audio is warm.
// 3. Local operator withdrawal (karaoke_state.withdrawnAt) stops GET/HEAD/304
//    immediately (0 chain reads, even during an outage), and mid-request withdrawal
//    after R2 open cancels the warm R2 stream without leaking bytes.
// 4. Cross-route configuration change retires kept song audio proofs immediately.
// 5. On-chain withdrawal by the owner (publisherRevocations in a new Directory
//    revision, without any operator write) stops after background refresh at 15 s
//    (PUBLIC_RESULT_FRESH_MS) and never serves past 90 s (PUBLIC_RESULT_MAX_MS),
//    matching video playback today with zero TTL compounding.
// 6. Scope separation: early-listed `posted` v4 songs awaiting catalogue ack reuse
//    only `songaudio:` (never leaking into `published`-only `song:` callers) and
//    stop immediately when their job fails.
import assert from "node:assert/strict";
import test from "node:test";
import { CommunityError } from "../packages/community/common.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { publicSongs } from "../services/community-public.ts";
import { keptSongProofs } from "../services/kept-song-proof.ts";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import {
  PUBLIC_RESULT_FRESH_MS,
  PUBLIC_RESULT_MAX_MS,
  PublicResultStore,
} from "../services/public-result-store.ts";
import { publicSongAudio } from "../services/public-song-audio.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { submit } from "./recognition-reservation-helpers.ts";

class RecordingStore extends PublicResultStore {
  readonly keys: string[] = [];
  override peek<T>(key: string, younger?: number) {
    this.keys.push(key);
    return super.peek<T>(key, younger);
  }
  override read<T>(...args: Parameters<PublicResultStore["read"]>) {
    this.keys.push(args[0]);
    return super.read(...args) as Promise<T>;
  }
  override put(key: string, value: unknown, verifiedAt: number) {
    this.keys.push(key);
    super.put(key, value, verifiedAt);
  }
}

test(
  "public song audio reuses proofs for GET/HEAD/304, keeps /proof live, cancels mid-request withdrawal, and stops on-chain revocation within 90 s max",
  { timeout: 240_000 },
  async (t) => {
    const { f, ids } = await publishedClips(1);
    t.after(f.close);
    const { env, db } = f.application;
    const config = f.application.configuration();
    const videoId = ids[0]!;
    let now = Date.now();
    let refreshes: Promise<unknown>[] = [];

    const ask = async (
      path: string,
      init: { method?: string; headers?: Record<string, string> } = {},
    ) => {
      const start = f.chain.rpcMethods.length;
      const response = await f.application.fetch(path, init);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        bytes,
        text: new TextDecoder().decode(bytes),
        headers: response.headers,
        chainReads: f.chain.rpcMethods.length - start,
      };
    };
    const refreshed = async () => {
      await Promise.all(refreshes);
      refreshes = [];
    };

    // Bring song index up to chain and read canonical postId, audio bytes, and proof.
    const communityCold = await ask("/api/public/community");
    assert.equal(communityCold.status, 200);
    const posts = (
      JSON.parse(communityCold.text) as {
        posts: Array<{ manifest: { postId: string }; audioUrl: string }>;
      }
    ).posts;
    assert.equal(posts.length, 1);
    const postId = posts[0]!.manifest.postId;
    const audioPath = posts[0]!.audioUrl;
    const proofPath = `/api/public/posts/${postId}/proof`;

    const proofCold = await ask(proofPath);
    assert.equal(proofCold.status, 200);
    const proofAudio = (
      JSON.parse(proofCold.text) as {
        post: { media: Array<{ role: string; uri: string; sha256: `0x${string}`; byteLength: number }> };
      }
    ).post.media.find((m) => m.role === "audio")!;
    const audioCacheKey = publicIpfsCacheKey(proofAudio.uri, proofAudio.sha256);

    // Seed R2 + certify warm local R2 audio cache before enabling PUBLIC_RESULTS.
    const seed1 = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(seed1.status, 206);
    const seed2 = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(seed2.status, 206);
    const audioEtag = seed2.headers.get("etag")!;
    assert.ok(audioEtag);
    const fullAudio = (await ask(audioPath)).bytes;
    assert.equal(fullAudio.byteLength, proofAudio.byteLength);

    const store = new RecordingStore({
      now: () => now,
      unreachable: (error) =>
        chainUnreachable(error) ||
        (error instanceof CommunityError && error.code === "public_index_catching_up"),
      places: { playback: 8, clips: 2, song: 8, songaudio: 8 },
    });
    env.PUBLIC_RESULTS = store;
    env.LIVE_WAIT_UNTIL = (work) => {
      refreshes.push(work);
    };

    await t.test("feed pre-warms song audio for 0-RPC GET range, end-seek, HEAD, and 304; setup nonce bypasses reuse", async () => {
      const feed = await ask("/api/public/community");
      await refreshed();
      assert.equal(feed.status, 200);
      assert.ok(feed.chainReads > 0);

      const first = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(first.status, 206);
      assert.equal(first.chainReads, 0);
      assert.equal(first.headers.get("cache-control"), "no-store");
      assert.deepEqual(first.bytes, fullAudio.slice(0, 64));

      const seekStart = fullAudio.byteLength - 64;
      const seek = await ask(audioPath, {
        headers: { range: `bytes=${seekStart}-${fullAudio.byteLength - 1}` },
      });
      assert.equal(seek.status, 206);
      assert.equal(seek.chainReads, 0);
      assert.deepEqual(seek.bytes, fullAudio.slice(seekStart));

      // Trap 2: HEAD also reuses songaudio: with 0 chain RPCs.
      const head = await ask(audioPath, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.chainReads, 0);
      assert.equal(head.bytes.byteLength, 0);
      assert.equal(head.headers.get("content-length"), String(fullAudio.byteLength));
      assert.equal(head.headers.get("etag"), audioEtag);
      assert.equal(head.headers.get("cache-control"), "no-store");

      const cond = await ask(audioPath, { headers: { "if-none-match": audioEtag } });
      assert.equal(cond.status, 304);
      assert.equal(cond.chainReads, 0);
      assert.equal(cond.bytes.byteLength, 0);
      assert.equal(cond.headers.get("cache-control"), "no-store");

      // X-Pirate-Setup-Nonce bypasses PUBLIC_RESULTS and reads the chain live.
      const setupBypass = await ask(audioPath, {
        headers: { range: "bytes=0-63", "X-Pirate-Setup-Nonce": "setup-check-nonce" },
      });
      assert.equal(setupBypass.status, 206);
      assert.ok(setupBypass.chainReads > 0);
    });

    await t.test("Trap 4: /proof stays on live chain reads even while /audio is warm", async () => {
      const warmAudio = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([warmAudio.status, warmAudio.chainReads], [206, 0]);
      const liveProof = await ask(proofPath);
      assert.equal(liveProof.status, 200);
      assert.ok(liveProof.chainReads > 0, "/proof must always run live chain verification");
    });

    await t.test("Trap 3: mid-request withdrawal cancels the warm R2 stream, and local withdrawal stops GET/HEAD/304 with 0 chain reads even in outage", async () => {
      // Ensure songaudio: and warm R2 are primed.
      const warmCheck = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([warmCheck.status, warmCheck.chainReads], [206, 0]);

      const realMedia = env.MEDIA;
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let streamCancelled = false;

      // Wrap env.MEDIA to intercept the warm range read and suspend before revalidate().
      env.MEDIA = new Proxy(realMedia, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: R2GetOptions) => {
              const obj = await target.get(key, options);
              if (key !== audioCacheKey || !obj || !(options && "range" in options && options.range)) {
                return obj;
              }
              const realReader = obj.body.getReader();
              const trackedBody = new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const { done, value } = await realReader.read();
                  if (done) controller.close();
                  else controller.enqueue(value);
                },
                cancel(reason) {
                  streamCancelled = true;
                  return realReader.cancel(reason);
                },
              });
              reached.resolve();
              await release.promise;
              return {
                etag: obj.etag,
                version: obj.version,
                size: obj.size,
                body: trackedBody,
              };
            };
          }
          const value: unknown = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      // Re-prime warm R2 map on the proxy bucket (WeakMap keys on bucket instance).
      const primeProxy = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(primeProxy.status, 206);

      const inFlight = ask(audioPath, { headers: { range: "bytes=0-63" } });
      try {
        await Promise.race([
          reached.promise,
          inFlight.then(() => assert.fail("mid-request withdrawal did not hit warm R2 range read")),
        ]);
        await db
          .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
          .bind(`publicSong:${config.communityId}:${postId}`, JSON.stringify({ withdrawnAt: now }))
          .run();
      } finally {
        release.resolve();
      }
      const refusedMidFlight = await inFlight;
      env.MEDIA = realMedia;
      assert.equal(refusedMidFlight.status, 404);
      assert.deepEqual(JSON.parse(refusedMidFlight.text), { error: "public_song_not_found" });
      assert.equal(streamCancelled, true, "opened warm R2 stream must be cancelled on mid-request withdrawal");

      // While withdrawn locally and even during a chain outage: GET, HEAD, and If-None-Match all 404 with 0 RPCs.
      f.chain.unavailable(true);
      for (const req of [
        { headers: { range: "bytes=0-63" } },
        { method: "HEAD" },
        { headers: { "if-none-match": audioEtag } },
      ]) {
        const res = await ask(audioPath, req);
        assert.equal(res.status, 404);
        assert.equal(res.chainReads, 0);
        if (req.method !== "HEAD") {
          assert.deepEqual(JSON.parse(res.text), { error: "public_song_not_found" });
        }
      }
      f.chain.unavailable(false);

      // Remove the local withdrawal row so subsequent subtests run on the live song.
      await db
        .prepare("DELETE FROM karaoke_state WHERE key=?")
        .bind(`publicSong:${config.communityId}:${postId}`)
        .run();
      const restored = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(restored.status, 206);
      await refreshed();
    });

    await t.test("cross-route configuration change retires kept song audio immediately", async () => {
      const warm = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([warm.status, warm.chainReads], [206, 0]);
      await f.chain.nextRevision();
      now += PUBLIC_RESULT_FRESH_MS + 1_000;
      await ask("/api/feed");
      await refreshed();
      // Public feed saw the new config and retired old entries; /api/feed also re-warmed songaudio under new config.
      // Drop songs: and songaudio: check via fresh /api/capabilities seeing another revision without re-warming songaudio:
      await f.chain.nextRevision();
      await ask("/api/capabilities");
      await refreshed();
      const reproved = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(reproved.status, 206);
      assert.ok(reproved.chainReads > 0, "song audio must re-prove under the new configuration revision");
      await refreshed();
    });

    await t.test("hard 90 s ceiling during chain outage matches video playback with zero TTL compounding", async () => {
      // Prove both video and song audio cleanly at the same clock t0.
      store.drop(`songaudio:${config.communityId}:${postId}`);
      store.drop(`playback:${config.communityId}:${videoId}`);
      const coldAudio = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      const coldVideo = await ask(`/api/media/${videoId}/playback`, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(coldAudio.status, 206);
      assert.equal(coldVideo.status, 206);
      assert.ok(coldAudio.chainReads > 0);
      assert.ok(coldVideo.chainReads > 0);

      f.chain.unavailable(true);
      // At 89 s (<= PUBLIC_RESULT_MAX_MS = 90 s): both still served.
      now += PUBLIC_RESULT_MAX_MS - 1_000;
      const audioAt89 = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      const videoAt89 = await ask(`/api/media/${videoId}/playback`, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(audioAt89.status, 206);
      assert.equal(videoAt89.status, 206);

      // Past 90 s (> PUBLIC_RESULT_MAX_MS): BOTH hard-stop (no compounding past 90 s).
      now += 2_000;
      const audioPast90 = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      const videoPast90 = await ask(`/api/media/${videoId}/playback`, { headers: { range: "bytes=0-63" } });
      f.chain.unavailable(false);
      assert.notEqual(audioPast90.status, 206);
      assert.notEqual(audioPast90.status, 200);
      assert.notEqual(videoPast90.status, 206);
      assert.notEqual(videoPast90.status, 200);
      await refreshed();
    });

    await t.test("owner on-chain withdrawal (publisherRevocations, no operator write) stops after 15 s background refresh and never passes 90 s", async () => {
      // Re-warm songaudio: cleanly at t0.
      store.drop(`songaudio:${config.communityId}:${postId}`);
      const warmSeed = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(warmSeed.status, 206);
      assert.ok(warmSeed.chainReads > 0);

      // Owner revokes publisher on-chain via Directory nextRevision (ZERO writes to karaoke_state!).
      const current = f.application.configuration();
      await f.chain.nextRevision({
        publisherRevocations: [
          {
            postsContract: current.postsContract,
            publisher: current.publisher,
            fromBlock: "0",
          },
        ],
      });

      // Within the 15 s fresh window: served from kept proof, no refresh started yet.
      now += PUBLIC_RESULT_FRESH_MS - 1_000;
      const beforeFresh = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([beforeFresh.status, beforeFresh.chainReads, refreshes.length], [206, 0, 0]);

      // At 15 s (PUBLIC_RESULT_FRESH_MS): serves current piece AND triggers background refresh
      // which observes the on-chain revocation and refuses/evicts songaudio:.
      now += 1_000;
      const triggersRefresh = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([triggersRefresh.status, triggersRefresh.chainReads], [206, 0]);
      assert.ok(refreshes.length > 0, "background refresh must start at PUBLIC_RESULT_FRESH_MS (15 s)");
      await refreshed();

      // Immediately after the 15 s background refresh completes: refused with 404!
      const afterRefresh = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(afterRefresh.status, 404);
      assert.deepEqual(JSON.parse(afterRefresh.text), { error: "public_song_not_found" });
      const headAfter = await ask(audioPath, { method: "HEAD" });
      assert.equal(headAfter.status, 404);
    });
  },
);

test(
  "Trap 1: early-listed posted v4 song reuses only songaudio:, never leaks into published song: callers, and stops immediately when its job fails",
  { timeout: 240_000 },
  async (t) => {
    const f = await reservationFixture();
    t.after(() => f.dispose());
    const { app, jobId, intent } = await submit(f);
    const {
      community: { db },
      posts,
      configuration,
    } = app.f;
    const reads = app.ports.publicReads!;

    // Drive until the post is mined on-chain while catalogue confirmation is still open.
    for (let round = 0; round < 40 && !posts.broadcasts(); round++) {
      await f.recoverShared();
      for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
      await app.deliver(jobId);
    }
    assert.equal(posts.broadcasts(), 1);
    for (let round = 0; round < 6 && (await loadJob(db, jobId)).phase !== "catalog_confirm"; round++) {
      posts.mine();
      await app.deliver(jobId);
    }
    assert.equal((await loadJob(db, jobId)).phase, "catalog_confirm");

    let now = Date.now();
    const refreshes: Promise<unknown>[] = [];
    const store = new RecordingStore({
      now: () => now,
      unreachable: chainUnreachable,
      places: { song: 8, songaudio: 8 },
    });
    let configCalls = 0;
    const input = {
      store,
      db,
      communityId: configuration.communityId,
      configuration: async () => {
        configCalls++;
        return configuration;
      },
      reads,
      background: (work: Promise<unknown>) => {
        refreshes.push(work);
      },
    };

    // First audio proof caches under songaudio:, NOT under published song:.
    const first = await publicSongAudio(input, intent.postId);
    assert.equal(first.record.post.postId, intent.postId);
    assert.equal(configCalls, 1);
    assert.ok(store.keys.includes(`songaudio:${configuration.communityId}:${intent.postId}`));
    assert.ok(!store.keys.includes(`song:${configuration.communityId}:${intent.postId}`));

    // Second piece reuses songaudio: with 0 configuration/chain reads.
    const second = await publicSongAudio(input, intent.postId);
    assert.equal(second.record.post.postId, intent.postId);
    assert.equal(configCalls, 1);
    await second.revalidate();

    // Published-only keptSongProofs (`song:` key) must NOT see the early-listed song.
    const keptPublished = keptSongProofs({
      store,
      db,
      background: (work) => {
        refreshes.push(work);
      },
    });
    await assert.rejects(
      () =>
        keptPublished("song", intent.postId, configuration, () =>
          publicSongs(db, configuration, reads, intent.postId),
        ),
      /catalog_pending/,
    );
    assert.equal(store.peek(`song:${configuration.communityId}:${intent.postId}`), undefined);

    // When the early-listed song's job fails, both revalidate() and next publicSongAudio refuse immediately!
    await db
      .prepare("UPDATE publication_jobs SET phase='failed' WHERE job_id=?")
      .bind(jobId)
      .run();
    await assert.rejects(() => second.revalidate(), /public_song_not_found/);
    await assert.rejects(() => publicSongAudio(input, intent.postId), /public_song_not_found/);
    await Promise.all(refreshes);
  },
);
