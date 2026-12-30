// Optional same-origin community-server proxy for `/api/pirate-names/*`.
// Disabled/unmounted (404) unless explicitly configured. Authenticates browser
// requests via the community's signed-in session cookie (plus Origin + X-CSRF-Token
// on POST /api/pirate-names/claims), derives subjectId and recipient strictly from
// the verified server-side session, mints a short-lived WebCrypto Ed25519 bearer
// token carrying (iss, aud, communityId, kid, subjectId, recipient), and forwards
// to the standalone V4 claim service.
import type { D1Database } from "@cloudflare/workers-types";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  accountSession,
  authenticatedWrite,
  listAccountWallets,
  type AccountSession,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { CommunityError, jsonBody } from "../packages/community/common.ts";
import { isCanonicalTldLabel, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";
import {
  importEd25519PrivateKey,
  parseEd25519PrivateKeyDer,
  signEd25519ClaimAuthToken,
} from "./pirate-name-claim-auth.ts";
import { signEd25519OperatorAuthToken } from "./pirate-operator-auth.ts";

export interface PirateNamesProxyConfig {
  claimServiceBaseUrl: string;
  issuer: string;
  audience: string;
  /** Distinct audience for request-scoped operator tokens; defaults to `${audience}:operator`. */
  operatorAudience?: string;
  communityId: Hex;
  keyId?: string;
  signingKeyPem: string | CryptoKey;
  tokenLifetimeSeconds?: number;
  operatorTokenLifetimeSeconds?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface ParsedPirateNamesProxyConfig {
  claimServiceBaseUrl: string;
  issuer: string;
  audience: string;
  operatorAudience: string;
  communityId: Hex;
  keyId: string;
  getSigningKey: () => Promise<CryptoKey>;
  tokenLifetimeSeconds: number;
  operatorTokenLifetimeSeconds: number;
  timeoutMs: number;
  fetch: typeof fetch;
}

function parseHttpBaseUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`invalid_proxy_config: ${label} must be a non-empty URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid_proxy_config: ${label} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid_proxy_config: ${label} must use http or https`);
  }
  return value.replace(/\/+$/, "");
}

