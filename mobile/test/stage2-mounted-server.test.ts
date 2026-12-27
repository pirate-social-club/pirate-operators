// Host-side E2E verification of startStage2MountedServer over real TLS, real D1/Anvil,
// POST /__e2e__/mobile/browser, real WebCrypto ES256 DPoP proofs, automatic family #1 access expiry,
// process-restart refresh restore, logout, family #2 revocation, and signed-out audio playback.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256Base64Url } from "../../packages/community/mobile-auth.ts";
import {
  STAGE1_APPLICATION_ID,
  STAGE1_HOST,
  STAGE1_ORIGIN,
  STAGE1_PORT,
} from "../e2e/mounted-listener-server.ts";
import { startStage2MountedServer } from "../e2e/mounted-stage2-server.ts";

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function randomB64url(len = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(len)));
}

async function createDpopSigner() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { kty: "EC" as const, crv: "P-256" as const, x: pub.x!, y: pub.y! };
  const jkt = await sha256Base64Url(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
  return {
    jkt,
    async sign(htm: "GET" | "POST", htu: string, ath?: string): Promise<string> {
      const headerB64 = Buffer.from(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk }), "utf8").toString("base64url");
      const payload = {
        jti: randomB64url(16),
        htm,
        htu,
        iat: Math.floor(Date.now() / 1000),
        ...(ath ? { ath } : {}),
      };
      const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          new TextEncoder().encode(`${headerB64}.${payloadB64}`),
        ),
      );
      return `${headerB64}.${payloadB64}.${b64url(sig)}`;
    },
  };
}

