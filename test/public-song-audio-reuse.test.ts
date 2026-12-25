// Public song audio proof reuse over the real installed application routes and
// a local chain, on a fake clock for the reuse only. Covers:
// 1. Feed pre-warming + warm GET Range, end-seek, HEAD, and 304 take 0 chain RPCs
//    and preserve Cache-Control: no-store; X-Pirate-Setup-Nonce bypasses reuse.
// 2. /proof stays on live chain reads even while /audio is warm, and seeing a
//    new on-chain configuration revision via /proof retires songaudio: immediately.
// 3. Local operator withdrawal (karaoke_state.withdrawnAt) stops GET/HEAD/304/416
//    immediately (0 chain reads, even during an outage), and mid-request withdrawal,
//    block-hash mutation, 90 s expiry during R2 open, or crossing 90 s / clock
//    rollback inside the final D1 revalidation batch cancels the warm R2 stream
//    and refuses GET/HEAD/304/416 without leaking bytes.
// 4. Reorg rewind or missing chain_scan_state cursor (including deletion between
//    chain proof and anchor read) and post-proof block_hash mutation refuse and
//    never cache an unanchored or cursorless proof.
// 5. On-chain withdrawal by the owner (publisherRevocations in a new Directory
//    revision, without any operator write) stops after 15 s background refresh
//    once visible on the safe head, never serves a kept proof past the 90 s
//    store age limit (matching video playback today with zero TTL compounding),
//    and concurrent stale cold proofs, warm R2 reads, delayed feed prewarms,
//    overflow rollovers, and 91 s retries never restore or re-stamp revoked or
//    invalidated authority.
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
import {
  authorityGeneration,
  clearSongAudioRefusal,
  invalidateSongAudio,
  observeConfiguration,
  retireCommunity,
  retireSongAudio,
  snapshotSongGenerations,
  songAudioCurrent,
  songAudioGeneration,
  songAudioRefused,
  songAudioTrackingCounts,
  songGenerationFromSnapshot,
} from "../services/public-result-local.ts";
import { MEDIA_CACHE_MIN_AGE_MS } from "../packages/community-media/room.ts";
import {
  forgetMediaNotBefore,
  ipfsNotBeforeKey,
  readMediaNotBefore,
  writeMediaCacheClock,
} from "../services/media-cache-state.ts";
import { publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import { trimPublishedMediaCache } from "../services/published-media-cache.ts";
import {
  PUBLIC_RESULT_FRESH_MS,
  PUBLIC_RESULT_MAX_MS,
  PublicResultStore,
} from "../services/public-result-store.ts";
import {
  keepAudioSongs,
  observeProvedReceipts,
  publicSongAudio,
} from "../services/public-song-audio.ts";
import { publicConfiguration } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Other, web2Publisher } from "./fixtures/web2-first-song-chain.ts";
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

/** Wraps D1's `withSession` so tests can deterministically pause or advance the
 * clock around specific `session.batch(...)` queries (anchor read, final
 * revalidation batch, or feed `keepAudioSongs` batch). */
