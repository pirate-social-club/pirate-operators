// Real mounted community HTTPS server for Stage 2 Android MOSS sign-in E2E on https://listener.test:8443.
// Mounts actual services/community-application.ts handlers with disposable D1/Anvil,
// explicit opt-in 0033_mobile_auth.sql, MOBILE_APP_CLIENTS_JSON, a harness-only
// POST /__e2e__/mobile/browser driver, and deterministic D1 transitions:
//   - After family #1's first 200 GET /api/mobile/session -> expire only that access token row
//   - After family #2's first 200 GET /api/mobile/session -> revoke family #2

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { dirname, join, resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { hashText } from "../../packages/community/common.ts";
import { MOBILE_TX_COOKIE_NAME } from "../../packages/community/mobile-auth.ts";
import type { PostManifest } from "../../packages/community/post-manifest.ts";
import { postNewer } from "../../test/fixtures/newer-songs.ts";
import { web2FirstSongFixture } from "../../test/fixtures/web2-first-song.ts";
import { generateConstantBitrateTestMp3 } from "./audio-fixture.ts";
import {
  STAGE1_APPLICATION_ID,
  STAGE1_HOST,
  STAGE1_ORIGIN,
  STAGE1_PORT,
  type Stage1ReadyDocument,
  type Stage1Scenario,
} from "./mounted-listener-server.ts";
import { createEphemeralTls } from "./tls-fixture.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(E2E_DIR, "..");
const REPO_ROOT = resolve(MOBILE_ROOT, "..");
const ALPHA_DIR = join(MOBILE_ROOT, "fixtures", "communities", "alpha");

export interface Stage2SanitizedTraceEvent {
  readonly seq: number;
  readonly path: string;
  readonly hasQuery: boolean;
  readonly method: string;
  readonly status: number;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly hasCookie: boolean;
  readonly hasAuthorization: boolean;
  readonly hasDpop: boolean;
  readonly rangeHeader: string | null;
  readonly contentRange: string | null;
  readonly responseBytes: number;
}

export interface Stage2MountedHandle {
  readonly ready: Stage1ReadyDocument;
  readonly readyPath: string;
  readonly fixtureWallet: string;
  readonly preflightSummary: Record<string, unknown>;
  beginJourney(): void;
  getTrace(): {
    readonly browserCancels: number;
    readonly browserApproves: number;
    readonly family1AccessExpired: boolean;
    readonly family2Revoked: boolean;
    readonly events: readonly Stage2SanitizedTraceEvent[];
  };
  verifyStage2Journey(): Promise<{
    readonly ok: true;
    readonly checks: Record<string, unknown>;
  }>;
  close(): Promise<void>;
}

const SAFE_RANGE = /^bytes=\d+-\d*$/;
const MAX_TRACE_EVENTS = 800;
const HEX_64 = /^[a-f0-9]{64}$/;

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

function seedFingerprint(seed: string): string {
  const bytes = createHash("sha256").update(`stage2-cert:${seed}`).digest();
  return [...bytes].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}

async function readIncomingJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 64 * 1024) throw new Error("body_too_large");
    chunks.push(buf);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_json_object");
  }
  return parsed as Record<string, unknown>;
}

