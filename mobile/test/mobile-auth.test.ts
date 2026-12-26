// Stage 2 mobile authentication E2E suite against real mounted communityFetch,
// real D1 (PRAGMA foreign_keys = ON + opt-in 0033_mobile_auth.sql), real WebCrypto
// ECDSA P-256 DPoP proofs, and real viem SIWE signatures.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { privateKeyToAccount } from "viem/accounts";
import { communityMigrations, MOBILE_AUTH_MIGRATION } from "../../harness/package-migrations.ts";
import { verifyLoginOffline } from "../../harness/login-verifier.ts";
import { blockKey } from "../../packages/community/blocks.ts";
import { validateConfig } from "../../packages/community/config-manifest.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  MOBILE_TX_COOKIE_NAME,
  sha256Base64Url,
} from "../../packages/community/mobile-auth.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../../services/community-application.ts";
import { MOBILE_AUTH_BRIDGE_SHA256 } from "../../services/mobile-auth-bridge.generated.ts";
import { firstSong } from "../../services/first-song-profile.ts";
import { communityRuntime } from "../../test/community-runtime.ts";
import { a as fixtureAddress, h as fixtureHash, web2DirectoryFixture } from "../../test/fixtures/web2-directory.ts";
import { releasePostsFixture } from "../../test/fixtures/release-posts.ts";

const walletA = privateKeyToAccount(`0x${"31".repeat(32)}`);
const walletB = privateKeyToAccount(`0x${"32".repeat(32)}`);
const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);

const ANDROID_CLIENT_ID = "club.pirate.e2e.listener";
const IOS_CLIENT_ID = "club.pirate.e2e.ios";
const IOS_APP_ID = "ABCDE12345.club.pirate.e2e.ios";
const TEST_FINGERPRINT =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function randomB64url(byteLength = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

interface DpopSigner {
  readonly jwk: { kty: "EC"; crv: "P-256"; x: string; y: string };
  readonly jkt: string;
  sign(params: {
    readonly htm: "GET" | "POST";
    readonly htu: string;
    readonly iat: number;
    readonly jti?: string;
    readonly ath?: string;
    readonly extraHeader?: Record<string, unknown>;
    readonly extraPayload?: Record<string, unknown>;
  }): Promise<string>;
}

async function createDpopSigner(): Promise<DpopSigner> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = {
    kty: "EC" as const,
    crv: "P-256" as const,
    x: pub.x!,
    y: pub.y!,
  };
  const jkt = await sha256Base64Url(
    JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }),
  );
  return {
    jwk,
    jkt,
    async sign(params) {
      const header = {
        typ: "dpop+jwt",
        alg: "ES256",
        jwk,
        ...(params.extraHeader ?? {}),
      };
      const payload = {
        jti: params.jti ?? randomB64url(16),
        htm: params.htm,
        htu: params.htu,
        iat: params.iat,
        ...(params.ath !== undefined ? { ath: params.ath } : {}),
        ...(params.extraPayload ?? {}),
      };
      const headerB64 = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
      const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signingInput),
      );
      return `${headerB64}.${payloadB64}.${b64url(sig)}`;
    },
  };
}

async function createMountedMobileFixture(options?: {
  readonly clientsJson?: string | undefined;
  readonly origin?: string;
}) {
  const runtime = await communityRuntime();
  try {
    const sql = await readFile(
      new URL("../../apps/community-wizard/infra/migrations/0033_mobile_auth.sql", import.meta.url),
      "utf8",
    );
    await runtime.db.batch(
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => runtime.db.prepare(s)),
    );

    const deploymentDoc = JSON.parse(
      await readFile(
        new URL("../../docs/deployments/first-song-managed-20261105.configuration.json", import.meta.url),
        "utf8",
      ),
    );
    const origin = options?.origin ?? firstSong.origin;
    const config = validateConfig({
      ...deploymentDoc.configuration,
      publisher: publisher.address.toLowerCase(),
      app: { ...deploymentDoc.configuration.app, origin },
      feed: { ...deploymentDoc.configuration.feed, endpoint: `${origin}/api/feed` },
    });
    const posts = releasePostsFixture(publisher, config);
    const defaultClients = JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Pirate Test Club",
        redirectUri: `${origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
      {
        clientId: IOS_CLIENT_ID,
        platform: "ios",
        displayName: "Pirate Test Club iOS",
        redirectUri: `${origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        iosAppId: IOS_APP_ID,
      },
    ]);

    let currentTimeMs = Date.now();
  const env = {
    DB: runtime.db,
    MEDIA: runtime.media,
    JOBS: {
      send: async () => {
        throw new Error("unexpected local publication dispatch");
      },
    },
    ASSETS: { fetch: async () => new Response("fixture static asset") },
    COMMUNITY_NAME: firstSong.name,
    PLAN_ID: firstSong.planId,
    APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
    CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
    MOBILE_APP_CLIENTS_JSON:
      options && Object.hasOwn(options, "clientsJson") ? options.clientsJson : defaultClients,
  } as unknown as CommunityEnv;

  const ports: CommunityDependencies = {
    deployment: { ...firstSong, origin },
    configuration: async () => config,
    publicReads: { client: posts.client, profile: posts.profile },
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => false,
    now: () => currentTimeMs,
  };

  const call = (path: string, init: RequestInit = {}, overrideOrigin = origin) =>
    communityFetch(new Request(`${overrideOrigin}${path}`, init), env, ports);

  const tableCount = async (table: string) =>
    (await runtime.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

  return {
    db: runtime.db,
    env,
    config,
    origin,
    communityId: firstSong.directoryProfile.communityId,
    call,
    tableCount,
    now: () => currentTimeMs,
    advanceMs: (ms: number) => {
      currentTimeMs += ms;
    },
    setClientsJson: (raw: string | undefined) => {
      (env as { MOBILE_APP_CLIENTS_JSON?: string }).MOBILE_APP_CLIENTS_JSON = raw;
    },
    dispose: () => runtime.dispose(),
  };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

function parseCsrfFromHtml(html: string): string {
  const m = /data-csrf="([a-f0-9]{64})"/.exec(html);
  assert.ok(m, "expected data-csrf attribute in /mobile/auth HTML");
  return m[1]!;
}

function extractCookiePair(setCookie: string | null): string {
  assert.ok(setCookie, "expected Set-Cookie header");
  const pair = setCookie.split(";")[0]!.trim();
  assert.ok(pair.startsWith(`${MOBILE_TX_COOKIE_NAME}=`), `unexpected cookie: ${pair}`);
  return pair;
}

async function runBrowserApprove(
  fx: Awaited<ReturnType<typeof createMountedMobileFixture>>,
  authorizationUrl: string,
  account = walletA,
): Promise<{ code: string; state: string; redirectUri: string; challengeId: string }> {
  const authUrl = new URL(authorizationUrl);
  const pageRes = await fx.call(`${authUrl.pathname}${authUrl.search}`);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("cache-control"), "no-store");
  assert.match(pageRes.headers.get("permissions-policy") ?? "", /publickey-credentials-get/);
  assert.match(pageRes.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  const html = await pageRes.text();
  assert.match(html, /src="\/mobile\/auth\.js"/);
  assert.doesNotMatch(html, /<script>[^<]+<\/script>/);
  const csrf = parseCsrfFromHtml(html);
  const txCookie = extractCookiePair(pageRes.headers.get("set-cookie"));
  const txId = authUrl.searchParams.get("tx")!;

  const chalRes = await fx.call("/api/mobile/auth/challenge", {
    method: "POST",
    headers: {
      origin: fx.origin,
      cookie: txCookie,
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: txId, address: account.address }),
  });
  assert.equal(chalRes.status, 200);
  const chal = (await chalRes.json()) as { id: string; message: string };
  const signature = await account.signMessage({ message: chal.message });

  const authRes = await fx.call("/api/mobile/auth/authorize", {
    method: "POST",
    headers: {
      origin: fx.origin,
      cookie: txCookie,
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: txId, id: chal.id, signature }),
  });
  assert.equal(authRes.status, 200);
  assert.match(authRes.headers.get("set-cookie") ?? "", /__Host-pirate_mobile_tx=;.*Max-Age=0/);
  const { redirectUri } = (await authRes.json()) as { redirectUri: string };
  const parsed = new URL(redirectUri);
  assert.equal(`${parsed.origin}${parsed.pathname}`, `${fx.origin}/mobile/callback`);
  return {
    code: parsed.searchParams.get("code")!,
    state: parsed.searchParams.get("state")!,
    redirectUri,
    challengeId: chal.id,
  };
}

