// Node-side private loopback HTTPS client for live operator permission rechecks.
// Calls `POST /internal/pirate-names/operator-recheck` over loopback HTTPS with
// pinned CA cert, pinned TLS SNI (`upstreamServerName`), and separate
// service-to-service auth header (never browser cookies). Enforces a strict
// <= 2000ms total call timeout and fails closed on any error or timeout.
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { createSecureContext } from "node:tls";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { isCanonicalTldLabel, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";
import type { VerifiedOperatorActor } from "./pirate-operator-auth.ts";
import type { OperatorClaimsAuthResult } from "./pirate-operator-claims-api.ts";
import {
  OPERATOR_RECHECK_PATH,
  OPERATOR_RECHECK_TOKEN_HEADER,
} from "./pirate-operator-role-resolver.ts";

export const MAX_OPERATOR_RECHECK_TIMEOUT_MS = 2_000;
const MAX_RECHECK_RESPONSE_BYTES = 16_384;

export interface OperatorRecheckClientConfig {
  /** Private loopback HTTPS address of the community backend, e.g. `https://127.0.0.1:29443`. */
  readonly upstreamUrl: string;
  /** Path to PEM CA certificate trusting the private loopback HTTPS server. */
  readonly upstreamCaFile?: string;
  /** Direct PEM CA certificate string (useful for tests or env-injected CA). */
  readonly upstreamCaPem?: string;
  /** Alias for `upstreamCaPem`. */
  readonly caPem?: string;
  /** Expected TLS SNI / certificate hostname of the private upstream server. */
  readonly upstreamServerName: string;
  /** Public community host sent in the `Host` header (e.g. `community.example`). */
  readonly communityHost: string;
  /** Separate service-to-service authentication secret (never a browser cookie). */
  readonly serviceAuthToken: string;
  /** Optional override path (defaults to `/internal/pirate-names/operator-recheck`). */
  readonly path?: string;
  /** Total request timeout in ms (1..2000, default 2000). */
  readonly timeoutMs?: number;
}

export interface ParsedOperatorRecheckClientConfig {
  readonly url: URL;
  readonly host: "127.0.0.1" | "::1";
  readonly caPem: string;
  readonly caCerts: readonly string[];
  readonly serverName: string;
  readonly communityHost: string;
  readonly serviceAuthToken: string;
  readonly path: string;
  readonly timeoutMs: number;
}

export type OperatorRecheckResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | (Extract<OperatorClaimsAuthResult, { status: "authenticated" }> & {
      readonly wallet: Address;
    });

function parseLiteralLoopbackIp(hostname: string): "127.0.0.1" | "::1" | null {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "127.0.0.1" || bare === "::1") return bare;
  return null;
}

const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function validateCaPem(rawPem: string): { caCerts: readonly string[]; caPem: string } {
  const trimmed = rawPem.trim();
  if (!trimmed) {
    throw new Error("invalid_recheck_config: valid PEM upstreamCaFile or upstreamCaPem is required");
  }
  const blocks = trimmed.match(PEM_CERT_BLOCK_RE);
  if (!blocks || blocks.length === 0) {
    throw new Error("invalid_recheck_config: valid PEM upstreamCaFile or upstreamCaPem is required");
  }
  const remainder = trimmed.replace(PEM_CERT_BLOCK_RE, "").trim();
  if (remainder.length > 0) {
    throw new Error("invalid_recheck_config: CA PEM contains trailing or truncated certificate data");
  }
  const canonicalCerts: string[] = [];
  for (const block of blocks) {
    try {
      canonicalCerts.push(new X509Certificate(block).toString());
    } catch {
      throw new Error("invalid_recheck_config: CA PEM contains an invalid or truncated X.509 certificate");
    }
  }
  try {
    createSecureContext({ ca: canonicalCerts });
  } catch {
    throw new Error("invalid_recheck_config: CA PEM could not be loaded by Node TLS");
  }
  return { caCerts: canonicalCerts, caPem: canonicalCerts.join("\n") };
}

