// Optional same-origin community-server proxy for `/api/pirate-names/*`.
// Disabled/unmounted (404) unless explicitly configured. Authenticates browser
// requests via the community's signed-in session cookie (plus Origin + X-CSRF-Token
// on POST /api/pirate-names/claims), derives subjectId and recipient strictly from
// the verified server-side session, mints a short-lived WebCrypto Ed25519 bearer
// token carrying (iss, aud, communityId, kid, subjectId, recipient), and forwards
// to the standalone V4 claim service.
import type { D1Database } from "@cloudflare/workers-types";
import { getAddress, type Hex } from "viem";
import { accountSession, authenticatedWrite, type AuthContext } from "../packages/community/accounts.ts";
import { CommunityError, jsonBody } from "../packages/community/common.ts";
import { isCanonicalTldLabel, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";
import {
  importEd25519PrivateKey,
  parseEd25519PrivateKeyDer,
  signEd25519ClaimAuthToken,
} from "./pirate-name-claim-auth.ts";

export interface PirateNamesProxyConfig {
  claimServiceBaseUrl: string;
  issuer: string;
  audience: string;
  communityId: Hex;
  keyId?: string;
  signingKeyPem: string | CryptoKey;
  tokenLifetimeSeconds?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface ParsedPirateNamesProxyConfig {
  claimServiceBaseUrl: string;
  issuer: string;
  audience: string;
  communityId: Hex;
  keyId: string;
  getSigningKey: () => Promise<CryptoKey>;
  tokenLifetimeSeconds: number;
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
  const keyId = (raw.keyId ?? "default").trim();
  if (!issuer || issuer.includes(":")) {
    throw new Error("invalid_proxy_config: issuer must be non-empty and must not contain ':'");
  }
  if (!audience) {
    throw new Error("invalid_proxy_config: audience must be non-empty");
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
  const timeoutMs = Number(raw.timeoutMs ?? 10_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    throw new Error("invalid_proxy_config: timeoutMs must be between 500 and 30000");
  }
  return {
    claimServiceBaseUrl,
    issuer,
    audience,
    communityId: raw.communityId,
    keyId,
    getSigningKey,
    tokenLifetimeSeconds,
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
        communityId: String(parsed.communityId ?? "") as Hex,
        ...(parsed.keyId !== undefined ? { keyId: String(parsed.keyId) } : {}),
        signingKeyPem,
        ...(parsed.tokenLifetimeSeconds !== undefined ? { tokenLifetimeSeconds: Number(parsed.tokenLifetimeSeconds) } : {}),
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: Number(parsed.timeoutMs) } : {}),
      },
      expectedCommunityId,
    );
  } catch {
    throw new CommunityError("pirate_names_proxy_misconfigured", 503);
  }
}

export interface PirateNamesProxyPorts {
  db: D1Database;
  context: AuthContext;
  proxyConfig: PirateNamesProxyConfig | ParsedPirateNamesProxyConfig;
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
  let routeKind: "tlds" | "mine" | "suggest" | "quote" | "claims" | "claim_status";
  let claimRequestId: string | undefined;
  let method: "GET" | "POST";
  if (path === "/api/pirate-names/tlds") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    method = "GET";
    routeKind = "tlds";
  } else if (path === "/api/pirate-names/mine") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    method = "GET";
    routeKind = "mine";
  } else if (path === "/api/pirate-names/suggest") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    method = "GET";
    routeKind = "suggest";
  } else if (path === "/api/pirate-names/quote") {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    method = "GET";
    routeKind = "quote";
  } else if (path === "/api/pirate-names/claims") {
    if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
    method = "POST";
    routeKind = "claims";
  } else {
    const claimMatch = /^\/api\/pirate-names\/claims\/(0x[0-9a-f]{64})$/.exec(path);
    if (!claimMatch) return reply({ error: "not_found" }, 404);
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    method = "GET";
    routeKind = "claim_status";
    claimRequestId = claimMatch[1]!;
  }

  try {
    const now = (ports.nowMs ?? Date.now)();
    // Authenticate browser session; POST /claims also enforces Origin + X-CSRF-Token.
    const session =
      method === "POST"
        ? await authenticatedWrite(request, ports.db, ports.context)
        : await accountSession(request, ports.db, ports.context, now);

    const rawTldParam = url.searchParams.get("tld");
    let queryTld: string | undefined;
    if (rawTldParam !== null && rawTldParam !== "") {
      const normalized = rawTldParam.trim().toLowerCase();
      if (!isCanonicalTldLabel(normalized)) {
        return reply({ error: "invalid_tld", message: "invalid tld query parameter" }, 400);
      }
      queryTld = normalized;
    }

    let upstreamPath: string;
    if (routeKind === "tlds") {
      upstreamPath = "/api/pirate-names/tlds";
    } else if (routeKind === "mine") {
      upstreamPath = queryTld
        ? `/api/pirate-names/mine?tld=${encodeURIComponent(queryTld)}`
        : "/api/pirate-names/mine";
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
    } else {
      upstreamPath = queryTld
        ? `/api/pirate-names/claims/${claimRequestId!}?tld=${encodeURIComponent(queryTld)}`
        : `/api/pirate-names/claims/${claimRequestId!}`;
    }

    let forwardBody: string | undefined;
    if (method === "POST") {
      const body = (await jsonBody(request, 4096)) as Record<string, unknown>;
      const keys = Object.keys(body);
      const allowedKeys = new Set([
        "idempotencyKey",
        "label",
        "tld",
        "maxAnnualRenewalPriceAtomic",
        "renewalToken",
        "maxRoyaltyBps",
      ]);
      if (
        !keys.includes("idempotencyKey") ||
        !keys.includes("label") ||
        keys.some((k) => !allowedKeys.has(k))
      ) {
        return reply(
          {
            error: "request_conflict",
            message: "expected idempotencyKey, label, and optional tld, maxAnnualRenewalPriceAtomic, renewalToken, maxRoyaltyBps",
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
      });
    }

    let signingKey: CryptoKey;
    try {
      signingKey = await config.getSigningKey();
    } catch {
      return reply({ error: "pirate_names_proxy_misconfigured", message: "claim proxy signing key could not be imported" }, 503);
    }

    const iat = Math.floor(now / 1000);
    const token = await signEd25519ClaimAuthToken(
      signingKey,
      {
        iss: config.issuer,
        aud: config.audience,
        communityId: ports.context.communityId,
        subjectId: session.account_id,
        authorId: session.author_id,
        recipient: getAddress(session.wallet),
        iat,
        exp: iat + config.tokenLifetimeSeconds,
      },
      config.keyId,
    );

    const upstreamUrl = `${config.claimServiceBaseUrl}${upstreamPath}`;
    let upstreamRes: Response;
    try {
      upstreamRes = await config.fetch(upstreamUrl, {
        method,
        // Cloudflare workerd only permits "follow" or "manual" (rejecting "error");
        // use "manual" and fail closed on any 3xx response so bearer tokens are never redirected.
        redirect: "manual",
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(forwardBody !== undefined ? { "content-type": "application/json" } : {}),
        },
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