test("0033_mobile_auth.sql is excluded from ordinary communityMigrations and opt-in only", async () => {
  const dir = new URL("../../apps/community-wizard/infra/migrations/", import.meta.url);
  const files = (await readdir(dir)).filter((name) => name.endsWith(".sql"));
  assert.ok(files.includes(MOBILE_AUTH_MIGRATION));

  const ordinary = communityMigrations(files, {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    publicationConsent: true,
    rewardClosure: true,
    media: true,
    dance: true,
    privateDance: true,
    liveSwarm: true,
    livePaid: true,
    studyGraderV5: true,
    quicknet: true,
    drawingSender: true,
  });
  assert.equal(ordinary.includes(MOBILE_AUTH_MIGRATION), false);

  const optedIn = communityMigrations(files, {
    rewards: false,
    ownerPublishing: false,
    v4: false,
    mobileAuth: true,
  });
  assert.equal(optedIn.includes(MOBILE_AUTH_MIGRATION), true);
});

test("Association routes and config validation enforce 404 unconfigured, 503 malformed, 403 wrong host, and exact schemas", async (t) => {
  const fx = await createMountedMobileFixture({ clientsJson: undefined });
  t.after(() => fx.dispose());

  for (const path of [
    "/.well-known/assetlinks.json",
    "/.well-known/apple-app-site-association",
    "/mobile/callback",
    "/mobile/auth?tx=" + "a".repeat(64),
  ]) {
    const res = await fx.call(path);
    assert.equal(res.status, 404, `unconfigured ${path} must 404`);
  }

  // Wrong host always returns 403 wrong_community_host.
  const wrongHost = await fx.call("/.well-known/assetlinks.json", {}, "https://evil.example");
  assert.equal(wrongHost.status, 403);
  assert.deepEqual(await wrongHost.json(), { error: "wrong_community_host" });

  // Malformed configs fail closed with 503.
  const badConfigs = [
    "{not json",
    "[]",
    JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Bad Redirect",
        redirectUri: `${fx.origin}/wrong`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
    ]),
    JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Bad Scope",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["posts:write"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
    ]),
    JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "App 1",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
      {
        clientId: "club.pirate.e2e.second",
        platform: "android",
        displayName: "App 2 Overlapping Android",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
    ]),
    JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Secret Forbidden",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
        clientSecret: "nope",
      },
    ]),
  ];
  for (const bad of badConfigs) {
    fx.setClientsJson(bad);
    const res = await fx.call("/.well-known/assetlinks.json");
    assert.equal(res.status, 503, `malformed config must 503: ${bad}`);
  }

  // Valid Android + iOS config serves exact association files without CORS wildcard or redirects.
  fx.setClientsJson(
    JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Pirate Test Club",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
      {
        clientId: IOS_CLIENT_ID,
        platform: "ios",
        displayName: "Pirate Test Club iOS",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        iosAppId: IOS_APP_ID,
      },
    ]),
  );

  const assetLinks = await fx.call("/.well-known/assetlinks.json");
  assert.equal(assetLinks.status, 200);
  assert.equal(assetLinks.headers.get("access-control-allow-origin"), null);
  assert.equal(assetLinks.headers.get("cache-control"), "no-store");
  assert.deepEqual(await assetLinks.json(), [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: ANDROID_CLIENT_ID,
        sha256_cert_fingerprints: [TEST_FINGERPRINT],
      },
    },
  ]);

  const aasa = await fx.call("/.well-known/apple-app-site-association");
  assert.equal(aasa.status, 200);
  assert.deepEqual(await aasa.json(), {
    applinks: {
      apps: [],
      details: [{ appID: IOS_APP_ID, paths: ["/mobile/callback"] }],
    },
  });

  // Callback fallback page echoes no code/state, sets no-store & no-referrer.
  const cb = await fx.call("/mobile/callback?code=secretcode123&state=secretstate456");
  assert.equal(cb.status, 200);
  assert.equal(cb.headers.get("cache-control"), "no-store");
  assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
  const cbText = await cb.text();
  assert.doesNotMatch(cbText, /secretcode123|secretstate456/);
});

