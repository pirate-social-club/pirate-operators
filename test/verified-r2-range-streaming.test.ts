import assert from "node:assert/strict";
import test from "node:test";
import { sha256, type Hex } from "viem";
import {
  publicSongResource,
  publicSongViews,
  type PublicReadPorts,
} from "../services/community-public.ts";
import {
  publicIpfsCache,
  publicIpfsCacheKey,
  VERIFIED_R2_TTL_MS,
  watchVerifiedR2Stream,
} from "../services/public-ipfs-cache.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { mediaPlayback } from "../packages/community-media/playback.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { configuration as baseConfiguration } from "./fixtures/release-admission.ts";
import { actor, fixture } from "./community-media-fixture.ts";

type FaultMode =
  | "normal"
  | "short-stream"
  | "error-stream"
  | "in-place-corrupt"
  | "changed-etag"
  | "missing";

function wrapBucket(real: R2Bucket, targetKey: () => string) {
  let mode: FaultMode = "normal";
  const counts = { fullReads: 0, rangeReads: 0, headReads: 0 };

  const streamOf = (bytes: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });

  const bucket = {
    put: (...args: Parameters<R2Bucket["put"]>) => real.put(...args),
    delete: (...args: Parameters<R2Bucket["delete"]>) => real.delete(...args),
    list: (...args: Parameters<R2Bucket["list"]>) => real.list(...args),
    async head(key: string) {
      if (key === targetKey()) {
        counts.headReads++;
        if (mode === "missing") return null;
      }
      const head = await real.head(key);
      if (!head || key !== targetKey()) return head;
      if (mode === "changed-etag") {
        return Object.assign(Object.create(Object.getPrototypeOf(head)), head, {
          etag: head.etag + "-changed",
          version: (head.version ?? "") + "-changed",
        });
      }
      return head;
    },
    async get(key: string, options?: R2GetOptions) {
      const isTarget = key === targetKey();
      const isRange = Boolean(options && "range" in options && options.range);
      if (isTarget) {
        if (isRange) counts.rangeReads++;
        else counts.fullReads++;
        if (mode === "missing") return null;
      }
      const obj = await real.get(key, options);
      if (!obj || !isTarget) return obj;
      if (mode === "normal") return obj;

      if (mode === "changed-etag") {
        return Object.assign(Object.create(Object.getPrototypeOf(obj)), obj, {
          etag: obj.etag + "-changed",
          version: (obj.version ?? "") + "-changed",
        });
      }
      if (mode === "in-place-corrupt") {
        const raw = new Uint8Array(await obj.arrayBuffer());
        const flipped = Uint8Array.from(raw);
        if (flipped.length > 0) flipped[0] = flipped[0]! ^ 0xff;
        return {
          etag: obj.etag,
          version: obj.version,
          size: obj.size,
          body: streamOf(flipped),
        } as unknown as R2ObjectBody;
      }
      if (mode === "short-stream") {
        const raw = new Uint8Array(await obj.arrayBuffer());
        const cut = raw.subarray(0, Math.max(1, Math.floor(raw.length / 2)));
        return {
          etag: obj.etag,
          version: obj.version,
          size: obj.size,
          body: streamOf(cut),
        } as unknown as R2ObjectBody;
      }
      if (mode === "error-stream") {
        await obj.body.cancel().catch(() => {});
        const broken = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("simulated_disk_io_error"));
          },
        });
        return {
          etag: obj.etag,
          version: obj.version,
          size: obj.size,
          body: broken,
        } as unknown as R2ObjectBody;
      }
      return obj;
    },
  } as unknown as R2Bucket;

  return {
    bucket,
    counts,
    setMode(next: FaultMode) {
      mode = next;
    },
    resetCounts() {
      counts.fullReads = 0;
      counts.rangeReads = 0;
      counts.headReads = 0;
    },
  };
}

