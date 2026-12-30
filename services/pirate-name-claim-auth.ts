// Pure, Worker-safe Ed25519 bearer token signing and verification helpers for
// the V4 `.pirate` claim service and optional same-origin community proxy.
// Uses WebCrypto Ed25519 (`crypto.subtle`) with zero Node-only imports
// (`node:crypto`, `node:http`, `node:sqlite`, `node:fs`, `Buffer`, or
// `import.meta.url`) so Cloudflare `workerd` bundles run cleanly regardless of
// Node compatibility flags.
import { getAddress, type Address, type Hex } from "viem";
import { requireNonzeroAddress, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";

export interface ClaimTokenIssuerConfig {
  /** Unique issuer identifier (e.g. community backend origin or service ID). */
  issuer: string;
  /** Community ID (bytes32 0x...) this issuer is authorized to mint claim tokens for. */
  communityId: Hex;
  /** Ed25519 SPKI public key in PEM format. */
  publicKeyPem: string;
  /** Key ID (`kid`) for safe key rotation; defaults to "default". */
  keyId?: string;
}

export interface ClaimAuthConfig {
  /** Expected token audience (`aud`), e.g. "pirate-name-claim-service:pirate". */
  audience: string;
  /** Maximum permitted token lifetime (exp - iat) in seconds (1..600, default 300). */
  maxTokenLifetimeSeconds?: number;
  /** Allowed clock skew for future `iat` in seconds (0..60, default 30). */
  clockSkewSeconds?: number;
  /** Authorized Ed25519 issuers, each bound to an explicit communityId. */
  issuers: ClaimTokenIssuerConfig[];
}

export interface ClaimAuthTokenPayload {
  iss: string;
  aud: string;
  communityId: Hex;
  subjectId: string;
  authorId?: Hex;
  recipient: Address;
  /** All EVM wallets proven linked to this member's account on the community server. */
  wallets?: Address[];
  /** Whether the community proxy verified Origin + X-CSRF-Token on this request. */
  csrfVerified?: boolean;
  iat: number;
  exp: number;
}

export interface VerifiedClaimSubject {
  subjectId: string;
  authorId?: Hex;
  recipient: Address;
  /** Server-proven wallets linked to this member's account (always contains `recipient`). */
  wallets?: Address[];
  /** True when the proxy verified Origin + X-CSRF-Token on this request. */
  csrfVerified?: boolean;
}

export class ClaimAuthError extends Error {
  readonly code = "unauthorized";
  readonly status = 401;
  constructor(message = "unauthorized") {
    super(message);
    this.name = "ClaimAuthError";
  }
}

export const CLAIM_TOKEN_TYP = "pirate-claim-auth+jwt";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

// RFC 8410 Ed25519 SPKI header (12 bytes) + 32-byte public key = 44 bytes total.
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

// RFC 8410 Ed25519 PKCS#8 AlgorithmIdentifier + PrivateKey OCTET STRING header
// (after SEQUENCE tag+len and INTEGER version 0 or 1):
// 30 05 06 03 2b 65 70 (OID 1.3.101.112 = id-Ed25519) 04 22 04 20 (+ 32-byte seed).
const ED25519_PKCS8_BODY_PREFIX = new Uint8Array([
  0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesEqualAt(bytes: Uint8Array, offset: number, expected: Uint8Array): boolean {
  if (offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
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

function decodePemBlock(pem: string, expectedTag: "PUBLIC KEY" | "PRIVATE KEY"): Uint8Array {
  if (typeof pem !== "string") {
    throw new Error("invalid_pem");
  }
  const trimmed = pem.trim();
  const re =
    expectedTag === "PUBLIC KEY"
      ? /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----END PUBLIC KEY-----$/
      : /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----END PRIVATE KEY-----$/;
  const match = re.exec(trimmed);
  if (!match) {
    throw new Error("invalid_pem");
  }
  const body = match[1]!.replace(/[\r\n\s]+/g, "");
  return decodeBase64Strict(body);
}

export function parseEd25519PublicKeyDer(pem: string, label: string): Uint8Array {
  let der: Uint8Array;
  try {
    der = decodePemBlock(pem, "PUBLIC KEY");
  } catch {
    throw new Error(`invalid_config: ${label} is not a valid PEM public key`);
  }
  if (der.length !== 44 || !bytesEqualAt(der, 0, ED25519_SPKI_PREFIX)) {
    throw new Error(`invalid_config: ${label} must be an Ed25519 public key`);
  }
  return der;
}

export function parseEd25519PrivateKeyDer(pem: string, label = "signingKeyPem"): Uint8Array {
  let der: Uint8Array;
  try {
    der = decodePemBlock(pem, "PRIVATE KEY");
  } catch {
    throw new Error(`invalid_key: ${label} is not a valid private key`);
  }
  // Standard RFC 8410 v0 (48 bytes) or RFC 5958 v1 (with optional public key attribute).
  if (
    der.length < 48 ||
    der[0] !== 0x30 ||
    der[1] !== der.length - 2 ||
    der[2] !== 0x02 ||
    der[3] !== 0x01 ||
    (der[4] !== 0x00 && der[4] !== 0x01) ||
    !bytesEqualAt(der, 5, ED25519_PKCS8_BODY_PREFIX) ||
    (der[4] === 0x00 && der.length !== 48)
  ) {
    throw new Error(`invalid_key: ${label} must be an Ed25519 private key`);
  }
  return der;
}

export async function importEd25519PublicKey(pem: string, label: string): Promise<CryptoKey> {
  const der = parseEd25519PublicKeyDer(pem, label);
  try {
    return await globalThis.crypto.subtle.importKey(
      "spki",
      toArrayBuffer(der),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
  } catch {
    throw new Error(`invalid_config: ${label} must be an Ed25519 public key`);
  }
}

export async function importEd25519PrivateKey(
  input: string | CryptoKey,
  label = "signingKeyPem",
): Promise<CryptoKey> {
  if (typeof input !== "string") {
    const algName = (input.algorithm as { name?: string } | undefined)?.name;
    if (input.type !== "private" || algName?.toUpperCase() !== "ED25519") {
      throw new Error(`invalid_key: ${label} must be an Ed25519 private key`);
    }
    return input;
  }
  const der = parseEd25519PrivateKeyDer(input, label);
  try {
    return await globalThis.crypto.subtle.importKey(
      "pkcs8",
      toArrayBuffer(der),
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  } catch {
    throw new Error(`invalid_key: ${label} must be an Ed25519 private key`);
  }
}

export async function signEd25519ClaimAuthToken(
  privateKey: string | CryptoKey,
  payload: ClaimAuthTokenPayload,
  keyId = "default",
): Promise<string> {
  const key = await importEd25519PrivateKey(privateKey);
  const headerB64 = utf8ToBase64Url(
    JSON.stringify({ alg: "EdDSA", typ: CLAIM_TOKEN_TYP, kid: keyId }),
  );
  if (payload.authorId !== undefined) {
    requireNonzeroBytes32(payload.authorId, "invalid_author_id");
  }
  const normalizedRecipient = getAddress(payload.recipient);
  let normalizedWallets: Address[] | undefined;
  if (payload.wallets !== undefined) {
    if (!Array.isArray(payload.wallets) || payload.wallets.length > 64) {
      throw new Error("invalid_wallets: wallets must be an array of at most 64 addresses");
    }
    const seen = new Set<string>();
    normalizedWallets = [];
    for (const rawWallet of payload.wallets) {
      const addr = requireNonzeroAddress(rawWallet, "invalid_wallets");
      const lower = addr.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        normalizedWallets.push(addr);
      }
    }
    if (!seen.has(normalizedRecipient.toLowerCase())) {
      normalizedWallets.unshift(normalizedRecipient);
    }
  }
  const payloadB64 = utf8ToBase64Url(
    JSON.stringify({
      iss: payload.iss,
      aud: payload.aud,
      communityId: payload.communityId.toLowerCase(),
      subjectId: payload.subjectId,
      ...(payload.authorId !== undefined ? { authorId: payload.authorId.toLowerCase() } : {}),
      recipient: normalizedRecipient,
      ...(normalizedWallets !== undefined ? { wallets: normalizedWallets } : {}),
      ...(payload.csrfVerified !== undefined ? { csrfVerified: Boolean(payload.csrfVerified) } : {}),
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
  const sigB64 = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${signingInput}.${sigB64}`;
}

export function createEd25519TokenVerifier(
  auth: ClaimAuthConfig,
  expectedCommunityId: Hex,
  nowSec: () => number = () => Math.floor(Date.now() / 1000),
): (authorizationHeader: string | null) => Promise<VerifiedClaimSubject | null> {
  const maxLifetime = auth.maxTokenLifetimeSeconds ?? 300;
  const clockSkew = auth.clockSkewSeconds ?? 30;
  if (!auth.audience || auth.audience.trim().length === 0) {
    throw new Error("invalid_config: auth.audience must be non-empty");
  }
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime < 1 || maxLifetime > 600) {
    throw new Error("invalid_config: auth.maxTokenLifetimeSeconds must be between 1 and 600");
  }
  if (!Number.isSafeInteger(clockSkew) || clockSkew < 0 || clockSkew > 60) {
    throw new Error("invalid_config: auth.clockSkewSeconds must be between 0 and 60");
  }
  if (!Array.isArray(auth.issuers) || auth.issuers.length === 0) {
    throw new Error("invalid_config: auth.issuers must contain at least one Ed25519 issuer");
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
      throw new Error(`invalid_config: auth.issuers[${i}] requires non-empty issuer (without ':') and keyId`);
    }
    requireNonzeroBytes32(entry.communityId, "invalid_config");
    const mapKey = `${issuer}\0${kid}`;
    if (issuerMap.has(mapKey)) {
      throw new Error(`invalid_config: duplicate issuer/keyId (${issuer}/${kid})`);
    }
    const label = `auth.issuers[${i}].publicKeyPem`;
    // Validate SPKI Ed25519 structure eagerly so invalid keys fail fast at config load.
    parseEd25519PublicKeyDer(entry.publicKeyPem, label);
    issuerMap.set(mapKey, {
      issuer,
      communityId: entry.communityId.toLowerCase(),
      publicKeyPem: entry.publicKeyPem,
      label,
    });
  }
  const expectedCommunityLower = expectedCommunityId.toLowerCase();

  return async (header: string | null): Promise<VerifiedClaimSubject | null> => {
    if (header === null || header.trim() === "") return null;
    const match = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header.trim());
    if (!match) {
      throw new ClaimAuthError("malformed bearer token");
    }
    const [, headerB64, payloadB64, sigB64] = match;
    let parsedHeader: Record<string, unknown>;
    let parsedPayload: Record<string, unknown>;
    try {
      parsedHeader = JSON.parse(base64UrlToUtf8(headerB64!)) as Record<string, unknown>;
      parsedPayload = JSON.parse(base64UrlToUtf8(payloadB64!)) as Record<string, unknown>;
    } catch {
      throw new ClaimAuthError("invalid bearer token encoding");
    }
    if (
      parsedHeader.alg !== "EdDSA" ||
      parsedHeader.typ !== CLAIM_TOKEN_TYP ||
      typeof parsedHeader.kid !== "string" ||
      parsedHeader.kid.trim().length === 0
    ) {
      throw new ClaimAuthError("unsupported bearer token header");
    }
    if (
      typeof parsedPayload.iss !== "string" ||
      parsedPayload.aud !== auth.audience ||
      typeof parsedPayload.communityId !== "string" ||
      parsedPayload.communityId.toLowerCase() !== expectedCommunityLower ||
      typeof parsedPayload.subjectId !== "string" ||
      parsedPayload.subjectId.length < 1 ||
      parsedPayload.subjectId.length > 96 ||
      typeof parsedPayload.iat !== "number" ||
      !Number.isSafeInteger(parsedPayload.iat) ||
      typeof parsedPayload.exp !== "number" ||
      !Number.isSafeInteger(parsedPayload.exp)
    ) {
      throw new ClaimAuthError("invalid bearer token claims");
    }
    const now = nowSec();
    const lifetime = parsedPayload.exp - parsedPayload.iat;
    if (lifetime <= 0 || lifetime > maxLifetime || parsedPayload.iat > now + clockSkew || parsedPayload.exp <= now) {
      throw new ClaimAuthError("expired or over-lifetime bearer token");
    }
    const issuerEntry = issuerMap.get(`${parsedPayload.iss}\0${parsedHeader.kid}`);
    if (!issuerEntry || issuerEntry.communityId !== expectedCommunityLower) {
      throw new ClaimAuthError("untrusted token issuer or community mismatch");
    }
    let sigBytes: Uint8Array;
    try {
      sigBytes = base64UrlToBytes(sigB64!);
    } catch {
      throw new ClaimAuthError("invalid bearer token signature encoding");
    }
    if (sigBytes.length !== 64) {
      throw new ClaimAuthError("invalid bearer token signature");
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
      throw new ClaimAuthError("invalid bearer token signature");
    }
    let recipient: Address;
    try {
      recipient = requireNonzeroAddress(parsedPayload.recipient, "unauthorized");
    } catch {
      throw new ClaimAuthError("invalid bearer token recipient");
    }
    let authorId: Hex | undefined;
    if (parsedPayload.authorId !== undefined) {
      if (typeof parsedPayload.authorId !== "string" || !/^0x[0-9a-f]{64}$/i.test(parsedPayload.authorId)) {
        throw new ClaimAuthError("invalid bearer token authorId");
      }
      authorId = parsedPayload.authorId.toLowerCase() as Hex;
    }
    let wallets: Address[] | undefined;
    if (parsedPayload.wallets !== undefined) {
      if (!Array.isArray(parsedPayload.wallets) || parsedPayload.wallets.length === 0 || parsedPayload.wallets.length > 64) {
        throw new ClaimAuthError("invalid bearer token wallets");
      }
      const seen = new Set<string>();
      wallets = [];
      for (const rawWallet of parsedPayload.wallets) {
        let addr: Address;
        try {
          addr = requireNonzeroAddress(rawWallet, "unauthorized");
        } catch {
          throw new ClaimAuthError("invalid bearer token wallets");
        }
        const lower = addr.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          wallets.push(addr);
        }
      }
      if (!seen.has(recipient.toLowerCase())) {
        wallets.unshift(recipient);
      }
    }
    const scopedSubjectId = `${issuerEntry.issuer}:${parsedPayload.subjectId}`;
    if (scopedSubjectId.length > 128) {
      throw new ClaimAuthError("scoped subjectId exceeds maximum length");
    }
    return {
      subjectId: scopedSubjectId,
      ...(authorId ? { authorId } : {}),
      recipient,
      ...(wallets ? { wallets } : { wallets: [recipient] }),
      ...(typeof parsedPayload.csrfVerified === "boolean" ? { csrfVerified: parsedPayload.csrfVerified } : {}),
    };
  };
}
