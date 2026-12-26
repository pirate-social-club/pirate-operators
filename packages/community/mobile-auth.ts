// Stage 2 native mobile authentication: RFC 8252 browser handoff, PKCE S256,
// RFC 9449 ES256 DPoP sender-constrained tokens, and atomic D1 refresh rotation.
// Creates zero web session rows and zero V4 publication authorizations.

import type { D1Database } from "@cloudflare/workers-types";
import { createSiweMessage } from "viem/siwe";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { ensureCommunityIdentity, type AuthContext, type VerifyLogin } from "./accounts.ts";
import { isBlocked } from "./blocks.ts";
import {
  CommunityError,
  bytes32,
  exact,
  hashText,
  insist,
  object,
  publicId,
  text,
  token,
} from "./common.ts";
import { equalTokens } from "./token-comparison.ts";

export const MOBILE_SCOPE_SESSION_READ = "session:read" as const;
export const MOBILE_SCOPE_STUDY_PRIVATE = "study:private" as const;
export const MOBILE_SCOPE_SET_READ_ONLY = MOBILE_SCOPE_SESSION_READ;
export const MOBILE_SCOPE_SET_STUDY_PRIVATE =
  `${MOBILE_SCOPE_SESSION_READ} ${MOBILE_SCOPE_STUDY_PRIVATE}` as const;
export type MobileScope =
  | typeof MOBILE_SCOPE_SESSION_READ
  | typeof MOBILE_SCOPE_STUDY_PRIVATE;
export type MobileScopeString =
  | typeof MOBILE_SCOPE_SET_READ_ONLY
  | typeof MOBILE_SCOPE_SET_STUDY_PRIVATE;
export type AllowedMobileScopes =
  | readonly [typeof MOBILE_SCOPE_SESSION_READ]
  | readonly [typeof MOBILE_SCOPE_SESSION_READ, typeof MOBILE_SCOPE_STUDY_PRIVATE];
export const MOBILE_CALLBACK_PATH = "/mobile/callback" as const;
export const MOBILE_TX_COOKIE_NAME = "__Host-pirate_mobile_tx" as const;

export const MOBILE_TX_TTL_SECONDS = 300;
export const MOBILE_CHALLENGE_TTL_SECONDS = 120;
export const MOBILE_CODE_TTL_SECONDS = 60;
export const MOBILE_ACCESS_TTL_SECONDS = 300;
export const MOBILE_FAMILY_TTL_SECONDS = 30 * 86400;
export const MOBILE_DPOP_MAX_SKEW_SECONDS = 60;
export const MOBILE_DPOP_REPLAY_TTL_SECONDS = 180;

const HEX_64 = /^[a-f0-9]{64}$/;
const ANDROID_PACKAGE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}$/;
const IOS_BUNDLE = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*){2,}$/;
const IOS_APP_ID = /^[A-Z0-9]{10}\.[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*){2,}$/;
const CERT_SHA256 = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const B64URL_UNPADDED = /^[A-Za-z0-9_-]+$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE_VALUE = /^[A-Za-z0-9_-]{32,128}$/;
const JTI_VALUE = /^[\x21-\x7e]{16,128}$/;
const SIGNATURE_HEX = /^0x[0-9a-f]+$/i;

export interface RegisteredAndroidMobileClient {
  readonly platform: "android";
  readonly clientId: string;
  readonly displayName: string;
  readonly redirectUri: string;
  readonly allowedScopes: AllowedMobileScopes;
  readonly androidSha256CertFingerprints: readonly string[];
}

export interface RegisteredIosMobileClient {
  readonly platform: "ios";
  readonly clientId: string;
  readonly displayName: string;
  readonly redirectUri: string;
  readonly allowedScopes: AllowedMobileScopes;
  readonly iosAppId: string;
}

export type RegisteredMobileClient =
  | RegisteredAndroidMobileClient
  | RegisteredIosMobileClient;

export function scopeIncludes(grantedScope: string, required: MobileScope): boolean {
  return grantedScope.split(" ").includes(required);
}

export function clientAllowsScope(
  client: RegisteredMobileClient,
  requestedScope: string,
): requestedScope is MobileScopeString {
  const scopes: readonly MobileScope[] = client.allowedScopes;
  if (requestedScope === MOBILE_SCOPE_SET_READ_ONLY) {
    return scopes.includes(MOBILE_SCOPE_SESSION_READ);
  }
  if (requestedScope === MOBILE_SCOPE_SET_STUDY_PRIVATE) {
    return (
      scopes.includes(MOBILE_SCOPE_SESSION_READ) &&
      scopes.includes(MOBILE_SCOPE_STUDY_PRIVATE)
    );
  }
  return false;
}

function fail(code: string, status = 400): never {
  throw new CommunityError(code, status);
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string, code: string, status = 400): Uint8Array<ArrayBuffer> {
  if (!value || !B64URL_UNPADDED.test(value) || value.length % 4 === 1) {
    fail(code, status);
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    fail(code, status);
  }
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  // Enforce canonical unpadded base64url (reject non-zero trailing pad bits).
  if (encodeBase64Url(out) !== value) {
    fail(code, status);
  }
  return out;
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return encodeBase64Url(new Uint8Array(digest));
}