async function rawHttpsGet(options: {
  readonly path: string;
  readonly caPem: string;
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
        ca: options.caPem,
        rejectUnauthorized: true,
        headers: {
          host: `${STAGE1_HOST}:${STAGE1_PORT}`,
          accept: options.range ? "audio/mpeg" : "application/json",
          ...(options.range ? { range: options.range } : {}),
        },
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

export async function startStage2MountedServer(options: {
  readonly runDir: string;
  readonly seed: string;
  readonly sourceCommit: string;
  readonly addedCount?: number;
  readonly log?: (message: string) => void;
}): Promise<Stage2MountedHandle> {
  const log = options.log ?? (() => {});
  const t0 = Date.now();
  const mark = (step: string) => log(`${step} (+${Date.now() - t0}ms)`);
  const addedCount = options.addedCount ?? 3;
  const totalNewer = 99 + addedCount;
  const tag = options.seed.replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase() || "S2";
  const communityDisplayName = `E2E ${tag} Auth`;

  const fixtureKeyHex = `0x${createHash("sha256").update(`stage2-wallet:${options.seed}`).digest("hex")}` as `0x${string}`;
  const fixtureWallet = privateKeyToAccount(fixtureKeyHex);

  const mobileClientsJson = JSON.stringify([
    {
      clientId: STAGE1_APPLICATION_ID,
      platform: "android",
      displayName: communityDisplayName,
      redirectUri: `${STAGE1_ORIGIN}/mobile/callback`,
      allowedScopes: ["session:read"],
      androidSha256CertFingerprints: [seedFingerprint(options.seed)],
    },
  ]);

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
    mobileAppClientsJson: mobileClientsJson,
    evidenceDirectory: join(options.runDir, "fixture-evidence"),
    lyrics: "Auth signal one\nAuth signal two\nAuth signal three\nAuth signal four",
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

    // Apply community profiles and explicit opt-in Stage 2 mobile auth migration (0033_mobile_auth.sql).
    for (const migration of ["0019_community_profiles.sql", "0033_mobile_auth.sql"]) {
      const sql = readFileSync(
        join(REPO_ROOT, "apps/community-wizard/infra/migrations", migration),
        "utf8",
      );
      await db.batch(
        sql
          .replace(/--[^\n]*/g, "")
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((stmt) => db.prepare(stmt)),
      );
    }

    const { submissionId } = await f.publish(owner);
    mark("published first song");
    const firstPublishedId = (await db
      .prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId)
      .first<{ post_id: string }>())!.post_id;

    // Remove owner's temporary web session created solely to publish the fixture song,
    // so Stage 2 begins with zero rows in community_sessions and login_challenges.
    await db.batch([
      db.prepare("DELETE FROM community_sessions"),
      db.prepare("DELETE FROM login_challenges"),
    ]);

    const proofRes = await appFetch(`/api/public/posts/${firstPublishedId}/proof`);
    assert.equal(proofRes.status, 200, "initial proof must succeed");
    const proofBody = (await proofRes.json()) as { post: PostManifest };
    const baseManifest = proofBody.post;

    const accountRow = await db
      .prepare("SELECT account_id FROM community_accounts WHERE author_id=? LIMIT 1")
      .bind(baseManifest.authorId)
      .first<{ account_id: string }>();
    assert.ok(accountRow?.account_id, "publisher account_id must exist");
    await db
      .prepare(
        "INSERT OR REPLACE INTO community_profiles(community_id, account_id, revision, display_name, bio, avatar_ref, cover_ref) VALUES(?,?,1,?,?,NULL,NULL)",
      )
      .bind(communityId, accountRow.account_id, `Stage2 Author ${tag}`, "Disposable Stage 2 publisher")
      .run();

    await postNewer(f, baseManifest, totalNewer, db, {
      seed: options.seed,
      titleFor: (index) => `Track ${tag} ${String(index + 2).padStart(3, "0")}`,
    });
    mark(`postNewer(${totalNewer}) complete`);

    const warmCommunity = await appFetch("/api/public/community");
    assert.equal(warmCommunity.status, 200);
    const warmBody = (await warmCommunity.json()) as {
      communityId: string;
      posts: Array<{ manifest: { postId: string; title: string } }>;
      older?: string;
    };
    assert.equal(warmBody.posts.length, 100);
    assert.ok(warmBody.older);

    const firstId = warmBody.posts[0]!.manifest.postId;
    const firstTitle = warmBody.posts[0]!.manifest.title;
    const cursor = warmBody.older!;
    const expectedOlderTitle = `Track ${tag} ${String(addedCount).padStart(3, "0")}`;

    const scenario: Stage1Scenario = {
      firstId,
      firstTitle,
      olderTitle: expectedOlderTitle,
      cursor,
      initialCount: 100,
      addedCount,
      durationMs: mp3.durationMs,
    };

    let journeyActive = false;
    let seqCounter = 0;
    const events: Stage2SanitizedTraceEvent[] = [];
    let browserCancels = 0;
    let browserApproves = 0;
    const seenSessionFamilies = new Set<string>();
    let family1AccessExpired = false;
    let family2Revoked = false;

    function recordEvent(event: Omit<Stage2SanitizedTraceEvent, "seq">): void {
      if (!journeyActive || events.length >= MAX_TRACE_EVENTS) return;
      events.push({ seq: ++seqCounter, ...event });
    }

    async function handleHarnessBrowserDriver(
      req: IncomingMessage,
      res: ServerResponse,
      startedAtMs: number,
    ): Promise<void> {
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "method_not_allowed" }));
        return;
      }
      if (req.headers.cookie !== undefined) {
        res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readIncomingJson(req);
      } catch {
        res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      const keys = Object.keys(body).sort();
      const txId = typeof body.transactionId === "string" ? body.transactionId : "";
      const action = body.action;
      if (
        keys.join(",") !== "action,transactionId" ||
        !HEX_64.test(txId) ||
        (action !== "approve" && action !== "cancel")
      ) {
        res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }

      // Separate in-memory browser context executing the real mounted browser routes.
      const pageRes = await appFetch(`/mobile/auth?tx=${txId}`, { method: "GET" });
      if (pageRes.status !== 200) {
        const text = await pageRes.text();
        res.writeHead(pageRes.status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(text);
        return;
      }
      const html = await pageRes.text();
      const csrfMatch = /data-csrf="([a-f0-9]{64})"/.exec(html);
      const setCookie = pageRes.headers.get("set-cookie");
      assert.ok(csrfMatch && setCookie, "mounted /mobile/auth must emit data-csrf and binding cookie");
      const csrfToken = csrfMatch[1]!;
      const cookiePair = setCookie.split(";")[0]!.trim();
      assert.ok(cookiePair.startsWith(`${MOBILE_TX_COOKIE_NAME}=`), "unexpected mobile tx cookie");

      let authRes: Response;
      if (action === "cancel") {
        browserCancels += 1;
        authRes = await appFetch("/api/mobile/auth/authorize", {
          method: "POST",
          headers: {
            origin: STAGE1_ORIGIN,
            cookie: cookiePair,
            "x-csrf-token": csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ transactionId: txId, action: "cancel" }),
        });
      } else {
        browserApproves += 1;
        const chalRes = await appFetch("/api/mobile/auth/challenge", {
          method: "POST",
          headers: {
            origin: STAGE1_ORIGIN,
            cookie: cookiePair,
            "x-csrf-token": csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ transactionId: txId, address: fixtureWallet.address }),
        });
        assert.equal(chalRes.status, 200, "mounted /api/mobile/auth/challenge must succeed");
        const chal = (await chalRes.json()) as { id: string; message: string };
        const signature = await fixtureWallet.signMessage({ message: chal.message });
        authRes = await appFetch("/api/mobile/auth/authorize", {
          method: "POST",
          headers: {
            origin: STAGE1_ORIGIN,
            cookie: cookiePair,
            "x-csrf-token": csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ transactionId: txId, id: chal.id, signature }),
        });
      }

      const authText = await authRes.text();
      assert.equal(authRes.status, 200, `mounted /api/mobile/auth/authorize failed: ${authText}`);
      const { redirectUri } = JSON.parse(authText) as { redirectUri: string };
      assert.ok(redirectUri.startsWith(`${STAGE1_ORIGIN}/mobile/callback?`), "unexpected redirectUri");

      const outBytes = Buffer.from(JSON.stringify({ redirectUri }), "utf8");
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "pragma": "no-cache",
      });
      res.end(outBytes);
      recordEvent({
        path: "/__e2e__/mobile/browser",
        hasQuery: false,
        method: "POST",
        status: 200,
        startedAtMs,
        durationMs: Date.now() - startedAtMs,
        hasCookie: false,
        hasAuthorization: false,
        hasDpop: false,
        rangeHeader: null,
        contentRange: null,
        responseBytes: outBytes.byteLength,
      });
    }

    async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const startedAtMs = Date.now();
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const hostHeader = req.headers.host ?? "";
      const expectedHost = `${STAGE1_HOST}:${STAGE1_PORT}`;
      if (hostHeader.toLowerCase() !== expectedHost) {
        res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "wrong_community_host" }));
        return;
      }

      const parsedUrl = new URL(rawUrl, STAGE1_ORIGIN);
      const pathname = parsedUrl.pathname;

      if (pathname === "/__e2e__/mobile/browser") {
        await handleHarnessBrowserDriver(req, res, startedAtMs);
        return;
      }

      const reqHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") reqHeaders.set(k, v);
        else if (Array.isArray(v)) reqHeaders.set(k, v.join(", "));
      }

      let bodyBuffer: Buffer | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        bodyBuffer = Buffer.concat(chunks);
      }

      const response = await appFetch(rawUrl, {
        method,
        headers: reqHeaders,
        ...(bodyBuffer !== undefined ? { body: new Uint8Array(bodyBuffer) } : {}),
      });

      // Deterministic Stage 2 D1 transitions committed BEFORE returning the 200 response to avoid client races:
      //  - Family #1 first 200 GET /api/mobile/session -> expire ONLY that access token row
      //  - Family #2 first 200 GET /api/mobile/session -> revoke family #2 and delete its access tokens
      if (journeyActive && method === "GET" && pathname === "/api/mobile/session" && response.status === 200) {
        const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
        if (authHeader.startsWith("DPoP ")) {
          const rawToken = authHeader.slice(5).trim();
          if (HEX_64.test(rawToken)) {
            const accessHash = hashText(rawToken);
            const row = await db
              .prepare("SELECT family_id FROM mobile_access_tokens WHERE access_hash=?")
              .bind(accessHash)
              .first<{ family_id: string }>();
            if (row && !seenSessionFamilies.has(row.family_id)) {
              seenSessionFamilies.add(row.family_id);
              if (seenSessionFamilies.size === 1) {
                family1AccessExpired = true;
                await db
                  .prepare("UPDATE mobile_access_tokens SET expires_at=? WHERE access_hash=?")
                  .bind(Date.now() - 1000, accessHash)
                  .run();
              } else if (seenSessionFamilies.size === 2) {
                family2Revoked = true;
                const nowMs = Date.now();
                await db.batch([
                  db
                    .prepare("UPDATE mobile_token_families SET revoked_at=COALESCE(revoked_at, ?) WHERE family_id=?")
                    .bind(nowMs, row.family_id),
                  db.prepare("DELETE FROM mobile_access_tokens WHERE family_id=?").bind(row.family_id),
                ]);
              }
            }
          }
        }
      }

      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      const bodyBytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, outHeaders);
      res.end(bodyBytes);

      recordEvent({
        path: pathname,
        hasQuery: parsedUrl.search.length > 0,
        method,
        status: response.status,
        startedAtMs,
        durationMs: Date.now() - startedAtMs,
        hasCookie: req.headers.cookie !== undefined,
        hasAuthorization: req.headers.authorization !== undefined,
        hasDpop: req.headers.dpop !== undefined,
        rangeHeader: sanitizeRange(typeof req.headers.range === "string" ? req.headers.range : undefined),
        contentRange: response.headers.get("content-range"),
        responseBytes: bodyBytes.byteLength,
      });
    }

    server = createHttpsServer({ key: tls.serverKeyPem, cert: tls.serverCertPem }, (req, res) => {
      void handleRequest(req, res).catch((error) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
        }
        if (!res.destroyed) {
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : "internal_error" }));
        }
      });
    });
    server.listen(STAGE1_PORT, "127.0.0.1");
    await once(server, "listening");
    mark(`https listening on 127.0.0.1:${STAGE1_PORT}`);

    // Host preflight over real TLS.
    const untrustedTlsError = await verifyUntrustedTlsRefusal();
    const preAssetLinks = await rawHttpsGet({ path: "/.well-known/assetlinks.json", caPem: tls.caPem });
    assert.equal(preAssetLinks.status, 200, "preflight assetlinks.json failed");
    const preCallback = await rawHttpsGet({ path: "/mobile/callback", caPem: tls.caPem });
    assert.equal(preCallback.status, 200, "preflight /mobile/callback failed");
    assert.equal(preCallback.headers["referrer-policy"], "no-referrer");
    const preAudioPartial = await rawHttpsGet({
      path: `/api/public/posts/${firstId}/audio`,
      caPem: tls.caPem,
      range: "bytes=0-65535",
    });
    assert.equal(preAudioPartial.status, 206);

    const preflightSummary = {
      untrustedTlsError,
      assetLinksStatus: preAssetLinks.status,
      callbackFallbackStatus: preCallback.status,
      partialAudioStatus: preAudioPartial.status,
      fixtureWallet: fixtureWallet.address.toLowerCase(),
    };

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
      features: {
        ...alphaBase.features,
        signIn: true,
      },
      mobileAuth: {
        callbackPath: "/mobile/callback",
        scopes: ["session:read"],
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
      fixtureWallet: fixtureWallet.address.toLowerCase(),
      preflightSummary,
      beginJourney() {
        journeyActive = true;
      },
      getTrace() {
        return {
          browserCancels,
          browserApproves,
          family1AccessExpired,
          family2Revoked,
          events: [...events],
        };
      },
      async verifyStage2Journey() {
        journeyActive = false;
        const startEvents = events.filter((e) => e.path === "/api/mobile/auth/start");
        const tokenEvents = events.filter((e) => e.path === "/api/mobile/auth/token");
        const sessionEvents = events.filter((e) => e.path === "/api/mobile/session");
        const logoutEvents = events.filter((e) => e.path === "/api/mobile/auth/logout");
        const audioEvents = events.filter((e) => e.path === `/api/public/posts/${firstId}/audio`);
        const publicEvents = events.filter(
          (e) => e.path.startsWith("/api/public/") || e.path.startsWith("/.well-known/"),
        );

        assert.equal(browserCancels >= 1, true, "expected at least 1 browser cancel");
        assert.equal(browserApproves >= 2, true, "expected at least 2 browser approvals (family 1 & 2)");
        assert.equal(family1AccessExpired, true, "expected family #1 access expiry transition");
        assert.equal(family2Revoked, true, "expected family #2 revocation transition");
        assert.ok(startEvents.filter((e) => e.status === 200).length >= 3, "expected >= 3 auth starts");
        assert.ok(tokenEvents.filter((e) => e.status === 200).length >= 4, "expected >= 4 successful token grants");
        assert.ok(tokenEvents.filter((e) => e.status === 400).length >= 1, "expected >= 1 terminal invalid_grant token failure");
        assert.ok(sessionEvents.filter((e) => e.status === 200).length >= 4, "expected >= 4 200 session reads");
        assert.ok(sessionEvents.filter((e) => e.status === 401).length >= 2, "expected >= 2 401 session reads (expired & revoked)");
        assert.ok(logoutEvents.filter((e) => e.status === 204).length >= 1, "expected >= 1 204 logout");
        assert.ok(
          audioEvents.some((e) => e.status === 200 || e.status === 206),
          "expected signed-out audio playback request",
        );

        // Zero cookies on all native API and public routes; zero Authorization on public routes; zero 3xx.
        assert.equal(events.some((e) => e.hasCookie), false, "native client must send zero Cookie headers");
        assert.equal(
          publicEvents.some((e) => e.hasAuthorization || e.hasDpop),
          false,
          "public playback client must send zero auth or DPoP headers",
        );
        assert.equal(events.some((e) => e.status >= 300 && e.status < 400), false, "zero 3xx redirects allowed");

        // Verify D1 isolation and final revocation state.
        const webSessions = (
          await db.prepare("SELECT COUNT(*) AS n FROM community_sessions").first<{ n: number }>()
        )!.n;
        const webChallenges = (
          await db.prepare("SELECT COUNT(*) AS n FROM login_challenges").first<{ n: number }>()
        )!.n;
        const families = (
          await db.prepare("SELECT family_id, revoked_at FROM mobile_token_families").all<{
            family_id: string;
            revoked_at: number | null;
          }>()
        ).results;
        const activeAccess = (
          await db.prepare("SELECT COUNT(*) AS n FROM mobile_access_tokens").first<{ n: number }>()
        )!.n;

        assert.equal(webSessions, 0, "mobile sign-in must create zero web sessions");
        assert.equal(webChallenges, 0, "mobile sign-in must create zero web login challenges");
        assert.equal(families.length, 2, `expected 2 mobile token families, saw ${families.length}`);
        assert.equal(
          families.every((fam) => fam.revoked_at !== null),
          true,
          "both mobile token families must be revoked at end of journey",
        );
        assert.equal(activeAccess, 0, "zero active mobile access tokens should remain after logout & revocation");

        return {
          ok: true as const,
          checks: {
            browserCancels,
            browserApproves,
            family1AccessExpired,
            family2Revoked,
            startStatuses: startEvents.map((e) => e.status),
            tokenStatuses: tokenEvents.map((e) => e.status),
            sessionStatuses: sessionEvents.map((e) => e.status),
            logoutStatuses: logoutEvents.map((e) => e.status),
            audioRequests: audioEvents.length,
            webSessions,
            webChallenges,
            revokedFamilies: families.length,
            activeAccessTokens: activeAccess,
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