function interceptPrimaryBatches(
  env: { DB: D1Database },
  hook: (sqls: readonly string[], run: () => Promise<D1Result<unknown>[]>) => Promise<D1Result<unknown>[]>,
) {
  const realDb = env.DB;
  const sqlOf = new WeakMap<object, string>();
  const wrapStmt = <T extends object>(stmt: T, sql: string): T => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") {
          const fn = Reflect.get(target, prop) as (...args: unknown[]) => object;
          return (...args: unknown[]) => wrapStmt(fn.apply(target, args), sql);
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    sqlOf.set(proxy, sql);
    return proxy;
  };
  const wrapSession = (session: D1DatabaseSession): D1DatabaseSession =>
    new Proxy(session, {
      get(target, prop) {
        if (prop === "prepare") {
          const fn = Reflect.get(target, prop) as (sql: string) => D1PreparedStatement;
          return (sql: string) => wrapStmt(fn.call(target, sql), sql);
        }
        if (prop === "batch") {
          const fn = Reflect.get(target, prop) as <T = unknown>(
            stmts: D1PreparedStatement[],
          ) => Promise<D1Result<T>[]>;
          return (stmts: D1PreparedStatement[]) => {
            const sqls = stmts.map((s) => sqlOf.get(s) ?? "");
            return hook(sqls, () => fn.call(target, stmts));
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  env.DB = new Proxy(realDb, {
    get(target, prop) {
      if (prop === "withSession") {
        const fn = Reflect.get(target, prop) as (
          constraint?: string,
        ) => D1DatabaseSession;
        return (constraint?: string) => wrapSession(fn.call(target, constraint));
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return () => {
    env.DB = realDb;
  };
}

const isSingleSongAudioBatch = (sqls: readonly string[]) =>
  sqls.length >= 3 &&
  sqls[0]!.includes("FROM karaoke_state WHERE key=?") &&
  sqls[1]!.includes("FROM public_post_revisions") &&
  sqls[2]!.includes("FROM chain_scan_state");

const isFeedKeepAudioBatch = (sqls: readonly string[]) =>
  sqls.length === 2 &&
  sqls[0]!.includes("SELECT r.post_id,r.revision,r.quarantined,r.transaction_hash,r.block_number,r.block_hash,r.manifest_sha256") &&
  sqls[1]!.includes("FROM chain_scan_state");

const awaitReached = (gate: Promise<void>, op: Promise<unknown>, label: string) =>
  Promise.race([
    gate,
    op.then(
      () => assert.fail(`${label}: operation finished before pause gate fired`),
      (error: unknown) =>
        assert.fail(`${label}: operation rejected before pause gate fired: ${String(error)}`),
    ),
  ]);

test(
  "public song audio reuses proofs for GET/HEAD/304, keeps /proof live, guards D1/clock/cursor/anchor invariants, and stops owner revocation within 90 s max",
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
    const audioStoreKey = `songaudio:${config.communityId}:${postId}`;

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

    const withSuspendedWarmR2 = async (
      mutateWhileOpen: () => Promise<void>,
      requestInit: { method?: string; headers?: Record<string, string> } = {
        headers: { range: "bytes=0-63" },
      },
    ) => {
      const realMedia = env.MEDIA;
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let streamCancelled = false;
      env.MEDIA = new Proxy(realMedia, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: R2GetOptions) => {
              const obj = await target.get(key, options);
              if (
                key !== audioCacheKey ||
                !obj ||
                !(options && "range" in options && options.range)
              ) {
                return obj;
              }
              const realReader = obj.body.getReader();
              const trackedBody = new ReadableStream<Uint8Array>(
                {
                  async pull(controller) {
                    const { done, value } = await realReader.read();
                    if (done) controller.close();
                    else controller.enqueue(value);
                  },
                  cancel(reason) {
                    streamCancelled = true;
                    return realReader.cancel(reason);
                  },
                },
                { highWaterMark: 0 },
              );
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
      try {
        // Re-prime warm R2 entry on this proxy instance (WeakMap keys on bucket object).
        const primed = await ask(audioPath, { headers: { range: "bytes=0-63" } });
        assert.equal(primed.status, 206);
        const inFlight = ask(audioPath, requestInit);
        try {
          await Promise.race([
            reached.promise,
            inFlight.then(() => assert.fail("request did not hit warm R2 range read")),
          ]);
          await mutateWhileOpen();
        } finally {
          release.resolve();
        }
        const response = await inFlight;
        return { response, streamCancelled };
      } finally {
        env.MEDIA = realMedia;
      }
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

    await t.test("Trap 4: /proof stays on live chain reads even while /audio is warm, and missing /proof IDs retain zero generation state", async () => {
      const warmAudio = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([warmAudio.status, warmAudio.chainReads], [206, 0]);
      const liveProof = await ask(proofPath);
      assert.equal(liveProof.status, 200);
      assert.ok(liveProof.chainReads > 0, "/proof must always run live chain verification");

      const beforeCounts = songAudioTrackingCounts(store, config.communityId);
      for (let i = 1; i <= 5; i++) {
        const missingId = `0x${i.toString(16).padStart(64, "0")}`;
        const miss = await ask(`/api/public/posts/${missingId}/proof`);
        assert.equal(miss.status, 404);
      }
      assert.deepEqual(songAudioTrackingCounts(store, config.communityId), beforeCounts);
    });

    await t.test("Trap 3: mid-request withdrawal, block-hash change, 90 s expiry during open or final D1 await, and clock rollback refuse and cancel warm R2 stream", async () => {
      // 3a. Mid-request withdrawal cancels the opened warm R2 stream.
      try {
        const { response, streamCancelled } = await withSuspendedWarmR2(async () => {
          await db
            .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
            .bind(`publicSong:${config.communityId}:${postId}`, JSON.stringify({ withdrawnAt: now }))
            .run();
        });
        assert.equal(response.status, 404);
        assert.deepEqual(JSON.parse(response.text), { error: "public_song_not_found" });
        assert.equal(streamCancelled, true, "opened warm R2 stream must be cancelled on mid-request withdrawal");

        // While withdrawn locally and even during a chain outage: GET, HEAD, If-None-Match, and 416 all 404 with 0 RPCs.
        f.chain.unavailable(true);
        const probes: Array<{ method?: string; headers?: Record<string, string> }> = [
          { headers: { range: "bytes=0-63" } },
          { method: "HEAD" },
          { headers: { "if-none-match": audioEtag } },
          { headers: { range: `bytes=${fullAudio.byteLength}-${fullAudio.byteLength + 100}` } },
        ];
        for (const req of probes) {
          const res = await ask(audioPath, req);
          assert.equal(res.status, 404);
          assert.equal(res.chainReads, 0);
          assert.equal(res.headers.get("content-range"), null);
          if (req.method !== "HEAD") {
            assert.deepEqual(JSON.parse(res.text), { error: "public_song_not_found" });
          }
        }
      } finally {
        f.chain.unavailable(false);
        await db
          .prepare("DELETE FROM karaoke_state WHERE key=?")
          .bind(`publicSong:${config.communityId}:${postId}`)
          .run();
      }
      const restored = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(restored.status, 206);
      await refreshed();

      // 3b. Block-hash replacement during audio open fails final revalidation and cancels the stream.
      const savedRev = (await db
        .prepare("SELECT block_hash FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
        .bind(config.communityId, postId)
        .first<{ block_hash: string }>())!;
      try {
        const { response, streamCancelled } = await withSuspendedWarmR2(async () => {
          await db
            .prepare("UPDATE public_post_revisions SET block_hash=? WHERE community_id=? AND post_id=?")
            .bind(`0x${"ff".repeat(32)}`, config.communityId, postId)
            .run();
        });
        assert.equal(response.status, 503);
        assert.deepEqual(JSON.parse(response.text), { error: "public_audio_proof_expired" });
        assert.equal(streamCancelled, true, "block-hash mismatch during open must cancel warm R2 stream");
      } finally {
        await db
          .prepare("UPDATE public_post_revisions SET block_hash=? WHERE community_id=? AND post_id=?")
          .bind(savedRev.block_hash, config.communityId, postId)
          .run();
      }

      // 3c. Crossing the 90 s proof limit while R2 is opening refuses cleanly and cancels the stream.
      store.drop(audioStoreKey);
      const freshSeed = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(freshSeed.status, 206);
      f.chain.unavailable(true);
      try {
        now += PUBLIC_RESULT_MAX_MS - 1_000;
        const { response, streamCancelled } = await withSuspendedWarmR2(async () => {
          now += 2_000;
        });
        assert.equal(response.status, 503);
        assert.deepEqual(JSON.parse(response.text), { error: "public_audio_proof_expired" });
        assert.equal(streamCancelled, true, "proof expiring past 90 s during open must cancel warm R2 stream");
      } finally {
        f.chain.unavailable(false);
        await refreshed();
      }

      // 3d. Crossing 90,000 ms (90,000 -> 91,000 ms) OR clock rollback INSIDE the
      // final revalidateAudioSong D1 batch refuses GET 206, HEAD, 304, and 416.
      store.drop(audioStoreKey);
      const t0 = now;
      const seededAtT0 = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(seededAtT0.status, 206);

      const finalBatchCases: Array<{
        label: string;
        req: { method?: string; headers?: Record<string, string> };
        jumpTo: number;
      }> = [
        { label: "GET 206 crossing 90 s", req: { headers: { range: "bytes=0-63" } }, jumpTo: t0 + PUBLIC_RESULT_MAX_MS + 1_000 },
        { label: "HEAD crossing 90 s", req: { method: "HEAD" }, jumpTo: t0 + PUBLIC_RESULT_MAX_MS + 1_000 },
        { label: "304 crossing 90 s", req: { headers: { "if-none-match": audioEtag } }, jumpTo: t0 + PUBLIC_RESULT_MAX_MS + 1_000 },
        { label: "416 crossing 90 s", req: { headers: { range: `bytes=${fullAudio.byteLength}-${fullAudio.byteLength + 100}` } }, jumpTo: t0 + PUBLIC_RESULT_MAX_MS + 1_000 },
        { label: "GET 206 clock rollback", req: { headers: { range: "bytes=0-63" } }, jumpTo: t0 - 1_000 },
        { label: "HEAD clock rollback", req: { method: "HEAD" }, jumpTo: t0 - 1_000 },
        { label: "304 clock rollback", req: { headers: { "if-none-match": audioEtag } }, jumpTo: t0 - 1_000 },
        { label: "416 clock rollback", req: { headers: { range: `bytes=${fullAudio.byteLength}-${fullAudio.byteLength + 100}` } }, jumpTo: t0 - 1_000 },
      ];
      f.chain.unavailable(true);
      try {
        for (const c of finalBatchCases) {
          now = t0 + PUBLIC_RESULT_MAX_MS;
          let singleSongBatchCount = 0;
          const restoreDb = interceptPrimaryBatches(env, async (sqls, run) => {
            const out = await run();
            if (isSingleSongAudioBatch(sqls)) {
              singleSongBatchCount++;
              // 1st batch is publicSongAudio warm check; 2nd batch is final revalidateAudioSong.
              if (singleSongBatchCount === 2) {
                now = c.jumpTo;
              }
            }
            return out;
          });
          try {
            const res = await ask(audioPath, c.req);
            assert.equal(singleSongBatchCount, 2, `${c.label}: expected pre-read + final revalidate batches`);
            assert.equal(res.status, 503, `${c.label}: must refuse after final D1 await`);
            if (c.req.method !== "HEAD") {
              assert.deepEqual(JSON.parse(res.text), { error: "public_audio_proof_expired" });
            }
          } finally {
            restoreDb();
            await refreshed();
          }
        }
      } finally {
        now = t0 + PUBLIC_RESULT_MAX_MS + 2_000;
        f.chain.unavailable(false);
        await refreshed();
      }
    });

    await t.test("missing or rewound chain_scan_state cursor and post-proof block_hash mutation refuse and never cache", async () => {
      const savedCursor = (await db
        .prepare("SELECT next_block,checkpoint_hash FROM chain_scan_state WHERE chain_id=? AND contract_address=?")
        .bind(config.chainId, config.postsContract)
        .first<{ next_block: string; checkpoint_hash: string | null }>())!;
      const savedRev = (await db
        .prepare("SELECT block_hash FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
        .bind(config.communityId, postId)
        .first<{ block_hash: string }>())!;

      // 4a. Deleting chain_scan_state between chain verification and anchor read
      // must NOT store a cursorless entry and must refuse even when offline later.
      store.drop(audioStoreKey);
      let deletedCursor = false;
      let restoreDb = interceptPrimaryBatches(env, async (sqls, run) => {
        if (!deletedCursor && isSingleSongAudioBatch(sqls)) {
          deletedCursor = true;
          await db
            .prepare("DELETE FROM chain_scan_state WHERE chain_id=? AND contract_address=?")
            .bind(config.chainId, config.postsContract)
            .run();
        }
        return run();
      });
      try {
        const missingCursorRes = await ask(audioPath, { headers: { range: "bytes=0-63" } });
        assert.equal(deletedCursor, true);
        assert.equal(missingCursorRes.status, 503);
        assert.deepEqual(JSON.parse(missingCursorRes.text), { error: "public_index_catching_up" });
        assert.equal(store.peek(audioStoreKey), undefined);

        // Subsequent offline GET with cursor still missing must NOT serve 206.
        f.chain.unavailable(true);
        const offlineRes = await ask(audioPath, { headers: { range: "bytes=0-63" } });
        assert.equal(offlineRes.status, 503);
      } finally {
        restoreDb();
        f.chain.unavailable(false);
        await db
          .prepare("INSERT OR REPLACE INTO chain_scan_state(chain_id,contract_address,next_block,checkpoint_hash) VALUES(?,?,?,?)")
          .bind(config.chainId, config.postsContract, savedCursor.next_block, savedCursor.checkpoint_hash)
          .run();
        await refreshed();
      }

      // 4b. Mutating block_hash between chain proof and anchor read must be caught
      // by receipt-bound evidence and refused (never cached with the mutated hash).
      store.drop(audioStoreKey);
      let mutatedHash = false;
      restoreDb = interceptPrimaryBatches(env, async (sqls, run) => {
        if (!mutatedHash && isSingleSongAudioBatch(sqls)) {
          mutatedHash = true;
          await db
            .prepare("UPDATE public_post_revisions SET block_hash=? WHERE community_id=? AND post_id=?")
            .bind(`0x${"ee".repeat(32)}`, config.communityId, postId)
            .run();
        }
        return run();
      });
      try {
        const mutatedRes = await ask(audioPath, { headers: { range: "bytes=0-63" } });
        assert.equal(mutatedHash, true);
        assert.equal(mutatedRes.status, 404);
        assert.equal(store.peek(audioStoreKey), undefined);
      } finally {
        restoreDb();
        await db
          .prepare("UPDATE public_post_revisions SET block_hash=? WHERE community_id=? AND post_id=?")
          .bind(savedRev.block_hash, config.communityId, postId)
          .run();
        await refreshed();
      }

      // 4c. Rewinding chain_scan_state below record.blockNumber while post rows remain
      // invalidates a warm songaudio: entry immediately.
      store.drop(audioStoreKey);
      const warmSeed = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(warmSeed.status, 206);
      f.chain.unavailable(true);
      try {
        await db
          .prepare("UPDATE chain_scan_state SET next_block='0' WHERE chain_id=? AND contract_address=?")
          .bind(config.chainId, config.postsContract)
          .run();
        const rewound = await ask(audioPath, { headers: { range: "bytes=0-63" } });
        assert.notEqual(rewound.status, 206);
        assert.notEqual(rewound.status, 200);
      } finally {
        await db
          .prepare("UPDATE chain_scan_state SET next_block=? WHERE chain_id=? AND contract_address=?")
          .bind(savedCursor.next_block, config.chainId, config.postsContract)
          .run();
        f.chain.unavailable(false);
        await refreshed();
      }
    });

    await t.test("generation overflow rollover while a cold proof and feed seed are paused blocks both from restoring old entries", async () => {
      const overflowStore = new RecordingStore({
        now: () => now,
        unreachable: (error) =>
          chainUnreachable(error) ||
          (error instanceof CommunityError && error.code === "public_index_catching_up"),
        places: { playback: 8, clips: 2, song: 8, songaudio: 8 },
      });
      const prevStore = env.PUBLIC_RESULTS;
      env.PUBLIC_RESULTS = overflowStore;

      let pauseCold = true;
      const coldReached = Promise.withResolvers<void>();
      const coldRelease = Promise.withResolvers<void>();
      let pauseFeed = true;
      const feedReached = Promise.withResolvers<void>();
      const feedRelease = Promise.withResolvers<void>();

      const restoreDb = interceptPrimaryBatches(env, async (sqls, run) => {
        if (pauseCold && isSingleSongAudioBatch(sqls)) {
          pauseCold = false;
          coldReached.resolve();
          await coldRelease.promise;
        } else if (pauseFeed && isFeedKeepAudioBatch(sqls)) {
          pauseFeed = false;
          feedReached.resolve();
          await feedRelease.promise;
        }
        return run();
      });
      try {
        // Pause both a real cold audio proof and a real feed prewarm before anchor/seed.
        const coldReq = ask(audioPath, { headers: { range: "bytes=0-63" } });
        await awaitReached(coldReached.promise, coldReq, "overflow cold proof");
        const feedReq = ask("/api/public/community");
        await awaitReached(feedReached.promise, feedReq, "overflow feed seed");

        // Retire target song first, then overflow the community map (> 1,024 distinct retirements)
        // so targetId is evicted and songFloor rolls forward above all prior generations.
        retireSongAudio(overflowStore, config.communityId, postId, now);
        for (let i = 0; i < 1_100; i++) {
          const otherId = `0x${(50_000 + i).toString(16).padStart(64, "0")}`;
          clearSongAudioRefusal(overflowStore, config.communityId, otherId);
          retireSongAudio(overflowStore, config.communityId, otherId, now);
        }
        const counts = songAudioTrackingCounts(overflowStore, config.communityId);
        assert.ok(counts.songs <= 1_024);
        assert.ok(counts.refusedSongs <= 1_024);
        assert.ok(counts.songFloor > 0);

        // Take chain offline so any retry cannot re-prove from scratch, proving the paused
        // pre-overflow answers themselves cannot be stored or served.
        f.chain.unavailable(true);
        feedRelease.resolve();
        const feedRes = await feedReq;
        assert.equal(feedRes.status, 200);
        assert.equal(overflowStore.peek(audioStoreKey), undefined, "paused feed seed must not restore songaudio: after rollover");

        coldRelease.resolve();
        const coldRes = await coldReq;
        assert.notEqual(coldRes.status, 206, "paused cold proof must not serve pre-overflow answer");
        assert.notEqual(coldRes.status, 200);
        assert.equal(overflowStore.peek(audioStoreKey), undefined, "paused cold proof must not populate songaudio: after rollover");
      } finally {
        coldRelease.resolve();
        feedRelease.resolve();
        restoreDb();
        f.chain.unavailable(false);
        env.PUBLIC_RESULTS = prevStore;
        await refreshed();
      }
    });

    await t.test("cross-route configuration change (including /proof) retires kept song audio immediately", async () => {
      const warmSeed = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(warmSeed.status, 206);
      const warmHit = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.deepEqual([warmHit.status, warmHit.chainReads], [206, 0]);

      // /proof seeing a new configuration revision must immediately retire songaudio:.
      await f.chain.nextRevision();
      const liveProof = await ask(proofPath);
      assert.equal(liveProof.status, 200);
      assert.ok(liveProof.chainReads > 0);

      const reproved = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(reproved.status, 206);
      assert.ok(reproved.chainReads > 0, "song audio must re-prove immediately after /proof saw a new configuration");
      await refreshed();
    });

    await t.test("hard 90 s ceiling during chain outage matches video playback with zero TTL compounding", async () => {
      store.drop(audioStoreKey);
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

    await t.test("owner on-chain withdrawal (publisherRevocations, no operator write) stops after 15 s background refresh", async () => {
      store.drop(audioStoreKey);
      const warmSeed = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      await refreshed();
      assert.equal(warmSeed.status, 206);
      assert.ok(warmSeed.chainReads > 0);

      // Owner rotates publisher and revokes the original publisher on-chain (ZERO writes to karaoke_state).
      const current = f.application.configuration();
      await f.chain.nextRevision({
        publisher: web2Other.address.toLowerCase() as typeof current.publisher,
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

      // At 15 s (PUBLIC_RESULT_FRESH_MS): triggers background refresh which sees rev 2
      // and refuses/evicts songaudio:. If refresh finishes before final admission, refusal is also valid.
      now += 1_000;
      const triggersRefresh = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.ok(
        triggersRefresh.status === 206 || triggersRefresh.status === 404 || triggersRefresh.status === 503,
        `unexpected status at 15 s refresh trigger: ${triggersRefresh.status}`,
      );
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
  "concurrent stale cold proof, open warm R2 read, delayed feed prewarm, and 91 s retry never restore a revoked song after live /proof refusal",
  { timeout: 240_000 },
  async (t) => {
    const { f } = await publishedClips(1);
    t.after(f.close);
    const { env } = f.application;
    const config = f.application.configuration();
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

    const communityCold = await ask("/api/public/community");
    assert.equal(communityCold.status, 200);
    const posts = (
      JSON.parse(communityCold.text) as {
        posts: Array<{ manifest: { postId: string }; audioUrl: string }>;
      }
    ).posts;
    const postId = posts[0]!.manifest.postId;
    const audioPath = posts[0]!.audioUrl;
    const proofPath = `/api/public/posts/${postId}/proof`;
    const audioStoreKey = `songaudio:${config.communityId}:${postId}`;

    const proofCold = await ask(proofPath);
    assert.equal(proofCold.status, 200);
    const proofAudio = (
      JSON.parse(proofCold.text) as {
        post: { media: Array<{ role: string; uri: string; sha256: `0x${string}`; byteLength: number }> };
      }
    ).post.media.find((m) => m.role === "audio")!;
    const audioCacheKey = publicIpfsCacheKey(proofAudio.uri, proofAudio.sha256);

    // Seed R2 + certify warm local R2 entry.
    assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);
    const seed2 = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(seed2.status, 206);
    const audioEtag = seed2.headers.get("etag")!;

    const makeStore = () =>
      new RecordingStore({
        now: () => now,
        unreachable: (error) =>
          chainUnreachable(error) ||
          (error instanceof CommunityError && error.code === "public_index_catching_up"),
        places: { playback: 8, clips: 2, song: 8, songaudio: 8 },
      });

    const storeA = makeStore();
    const storeB = makeStore();
    env.PUBLIC_RESULTS = storeA;
    env.LIVE_WAIT_UNTIL = (work) => {
      refreshes.push(work);
    };

    // Prime warm R2 on a proxied MEDIA bucket so we can suspend warm R2 open cleanly.
    const realMedia = env.MEDIA;
    let suspendNextWarmR2 = false;
    const warmR2Reached = Promise.withResolvers<void>();
    const warmR2Release = Promise.withResolvers<void>();
    let warmStreamCancelled = false;
    env.MEDIA = new Proxy(realMedia, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string, options?: R2GetOptions) => {
            const obj = await target.get(key, options);
            if (
              !suspendNextWarmR2 ||
              key !== audioCacheKey ||
              !obj ||
              !(options && "range" in options && options.range)
            ) {
              return obj;
            }
            suspendNextWarmR2 = false;
            const realReader = obj.body.getReader();
            const trackedBody = new ReadableStream<Uint8Array>(
              {
                async pull(controller) {
                  const { done, value } = await realReader.read();
                  if (done) controller.close();
                  else controller.enqueue(value);
                },
                cancel(reason) {
                  warmStreamCancelled = true;
                  return realReader.cancel(reason);
                },
              },
              { highWaterMark: 0 },
            );
            warmR2Reached.resolve();
            await warmR2Release.promise;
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

    // Pause gates for: (1) cold proof A on storeA, (2) delayed feed prewarm on storeA,
    // and (3) 91-second retry cold proof B on storeB.
    let pauseColdA = false;
    const coldAReached = Promise.withResolvers<void>();
    const coldARelease = Promise.withResolvers<void>();

    let pauseFeedPrewarm = false;
    const feedReached = Promise.withResolvers<void>();
    const feedRelease = Promise.withResolvers<void>();

    let pauseColdB = false;
    const coldBReached = Promise.withResolvers<void>();
    const coldBRelease = Promise.withResolvers<void>();

    const restoreDb = interceptPrimaryBatches(env, async (sqls, run) => {
      if (pauseColdA && isSingleSongAudioBatch(sqls)) {
        pauseColdA = false;
        coldAReached.resolve();
        await coldARelease.promise;
      } else if (pauseFeedPrewarm && isFeedKeepAudioBatch(sqls)) {
        pauseFeedPrewarm = false;
        feedReached.resolve();
        await feedRelease.promise;
      } else if (pauseColdB && isSingleSongAudioBatch(sqls)) {
        pauseColdB = false;
        coldBReached.resolve();
        await coldBRelease.promise;
      }
      return run();
    });

    try {
      // Prime warm R2 + storeA under rev 1.
      assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);
      assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);

      // 1. Start warm R2 request under rev 1 and hold it open before revalidateAudioSong.
      suspendNextWarmR2 = true;
      const warmReq = ask(audioPath, { headers: { range: "bytes=0-63" } });
      await awaitReached(warmR2Reached.promise, warmReq, "warm R2 open");

      // 2. Drop songaudio: so no entry exists in storeA, then start cold proof A under rev 1
      //    and hold it right after chain reads and before its anchor D1 read.
      storeA.drop(audioStoreKey);
      pauseColdA = true;
      const coldAReq = ask(audioPath, { headers: { range: "bytes=0-63" } });
      await awaitReached(coldAReached.promise, coldAReq, "cold proof A anchor");

      // 3. Drop songs: and start a feed read under rev 1; hold its keepAudioSongs batch.
      storeA.drop(`songs:${config.communityId}`);
      pauseFeedPrewarm = true;
      const feedReq = ask("/api/public/community");
      await awaitReached(feedReached.promise, feedReq, "feed keepAudioSongs");

      // 4. Start cold proof B on storeB under rev 1 and hold it before its anchor D1 read
      //    (to test the 91-second memoized history retry bug independently).
      env.PUBLIC_RESULTS = storeB;
      pauseColdB = true;
      const coldBReq = ask(audioPath, { headers: { range: "bytes=0-63" } });
      await awaitReached(coldBReached.promise, coldBReq, "cold proof B anchor");

      // Switch back to storeA, advance only 10 ms, rotate publisher + revoke original
      // publisher from block 0, and run live /proof on storeA -> 404!
      env.PUBLIC_RESULTS = storeA;
      now += 10;
      const current = f.application.configuration();
      await f.chain.nextRevision({
        publisher: web2Other.address.toLowerCase() as typeof current.publisher,
        publisherRevocations: [
          {
            postsContract: current.postsContract,
            publisher: current.publisher,
            fromBlock: "0",
          },
        ],
      });

      const liveProofA = await ask(proofPath);
      assert.equal(liveProofA.status, 404);
      assert.equal(storeA.peek(audioStoreKey), undefined);

      // Release delayed feed prewarm, cold proof A, and open warm R2 read on storeA.
      feedRelease.resolve();
      coldARelease.resolve();
      warmR2Release.resolve();

      const [warmRes, coldARes, feedRes] = await Promise.all([warmReq, coldAReq, feedReq]);
      assert.equal(feedRes.status, 200);
      assert.ok(warmRes.status === 404 || warmRes.status === 503, `warm R2 must refuse after live /proof: got ${warmRes.status}`);
      assert.equal(warmStreamCancelled, true, "open warm R2 stream must be cancelled after live /proof revocation");
      assert.equal(coldARes.status, 404, `paused cold proof must re-prove rev 2 and return 404: got ${coldARes.status}`);
      assert.equal(storeA.peek(audioStoreKey), undefined, "superseded proofs and delayed feed must NEVER repopulate songaudio:");

      // Brand-new GET, HEAD, and conditional 304 must all refuse with 404.
      const newGet = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      const newHead = await ask(audioPath, { method: "HEAD" });
      const newCond = await ask(audioPath, { headers: { "if-none-match": audioEtag } });
      assert.equal(newGet.status, 404);
      assert.equal(newHead.status, 404);
      assert.equal(newCond.status, 404);

      // Now advance 91 seconds, run live /proof on storeB -> 404, and release cold proof B.
      // Its retry MUST build a genuinely fresh rev 2 snapshot instead of re-stamping memoized rev 1!
      env.PUBLIC_RESULTS = storeB;
      now += PUBLIC_RESULT_MAX_MS + 1_000;
      const liveProofB = await ask(proofPath);
      assert.equal(liveProofB.status, 404);

      coldBRelease.resolve();
      const coldBRes = await coldBReq;
      assert.equal(coldBRes.status, 404, `91 s retry must use fresh rev 2 and return 404: got ${coldBRes.status}`);
      assert.equal(storeB.peek(audioStoreKey), undefined, "91 s retry must NEVER cache memoized rev 1");
      const afterRetryGet = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(afterRetryGet.status, 404);
    } finally {
      warmR2Release.resolve();
      coldARelease.resolve();
      feedRelease.resolve();
      coldBRelease.resolve();
      restoreDb();
      env.MEDIA = realMedia;
      await Promise.all(refreshes);
    }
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

test("missing-ID retireSongAudio probes retain zero heap entries and overflow rollover fences paused proofs and feed seeds", async () => {
  let now = 1_000;
  const store = new PublicResultStore({ now: () => now, unreachable: () => false });
  const communityId = `0x${"11".repeat(32)}`;
  const idOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

  // 2,000 distinct unknown missing IDs must not grow songs, refusedSongs, or knownSongs.
  for (let i = 0; i < 2_000; i++) {
    retireSongAudio(store, communityId, idOf(i), now);
  }
  assert.deepEqual(songAudioTrackingCounts(store, communityId), {
    songs: 0,
    refusedSongs: 0,
    knownSongs: 0,
    activeSongs: 0,
    activeFeeds: 0,
    songFloor: 0,
  });

  // Even 1,200 validly proved then retired songs trigger overflow rollover:
  // maps stay bounded <= 1,024, songFloor advances strictly above every prior
  // generation, and paused direct proofs + feed seeds captured before overflow
  // can never validate again.
  const targetId = idOf(99_999);
  const pausedDirectGen = songAudioGeneration(store, communityId, targetId);
  const pausedFeedSnap = snapshotSongGenerations(store, communityId);
  const pausedFeedTargetGen = songGenerationFromSnapshot(pausedFeedSnap, targetId);
  assert.equal(pausedDirectGen, 0);
  assert.equal(pausedFeedTargetGen, 0);

  // Target is retired first, then 1,200 other tracked songs retire and overflow the map.
  clearSongAudioRefusal(store, communityId, targetId);
  retireSongAudio(store, communityId, targetId, now);
  for (let i = 0; i < 1_200; i++) {
    const id = idOf(10_000 + i);
    clearSongAudioRefusal(store, communityId, id);
    retireSongAudio(store, communityId, id, now);
  }
  const counts = songAudioTrackingCounts(store, communityId);
  assert.ok(counts.songs <= 1_024, `expected songs <= 1024, got ${counts.songs}`);
  assert.ok(counts.refusedSongs <= 1_024, `expected refusedSongs <= 1024, got ${counts.refusedSongs}`);
  assert.ok(counts.knownSongs <= 1_024, `expected knownSongs <= 1024, got ${counts.knownSongs}`);
  assert.ok(counts.songFloor > 0, "overflow must raise community songFloor");
  assert.equal(
    songAudioCurrent(store, communityId, targetId, pausedDirectGen),
    false,
    "evicted song must NEVER revert to matching a pre-overflow direct proof",
  );
  assert.equal(
    songAudioCurrent(store, communityId, targetId, pausedFeedTargetGen),
    false,
    "evicted song must NEVER revert to matching a pre-overflow feed seed",
  );
  assert.ok(songAudioGeneration(store, communityId, targetId) >= counts.songFloor);
});

test(
  "a dropped or replaced local song file ends reuse of the kept proof and re-verifies on-chain before restoring or refusing",
  { timeout: 240_000 },
  async (t) => {
    const { f } = await publishedClips(1);
    t.after(f.close);
    const { env } = f.application;
    const config = f.application.configuration();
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
        chainReads: f.chain.rpcMethods.length - start,
      };
    };

    const communityCold = await ask("/api/public/community");
    assert.equal(communityCold.status, 200);
    const post = (
      JSON.parse(communityCold.text) as {
        posts: Array<{ manifest: { postId: string }; audioUrl: string }>;
      }
    ).posts[0]!;
    const postId = post.manifest.postId;
    const audioPath = post.audioUrl;
    const audioStoreKey = `songaudio:${config.communityId}:${postId}`;

    const proofCold = await ask(`/api/public/posts/${postId}/proof`);
    const proofAudio = (
      JSON.parse(proofCold.text) as {
        post: { media: Array<{ role: string; uri: string; sha256: `0x${string}`; byteLength: number }> };
      }
    ).post.media.find((m) => m.role === "audio")!;
    const audioCacheKey = publicIpfsCacheKey(proofAudio.uri, proofAudio.sha256);

    // Warm R2 cache + #702 entry, then enable PUBLIC_RESULTS and warm #709 proof.
    const fullAudio = (await ask(audioPath)).bytes;
    assert.equal(fullAudio.byteLength, proofAudio.byteLength);
    assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);

    const store = new PublicResultStore({
      now: () => now,
      unreachable: chainUnreachable,
      places: { playback: 8, clips: 2, song: 8, songaudio: 8 },
    });
    env.PUBLIC_RESULTS = store;
    env.LIVE_WAIT_UNTIL = (work) => {
      refreshes.push(work);
    };

    assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);
    await Promise.all(refreshes);
    refreshes = [];
    // 0. Plays served from the kept #709 proof (warm GET range and 304) still count
    // after the final revalidation gate without awaiting D1 inline.
    const notBeforeKey = ipfsNotBeforeKey(config.communityId, proofAudio.uri, proofAudio.sha256);
    await forgetMediaNotBefore(f.application.db, notBeforeKey);
    const warm = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.deepEqual([warm.status, warm.chainReads], [206, 0]);
    assert.ok(store.peek(audioStoreKey), "kept proof is warm");
    const deadlineAfterGet =
      (await readMediaNotBefore(f.application.db, config.communityId)).dates.get(notBeforeKey) ?? 0;
    assert.ok(deadlineAfterGet >= now + MEDIA_CACHE_MIN_AGE_MS - 60_000, "warm GET range under #709 must update notBefore immediately");
    await Promise.all(refreshes);
    refreshes = [];

    await forgetMediaNotBefore(f.application.db, notBeforeKey);
    const cond304 = await ask(audioPath, { headers: { "if-none-match": `"${proofAudio.sha256}"` } });
    assert.deepEqual([cond304.status, cond304.chainReads], [304, 0]);
    const deadlineAfter304 =
      (await readMediaNotBefore(f.application.db, config.communityId)).dates.get(notBeforeKey) ?? 0;
    assert.ok(deadlineAfter304 >= now + MEDIA_CACHE_MIN_AGE_MS - 60_000, "warm 304 under #709 must update notBefore immediately");
    await Promise.all(refreshes);
    refreshes = [];

    // 1. Dropping a cached song via trimPublishedMediaCache ends ONLY local byte
    // verification (#702), leaving #709's kept proof intact; playback after drop
    // takes one fresh chain look before restoring the local copy and keeps the
    // fresh restoration proof so the next seek takes zero chain reads (B8).
    const futureNow = Date.now() + MEDIA_CACHE_MIN_AGE_MS + 60_000;
    await writeMediaCacheClock(f.application.db, config.communityId, futureNow, true);
    const dropOnce = () =>
      trimPublishedMediaCache({
        db: f.application.db,
        bucket: env.MEDIA,
        communityId: config.communityId,
        now: () => futureNow,
        posting: () => ({ config, publisher: web2Publisher }),
        pin: async () => Response.json({ storage: "held" }),
        transport: async (request) => {
          const range = request.headers.get("range");
          const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
          if (match) {
            const start = Number(match[1]);
            const end = Math.min(Number(match[2]), fullAudio.length - 1);
            return new Response(new Uint8Array(fullAudio.subarray(start, end + 1)), {
              status: 206,
              headers: {
                "content-range": `bytes ${start}-${end}/${fullAudio.length}`,
              },
            });
          }
          return new Response(fullAudio);
        },
        cacheLimitBytes: 0,
      });
    // Staging (priority 0) then cached song audio (priority 1).
    assert.equal(await dropOnce(), true);
    assert.equal(await dropOnce(), true);
    assert.equal(await env.MEDIA.head(audioCacheKey), null);
    assert.ok(
      store.peek(audioStoreKey),
      "dropping a cached file must end only local byte verification, not #709's kept proof",
    );

    // Playing while the kept proof is still warm must verify freshly on-chain
    // before writing back, and keep the fresh proof in store (B8).
    const restoredAfterTrim = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(restoredAfterTrim.status, 206);
    assert.ok(restoredAfterTrim.chainReads > 0, "dropped file restore must verify freshly on-chain");
    assert.ok(store.peek(audioStoreKey), "fresh restoration proof must be kept in store");
    await Promise.all(refreshes);
    refreshes = [];
    assert.ok(await env.MEDIA.head(audioCacheKey), "restored after fresh chain proof");
    const deadlineAfterRestore =
      (await readMediaNotBefore(f.application.db, config.communityId)).dates.get(notBeforeKey) ?? 0;
    assert.ok(deadlineAfterRestore > now, "cold restore must persist fresh notBefore");

    const nextSeekAfterTrim = await ask(audioPath, { headers: { range: "bytes=64-127" } });
    assert.deepEqual([nextSeekAfterTrim.status, nextSeekAfterTrim.chainReads], [206, 0]);
    assert.deepEqual(nextSeekAfterTrim.bytes, fullAudio.slice(64, 128));
    await Promise.all(refreshes);
    refreshes = [];

    // 2. Local operator withdrawal DURING cold restoration rolls back the write-back,
    // refuses with 404, retires the kept proof, and leaves neither R2 bytes nor a protection date.
    await env.MEDIA.delete(audioCacheKey);
    await forgetMediaNotBefore(f.application.db, notBeforeKey);
    const realMedia = env.MEDIA;
    let withdrewMidRestore = false;
    env.MEDIA = new Proxy(realMedia, {
      get(target, prop) {
        if (prop === "put") {
          return async (...args: Parameters<R2Bucket["put"]>) => {
            const result = await target.put(...args);
            if (!withdrewMidRestore && args[0] === audioCacheKey) {
              withdrewMidRestore = true;
              await f.application.db
                .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
                .bind(`publicSong:${config.communityId}:${postId}`, JSON.stringify({ withdrawnAt: now }))
                .run();
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const midWithdraw = await ask(audioPath, { headers: { range: "bytes=0-63" } });
      assert.equal(withdrewMidRestore, true, "cold restore attempted write-back before withdrawal check");
      assert.equal(midWithdraw.status, 404);
      assert.deepEqual(JSON.parse(midWithdraw.text), { error: "public_song_not_found" });
      assert.equal(store.peek(audioStoreKey), undefined, "mid-restore withdrawal must retire kept proof");
      assert.equal(await realMedia.head(audioCacheKey), null, "mid-restore withdrawal must delete written R2 object");
      assert.equal(
        (await readMediaNotBefore(f.application.db, config.communityId)).dates.get(notBeforeKey),
        undefined,
        "mid-restore withdrawal must not stamp notBefore",
      );
    } finally {
      env.MEDIA = realMedia;
      await f.application.db
        .prepare("DELETE FROM karaoke_state WHERE key=?")
        .bind(`publicSong:${config.communityId}:${postId}`)
        .run();
    }

    // Re-warm R2 + kept proof after clearing the withdrawal fixture.
    assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);
    await Promise.all(refreshes);
    refreshes = [];
    assert.ok(store.peek(audioStoreKey), "kept proof warm before replace check");

    // 3. Replacing the local R2 object with different bytes triggers one fresh
    // chain check inside the 15 s window, restores R2, and keeps the fresh proof
    // so the very next seek takes zero chain reads (B8).
    await env.MEDIA.put(audioCacheKey, new Uint8Array(fullAudio.byteLength).fill(0xee));
    const afterReplace = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(afterReplace.status, 206);
    assert.ok(afterReplace.chainReads > 0, "replaced local file must trigger fresh chain verification");
    assert.ok(store.peek(audioStoreKey), "fresh restoration proof must be kept in store");
    assert.deepEqual(afterReplace.bytes, fullAudio.slice(0, 64));
    assert.deepEqual(
      new Uint8Array(await (await env.MEDIA.get(audioCacheKey))!.arrayBuffer()),
      fullAudio,
    );

    const nextSeek = await ask(audioPath, { headers: { range: "bytes=64-127" } });
    assert.deepEqual([nextSeek.status, nextSeek.chainReads], [206, 0]);
    assert.deepEqual(nextSeek.bytes, fullAudio.slice(64, 128));

    // 4. With the kept restoration proof warm, drop the local file AND revoke
    // the publisher on-chain inside the 15 s window: must refuse 404 and write nothing back.
    await env.MEDIA.delete(audioCacheKey);
    const current = f.application.configuration();
    await f.chain.nextRevision({
      publisher: web2Other.address.toLowerCase() as typeof current.publisher,
      publisherRevocations: [
        {
          postsContract: current.postsContract,
          publisher: current.publisher,
          fromBlock: "0",
        },
      ],
    });

    const afterDrop = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(afterDrop.status, 404);
    assert.deepEqual(JSON.parse(afterDrop.text), { error: "public_song_not_found" });
    assert.ok(afterDrop.chainReads > 0, "dropped file must verify freshly on-chain");
    assert.equal(store.peek(audioStoreKey), undefined, "kept proof must be retired");
    assert.equal(await env.MEDIA.head(audioCacheKey), null, "revoked song must never be written back");
  },
);

async function postedV4Fixture(t: test.TestContext) {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId, intent } = await submit(f);
  const {
    community: { db },
    posts,
    configuration,
  } = app.f;
  const reads = app.ports.publicReads!;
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
  await db
    .prepare(
      "UPDATE publication_catalog_obligations SET state='complete',promotion_receipt_json='{\"txHash\":\"0x1\"}' WHERE job_id=?",
    )
    .bind(jobId)
    .run();
  await db
    .prepare("UPDATE publication_jobs SET phase='published' WHERE job_id=?")
    .bind(jobId)
    .run();
  return { db, configuration, reads, jobId, intent };
}

test(
  "provisional configuration reads never latch a higher revision ahead of settled fallback",
  { timeout: 60_000 },
  async (t) => {
    const { db, configuration, reads, intent } = await postedV4Fixture(t);
    let now = 10_000;
    const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
    const rev1 = configuration;
    const rev2 = { ...configuration, configurationRevision: configuration.configurationRevision + 1 };

    const provReads = {
      ...reads,
      configurationHistory: async () => [rev1, rev2],
      configurationProvisional: async () => true,
    };
    const provConfig = await publicConfiguration({
      store,
      communityId: rev1.communityId,
      configuration: async () => rev2,
      reads: provReads,
      background: () => {},
    });
    assert.equal(provConfig.configurationRevision, rev2.configurationRevision);
    assert.equal(store.peek(`configuration:${rev1.communityId}`), undefined);

    const provAudio = await publicSongAudio(
      {
        store,
        db,
        communityId: rev1.communityId,
        configuration: async () => rev2,
        reads: provReads,
        background: () => {},
      },
      intent.postId,
    );
    assert.equal(provAudio.config.configurationRevision, rev2.configurationRevision);
    await provAudio.revalidate();
    assert.equal(store.peek(`songaudio:${rev1.communityId}:${intent.postId}`), undefined);

    // Settled rev 1 after provisional rev 2 must succeed, advance authorityGeneration,
    // fence the held provisional handle, and cache settled rev 1.
    const authGenBeforeSettle = authorityGeneration(store, rev1.communityId);
    const settledReads = { ...reads, configurationProvisional: async () => false };
    const settledConfig = await publicConfiguration({
      store,
      communityId: rev1.communityId,
      configuration: async () => rev1,
      reads: settledReads,
      background: () => {},
    });
    assert.equal(settledConfig.configurationRevision, rev1.configurationRevision);
    assert.ok(authorityGeneration(store, rev1.communityId) > authGenBeforeSettle);
    await assert.rejects(
      () => provAudio.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );
    assert.ok(store.peek(`configuration:${rev1.communityId}`));

    const settledAudio = await publicSongAudio(
      {
        store,
        db,
        communityId: rev1.communityId,
        configuration: async () => rev1,
        reads: settledReads,
        background: () => {},
      },
      intent.postId,
    );
    assert.equal(settledAudio.config.configurationRevision, rev1.configurationRevision);
    await settledAudio.revalidate();
    assert.ok(store.peek(`songaudio:${rev1.communityId}:${intent.postId}`));
  },
);

test(
  "backward clock step does not block same-revision recovery while revalidation fails closed",
  { timeout: 60_000 },
  async (t) => {
    const { db, configuration, reads, intent } = await postedV4Fixture(t);
    let now = 100_000;
    const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });

    const proved = await publicSongAudio(
      {
        store,
        db,
        communityId: configuration.communityId,
        configuration: async () => configuration,
        reads,
        background: () => {},
      },
      intent.postId,
    );
    await proved.revalidate();

    retireCommunity(store, configuration.communityId, now);
    const genAfterRefusal = authorityGeneration(store, configuration.communityId);

    // Clock steps backwards by 5 minutes: earlier handle must fail closed on negative age,
    // while a fresh same-revision observation must still be accepted to recover authority.
    now -= 300_000;
    await assert.rejects(
      () => proved.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );
    const recovered = observeConfiguration(store, configuration, now, genAfterRefusal);
    assert.equal(recovered.accepted, true);
    assert.ok(recovered.generation > genAfterRefusal);
  },
);

test(
  "generation-only invalidation returns retryable 503 while confirmed refusal returns 404",
  { timeout: 60_000 },
  async (t) => {
    const { db, configuration, reads, intent } = await postedV4Fixture(t);
    let now = 50_000;
    const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });

    const first = await publicSongAudio(
      {
        store,
        db,
        communityId: configuration.communityId,
        configuration: async () => configuration,
        reads,
        background: () => {},
      },
      intent.postId,
    );
    invalidateSongAudio(store, configuration.communityId, intent.postId);
    assert.equal(songAudioRefused(store, configuration.communityId, intent.postId), false);
    assert.equal(store.peek(`songaudio:${configuration.communityId}:${intent.postId}`), undefined);
    await assert.rejects(
      () => first.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );

    const second = await publicSongAudio(
      {
        store,
        db,
        communityId: configuration.communityId,
        configuration: async () => configuration,
        reads,
        background: () => {},
      },
      intent.postId,
    );
    retireSongAudio(store, configuration.communityId, intent.postId, now);
    assert.equal(songAudioRefused(store, configuration.communityId, intent.postId), true);
    await assert.rejects(
      () => second.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 404 && err.code === "public_song_not_found",
    );
  },
);

test(
  "chain outage during 15 s background refresh keeps song audio proof up to 90 s while missing receipt and decode errors still evict",
  { timeout: 60_000 },
  async (t) => {
    const { db, configuration, reads, intent } = await postedV4Fixture(t);
    let now = 200_000;
    const key = `songaudio:${configuration.communityId}:${intent.postId}`;
    const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
    let refreshes: Promise<unknown>[] = [];
    const flushRefreshes = async () => {
      const pending = refreshes;
      refreshes = [];
      await Promise.all(pending);
    };

    let configError: Error | undefined;
    let receiptError: Error | undefined;
    let corruptReceiptTopics = false;
    let configCalls = 0;
    let receiptCalls = 0;
    const controlledReads = {
      ...reads,
      client: new Proxy(reads.client, {
        get(target, prop, receiver) {
          if (prop === "getTransactionReceipt") {
            const orig = Reflect.get(target, prop, receiver) as (...args: unknown[]) => Promise<{
              logs?: Array<Record<string, unknown>>;
              [key: string]: unknown;
            }>;
            return async (...args: unknown[]) => {
              receiptCalls++;
              if (receiptError) throw receiptError;
              const receipt = await orig.apply(target, args);
              if (corruptReceiptTopics && receipt && Array.isArray(receipt.logs)) {
                return {
                  ...receipt,
                  logs: receipt.logs.map((log) => ({ ...log, topics: [] })),
                };
              }
              return receipt;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    const input = {
      store,
      db,
      communityId: configuration.communityId,
      configuration: async () => {
        configCalls++;
        if (configError) throw configError;
        return configuration;
      },
      reads: controlledReads,
      attempt: () => ({
        configuration: async () => {
          configCalls++;
          if (configError) throw configError;
          return configuration;
        },
        reads: controlledReads,
      }),
      background: (work: Promise<unknown>) => {
        refreshes.push(work);
      },
    };

    const initial = await publicSongAudio(input, intent.postId);
    await initial.revalidate();
    assert.ok(store.peek(key));

    // t = 16 s: community_authority_unavailable keeps the cached proof.
    configError = new CommunityError("community_authority_unavailable", 503);
    now += PUBLIC_RESULT_FRESH_MS + 1_000;
    const calls16 = configCalls;
    await (await publicSongAudio(input, intent.postId)).revalidate();
    await flushRefreshes();
    assert.ok(configCalls > calls16);
    assert.ok(store.peek(key));

    // t = 35 s: unmatched workerd disconnect on configuration() keeps the cached proof.
    configError = new Error("Network connection lost.");
    now += 19_000;
    const calls35 = configCalls;
    await (await publicSongAudio(input, intent.postId)).revalidate();
    await flushRefreshes();
    assert.ok(configCalls > calls35);
    assert.ok(store.peek(key));

    // t = 55 s: masked workerd disconnect on getTransactionReceipt keeps the cached proof.
    configError = undefined;
    receiptError = new Error("Network connection lost.");
    now += 20_000;
    const receipts55 = receiptCalls;
    await (await publicSongAudio(input, intent.postId)).revalidate();
    await flushRefreshes();
    assert.ok(receiptCalls > receipts55);
    assert.ok(store.peek(key));

    // t = 89 s: still served up to 90 s.
    now = 200_000 + PUBLIC_RESULT_MAX_MS - 1_000;
    await (await publicSongAudio(input, intent.postId)).revalidate();
    await flushRefreshes();

    // t = 91 s: past 90 s hard-stops and cold request reports original 503 error.
    configError = new CommunityError("community_authority_unavailable", 503);
    receiptError = undefined;
    now = 200_000 + PUBLIC_RESULT_MAX_MS + 1_000;
    await assert.rejects(
      () => publicSongAudio(input, intent.postId),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "community_authority_unavailable",
    );

    // Contrast 1: real missing receipt (TransactionReceiptNotFoundError) must evict.
    configError = undefined;
    now = 400_000;
    const warm1 = await publicSongAudio(input, intent.postId);
    await warm1.revalidate();
    receiptError = Object.assign(new Error("Receipt not found"), { name: "TransactionReceiptNotFoundError" });
    now += PUBLIC_RESULT_FRESH_MS + 1_000;
    await (await publicSongAudio(input, intent.postId)).revalidate();
    await flushRefreshes();
    assert.equal(store.peek(key), undefined, "TransactionReceiptNotFoundError must evict kept proof");
    await assert.rejects(
      () => warm1.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );

    // Contrast 2: local decode error on empty receipt topics (RPC succeeded) must evict.
    receiptError = undefined;
    now = 500_000;
    const warm2 = await publicSongAudio(input, intent.postId);
    await warm2.revalidate();
    corruptReceiptTopics = true;
    now += PUBLIC_RESULT_FRESH_MS + 1_000;
    await (await publicSongAudio(input, intent.postId)).revalidate();
    await flushRefreshes();
    assert.equal(store.peek(key), undefined, "empty receipt topics decode failure must evict kept proof");
    await assert.rejects(
      () => warm2.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );
  },
);

test(
  "B8: concurrent and staggered missing-file repairs share one proof, resist detached 15 s refresh and old drop(), and fast-404 on refusal",
  { timeout: 30_000 },
  async (t) => {
    const { db, configuration, reads, intent } = await postedV4Fixture(t);
    let now = 300_000;
    const key = `songaudio:${configuration.communityId}:${intent.postId}`;
    const store = new PublicResultStore({
      now: () => now,
      unreachable: chainUnreachable,
      wait: () => new Promise((resolve) => setTimeout(resolve, 2)),
    });
    let refreshes: Promise<unknown>[] = [];
    const flushRefreshes = async () => {
      const pending = refreshes;
      refreshes = [];
      await Promise.all(pending);
    };

    const revokedConfig = {
      ...configuration,
      configurationRevision: configuration.configurationRevision + 1,
      publisherRevocations: [
        {
          postsContract: configuration.postsContract,
          publisher: configuration.publisher,
          fromBlock: "0",
        },
      ],
    };
    let revoked = false;
    let configCalls = 0;
    let receiptCalls = 0;
    let nextConfigHook: (() => Promise<void>) | undefined;
    let nextReceiptHook:
      | ((orig: () => Promise<Record<string, unknown>>) => Promise<unknown>)
      | undefined;
    const activeReleases: Array<() => void> = [];

    const gatedReads = {
      ...reads,
      configurationHistory: async () =>
        revoked ? [configuration, revokedConfig] : [configuration],
      client: new Proxy(reads.client, {
        get(target, prop, receiver) {
          if (prop === "getTransactionReceipt") {
            const orig = Reflect.get(target, prop, receiver) as (
              ...args: unknown[]
            ) => Promise<Record<string, unknown>>;
            return async (...args: unknown[]) => {
              receiptCalls++;
              const hook = nextReceiptHook;
              nextReceiptHook = undefined;
              if (hook) return hook(() => orig.apply(target, args));
              return orig.apply(target, args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    const readConfig = async () => {
      configCalls++;
      const hook = nextConfigHook;
      nextConfigHook = undefined;
      if (hook) await hook();
      return revoked ? revokedConfig : configuration;
    };
    const input = {
      store,
      db,
      communityId: configuration.communityId,
      configuration: readConfig,
      reads: gatedReads,
      attempt: () => ({ configuration: readConfig, reads: gatedReads }),
      background: (work: Promise<unknown>) => {
        refreshes.push(work);
      },
    };

    try {
      const observed = observeProvedReceipts(reads);
      const feedRecords = await publicSongs(
        db,
        configuration,
        observed.reads,
        intent.postId,
        undefined,
        "posted",
      );

      // 1. Concurrent warm listener, staggered cold listener, AND warm-entry
      // listener paused in verifyLocalAudioSong (hitting the post-await drop
      // branch when held ages out) share ONE chain check; delayed keepAudioSongs
      // is skipped; joined listeners omit verifyFresh so gated R2 writeback does
      // not repeat RPCs.
      await publicSongAudio(input, intent.postId);
      const listenerA = await publicSongAudio(input, intent.postId);
      const listenerWarmB = await publicSongAudio(input, intent.postId);
      assert.ok(listenerA.verifyFresh && listenerWarmB.verifyFresh);

      now += PUBLIC_RESULT_MAX_MS - 1_000;
      const dbBox1 = { DB: db };
      const b1InD1 = Promise.withResolvers<void>();
      const b1ResumeD1 = Promise.withResolvers<void>();
      activeReleases.push(() => b1ResumeD1.resolve());
      let restoreDb1: (() => void) | undefined = interceptPrimaryBatches(dbBox1, async (sqls, run) => {
        if (restoreDb1 && sqls.some((s) => s.includes("public_post_revisions"))) {
          restoreDb1?.();
          restoreDb1 = undefined;
          b1InD1.resolve();
          await b1ResumeD1.promise;
        }
        return run();
      });
      const overlappedB = publicSongAudio({ ...input, db: dbBox1.DB }, intent.postId);
      await Promise.race([
        b1InD1.promise,
        overlappedB.then(() => {
          throw new Error("overlappedB settled before pausing in verifyLocalAudioSong");
        }),
      ]);

      // Age held past 90 s so overlappedB enters the post-await drop branch when resumed.
      now += 2_000;
      const callsBefore = receiptCalls;
      const receiptEntered = Promise.withResolvers<void>();
      const receiptRelease = Promise.withResolvers<void>();
      activeReleases.push(() => receiptRelease.resolve());
      nextReceiptHook = async (orig) => {
        receiptEntered.resolve();
        await receiptRelease.promise;
        return orig();
      };
      const restoreA = listenerA.verifyFresh();
      await Promise.race([
        receiptEntered.promise,
        restoreA.then(() => {
          throw new Error("restoreA settled before entering getTransactionReceipt");
        }),
      ]);
      b1ResumeD1.resolve();
      const restoreWarmB = listenerWarmB.verifyFresh();
      const staggeredB = publicSongAudio(input, intent.postId);
      await keepAudioSongs(
        store,
        db,
        configuration,
        feedRecords,
        now,
        authorityGeneration(store, configuration.communityId),
        observed.receipts,
        snapshotSongGenerations(store, configuration.communityId),
      );
      assert.equal(store.peek(key), undefined, "delayed feed prewarm must skip active repair");
      await new Promise((resolve) => setTimeout(resolve, 10));
      receiptRelease.resolve();

      const [freshA, freshWarmB, freshStaggeredB, freshOverlappedB] = await Promise.all([
        restoreA,
        restoreWarmB,
        staggeredB,
        overlappedB,
      ]);
      await flushRefreshes();
      await freshA.revalidate();
      await freshWarmB.revalidate();
      await freshStaggeredB.revalidate();
      await freshOverlappedB.revalidate();
      assert.equal(
        freshStaggeredB.verifyFresh,
        undefined,
        "staggered listener joining active repair must not re-drop and repeat RPCs before writeback",
      );
      assert.equal(
        freshOverlappedB.verifyFresh,
        undefined,
        "warm-entry listener resuming mid-repair must join without verifyFresh or detaching repair",
      );
      assert.equal(
        receiptCalls - callsBefore,
        1,
        "concurrent warm, staggered, and D1-overlapped listeners must share one fresh chain check",
      );
      assert.ok(store.peek(key), "restored fresh proof must remain kept in store");

      const callsBeforeSeek = receiptCalls;
      await (await publicSongAudio(input, intent.postId)).revalidate();
      assert.equal(receiptCalls, callsBeforeSeek, "next seek after repair must take zero chain reads");

      // 2. Third listener arriving AFTER proof completed (before R2 writeback)
      // must still verify freshly, keep its proof, and leave freshA valid.
      const listenerC = await publicSongAudio(input, intent.postId);
      assert.ok(listenerC.verifyFresh);
      const callsBeforeC = receiptCalls;
      const freshC = await listenerC.verifyFresh();
      await freshC.revalidate();
      await freshA.revalidate();
      assert.equal(receiptCalls - callsBeforeC, 1, "post-proof pre-writeback arrival must verify freshly");
      assert.ok(store.peek(key));
      const callsAfterC = receiptCalls;
      await (await publicSongAudio(input, intent.postId)).revalidate();
      assert.equal(receiptCalls, callsAfterC);

      // 3. Detached 15 s pre-miss background refresh throwing a late local decode
      // error must NOT invalidate a newer successful repair or its writeback.
      const beforeRefresh = store.peek(key);
      const oldShortStream = await publicSongAudio(input, intent.postId);
      assert.ok(oldShortStream.drop && oldShortStream.verifyFresh);
      now += PUBLIC_RESULT_FRESH_MS + 1_000;
      const bgEntered = Promise.withResolvers<void>();
      const bgRelease = Promise.withResolvers<void>();
      activeReleases.push(() => bgRelease.resolve());
      nextReceiptHook = async (orig) => {
        const real = await orig();
        bgEntered.resolve();
        await bgRelease.promise;
        return {
          ...real,
          logs: Array.isArray(real.logs)
            ? real.logs.map((log: Record<string, unknown>) => ({ ...log, topics: [] }))
            : [],
        };
      };
      await (await publicSongAudio(input, intent.postId)).revalidate();
      await Promise.race([
        bgEntered.promise,
        Promise.all(refreshes).then(() => {
          throw new Error("background refresh settled before pausing at receipt");
        }),
      ]);
      // Repair drops the old entry (detaching the 15 s refresh) and proves cleanly.
      const repaired = await oldShortStream.verifyFresh();
      const repairedEntry = store.peek(key);
      assert.ok(repairedEntry && repairedEntry !== beforeRefresh);
      // Release the detached pre-miss refresh with corrupted receipt topics.
      bgRelease.resolve();
      await flushRefreshes();
      assert.equal(
        store.peek(key),
        repairedEntry,
        "detached pre-miss refresh decode failure must not evict successful repair",
      );
      await repaired.revalidate();

      // 4. Old short stream calling drop() must NOT drop the newer repaired proof,
      // while drop() on the current handle does drop it.
      oldShortStream.drop();
      assert.equal(store.peek(key), repairedEntry, "old handle drop() must not drop a newer proof");
      const currentHandle = await publicSongAudio(input, intent.postId);
      currentHandle.drop!();
      assert.equal(store.peek(key), undefined, "current handle drop() must drop its own proof");
      await publicSongAudio(input, intent.postId);

      // 5. Same-ms pre-miss feed replacement (proofB !== proofA, verifiedAt === now)
      // + staggered listener entering during revoked repair: drops proofB, both
      // reject 404 with ONE chain check, and pre-writeback freshC.revalidate() fails 404.
      const proofA = store.peek(key);
      const listenerPre = await publicSongAudio(input, intent.postId);
      assert.ok(listenerPre.verifyFresh);
      await keepAudioSongs(
        store,
        db,
        configuration,
        feedRecords,
        now,
        authorityGeneration(store, configuration.communityId),
        observed.receipts,
        snapshotSongGenerations(store, configuration.communityId),
      );
      const proofB = store.peek(key);
      assert.ok(proofB && proofB !== proofA, "feed prewarm replaced kept entry at same timestamp");

      revoked = true;
      const dbBox5 = { DB: db };
      const b5InD1 = Promise.withResolvers<void>();
      const b5ResumeD1 = Promise.withResolvers<void>();
      activeReleases.push(() => b5ResumeD1.resolve());
      let restoreDb5: (() => void) | undefined = interceptPrimaryBatches(dbBox5, async (sqls, run) => {
        if (restoreDb5 && sqls.some((s) => s.includes("public_post_revisions"))) {
          restoreDb5?.();
          restoreDb5 = undefined;
          b5InD1.resolve();
          await b5ResumeD1.promise;
        }
        return run();
      });
      const revOverlappedB = publicSongAudio({ ...input, db: dbBox5.DB }, intent.postId);
      await Promise.race([
        b5InD1.promise,
        revOverlappedB.then(
          () => {
            throw new Error("revOverlappedB resolved before pausing in verifyLocalAudioSong");
          },
          (err) => {
            throw err;
          },
        ),
      ]);

      const revEntered = Promise.withResolvers<void>();
      const revRelease = Promise.withResolvers<void>();
      activeReleases.push(() => revRelease.resolve());
      const configsBeforeRev = configCalls;
      nextConfigHook = async () => {
        revEntered.resolve();
        await revRelease.promise;
      };
      const revA = listenerPre.verifyFresh();
      await Promise.race([
        revEntered.promise,
        revA.then(
          () => {
            throw new Error("revA resolved unexpectedly");
          },
          (err) => {
            throw err;
          },
        ),
      ]);
      b5ResumeD1.resolve();
      const is404 = (err: unknown) =>
        err instanceof CommunityError && err.status === 404 && err.code === "public_song_not_found";
      const revStaggeredB = publicSongAudio(input, intent.postId);
      const revRejections = Promise.all([
        assert.rejects(() => revA, is404),
        assert.rejects(() => revOverlappedB, is404),
        assert.rejects(() => revStaggeredB, is404),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      revRelease.resolve();
      await revRejections;
      assert.equal(
        configCalls - configsBeforeRev,
        1,
        "staggered and D1-overlapped listeners during revoked repair must fast-404 with zero second RPC",
      );
      assert.equal(store.peek(key), undefined, "revoked repair must retire kept proof");
      await assert.rejects(
        () => freshC.revalidate(),
        (err: unknown) => err instanceof CommunityError && err.status === 404 && err.code === "public_song_not_found",
      );
    } finally {
      for (const release of activeReleases) release();
      await flushRefreshes();
    }
  },
);
