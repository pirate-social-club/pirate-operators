// Pure, Worker-safe Ed25519 bearer token signing and verification helpers for
// the V4 `.pirate` claim service and optional same-origin community proxy.
// Contains zero Node HTTP/FS/SQLite or `import.meta.url` top-level side effects
// so Cloudflare `workerd` bundles can import it cleanly under `nodejs_compat`.
import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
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
  recipient: Address;
  iat: number;
  exp: number;
}

export interface VerifiedClaimSubject {
  subjectId: string;
  recipient: Address;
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

export function parseEd25519PublicKey(pem: string, label: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new Error(`invalid_config: ${label} is not a valid PEM public key`);
  }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new Error(`invalid_config: ${label} must be an Ed25519 public key`);
  }
  return key;
}

export function parseEd25519PrivateKey(input: string | KeyObject, label = "signingKeyPem"): KeyObject {
  let key: KeyObject;
  try {
    key = typeof input === "string" ? createPrivateKey(input) : input;
  } catch {
    throw new Error(`invalid_key: ${label} is not a valid private key`);
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new Error(`invalid_key: ${label} must be an Ed25519 private key`);
  }
  return key;
}

export function signEd25519ClaimAuthToken(
  privateKeyPem: string | KeyObject,
  payload: ClaimAuthTokenPayload,
  keyId = "default",
): string {
  const key = parseEd25519PrivateKey(privateKeyPem);
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", typ: CLAIM_TOKEN_TYP, kid: keyId }),
  ).toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: payload.iss,
      aud: payload.aud,
      communityId: payload.communityId.toLowerCase(),
      subjectId: payload.subjectId,
      recipient: getAddress(payload.recipient),
      iat: payload.iat,
      exp: payload.exp,
    }),
  ).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = cryptoSign(null, Buffer.from(signingInput, "utf8"), key).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

export function createEd25519TokenVerifier(
  auth: ClaimAuthConfig,
  expectedCommunityId: Hex,
  nowSec: () => number = () => Math.floor(Date.now() / 1000),
): (authorizationHeader: string | null) => VerifiedClaimSubject | null {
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
  const issuerMap = new Map<string, { issuer: string; communityId: string; publicKey: KeyObject }>();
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
    issuerMap.set(mapKey, {
      issuer,
      communityId: entry.communityId.toLowerCase(),
      publicKey: parseEd25519PublicKey(entry.publicKeyPem, `auth.issuers[${i}].publicKeyPem`),
    });
  }
  const expectedCommunityLower = expectedCommunityId.toLowerCase();

  return (header: string | null): VerifiedClaimSubject | null => {
    if (header === null || header.trim() === "") return null;
    const match = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header.trim());
    if (!match) {
      throw new ClaimAuthError("malformed bearer token");
    }
    const [, headerB64, payloadB64, sigB64] = match;
    let parsedHeader: Record<string, unknown>;
    let parsedPayload: Record<string, unknown>;
    try {
      parsedHeader = JSON.parse(Buffer.from(headerB64!, "base64url").toString("utf8")) as Record<string, unknown>;
      parsedPayload = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8")) as Record<string, unknown>;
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
    const sigBytes = Buffer.from(sigB64!, "base64url");
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
    if (sigBytes.length !== 64 || !cryptoVerify(null, signingInput, issuerEntry.publicKey, sigBytes)) {
      throw new ClaimAuthError("invalid bearer token signature");
    }
    let recipient: Address;
    try {
      recipient = requireNonzeroAddress(parsedPayload.recipient, "unauthorized");
    } catch {
      throw new ClaimAuthError("invalid bearer token recipient");
    }
    const scopedSubjectId = `${issuerEntry.issuer}:${parsedPayload.subjectId}`;
    if (scopedSubjectId.length > 128) {
      throw new ClaimAuthError("scoped subjectId exceeds maximum length");
    }
    return { subjectId: scopedSubjectId, recipient };
  };
}