export function parseMobileAppClients(
  raw: string | undefined,
  expectedOrigin: string,
): readonly RegisteredMobileClient[] | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("invalid_mobile_app_clients", 503);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 16) {
    fail("invalid_mobile_app_clients", 503);
  }
  const expectedRedirect = `${expectedOrigin}${MOBILE_CALLBACK_PATH}`;
  const seenIds = new Set<string>();
  let androidCount = 0;
  const out: RegisteredMobileClient[] = [];

  for (const item of parsed) {
    let record: Record<string, unknown>;
    try {
      record = object(item);
    } catch {
      fail("invalid_mobile_app_clients", 503);
    }
    const platform = record.platform;
    if (platform !== "android" && platform !== "ios") {
      fail("invalid_mobile_app_clients", 503);
    }
    try {
      exact(
        record,
        platform === "android"
          ? [
              "clientId",
              "platform",
              "displayName",
              "redirectUri",
              "allowedScopes",
              "androidSha256CertFingerprints",
            ]
          : ["clientId", "platform", "displayName", "redirectUri", "allowedScopes", "iosAppId"],
      );
    } catch {
      fail("invalid_mobile_app_clients", 503);
    }

    const clientId = typeof record.clientId === "string" ? record.clientId : "";
    const displayName = typeof record.displayName === "string" ? record.displayName.trim() : "";
    const redirectUri = typeof record.redirectUri === "string" ? record.redirectUri : "";
    const scopes = record.allowedScopes;

    let parsedScopes: AllowedMobileScopes | null = null;
    if (Array.isArray(scopes)) {
      if (scopes.length === 1 && scopes[0] === MOBILE_SCOPE_SESSION_READ) {
        parsedScopes = [MOBILE_SCOPE_SESSION_READ];
      } else if (
        scopes.length === 2 &&
        scopes[0] === MOBILE_SCOPE_SESSION_READ &&
        scopes[1] === MOBILE_SCOPE_STUDY_PRIVATE
      ) {
        parsedScopes = [MOBILE_SCOPE_SESSION_READ, MOBILE_SCOPE_STUDY_PRIVATE];
      }
    }

    if (
      !clientId ||
      clientId.length > 128 ||
      seenIds.has(clientId) ||
      !displayName ||
      displayName !== record.displayName ||
      displayName.length > 64 ||
      /[\u0000-\u001f\u007f]/.test(displayName) ||
      redirectUri !== expectedRedirect ||
      !parsedScopes
    ) {
      fail("invalid_mobile_app_clients", 503);
    }
    seenIds.add(clientId);

    if (platform === "android") {
      if (!ANDROID_PACKAGE.test(clientId)) {
        fail("invalid_mobile_app_clients", 503);
      }
      androidCount += 1;
      if (androidCount > 1) {
        // Stage 2 allows at most one Android handler package per origin + callback path.
        fail("invalid_mobile_app_clients", 503);
      }
      const rawFingerprints = record.androidSha256CertFingerprints;
      if (
        !Array.isArray(rawFingerprints) ||
        rawFingerprints.length === 0 ||
        rawFingerprints.length > 8
      ) {
        fail("invalid_mobile_app_clients", 503);
      }
      const fingerprints: string[] = [];
      const seenFp = new Set<string>();
      for (const fp of rawFingerprints) {
        if (typeof fp !== "string" || !CERT_SHA256.test(fp) || seenFp.has(fp)) {
          fail("invalid_mobile_app_clients", 503);
        }
        seenFp.add(fp);
        fingerprints.push(fp);
      }
      out.push({
        platform: "android",
        clientId,
        displayName,
        redirectUri,
        allowedScopes: parsedScopes,
        androidSha256CertFingerprints: fingerprints,
      });
    } else {
      const iosAppId = typeof record.iosAppId === "string" ? record.iosAppId : "";
      if (!IOS_BUNDLE.test(clientId) || !IOS_APP_ID.test(iosAppId) || !iosAppId.endsWith(`.${clientId}`)) {
        fail("invalid_mobile_app_clients", 503);
      }
      out.push({
        platform: "ios",
        clientId,
        displayName,
        redirectUri,
        allowedScopes: parsedScopes,
        iosAppId,
      });
    }
  }
  return out;
}

export function buildAssetLinks(clients: readonly RegisteredMobileClient[]) {
  const androidClients = clients.filter(
    (c): c is RegisteredAndroidMobileClient => c.platform === "android",
  );
  if (androidClients.length === 0) return null;
  return androidClients.map((client) => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: client.clientId,
      sha256_cert_fingerprints: [...client.androidSha256CertFingerprints],
    },
  }));
}

export function buildAppleAppSiteAssociation(clients: readonly RegisteredMobileClient[]) {
  const iosClients = clients.filter((c): c is RegisteredIosMobileClient => c.platform === "ios");
  if (iosClients.length === 0) return null;
  return {
    applinks: {
      apps: [],
      details: iosClients.map((client) => ({
        appID: client.iosAppId,
        paths: [MOBILE_CALLBACK_PATH],
      })),
    },
  };
}

export function extractMobileTxCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const prefix = `${MOBILE_TX_COOKIE_NAME}=`;
  let found: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    if (found !== null) return null; // Duplicate cookie names are ambiguous -> reject.
    found = trimmed.slice(prefix.length);
  }
  return found && HEX_64.test(found) ? found : null;
}