function tlsCall(options: {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly caPem: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), "utf8") : undefined;
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: STAGE1_PORT,
        servername: STAGE1_HOST,
        path: options.path,
        method: options.method,
        ca: options.caPem,
        rejectUnauthorized: true,
        headers: {
          host: `${STAGE1_HOST}:${STAGE1_PORT}`,
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("Stage 2 mounted HTTPS server executes both MobileAuthTest phases end-to-end over real TLS", { timeout: 300_000 }, async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), "pirate-stage2-server-test-"));
  let server: Awaited<ReturnType<typeof startStage2MountedServer>> | undefined;
  t.after(async () => {
    await server?.close();
    rmSync(runDir, { recursive: true, force: true });
  });

  server = await startStage2MountedServer({
    runDir,
    seed: "stage2-self-1",
    sourceCommit: "3281db22f4b51604fc864cf4a1573478c1088ed9",
    log: (m) => console.error(`[stage2-self-test] ${m}`),
  });

  const ready = JSON.parse(readFileSync(server.readyPath, "utf8")) as typeof server.ready;
  const der = Buffer.from(ready.caDerB64, "base64url");
  const caPem = `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;

  const dpop = await createDpopSigner();
  const tokenUri = `${STAGE1_ORIGIN}/api/mobile/auth/token`;
  const sessionUri = `${STAGE1_ORIGIN}/api/mobile/session`;
  const logoutUri = `${STAGE1_ORIGIN}/api/mobile/auth/logout`;

  server.beginJourney();

  const startAuth = async () => {
    const state = randomB64url(32);
    const verifier = randomB64url(32);
    const res = await tlsCall({
      method: "POST",
      path: "/api/mobile/auth/start",
      caPem,
      body: {
        clientId: STAGE1_APPLICATION_ID,
        redirectUri: `${STAGE1_ORIGIN}/mobile/callback`,
        communityId: ready.communityId,
        state,
        code_challenge: await sha256Base64Url(verifier),
        code_challenge_method: "S256",
        jkt: dpop.jkt,
        scope: "session:read",
      },
    });
    assert.equal(res.status, 200);
    return { ...(JSON.parse(res.body.toString("utf8")) as { transactionId: string }), state, verifier };
  };

  // Phase 1: cancel -> approve family 1 -> session 200 -> session 401 -> rotate -> session 200.
  const txCancel = await startAuth();
  const cancelBrowser = await tlsCall({
    method: "POST",
    path: "/__e2e__/mobile/browser",
    caPem,
    body: { transactionId: txCancel.transactionId, action: "cancel" },
  });
  assert.equal(cancelBrowser.status, 200);
  const cancelRedirect = new URL((JSON.parse(cancelBrowser.body.toString("utf8")) as { redirectUri: string }).redirectUri);
  assert.equal(cancelRedirect.searchParams.get("error"), "access_denied");
  assert.equal(cancelRedirect.searchParams.get("state"), txCancel.state);

  const tx1 = await startAuth();
  const approve1 = await tlsCall({
    method: "POST",
    path: "/__e2e__/mobile/browser",
    caPem,
    body: { transactionId: tx1.transactionId, action: "approve" },
  });
  assert.equal(approve1.status, 200);
  const code1 = new URL((JSON.parse(approve1.body.toString("utf8")) as { redirectUri: string }).redirectUri).searchParams.get("code")!;

  const grant1Res = await tlsCall({
    method: "POST",
    path: "/api/mobile/auth/token",
    caPem,
    headers: { dpop: await dpop.sign("POST", tokenUri) },
    body: {
      grant_type: "authorization_code",
      clientId: STAGE1_APPLICATION_ID,
      redirectUri: `${STAGE1_ORIGIN}/mobile/callback`,
      code: code1,
      code_verifier: tx1.verifier,
    },
  });
  assert.equal(grant1Res.status, 200);
  const grant1 = JSON.parse(grant1Res.body.toString("utf8")) as { access_token: string; refresh_token: string };

  // 1st session read succeeds -> host expires only that access row.
  const s1a = await tlsCall({
    method: "GET",
    path: "/api/mobile/session",
    caPem,
    headers: {
      authorization: `DPoP ${grant1.access_token}`,
      dpop: await dpop.sign("GET", sessionUri, await sha256Base64Url(grant1.access_token)),
    },
  });
  assert.equal(s1a.status, 200);
  assert.equal((JSON.parse(s1a.body.toString("utf8")) as { wallet: string }).wallet, server.fixtureWallet);

  // 2nd session read with expired token returns 401 -> refresh -> 200!
  const s1b = await tlsCall({
    method: "GET",
    path: "/api/mobile/session",
    caPem,
    headers: {
      authorization: `DPoP ${grant1.access_token}`,
      dpop: await dpop.sign("GET", sessionUri, await sha256Base64Url(grant1.access_token)),
    },
  });
  assert.equal(s1b.status, 401);

  const rot1Res = await tlsCall({
    method: "POST",
    path: "/api/mobile/auth/token",
    caPem,
    headers: { dpop: await dpop.sign("POST", tokenUri) },
    body: { grant_type: "refresh_token", clientId: STAGE1_APPLICATION_ID, refresh_token: grant1.refresh_token },
  });
  assert.equal(rot1Res.status, 200);
  const rot1 = JSON.parse(rot1Res.body.toString("utf8")) as { access_token: string; refresh_token: string };

  const s1c = await tlsCall({
    method: "GET",
    path: "/api/mobile/session",
    caPem,
    headers: {
      authorization: `DPoP ${rot1.access_token}`,
      dpop: await dpop.sign("GET", sessionUri, await sha256Base64Url(rot1.access_token)),
    },
  });
  assert.equal(s1c.status, 200);

  // Phase 2: restore refresh -> session 200 -> logout 204 -> approve family 2 -> session 200 -> 401 -> refresh 400 -> audio play.
  const restoreRes = await tlsCall({
    method: "POST",
    path: "/api/mobile/auth/token",
    caPem,
    headers: { dpop: await dpop.sign("POST", tokenUri) },
    body: { grant_type: "refresh_token", clientId: STAGE1_APPLICATION_ID, refresh_token: rot1.refresh_token },
  });
  assert.equal(restoreRes.status, 200);
  const restored = JSON.parse(restoreRes.body.toString("utf8")) as { access_token: string; refresh_token: string };

  assert.equal(
    (
      await tlsCall({
        method: "GET",
        path: "/api/mobile/session",
        caPem,
        headers: {
          authorization: `DPoP ${restored.access_token}`,
          dpop: await dpop.sign("GET", sessionUri, await sha256Base64Url(restored.access_token)),
        },
      })
    ).status,
    200,
  );

  assert.equal(
    (
      await tlsCall({
        method: "POST",
        path: "/api/mobile/auth/logout",
        caPem,
        headers: { dpop: await dpop.sign("POST", logoutUri) },
        body: { clientId: STAGE1_APPLICATION_ID, refresh_token: restored.refresh_token },
      })
    ).status,
    204,
  );

  const tx2 = await startAuth();
  const approve2 = await tlsCall({
    method: "POST",
    path: "/__e2e__/mobile/browser",
    caPem,
    body: { transactionId: tx2.transactionId, action: "approve" },
  });
  assert.equal(approve2.status, 200);
  const code2 = new URL((JSON.parse(approve2.body.toString("utf8")) as { redirectUri: string }).redirectUri).searchParams.get("code")!;

  const grant2Res = await tlsCall({
    method: "POST",
    path: "/api/mobile/auth/token",
    caPem,
    headers: { dpop: await dpop.sign("POST", tokenUri) },
    body: {
      grant_type: "authorization_code",
      clientId: STAGE1_APPLICATION_ID,
      redirectUri: `${STAGE1_ORIGIN}/mobile/callback`,
      code: code2,
      code_verifier: tx2.verifier,
    },
  });
  assert.equal(grant2Res.status, 200);
  const grant2 = JSON.parse(grant2Res.body.toString("utf8")) as { access_token: string; refresh_token: string };

  // Family 2 first 200 -> host revokes family 2!
  assert.equal(
    (
      await tlsCall({
        method: "GET",
        path: "/api/mobile/session",
        caPem,
        headers: {
          authorization: `DPoP ${grant2.access_token}`,
          dpop: await dpop.sign("GET", sessionUri, await sha256Base64Url(grant2.access_token)),
        },
      })
    ).status,
    200,
  );

  assert.equal(
    (
      await tlsCall({
        method: "GET",
        path: "/api/mobile/session",
        caPem,
        headers: {
          authorization: `DPoP ${grant2.access_token}`,
          dpop: await dpop.sign("GET", sessionUri, await sha256Base64Url(grant2.access_token)),
        },
      })
    ).status,
    401,
  );

  const revokedRefresh = await tlsCall({
    method: "POST",
    path: "/api/mobile/auth/token",
    caPem,
    headers: { dpop: await dpop.sign("POST", tokenUri) },
    body: { grant_type: "refresh_token", clientId: STAGE1_APPLICATION_ID, refresh_token: grant2.refresh_token },
  });
  assert.equal(revokedRefresh.status, 400);
  assert.deepEqual(JSON.parse(revokedRefresh.body.toString("utf8")), { error: "invalid_grant" });

  // Signed-out public playback still works.
  const audio = await tlsCall({
    method: "GET",
    path: `/api/public/posts/${ready.scenario.firstId}/audio`,
    caPem,
    headers: { range: "bytes=0-65535" },
  });
  assert.equal(audio.status, 206);

  const verified = await server.verifyStage2Journey();
  assert.equal(verified.ok, true);
  assert.equal(verified.checks.webSessions, 0);
  assert.equal(verified.checks.revokedFamilies, 2);
});