export function parseOperatorRecheckClientConfig(
  raw: OperatorRecheckClientConfig,
): ParsedOperatorRecheckClientConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_recheck_config: recheck config must be an object");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.upstreamUrl);
  } catch {
    throw new Error(`invalid_recheck_config: invalid upstreamUrl ${String(raw.upstreamUrl)}`);
  }
  const host = parseLiteralLoopbackIp(parsed.hostname);
  if (parsed.protocol !== "https:" || !host || parsed.username || parsed.password) {
    throw new Error(
      `invalid_recheck_config: upstreamUrl must use https:// with literal 127.0.0.1 or [::1] loopback IP (got ${String(raw.upstreamUrl)})`,
    );
  }
  const serverName = typeof raw.upstreamServerName === "string" ? raw.upstreamServerName.trim() : "";
  if (!serverName) {
    throw new Error("invalid_recheck_config: upstreamServerName is required");
  }
  const communityHost = typeof raw.communityHost === "string" ? raw.communityHost.trim() : "";
  if (!communityHost || /[\r\n\s]/.test(communityHost)) {
    throw new Error("invalid_recheck_config: communityHost is required");
  }
  const serviceAuthToken = typeof raw.serviceAuthToken === "string" ? raw.serviceAuthToken.trim() : "";
  if (!serviceAuthToken) {
    throw new Error("invalid_recheck_config: serviceAuthToken is required");
  }
  const rawCaPem =
    typeof raw.upstreamCaPem === "string" && raw.upstreamCaPem.trim().length > 0
      ? raw.upstreamCaPem
      : typeof raw.caPem === "string" && raw.caPem.trim().length > 0
        ? raw.caPem
        : typeof raw.upstreamCaFile === "string" && raw.upstreamCaFile.trim().length > 0
          ? readFileSync(raw.upstreamCaFile, "utf8")
          : "";
  const { caCerts, caPem } = validateCaPem(rawCaPem);
  const path = typeof raw.path === "string" && raw.path.trim().length > 0 ? raw.path.trim() : OPERATOR_RECHECK_PATH;
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) {
    throw new Error("invalid_recheck_config: path must be a canonical pathname starting with '/'");
  }
  const timeoutMs = Number(raw.timeoutMs ?? MAX_OPERATOR_RECHECK_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_OPERATOR_RECHECK_TIMEOUT_MS) {
    throw new Error(`invalid_recheck_config: timeoutMs must be between 1 and ${MAX_OPERATOR_RECHECK_TIMEOUT_MS}`);
  }
  return {
    url: parsed,
    host,
    caPem,
    caCerts,
    serverName,
    communityHost,
    serviceAuthToken,
    path,
    timeoutMs,
  };
}

function extractOperatorRouteTld(pathname: string): string | undefined {
  const match = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
  const normalized = decoded.trim().toLowerCase();
  return isCanonicalTldLabel(normalized) ? normalized : undefined;
}

