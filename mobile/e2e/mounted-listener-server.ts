// Real mounted community HTTPS server for Stage 1 Android E2E on https://listener.test:8443.
// Mounts actual services/community-application.ts handlers with disposable D1/Anvil,
// a real 186s constant-bitrate MP3 signal, and fixture D1 state transitions for
// real 503 older-page catch-up and real 404 song withdrawal.

import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect as tlsConnect } from "node:tls";
import type { PostManifest } from "../../packages/community/post-manifest.ts";
import { web2FirstSongFixture } from "../../test/fixtures/web2-first-song.ts";
import { postNewer } from "../../test/fixtures/newer-songs.ts";
import { generateConstantBitrateTestMp3 } from "./audio-fixture.ts";
import { createEphemeralTls } from "./tls-fixture.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(E2E_DIR, "..");
const REPO_ROOT = resolve(MOBILE_ROOT, "..");
const ALPHA_DIR = join(MOBILE_ROOT, "fixtures", "communities", "alpha");

export const STAGE1_HOST = "listener.test";
export const STAGE1_PORT = 8443;
export const STAGE1_ORIGIN = `https://${STAGE1_HOST}:${STAGE1_PORT}`;
export const STAGE1_APPLICATION_ID = "club.pirate.e2e.listener";

export interface Stage1Scenario {
  readonly firstId: string;
  readonly firstTitle: string;
  readonly olderTitle: string;
  readonly cursor: string;
  readonly initialCount: number;
  readonly addedCount: number;
  readonly durationMs: number;
}

export interface Stage1ReadyDocument {
  readonly origin: string;
  readonly communityId: string;
  readonly inputPath: string;
  readonly caDerB64: string;
  readonly scenario: Stage1Scenario;
}

export interface SanitizedTraceEvent {
  readonly seq: number;
  readonly path: string;
  readonly hasQuery: boolean;
  readonly method: string;
  readonly status: number;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly hasCookie: boolean;
  readonly hasAuthorization: boolean;
  readonly rangeHeader: string | null;
  readonly contentRange: string | null;
  readonly contentLength: number | null;
  readonly responseBytes: number;
  readonly aborted: boolean;
}

export interface Stage1MountedHandle {
  readonly ready: Stage1ReadyDocument;
  readonly readyPath: string;
  readonly preflightSummary: Record<string, unknown>;
  beginJourney(): void;
  getTrace(): {
    readonly concurrentFirstPaint: boolean;
    readonly firstPaintBarrierTimedOut: boolean;
    readonly older503Triggered: boolean;
    readonly secondDetailWithdrawn: boolean;
    readonly events: readonly SanitizedTraceEvent[];
  };
  verifyJourneyAndPostWithdrawal(): Promise<{
    readonly ok: true;
    readonly checks: Record<string, unknown>;
  }>;
  close(): Promise<void>;
}

const SAFE_RANGE = /^bytes=\d+-\d*$/;
const MAX_TRACE_EVENTS = 500;
const INITIAL_AUDIO_BURST_BYTES = 128 * 1024; // ~16s of 64 kbps CBR MP3 for immediate playback & seek start
const PACED_AUDIO_CHUNK_BYTES = 16 * 1024;
const PACED_AUDIO_INTERVAL_MS = 500; // ~32 KiB/s (~4x realtime): smooth playback, guarantees unbuffered halfway & tail seeks