export function formatMobileTxCookie(value: string, maxAge = MOBILE_TX_TTL_SECONDS): string {
  return `${MOBILE_TX_COOKIE_NAME}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

export interface VerifiedDpopProof {
  readonly jkt: string;
  readonly jti: string;
  readonly iat: number;
}

export async function verifyAndRecordDpopProof(params: {
  readonly db: D1Database;
  readonly dpopHeader: string | null;
  readonly expectedMethod: "GET" | "POST" | "PUT";
  readonly expectedUri: string;
  readonly expectedAccessToken?: string;
  readonly nowMs: number;
}): Promise<VerifiedDpopProof> {
  if (params.expectedUri.includes("?") || params.expectedUri.includes("#")) {
    fail("invalid_dpop_proof", 400);
  }
  const raw = params.dpopHeader?.trim();
  if (!raw || raw.length > 4096) {
    fail("invalid_dpop_proof", 400);
  }
  const parts = raw.split(".");
  if (parts.length !== 3) {
    fail("invalid_dpop_proof", 400);
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const headerBytes = decodeBase64Url(headerB64, "invalid_dpop_proof", 400);
  const payloadBytes = decodeBase64Url(payloadB64, "invalid_dpop_proof", 400);
  const sigBytes = decodeBase64Url(sigB64, "invalid_dpop_proof", 400);
  if (sigBytes.byteLength !== 64) {
    fail("invalid_dpop_proof", 400);
  }

  let headerObj: Record<string, unknown>;
  let payloadObj: Record<string, unknown>;
  try {
    headerObj = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(headerBytes)));
    payloadObj = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes)));
  } catch {
    fail("invalid_dpop_proof", 400);
  }

  try {
    exact(headerObj, ["typ", "alg", "jwk"]);
  } catch {
    fail("invalid_dpop_proof", 400);
  }
  if (headerObj.typ !== "dpop+jwt" || headerObj.alg !== "ES256") {
    fail("invalid_dpop_proof", 400);
  }

  let jwk: Record<string, unknown>;
  try {
    jwk = object(headerObj.jwk);
    exact(jwk, ["kty", "crv", "x", "y"]);
  } catch {
    fail("invalid_dpop_proof", 400);
  }
  if (
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string"
  ) {
    fail("invalid_dpop_proof", 400);
  }
  const xBytes = decodeBase64Url(jwk.x, "invalid_dpop_proof", 400);
  const yBytes = decodeBase64Url(jwk.y, "invalid_dpop_proof", 400);
  if (xBytes.byteLength !== 32 || yBytes.byteLength !== 32) {
    fail("invalid_dpop_proof", 400);
  }

  const expectedPayloadKeys =
    params.expectedAccessToken !== undefined
      ? ["jti", "htm", "htu", "iat", "ath"]
      : ["jti", "htm", "htu", "iat"];
  try {
    exact(payloadObj, expectedPayloadKeys);
  } catch {
    fail("invalid_dpop_proof", 400);
  }

  const jti = payloadObj.jti;
  const htm = payloadObj.htm;
  const htu = payloadObj.htu;
  const iat = payloadObj.iat;
  if (
    typeof jti !== "string" ||
    !JTI_VALUE.test(jti) ||
    htm !== params.expectedMethod ||
    htu !== params.expectedUri ||
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat)
  ) {
    fail("invalid_dpop_proof", 400);
  }

  const nowSeconds = Math.floor(params.nowMs / 1000);
  if (Math.abs(nowSeconds - iat) > MOBILE_DPOP_MAX_SKEW_SECONDS) {
    fail("invalid_dpop_proof", 400);
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
  } catch {
    fail("invalid_dpop_proof", 400);
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const validSig = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    cryptoKey,
    sigBytes,
    signingInput,
  );
  if (!validSig) {
    fail("invalid_dpop_proof", 400);
  }

  // RFC 7638 thumbprint for EC P-256 public JWK (lexicographic required members).
  const canonicalJwk = JSON.stringify({
    crv: "P-256",
    kty: "EC",
    x: jwk.x,
    y: jwk.y,
  });
  const jkt = await sha256Base64Url(canonicalJwk);

  if (params.expectedAccessToken !== undefined) {
    const ath = payloadObj.ath;
    if (typeof ath !== "string" || ath.length !== 43 || !B64URL_UNPADDED.test(ath)) {
      fail("invalid_dpop_proof", 400);
    }
    const expectedAth = await sha256Base64Url(params.expectedAccessToken);
    if (!equalTokens(ath, expectedAth)) {
      fail("invalid_token", 401);
    }
  }

  const replayExpiresAt = params.nowMs + MOBILE_DPOP_REPLAY_TTL_SECONDS * 1000;
  const replayBatch = await params.db.batch([
    params.db.prepare("DELETE FROM mobile_dpop_replays WHERE expires_at<=?").bind(params.nowMs),
    params.db
      .prepare("INSERT OR IGNORE INTO mobile_dpop_replays(jkt,jti,expires_at) VALUES(?,?,?)")
      .bind(jkt, jti, replayExpiresAt),
  ]);
  if (replayBatch[1]!.meta.changes !== 1) {
    fail("invalid_dpop_proof", 400);
  }

  return { jkt, jti, iat };
}

function findClient(
  clients: readonly RegisteredMobileClient[],
  clientId: string,
): RegisteredMobileClient | undefined {
  return clients.find((c) => c.clientId === clientId);
}

export async function mobileAuthStart(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly body: Record<string, unknown>;
  readonly nowMs: number;
}) {
  try {
    exact(params.body, [
      "clientId",
      "redirectUri",
      "communityId",
      "state",
      "code_challenge",
      "code_challenge_method",
      "jkt",
      "scope",
    ]);
  } catch {
    fail("invalid_request", 400);
  }

  const clientId = typeof params.body.clientId === "string" ? params.body.clientId : "";
  const redirectUri = typeof params.body.redirectUri === "string" ? params.body.redirectUri : "";
  const communityId = typeof params.body.communityId === "string" ? params.body.communityId : "";
  const state = typeof params.body.state === "string" ? params.body.state : "";
  const codeChallenge =
    typeof params.body.code_challenge === "string" ? params.body.code_challenge : "";
  const codeChallengeMethod = params.body.code_challenge_method;
  const jkt = typeof params.body.jkt === "string" ? params.body.jkt : "";
  const scope = typeof params.body.scope === "string" ? params.body.scope : "";

  if (scope !== MOBILE_SCOPE_SET_READ_ONLY && scope !== MOBILE_SCOPE_SET_STUDY_PRIVATE) {
    fail("invalid_scope", 400);
  }

  const client = findClient(params.clients, clientId);
  if (!client || client.redirectUri !== redirectUri) {
    fail("invalid_request", 400);
  }
  if (!clientAllowsScope(client, scope)) {
    fail("invalid_scope", 400);
  }
  try {
    bytes32(communityId);
  } catch {
    fail("invalid_request", 400);
  }
  if (
    communityId !== params.context.communityId ||
    codeChallengeMethod !== "S256" ||
    !STATE_VALUE.test(state) ||
    codeChallenge.length !== 43 ||
    !B64URL_UNPADDED.test(codeChallenge) ||
    jkt.length !== 43 ||
    !B64URL_UNPADDED.test(jkt)
  ) {
    fail("invalid_request", 400);
  }
  // Verify code_challenge and jkt decode to exact 32-byte SHA-256 digests.
  if (
    decodeBase64Url(codeChallenge, "invalid_request", 400).byteLength !== 32 ||
    decodeBase64Url(jkt, "invalid_request", 400).byteLength !== 32
  ) {
    fail("invalid_request", 400);
  }

  await ensureCommunityIdentity(params.db, params.context);
  const transactionId = token();
  const expiresAt = params.nowMs + MOBILE_TX_TTL_SECONDS * 1000;

  await params.db
    .prepare(
      `INSERT INTO mobile_auth_transactions(
         transaction_id,community_id,community_origin,client_id,redirect_uri,
         scope,state,code_challenge,code_challenge_method,jkt,status,created_at,expires_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,'started',?,?)`,
    )
    .bind(
      transactionId,
      params.context.communityId,
      params.context.origin,
      client.clientId,
      client.redirectUri,
      scope,
      state,
      codeChallenge,
      "S256",
      jkt,
      params.nowMs,
      expiresAt,
    )
    .run();

  return {
    transactionId,
    authorizationUrl: `${params.context.origin}/mobile/auth?tx=${transactionId}`,
    expiresIn: MOBILE_TX_TTL_SECONDS,
  };
}

export async function mobileAuthBindBrowser(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly transactionId: string;
  readonly cookieHeader: string | null;
  readonly nowMs: number;
}): Promise<{
  readonly transactionId: string;
  readonly client: RegisteredMobileClient;
  readonly scope: MobileScopeString;
  readonly csrfToken: string;
  readonly setCookie?: string;
}> {
  if (!HEX_64.test(params.transactionId)) {
    fail("invalid_request", 400);
  }
  const row = await params.db
    .prepare(
      `SELECT transaction_id,client_id,scope,status,browser_binding_hash,browser_csrf_token,expires_at
       FROM mobile_auth_transactions
       WHERE transaction_id=? AND community_id=? AND community_origin=?`,
    )
    .bind(params.transactionId, params.context.communityId, params.context.origin)
    .first<{
      transaction_id: string;
      client_id: string;
      scope: string;
      status: string;
      browser_binding_hash: string | null;
      browser_csrf_token: string | null;
      expires_at: number;
    }>();

  if (!row || row.expires_at <= params.nowMs || (row.status !== "started" && row.status !== "bound")) {
    fail("invalid_grant", 400);
  }
  const client = findClient(params.clients, row.client_id);
  if (!client || !clientAllowsScope(client, row.scope)) {
    fail("invalid_grant", 400);
  }

  if (row.status === "started") {
    const bindingToken = token();
    const bindingHash = hashText(bindingToken);
    const csrfToken = token();
    const updated = await params.db
      .prepare(
        `UPDATE mobile_auth_transactions
         SET status='bound',browser_binding_hash=?,browser_csrf_token=?
         WHERE transaction_id=? AND status='started' AND expires_at>?`,
      )
      .bind(bindingHash, csrfToken, row.transaction_id, params.nowMs)
      .run();
    if (updated.meta.changes === 1) {
      return {
        transactionId: row.transaction_id,
        client,
        scope: row.scope,
        csrfToken,
        setCookie: formatMobileTxCookie(bindingToken, MOBILE_TX_TTL_SECONDS),
      };
    }
    // Lost a race to another open; fall through to require the winning cookie.
    const reloaded = await params.db
      .prepare(
        `SELECT status,browser_binding_hash,browser_csrf_token,expires_at
         FROM mobile_auth_transactions WHERE transaction_id=?`,
      )
      .bind(row.transaction_id)
      .first<{
        status: string;
        browser_binding_hash: string | null;
        browser_csrf_token: string | null;
        expires_at: number;
      }>();
    if (!reloaded || reloaded.status !== "bound" || reloaded.expires_at <= params.nowMs) {
      fail("invalid_grant", 400);
    }
    const existingCookie = extractMobileTxCookie(params.cookieHeader);
    if (
      !existingCookie ||
      !reloaded.browser_binding_hash ||
      !reloaded.browser_csrf_token ||
      !equalTokens(hashText(existingCookie), reloaded.browser_binding_hash)
    ) {
      fail("access_denied", 403);
    }
    return {
      transactionId: row.transaction_id,
      client,
      scope: row.scope,
      csrfToken: reloaded.browser_csrf_token,
    };
  }

  const existingCookie = extractMobileTxCookie(params.cookieHeader);
  if (
    !existingCookie ||
    !row.browser_binding_hash ||
    !row.browser_csrf_token ||
    !equalTokens(hashText(existingCookie), row.browser_binding_hash)
  ) {
    fail("access_denied", 403);
  }
  return {
    transactionId: row.transaction_id,
    client,
    scope: row.scope,
    csrfToken: row.browser_csrf_token,
  };
}

interface BoundTransactionRow {
  readonly transaction_id: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly scope: string;
  readonly state: string;
  readonly status: string;
  readonly browser_binding_hash: string | null;
  readonly browser_csrf_token: string | null;
  readonly expires_at: number;
}

async function requireBoundTransaction(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly transactionId: string;
  readonly cookieHeader: string | null;
  readonly csrfHeader: string | null;
  readonly nowMs: number;
}): Promise<{ readonly tx: BoundTransactionRow; readonly client: RegisteredMobileClient }> {
  if (!HEX_64.test(params.transactionId)) {
    fail("invalid_request", 400);
  }
  const cookieVal = extractMobileTxCookie(params.cookieHeader);
  const csrfVal = params.csrfHeader ?? "";
  if (!cookieVal || !HEX_64.test(csrfVal)) {
    fail("access_denied", 403);
  }
  const tx = await params.db
    .prepare(
      `SELECT transaction_id,client_id,redirect_uri,scope,state,status,
              browser_binding_hash,browser_csrf_token,expires_at
       FROM mobile_auth_transactions
       WHERE transaction_id=? AND community_id=? AND community_origin=?`,
    )
    .bind(params.transactionId, params.context.communityId, params.context.origin)
    .first<BoundTransactionRow>();
  if (!tx) {
    fail("invalid_grant", 400);
  }
  if (
    !tx.browser_binding_hash ||
    !tx.browser_csrf_token ||
    !equalTokens(hashText(cookieVal), tx.browser_binding_hash) ||
    !equalTokens(csrfVal, tx.browser_csrf_token)
  ) {
    fail("access_denied", 403);
  }
  if (tx.status !== "bound" || tx.expires_at <= params.nowMs) {
    fail("invalid_grant", 400);
  }
  const client = findClient(params.clients, tx.client_id);
  if (!client || client.redirectUri !== tx.redirect_uri || !clientAllowsScope(client, tx.scope)) {
    fail("invalid_grant", 400);
  }
  return { tx, client };
}

export async function mobileAuthChallenge(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly cookieHeader: string | null;
  readonly csrfHeader: string | null;
  readonly body: Record<string, unknown>;
  readonly nowMs: number;
}) {
  try {
    exact(params.body, ["transactionId", "address"]);
  } catch {
    fail("invalid_request", 400);
  }
  const transactionId =
    typeof params.body.transactionId === "string" ? params.body.transactionId : "";
  const rawAddress = params.body.address;
  if (typeof rawAddress !== "string" || !isAddress(rawAddress)) {
    fail("invalid_request", 400);
  }
  const { tx } = await requireBoundTransaction({
    db: params.db,
    context: params.context,
    clients: params.clients,
    transactionId,
    cookieHeader: params.cookieHeader,
    csrfHeader: params.csrfHeader,
    nowMs: params.nowMs,
  });

  const subject = rawAddress.toLowerCase() as Address;
  const challengeId = token();
  const expiresAt = Math.min(params.nowMs + MOBILE_CHALLENGE_TTL_SECONDS * 1000, tx.expires_at);
  const statement =
    tx.scope === MOBILE_SCOPE_SET_STUDY_PRIVATE
      ? `Sign in to ${tx.client_id} on ${params.context.origin} (community ${params.context.communityId}, scope ${tx.scope}, tx ${tx.transaction_id}). Authorizes private spoken Study lessons for this app only. This does not create a web session, publish public results, join, or authorize spending.`
      : `Sign in to ${tx.client_id} on ${params.context.origin} (community ${params.context.communityId}, scope ${MOBILE_SCOPE_SESSION_READ}, tx ${tx.transaction_id}). This does not create a web session, join, or authorize signing.`;
  const message = createSiweMessage({
    address: getAddress(rawAddress),
    chainId: 6343,
    domain: new URL(params.context.origin).host,
    uri: params.context.origin,
    version: "1",
    nonce: token(),
    issuedAt: new Date(params.nowMs),
    expirationTime: new Date(expiresAt),
    statement,
  });

  const txStillBound =
    "EXISTS(SELECT 1 FROM mobile_auth_transactions WHERE transaction_id=? AND status='bound' AND expires_at>?)";
  const result = await params.db.batch([
    params.db
      .prepare(
        `UPDATE mobile_auth_challenges SET consumed=1
         WHERE transaction_id=? AND consumed=0 AND ${txStillBound}`,
      )
      .bind(tx.transaction_id, tx.transaction_id, params.nowMs),
    params.db
      .prepare(
        `INSERT INTO mobile_auth_challenges(
           challenge_id,transaction_id,community_id,community_origin,subject,message,expires_at,consumed
         )
         SELECT ?,?,?,?,?,?,?,0 WHERE ${txStillBound}`,
      )
      .bind(
        challengeId,
        tx.transaction_id,
        params.context.communityId,
        params.context.origin,
        subject,
        message,
        expiresAt,
        tx.transaction_id,
        params.nowMs,
      ),
  ]);
  if (result[1]!.meta.changes !== 1) {
    fail("invalid_grant", 400);
  }
  return { id: challengeId, message };
}

export async function mobileAuthAuthorize(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly cookieHeader: string | null;
  readonly csrfHeader: string | null;
  readonly body: Record<string, unknown>;
  readonly verifyLogin: VerifyLogin;
  readonly now: () => number;
}): Promise<{ readonly redirectUri: string; readonly clearCookie: string }> {
  const startMs = params.now();
  const clearCookie = formatMobileTxCookie("", 0);

  if (Object.hasOwn(params.body, "action")) {
    try {
      exact(params.body, ["transactionId", "action"]);
    } catch {
      fail("invalid_request", 400);
    }
    if (params.body.action !== "cancel") {
      fail("invalid_request", 400);
    }
    const transactionId =
      typeof params.body.transactionId === "string" ? params.body.transactionId : "";
    const { tx } = await requireBoundTransaction({
      db: params.db,
      context: params.context,
      clients: params.clients,
      transactionId,
      cookieHeader: params.cookieHeader,
      csrfHeader: params.csrfHeader,
      nowMs: startMs,
    });
    const batch = await params.db.batch([
      params.db
        .prepare(
          `UPDATE mobile_auth_transactions SET status='cancelled'
           WHERE transaction_id=? AND status='bound' AND expires_at>?`,
        )
        .bind(tx.transaction_id, startMs),
      params.db
        .prepare(
          `UPDATE mobile_auth_challenges SET consumed=1
           WHERE transaction_id=? AND consumed=0`,
        )
        .bind(tx.transaction_id),
    ]);
    if (batch[0]!.meta.changes !== 1) {
      fail("invalid_grant", 400);
    }
    const redirect = new URL(tx.redirect_uri);
    redirect.searchParams.set("error", "access_denied");
    redirect.searchParams.set("state", tx.state);
    return { redirectUri: redirect.href, clearCookie };
  }

  try {
    exact(params.body, ["transactionId", "id", "signature"]);
  } catch {
    fail("invalid_request", 400);
  }
  const transactionId =
    typeof params.body.transactionId === "string" ? params.body.transactionId : "";
  const challengeId = typeof params.body.id === "string" ? params.body.id : "";
  const signature = typeof params.body.signature === "string" ? params.body.signature : "";

  if (!HEX_64.test(challengeId) || !SIGNATURE_HEX.test(signature) || signature.length > 32768) {
    fail("invalid_request", 400);
  }

  const { tx } = await requireBoundTransaction({
    db: params.db,
    context: params.context,
    clients: params.clients,
    transactionId,
    cookieHeader: params.cookieHeader,
    csrfHeader: params.csrfHeader,
    nowMs: startMs,
  });

  const challenge = await params.db
    .prepare(
      `SELECT challenge_id,subject,message,expires_at,consumed
       FROM mobile_auth_challenges
       WHERE challenge_id=? AND transaction_id=? AND community_id=? AND community_origin=?`,
    )
    .bind(challengeId, tx.transaction_id, params.context.communityId, params.context.origin)
    .first<{
      challenge_id: string;
      subject: Address;
      message: string;
      expires_at: number;
      consumed: number;
    }>();
  if (!challenge || challenge.consumed !== 0 || challenge.expires_at <= startMs) {
    fail("invalid_grant", 400);
  }

  let valid = false;
  try {
    valid = await params.verifyLogin(challenge.subject, challenge.message, signature as Hex);
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    fail("access_denied", 403);
  }
  if (!valid) {
    fail("access_denied", 403);
  }

  // Recheck both expiry clocks after asynchronous signature verification.
  const commitMs = Math.max(startMs, params.now());
  if (challenge.expires_at <= commitMs || tx.expires_at <= commitMs) {
    fail("invalid_grant", 400);
  }

  const existingAccount = await params.db
    .prepare(
      `SELECT b.account_id, ${isBlocked("b.account_id")} AS blocked
       FROM credential_bindings b
       WHERE b.namespace='moss' AND b.network=6343 AND b.subject=?`,
    )
    .bind(challenge.subject)
    .first<{ account_id: string; blocked: number }>();
  if (existingAccount?.blocked) {
    fail("account_blocked", 403);
  }

  const code = token();
  const codeHash = hashText(code);
  const codeExpiresAt = Math.min(tx.expires_at, commitMs + MOBILE_CODE_TTL_SECONDS * 1000);
  const candidateAccountId = crypto.randomUUID();
  const candidateAuthorId = publicId();
  const candidateBindingId = crypto.randomUUID();

  // Every dependent write in the D1 batch is guarded on the exact same open transaction + challenge.
  const openGuard =
    "EXISTS(SELECT 1 FROM mobile_auth_transactions WHERE transaction_id=? AND community_id=? AND community_origin=? AND status='bound' AND expires_at>?) " +
    "AND EXISTS(SELECT 1 FROM mobile_auth_challenges WHERE challenge_id=? AND transaction_id=? AND consumed=0 AND expires_at>?)";

  const batch = await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO community_accounts(account_id,author_id,created_at)
         SELECT ?,?,? WHERE ${openGuard}
           AND NOT EXISTS(SELECT 1 FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?)`,
      )
      .bind(
        candidateAccountId,
        candidateAuthorId,
        commitMs,
        tx.transaction_id,
        params.context.communityId,
        params.context.origin,
        commitMs,
        challenge.challenge_id,
        tx.transaction_id,
        commitMs,
        challenge.subject,
      ),
    params.db
      .prepare(
        `INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at)
         SELECT ?,account_id,'moss',6343,?,? FROM community_accounts
         WHERE account_id=? AND ${openGuard}
         ON CONFLICT(namespace,network,subject) DO NOTHING`,
      )
      .bind(
        candidateBindingId,
        challenge.subject,
        commitMs,
        candidateAccountId,
        tx.transaction_id,
        params.context.communityId,
        params.context.origin,
        commitMs,
        challenge.challenge_id,
        tx.transaction_id,
        commitMs,
      ),
    params.db
      .prepare(
        `UPDATE mobile_auth_transactions
         SET status='authorized',
             account_id=(SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?),
             binding_id=(SELECT binding_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?),
             wallet=?,
             code_hash=?,
             code_expires_at=?
         WHERE transaction_id=? AND community_id=? AND community_origin=? AND status='bound' AND expires_at>?
           AND EXISTS(SELECT 1 FROM mobile_auth_challenges WHERE challenge_id=? AND transaction_id=? AND consumed=0 AND expires_at>?)
           AND EXISTS(
             SELECT 1 FROM credential_bindings b
             WHERE b.namespace='moss' AND b.network=6343 AND b.subject=?
               AND NOT ${isBlocked("b.account_id")}
           )`,
      )
      .bind(
        challenge.subject,
        challenge.subject,
        challenge.subject,
        codeHash,
        codeExpiresAt,
        tx.transaction_id,
        params.context.communityId,
        params.context.origin,
        commitMs,
        challenge.challenge_id,
        tx.transaction_id,
        commitMs,
        challenge.subject,
      ),
    params.db
      .prepare(
        `UPDATE mobile_auth_challenges
         SET consumed=1
         WHERE challenge_id=? AND transaction_id=? AND consumed=0 AND expires_at>?
           AND EXISTS(SELECT 1 FROM mobile_auth_transactions WHERE transaction_id=? AND status='authorized' AND code_hash=?)`,
      )
      .bind(challenge.challenge_id, tx.transaction_id, commitMs, tx.transaction_id, codeHash),
  ]);

  if (batch[2]!.meta.changes !== 1 || batch[3]!.meta.changes !== 1) {
    const blockedNow = await params.db
      .prepare(
        `SELECT ${isBlocked("b.account_id")} AS blocked
         FROM credential_bindings b
         WHERE b.namespace='moss' AND b.network=6343 AND b.subject=?`,
      )
      .bind(challenge.subject)
      .first<{ blocked: number }>();
    if (blockedNow?.blocked) {
      fail("account_blocked", 403);
    }
    fail("invalid_grant", 400);
  }

  const redirect = new URL(tx.redirect_uri);
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", tx.state);
  return { redirectUri: redirect.href, clearCookie };
}