function createSigningKeyLoader(input: string | CryptoKey): () => Promise<CryptoKey> {
  if (typeof input === "string") {
    try {
      parseEd25519PrivateKeyDer(input, "signingKeyPem");
    } catch (error) {
      throw new Error(`invalid_proxy_config: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    const algName = (input.algorithm as { name?: string } | undefined)?.name;
    if (input.type !== "private" || algName?.toUpperCase() !== "ED25519") {
      throw new Error("invalid_proxy_config: signingKeyPem must be an Ed25519 private key");
    }
  }
  let cached: Promise<CryptoKey> | undefined;
  return () => {
    if (!cached) {
      cached = importEd25519PrivateKey(input, "signingKeyPem");
    }
    return cached;
  };
}

export function parsePirateNamesProxyConfig(
  raw: PirateNamesProxyConfig,
  expectedCommunityId?: Hex,
): ParsedPirateNamesProxyConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_proxy_config: config must be an object");
  }
  const claimServiceBaseUrl = parseHttpBaseUrl(raw.claimServiceBaseUrl, "claimServiceBaseUrl");
  const issuer = typeof raw.issuer === "string" ? raw.issuer.trim() : "";
  const audience = typeof raw.audience === "string" ? raw.audience.trim() : "";
  const operatorAudience =
    raw.operatorAudience !== undefined ? String(raw.operatorAudience).trim() : `${audience}:operator`;
  const keyId = (raw.keyId ?? "default").trim();
  if (!issuer || issuer.includes(":")) {
    throw new Error("invalid_proxy_config: issuer must be non-empty and must not contain ':'");
  }
  if (!audience) {
    throw new Error("invalid_proxy_config: audience must be non-empty");
  }
  if (!operatorAudience || operatorAudience === audience) {
    throw new Error("invalid_proxy_config: operatorAudience must be non-empty and distinct from audience");
  }
  if (!keyId) {
    throw new Error("invalid_proxy_config: keyId must be non-empty");
  }
  requireNonzeroBytes32(raw.communityId, "invalid_proxy_config");
  if (expectedCommunityId && raw.communityId.toLowerCase() !== expectedCommunityId.toLowerCase()) {
    throw new Error("invalid_proxy_config: communityId does not match community application identity");
  }
  const getSigningKey = createSigningKeyLoader(raw.signingKeyPem);
  const tokenLifetimeSeconds = Number(raw.tokenLifetimeSeconds ?? 60);
  if (!Number.isSafeInteger(tokenLifetimeSeconds) || tokenLifetimeSeconds < 1 || tokenLifetimeSeconds > 300) {
    throw new Error("invalid_proxy_config: tokenLifetimeSeconds must be between 1 and 300");
  }
  const operatorTokenLifetimeSeconds = Number(
    raw.operatorTokenLifetimeSeconds ?? Math.min(tokenLifetimeSeconds, 30),
  );
  if (
    !Number.isSafeInteger(operatorTokenLifetimeSeconds) ||
    operatorTokenLifetimeSeconds < 1 ||
    operatorTokenLifetimeSeconds > 300
  ) {
    throw new Error("invalid_proxy_config: operatorTokenLifetimeSeconds must be between 1 and 300");
  }
  const timeoutMs = Number(raw.timeoutMs ?? 10_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    throw new Error("invalid_proxy_config: timeoutMs must be between 500 and 30000");
  }
  return {
    claimServiceBaseUrl,
    issuer,
    audience,
    operatorAudience,
    communityId: raw.communityId,
    keyId,
    getSigningKey,
    tokenLifetimeSeconds,
    operatorTokenLifetimeSeconds,
    timeoutMs,
    fetch: raw.fetch ?? ((input, init) => globalThis.fetch(input, init)),
  };
}

export function parsePirateNamesProxyEnv(
  configJson: string | undefined,
  signingKeyPem: string | undefined,
  expectedCommunityId: Hex,
): ParsedPirateNamesProxyConfig | null {
  const hasConfig = typeof configJson === "string" && configJson.trim().length > 0;
  const hasKey = typeof signingKeyPem === "string" && signingKeyPem.trim().length > 0;
  if (!hasConfig && !hasKey) return null;
  if (!hasConfig || !hasKey) {
    throw new CommunityError("pirate_names_proxy_misconfigured", 503);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(configJson) as Record<string, unknown>;
  } catch {
    throw new CommunityError("pirate_names_proxy_misconfigured", 503);
  }
  try {
    return parsePirateNamesProxyConfig(
      {
        claimServiceBaseUrl: String(parsed.claimServiceBaseUrl ?? ""),
        issuer: String(parsed.issuer ?? ""),
        audience: String(parsed.audience ?? ""),
        ...(parsed.operatorAudience !== undefined ? { operatorAudience: String(parsed.operatorAudience) } : {}),
        communityId: String(parsed.communityId ?? "") as Hex,
        ...(parsed.keyId !== undefined ? { keyId: String(parsed.keyId) } : {}),
        signingKeyPem,
        ...(parsed.tokenLifetimeSeconds !== undefined ? { tokenLifetimeSeconds: Number(parsed.tokenLifetimeSeconds) } : {}),
        ...(parsed.operatorTokenLifetimeSeconds !== undefined
          ? { operatorTokenLifetimeSeconds: Number(parsed.operatorTokenLifetimeSeconds) }
          : {}),
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: Number(parsed.timeoutMs) } : {}),
      },
      expectedCommunityId,
    );
  } catch {
    throw new CommunityError("pirate_names_proxy_misconfigured", 503);
  }
}

export type PirateOperatorRoleResolution =
  | { role: "community_admin" }
  | { role: "tld_delegate"; delegatedTlds: readonly string[] };

export interface PirateNamesProxyPorts {
  db: D1Database;
  context: AuthContext;
  proxyConfig: PirateNamesProxyConfig | ParsedPirateNamesProxyConfig;
  /** Live operator role resolver for `/api/pirate-names/operator/*`. Defaults fail-closed to non-operator (403). */
  resolveOperatorRole?: (input: {
    session: AccountSession;
    wallets: readonly Address[];
    request: Request;
    tld?: string;
  }) => Promise<PirateOperatorRoleResolution | null> | PirateOperatorRoleResolution | null;
  nowMs?: () => number;
}

function isParsedConfig(
  cfg: PirateNamesProxyConfig | ParsedPirateNamesProxyConfig,
): cfg is ParsedPirateNamesProxyConfig {
  return "getSigningKey" in cfg;
}

/** Same-origin community-server proxy for `/api/pirate-names/{tlds,mine,suggest,quote,claims,claims/:requestId}`. */
export async function pirateNamesCommunityProxyApi(
  request: Request,
  ports: PirateNamesProxyPorts,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/api/pirate-names" && !path.startsWith("/api/pirate-names/")) {
    return null;
  }

  const baseHeaders = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    vary: "Cookie",
  });
  const reply = (body: unknown, status = 200, extraHeaders?: Record<string, string>) => {
    const h = new Headers(baseHeaders);
    for (const [k, v] of Object.entries(extraHeaders ?? {})) h.set(k, v);
    return Response.json(body, { status, headers: h });
  };

  let config: ParsedPirateNamesProxyConfig;
  try {
    config = isParsedConfig(ports.proxyConfig)
      ? ports.proxyConfig
      : parsePirateNamesProxyConfig(ports.proxyConfig, ports.context.communityId);
    if (config.communityId.toLowerCase() !== ports.context.communityId.toLowerCase()) {
      return reply({ error: "pirate_names_proxy_misconfigured", message: "community identity mismatch" }, 503);
    }
  } catch {
    return reply({ error: "pirate_names_proxy_misconfigured", message: "claim proxy configuration is invalid" }, 503);
  }

  // Classify supported routes strictly before forwarding anything upstream.
  type ProxyRouteKind =
    | "tlds"
    | "mine"
    | "holdings"
    | "received"
    | "primary_get"
    | "primary_put"
    | "primary_delete"
    | "suggest"
    | "quote"
    | "claims"
    | "claim_status"
    | "claim_resume"
    | "operator_claims_enabled_get"
    | "operator_claims_enabled_post"
    | "operator_tlds"
    | "operator_tld_detail"
    | "operator_tld_records"
    | "operator_policy"
    | "operator_overrides"
    | "operator_gift_recipient"
    | "operator_write_preview"
    | "operator_write_resume"
    | "member_payment_quote"
    | "member_payment_resume"
    | "member_reminders"
    | "member_store_listings"
    | "member_store_terms"
    | "auctions_list"
    | "auctions_resume"
    | "operator_falling_resume"
    | "operator_falling_create"
    | "operator_falling_cancel"
    | "member_falling_buy"
    | "highest_bid_auctions_list"
    | "highest_bid_auctions_resume"
    | "operator_highest_resume"
    | "operator_highest_create"
    | "operator_highest_cancel"
    | "member_highest_bid"
    | "member_highest_settle"
    | "member_highest_refund_expired"
    | "member_highest_claim_refund";
  let routeKind: ProxyRouteKind;
  let claimRequestId: string | undefined;
  let operatorTld: string | undefined;
  let lotId: string | undefined;
  let method: "GET" | "POST" | "PUT" | "DELETE";

  const decodePathTld = (rawSegment: string): string | null => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (decoded.includes("/")) return null;
    const normalized = decoded.trim().toLowerCase();
    return isCanonicalTldLabel(normalized) ? normalized : null;
  };

  const operatorClaimsMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/claims-enabled$/.exec(path);
  const operatorTldDetailMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)$/.exec(path);
  const operatorTldRecordsMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/records$/.exec(path);
  const operatorPolicyMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/policy$/.exec(path);
  const operatorOverridesMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/overrides$/.exec(path);
  const operatorWritePreviewMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/write-preview$/.exec(path);
  const operatorWriteResumeMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/write-resume$/.exec(path);
  const operatorFallingCreateMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/auctions\/create$/.exec(path);
  const operatorFallingCancelMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/auctions\/([1-9][0-9]*)\/cancel$/.exec(path);
  const operatorFallingResumeMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/auctions\/resume$/.exec(path);
  const memberFallingBuyMatch = /^\/api\/pirate-names\/member\/auctions\/([1-9][0-9]*)\/buy$/.exec(path);
  const operatorHighestCreateMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/highest-bid-auctions\/create$/.exec(path);
  const operatorHighestCancelMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/highest-bid-auctions\/([1-9][0-9]*)\/cancel$/.exec(path);
  const operatorHighestResumeMatch = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/highest-bid-auctions\/resume$/.exec(path);
  const memberHighestBidMatch = /^\/api\/pirate-names\/member\/highest-bid-auctions\/([1-9][0-9]*)\/bid$/.exec(path);
  const memberHighestSettleMatch = /^\/api\/pirate-names\/member\/highest-bid-auctions\/([1-9][0-9]*)\/settle$/.exec(path);
  const memberHighestRefundExpiredMatch = /^\/api\/pirate-names\/member\/highest-bid-auctions\/([1-9][0-9]*)\/refund-expired$/.exec(path);

  if (path === "/api/pirate-names/tlds") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "tlds";
  } else if (path === "/api/pirate-names/mine") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "mine";
  } else if (path === "/api/pirate-names/holdings") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "holdings";
  } else if (path === "/api/pirate-names/received") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "received";
  } else if (path === "/api/pirate-names/primary") {
    if (request.method === "GET") {
      method = "GET";
      routeKind = "primary_get";
    } else if (request.method === "PUT") {
      method = "PUT";
      routeKind = "primary_put";
    } else if (request.method === "DELETE") {
      method = "DELETE";
      routeKind = "primary_delete";
    } else {
      return reply({ error: "method_not_allowed" }, 405, { allow: "GET, PUT, DELETE" });
    }
  } else if (path === "/api/pirate-names/suggest") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "suggest";
  } else if (path === "/api/pirate-names/quote") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "quote";
  } else if (path === "/api/pirate-names/claims") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    method = "POST";
    routeKind = "claims";
  } else if (operatorClaimsMatch) {
    if (request.method !== "GET" && request.method !== "POST") {
      return reply({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    }
    const normalizedOperatorTld = decodePathTld(operatorClaimsMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = request.method === "GET" ? "GET" : "POST";
    routeKind = request.method === "GET" ? "operator_claims_enabled_get" : "operator_claims_enabled_post";
  } else if (path === "/api/pirate-names/operator/tlds") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "GET";
    routeKind = "operator_tlds";
  } else if (operatorTldDetailMatch) {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const normalizedOperatorTld = decodePathTld(operatorTldDetailMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "GET";
    routeKind = "operator_tld_detail";
  } else if (operatorTldRecordsMatch) {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const normalizedOperatorTld = decodePathTld(operatorTldRecordsMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "GET";
    routeKind = "operator_tld_records";
  } else if (operatorPolicyMatch) {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const normalizedOperatorTld = decodePathTld(operatorPolicyMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "GET";
    routeKind = "operator_policy";
  } else if (operatorOverridesMatch) {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const normalizedOperatorTld = decodePathTld(operatorOverridesMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "GET";
    routeKind = "operator_overrides";
  } else if (path === "/api/pirate-names/operator/gift-recipient") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "POST";
    routeKind = "operator_gift_recipient";
  } else if (operatorWritePreviewMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorWritePreviewMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "POST";
    routeKind = "operator_write_preview";
  } else if (operatorWriteResumeMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorWriteResumeMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "POST";
    routeKind = "operator_write_resume";
  } else if (path === "/api/pirate-names/member/payments/quote") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "POST";
    routeKind = "member_payment_quote";
  } else if (path === "/api/pirate-names/member/payments/resume") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "POST";
    routeKind = "member_payment_resume";
  } else if (path === "/api/pirate-names/member/reminders") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "member_reminders";
  } else if (path === "/api/pirate-names/member/store/listings" || path === "/api/pirate-names/member/store/terms") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = path.endsWith("/terms") ? "member_store_terms" : "member_store_listings";
  } else if (path === "/api/pirate-names/auctions") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "auctions_list";
  } else if (path === "/api/pirate-names/auctions/resume") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "POST";
    routeKind = "auctions_resume";
  } else if (operatorFallingResumeMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorFallingResumeMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "POST";
    routeKind = "operator_falling_resume";
  } else if (operatorFallingCreateMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorFallingCreateMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "POST";
    routeKind = "operator_falling_create";
  } else if (operatorFallingCancelMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorFallingCancelMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    lotId = operatorFallingCancelMatch[2]!;
    method = "POST";
    routeKind = "operator_falling_cancel";
  } else if (memberFallingBuyMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    lotId = memberFallingBuyMatch[1]!;
    method = "POST";
    routeKind = "member_falling_buy";
  } else if (path === "/api/pirate-names/highest-bid-auctions") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
    method = "GET";
    routeKind = "highest_bid_auctions_list";
  } else if (path === "/api/pirate-names/highest-bid-auctions/resume") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "POST";
    routeKind = "highest_bid_auctions_resume";
  } else if (operatorHighestResumeMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorHighestResumeMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "POST";
    routeKind = "operator_highest_resume";
  } else if (operatorHighestCreateMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorHighestCreateMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    method = "POST";
    routeKind = "operator_highest_create";
  } else if (operatorHighestCancelMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const normalizedOperatorTld = decodePathTld(operatorHighestCancelMatch[1]!);
    if (!normalizedOperatorTld) return reply({ error: "invalid_tld" }, 400);
    if (url.search) return reply({ error: "invalid_request" }, 400);
    operatorTld = normalizedOperatorTld;
    lotId = operatorHighestCancelMatch[2]!;
    method = "POST";
    routeKind = "operator_highest_cancel";
  } else if (memberHighestBidMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    lotId = memberHighestBidMatch[1]!;
    method = "POST";
    routeKind = "member_highest_bid";
  } else if (memberHighestSettleMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    lotId = memberHighestSettleMatch[1]!;
    method = "POST";
    routeKind = "member_highest_settle";
  } else if (memberHighestRefundExpiredMatch) {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    lotId = memberHighestRefundExpiredMatch[1]!;
    method = "POST";
    routeKind = "member_highest_refund_expired";
  } else if (path === "/api/pirate-names/member/highest-bid-auctions/claim-refund") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (url.search) return reply({ error: "invalid_request" }, 400);
    method = "POST";
    routeKind = "member_highest_claim_refund";
  } else {
    const claimResumeMatch = /^\/api\/pirate-names\/claims\/(0x[0-9a-f]{64})\/resume$/.exec(path);
    if (claimResumeMatch) {
      if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
      method = "POST";
      routeKind = "claim_resume";
      claimRequestId = claimResumeMatch[1]!;
    } else {
      const claimMatch = /^\/api\/pirate-names\/claims\/(0x[0-9a-f]{64})$/.exec(path);
      if (!claimMatch) return reply({ error: "not_found" }, 404);
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, { allow: "GET" });
      method = "GET";
      routeKind = "claim_status";
      claimRequestId = claimMatch[1]!;
    }
  }

  try {
    const now = (ports.nowMs ?? Date.now)();
    // Authenticate browser session; mutating routes (POST /claims, PUT/DELETE /primary) enforce Origin + X-CSRF-Token.
    const isWrite = method === "POST" || method === "PUT" || method === "DELETE";
    const session = isWrite
      ? await authenticatedWrite(request, ports.db, ports.context)
      : await accountSession(request, ports.db, ports.context, now);

    // Reject client-supplied wallet query parameters explicitly on holdings/received/reminders/listings/overrides.
    if (
      (routeKind === "holdings" ||
        routeKind === "received" ||
        routeKind === "member_reminders" ||
        routeKind === "auctions_list" ||
        routeKind === "highest_bid_auctions_list" ||
        routeKind === "operator_overrides") &&
      (url.searchParams.has("wallet") || url.searchParams.has("address") || url.searchParams.has("wallets"))
    ) {
      return reply(
        { error: "wallet_parameter_forbidden", message: "wallet addresses cannot be supplied by clients" },
        400,
      );
    }
    if (routeKind === "member_reminders" && url.search) {
      return reply({ error: "invalid_request" }, 400);
    }
    const storeRead = routeKind === "member_store_listings" || routeKind === "member_store_terms";
    if (storeRead && (request.body || url.search.length > 2048 || !url.searchParams.get("tld"))) {
      return reply({ error: "invalid_request" }, 400);
    }
    const forwardQuery = storeRead || routeKind === "auctions_list" || routeKind === "highest_bid_auctions_list";
    if (forwardQuery) {
      const allowed = new Set(routeKind === "member_store_terms"
        ? ["tld", "label", "signerWallet", "years"]
        : ["tld", "limit", "cursor"]);
      for (const key of url.searchParams.keys()) {
        if (!allowed.delete(key)) return reply({ error: "invalid_request" }, 400);
      }
    }
    let storeSigner: Address | undefined;
    if (routeKind === "member_store_terms") {
      const wallet = url.searchParams.get("signerWallet") ?? "";
      if (!url.searchParams.get("label") || !isAddress(wallet) || wallet === zeroAddress) {
        return reply({ error: "invalid_request" }, 400);
      }
      storeSigner = getAddress(wallet);
    }
    if (routeKind === "claim_resume") {
      for (const key of url.searchParams.keys()) {
        if (key !== "tld") return reply({ error: "invalid_request" }, 400);
      }
    }
    if (routeKind === "operator_overrides") {
      for (const key of url.searchParams.keys()) {
        if (key !== "limit" && key !== "cursor") return reply({ error: "invalid_request" }, 400);
      }
    }

    const rawTldParam = url.searchParams.get("tld");
    let queryTld: string | undefined;
    if (rawTldParam !== null && rawTldParam !== "") {
      const normalized = rawTldParam.trim().toLowerCase();
      if (!isCanonicalTldLabel(normalized)) {
        return reply({ error: "invalid_tld", message: "invalid tld query parameter" }, 400);
      }
      queryTld = normalized;
    } else if (
      (routeKind === "auctions_list" || routeKind === "highest_bid_auctions_list") &&
      url.searchParams.has("tld")
    ) {
      return reply({ error: "invalid_tld", message: "invalid tld query parameter" }, 400);
    }

    let upstreamPath: string;
    let tokenPath: string | undefined;
    if (routeKind === "tlds") {
      upstreamPath = "/api/pirate-names/tlds";
    } else if (routeKind === "mine") {
      upstreamPath = queryTld
        ? `/api/pirate-names/mine?tld=${encodeURIComponent(queryTld)}`
        : "/api/pirate-names/mine";
    } else if (routeKind === "holdings") {
      upstreamPath = "/api/pirate-names/holdings";
    } else if (routeKind === "received") {
      upstreamPath = "/api/pirate-names/received";
    } else if (routeKind === "primary_get" || routeKind === "primary_put") {
      upstreamPath = "/api/pirate-names/primary";
    } else if (routeKind === "primary_delete") {
      const rev = url.searchParams.get("expectedSelectionRevision");
      if (rev !== null && rev !== "" && !/^(0|[1-9][0-9]*)$/.test(rev)) {
        return reply({ error: "request_conflict", message: "invalid expectedSelectionRevision" }, 400);
      }
      upstreamPath =
        rev !== null && rev !== ""
          ? `/api/pirate-names/primary?expectedSelectionRevision=${encodeURIComponent(rev)}`
          : "/api/pirate-names/primary";
    } else if (routeKind === "suggest") {
      upstreamPath = queryTld
        ? `/api/pirate-names/suggest?tld=${encodeURIComponent(queryTld)}`
        : "/api/pirate-names/suggest";
    } else if (routeKind === "quote") {
      const label = url.searchParams.get("label") ?? "";
      upstreamPath = queryTld
        ? `/api/pirate-names/quote?label=${encodeURIComponent(label)}&tld=${encodeURIComponent(queryTld)}`
        : `/api/pirate-names/quote?label=${encodeURIComponent(label)}`;
    } else if (routeKind === "claims") {
      upstreamPath = "/api/pirate-names/claims";
    } else if (routeKind === "operator_claims_enabled_get" || routeKind === "operator_claims_enabled_post") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/claims-enabled`;
    } else if (routeKind === "operator_tlds") {
      upstreamPath = "/api/pirate-names/operator/tlds";
    } else if (routeKind === "operator_tld_detail") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}`;
    } else if (routeKind === "operator_tld_records") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/records`;
    } else if (routeKind === "operator_policy") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/policy`;
    } else if (routeKind === "operator_overrides") {
      tokenPath = `/api/pirate-names/operator/tlds/${operatorTld!}/overrides`;
      const forwardedParams = new URLSearchParams();
      for (const [k, v] of url.searchParams.entries()) {
        if (k === "limit" || k === "cursor") forwardedParams.append(k, v);
      }
      const qs = forwardedParams.toString();
      upstreamPath = qs ? `${tokenPath}?${qs}` : tokenPath;
    } else if (routeKind === "operator_gift_recipient") {
      upstreamPath = "/api/pirate-names/operator/gift-recipient";
    } else if (routeKind === "operator_write_preview") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/write-preview`;
    } else if (routeKind === "operator_write_resume") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/write-resume`;
    } else if (routeKind === "member_payment_quote") {
      upstreamPath = "/api/pirate-names/member/payments/quote";
    } else if (routeKind === "member_payment_resume") {
      upstreamPath = "/api/pirate-names/member/payments/resume";
    } else if (routeKind === "member_reminders") {
      upstreamPath = "/api/pirate-names/member/reminders";
    } else if (forwardQuery) {
      const params = new URLSearchParams(url.searchParams);
      if (queryTld) params.set("tld", queryTld);
      upstreamPath = path + (params.size ? "?" + params : "");
    } else if (routeKind === "auctions_resume") {
      upstreamPath = "/api/pirate-names/auctions/resume";
    } else if (routeKind === "operator_falling_resume") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/auctions/resume`;
    } else if (routeKind === "operator_falling_create") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/auctions/create`;
    } else if (routeKind === "operator_falling_cancel") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/auctions/${lotId!}/cancel`;
    } else if (routeKind === "member_falling_buy") {
      upstreamPath = `/api/pirate-names/member/auctions/${lotId!}/buy`;
    } else if (routeKind === "highest_bid_auctions_resume") {
      upstreamPath = "/api/pirate-names/highest-bid-auctions/resume";
    } else if (routeKind === "operator_highest_resume") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/highest-bid-auctions/resume`;
    } else if (routeKind === "operator_highest_create") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/highest-bid-auctions/create`;
    } else if (routeKind === "operator_highest_cancel") {
      upstreamPath = `/api/pirate-names/operator/tlds/${operatorTld!}/highest-bid-auctions/${lotId!}/cancel`;
    } else if (routeKind === "member_highest_bid") {
      upstreamPath = `/api/pirate-names/member/highest-bid-auctions/${lotId!}/bid`;
    } else if (routeKind === "member_highest_settle") {
      upstreamPath = `/api/pirate-names/member/highest-bid-auctions/${lotId!}/settle`;
    } else if (routeKind === "member_highest_refund_expired") {
      upstreamPath = `/api/pirate-names/member/highest-bid-auctions/${lotId!}/refund-expired`;
    } else if (routeKind === "member_highest_claim_refund") {
      upstreamPath = "/api/pirate-names/member/highest-bid-auctions/claim-refund";
    } else if (routeKind === "claim_resume") {
      upstreamPath = queryTld
        ? `/api/pirate-names/claims/${claimRequestId!}/resume?tld=${encodeURIComponent(queryTld)}`
        : `/api/pirate-names/claims/${claimRequestId!}/resume`;
    } else {
      upstreamPath = queryTld
        ? `/api/pirate-names/claims/${claimRequestId!}?tld=${encodeURIComponent(queryTld)}`
        : `/api/pirate-names/claims/${claimRequestId!}`;
    }

    let forwardBody: string | undefined;
    if (routeKind === "claims") {
      const body = (await jsonBody(request, 4096)) as Record<string, unknown>;
      const keys = Object.keys(body);
      const allowedKeys = new Set([
        "idempotencyKey",
        "label",
        "tld",
        "maxAnnualRenewalPriceAtomic",
        "renewalToken",
        "maxRoyaltyBps",
        "selectAsPrimary",
      ]);
      if (
        !keys.includes("idempotencyKey") ||
        !keys.includes("label") ||
        keys.some((k) => !allowedKeys.has(k))
      ) {
        return reply(
          {
            error: "request_conflict",
            message:
              "expected idempotencyKey, label, and optional tld, maxAnnualRenewalPriceAtomic, renewalToken, maxRoyaltyBps, selectAsPrimary",
          },
          400,
        );
      }
      let bodyTld: string | undefined;
      if (body.tld !== undefined) {
        if (typeof body.tld !== "string") {
          return reply({ error: "request_conflict", message: "tld must be a string" }, 400);
        }
        const normalized = body.tld.trim().toLowerCase();
        if (!isCanonicalTldLabel(normalized)) {
          return reply({ error: "request_conflict", message: "invalid tld" }, 400);
        }
        bodyTld = normalized;
      }
      if (body.selectAsPrimary !== undefined && typeof body.selectAsPrimary !== "boolean") {
        return reply({ error: "request_conflict", message: "selectAsPrimary must be a boolean" }, 400);
      }
      if (body.maxAnnualRenewalPriceAtomic !== undefined && typeof body.maxAnnualRenewalPriceAtomic !== "string") {
        return reply({ error: "invalid_renewal_limit", message: "maxAnnualRenewalPriceAtomic must be a string" }, 400);
      }
      if (body.renewalToken !== undefined && typeof body.renewalToken !== "string") {
        return reply({ error: "invalid_renewal_limit", message: "renewalToken must be a string" }, 400);
      }
      if (body.maxRoyaltyBps !== undefined && typeof body.maxRoyaltyBps !== "number" && typeof body.maxRoyaltyBps !== "string") {
        return reply({ error: "invalid_royalty_limit", message: "maxRoyaltyBps must be a number or canonical integer string" }, 400);
      }
      forwardBody = JSON.stringify({
        idempotencyKey: String(body.idempotencyKey ?? ""),
        label: String(body.label ?? ""),
        ...(bodyTld !== undefined ? { tld: bodyTld } : {}),
        ...(body.maxAnnualRenewalPriceAtomic !== undefined
          ? { maxAnnualRenewalPriceAtomic: body.maxAnnualRenewalPriceAtomic }
          : {}),
        ...(body.renewalToken !== undefined ? { renewalToken: body.renewalToken } : {}),
        ...(body.maxRoyaltyBps !== undefined ? { maxRoyaltyBps: body.maxRoyaltyBps } : {}),
        ...(body.selectAsPrimary !== undefined ? { selectAsPrimary: body.selectAsPrimary } : {}),
      });
    } else if (routeKind === "primary_put") {
      const body = (await jsonBody(request, 4096)) as Record<string, unknown>;
      const keys = Object.keys(body);
      const allowedKeys = new Set(["tld", "label", "expectedSelectionRevision"]);
      if (!keys.includes("tld") || !keys.includes("label") || keys.some((k) => !allowedKeys.has(k))) {
        return reply(
          { error: "request_conflict", message: "expected tld, label, and optional expectedSelectionRevision" },
          400,
        );
      }
      if (typeof body.tld !== "string" || typeof body.label !== "string") {
        return reply({ error: "request_conflict", message: "tld and label must be strings" }, 400);
      }
      const normalizedTld = body.tld.trim().toLowerCase();
      if (!isCanonicalTldLabel(normalizedTld)) {
        return reply({ error: "invalid_tld", message: "invalid tld" }, 400);
      }
      if (
        body.expectedSelectionRevision !== undefined &&
        (typeof body.expectedSelectionRevision !== "number" ||
          !Number.isSafeInteger(body.expectedSelectionRevision) ||
          body.expectedSelectionRevision < 0)
      ) {
        return reply({ error: "request_conflict", message: "invalid expectedSelectionRevision" }, 400);
      }
      forwardBody = JSON.stringify({
        tld: normalizedTld,
        label: body.label,
        ...(body.expectedSelectionRevision !== undefined
          ? { expectedSelectionRevision: body.expectedSelectionRevision }
          : {}),
      });
    } else if (routeKind === "primary_delete") {
      const rawText = await request.text();
      if (rawText.trim().length > 0) {
        if (rawText.length > 4096) {
          return reply({ error: "request_conflict", message: "body too large" }, 413);
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          return reply({ error: "request_conflict", message: "invalid JSON body" }, 400);
        }
        const keys = Object.keys(parsed);
        if (keys.some((k) => k !== "expectedSelectionRevision")) {
          return reply({ error: "request_conflict", message: "unexpected field in DELETE /primary" }, 400);
        }
        if (
          parsed.expectedSelectionRevision !== undefined &&
          (typeof parsed.expectedSelectionRevision !== "number" ||
            !Number.isSafeInteger(parsed.expectedSelectionRevision) ||
            parsed.expectedSelectionRevision < 0)
        ) {
          return reply({ error: "request_conflict", message: "invalid expectedSelectionRevision" }, 400);
        }
        forwardBody = JSON.stringify(parsed);
      }
    } else if (routeKind === "operator_claims_enabled_post") {
      const body = (await jsonBody(request, 16_384)) as Record<string, unknown>;
      const keys = Object.keys(body);
      if (
        keys.some((k) => k !== "claimsEnabled" && k !== "reviewedVersion") ||
        typeof body.claimsEnabled !== "boolean" ||
        typeof body.reviewedVersion !== "number" ||
        !Number.isSafeInteger(body.reviewedVersion) ||
        body.reviewedVersion < 0
      ) {
        return reply({ error: "invalid_request" }, 400);
      }
      forwardBody = JSON.stringify({
        claimsEnabled: body.claimsEnabled,
        reviewedVersion: body.reviewedVersion,
      });
    } else if (routeKind === "operator_gift_recipient") {
      const body = await jsonBody(request, 1024);
      forwardBody = JSON.stringify(body);
    } else if (
      routeKind === "operator_write_preview" ||
      routeKind === "operator_write_resume" ||
      routeKind === "member_payment_quote" ||
      routeKind === "member_payment_resume"
    ) {
      const body = await jsonBody(request, 16_384);
      forwardBody = JSON.stringify(body);
    } else if (
      routeKind === "auctions_resume" ||
      routeKind === "operator_falling_resume" ||
      routeKind === "operator_falling_create" ||
      routeKind === "operator_falling_cancel" ||
      routeKind === "member_falling_buy" ||
      routeKind === "highest_bid_auctions_resume" ||
      routeKind === "operator_highest_resume" ||
      routeKind === "operator_highest_create" ||
      routeKind === "operator_highest_cancel" ||
      routeKind === "member_highest_bid" ||
      routeKind === "member_highest_settle" ||
      routeKind === "member_highest_refund_expired" ||
      routeKind === "member_highest_claim_refund"
    ) {
      const body = await jsonBody(request, 32_768);
      forwardBody = JSON.stringify(body);
    }

    let signingKey: CryptoKey;
    try {
      signingKey = await config.getSigningKey();
    } catch {
      return reply({ error: "pirate_names_proxy_misconfigured", message: "claim proxy signing key could not be imported" }, 503);
    }

    // Resolve ALL server-proven wallets currently bound to this account in `credential_bindings`.
    const sessionWallet = getAddress(session.wallet);
    const linkedWallets = await listAccountWallets(ports.db, session.account_id);
    if (storeSigner && !linkedWallets.includes(storeSigner)) {
      return reply({ error: "wallet_not_linked" }, 403);
    }
    const wallets = [
      sessionWallet,
      ...linkedWallets.filter((w) => w.toLowerCase() !== sessionWallet.toLowerCase()),
    ];

    const iat = Math.floor(now / 1000);
    const isOperatorRoute =
      routeKind === "operator_claims_enabled_get" ||
      routeKind === "operator_claims_enabled_post" ||
      routeKind === "operator_tlds" ||
      routeKind === "operator_tld_detail" ||
      routeKind === "operator_tld_records" ||
      routeKind === "operator_policy" ||
      routeKind === "operator_overrides" ||
      routeKind === "operator_gift_recipient" ||
      routeKind === "operator_write_preview" ||
      routeKind === "operator_write_resume" ||
      routeKind === "operator_falling_resume" ||
      routeKind === "operator_falling_create" ||
      routeKind === "operator_falling_cancel" ||
      routeKind === "operator_highest_resume" ||
      routeKind === "operator_highest_create" ||
      routeKind === "operator_highest_cancel";
    const signedOperatorPath = tokenPath ?? upstreamPath;
    let token: string;
    if (isOperatorRoute) {
      // Fail closed at the community edge unless live operator authority is proven.
      if (!ports.resolveOperatorRole) {
        return reply({ error: "forbidden" }, 403);
      }
      const resolvedRole = await ports.resolveOperatorRole({
        session,
        wallets,
        request,
        ...(operatorTld ? { tld: operatorTld } : {}),
      });
      if (!resolvedRole) {
        return reply({ error: "forbidden" }, 403);
      }
      if (resolvedRole.role === "tld_delegate") {
        const delegated = Array.isArray(resolvedRole.delegatedTlds)
          ? resolvedRole.delegatedTlds
              .filter((d): d is string => typeof d === "string")
              .map((d) => d.trim().toLowerCase())
              .filter((d) => isCanonicalTldLabel(d))
          : [];
        if (!operatorTld || !delegated.includes(operatorTld)) {
          return reply({ error: "forbidden" }, 403);
        }
        token = await signEd25519OperatorAuthToken(
          signingKey,
          {
            iss: config.issuer,
            aud: config.operatorAudience,
            communityId: ports.context.communityId,
            actorId: session.account_id,
            sessionHash: session.session_hash,
            bindingId: session.binding_id,
            role: "tld_delegate",
            delegatedTlds: delegated,
            method,
            path: signedOperatorPath,
            csrfVerified: isWrite,
            iat,
            exp: iat + config.operatorTokenLifetimeSeconds,
          },
          config.keyId,
        );
      } else if (resolvedRole.role === "community_admin") {
        token = await signEd25519OperatorAuthToken(
          signingKey,
          {
            iss: config.issuer,
            aud: config.operatorAudience,
            communityId: ports.context.communityId,
            actorId: session.account_id,
            sessionHash: session.session_hash,
            bindingId: session.binding_id,
            role: "community_admin",
            method,
            path: signedOperatorPath,
            csrfVerified: isWrite,
            iat,
            exp: iat + config.operatorTokenLifetimeSeconds,
          },
          config.keyId,
        );
      } else {
        return reply({ error: "forbidden" }, 403);
      }
    } else {
      token = await signEd25519ClaimAuthToken(
        signingKey,
        {
          iss: config.issuer,
          aud: config.audience,
          communityId: ports.context.communityId,
          subjectId: session.account_id,
          authorId: session.author_id,
          recipient: sessionWallet,
          wallets,
          iat,
          exp: iat + config.tokenLifetimeSeconds,
        },
        config.keyId,
      );
    }

    const upstreamHeaders: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      ...(forwardBody !== undefined ? { "content-type": "application/json" } : {}),
    };
    if (method === "POST") {
      const originHeader = request.headers.get("origin");
      if (originHeader !== null) upstreamHeaders.origin = originHeader;
      const secFetchSite = request.headers.get("sec-fetch-site");
      if (secFetchSite !== null) upstreamHeaders["sec-fetch-site"] = secFetchSite;
    }

    const upstreamUrl = `${config.claimServiceBaseUrl}${upstreamPath}`;
    let upstreamRes: Response;
    try {
      upstreamRes = await config.fetch(upstreamUrl, {
        method,
        // Cloudflare workerd only permits "follow" or "manual" (rejecting "error");
        // use "manual" and fail closed on any 3xx response so bearer tokens are never redirected.
        redirect: "manual",
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: upstreamHeaders,
        ...(forwardBody !== undefined ? { body: forwardBody } : {}),
      });
    } catch {
      return reply({ error: "claim_service_unavailable", message: "claim service is temporarily unavailable" }, 503);
    }

    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      return reply({ error: "claim_service_unavailable", message: "claim service redirected unexpectedly" }, 503);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await upstreamRes.json();
    } catch {
      return reply({ error: "claim_service_unavailable", message: "claim service returned an invalid response" }, 503);
    }
    const retryAfter = upstreamRes.headers.get("retry-after");
    return reply(
      parsedBody,
      upstreamRes.status,
      retryAfter ? { "retry-after": retryAfter } : undefined,
    );
  } catch (error) {
    if (error instanceof CommunityError) {
      return reply({ error: error.code }, error.status);
    }
    return reply({ error: "claim_service_unavailable", message: "claim proxy failed" }, 503);
  }
}