function postLoopbackHttpsJson(
  config: ParsedOperatorRecheckClientConfig,
  payloadJson: string,
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolveReq, rejectReq) => {
    let settled = false;
    let activeRes: { destroy(err?: Error): void } | null = null;
    const signal = AbortSignal.timeout(config.timeoutMs);
    let req: ReturnType<typeof httpsRequest> | null = null;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const finishResolve = (value: { status: number; bodyText: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReq(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReq(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = () => {
      const err = new Error("operator_recheck_timeout");
      finishReject(err);
      if (activeRes) activeRes.destroy(err);
      if (req) req.destroy(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const basePath = config.url.pathname.replace(/\/+$/, "");
    const port = config.url.port ? Number(config.url.port) : 443;
    const bodyBuf = Buffer.from(payloadJson, "utf8");
    req = httpsRequest(
      {
        host: config.host,
        port,
        path: `${basePath}${config.path}`,
        method: "POST",
        ca: [...config.caCerts],
        servername: config.serverName,
        rejectUnauthorized: true,
        signal,
        headers: {
          host: config.communityHost,
          accept: "application/json",
          "content-type": "application/json",
          "content-length": String(bodyBuf.byteLength),
          [OPERATOR_RECHECK_TOKEN_HEADER]: config.serviceAuthToken,
        },
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_RECHECK_RESPONSE_BYTES) {
            const err = new Error("operator_recheck_body_too_large");
            finishReject(err);
            res.destroy(err);
            req?.destroy(err);
            return;
          }
          chunks.push(buf);
        });
        res.on("error", (err) => {
          finishReject(err);
        });
        res.on("aborted", () => {
          finishReject(new Error("operator_recheck_aborted"));
        });
        res.on("close", () => {
          if (!res.complete) {
            finishReject(new Error("operator_recheck_incomplete"));
          }
        });
        res.on("end", () => {
          if (!res.complete) {
            finishReject(new Error("operator_recheck_incomplete"));
            return;
          }
          finishResolve({ status, bodyText: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", (err) => {
      finishReject(err);
    });
    req.end(bodyBuf);
  });
}

export function createLoopbackOperatorRecheck(
  rawConfig: OperatorRecheckClientConfig | ParsedOperatorRecheckClientConfig,
  expectedCommunityId: Hex,
): (actor: VerifiedOperatorActor, request: Request) => Promise<OperatorRecheckResult> {
  requireNonzeroBytes32(expectedCommunityId, "invalid_recheck_config");
  const config: ParsedOperatorRecheckClientConfig =
    "url" in rawConfig ? rawConfig : parseOperatorRecheckClientConfig(rawConfig);
  const communityId = expectedCommunityId.toLowerCase() as Hex;

  return async (actor: VerifiedOperatorActor, request: Request): Promise<OperatorRecheckResult> => {
    if (!actor.rawActorId || !actor.sessionHash || !actor.bindingId) {
      return { status: "unauthenticated" };
    }
    const pathname = new URL(request.url).pathname;
    const tld = extractOperatorRouteTld(pathname);
    const payload = JSON.stringify({
      communityId,
      actorId: actor.rawActorId,
      sessionHash: actor.sessionHash,
      bindingId: actor.bindingId,
      ...(tld !== undefined ? { tld } : {}),
    });

    let response: { status: number; bodyText: string };
    try {
      response = await postLoopbackHttpsJson(config, payload);
    } catch {
      return { status: "forbidden" };
    }
    if (response.status !== 200) {
      return { status: "forbidden" };
    }
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(response.bodyText);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "forbidden" };
      parsed = raw as Record<string, unknown>;
    } catch {
      return { status: "forbidden" };
    }

    if (parsed.status === "unauthenticated") {
      return { status: "unauthenticated" };
    }
    if (parsed.status !== "authenticated") {
      return { status: "forbidden" };
    }
    if (
      parsed.accountId !== actor.rawActorId ||
      parsed.sessionHash !== actor.sessionHash ||
      parsed.bindingId !== actor.bindingId ||
      typeof parsed.wallet !== "string" ||
      !isAddress(parsed.wallet)
    ) {
      return { status: "forbidden" };
    }
    const wallet = getAddress(parsed.wallet);
    const liveRole = parsed.role;
    if (liveRole !== "community_admin" && liveRole !== "tld_delegate") {
      return { status: "forbidden" };
    }
    // Never expand a tld_delegate token to community_admin.
    if (actor.role === "tld_delegate" && liveRole === "community_admin") {
      return { status: "forbidden" };
    }
    if (liveRole === "community_admin") {
      return {
        status: "authenticated",
        actorId: actor.actorId,
        role: "community_admin",
        csrfVerified: actor.csrfVerified,
        wallet,
      };
    }

    // tld_delegate: unscoped routes strictly require community_admin; TLD-scoped routes
    // require live delegation for that TLD intersected with the token's delegatedTlds (if any).
    if (!tld) {
      return { status: "forbidden" };
    }
    if (!Array.isArray(parsed.delegatedTlds)) {
      return { status: "forbidden" };
    }
    const liveTlds = parsed.delegatedTlds
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => isCanonicalTldLabel(item));
    const tokenTlds = actor.role === "tld_delegate" ? new Set(actor.delegatedTlds ?? []) : null;
    const effectiveTlds = tokenTlds ? liveTlds.filter((item) => tokenTlds.has(item)) : liveTlds;
    if (!effectiveTlds.includes(tld)) {
      return { status: "forbidden" };
    }
    return {
      status: "authenticated",
      actorId: actor.actorId,
      role: "tld_delegate",
      delegatedTlds: effectiveTlds,
      csrfVerified: actor.csrfVerified,
      wallet,
    };
  };
}

export const createLoopbackOperatorRecheckClient = createLoopbackOperatorRecheck;