async function revokeFamilyNow(db: D1Database, familyId: string, nowMs: number): Promise<void> {
  await db.batch([
    db
      .prepare(
        "UPDATE mobile_token_families SET revoked_at=COALESCE(revoked_at, ?) WHERE family_id=?",
      )
      .bind(nowMs, familyId),
    db.prepare("DELETE FROM mobile_access_tokens WHERE family_id=?").bind(familyId),
  ]);
}

export async function mobileAuthToken(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly dpopHeader: string | null;
  readonly body: Record<string, unknown>;
  readonly nowMs: number;
}) {
  const proof = await verifyAndRecordDpopProof({
    db: params.db,
    dpopHeader: params.dpopHeader,
    expectedMethod: "POST",
    expectedUri: `${params.context.origin}/api/mobile/auth/token`,
    nowMs: params.nowMs,
  });

  const grantType = params.body.grant_type;
  if (grantType === "authorization_code") {
    try {
      exact(params.body, ["grant_type", "clientId", "redirectUri", "code", "code_verifier"]);
    } catch {
      fail("invalid_request", 400);
    }
    const clientId = typeof params.body.clientId === "string" ? params.body.clientId : "";
    const redirectUri = typeof params.body.redirectUri === "string" ? params.body.redirectUri : "";
    const code = typeof params.body.code === "string" ? params.body.code : "";
    const codeVerifier =
      typeof params.body.code_verifier === "string" ? params.body.code_verifier : "";

    const client = findClient(params.clients, clientId);
    if (
      !client ||
      client.redirectUri !== redirectUri ||
      !HEX_64.test(code) ||
      !PKCE_VERIFIER.test(codeVerifier)
    ) {
      fail("invalid_grant", 400);
    }

    const codeHash = hashText(code);
    const tx = await params.db
      .prepare(
        `SELECT t.transaction_id,t.community_id,t.community_origin,t.client_id,t.redirect_uri,
                t.scope,t.code_challenge,t.jkt,t.status,t.account_id,t.binding_id,t.wallet,
                t.code_expires_at,t.expires_at,${isBlocked("t.account_id")} AS blocked
         FROM mobile_auth_transactions t
         WHERE t.code_hash=?`,
      )
      .bind(codeHash)
      .first<{
        transaction_id: string;
        community_id: string;
        community_origin: string;
        client_id: string;
        redirect_uri: string;
        scope: string;
        code_challenge: string;
        jkt: string;
        status: string;
        account_id: string | null;
        binding_id: string | null;
        wallet: string | null;
        code_expires_at: number | null;
        expires_at: number;
        blocked: number;
      }>();

    if (
      !tx ||
      tx.status !== "authorized" ||
      tx.community_id !== params.context.communityId ||
      tx.community_origin !== params.context.origin ||
      tx.client_id !== clientId ||
      tx.redirect_uri !== redirectUri ||
      !clientAllowsScope(client, tx.scope) ||
      !equalTokens(tx.jkt, proof.jkt) ||
      !tx.account_id ||
      !tx.binding_id ||
      !tx.wallet ||
      !tx.code_expires_at ||
      tx.expires_at <= params.nowMs ||
      tx.code_expires_at <= params.nowMs
    ) {
      fail("invalid_grant", 400);
    }

    const computedChallenge = await sha256Base64Url(codeVerifier);
    if (!equalTokens(computedChallenge, tx.code_challenge)) {
      fail("invalid_grant", 400);
    }
    if (tx.blocked) {
      fail("account_blocked", 403);
    }

    const familyId = crypto.randomUUID();
    const refreshToken = token();
    const refreshHash = hashText(refreshToken);
    const accessToken = token();
    const accessHash = hashText(accessToken);
    const familyExpiresAt = params.nowMs + MOBILE_FAMILY_TTL_SECONDS * 1000;
    const accessExpiresAt = Math.min(params.nowMs + MOBILE_ACCESS_TTL_SECONDS * 1000, familyExpiresAt);

    // Every insert is conditioned on THIS exact redemption winning redeemed_family_id.
    const batch = await params.db.batch([
      params.db
        .prepare(
          `UPDATE mobile_auth_transactions
           SET status='redeemed',redeemed_family_id=?
           WHERE transaction_id=? AND status='authorized' AND redeemed_family_id IS NULL
             AND code_hash=? AND expires_at>? AND code_expires_at>?
             AND NOT ${isBlocked("mobile_auth_transactions.account_id")}
             AND EXISTS(
               SELECT 1 FROM community_accounts a
               JOIN credential_bindings b ON b.account_id=a.account_id
               WHERE a.account_id=mobile_auth_transactions.account_id
                 AND b.binding_id=mobile_auth_transactions.binding_id
                 AND b.namespace='moss' AND b.network=6343
                 AND b.subject=mobile_auth_transactions.wallet
             )`,
        )
        .bind(familyId, tx.transaction_id, codeHash, params.nowMs, params.nowMs),
      params.db
        .prepare(
          `INSERT INTO mobile_token_families(
             family_id,community_id,community_origin,client_id,account_id,binding_id,
             jkt,scope,created_at,expires_at,revoked_at
           )
           SELECT ?,?,?,?,?,?,?,?,?,?,NULL
           WHERE EXISTS(
             SELECT 1 FROM mobile_auth_transactions
             WHERE transaction_id=? AND status='redeemed' AND redeemed_family_id=?
           )`,
        )
        .bind(
          familyId,
          tx.community_id,
          tx.community_origin,
          tx.client_id,
          tx.account_id,
          tx.binding_id,
          tx.jkt,
          tx.scope,
          params.nowMs,
          familyExpiresAt,
          tx.transaction_id,
          familyId,
        ),
      params.db
        .prepare(
          `INSERT INTO mobile_refresh_tokens(
             refresh_hash,family_id,generation,created_at,expires_at,consumed_at,replaced_by_hash
           )
           SELECT ?,?,1,?,?,NULL,NULL
           WHERE EXISTS(
             SELECT 1 FROM mobile_token_families WHERE family_id=? AND revoked_at IS NULL
           )`,
        )
        .bind(refreshHash, familyId, params.nowMs, familyExpiresAt, familyId),
      params.db
        .prepare(
          `INSERT INTO mobile_access_tokens(
             access_hash,family_id,refresh_hash,created_at,expires_at
           )
           SELECT ?,?,?,?,?
           WHERE EXISTS(
             SELECT 1 FROM mobile_refresh_tokens WHERE refresh_hash=? AND family_id=?
           )`,
        )
        .bind(accessHash, familyId, refreshHash, params.nowMs, accessExpiresAt, refreshHash, familyId),
    ]);

    if (
      batch[0]!.meta.changes !== 1 ||
      batch[1]!.meta.changes !== 1 ||
      batch[2]!.meta.changes !== 1 ||
      batch[3]!.meta.changes !== 1
    ) {
      const blockedNow = await params.db
        .prepare(`SELECT ${isBlocked("?")} AS blocked`)
        .bind(tx.account_id)
        .first<{ blocked: number }>();
      if (blockedNow?.blocked) {
        fail("account_blocked", 403);
      }
      fail("invalid_grant", 400);
    }

    return {
      token_type: "DPoP" as const,
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: Math.max(1, Math.floor((accessExpiresAt - params.nowMs) / 1000)),
      refresh_expires_in: Math.max(1, Math.floor((familyExpiresAt - params.nowMs) / 1000)),
      scope: tx.scope,
    };
  }

  if (grantType === "refresh_token") {
    try {
      exact(params.body, ["grant_type", "clientId", "refresh_token"]);
    } catch {
      fail("invalid_request", 400);
    }
    const clientId = typeof params.body.clientId === "string" ? params.body.clientId : "";
    const refreshToken =
      typeof params.body.refresh_token === "string" ? params.body.refresh_token : "";
    const client = findClient(params.clients, clientId);
    if (!client || !HEX_64.test(refreshToken)) {
      fail("invalid_grant", 400);
    }

    const refreshHash = hashText(refreshToken);
    const row = await params.db
      .prepare(
        `SELECT r.refresh_hash,r.family_id,r.generation,r.expires_at AS refresh_expires_at,
                r.consumed_at,f.community_id,f.community_origin,f.client_id,f.account_id,
                f.binding_id,f.jkt,f.scope,f.expires_at AS family_expires_at,f.revoked_at,
                ${isBlocked("f.account_id")} AS blocked
         FROM mobile_refresh_tokens r
         JOIN mobile_token_families f ON f.family_id=r.family_id
         WHERE r.refresh_hash=?`,
      )
      .bind(refreshHash)
      .first<{
        refresh_hash: string;
        family_id: string;
        generation: number;
        refresh_expires_at: number;
        consumed_at: number | null;
        community_id: string;
        community_origin: string;
        client_id: string;
        account_id: string;
        binding_id: string;
        jkt: string;
        scope: string;
        family_expires_at: number;
        revoked_at: number | null;
        blocked: number;
      }>();

    if (
      !row ||
      row.community_id !== params.context.communityId ||
      row.community_origin !== params.context.origin ||
      row.client_id !== clientId ||
      !clientAllowsScope(client, row.scope) ||
      !equalTokens(row.jkt, proof.jkt)
    ) {
      fail("invalid_grant", 400);
    }

    if (
      row.revoked_at !== null ||
      row.family_expires_at <= params.nowMs ||
      row.refresh_expires_at <= params.nowMs
    ) {
      fail("invalid_grant", 400);
    }

    // Reuse of an already-consumed refresh token with valid key binding revokes the entire family.
    if (row.consumed_at !== null) {
      await revokeFamilyNow(params.db, row.family_id, params.nowMs);
      fail("invalid_grant", 400);
    }

    if (row.blocked) {
      fail("account_blocked", 403);
    }

    const activeBinding = await params.db
      .prepare(
        `SELECT a.account_id FROM community_accounts a
         JOIN credential_bindings b ON b.account_id=a.account_id
         WHERE a.account_id=? AND b.binding_id=? AND b.namespace='moss' AND b.network=6343`,
      )
      .bind(row.account_id, row.binding_id)
      .first<{ account_id: string }>();
    if (!activeBinding) {
      await revokeFamilyNow(params.db, row.family_id, params.nowMs);
      fail("invalid_grant", 400);
    }

    const nextRefresh = token();
    const nextRefreshHash = hashText(nextRefresh);
    const nextAccess = token();
    const nextAccessHash = hashText(nextAccess);
    const nextGen = row.generation + 1;
    const accessExpiresAt = Math.min(
      params.nowMs + MOBILE_ACCESS_TTL_SECONDS * 1000,
      row.family_expires_at,
    );

    const batch = await params.db.batch([
      params.db
        .prepare(
          `UPDATE mobile_refresh_tokens
           SET consumed_at=?,replaced_by_hash=?
           WHERE refresh_hash=? AND family_id=? AND consumed_at IS NULL AND expires_at>?
             AND EXISTS(
               SELECT 1 FROM mobile_token_families f
               JOIN community_accounts a ON a.account_id=f.account_id
               JOIN credential_bindings b ON b.binding_id=f.binding_id AND b.account_id=a.account_id
               WHERE f.family_id=? AND f.revoked_at IS NULL AND f.expires_at>?
                 AND b.namespace='moss' AND b.network=6343
                 AND NOT ${isBlocked("f.account_id")}
             )`,
        )
        .bind(
          params.nowMs,
          nextRefreshHash,
          refreshHash,
          row.family_id,
          params.nowMs,
          row.family_id,
          params.nowMs,
        ),
      params.db
        .prepare(
          `INSERT INTO mobile_refresh_tokens(
             refresh_hash,family_id,generation,created_at,expires_at,consumed_at,replaced_by_hash
           )
           SELECT ?,?,?,?,?,NULL,NULL
           WHERE EXISTS(
             SELECT 1 FROM mobile_refresh_tokens
             WHERE refresh_hash=? AND family_id=? AND replaced_by_hash=?
           )`,
        )
        .bind(
          nextRefreshHash,
          row.family_id,
          nextGen,
          params.nowMs,
          row.family_expires_at,
          refreshHash,
          row.family_id,
          nextRefreshHash,
        ),
      params.db
        .prepare(
          `INSERT INTO mobile_access_tokens(
             access_hash,family_id,refresh_hash,created_at,expires_at
           )
           SELECT ?,?,?,?,?
           WHERE EXISTS(
             SELECT 1 FROM mobile_refresh_tokens
             WHERE refresh_hash=? AND family_id=?
           )`,
        )
        .bind(
          nextAccessHash,
          row.family_id,
          nextRefreshHash,
          params.nowMs,
          accessExpiresAt,
          nextRefreshHash,
          row.family_id,
        ),
    ]);

    if (
      batch[0]!.meta.changes !== 1 ||
      batch[1]!.meta.changes !== 1 ||
      batch[2]!.meta.changes !== 1
    ) {
      const checkBlocked = await params.db
        .prepare(
          `SELECT r.consumed_at, f.revoked_at, ${isBlocked("f.account_id")} AS blocked
           FROM mobile_refresh_tokens r
           JOIN mobile_token_families f ON f.family_id=r.family_id
           WHERE r.refresh_hash=?`,
        )
        .bind(refreshHash)
        .first<{ consumed_at: number | null; revoked_at: number | null; blocked: number }>();
      if (checkBlocked?.blocked && checkBlocked.consumed_at === null && checkBlocked.revoked_at === null) {
        fail("account_blocked", 403);
      }
      // Concurrent reuse/race lost: revoke the entire family before returning terminal error.
      await revokeFamilyNow(params.db, row.family_id, params.nowMs);
      fail("invalid_grant", 400);
    }

    return {
      token_type: "DPoP" as const,
      access_token: nextAccess,
      refresh_token: nextRefresh,
      expires_in: Math.max(1, Math.floor((accessExpiresAt - params.nowMs) / 1000)),
      refresh_expires_in: Math.max(1, Math.floor((row.family_expires_at - params.nowMs) / 1000)),
      scope: row.scope,
    };
  }

  fail("invalid_request", 400);
}

