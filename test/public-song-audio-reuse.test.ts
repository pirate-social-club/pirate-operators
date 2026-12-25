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
  trackKnownSongAudio,
} from "../services/public-result-local.ts";
import { publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import {
  PUBLIC_RESULT_FRESH_MS,
  PUBLIC_RESULT_MAX_MS,
  PublicResultStore,
} from "../services/public-result-store.ts";
import { publicSongAudio } from "../services/public-song-audio.ts";
import { publicConfiguration } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";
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
  return { db, configuration, reads, jobId, intent };
}

test("provisional configuration reads never latch a higher revision ahead of settled fallback", async (t) => {
  const { db, configuration, reads, jobId, intent } = await postedV4Fixture(t);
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

  let now = 10_000;
  const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const rev1 = configuration;
  const rev2 = { ...configuration, configurationRevision: configuration.configurationRevision + 1 };

  // 1. Provisional rev 2 on `latest` before `safe` must succeed live without
  // caching or latching state.revision = rev2.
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

  // 1b. A provisional proof waiting on R2 must stop if a live route retires its song.
  const liveRefusalStore = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const heldAcrossRefusal = await publicSongAudio(
    {
      store: liveRefusalStore,
      db,
      communityId: rev1.communityId,
      configuration: async () => rev2,
      reads: provReads,
      background: () => {},
    },
    intent.postId,
  );
  const songGenBefore = songAudioGeneration(liveRefusalStore, rev1.communityId, intent.postId);
  retireSongAudio(liveRefusalStore, rev1.communityId, intent.postId, now);
  assert.ok(
    songAudioGeneration(liveRefusalStore, rev1.communityId, intent.postId) > songGenBefore,
    "retireSongAudio must not no-op on a tracked provisional song proof",
  );
  await assert.rejects(
    () => heldAcrossRefusal.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 404 && err.code === "public_song_not_found",
  );

  // 2. Reorg drops provisional rev 2 and falls back to settled rev 1: must NOT
  // reject rev 1 < rev 2 with 503 public_audio_proof_expired, AND landing the
  // first settled config must fence any provisional rev 2 proof waiting on R2.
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
  assert.ok(
    authorityGeneration(store, rev1.communityId) > authGenBeforeSettle,
    "first settled configuration must advance authorityGeneration past earlier provisional proofs",
  );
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

  // 3. Settled rev 1 -> provisional rev 2 held -> same settled rev 1 repeats:
  // settledEpoch fences the delayed provisional handle without disturbing settled rev 1.
  const repeatStore = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const initialSettled = await publicSongAudio(
    {
      store: repeatStore,
      db,
      communityId: rev1.communityId,
      configuration: async () => rev1,
      reads: settledReads,
      background: () => {},
    },
    intent.postId,
  );
  // Drop cached song entry so provisional read runs live while settled rev 1 remains canonical.
  repeatStore.drop(`songaudio:${rev1.communityId}:${intent.postId}`);
  const provAfterSettled = await publicSongAudio(
    {
      store: repeatStore,
      db,
      communityId: rev1.communityId,
      configuration: async () => rev2,
      reads: provReads,
      background: () => {},
    },
    intent.postId,
  );
  // Fresh settled rev 1 observation (same canonical config, unchanged authorityGeneration)
  // still bumps settledEpoch and fences provAfterSettled while initialSettled stays valid.
  await publicConfiguration({
    store: repeatStore,
    communityId: rev1.communityId,
    configuration: async () => rev1,
    reads: settledReads,
    renew: true,
    background: () => {},
  });
  await assert.rejects(
    () => provAfterSettled.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );
  await initialSettled.revalidate();

  // 4. Evicting an uncached provisional handle from knownSongs via 1,024 other
  // songs fails closed with 503, and even if retireSongAudio returns early on
  // the evicted ID and a newer provisional proof re-inserts the same ID, the
  // old handle still gets 503 while the new handle succeeds (no ABA revival).
  const evictStore = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const provBeforeEvict = await publicSongAudio(
    {
      store: evictStore,
      db,
      communityId: rev1.communityId,
      configuration: async () => rev2,
      reads: provReads,
      background: () => {},
    },
    intent.postId,
  );
  for (let i = 0; i < 1_024; i++) {
    trackKnownSongAudio(evictStore, rev1.communityId, `0x${(i + 1).toString(16).padStart(64, "0")}`);
  }
  await assert.rejects(
    () => provBeforeEvict.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );
  retireSongAudio(evictStore, rev1.communityId, intent.postId, now);
  const provAfterReinsert = await publicSongAudio(
    {
      store: evictStore,
      db,
      communityId: rev1.communityId,
      configuration: async () => rev2,
      reads: provReads,
      background: () => {},
    },
    intent.postId,
  );
  await assert.rejects(
    () => provBeforeEvict.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );
  await provAfterReinsert.revalidate();
});