test("Full Stage 2 happy path: start, browser SIWE, code exchange, DPoP session, refresh rotation, logout, and zero web session rows", async (t) => {
  const fx = await createMountedMobileFixture({ origin: "https://listener.test:8443" });
  t.after(() => fx.dispose());

  const dpop = await createDpopSigner();
  const state = randomB64url(32);
  const verifier = randomB64url(32);
  const challenge = await sha256Base64Url(verifier);

  // 1. Start transaction
  const startRes = await fx.call("/api/mobile/auth/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      clientId: ANDROID_CLIENT_ID,
      redirectUri: `${fx.origin}/mobile/callback`,
      communityId: fx.communityId,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      jkt: dpop.jkt,
      scope: "session:read",
    }),
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.headers.get("set-cookie"), null);
  const started = (await startRes.json()) as {
    transactionId: string;
    authorizationUrl: string;
    expiresIn: number;
  };
  assert.match(started.transactionId, /^[a-f0-9]{64}$/);
  assert.equal(started.authorizationUrl, `${fx.origin}/mobile/auth?tx=${started.transactionId}`);
  assert.equal(started.expiresIn, 300);

  // 2. Browser script route serves the verified same-origin MOSS bridge bundle and executes cleanly.
  const jsRes = await fx.call("/mobile/auth.js");
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);
  const jsBody = await jsRes.text();
  assert.equal(createHash("sha256").update(jsBody, "utf8").digest("hex"), MOBILE_AUTH_BRIDGE_SHA256);
  const listeners = new Map<string, () => Promise<void> | void>();
  const posted: Array<{ path: string; csrf: string | null; body: Record<string, unknown> }> = [];
  let navigatedTo = "";
  const cancelBtn = {
    disabled: false,
    addEventListener(event: string, fn: () => Promise<void> | void) {
      if (event === "click") listeners.set("cancel", fn);
    },
  };
  const approveBtn = {
    disabled: false,
    addEventListener(event: string, fn: () => Promise<void> | void) {
      if (event === "click") listeners.set("approve", fn);
    },
  };
  const returnLink = { href: "", style: { display: "none" } };
  const statusEl = { textContent: "" };
  const rootEl = {
    getAttribute(attr: string) {
      if (attr === "data-tx") return started.transactionId;
      if (attr === "data-csrf") return "a".repeat(64);
      if (attr === "data-origin") return fx.origin;
      return null;
    },
  };
  const elements: Record<string, unknown> = {
    "mobile-auth": rootEl,
    cancel: cancelBtn,
    approve: approveBtn,
    "return-link": returnLink,
    status: statusEl,
  };
  const appendedIframes: Array<{ src: string; allow: string }> = [];
  const sandboxTimers: Array<ReturnType<typeof setTimeout>> = [];
  const trackedSetTimeout = (fn: () => void, ms?: number) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    sandboxTimers.push(handle);
    return handle;
  };
  const sandboxWindow = {
    location: { assign(uri: string) { navigatedTo = uri; } },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: trackedSetTimeout,
    clearTimeout,
  };
  const sandbox = {
    window: sandboxWindow,
    self: sandboxWindow,
    crypto: globalThis.crypto,
    document: {
      getElementById: (id: string) => elements[id] ?? null,
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          src: "",
          allow: "",
          style: {} as Record<string, string>,
          setAttribute(k: string, v: string) {
            if (k === "allow") this.allow = v;
          },
          contentWindow: { postMessage() {} },
          remove() {},
        };
      },
      body: {
        appendChild(el: { tagName?: string; src?: string; allow?: string }) {
          if (el.tagName === "IFRAME") {
            appendedIframes.push({ src: el.src ?? "", allow: el.allow ?? "" });
          }
          return el;
        },
      },
    },
    fetch: async (path: string, init?: { headers?: Record<string, string>; body?: string }) => {
      posted.push({
        path,
        csrf: init?.headers?.["x-csrf-token"] ?? null,
        body: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ redirectUri: `${fx.origin}/mobile/callback?error=access_denied&state=${state}` }),
      };
    },
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout,
    URL,
  };
  vm.runInNewContext(jsBody, sandbox, { filename: "mobile-auth-bridge.js" });
  assert.ok(listeners.has("approve") && listeners.has("cancel"), "bridge must bind approve and cancel handlers");
  await listeners.get("cancel")!();
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.path, "/api/mobile/auth/authorize");
  assert.equal(posted[0]!.csrf, "a".repeat(64));
  assert.deepEqual(posted[0]!.body, { transactionId: started.transactionId, action: "cancel" });
  assert.equal(navigatedTo, `${fx.origin}/mobile/callback?error=access_denied&state=${state}`);
  assert.equal(returnLink.href, navigatedTo);
  // Triggering approve invokes @megaeth-labs/wallet-sdk initialise(), which mounts the MOSS iframe.
  void listeners.get("approve")!();
  await new Promise((resolveTick) => setTimeout(resolveTick, 20));
  for (const timer of sandboxTimers) clearTimeout(timer);
  assert.equal(appendedIframes.length, 1, "expected MOSS SDK to mount iframe on approve");
  assert.equal(new URL(appendedIframes[0]!.src).hostname.endsWith("megaeth.com"), true);

  // 3. Browser bind + SIWE + authorize
  const { code, state: returnedState } = await runBrowserApprove(fx, started.authorizationUrl, walletA);
  assert.equal(returnedState, state);
  assert.match(code, /^[a-f0-9]{64}$/);

  // Confirm ZERO web session rows or V4 authorizations were created!
  assert.equal(await fx.tableCount("community_sessions"), 0);
  assert.equal(await fx.tableCount("login_challenges"), 0);

  // 4. Token exchange (authorization_code)
  const tokenUri = `${fx.origin}/api/mobile/auth/token`;
  const tokenProof1 = await dpop.sign({
    htm: "POST",
    htu: tokenUri,
    iat: Math.floor(fx.now() / 1000),
  });
  const tokenRes = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json", dpop: tokenProof1 },
    body: JSON.stringify({
      grant_type: "authorization_code",
      clientId: ANDROID_CLIENT_ID,
      redirectUri: `${fx.origin}/mobile/callback`,
      code,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.headers.get("set-cookie"), null);
  const grant1 = (await tokenRes.json()) as {
    token_type: string;
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_expires_in: number;
    scope: string;
  };
  assert.equal(grant1.token_type, "DPoP");
  assert.equal(grant1.expires_in, 300);
  assert.equal(grant1.refresh_expires_in, 30 * 86400);
  assert.equal(grant1.scope, "session:read");
  assert.match(grant1.access_token, /^[a-f0-9]{64}$/);
  assert.match(grant1.refresh_token, /^[a-f0-9]{64}$/);

  // 5. Session read with access-bound DPoP proof (ath)
  const sessionUri = `${fx.origin}/api/mobile/session`;
  const sessionProof1 = await dpop.sign({
    htm: "GET",
    htu: sessionUri,
    iat: Math.floor(fx.now() / 1000),
    ath: await sha256Base64Url(grant1.access_token),
  });
  const sessRes1 = await fx.call("/api/mobile/session", {
    method: "GET",
    headers: {
      authorization: `DPoP ${grant1.access_token}`,
      dpop: sessionProof1,
    },
  });
  assert.equal(sessRes1.status, 200);
  const sess1 = (await sessRes1.json()) as {
    communityId: string;
    origin: string;
    accountId: string;
    authorId: string;
    wallet: string;
    scope: string;
  };
  assert.equal(sess1.communityId, fx.communityId);
  assert.equal(sess1.origin, fx.origin);
  assert.equal(sess1.wallet, walletA.address.toLowerCase());
  assert.equal(sess1.scope, "session:read");
  assert.match(sess1.authorId, /^0x[a-f0-9]{64}$/);

  // 6. Access expires after 301s -> session returns 401 -> refresh rotates tokens -> new session succeeds!
  fx.advanceMs(301_000);
  const expiredProof = await dpop.sign({
    htm: "GET",
    htu: sessionUri,
    iat: Math.floor(fx.now() / 1000),
    ath: await sha256Base64Url(grant1.access_token),
  });
  assert.equal(
    (
      await fx.call("/api/mobile/session", {
        method: "GET",
        headers: { authorization: `DPoP ${grant1.access_token}`, dpop: expiredProof },
      })
    ).status,
    401,
  );

  const refreshProof = await dpop.sign({
    htm: "POST",
    htu: tokenUri,
    iat: Math.floor(fx.now() / 1000),
  });
  const refreshRes = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json", dpop: refreshProof },
    body: JSON.stringify({
      grant_type: "refresh_token",
      clientId: ANDROID_CLIENT_ID,
      refresh_token: grant1.refresh_token,
    }),
  });
  assert.equal(refreshRes.status, 200);
  const grant2 = (await refreshRes.json()) as typeof grant1;
  assert.notEqual(grant2.access_token, grant1.access_token);
  assert.notEqual(grant2.refresh_token, grant1.refresh_token);
  assert.ok(grant2.refresh_expires_in <= 30 * 86400 - 301);

  const sessionProof2 = await dpop.sign({
    htm: "GET",
    htu: sessionUri,
    iat: Math.floor(fx.now() / 1000),
    ath: await sha256Base64Url(grant2.access_token),
  });
  const sessRes2 = await fx.call("/api/mobile/session", {
    method: "GET",
    headers: { authorization: `DPoP ${grant2.access_token}`, dpop: sessionProof2 },
  });
  assert.equal(sessRes2.status, 200);
  assert.deepEqual(await sessRes2.json(), sess1);

  // 7. Logout works even after access expiry and revokes family immediately.
  fx.advanceMs(301_000);
  const logoutUri = `${fx.origin}/api/mobile/auth/logout`;
  const logoutProof = await dpop.sign({
    htm: "POST",
    htu: logoutUri,
    iat: Math.floor(fx.now() / 1000),
  });
  const logoutRes = await fx.call("/api/mobile/auth/logout", {
    method: "POST",
    headers: { "content-type": "application/json", dpop: logoutProof },
    body: JSON.stringify({
      clientId: ANDROID_CLIENT_ID,
      refresh_token: grant2.refresh_token,
    }),
  });
  assert.equal(logoutRes.status, 204);

  // Refresh after logout is rejected.
  const postLogoutRefresh = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      clientId: ANDROID_CLIENT_ID,
      refresh_token: grant2.refresh_token,
    }),
  });
  assert.equal(postLogoutRefresh.status, 400);
  assert.deepEqual(await postLogoutRefresh.json(), { error: "invalid_grant" });
  assert.equal(await fx.tableCount("community_sessions"), 0);
});