export async function mobileSessionRead(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly clients: readonly RegisteredMobileClient[];
  readonly authorizationHeader: string | null;
  readonly dpopHeader: string | null;
  readonly nowMs: number;
}) {
  const auth = params.authorizationHeader?.trim() ?? "";
  if (!auth.startsWith("DPoP ")) {
    fail("invalid_token", 401);
  }
  const accessToken = auth.slice(5).trim();
  if (!HEX_64.test(accessToken)) {
    fail("invalid_token", 401);
  }

  const proof = await verifyAndRecordDpopProof({
    db: params.db,
    dpopHeader: params.dpopHeader,
    expectedMethod: "GET",
    expectedUri: `${params.context.origin}/api/mobile/session`,
    expectedAccessToken: accessToken,
    nowMs: params.nowMs,
  });

  const accessHash = hashText(accessToken);
  const row = await params.db
    .prepare(
      `SELECT f.community_id,f.community_origin,f.client_id,f.jkt,f.scope,
              a.account_id,a.author_id,b.subject AS wallet,
              ${isBlocked("a.account_id")} AS blocked
       FROM mobile_access_tokens t
       JOIN mobile_token_families f ON f.family_id=t.family_id
       JOIN community_accounts a ON a.account_id=f.account_id
       JOIN credential_bindings b ON b.binding_id=f.binding_id AND b.account_id=a.account_id
       WHERE t.access_hash=? AND t.expires_at>?
         AND f.revoked_at IS NULL AND f.expires_at>?
         AND f.community_id=? AND f.community_origin=?
         AND b.namespace='moss' AND b.network=6343`,
    )
    .bind(accessHash, params.nowMs, params.nowMs, params.context.communityId, params.context.origin)
    .first<{
      community_id: Hex;
      community_origin: string;
      client_id: string;
      jkt: string;
      scope: MobileScopeString;
      account_id: string;
      author_id: Hex;
      wallet: Address;
      blocked: number;
    }>();

  const client = row ? findClient(params.clients, row.client_id) : undefined;
  if (!row || !equalTokens(row.jkt, proof.jkt) || !client || !clientAllowsScope(client, row.scope)) {
    fail("invalid_token", 401);
  }
  if (row.blocked) {
    fail("account_blocked", 403);
  }

  return {
    communityId: row.community_id,
    origin: row.community_origin,
    accountId: row.account_id,
    authorId: row.author_id,
    wallet: row.wallet,
    scope: row.scope,
  };
}