function sanitizeRange(raw: string | undefined): string | null {
  if (!raw) return null;
  return SAFE_RANGE.test(raw) ? raw : "malformed";
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

async function rawHttpsGet(options: {
  readonly path: string;
  readonly caPem?: string;
  readonly range?: string;
}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return await new Promise((resolvePromise, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: STAGE1_PORT,
        servername: STAGE1_HOST,
        path: options.path,
        method: "GET",
        headers: {
          host: `${STAGE1_HOST}:${STAGE1_PORT}`,
          accept: options.range ? "audio/mpeg" : "application/json",
          ...(options.range ? { range: options.range } : {}),
        },
        ...(options.caPem ? { ca: options.caPem, rejectUnauthorized: true } : { rejectUnauthorized: true }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
          }
          resolvePromise({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.setTimeout(15_000, () => req.destroy(new Error("preflight_timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function verifyUntrustedTlsRefusal(): Promise<string> {
  return await new Promise((resolvePromise, reject) => {
    const socket = tlsConnect({
      host: "127.0.0.1",
      port: STAGE1_PORT,
      servername: STAGE1_HOST,
      rejectUnauthorized: true,
    });
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("untrusted_tls_check_timeout"));
    });
    socket.on("secureConnect", () => {
      socket.destroy();
      reject(new Error("untrusted_tls_unexpectedly_succeeded"));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolvePromise(error.code ?? error.message);
    });
  });
}

export async function startStage1MountedServer(options: {
  readonly runDir: string;
  readonly seed: string;
  readonly sourceCommit: string;
  readonly addedCount?: number;
  readonly log?: (message: string) => void;
}): Promise<Stage1MountedHandle> {
  const log = options.log ?? (() => {});
  const t0 = Date.now();
  const mark = (step: string) => log(`${step} (+${Date.now() - t0}ms)`);
  const addedCount = options.addedCount ?? 3;
  const totalNewer = 99 + addedCount; // 1 published + (99 + addedCount) newer => 100 initial + addedCount older
  const tag = options.seed.replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase() || "RUN";
  const communityDisplayName = `E2E ${tag} Club`;

  const mp3 = generateConstantBitrateTestMp3({ durationSeconds: 186, frequencyHz: 220, bitrateKbps: 64 });
  mark(`generated mp3 (${mp3.bytes.byteLength}B, ${mp3.durationMs}ms)`);
  const tls = createEphemeralTls(STAGE1_HOST);
  mark("generated ephemeral tls");

  const f = await web2FirstSongFixture({
    http: true,
    authorizationVersion: 2,
    origin: STAGE1_ORIGIN,
    label: communityDisplayName,
    seed: options.seed,
    disableIntervalMining: true,
    evidenceDirectory: join(options.runDir, "fixture-evidence"),
    lyrics: "Signal line one\nSignal line two\nSignal line three\nSignal line four",
    song: {
      title: `Track ${tag} 001`,
      audio: mp3.bytes,
      instrumental: mp3.bytes,
      vocals: mp3.bytes,
    },
  });

  const closeAll = async (server?: ReturnType<typeof createHttpsServer>) => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    await f.close();
  };

  let server: ReturnType<typeof createHttpsServer> | undefined;
  try {
    const owner = await f.login();
    const { db, fetch: appFetch, configuration } = f.application;
    const config = configuration();
    const communityId = config.communityId;

    // Apply community profiles migration if not already present and seed author display name.
    const hasProfiles = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='community_profiles'")
      .first<{ name: string }>();
    if (!hasProfiles) {
      const profilesSql = readFileSync(
        join(REPO_ROOT, "apps/community-wizard/infra/migrations/0019_community_profiles.sql"),
        "utf8",
      );
      await db.batch(
        profilesSql
          .replace(/--[^\n]*/g, "")
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((sql) => db.prepare(sql)),
      );
    }

    const { submissionId } = await f.publish(owner);
    mark("published first song");
    const firstPublishedId = (await db
      .prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId)
      .first<{ post_id: string }>())!.post_id;

    // Resolve the first published manifest from the mounted proof endpoint so postNewer copies real media.
    const proofRes = await appFetch(`/api/public/posts/${firstPublishedId}/proof`);
    assert.equal(proofRes.status, 200, "initial proof must succeed");
    const proofBody = (await proofRes.json()) as { post: PostManifest };
    const baseManifest = proofBody.post;

    // Seed public profile display name for the author.
    const accountRow = await db
      .prepare("SELECT account_id FROM community_accounts WHERE author_id=? LIMIT 1")
      .bind(baseManifest.authorId)
      .first<{ account_id: string }>();
    assert.ok(accountRow?.account_id, "publisher account_id must exist in community_accounts");
    await db
      .prepare(
        "INSERT OR REPLACE INTO community_profiles(community_id, account_id, revision, display_name, bio, avatar_ref, cover_ref) VALUES(?,?,1,?,?,NULL,NULL)",
      )
      .bind(
        communityId,
        accountRow.account_id,
        `Stage1 Author ${tag}`,
        "Disposable E2E publisher",
      )
      .run();

    // Publish 99 + addedCount newer songs on the local Anvil chain so the newest 100 fill page 1
    // and addedCount songs sit behind the page-1 cursor.
    await postNewer(f, baseManifest, totalNewer, db, {
      seed: options.seed,
      titleFor: (index) => `Track ${tag} ${String(index + 2).padStart(3, "0")}`,
    });
    mark(`postNewer(${totalNewer}) complete`);

    // Warm the index once via the real handler before preflight so public_post_revisions is populated.
    const warmCommunity = await appFetch("/api/public/community");
    mark(`warm /api/public/community status=${warmCommunity.status}`);
    assert.equal(warmCommunity.status, 200, "warm /api/public/community must succeed");
    const warmBody = (await warmCommunity.json()) as {
      communityId: string;
      posts: Array<{ manifest: { postId: string; title: string } }>;
      older?: string;
    };
    assert.equal(warmBody.communityId, communityId);
    assert.equal(warmBody.posts.length, 100, "expected exactly 100 initial songs");
    assert.ok(warmBody.older, "expected non-null older cursor");

    const firstId = warmBody.posts[0]!.manifest.postId;
    const firstTitle = warmBody.posts[0]!.manifest.title;
    const cursor = warmBody.older!;
    const expectedFirstTitle = `Track ${tag} ${String(totalNewer + 1).padStart(3, "0")}`;
    const expectedOlderTitle = `Track ${tag} ${String(addedCount).padStart(3, "0")}`;
    assert.equal(firstTitle, expectedFirstTitle);

    const warmOlder = await appFetch(`/api/public/songs?after=${cursor}`);
    mark(`warm /api/public/songs status=${warmOlder.status}`);
    assert.equal(warmOlder.status, 200, "warm older page must succeed");
    const warmOlderBody = (await warmOlder.json()) as {
      posts: Array<{ manifest: { postId: string; title: string } }>;
      next: string | null;
    };
    assert.equal(warmOlderBody.posts.length, addedCount);
    assert.equal(warmOlderBody.next, null);
    assert.equal(warmOlderBody.posts[0]!.manifest.title, expectedOlderTitle);

    const scenario: Stage1Scenario = {
      firstId,
      firstTitle,
      olderTitle: expectedOlderTitle,
      cursor,
      initialCount: 100,
      addedCount,
      durationMs: mp3.durationMs,
    };

    // Journey state (inactive during host preflight so preflight is excluded from trace counts).
    let journeyActive = false;
    let seqCounter = 0;
    const events: SanitizedTraceEvent[] = [];

    // First-paint concurrency barrier: wait for BOTH /.well-known/pirate-client.json and /api/public/community.
    let sawBoot = false;
    let sawCommunity = false;
    let concurrentFirstPaint = false;
    let firstPaintBarrierTimedOut = false;
    let releaseBarrier: (() => void) | undefined;
    const barrierPromise = new Promise<void>((resolveBarrier) => {
      releaseBarrier = resolveBarrier;
    });
    let barrierTimerStarted = false;

    let olderCalls = 0;
    let older503Triggered = false;
    let firstDetailCalls = 0;
    let secondDetailWithdrawn = false;

    async function waitFirstPaintBarrier(kind: "boot" | "community"): Promise<void> {
      if (kind === "boot") {
        if (sawBoot) return;
        sawBoot = true;
      } else {
        if (sawCommunity) return;
        sawCommunity = true;
      }
      if (sawBoot && sawCommunity) {
        concurrentFirstPaint = true;
        releaseBarrier?.();
        return;
      }
      if (!barrierTimerStarted) {
        barrierTimerStarted = true;
        setTimeout(() => {
          if (!concurrentFirstPaint) {
            firstPaintBarrierTimedOut = true;
            releaseBarrier?.();
          }
        }, 8_000).unref();
      }
      await barrierPromise;
    }

    async function withTemporaryMissingCursor(run: () => Promise<Response>): Promise<Response> {
      const saved = (
        await db
          .prepare("SELECT * FROM public_post_revisions WHERE community_id=? AND post_id=?")
          .bind(communityId, cursor)
          .all<Record<string, unknown>>()
      ).results;
      assert.ok(saved.length > 0, "cursor row must exist in public_post_revisions before 503 test");
      await db
        .prepare("DELETE FROM public_post_revisions WHERE community_id=? AND post_id=?")
        .bind(communityId, cursor)
        .run();
      try {
        return await run();
      } finally {
        for (const row of saved) {
          const cols = Object.keys(row);
          await db
            .prepare(`INSERT OR REPLACE INTO public_post_revisions(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`)
            .bind(...cols.map((col) => row[col]))
            .run();
        }
      }
    }

    async function withdrawFirstSongInD1(): Promise<void> {
      const key = `publicSong:${communityId}:${firstId}`;
      await db
        .prepare("INSERT OR REPLACE INTO karaoke_state(key, value) VALUES(?, ?)")
        .bind(key, JSON.stringify({ withdrawnAt: Date.now() }))
        .run();
    }

    async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const startedAtMs = Date.now();
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const hostHeader = req.headers.host ?? "";
      const expectedHost = `${STAGE1_HOST}:${STAGE1_PORT}`;
      const isJourney = journeyActive;

      // Preserve Host check strictly (same origin as mounted deployment).
      if (hostHeader.toLowerCase() !== expectedHost) {
        res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "wrong_community_host" }));
        return;
      }

      const parsedUrl = new URL(rawUrl, STAGE1_ORIGIN);
      const pathname = parsedUrl.pathname;
      const reqHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") reqHeaders.set(k, v);
        else if (Array.isArray(v)) reqHeaders.set(k, v.join(", "));
      }

      if (isJourney) {
        if (method === "GET" && pathname === "/.well-known/pirate-client.json") {
          await waitFirstPaintBarrier("boot");
        } else if (method === "GET" && pathname === "/api/public/community") {
          await waitFirstPaintBarrier("community");
        }
      }

      const invoke = () => appFetch(rawUrl, { method, headers: reqHeaders });
      let response: Response;
      if (isJourney && method === "GET" && pathname === "/api/public/songs" && parsedUrl.searchParams.get("after") === cursor) {
        olderCalls += 1;
        if (olderCalls === 1) {
          older503Triggered = true;
          response = await withTemporaryMissingCursor(invoke);
        } else {
          response = await invoke();
        }
      } else if (isJourney && method === "GET" && pathname === `/api/public/posts/${firstId}`) {
        firstDetailCalls += 1;
        if (firstDetailCalls === 2 && !secondDetailWithdrawn) {
          secondDetailWithdrawn = true;
          await withdrawFirstSongInD1();
        }
        response = await invoke();
      } else {
        response = await invoke();
      }

      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      const bodyBytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, outHeaders);

      let eventRecord: {
        seq: number;
        path: string;
        hasQuery: boolean;
        method: string;
        status: number;
        startedAtMs: number;
        durationMs: number;
        hasCookie: boolean;
        hasAuthorization: boolean;
        rangeHeader: string | null;
        contentRange: string | null;
        contentLength: number | null;
        responseBytes: number;
        aborted: boolean;
      } | undefined;
      if (isJourney && events.length < MAX_TRACE_EVENTS) {
        const cl = response.headers.get("content-length");
        eventRecord = {
          seq: ++seqCounter,
          path: pathname,
          hasQuery: parsedUrl.search.length > 0,
          method,
          status: response.status,
          startedAtMs,
          durationMs: Date.now() - startedAtMs,
          hasCookie: req.headers.cookie !== undefined,
          hasAuthorization: req.headers.authorization !== undefined,
          rangeHeader: sanitizeRange(typeof req.headers.range === "string" ? req.headers.range : undefined),
          contentRange: response.headers.get("content-range"),
          contentLength: cl && /^\d+$/.test(cl) ? Number(cl) : null,
          responseBytes: 0,
          aborted: false,
        };
        events.push(eventRecord);
      }

      const isPacedAudio =
        isJourney &&
        method === "GET" &&
        pathname.startsWith("/api/public/posts/") &&
        pathname.endsWith("/audio") &&
        (response.status === 200 || response.status === 206) &&
        bodyBytes.byteLength > INITIAL_AUDIO_BURST_BYTES;

      let sentBytes = 0;
      let aborted = false;
      if (isPacedAudio) {
        let clientClosed = false;
        res.once("close", () => {
          if (!res.writableEnded) clientClosed = true;
        });
        let offset = 0;
        const firstChunk = bodyBytes.subarray(0, INITIAL_AUDIO_BURST_BYTES);
        if (!clientClosed && !res.destroyed) {
          res.write(firstChunk);
          sentBytes += firstChunk.byteLength;
          offset = firstChunk.byteLength;
        }
        while (offset < bodyBytes.byteLength) {
          if (clientClosed || res.destroyed || req.destroyed) {
            aborted = true;
            break;
          }
          await delay(PACED_AUDIO_INTERVAL_MS);
          if (clientClosed || res.destroyed || req.destroyed) {
            aborted = true;
            break;
          }
          const nextEnd = Math.min(offset + PACED_AUDIO_CHUNK_BYTES, bodyBytes.byteLength);
          const slice = bodyBytes.subarray(offset, nextEnd);
          res.write(slice);
          sentBytes += slice.byteLength;
          offset = nextEnd;
        }
        if (!clientClosed && !res.destroyed) res.end();
      } else {
        res.end(bodyBytes);
        sentBytes = bodyBytes.byteLength;
      }

      if (eventRecord) {
        eventRecord.durationMs = Date.now() - startedAtMs;
        eventRecord.responseBytes = sentBytes;
        eventRecord.aborted = aborted;
      }
    }

    server = createHttpsServer(
      { key: tls.serverKeyPem, cert: tls.serverCertPem },
      (req, res) => {
        void handleRequest(req, res).catch((error) => {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
          }
          if (!res.destroyed) {
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : "internal_error" }));
          }
        });
      },
    );
    server.listen(STAGE1_PORT, "127.0.0.1");
    await once(server, "listening");
    mark(`https listening on 127.0.0.1:${STAGE1_PORT}`);

    // Host preflight over real TLS (excluded from journey trace counts).
    const untrustedTlsError = await verifyUntrustedTlsRefusal();
    const preBoot = await rawHttpsGet({ path: "/.well-known/pirate-client.json", caPem: tls.caPem });
    assert.equal(preBoot.status, 200, "preflight bootstrap failed");
    const preAudioFull = await rawHttpsGet({
      path: `/api/public/posts/${firstId}/audio`,
      caPem: tls.caPem,
    });
    assert.equal(preAudioFull.status, 200, "preflight full audio failed");
    assert.equal(preAudioFull.body.byteLength, mp3.bytes.byteLength);

    const preAudioPartial = await rawHttpsGet({
      path: `/api/public/posts/${firstId}/audio`,
      caPem: tls.caPem,
      range: "bytes=0-65535",
    });
    assert.equal(preAudioPartial.status, 206, "preflight partial audio failed");
    assert.equal(
      preAudioPartial.headers["content-range"],
      `bytes 0-65535/${mp3.bytes.byteLength}`,
    );
    assert.equal(preAudioPartial.body.byteLength, 65536);

    const preAudioInvalid = await rawHttpsGet({
      path: `/api/public/posts/${firstId}/audio`,
      caPem: tls.caPem,
      range: "bytes=999999999-",
    });
    assert.equal(preAudioInvalid.status, 416, "preflight invalid range must return 416");

    const preflightSummary = {
      untrustedTlsError,
      audioBytes: mp3.bytes.byteLength,
      durationMs: mp3.durationMs,
      fullAudioStatus: preAudioFull.status,
      partialAudioStatus: preAudioPartial.status,
      partialContentRange: preAudioPartial.headers["content-range"],
      invalidRangeStatus: preAudioInvalid.status,
    };

    // Build generated input derived from alpha fixture.
    const inputDir = join(options.runDir, "input");
    mkdirSync(inputDir, { recursive: true });
    copyFileSync(join(ALPHA_DIR, "icon-1024.png"), join(inputDir, "icon-1024.png"));
    copyFileSync(join(ALPHA_DIR, "adaptive-foreground.png"), join(inputDir, "adaptive-foreground.png"));
    const alphaBase = JSON.parse(readFileSync(join(ALPHA_DIR, "community-app.json"), "utf8")) as Record<string, any>;
    const e2eInput = {
      ...alphaBase,
      communityId,
      canonicalOrigin: STAGE1_ORIGIN,
      sourceCommit: options.sourceCommit,
      displayName: communityDisplayName,
      shortName: `E2E ${tag}`,
      ios: { ...alphaBase.ios, bundleId: STAGE1_APPLICATION_ID },
      android: { ...alphaBase.android, applicationId: STAGE1_APPLICATION_ID },
      legal: {
        supportUrl: `${STAGE1_ORIGIN}/support`,
        privacyPolicyUrl: `${STAGE1_ORIGIN}/privacy`,
      },
    };
    const inputPath = join(inputDir, "community-app.json");
    writeJsonAtomic(inputPath, e2eInput);

    const ready: Stage1ReadyDocument = {
      origin: STAGE1_ORIGIN,
      communityId,
      inputPath,
      caDerB64: tls.caDerB64,
      scenario,
    };
    const readyPath = join(options.runDir, "ready.json");
    writeJsonAtomic(readyPath, ready);
    mark("preflight complete & ready.json written");

    return {
      ready,
      readyPath,
      preflightSummary,
      beginJourney() {
        journeyActive = true;
      },
      getTrace() {
        return {
          concurrentFirstPaint,
          firstPaintBarrierTimedOut,
          older503Triggered,
          secondDetailWithdrawn,
          events: [...events],
        };
      },
      async verifyJourneyAndPostWithdrawal() {
        journeyActive = false;
        const bootEvents = events.filter((e) => e.path === "/.well-known/pirate-client.json");
        const communityEvents = events.filter((e) => e.path === "/api/public/community");
        const capEvents = events.filter((e) => e.path.startsWith("/api/capabilities"));
        const feedEvents = events.filter((e) => e.path === "/api/feed");
        const olderEvents = events.filter((e) => e.path === "/api/public/songs");
        const detailEvents = events.filter((e) => e.path === `/api/public/posts/${firstId}`);
        const audioEvents = events.filter((e) => e.path === `/api/public/posts/${firstId}/audio`);

        assert.equal(concurrentFirstPaint, true, "bootstrap and /api/public/community must arrive concurrently");
        assert.equal(firstPaintBarrierTimedOut, false, "first-paint concurrency barrier timed out");
        assert.equal(bootEvents.length, 1, `expected exactly 1 bootstrap GET, got ${bootEvents.length}`);
        assert.equal(communityEvents.length, 1, `expected exactly 1 community GET, got ${communityEvents.length}`);
        assert.equal(capEvents.length, 0, "must not request /api/capabilities");
        assert.equal(feedEvents.length, 0, "must not duplicate /api/feed on first paint");
        assert.equal(
          events.some((e) => e.hasCookie || e.hasAuthorization),
          false,
          "must send zero cookies and zero Authorization headers",
        );
        assert.equal(
          events.some((e) => e.status >= 300 && e.status < 400),
          false,
          "must see zero 3xx redirects",
        );

        assert.ok(olderEvents.length >= 2, `expected at least 2 older-page GETs, got ${olderEvents.length}`);
        assert.equal(olderEvents[0]!.status, 503, "first older-page GET must return real 503");
        assert.equal(olderEvents[1]!.status, 200, "retry older-page GET must return 200");

        assert.ok(detailEvents.length >= 2, `expected at least 2 detail GETs for firstId, got ${detailEvents.length}`);
        assert.equal(detailEvents[0]!.status, 200, "first detail GET must return 200");
        assert.equal(detailEvents[1]!.status, 404, "second detail GET must return real 404 after withdrawal");

        assert.equal(
          audioEvents.some((e) => e.status === 416),
          false,
          "must have zero playback 416 responses",
        );
        const nonzeroPartial = audioEvents.filter((e) => {
          if (e.status !== 206 || !e.rangeHeader || !e.contentRange) return false;
          const m = /^bytes=(\d+)-(\d*)$/.exec(e.rangeHeader);
          const start = m ? Number(m[1]) : 0;
          return start > 0 && e.contentRange.startsWith(`bytes ${start}-`) && e.contentRange.endsWith(`/${mp3.bytes.byteLength}`);
        });
        assert.ok(
          nonzeroPartial.length >= 1,
          `expected at least one nonzero 206 audio seek range with matching Content-Range; saw: ${JSON.stringify(audioEvents)}`,
        );

        // Separately verify from host that withdrawn song's audio route now denies access with 404.
        const withdrawnAudio = await rawHttpsGet({
          path: `/api/public/posts/${firstId}/audio`,
          caPem: tls.caPem,
        });
        assert.equal(withdrawnAudio.status, 404, "withdrawn song audio must return 404");

        return {
          ok: true as const,
          checks: {
            concurrentFirstPaint,
            bootstrapGets: bootEvents.length,
            communityGets: communityEvents.length,
            capabilitiesGets: capEvents.length,
            feedGets: feedEvents.length,
            olderStatuses: olderEvents.map((e) => e.status),
            detailStatuses: detailEvents.map((e) => e.status),
            audioRequests: audioEvents.length,
            nonzeroSeek206Count: nonzeroPartial.length,
            playback416Count: 0,
            withdrawnAudioHostStatus: withdrawnAudio.status,
          },
        };
      },
      async close() {
        await closeAll(server);
      },
    };
  } catch (error) {
    await closeAll(server);
    throw error;
  }
}