test(
  "song audio warm R2 range streaming, Safari If-Range/suffix ranges, eviction on truncation/corruption/missing, 1-hour expiry, and withdrawal",
  { timeout: 60000 },
  async (t) => {
    const f = await ownerSongFixture();
    t.after(() => f.dispose());
    const config = f.configuration;

    // Use the fixture's 1600-frame valid MP3 and fill deterministic payload bytes
    // so first/middle/last/suffix slices are distinct while preserving MP3 headers.
    const audio = f.managed.audio;
    for (let frame = 0; frame < Math.floor(audio.length / 417); frame++) {
      for (let b = 4; b < 417; b++) {
        audio[frame * 417 + b] = (frame * 37 + b * 13 + 7) & 0xff;
      }
    }
    const len = audio.length;

    // Publish one song through the standard fixture pipeline.
    const { sealed } = await f.addSong("Range test song", "verified-range-song-0001");
    const done = await f.drive(sealed.jobId);
    assert.equal(done.phase, "published");

    let clock = 1_800_000_000_000;
    let audioCacheKey = "";
    const wrapped = wrapBucket(f.community.media, () => audioCacheKey);
    const cache = publicIpfsCache(wrapped.bucket);
    let ipfsFetches = 0;
    const ports: PublicReadPorts = {
      client: f.posts.client,
      profile: f.posts.profile,
      contentCache: cache,
      now: () => clock,
      transport: async (req) => {
        ipfsFetches++;
        return f.managed.service.pinTransport(req);
      },
    };

    const songs = await publicSongViews(f.community.db, config, ports);
    assert.equal(songs.length, 1);
    const song = songs[0]!;
    const audioUrl = config.app.origin + song.audioUrl;

    // Seed R2 cache via cold read (populates R2 via cache.write) then verify warm read populates cache entry.
    const proofRes = await publicSongResource(
      new Request(`${config.app.origin}/api/public/posts/${song.manifest.postId}/proof`),
      f.community.db,
      config,
      ports,
    );
    assert.equal(proofRes!.status, 200);
    const proofBody = (await proofRes!.json()) as {
      post: { media: Array<{ role: string; uri: string; sha256: Hex }> };
    };
    const manifestAudio = proofBody.post.media.find((m) => m.role === "audio")!;
    audioCacheKey = publicIpfsCacheKey(manifestAudio.uri, manifestAudio.sha256);

    // Cold read 1 populates R2 from IPFS.
    const seed = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(seed!.status, 206);
    assert.deepEqual(new Uint8Array(await seed!.arrayBuffer()), audio.slice(0, 64));

    // Cold read 2 verifies the local R2 object and certifies the warm entry.
    const certify = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(certify!.status, 206);
    assert.deepEqual(new Uint8Array(await certify!.arrayBuffer()), audio.slice(0, 64));
    const etag = certify!.headers.get("etag")!;
    assert.equal(etag, `"${sha256(audio)}"`);

    // Now warm: first, middle, last, beyond-the-end clamped, Safari suffix, If-Range, 416, 304, HEAD.
    wrapped.resetCounts();
    ipfsFetches = 0;

    const firstPiece = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(firstPiece!.status, 206);
    assert.equal(firstPiece!.headers.get("content-range"), `bytes 0-63/${len}`);
    assert.deepEqual(new Uint8Array(await firstPiece!.arrayBuffer()), audio.slice(0, 64));

    const middlePiece = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=500-627" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(middlePiece!.status, 206);
    assert.equal(middlePiece!.headers.get("content-range"), `bytes 500-627/${len}`);
    assert.deepEqual(new Uint8Array(await middlePiece!.arrayBuffer()), audio.slice(500, 628));

    const lastPiece = await publicSongResource(
      new Request(audioUrl, { headers: { range: `bytes=${len - 64}-${len - 1}` } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(lastPiece!.status, 206);
    assert.equal(lastPiece!.headers.get("content-range"), `bytes ${len - 64}-${len - 1}/${len}`);
    assert.deepEqual(new Uint8Array(await lastPiece!.arrayBuffer()), audio.slice(len - 64, len));

    const clampedBeyondEnd = await publicSongResource(
      new Request(audioUrl, { headers: { range: `bytes=${len - 48}-${len + 5000}` } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(clampedBeyondEnd!.status, 206);
    assert.equal(clampedBeyondEnd!.headers.get("content-range"), `bytes ${len - 48}-${len - 1}/${len}`);
    assert.deepEqual(new Uint8Array(await clampedBeyondEnd!.arrayBuffer()), audio.slice(len - 48, len));

    // Safari suffix range: bytes=-512
    const suffix = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=-512" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(suffix!.status, 206);
    assert.equal(suffix!.headers.get("content-range"), `bytes ${len - 512}-${len - 1}/${len}`);
    assert.deepEqual(new Uint8Array(await suffix!.arrayBuffer()), audio.slice(len - 512, len));

    // Beyond EOF -> 416 with RFC 9110 Content-Range: bytes */<len>
    const beyondEof = await publicSongResource(
      new Request(audioUrl, { headers: { range: `bytes=${len}-${len + 100}` } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(beyondEof!.status, 416);
    assert.equal(beyondEof!.headers.get("content-range"), `bytes */${len}`);

    // If-Range mismatch -> full 200 representation (not 206)
    const staleIfRange = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63", "if-range": '"0xstale"' } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(staleIfRange!.status, 200);
    assert.equal(staleIfRange!.headers.get("content-range"), null);
    assert.deepEqual(new Uint8Array(await staleIfRange!.arrayBuffer()), audio);

    // Matching If-Range -> 206
    const freshIfRange = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63", "if-range": etag } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(freshIfRange!.status, 206);
    assert.deepEqual(new Uint8Array(await freshIfRange!.arrayBuffer()), audio.slice(0, 64));

    // Warm HEAD uses the same cached entry (no full read, no IPFS fetch)
    const warmHead = await publicSongResource(
      new Request(audioUrl, { method: "HEAD" }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(warmHead!.status, 200);
    assert.equal(warmHead!.headers.get("content-length"), String(len));
    assert.equal(warmHead!.headers.get("etag"), etag);

    // 304 If-None-Match
    const notModified = await publicSongResource(
      new Request(audioUrl, { headers: { "if-none-match": etag } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(notModified!.status, 304);
    assert.equal((await notModified!.arrayBuffer()).byteLength, 0);

    // Confirm warm fast path actually bypassed full reads and IPFS!
    assert.equal(wrapped.counts.fullReads, 0);
    assert.equal(ipfsFetches, 0);
    assert.ok(wrapped.counts.rangeReads >= 7);
    assert.equal(wrapped.counts.headReads, 1);

    // Disk truncated after warm read: short stream errors and IMMEDIATELY evicts the warm cache;
    // the very next request falls through to full check + IPFS and returns intact bytes!
    wrapped.setMode("short-stream");
    const broken = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-511" } }),
      f.community.db,
      config,
      ports,
    );
    await assert.rejects(() => broken!.arrayBuffer(), /verified_r2_short_stream/);

    // Next request sees evicted entry, rejects truncated local blob, and recovers intact bytes from IPFS!
    wrapped.resetCounts();
    ipfsFetches = 0;
    const recoveredFromCut = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-511" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(recoveredFromCut!.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredFromCut!.arrayBuffer()), audio.slice(0, 512));
    assert.equal(wrapped.counts.fullReads, 1);
    assert.ok(ipfsFetches >= 1);

    // Re-warm cleanly on intact local disk, then test stream read error eviction.
    wrapped.setMode("normal");
    await (await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    ))!.arrayBuffer();
    wrapped.setMode("error-stream");
    const brokenIo = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    );
    await assert.rejects(() => brokenIo!.arrayBuffer(), /simulated_disk_io_error/);

    // Next request sees evicted entry, cannot read local R2, and recovers from IPFS!
    wrapped.resetCounts();
    ipfsFetches = 0;
    const recoveredIo = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(recoveredIo!.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredIo!.arrayBuffer()), audio.slice(0, 64));
    assert.equal(wrapped.counts.fullReads, 1);
    assert.ok(ipfsFetches >= 1);

    // Changed ETag / metadata on disk evicts immediately and recovers from IPFS.
    wrapped.setMode("normal");
    await (await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    ))!.arrayBuffer();
    wrapped.setMode("changed-etag");
    wrapped.resetCounts();
    ipfsFetches = 0;
    const recoveredChanged = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=64-127" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(recoveredChanged!.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredChanged!.arrayBuffer()), audio.slice(64, 128));
    assert.ok(wrapped.counts.fullReads >= 1);

    // Missing file on disk evicts immediately and recovers from IPFS.
    wrapped.setMode("normal");
    await (await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    ))!.arrayBuffer();
    wrapped.setMode("missing");
    wrapped.resetCounts();
    ipfsFetches = 0;
    const recoveredMissing = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=128-191" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(recoveredMissing!.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredMissing!.arrayBuffer()), audio.slice(128, 192));
    assert.ok(ipfsFetches >= 1);

    // 1-hour expiry: re-warm, corrupt in place with SAME etag/version/size, advance clock 1 hour ->
    // next request must re-hash the full file, reject corrupt local bytes, and recover from IPFS!
    wrapped.setMode("normal");
    await (await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    ))!.arrayBuffer();
    wrapped.setMode("in-place-corrupt");
    wrapped.resetCounts();
    ipfsFetches = 0;
    clock += VERIFIED_R2_TTL_MS;
    const recheckedAfterHour = await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    );
    assert.equal(recheckedAfterHour!.status, 206);
    assert.deepEqual(new Uint8Array(await recheckedAfterHour!.arrayBuffer()), audio.slice(0, 64));
    assert.equal(wrapped.counts.fullReads, 1);
    assert.ok(ipfsFetches >= 1);

    // Withdrawn song AFTER a warm read -> rejected with 404!
    wrapped.setMode("normal");
    await (await publicSongResource(
      new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
      f.community.db,
      config,
      ports,
    ))!.arrayBuffer();
    await f.community.db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(
        `publicSong:${config.communityId}:${song.manifest.postId}`,
        JSON.stringify({ withdrawnAt: clock }),
      )
      .run();
    await assert.rejects(
      () =>
        publicSongResource(
          new Request(audioUrl, { headers: { range: "bytes=0-63" } }),
          f.community.db,
          config,
          ports,
        ),
      /song_not_found/,
    );
  },
);

test(
  "published video warm R2 range streaming, eviction on truncation/corruption/missing, 1-hour expiry, and hidden/blocked refusal",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    f.allowPublic();

    // Create a deterministic 2048-byte video rendition.
    const videoBytes = new Uint8Array(2048);
    for (let i = 0; i < videoBytes.length; i++) videoBytes[i] = (i * 19 + 5) & 0xff;
    const videoShaHex = sha256(videoBytes).slice(2);
    const videoPin = await preparePin(videoBytes, "video/mp4");

    const renditionKey = "community/community-a/media/clip-warm/rendition.mp4";
    await f.media.put(renditionKey, videoBytes);

    let ipfsFetches = 0;
    const wrapped = wrapBucket(f.media, () => renditionKey);
    f.service.ports.bucket = wrapped.bucket;

    // Install ready public video records directly in the repository and a stubbed publishedClip proof.
    const record = await f.ready({
      requestId: "request_warm_video_01",
      purpose: "public-feed",
      publicConsent: true,
      publicationConsent: "pirate.public-video/1",
    });
    const record2 = await f.ready({
      requestId: "request_warm_video_02",
      purpose: "public-feed",
      publicConsent: true,
      publicationConsent: "pirate.public-video/1",
    });
    const renditionFacts = {
      sha256: videoShaHex,
      bytes: videoBytes.length,
      durationMs: 12000,
      width: 320,
      height: 240,
      videoCodec: "h264" as const,
      audioCodec: "aac" as const,
    };
    const updated: MediaRecord = await f.repository.save(record, {
      renditionKey,
      rendition: renditionFacts,
      publicationConsent: "pirate.public-video/1",
      expiresAt: f.now() + 7 * 86_400_000,
    });
    const updated2: MediaRecord = await f.repository.save(record2, {
      renditionKey,
      rendition: renditionFacts,
      publicationConsent: "pirate.public-video/1",
      expiresAt: f.now() + 7 * 86_400_000,
    });

    const publishedProof = {
      uri: videoPin.uri,
      sha256: ("0x" + videoShaHex) as Hex,
      byteLength: videoBytes.length,
      mediaType: "video/mp4" as const,
    };

    f.service.ports.video = {
      currentConfiguration: async () => baseConfiguration,
      posting: () => {
        throw new Error("unused");
      },
      reads: {
        client: {} as never,
        profile: {} as never,
        transport: async (req) => {
          ipfsFetches++;
          if (new URL(req.url).pathname.includes(videoPin.uri.slice(7))) {
            return new Response(Uint8Array.from(videoBytes), { status: 200 });
          }
          return new Response(null, { status: 404 });
        },
      },
      pin: async () => {
        throw new Error("unused");
      },
    };

    // Use CommunityMedia's real PublicClipReuse boundary so openPlayback runs
    // presentable() (active author, non-terminal, unexpired) and mediaPlayback
    // runs publicVideoRange() + revalidate().
    let hidden = false;
    f.service.reuse = {
      async proof(rec: MediaRecord) {
        if (hidden) return undefined;
        return rec.id === updated.id || rec.id === updated2.id
          ? { published: publishedProof, title: "Fixture song" }
          : undefined;
      },
    };

    const play = (headers: Record<string, string> = {}, method = "GET", id = updated.id) =>
      mediaPlayback(
        new Request(`https://community.example/api/media/${id}/playback`, {
          method,
          headers,
        }),
        f.service,
        id,
        null,
      );

    // Cold read verifies the full local R2 rendition and populates the warm entry.
    const cold = await play({ range: "bytes=0-63" });
    assert.equal(cold.status, 206);
    assert.deepEqual(new Uint8Array(await cold.arrayBuffer()), videoBytes.slice(0, 64));
    assert.equal(wrapped.counts.fullReads, 1);
    assert.equal(ipfsFetches, 0);

    // Warm reads: first, middle, last, beyond-the-end clamped, beyond-EOF 416, and HEAD.
    wrapped.resetCounts();
    ipfsFetches = 0;

    const first = await play({ range: "bytes=0-63" });
    assert.equal(first.status, 206);
    assert.equal(first.headers.get("content-range"), "bytes 0-63/2048");
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), videoBytes.slice(0, 64));

    const middle = await play({ range: "bytes=512-639" });
    assert.equal(middle.status, 206);
    assert.equal(middle.headers.get("content-range"), "bytes 512-639/2048");
    assert.deepEqual(new Uint8Array(await middle.arrayBuffer()), videoBytes.slice(512, 640));

    const last = await play({ range: "bytes=1984-2047" });
    assert.equal(last.status, 206);
    assert.equal(last.headers.get("content-range"), "bytes 1984-2047/2048");
    assert.deepEqual(new Uint8Array(await last.arrayBuffer()), videoBytes.slice(1984, 2048));

    const clamped = await play({ range: "bytes=2000-5000" });
    assert.equal(clamped.status, 206);
    assert.equal(clamped.headers.get("content-range"), "bytes 2000-2047/2048");
    assert.deepEqual(new Uint8Array(await clamped.arrayBuffer()), videoBytes.slice(2000, 2048));

    const oob = await play({ range: "bytes=2048-2100" });
    assert.equal(oob.status, 416);
    assert.equal(oob.headers.get("content-range"), "bytes */2048");

    const head = await play({}, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "2048");

    assert.equal(wrapped.counts.fullReads, 0);
    assert.equal(ipfsFetches, 0);
    assert.equal(wrapped.counts.rangeReads, 4);
    assert.equal(wrapped.counts.headReads, 1);

    // Truncated stream after warm read -> errors and evicts immediately; next read recovers from IPFS!
    wrapped.setMode("short-stream");
    const cutRes = await play({ range: "bytes=0-511" });
    await assert.rejects(() => cutRes.arrayBuffer(), /verified_r2_short_stream/);

    wrapped.resetCounts();
    ipfsFetches = 0;
    const recoveredCut = await play({ range: "bytes=0-511" });
    assert.equal(recoveredCut.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredCut.arrayBuffer()), videoBytes.slice(0, 512));
    assert.equal(wrapped.counts.fullReads, 1);
    assert.ok(ipfsFetches >= 1);

    // Changed ETag / missing local object after warm read -> evicts and recovers from IPFS!
    wrapped.setMode("normal");
    await (await play({ range: "bytes=0-63" })).arrayBuffer();
    wrapped.setMode("changed-etag");
    wrapped.resetCounts();
    const recoveredChanged = await play({ range: "bytes=64-127" });
    assert.equal(recoveredChanged.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredChanged.arrayBuffer()), videoBytes.slice(64, 128));
    assert.ok(wrapped.counts.fullReads >= 1);

    wrapped.setMode("normal");
    await (await play({ range: "bytes=0-63" })).arrayBuffer();
    wrapped.setMode("missing");
    wrapped.resetCounts();
    ipfsFetches = 0;
    const recoveredMissing = await play({ range: "bytes=128-191" });
    assert.equal(recoveredMissing.status, 206);
    assert.deepEqual(new Uint8Array(await recoveredMissing.arrayBuffer()), videoBytes.slice(128, 192));
    assert.ok(ipfsFetches >= 1);

    // 1-hour expiry: re-warm, corrupt in place with SAME etag/version/size, advance clock 1 hour ->
    // next request must re-hash full file and recover intact bytes from IPFS!
    wrapped.setMode("normal");
    await (await play({ range: "bytes=0-63" })).arrayBuffer();
    wrapped.setMode("in-place-corrupt");
    wrapped.resetCounts();
    ipfsFetches = 0;
    f.setNow(f.now() + VERIFIED_R2_TTL_MS);
    const recheckedHour = await play({ range: "bytes=0-63" });
    assert.equal(recheckedHour.status, 206);
    assert.deepEqual(new Uint8Array(await recheckedHour.arrayBuffer()), videoBytes.slice(0, 64));
    assert.equal(wrapped.counts.fullReads, 1);
    assert.ok(ipfsFetches >= 1);

    // Hidden post AFTER warm read -> refused even while warm entry exists!
    wrapped.setMode("normal");
    await (await play({ range: "bytes=0-63" })).arrayBuffer();
    hidden = true;
    wrapped.resetCounts();
    await assert.rejects(() => play({ range: "bytes=0-63" }), /media_unavailable/);
    await assert.rejects(() => play({}, "HEAD"), /media_unavailable/);
    await assert.rejects(() => play({ "if-none-match": first.headers.get("etag")! }), /media_unavailable/);
    assert.deepEqual(wrapped.counts, { fullReads: 0, rangeReads: 0, headReads: 0 });
    hidden = false;

    // Membership changes during a warm read must fail the final playback check.
    const active = f.ports.active;
    let checks = 0;
    f.ports.active = async () => ++checks === 1;
    await assert.rejects(() => play({ range: "bytes=0-63" }), /media_unavailable/);
    assert.equal(checks, 2);
    f.ports.active = active;

    // Withdrawn clip AFTER warm read -> refused while author is still active!
    await (await play({ range: "bytes=0-63" })).arrayBuffer();
    const currentRecord = await f.repository.get(updated.id);
    await f.repository.save(currentRecord, { state: "withdrawn" });
    await assert.rejects(() => play({ range: "bytes=0-63" }), /media_unavailable/);

    // Blocked author AFTER warm read -> refused on a still-ready clip!
    await (await play({ range: "bytes=0-63" }, "GET", updated2.id)).arrayBuffer();
    f.deactivate();
    await assert.rejects(
      () => play({ range: "bytes=0-63" }, "GET", updated2.id),
      /media_unavailable/,
    );

    // Actor reference check keeps fixture import used cleanly.
    assert.equal(actor.accountId, "learner-a");
  },
);

test("client seek during a pending R2 read cancels without evicting", async () => {
  let evictions = 0, cancels = 0;
  const source = new ReadableStream<Uint8Array>({
    cancel() { cancels++; },
  });
  const reader = watchVerifiedR2Stream(source, 4, () => evictions++).getReader();
  const pending = reader.read();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await reader.cancel("seek");
  await pending;
  assert.equal(cancels, 1);
  assert.equal(evictions, 0);
});

test("oversize R2 read fails and evicts once", async () => {
  let evictions = 0;
  const source = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(5)); c.close(); },
  });
  const reader = watchVerifiedR2Stream(source, 4, () => evictions++).getReader();
  await assert.rejects(reader.read(), /verified_r2_oversized_stream/);
  assert.equal(evictions, 1);
});