test("NTP backward clock step after retireCommunity does not reject fresh same-revision reads", () => {
  let now = 100_000;
  const store = new PublicResultStore({ now: () => now, unreachable: () => false });
  const communityId = `0x${"22".repeat(32)}` as `0x${string}`;
  const config = {
    schema: "pirate.community-config/4",
    communityId,
    configurationRevision: 1,
    chainId: 6343,
    postsContract: `0x${"33".repeat(20)}`,
    publisher: `0x${"44".repeat(20)}`,
    controller: `0x${"55".repeat(20)}`,
    app: { origin: "https://example.test" },
  } as unknown as Parameters<typeof observeConfiguration>[1];

  assert.equal(observeConfiguration(store, config, now).accepted, true);
  retireCommunity(store, communityId, now);
  const genAfterRetire = authorityGeneration(store, communityId);

  // Under normal forward time, a read started before the retirement is still rejected.
  now = 105_000;
  assert.equal(
    observeConfiguration(store, config, 99_000, genAfterRetire).accepted,
    false,
  );

  // Backward NTP clock step (state.observedAt 100_000 > now 95_000): fresh read
  // at current time must be accepted instead of returning 503 for the step window.
  now = 95_000;
  assert.equal(
    observeConfiguration(store, config, now, genAfterRetire).accepted,
    true,
  );
});