export async function mobileAuthLogout(params: {
  readonly db: D1Database;
  readonly context: AuthContext;
  readonly dpopHeader: string | null;
  readonly body: Record<string, unknown>;
  readonly nowMs: number;
}): Promise<void> {
  const proof = await verifyAndRecordDpopProof({
    db: params.db,
    dpopHeader: params.dpopHeader,
    expectedMethod: "POST",
    expectedUri: `${params.context.origin}/api/mobile/auth/logout`,
    nowMs: params.nowMs,
  });

  try {
    exact(params.body, ["clientId", "refresh_token"]);
  } catch {
    fail("invalid_request", 400);
  }
  const clientId = typeof params.body.clientId === "string" ? params.body.clientId : "";
  const refreshToken =
    typeof params.body.refresh_token === "string" ? params.body.refresh_token : "";
  if (!clientId || !HEX_64.test(refreshToken)) {
    fail("invalid_grant", 400);
  }

  const refreshHash = hashText(refreshToken);
  const row = await params.db
    .prepare(
      `SELECT f.family_id,f.jkt
       FROM mobile_refresh_tokens r
       JOIN mobile_token_families f ON f.family_id=r.family_id
       WHERE r.refresh_hash=? AND f.community_id=? AND f.community_origin=? AND f.client_id=?`,
    )
    .bind(refreshHash, params.context.communityId, params.context.origin, clientId)
    .first<{ family_id: string; jkt: string }>();

  if (!row || !equalTokens(row.jkt, proof.jkt)) {
    fail("invalid_grant", 400);
  }

  await revokeFamilyNow(params.db, row.family_id, params.nowMs);
}
