// Pure, Worker-safe request-scoped Ed25519 operator bearer token signing and
// verification helpers for `/api/pirate-names/operator/*`.
// Uses WebCrypto Ed25519 (`crypto.subtle`) with zero Node-only imports
// (`node:crypto`, `node:http`, `node:sqlite`, `node:fs`, `Buffer`, or
// `import.meta.url`) so Cloudflare `workerd` bundles run cleanly.
import type { Hex } from "viem";
import { isCanonicalTldLabel, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";
import {
  importEd25519PrivateKey,
  importEd25519PublicKey,
  parseEd25519PublicKeyDer,
  type ClaimTokenIssuerConfig,
} from "./pirate-name-claim-auth.ts";

export const OPERATOR_TOKEN_TYP = "pirate-operator-auth+jwt";

export type OperatorAuthRole = "community_admin" | "tld_delegate";
export type OperatorAuthMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface OperatorAuthConfig {
  /** Distinct expected audience (`aud`) for operator tokens, e.g. "pirate-name-claim-service:pirate:operator". */
  audience: string;
  /** Maximum permitted token lifetime (exp - iat) in seconds (1..300, default 60). */
  maxTokenLifetimeSeconds?: number;
  /** Allowed clock skew for future `iat` in seconds (0..60, default 30). */
  clockSkewSeconds?: number;
  /** Authorized Ed25519 issuers, each bound to an explicit communityId. */
  issuers: ClaimTokenIssuerConfig[];
}

export interface OperatorAuthTokenPayload {
  iss: string;
  aud: string;
  communityId: Hex;
  actorId: string;
  sessionHash: string;
  bindingId: string;
  role: OperatorAuthRole;
  delegatedTlds?: readonly string[];
  method: OperatorAuthMethod;
  path: string;
  csrfVerified: boolean;
  iat: number;
  exp: number;
}

export interface VerifiedOperatorActor {
  status: "authenticated";
  /** Issuer-scoped actor identifier (`${issuer}:${rawActorId}`). */
  actorId: string;
  /** Raw actor identifier (e.g. community account_id) as signed by the issuer. */
  rawActorId: string;
  /** Originating community session hash (`community_sessions.session_hash`). */
  sessionHash: string;
  /** Originating credential binding ID (`community_sessions.binding_id`). */
  bindingId: string;
  issuer: string;
  role: OperatorAuthRole;
  delegatedTlds?: readonly string[];
  csrfVerified: boolean;
  method: OperatorAuthMethod;
  path: string;
  iat: number;
  exp: number;
}

export type VerifiedOperatorAuthResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | VerifiedOperatorActor;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const VALID_METHODS = new Set<string>(["GET", "POST", "PUT", "DELETE"]);

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function decodeBase64Strict(b64: string): Uint8Array {
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error("invalid_base64");
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  if (input.length === 0 || input.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("invalid_base64url");
  }
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  return decodeBase64Strict(b64);
}

function utf8ToBase64Url(value: string): string {
  return bytesToBase64Url(TEXT_ENCODER.encode(value));
}

function base64UrlToUtf8(input: string): string {
  return TEXT_DECODER.decode(base64UrlToBytes(input));
}

function normalizeDelegatedTlds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
    throw new Error("invalid_delegated_tlds: delegatedTlds must be a non-empty array of at most 64 TLDs");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("invalid_delegated_tlds: each TLD must be a string");
    }
    const normalized = item.trim().toLowerCase();
    if (!isCanonicalTldLabel(normalized)) {
      throw new Error("invalid_delegated_tlds: invalid TLD label");
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export async function signEd25519OperatorAuthToken(
  privateKey: string | CryptoKey,
  payload: OperatorAuthTokenPayload,
  keyId = "default",
): Promise<string> {
  const key = await importEd25519PrivateKey(privateKey);
  const iss = typeof payload.iss === "string" ? payload.iss.trim() : "";
  const aud = typeof payload.aud === "string" ? payload.aud.trim() : "";
  const actorId = typeof payload.actorId === "string" ? payload.actorId.trim() : "";
  const sessionHash = typeof payload.sessionHash === "string" ? payload.sessionHash.trim() : "";
  const bindingId = typeof payload.bindingId === "string" ? payload.bindingId.trim() : "";
  const kid = typeof keyId === "string" ? keyId.trim() : "";
  if (!iss || iss.includes(":") || !aud || !kid) {
    throw new Error("invalid_operator_token: iss, aud, and keyId must be non-empty");
  }
  if (!actorId || actorId.length > 96) {
    throw new Error("invalid_operator_token: actorId must be 1..96 characters");
  }
  if (!sessionHash || sessionHash.length > 128 || /\s/.test(sessionHash)) {
    throw new Error("invalid_operator_token: sessionHash must be 1..128 non-whitespace characters");
  }
  if (!bindingId || bindingId.length > 128 || /\s/.test(bindingId)) {
    throw new Error("invalid_operator_token: bindingId must be 1..128 non-whitespace characters");
  }
  requireNonzeroBytes32(payload.communityId, "invalid_operator_token");
  if (payload.role !== "community_admin" && payload.role !== "tld_delegate") {
    throw new Error("invalid_operator_token: unsupported operator role");
  }
  const method = payload.method.toUpperCase() as OperatorAuthMethod;
  if (!VALID_METHODS.has(method)) {
    throw new Error("invalid_operator_token: unsupported HTTP method");
  }
  if (
    typeof payload.path !== "string" ||
    !payload.path.startsWith("/api/pirate-names/operator/") ||
    payload.path.includes("?") ||
    payload.path.includes("#")
  ) {
    throw new Error("invalid_operator_token: path must be a canonical /api/pirate-names/operator/* pathname");
  }
  if (typeof payload.csrfVerified !== "boolean") {
    throw new Error("invalid_operator_token: csrfVerified must be a boolean");
  }
  if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) || payload.exp <= payload.iat) {
    throw new Error("invalid_operator_token: invalid iat/exp");
  }
  let delegatedTlds: string[] | undefined;
  if (payload.delegatedTlds !== undefined) {
    delegatedTlds = normalizeDelegatedTlds(payload.delegatedTlds);
  } else if (payload.role === "tld_delegate") {
    throw new Error("invalid_operator_token: tld_delegate requires delegatedTlds");
  }

  const headerB64 = utf8ToBase64Url(
    JSON.stringify({ alg: "EdDSA", typ: OPERATOR_TOKEN_TYP, kid }),
  );
  const payloadB64 = utf8ToBase64Url(
    JSON.stringify({
      iss,
      aud,
      communityId: payload.communityId.toLowerCase(),
      actorId,
      sessionHash,
      bindingId,
      role: payload.role,
      ...(delegatedTlds ? { delegatedTlds } : {}),
      method,
      path: payload.path,
      csrfVerified: payload.csrfVerified,
      iat: payload.iat,
      exp: payload.exp,
    }),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBuf = await globalThis.crypto.subtle.sign(
    "Ed25519",
    key,
    toArrayBuffer(TEXT_ENCODER.encode(signingInput)),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

export function createEd25519OperatorTokenVerifier(
  auth: OperatorAuthConfig,
  expectedCommunityId: Hex,
  nowSec: () => number = () => Math.floor(Date.now() / 1000),
): (request: Request) => Promise<VerifiedOperatorAuthResult> {
  const maxLifetime = auth.maxTokenLifetimeSeconds ?? 60;
  const clockSkew = auth.clockSkewSeconds ?? 30;
  if (!auth.audience || auth.audience.trim().length === 0) {
    throw new Error("invalid_config: operatorAuth.audience must be non-empty");
  }
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime < 1 || maxLifetime > 300) {
    throw new Error("invalid_config: operatorAuth.maxTokenLifetimeSeconds must be between 1 and 300");
  }
  if (!Number.isSafeInteger(clockSkew) || clockSkew < 0 || clockSkew > 60) {
    throw new Error("invalid_config: operatorAuth.clockSkewSeconds must be between 0 and 60");
  }
  if (!Array.isArray(auth.issuers) || auth.issuers.length === 0) {
    throw new Error("invalid_config: operatorAuth.issuers must contain at least one Ed25519 issuer");
  }

  interface IssuerEntry {
    issuer: string;
    communityId: string;
    publicKeyPem: string;
    label: string;
    importedKey?: Promise<CryptoKey>;
  }

  const issuerMap = new Map<string, IssuerEntry>();
  for (let i = 0; i < auth.issuers.length; i++) {
    const entry = auth.issuers[i]!;
    const issuer = entry.issuer.trim();
    const kid = (entry.keyId ?? "default").trim();
    if (!issuer || issuer.includes(":") || !kid) {
      throw new Error(`invalid_config: operatorAuth.issuers[${i}] requires non-empty issuer (without ':') and keyId`);
    }
    requireNonzeroBytes32(entry.communityId, "invalid_config");
    const mapKey = `${issuer}\0${kid}`;
    if (issuerMap.has(mapKey)) {
      throw new Error(`invalid_config: duplicate operator issuer/keyId (${issuer}/${kid})`);
    }
    const label = `operatorAuth.issuers[${i}].publicKeyPem`;
    parseEd25519PublicKeyDer(entry.publicKeyPem, label);
    issuerMap.set(mapKey, {
      issuer,
      communityId: entry.communityId.toLowerCase(),
      publicKeyPem: entry.publicKeyPem,
      label,
    });
  }
  const expectedCommunityLower = expectedCommunityId.toLowerCase();

  return async (request: Request): Promise<VerifiedOperatorAuthResult> => {
    const header = request.headers.get("authorization");
    if (header === null || header.trim() === "") {
      return { status: "unauthenticated" };
    }
    const match = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header.trim());
    if (!match) {
      return { status: "unauthenticated" };
    }
    const [, headerB64, payloadB64, sigB64] = match;
    let parsedHeader: Record<string, unknown>;
    let parsedPayload: Record<string, unknown>;
    try {
      parsedHeader = JSON.parse(base64UrlToUtf8(headerB64!)) as Record<string, unknown>;
      parsedPayload = JSON.parse(base64UrlToUtf8(payloadB64!)) as Record<string, unknown>;
    } catch {
      return { status: "unauthenticated" };
    }
    if (
      parsedHeader.alg !== "EdDSA" ||
      parsedHeader.typ !== OPERATOR_TOKEN_TYP ||
      typeof parsedHeader.kid !== "string" ||
      parsedHeader.kid.trim().length === 0
    ) {
      return { status: "unauthenticated" };
    }
    if (
      typeof parsedPayload.iss !== "string" ||
      parsedPayload.aud !== auth.audience ||
      typeof parsedPayload.communityId !== "string" ||
      parsedPayload.communityId.toLowerCase() !== expectedCommunityLower ||
      typeof parsedPayload.actorId !== "string" ||
      parsedPayload.actorId.trim().length < 1 ||
      parsedPayload.actorId.trim().length > 96 ||
      typeof parsedPayload.sessionHash !== "string" ||
      parsedPayload.sessionHash.trim().length < 1 ||
      parsedPayload.sessionHash.trim().length > 128 ||
      /\s/.test(parsedPayload.sessionHash) ||
      typeof parsedPayload.bindingId !== "string" ||
      parsedPayload.bindingId.trim().length < 1 ||
      parsedPayload.bindingId.trim().length > 128 ||
      /\s/.test(parsedPayload.bindingId) ||
      typeof parsedPayload.method !== "string" ||
      !VALID_METHODS.has(parsedPayload.method) ||
      typeof parsedPayload.path !== "string" ||
      !parsedPayload.path.startsWith("/api/pirate-names/operator/") ||
      typeof parsedPayload.csrfVerified !== "boolean" ||
      typeof parsedPayload.iat !== "number" ||
      !Number.isSafeInteger(parsedPayload.iat) ||
      typeof parsedPayload.exp !== "number" ||
      !Number.isSafeInteger(parsedPayload.exp)
    ) {
      return { status: "unauthenticated" };
    }
    const now = nowSec();
    const lifetime = parsedPayload.exp - parsedPayload.iat;
    if (lifetime <= 0 || lifetime > maxLifetime || parsedPayload.iat > now + clockSkew || parsedPayload.exp <= now) {
      return { status: "unauthenticated" };
    }
    const issuerEntry = issuerMap.get(`${parsedPayload.iss}\0${parsedHeader.kid}`);
    if (!issuerEntry || issuerEntry.communityId !== expectedCommunityLower) {
      return { status: "unauthenticated" };
    }
    let sigBytes: Uint8Array;
    try {
      sigBytes = base64UrlToBytes(sigB64!);
    } catch {
      return { status: "unauthenticated" };
    }
    if (sigBytes.length !== 64) {
      return { status: "unauthenticated" };
    }
    if (!issuerEntry.importedKey) {
      issuerEntry.importedKey = importEd25519PublicKey(issuerEntry.publicKeyPem, issuerEntry.label);
    }
    const publicKey = await issuerEntry.importedKey;
    const signingInput = TEXT_ENCODER.encode(`${headerB64}.${payloadB64}`);
    const verified = await globalThis.crypto.subtle.verify(
      "Ed25519",
      publicKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(signingInput),
    );
    if (!verified) {
      return { status: "unauthenticated" };
    }

    // Bind verified token strictly to the exact incoming HTTP method and pathname.
    const requestMethod = request.method.toUpperCase();
    const requestPath = new URL(request.url).pathname;
    if (parsedPayload.method !== requestMethod || parsedPayload.path !== requestPath) {
      return { status: "forbidden" };
    }

    const role = parsedPayload.role;
    if (role !== "community_admin" && role !== "tld_delegate") {
      return { status: "forbidden" };
    }
    let delegatedTlds: string[] | undefined;
    if (parsedPayload.delegatedTlds !== undefined) {
      try {
        delegatedTlds = normalizeDelegatedTlds(parsedPayload.delegatedTlds);
      } catch {
        return { status: "forbidden" };
      }
    } else if (role === "tld_delegate") {
      return { status: "forbidden" };
    }

    const rawActorId = parsedPayload.actorId.trim();
    const sessionHash = parsedPayload.sessionHash.trim();
    const bindingId = parsedPayload.bindingId.trim();
    const scopedActorId = `${issuerEntry.issuer}:${rawActorId}`;
    if (scopedActorId.length > 128) {
      return { status: "unauthenticated" };
    }

    return {
      status: "authenticated",
      actorId: scopedActorId,
      rawActorId,
      sessionHash,
      bindingId,
      issuer: issuerEntry.issuer,
      role,
      ...(delegatedTlds ? { delegatedTlds } : {}),
      csrfVerified: parsedPayload.csrfVerified,
      method: parsedPayload.method as OperatorAuthMethod,
      path: parsedPayload.path,
      iat: parsedPayload.iat,
      exp: parsedPayload.exp,
    };
  };
}