test("generation-only invalidation on revision change or transient 503 returns 503 (not 404) to racing warm revalidations", async (t) => {
  const { db, configuration, reads, intent } = await postedV4Fixture(t);

  let now = 50_000;
  const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const input = {
    store,
    db,
    communityId: configuration.communityId,
    configuration: async () => configuration,
    reads,
    background: () => {},
  };

  // Seed a warm proof and capture two concurrent revalidation handles.
  const warmA = await publicSongAudio(input, intent.postId);
  const warmB = await publicSongAudio(input, intent.postId);

  // Case 1: Revision/block-hash update in D1 triggers generation-only invalidation
  // (503 public_audio_proof_expired) on warmA AND leaves warmB with 503 (not 404).
  const saved = (await db
    .prepare("SELECT block_hash FROM public_post_revisions WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1")
    .bind(configuration.communityId, intent.postId)
    .first<{ block_hash: string }>())!;
  try {
    await db
      .prepare("UPDATE public_post_revisions SET block_hash=? WHERE community_id=? AND post_id=?")
      .bind(`0x${"ee".repeat(32)}`, configuration.communityId, intent.postId)
      .run();
    await assert.rejects(
      () => warmA.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );
    assert.equal(songAudioRefused(store, configuration.communityId, intent.postId), false);
    await assert.rejects(
      () => warmB.revalidate(),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
    );
  } finally {
    await db
      .prepare("UPDATE public_post_revisions SET block_hash=? WHERE community_id=? AND post_id=?")
      .bind(saved.block_hash, configuration.communityId, intent.postId)
      .run();
  }

  // Case 2: Non-404 non-allowlisted 503 in prove() (e.g. public_post_state_changed)
  // uses invalidateSongAudio (not retireSongAudio), so a racing warm revalidate
  // receives 503 public_audio_proof_expired instead of 404 public_song_not_found.
  const warmC = await publicSongAudio(input, intent.postId);
  store.drop(`songaudio:${configuration.communityId}:${intent.postId}`);
  const failingReads = {
    ...reads,
    client: new Proxy(reads.client, {
      get(target, prop, receiver) {
        if (prop === "getTransactionReceipt" || prop === "getBlock") {
          return async () => {
            throw new CommunityError("public_post_state_changed", 503);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
  await assert.rejects(
    () =>
      publicSongAudio(
        {
          ...input,
          reads: failingReads,
        },
        intent.postId,
      ),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_post_state_changed",
  );
  assert.equal(songAudioRefused(store, configuration.communityId, intent.postId), false);
  await assert.rejects(
    () => warmC.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Sanity check: confirmed withdrawal/retire still sets refusedSongs and returns 404.
  const warmD = await publicSongAudio(input, intent.postId);
  invalidateSongAudio(store, configuration.communityId, intent.postId);
  assert.equal(songAudioRefused(store, configuration.communityId, intent.postId), false);
  retireSongAudio(store, configuration.communityId, intent.postId, now);
  assert.equal(songAudioRefused(store, configuration.communityId, intent.postId), true);
  await assert.rejects(
    () => warmD.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 404 && err.code === "public_song_not_found",
  );
});

test("chain outage refresh past 15 s retains kept song proof up to 90 s across authority_unavailable and unmatched workerd disconnects, while missing receipts still evict", async (t) => {
  const { db, configuration, reads, intent } = await postedV4Fixture(t);
  let now = 200_000;
  const refreshes: Promise<unknown>[] = [];
  const flushRefreshes = async () => {
    const batch = refreshes.splice(0);
    await Promise.allSettled(batch);
  };
  const store = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const key = `songaudio:${configuration.communityId}:${intent.postId}`;

  let configError: Error | undefined;
  let receiptError: Error | undefined;
  let receiptDeferred: PromiseWithResolvers<never> | undefined;
  let getPostError: Error | undefined;
  let corruptReceiptTopics = false;
  let configCalls = 0;
  let receiptCalls = 0;
  let getPostFaults = 0;
  const controlledReads = {
    ...reads,
    client: new Proxy(reads.client, {
      get(target, prop, receiver) {
        if (prop === "readContract") {
          const orig = Reflect.get(target, prop, receiver) as (...args: unknown[]) => Promise<unknown>;
          return async (...args: unknown[]) => {
            const params = args[0] as { functionName?: string } | undefined;
            if (getPostError && params?.functionName === "getPost") {
              getPostFaults++;
              throw getPostError;
            }
            return orig.apply(target, args);
          };
        }
        if (prop === "getTransactionReceipt") {
          const orig = Reflect.get(target, prop, receiver) as (...args: unknown[]) => Promise<{
            logs?: Array<Record<string, unknown>>;
            [key: string]: unknown;
          }>;
          return async (...args: unknown[]) => {
            receiptCalls++;
            if (receiptDeferred) return receiptDeferred.promise;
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
    background: (work: Promise<unknown>) => {
      refreshes.push(work);
    },
  };

  // t = 0: prove and cache song proof.
  const initial = await publicSongAudio(input, intent.postId);
  await initial.revalidate();
  assert.ok(store.peek(key));

  // t = 16 s: background refresh fails with community_authority_unavailable (stale safe block).
  configError = new CommunityError("community_authority_unavailable", 503);
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  const callsBefore16 = configCalls;
  const hitAt16 = await publicSongAudio(input, intent.postId);
  await hitAt16.revalidate();
  assert.ok(refreshes.length > 0, "refresh must start once age >= 15 s");
  await flushRefreshes();
  assert.ok(configCalls > callsBefore16, "16 s refresh must invoke configuration()");
  assert.ok(store.peek(key), "community_authority_unavailable at 16 s must NOT evict kept proof");

  // t = 35 s: second request after failed refresh STILL serves kept proof; next refresh fails
  // with an unmatched workerd disconnect ("Network connection lost.") from configuration().
  configError = new Error("Network connection lost.");
  now += 19_000;
  const callsBefore35 = configCalls;
  const hitAt35 = await publicSongAudio(input, intent.postId);
  await hitAt35.revalidate();
  await flushRefreshes();
  assert.ok(configCalls > callsBefore35, "35 s refresh must invoke configuration()");
  assert.ok(store.peek(key), "unmatched workerd disconnect from configuration() must NOT evict kept proof");

  // t = 55 s: configuration succeeds, but getTransactionReceipt throws workerd "Network connection lost."
  // (masked by post-index as public_post_provenance_unavailable). Proof must stay retained until 90 s.
  configError = undefined;
  receiptError = new Error("Network connection lost.");
  now += 20_000;
  const receiptsBefore55 = receiptCalls;
  const hitAt55 = await publicSongAudio(input, intent.postId);
  await hitAt55.revalidate();
  await flushRefreshes();
  assert.ok(receiptCalls > receiptsBefore55, "55 s refresh must reach getTransactionReceipt");
  assert.ok(store.peek(key), "masked workerd receipt disconnect must NOT evict kept proof");

  // t = 89 s (<= 90 s): still served cleanly!
  now = 200_000 + PUBLIC_RESULT_MAX_MS - 1_000;
  const hitAt89 = await publicSongAudio(input, intent.postId);
  await hitAt89.revalidate();
  await flushRefreshes();

  // t = 91 s (> 90 s): hard-stops and cold caller sees unwrapped original error.
  configError = new CommunityError("community_authority_unavailable", 503);
  receiptError = undefined;
  now = 200_000 + PUBLIC_RESULT_MAX_MS + 1_000;
  await assert.rejects(
    () => publicSongAudio(input, intent.postId),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "community_authority_unavailable",
  );

  // Contrast 1: a real missing receipt (TransactionReceiptNotFoundError) from a
  // healthy chain during a 16 s refresh MUST evict the kept proof AND fence an
  // already-copied proof handle waiting on R2 with 503 public_audio_proof_expired.
  configError = undefined;
  receiptError = undefined;
  corruptReceiptTopics = false;
  const fresh = await publicSongAudio(input, intent.postId);
  await fresh.revalidate();
  assert.ok(store.peek(key));
  receiptError = Object.assign(new Error("Transaction receipt could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.equal(store.peek(key), undefined, "TransactionReceiptNotFoundError must still evict kept proof");
  await assert.rejects(
    () => fresh.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Contrast 2: a successful receipt whose log has empty topics throws locally
  // during event decoding (NOT an RPC transport outage); it must NOT be treated
  // as ChainUnreachable, must evict the kept proof, and must fence in-flight revalidate().
  receiptError = undefined;
  corruptReceiptTopics = false;
  const beforeCorrupt = await publicSongAudio(input, intent.postId);
  await beforeCorrupt.revalidate();
  assert.ok(store.peek(key));
  corruptReceiptTopics = true;
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  const receiptsBeforeCorrupt = receiptCalls;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.ok(receiptCalls > receiptsBeforeCorrupt, "corrupt-topics refresh must reach getTransactionReceipt");
  assert.equal(store.peek(key), undefined, "invalid receipt event topics must evict kept proof (not count as outage)");
  await assert.rejects(
    () => beforeCorrupt.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Contrast 3 (simultaneous): readContract(getPost) rejects with an outage ("Network connection lost.")
  // in the same turn that getTransactionReceipt rejects with TransactionReceiptNotFoundError.
  // Definite receipt absence MUST take priority over outageError and store.unreachable.
  corruptReceiptTopics = false;
  receiptError = undefined;
  getPostError = undefined;
  receiptDeferred = undefined;
  const beforeSimul = await publicSongAudio(input, intent.postId);
  await beforeSimul.revalidate();
  assert.ok(store.peek(key));
  getPostError = new Error("Network connection lost.");
  receiptError = Object.assign(new Error("Transaction receipt could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
  const faultsBeforeSimul = getPostFaults;
  const receiptsBeforeSimul = receiptCalls;
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.ok(getPostFaults > faultsBeforeSimul, "simultaneous refresh must inject getPost disconnect");
  assert.ok(receiptCalls > receiptsBeforeSimul, "simultaneous refresh must reach getTransactionReceipt");
  assert.equal(store.peek(key), undefined, "simultaneous missing receipt must evict even beside an RPC disconnect");
  await assert.rejects(
    () => beforeSimul.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Contrast 3b (simultaneous store.unreachable): same race with an explicit
  // store.unreachable() error (ECONNRESET) on readContract(getPost).
  receiptError = undefined;
  getPostError = undefined;
  const beforeSimulUnreachable = await publicSongAudio(input, intent.postId);
  await beforeSimulUnreachable.revalidate();
  assert.ok(store.peek(key));
  getPostError = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  assert.equal(chainUnreachable(getPostError), true);
  receiptError = Object.assign(new Error("Transaction receipt could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
  const faultsBeforeSimulUnreachable = getPostFaults;
  const receiptsBeforeSimulUnreachable = receiptCalls;
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.ok(getPostFaults > faultsBeforeSimulUnreachable, "store.unreachable refresh must inject getPost fault");
  assert.ok(receiptCalls > receiptsBeforeSimulUnreachable, "store.unreachable refresh must reach getTransactionReceipt");
  assert.equal(store.peek(key), undefined, "simultaneous missing receipt must evict even beside store.unreachable");
  await assert.rejects(
    () => beforeSimulUnreachable.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Contrast 4 (delayed): readContract(getPost) rejects early with an outage so Promise.all
  // exits via ChainUnreachable, then the in-flight getTransactionReceipt settles late
  // with TransactionReceiptNotFoundError. Late definite absence MUST still evict and fence
  // an unreplaced proof.
  receiptError = undefined;
  getPostError = undefined;
  receiptDeferred = undefined;
  const beforeDelayed = await publicSongAudio(input, intent.postId);
  await beforeDelayed.revalidate();
  assert.ok(store.peek(key));
  getPostError = new Error("Network connection lost.");
  receiptDeferred = Promise.withResolvers<never>();
  const faultsBeforeDelayed = getPostFaults;
  const receiptsBeforeDelayed = receiptCalls;
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.ok(getPostFaults > faultsBeforeDelayed, "delayed-absence refresh must inject getPost disconnect");
  assert.ok(receiptCalls > receiptsBeforeDelayed, "delayed-absence refresh must start getTransactionReceipt");
  // Before the delayed receipt settles, the early getPost disconnect kept the entry.
  assert.ok(store.peek(key));
  // Now the in-flight receipt settles late with TransactionReceiptNotFoundError.
  receiptDeferred.reject(
    Object.assign(new Error("Transaction receipt could not be found."), {
      name: "TransactionReceiptNotFoundError",
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.peek(key), undefined, "delayed missing receipt must still evict kept proof");
  await assert.rejects(
    () => beforeDelayed.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Contrast 4b (delayed after newer success): if a newer refresh succeeds under
  // the same settled configuration before the older attempt's deferred receipt
  // rejects, the late callback MUST NOT evict the replacement entry or cause a
  // spurious 503 on its copied handle.
  receiptError = undefined;
  getPostError = undefined;
  receiptDeferred = undefined;
  const seeded = await publicSongAudio(input, intent.postId);
  await seeded.revalidate();
  assert.ok(store.peek(key));
  getPostError = new Error("Network connection lost.");
  const staleReceipt = Promise.withResolvers<never>();
  receiptDeferred = staleReceipt;
  const faultsBeforeSuperseded = getPostFaults;
  const receiptsBeforeSuperseded = receiptCalls;
  now += PUBLIC_RESULT_FRESH_MS + 1_000;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.ok(getPostFaults > faultsBeforeSuperseded, "superseded delayed refresh must inject getPost disconnect");
  assert.ok(receiptCalls > receiptsBeforeSuperseded, "superseded delayed refresh must start getTransactionReceipt");
  assert.ok(store.peek(key));

  // Restore both calls at +1 s and let a strictly newer refresh succeed.
  getPostError = undefined;
  receiptDeferred = undefined;
  now += 1_000;
  const receiptsBeforeRecovery = receiptCalls;
  await publicSongAudio(input, intent.postId);
  await flushRefreshes();
  assert.ok(receiptCalls > receiptsBeforeRecovery, "recovery refresh must fetch receipt and replace kept proof");
  const replacement = await publicSongAudio(input, intent.postId);
  await replacement.revalidate();
  const replacementEntry = store.peek<{ verifiedAt: number }>(key);
  assert.equal(replacementEntry?.verifiedAt, now, "recovery refresh must store a strictly newer verifiedAt");

  // At +2 s the older attempt's deferred receipt rejects late.
  now += 1_000;
  staleReceipt.reject(
    Object.assign(new Error("Transaction receipt could not be found."), {
      name: "TransactionReceiptNotFoundError",
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    store.peek<{ verifiedAt: number }>(key)?.verifiedAt,
    replacementEntry?.verifiedAt,
    "delayed missing receipt from an older attempt must not evict a newer successful proof",
  );
  await replacement.revalidate();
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
    const warm = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.deepEqual([warm.status, warm.chainReads], [206, 0]);
    assert.ok(store.peek(audioStoreKey), "kept proof is warm");

    // 1. Replacing the local R2 object with different bytes ends the kept proof's
    // use inside the 15 s fresh window, verifies freshly on-chain, and restores.
    await env.MEDIA.put(audioCacheKey, new Uint8Array(fullAudio.byteLength).fill(0xee));
    const afterReplace = await ask(audioPath, { headers: { range: "bytes=0-63" } });
    assert.equal(afterReplace.status, 206);
    assert.ok(afterReplace.chainReads > 0, "replaced local file must trigger fresh chain verification");
    assert.equal(store.peek(audioStoreKey), undefined, "kept proof must be dropped on replaced file");
    assert.deepEqual(afterReplace.bytes, fullAudio.slice(0, 64));
    assert.deepEqual(
      new Uint8Array(await (await env.MEDIA.get(audioCacheKey))!.arrayBuffer()),
      fullAudio,
    );

    // 2. Re-warm the kept proof, then drop the local file AND revoke the publisher
    // on-chain inside the 15 s fresh window: must refuse 404 and write nothing back.
    assert.equal((await ask(audioPath, { headers: { range: "bytes=0-63" } })).status, 206);
    await Promise.all(refreshes);
    refreshes = [];
    assert.ok(store.peek(audioStoreKey), "kept proof re-warmed");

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

test("verifyFresh guards newer settled proofs from stale reverted receipts and still fences copied handles after 1,024-entry known-song eviction", async (t) => {
  const { db, configuration, reads, intent } = await postedV4Fixture(t);
  let now = 300_000;
  const key = `songaudio:${configuration.communityId}:${intent.postId}`;

  let nextReceiptHook:
    | ((orig: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>)
    | undefined;
  const hookedReads = {
    ...reads,
    client: new Proxy(reads.client, {
      get(target, prop, receiver) {
        if (prop === "getTransactionReceipt") {
          const orig = Reflect.get(target, prop, receiver) as (...args: unknown[]) => Promise<Record<string, unknown>>;
          return async (...args: unknown[]) => {
            const hook = nextReceiptHook;
            if (hook) {
              nextReceiptHook = undefined;
              return hook(() => orig.apply(target, args));
            }
            return orig.apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };

  // Case 1: pause warm.verifyFresh() at the receipt, let a newer cold proof
  // succeed under the same settled configuration, then release the older lookup
  // with a reverted receipt. The old call fails with public_post_provenance_changed
  // while the newer entry, song generation, and copied handle survive.
  const store1 = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const input1 = {
    store: store1,
    db,
    communityId: configuration.communityId,
    configuration: async () => configuration,
    reads: hookedReads,
    background: () => {},
  };

  await publicSongAudio(input1, intent.postId);
  const warm = await publicSongAudio(input1, intent.postId);
  assert.ok(warm.verifyFresh, "warm settled handle must expose verifyFresh");

  const pausedEntered = Promise.withResolvers<void>();
  const pausedRelease = Promise.withResolvers<void>();
  nextReceiptHook = async (orig) => {
    const real = await orig();
    pausedEntered.resolve();
    await pausedRelease.promise;
    return { ...real, status: "reverted" };
  };
  const oldVerify = warm.verifyFresh!();
  await pausedEntered.promise;
  assert.equal(store1.peek(key), undefined, "dropFirst drops the prior entry while verifyFresh runs");

  // Advance clock +1 s and let a newer cold proof succeed cleanly.
  now += 1_000;
  const newer = await publicSongAudio(input1, intent.postId);
  await newer.revalidate();
  const newerEntry = store1.peek<{ verifiedAt: number }>(key);
  assert.equal(newerEntry?.verifiedAt, now, "newer cold proof must populate store at +1 s");
  const newerGen = songAudioGeneration(store1, configuration.communityId, intent.postId);

  // Release the older verifyFresh() with a reverted receipt.
  pausedRelease.resolve();
  await assert.rejects(
    () => oldVerify,
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_post_provenance_changed",
  );
  assert.equal(
    store1.peek<{ verifiedAt: number }>(key)?.verifiedAt,
    newerEntry?.verifiedAt,
    "older reverted receipt must not drop a newer successful proof",
  );
  assert.equal(
    songAudioGeneration(store1, configuration.communityId, intent.postId),
    newerGen,
    "older reverted receipt must not advance song generation past a newer proof",
  );
  await newer.revalidate();

  // Case 1b: without a replacement proof, a reverted receipt from verifyFresh()
  // MUST still invalidate the old handle with 503.
  const warmUnreplaced = await publicSongAudio(input1, intent.postId);
  assert.ok(warmUnreplaced.verifyFresh);
  nextReceiptHook = async (orig) => ({ ...(await orig()), status: "reverted" });
  await assert.rejects(
    () => warmUnreplaced.verifyFresh!(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_post_provenance_changed",
  );
  assert.equal(store1.peek(key), undefined);
  await assert.rejects(
    () => warmUnreplaced.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );

  // Case 2: fresh store, settled song with no prior invalidation and no active
  // feed. Keep a copied warm handle, pause verifyFresh() after dropFirst, evict
  // the song from knownSongs with 1,024 other IDs, then reject the receipt with
  // TransactionReceiptNotFoundError. Re-tracking right before invalidation must
  // still fence the copied handle with 503 while preserving the 1,024 bound.
  const store2 = new PublicResultStore({ now: () => now, unreachable: chainUnreachable });
  const input2 = {
    store: store2,
    db,
    communityId: configuration.communityId,
    configuration: async () => configuration,
    reads: hookedReads,
    background: () => {},
  };

  await publicSongAudio(input2, intent.postId);
  const warmCopied = await publicSongAudio(input2, intent.postId);
  assert.ok(warmCopied.verifyFresh);

  const pressureEntered = Promise.withResolvers<void>();
  const pressureGate = Promise.withResolvers<never>();
  nextReceiptHook = async () => {
    pressureEntered.resolve();
    return pressureGate.promise;
  };
  const pressureVerify = warmCopied.verifyFresh!();
  await pressureEntered.promise;
  assert.equal(store2.peek(key), undefined);

  for (let i = 0; i < 1_024; i++) {
    trackKnownSongAudio(
      store2,
      configuration.communityId,
      `0x${"f".repeat(56)}${i.toString(16).padStart(8, "0")}`,
    );
  }
  pressureGate.reject(
    Object.assign(new Error("Transaction receipt could not be found."), {
      name: "TransactionReceiptNotFoundError",
    }),
  );
  await assert.rejects(
    () => pressureVerify,
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_post_provenance_unavailable",
  );
  await assert.rejects(
    () => warmCopied.revalidate(),
    (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "public_audio_proof_expired",
  );
  const counts = songAudioTrackingCounts(store2, configuration.communityId);
  assert.ok(counts.knownSongs <= 1_024, `knownSongs exceeded bound: ${counts.knownSongs}`);
  assert.ok(counts.songs <= 1_024, `songs exceeded bound: ${counts.songs}`);
});