test("Security invariants: reuse revocation, concurrency races, DPoP checks, cookie/CSRF/web isolation, cancel, and cascade removal", async (t) => {
  const fx = await createMountedMobileFixture();
  t.after(() => fx.dispose());

  const dpop = await createDpopSigner();
  const otherDpop = await createDpopSigner();
  const tokenUri = `${fx.origin}/api/mobile/auth/token`;
  const sessionUri = `${fx.origin}/api/mobile/session`;

  const startTx = async (signer = dpop) => {
    const state = randomB64url(32);
    const verifier = randomB64url(32);
    const res = await fx.call("/api/mobile/auth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${fx.origin}/mobile/callback`,
        communityId: fx.communityId,
        state,
        code_challenge: await sha256Base64Url(verifier),
        code_challenge_method: "S256",
        jkt: signer.jkt,
        scope: "session:read",
      }),
    });
    assert.equal(res.status, 200);
    return { ...((await res.json()) as { transactionId: string; authorizationUrl: string }), state, verifier };
  };

  // A. Native endpoints refuse Cookie headers.
  const cookieStart = await fx.call("/api/mobile/auth/start", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "__Host-community_session=deadbeef" },
    body: JSON.stringify({}),
  });
  assert.equal(cookieStart.status, 400);
  assert.deepEqual(await cookieStart.json(), { error: "invalid_request" });

  // B. Browser cancel flow creates zero accounts and locks the transaction.
  const txCancel = await startTx();
  const cancelPage = await fx.call(`/mobile/auth?tx=${txCancel.transactionId}`);
  const cancelCsrf = parseCsrfFromHtml(await cancelPage.text());
  const cancelCookie = extractCookiePair(cancelPage.headers.get("set-cookie"));

  // A second browser without the binding cookie cannot reopen a bound tx.
  const hijackOpen = await fx.call(`/mobile/auth?tx=${txCancel.transactionId}`);
  assert.equal(hijackOpen.status, 403);

  // Missing CSRF or wrong Origin on browser POST is refused.
  const badOrigin = await fx.call("/api/mobile/auth/authorize", {
    method: "POST",
    headers: {
      origin: "https://attacker.example",
      cookie: cancelCookie,
      "x-csrf-token": cancelCsrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: txCancel.transactionId, action: "cancel" }),
  });
  assert.equal(badOrigin.status, 403);

  const badCsrf = await fx.call("/api/mobile/auth/authorize", {
    method: "POST",
    headers: {
      origin: fx.origin,
      cookie: cancelCookie,
      "x-csrf-token": "f".repeat(64),
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: txCancel.transactionId, action: "cancel" }),
  });
  assert.equal(badCsrf.status, 403);

  const cancelRes = await fx.call("/api/mobile/auth/authorize", {
    method: "POST",
    headers: {
      origin: fx.origin,
      cookie: cancelCookie,
      "x-csrf-token": cancelCsrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: txCancel.transactionId, action: "cancel" }),
  });
  assert.equal(cancelRes.status, 200);
  const cancelUrl = new URL(((await cancelRes.json()) as { redirectUri: string }).redirectUri);
  assert.equal(cancelUrl.searchParams.get("error"), "access_denied");
  assert.equal(cancelUrl.searchParams.get("state"), txCancel.state);
  assert.equal(await fx.tableCount("community_accounts"), 0);

  // C. Superseded challenge invalidation + web/mobile cross-rejection.
  const txCross = await startTx();
  const crossPage = await fx.call(`/mobile/auth?tx=${txCross.transactionId}`);
  const crossCsrf = parseCsrfFromHtml(await crossPage.text());
  const crossCookie = extractCookiePair(crossPage.headers.get("set-cookie"));

  const c1 = (await (
    await fx.call("/api/mobile/auth/challenge", {
      method: "POST",
      headers: {
        origin: fx.origin,
        cookie: crossCookie,
        "x-csrf-token": crossCsrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ transactionId: txCross.transactionId, address: walletA.address }),
    })
  ).json()) as { id: string; message: string };

  const c2 = (await (
    await fx.call("/api/mobile/auth/challenge", {
      method: "POST",
      headers: {
        origin: fx.origin,
        cookie: crossCookie,
        "x-csrf-token": crossCsrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ transactionId: txCross.transactionId, address: walletA.address }),
    })
  ).json()) as { id: string; message: string };

  // Superseded c1 cannot authorize!
  const c1Sig = await walletA.signMessage({ message: c1.message });
  assert.equal(
    (
      await fx.call("/api/mobile/auth/authorize", {
        method: "POST",
        headers: {
          origin: fx.origin,
          cookie: crossCookie,
          "x-csrf-token": crossCsrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transactionId: txCross.transactionId, id: c1.id, signature: c1Sig }),
      })
    ).status,
    400,
  );

  // Mobile challenge c2 cannot complete web /api/auth/verify!
  const c2Sig = await walletA.signMessage({ message: c2.message });
  assert.equal(
    (
      await fx.call("/api/auth/verify", {
        method: "POST",
        headers: { origin: fx.origin, "content-type": "application/json" },
        body: JSON.stringify({ id: c2.id, signature: c2Sig }),
      })
    ).status,
    401,
  );

  // Web challenge cannot authorize mobile!
  const webChal = (await (
    await fx.call("/api/auth/challenge", {
      method: "POST",
      headers: { origin: fx.origin, "content-type": "application/json" },
      body: JSON.stringify({ address: walletA.address }),
    })
  ).json()) as { id: string; message: string };
  const webSig = await walletA.signMessage({ message: webChal.message });
  assert.equal(
    (
      await fx.call("/api/mobile/auth/authorize", {
        method: "POST",
        headers: {
          origin: fx.origin,
          cookie: crossCookie,
          "x-csrf-token": crossCsrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transactionId: txCross.transactionId, id: webChal.id, signature: webSig }),
      })
    ).status,
    400,
  );

  // Existing web login still works intact!
  const webVerifyRes = await fx.call("/api/auth/verify", {
    method: "POST",
    headers: { origin: fx.origin, "content-type": "application/json" },
    body: JSON.stringify({ id: webChal.id, signature: webSig }),
  });
  assert.equal(webVerifyRes.status, 200);
  assert.equal(await fx.tableCount("community_sessions"), 1);

  // Bad signature on c2 returns 403 access_denied without consuming c2.
  const wrongWalletSig = await walletB.signMessage({ message: c2.message });
  assert.equal(
    (
      await fx.call("/api/mobile/auth/authorize", {
        method: "POST",
        headers: {
          origin: fx.origin,
          cookie: crossCookie,
          "x-csrf-token": crossCsrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          transactionId: txCross.transactionId,
          id: c2.id,
          signature: wrongWalletSig,
        }),
      })
    ).status,
    403,
  );

  // Real c2 signature succeeds!
  const okAuth = await fx.call("/api/mobile/auth/authorize", {
    method: "POST",
    headers: {
      origin: fx.origin,
      cookie: crossCookie,
      "x-csrf-token": crossCsrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: txCross.transactionId, id: c2.id, signature: c2Sig }),
  });
  assert.equal(okAuth.status, 200);
  const okCode = new URL(((await okAuth.json()) as { redirectUri: string }).redirectUri).searchParams.get("code")!;

  // D. PKCE wrong verifier, wrong DPoP key, DPoP replay, stale iat, wrong htu, and concurrent code redemption race.
  assert.equal(
    (
      await fx.call("/api/mobile/auth/token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
        },
        body: JSON.stringify({
          grant_type: "authorization_code",
          clientId: ANDROID_CLIENT_ID,
          redirectUri: `${fx.origin}/mobile/callback`,
          code: okCode,
          code_verifier: randomB64url(32),
        }),
      })
    ).status,
    400,
  );

  assert.equal(
    (
      await fx.call("/api/mobile/auth/token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          dpop: await otherDpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
        },
        body: JSON.stringify({
          grant_type: "authorization_code",
          clientId: ANDROID_CLIENT_ID,
          redirectUri: `${fx.origin}/mobile/callback`,
          code: okCode,
          code_verifier: txCross.verifier,
        }),
      })
    ).status,
    400,
  );

  // Stale iat (>60s) and wrong htu -> 400 invalid_dpop_proof.
  const staleRes = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) - 90 }),
    },
    body: JSON.stringify({}),
  });
  assert.equal(staleRes.status, 400);
  assert.deepEqual(await staleRes.json(), { error: "invalid_dpop_proof" });

  // Concurrent code redemption: exactly one wins and exactly one family exists.
  const [raceA, raceB] = await Promise.all([
    fx.call("/api/mobile/auth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${fx.origin}/mobile/callback`,
        code: okCode,
        code_verifier: txCross.verifier,
      }),
    }),
    fx.call("/api/mobile/auth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${fx.origin}/mobile/callback`,
        code: okCode,
        code_verifier: txCross.verifier,
      }),
    }),
  ]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, [200, 400]);
  assert.equal(await fx.tableCount("mobile_token_families"), 1);
  const winningGrant = (await (raceA.status === 200 ? raceA : raceB).json()) as {
    access_token: string;
    refresh_token: string;
  };

  // E. DPoP replay check & ath mismatch on /api/mobile/session.
  const reusedJti = randomB64url(16);
  const sessProofOk = await dpop.sign({
    htm: "GET",
    htu: sessionUri,
    iat: Math.floor(fx.now() / 1000),
    jti: reusedJti,
    ath: await sha256Base64Url(winningGrant.access_token),
  });
  assert.equal(
    (
      await fx.call("/api/mobile/session", {
        method: "GET",
        headers: { authorization: `DPoP ${winningGrant.access_token}`, dpop: sessProofOk },
      })
    ).status,
    200,
  );
  // Exact same DPoP jti replayed -> 400 invalid_dpop_proof!
  const replayRes = await fx.call("/api/mobile/session", {
    method: "GET",
    headers: { authorization: `DPoP ${winningGrant.access_token}`, dpop: sessProofOk },
  });
  assert.equal(replayRes.status, 400);
  assert.deepEqual(await replayRes.json(), { error: "invalid_dpop_proof" });

  // Wrong ath -> 401 invalid_token!
  const wrongAth = await fx.call("/api/mobile/session", {
    method: "GET",
    headers: {
      authorization: `DPoP ${winningGrant.access_token}`,
      dpop: await dpop.sign({
        htm: "GET",
        htu: sessionUri,
        iat: Math.floor(fx.now() / 1000),
        ath: await sha256Base64Url("0".repeat(64)),
      }),
    },
  });
  assert.equal(wrongAth.status, 401);
  assert.deepEqual(await wrongAth.json(), { error: "invalid_token" });

  // F. Refresh rotation + consumed refresh reuse revokes entire family immediately!
  const rot1Res = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      clientId: ANDROID_CLIENT_ID,
      refresh_token: winningGrant.refresh_token,
    }),
  });
  assert.equal(rot1Res.status, 200);
  const rot1 = (await rot1Res.json()) as { access_token: string; refresh_token: string };

  // Replay consumed gen-1 refresh token -> 400 invalid_grant + revokes entire family!
  const reuseRes = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      clientId: ANDROID_CLIENT_ID,
      refresh_token: winningGrant.refresh_token,
    }),
  });
  assert.equal(reuseRes.status, 400);
  assert.deepEqual(await reuseRes.json(), { error: "invalid_grant" });

  // Active gen-2 access token is now immediately revoked (401) and gen-2 refresh token is rejected (400)!
  assert.equal(
    (
      await fx.call("/api/mobile/session", {
        method: "GET",
        headers: {
          authorization: `DPoP ${rot1.access_token}`,
          dpop: await dpop.sign({
            htm: "GET",
            htu: sessionUri,
            iat: Math.floor(fx.now() / 1000),
            ath: await sha256Base64Url(rot1.access_token),
          }),
        },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fx.call("/api/mobile/auth/token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          clientId: ANDROID_CLIENT_ID,
          refresh_token: rot1.refresh_token,
        }),
      })
    ).status,
    400,
  );

  // G. Account / credential binding removal cascades under PRAGMA foreign_keys = ON and kills mobile sessions.
  const txCascade = await startTx();
  const approvedCascade = await runBrowserApprove(fx, txCascade.authorizationUrl, walletB);
  const cascadeGrant = (await (
    await fx.call("/api/mobile/auth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${fx.origin}/mobile/callback`,
        code: approvedCascade.code,
        code_verifier: txCascade.verifier,
      }),
    })
  ).json()) as { access_token: string; refresh_token: string };

  // Remove walletB binding with foreign keys enabled -> cascades mobile rows cleanly!
  await fx.db.batch([
    fx.db.prepare("PRAGMA foreign_keys = ON"),
    fx.db
      .prepare("DELETE FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?")
      .bind(walletB.address.toLowerCase()),
  ]);

  assert.equal(
    (
      await fx.call("/api/mobile/session", {
        method: "GET",
        headers: {
          authorization: `DPoP ${cascadeGrant.access_token}`,
          dpop: await dpop.sign({
            htm: "GET",
            htu: sessionUri,
            iat: Math.floor(fx.now() / 1000),
            ath: await sha256Base64Url(cascadeGrant.access_token),
          }),
        },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fx.call("/api/mobile/auth/token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          clientId: ANDROID_CLIENT_ID,
          refresh_token: cascadeGrant.refresh_token,
        }),
      })
    ).status,
    400,
  );

  // H. Removing clientId from MOBILE_APP_CLIENTS_JSON disables future use of that client.
  const txRemoved = await startTx();
  const approvedRemoved = await runBrowserApprove(fx, txRemoved.authorizationUrl, walletA);
  const removedGrant = (await (
    await fx.call("/api/mobile/auth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${fx.origin}/mobile/callback`,
        code: approvedRemoved.code,
        code_verifier: txRemoved.verifier,
      }),
    })
  ).json()) as { access_token: string; refresh_token: string };

  // Keep only iOS client configured -> Android client is immediately rejected on session & refresh.
  fx.setClientsJson(
    JSON.stringify([
      {
        clientId: IOS_CLIENT_ID,
        platform: "ios",
        displayName: "Pirate Test Club iOS",
        redirectUri: `${fx.origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        iosAppId: IOS_APP_ID,
      },
    ]),
  );
  assert.equal(
    (
      await fx.call("/api/mobile/session", {
        method: "GET",
        headers: {
          authorization: `DPoP ${removedGrant.access_token}`,
          dpop: await dpop.sign({
            htm: "GET",
            htu: sessionUri,
            iat: Math.floor(fx.now() / 1000),
            ath: await sha256Base64Url(removedGrant.access_token),
          }),
        },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fx.call("/api/mobile/auth/token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          clientId: ANDROID_CLIENT_ID,
          refresh_token: removedGrant.refresh_token,
        }),
      })
    ).status,
    400,
  );
});

test("Web2 mobile auth routes fail closed when ordinary sign-in does not support the community origin", async (t) => {
  for (const [host, supported] of [
    ["site.hns-test", false],
    ["site-test.example", true],
  ] as const) {
    const origin = `https://${host}`;
    const runtime = await communityRuntime();
    t.after(() => runtime.dispose());
    const sql = await readFile(
      new URL("../../apps/community-wizard/infra/migrations/0033_mobile_auth.sql", import.meta.url),
      "utf8",
    );
    await runtime.db.batch(
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => runtime.db.prepare(s)),
    );
    const { config, profile } = await web2DirectoryFixture(1, "", undefined, {
      chainId: 6343,
      controller: fixtureAddress("4"),
    });
    config.app.origin = origin;
    config.feed.endpoint = `${origin}/api/feed`;
    const clientsJson = JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Web2 Origin Test",
        redirectUri: `${origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
      {
        clientId: IOS_CLIENT_ID,
        platform: "ios",
        displayName: "Web2 Origin Test iOS",
        redirectUri: `${origin}/mobile/callback`,
        allowedScopes: ["session:read"],
        iosAppId: IOS_APP_ID,
      },
    ]);
    let currentTimeMs = Date.now();
    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      COMMUNITY_NAME: config.app.label,
      APPLICATION_PROFILE_HASH: fixtureHash("a"),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify({
        schema: "pirate.community-deployment/2",
        name: config.app.label,
        origin,
        planId: "a".repeat(64),
        postingPeriod: "2026-12",
        rpcUrl: "https://rpc.example",
        ipfsGateways: ["https://ipfs.example"],
        managedOrigin: "https://managed.example",
        directoryProfile: web2ProfileDocument(profile),
        posts: { address: config.postsContract, runtimeCodeHash: fixtureHash("b"), deploymentBlock: "1" },
        freshness: { maxSafeBlockAgeSeconds: "300" },
      }),
      MOBILE_APP_CLIENTS_JSON: undefined as string | undefined,
    } as unknown as CommunityEnv;
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(`${origin}${path}`, init), env, {
        configuration: async () => config,
        freshConfiguration: async () => config,
        verifyLogin: verifyLoginOffline,
        creatorHealth: async () => false,
        now: () => currentTimeMs,
      });

    // Unconfigured mobile clients stay 404 even on an unsupported origin.
    assert.equal((await call("/.well-known/assetlinks.json")).status, 404);
    assert.equal((await call("/api/mobile/auth/start", { method: "POST" })).status, 404);

    // Enable mobile clients and verify capabilities agree with mobile auth gating.
    (env as { MOBILE_APP_CLIENTS_JSON?: string }).MOBILE_APP_CLIENTS_JSON = clientsJson;
    const caps = (await (await call("/api/capabilities/opening")).json()) as { signIn: boolean };
    assert.equal(caps.signIn, supported, `capabilities.signIn mismatch for ${host}`);

    const dpop = await createDpopSigner();
    const verifier = randomB64url(32);
    const startBody = JSON.stringify({
      clientId: ANDROID_CLIENT_ID,
      redirectUri: `${origin}/mobile/callback`,
      communityId: config.communityId,
      state: randomB64url(32),
      code_challenge: await sha256Base64Url(verifier),
      code_challenge_method: "S256",
      jkt: dpop.jkt,
      scope: "session:read",
    });

    if (!supported) {
      for (const [method, path] of [
        ["GET", "/.well-known/assetlinks.json"],
        ["GET", "/.well-known/apple-app-site-association"],
        ["GET", "/mobile/auth?tx=" + "a".repeat(64)],
        ["GET", "/mobile/auth.js"],
        ["GET", "/mobile/callback"],
        ["POST", "/api/mobile/auth/start"],
        ["POST", "/api/mobile/auth/challenge"],
        ["POST", "/api/mobile/auth/authorize"],
        ["POST", "/api/mobile/auth/token"],
        ["GET", "/api/mobile/session"],
        ["POST", "/api/mobile/auth/logout"],
      ] as const) {
        const res = await call(path, {
          method,
          ...(method === "POST"
            ? { headers: { "content-type": "application/json", origin }, body: startBody }
            : {}),
        });
        assert.equal(res.status, 503, `unsupported origin ${host} must refuse ${method} ${path} with 503`);
        assert.deepEqual(await res.json(), { error: "sign_in_unavailable" });
      }
      const txCount = (
        await runtime.db.prepare("SELECT COUNT(*) AS n FROM mobile_auth_transactions").first<{ n: number }>()
      )!.n;
      assert.equal(txCount, 0);
    } else {
      assert.equal((await call("/.well-known/assetlinks.json")).status, 200);
      const startRes = await call("/api/mobile/auth/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: startBody,
      });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as { authorizationUrl: string };
      const authUrl = new URL(started.authorizationUrl);
      const pageRes = await call(`${authUrl.pathname}${authUrl.search}`);
      assert.equal(pageRes.status, 200);
      const csrf = parseCsrfFromHtml(await pageRes.text());
      const txCookie = extractCookiePair(pageRes.headers.get("set-cookie"));
      const txId = authUrl.searchParams.get("tx")!;
      const chalRes = await call("/api/mobile/auth/challenge", {
        method: "POST",
        headers: {
          origin,
          cookie: txCookie,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transactionId: txId, address: walletA.address }),
      });
      assert.equal(chalRes.status, 200);
    }
  }
});

test("Blocked accounts are refused on mobile authorize, code exchange, refresh, and session, while logout stays available", async (t) => {
  const fx = await createMountedMobileFixture();
  t.after(() => fx.dispose());

  const dpop = await createDpopSigner();
  const tokenUri = `${fx.origin}/api/mobile/auth/token`;
  const sessionUri = `${fx.origin}/api/mobile/session`;
  const logoutUri = `${fx.origin}/api/mobile/auth/logout`;

  const startTx = async () => {
    const state = randomB64url(32);
    const verifier = randomB64url(32);
    const res = await fx.call("/api/mobile/auth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${fx.origin}/mobile/callback`,
        communityId: fx.communityId,
        state,
        code_challenge: await sha256Base64Url(verifier),
        code_challenge_method: "S256",
        jkt: dpop.jkt,
        scope: "session:read",
      }),
    });
    assert.equal(res.status, 200);
    return {
      ...((await res.json()) as { transactionId: string; authorizationUrl: string }),
      state,
      verifier,
    };
  };

  // Sign in once so walletA has an accountId and live tokens.
  const tx1 = await startTx();
  const approved1 = await runBrowserApprove(fx, tx1.authorizationUrl, walletA);
  const grant1Res = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      clientId: ANDROID_CLIENT_ID,
      redirectUri: `${fx.origin}/mobile/callback`,
      code: approved1.code,
      code_verifier: tx1.verifier,
    }),
  });
  assert.equal(grant1Res.status, 200);
  const grant1 = (await grant1Res.json()) as { access_token: string; refresh_token: string };

  const sessBefore = await fx.call("/api/mobile/session", {
    method: "GET",
    headers: {
      authorization: `DPoP ${grant1.access_token}`,
      dpop: await dpop.sign({
        htm: "GET",
        htu: sessionUri,
        iat: Math.floor(fx.now() / 1000),
        ath: await sha256Base64Url(grant1.access_token),
      }),
    },
  });
  assert.equal(sessBefore.status, 200);
  const { accountId } = (await sessBefore.json()) as { accountId: string };

  // Also prepare a second authorized code BEFORE blocking, to test code-exchange refusal after block.
  const tx2 = await startTx();
  const approved2 = await runBrowserApprove(fx, tx2.authorizationUrl, walletA);

  // Block walletA in karaoke_state.
  await fx.db
    .prepare("INSERT OR REPLACE INTO karaoke_state(key, value) VALUES(?, ?)")
    .bind(blockKey(accountId), JSON.stringify({ blockedAt: fx.now() }))
    .run();

  // 1. /api/mobile/session refuses with 403 account_blocked.
  const sessBlocked = await fx.call("/api/mobile/session", {
    method: "GET",
    headers: {
      authorization: `DPoP ${grant1.access_token}`,
      dpop: await dpop.sign({
        htm: "GET",
        htu: sessionUri,
        iat: Math.floor(fx.now() / 1000),
        ath: await sha256Base64Url(grant1.access_token),
      }),
    },
  });
  assert.equal(sessBlocked.status, 403);
  assert.deepEqual(await sessBlocked.json(), { error: "account_blocked" });

  // 2. Refresh token refuses with 403 account_blocked without revoking the family.
  const refreshBlocked = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      clientId: ANDROID_CLIENT_ID,
      refresh_token: grant1.refresh_token,
    }),
  });
  assert.equal(refreshBlocked.status, 403);
  assert.deepEqual(await refreshBlocked.json(), { error: "account_blocked" });

  // 3. Previously authorized code exchange refuses with 403 account_blocked.
  const redeemBlocked = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      clientId: ANDROID_CLIENT_ID,
      redirectUri: `${fx.origin}/mobile/callback`,
      code: approved2.code,
      code_verifier: tx2.verifier,
    }),
  });
  assert.equal(redeemBlocked.status, 403);
  assert.deepEqual(await redeemBlocked.json(), { error: "account_blocked" });
  assert.equal(await fx.tableCount("mobile_token_families"), 1);

  // 4. Fresh browser authorize refuses with 403 account_blocked and does not authorize the transaction.
  const tx3 = await startTx();
  const page3 = await fx.call(`/mobile/auth?tx=${tx3.transactionId}`);
  const csrf3 = parseCsrfFromHtml(await page3.text());
  const cookie3 = extractCookiePair(page3.headers.get("set-cookie"));
  const chal3 = (await (
    await fx.call("/api/mobile/auth/challenge", {
      method: "POST",
      headers: {
        origin: fx.origin,
        cookie: cookie3,
        "x-csrf-token": csrf3,
        "content-type": "application/json",
      },
      body: JSON.stringify({ transactionId: tx3.transactionId, address: walletA.address }),
    })
  ).json()) as { id: string; message: string };
  const sig3 = await walletA.signMessage({ message: chal3.message });
  const authBlocked = await fx.call("/api/mobile/auth/authorize", {
    method: "POST",
    headers: {
      origin: fx.origin,
      cookie: cookie3,
      "x-csrf-token": csrf3,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionId: tx3.transactionId, id: chal3.id, signature: sig3 }),
  });
  assert.equal(authBlocked.status, 403);
  assert.deepEqual(await authBlocked.json(), { error: "account_blocked" });
  const tx3Status = await fx.db
    .prepare("SELECT status, code_hash FROM mobile_auth_transactions WHERE transaction_id=?")
    .bind(tx3.transactionId)
    .first<{ status: string; code_hash: string | null }>();
  assert.equal(tx3Status?.status, "bound");
  assert.equal(tx3Status?.code_hash, null);

  // 5. Logout remains usable while blocked (204) and revokes the family cleanly.
  const logoutWhileBlocked = await fx.call("/api/mobile/auth/logout", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: logoutUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      clientId: ANDROID_CLIENT_ID,
      refresh_token: grant1.refresh_token,
    }),
  });
  assert.equal(logoutWhileBlocked.status, 204);

  // Unblocking after logout still rejects the revoked refresh token as invalid_grant.
  await fx.db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(accountId)).run();
  const postLogoutRefresh = await fx.call("/api/mobile/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: await dpop.sign({ htm: "POST", htu: tokenUri, iat: Math.floor(fx.now() / 1000) }),
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      clientId: ANDROID_CLIENT_ID,
      refresh_token: grant1.refresh_token,
    }),
  });
  assert.equal(postLogoutRefresh.status, 400);
  assert.deepEqual(await postLogoutRefresh.json(), { error: "invalid_grant" });
});
