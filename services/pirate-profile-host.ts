// Standalone cookie-free, sign-in-free profile host for `<username>.<tld>`.
//
// Security and runtime invariants:
//  1. Uses ONE fixed ECDSA P-256 keypair and mints exact-name self-signed X.509 v3
//     certificates per `<label>.<tld>` (never wildcard SAN), so every name on every TLD
//     verifies both hostname match and the identical `TLSA 3 1 1 <spkiSha256>`.
//  2. Supports two modes:
//     - `standalone-tls`: terminates TLS 1.3 directly with SNI exact-name certs.
//     - `caddy-loopback`: binds strictly on loopback (127.0.0.1 / ::1), serving plain HTTP
//       profile pages for Caddy reverse-proxy AND a separate loopback `get_certificate` HTTP
//       endpoint (`GET /cert/<secret>?server_name=<label>.<tld>`) returning cert+key PEM for
//       Caddy's port 443 TLS (returning 204 for names that do not belong to this community and
//       403 when the secret path does not match).
//  3. Never accepts or sets cookies, exposes no sign-in or write routes, and serves HTML only.
//  4. Never resolves a profile from an on-chain wallet address (defeating ERC-721 transfer
//     deanonymization). Lookup takes `(tld, label)` from the read-only claims DB (carrying the
//     claimant's `author_id` signed into the claim token) and queries the community site's public
//     author API (`/api/public/authors/<author>` and `/activity`) without ever opening the
//     community's database.
//  5. Caches on-chain ownership per `(tld, label)` for 60s, falling back to the last confirmed
//     answer for up to 15 minutes during chain outages with a 30s outage cooldown so visitors
//     get immediate cached answers while the chain is down.
//  6. Reads configured TLDs dynamically from the shared `pirate_v4_tlds` table when backed by a claims DB.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from "node:https";
import { resolve } from "node:path";
import type { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { D1Database } from "@cloudflare/workers-types";
import { getAddress, type Address, type Hex } from "viem";
import {
  ExactNameCertCache,
  loadProfileHostKeyPair,
  parseProfileHostname,
  type ProfileHostKeyMaterial,
} from "../packages/community-names/profile-host-certs.ts";
import {
  observeLiveNameSafeAndLatestV5,
} from "../packages/community-names/holdings-indexer.ts";
import {
  listSelectedHandlesForName,
  openReadOnlyClaimsDb,
  type ClaimsDbScopeExpectation,
} from "../packages/community-names/tld-store.ts";
import { formatShownName } from "../packages/community-names/name-label.ts";
import {
  isCanonicalSharedLabel,
  isCanonicalTldLabel,
  requireNonzeroBytes32,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  parseSharedRegistrySourceV4,
  sharedSourceSha256V4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

export const DEFAULT_OWNERSHIP_CACHE_TTL_MS = 15_000;
export const MAX_OUTAGE_STALE_GRACE_MS = 60_000;
export const DEFAULT_OWNERSHIP_STALE_GRACE_MS = 60_000;
export const DEFAULT_OWNERSHIP_OUTAGE_COOLDOWN_MS = 10_000;
export const DEFAULT_PROFILE_CACHE_TTL_MS = 30_000;
export const DEFAULT_PROFILE_STALE_GRACE_MS = 60_000;
export const DEFAULT_PROFILE_OUTAGE_COOLDOWN_MS = 10_000;
export const DEFAULT_PROFILE_HOST_MAX_SOURCE_AGE_SECONDS = 900;
const MAX_COMMUNITY_API_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Private loopback HTTPS connection settings matching how Caddy proxies to the community site
 * (`deploy/linux/public-ingress.ts`): loopback HTTPS address, local CA cert, TLS server name,
 * and `Host` set to the community's public host. */
export interface CommunitySiteUpstreamConfig {
  /** Private loopback HTTPS address of the community site backend, e.g. `https://127.0.0.1:29443`. */
  upstreamUrl: string;
  /** Path to PEM CA certificate trusting the private upstream TLS server. */
  upstreamCaFile?: string;
  /** Direct PEM CA certificate string (useful for tests or env-injected CA). */
  upstreamCaPem?: string;
  /** Expected TLS SNI / certificate hostname of the private upstream server. */
  upstreamServerName: string;
}

export interface MemberProfilePostSummary {
  readonly postId: string;
  readonly title: string;
  readonly artist?: string;
  readonly postUrl: string;
  readonly publishedAt?: string;
}

export interface MemberProfileSummary {
  readonly displayName: string | null;
  readonly bio: string | null;
  readonly avatarUrl?: string | null;
  readonly coverUrl?: string | null;
  readonly posts: readonly MemberProfilePostSummary[];
}

export interface ClaimedNameLink {
  readonly tld: string;
  readonly label: string;
  readonly claimedWallet: Address;
  readonly authorId: string;
  readonly tokenId?: string;
  readonly subjectId?: string;
  readonly expectedRecordVersion?: string;
  readonly selectionRevision?: number;
  readonly chosenAtMs?: number;
}

/** Lookup boundary isolating the profile host from v1-owned community DB/profile files.
 * Lookup takes `(tld, label)` and NEVER a wallet address. */
export interface ProfileHostLookupPort {
  findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null>;
  /** Ordered chosen-handle candidates (`chosen_at_ms ASC`) for `(tld, label)` (Delivery 2). */
  findSelectedHandles?(tld: string, label: string): Promise<readonly ClaimedNameLink[]>;
  /** Optional live wallet-linkage check so unlinking a wallet ends publication immediately. */
  isWalletLinked?(subjectId: string, wallet: Address): Promise<boolean>;
  /** Same public profile read boundary as the main site: returns null for blocked, removed, or missing members. */
  readPublicProfile(authorId: string): Promise<MemberProfileSummary | null>;
}

export interface OnChainNameOwnership {
  readonly active: boolean;
  readonly holder?: Address;
  readonly tokenId?: bigint;
  readonly generation?: bigint;
  readonly expiresAt?: bigint;
  readonly recordVersion?: bigint;
  readonly disagreement?: boolean;
}

export interface ProfileHostChainPort {
  observeOwnership(
    tld: string,
    label: string,
    options?: { bypassFreshCache?: boolean; maxAgeMs?: number },
  ): Promise<OnChainNameOwnership>;
}

export type ProfileHostMode = "standalone-tls" | "caddy-loopback";

export interface ProfileHostConfig {
  mode?: ProfileHostMode;
  host?: string;
  port?: number;
  /** Dedicated loopback port for Caddy `tls { get_certificate http ... }` in `caddy-loopback` mode. */
  certPort?: number;
  /** Shared secret segment placed in the `get_certificate` URL path (`/cert/<secret>`) so other
   * local processes cannot fetch the private key. Auto-generated when omitted in programmatic tests;
   * required in CLI settings for `caddy-loopback` mode. */
  certSecret?: string;
  communityName: string;
  communityOrigin: string;
  allowedTlds?: readonly string[];
  /** Optional path to the shared claims SQLite DB to read `pirate_v4_tlds` dynamically. */
  claimsDbPath?: string;
  /** Optional expected DB scope `(communityId?, chainId, registry, deploymentBlock)` verified at startup. */
  expectedScope?: ClaimsDbScopeExpectation;
  /** Exact `<label>.<tld>` hostnames excluded from profile serving (e.g. `club.<tld>`). */
  excludedHostnames?: readonly string[];
  keyMaterial: ProfileHostKeyMaterial;
  lookup: ProfileHostLookupPort;
  chain: ProfileHostChainPort;
  maxCachedCerts?: number;
  certValidityDays?: number;
  staleRetryAfterSeconds?: number;
  nowMs?: () => number;
}

export interface ProfileHostResolution {
  readonly schema: "pirate.profile-host-view/1";
  readonly kind: "profile" | "plain";
  readonly hostname: string;
  readonly tld: string;
  readonly label: string;
  readonly communityName: string;
  readonly communityOrigin: string;
  readonly profile?: MemberProfileSummary;
}

export interface RunningProfileHost {
  readonly mode: ProfileHostMode;
  readonly server: HttpsServer | HttpServer;
  readonly host: string;
  readonly port: number;
  /** Present in `caddy-loopback` mode: loopback-only HTTP endpoint for Caddy `get_certificate`. */
  readonly certServer?: HttpServer;
  readonly certPort?: number;
  readonly certUrl?: string;
  readonly spkiSha256: string;
  readonly tlsaRecord: string;
  addTld(tld: string): void;
  setAllowedTlds(tlds: readonly string[]): void;
  allowedTlds(): string[];
  close(): Promise<void>;
}

function normalizeOrigin(origin: string): string {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) {
    throw new Error(`invalid_community_origin: ${origin}`);
  }
  return url.origin;
}

function isLoopbackHost(host: string): boolean {
  const cleaned = host.trim().toLowerCase();
  return cleaned === "127.0.0.1" || cleaned === "::1" || cleaned === "localhost";
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeRelativeOrHttpsHref(baseOrigin: string, rawPath: string): string {
  if (rawPath.startsWith("/") && !rawPath.startsWith("//") && !/[\x00-\x1f\x7f\\]/.test(rawPath)) {
    return `${baseOrigin}${rawPath}`;
  }
  return baseOrigin;
}

function renderPlainPageHtml(view: ProfileHostResolution): string {
  const safeHostname = escapeHtml(view.hostname);
  const safeShown = escapeHtml(formatShownName(view.label, view.tld));
  const safeCommunity = escapeHtml(view.communityName);
  const safeOrigin = escapeHtml(view.communityOrigin);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${safeShown}</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1.25rem;color:#f4f4f6;background:#0b0c0e}
  main{background:#15181d;border:1px solid #272c35;border-radius:12px;padding:2rem}
  h1{margin:0 0 .75rem;font-size:1.5rem;word-break:break-all}
  p{margin:.5rem 0;color:#9ea6b4;line-height:1.5}
  a{color:#7cb2ff;text-decoration:none;font-weight:500}
  a:hover{text-decoration:underline}
</style>
</head>
<body>
<main data-profile-kind="plain" data-hostname="${safeHostname}">
  <h1>${safeShown}</h1>
  <p>No member profile is connected to this name.</p>
  <p><a href="${safeOrigin}">Visit ${safeCommunity}</a></p>
</main>
</body>
</html>`;
}

function renderProfilePageHtml(view: ProfileHostResolution): string {
  const profile = view.profile!;
  const safeHostname = escapeHtml(view.hostname);
  const shownName = formatShownName(view.label, view.tld);
  const safeShown = escapeHtml(shownName);
  const safeDisplay = escapeHtml(profile.displayName?.trim() || shownName);
  const safeBio = profile.bio ? `<p class="bio">${escapeHtml(profile.bio)}</p>` : "";
  const safeCommunity = escapeHtml(view.communityName);
  const safeOrigin = escapeHtml(view.communityOrigin);
  const postsHtml =
    profile.posts.length > 0
      ? `<section aria-label="Posts"><h2>Posts</h2><ul>${profile.posts
          .map((post) => {
            const href = escapeHtml(safeRelativeOrHttpsHref(view.communityOrigin, post.postUrl));
            const title = escapeHtml(post.title);
            const artist = post.artist ? ` — ${escapeHtml(post.artist)}` : "";
            return `<li><a href="${href}">${title}</a>${artist}</li>`;
          })
          .join("")}</ul></section>`
      : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${safeDisplay} (${safeShown})</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1.25rem;color:#f4f4f6;background:#0b0c0e}
  main{background:#15181d;border:1px solid #272c35;border-radius:12px;padding:2rem}
  h1{margin:0;font-size:1.75rem;word-break:break-word}
  .handle{margin:.25rem 0 1rem;color:#9ea6b4;font-family:monospace;word-break:break-all}
  .bio{margin:1rem 0;line-height:1.55;white-space:pre-wrap;color:#d6dbe4}
  h2{font-size:1.1rem;color:#d6dbe4;margin-top:1.75rem}
  ul{padding-left:1.25rem;line-height:1.7;color:#9ea6b4}
  a{color:#7cb2ff;text-decoration:none;font-weight:500}
  a:hover{text-decoration:underline}
  footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #272c35}
</style>
</head>
<body>
<main data-profile-kind="profile" data-hostname="${safeHostname}">
  <h1>${safeDisplay}</h1>
  <p class="handle">${safeShown}</p>
  ${safeBio}
  ${postsHtml}
  <footer><a href="${safeOrigin}">Open ${safeCommunity}</a></footer>
</main>
</body>
</html>`;
}

export interface ProfileChainCacheOptions {
  /** Freshness window per `(tld, label)` in ms (default 15s). Set 0 to disable caching. */
  freshTtlMs?: number;
  /** Maximum age of a prior confirmed answer served during a chain outage in ms (default and hard cap 60s). */
  staleGraceMs?: number;
  /** Cooldown window after an upstream failure during which saved answers are served immediately
   * without waiting for another failed RPC call (default 10s). */
  outageCooldownMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
}

/** Wrap any ProfileHostChainPort with a bounded fresh cache, at most 60s outage grace fallback
 * (past 60s callers serve the plain page), and a short immediate-fallback outage cooldown. */
export function createCachedProfileChainPort(
  inner: ProfileHostChainPort,
  options: ProfileChainCacheOptions = {},
): ProfileHostChainPort & { clearCache(): void } {
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_OWNERSHIP_CACHE_TTL_MS;
  const staleGraceMs = Math.min(
    Math.max(0, options.staleGraceMs ?? DEFAULT_OWNERSHIP_STALE_GRACE_MS),
    MAX_OUTAGE_STALE_GRACE_MS,
  );
  const outageCooldownMs = options.outageCooldownMs ?? DEFAULT_OWNERSHIP_OUTAGE_COOLDOWN_MS;
  const maxEntries = options.maxEntries ?? 4096;
  const nowMs = options.nowMs ?? Date.now;
  const cache = new Map<string, { value: OnChainNameOwnership; confirmedAtMs: number }>();
  let outageUntilMs = 0;

  const isWithinExpiry = (value: OnChainNameOwnership, atMs: number): boolean => {
    if (!value.active || value.expiresAt === undefined) return true;
    return BigInt(atMs) < value.expiresAt * 1000n;
  };

  return {
    clearCache() {
      cache.clear();
      outageUntilMs = 0;
    },
    async observeOwnership(
      tld: string,
      label: string,
      callOptions?: { bypassFreshCache?: boolean; maxAgeMs?: number },
    ): Promise<OnChainNameOwnership> {
      const key = `${tld.trim().toLowerCase()}|${label.trim().toLowerCase()}`;
      const now = nowMs();
      const existing = cache.get(key);
      const effectiveFreshTtlMs =
        callOptions?.maxAgeMs !== undefined ? Math.min(freshTtlMs, Math.max(0, callOptions.maxAgeMs)) : freshTtlMs;
      if (
        !callOptions?.bypassFreshCache &&
        existing &&
        effectiveFreshTtlMs > 0 &&
        now - existing.confirmedAtMs < effectiveFreshTtlMs &&
        isWithinExpiry(existing.value, now)
      ) {
        return existing.value;
      }
      if (
        outageCooldownMs > 0 &&
        now < outageUntilMs &&
        existing &&
        staleGraceMs > 0 &&
        now - existing.confirmedAtMs <= staleGraceMs &&
        isWithinExpiry(existing.value, now)
      ) {
        return existing.value;
      }
      try {
        const fresh = await inner.observeOwnership(tld, label, callOptions);
        outageUntilMs = 0;
        if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, { value: fresh, confirmedAtMs: nowMs() });
        return fresh;
      } catch (error) {
        const failNow = nowMs();
        if (outageCooldownMs > 0) {
          outageUntilMs = failNow + outageCooldownMs;
        }
        if (
          existing &&
          staleGraceMs > 0 &&
          failNow - existing.confirmedAtMs <= staleGraceMs &&
          isWithinExpiry(existing.value, failNow)
        ) {
          return existing.value;
        }
        throw error;
      }
    },
  };
}

/** Real SharedNameRegistryV5 ownership reader for the profile host: verifies BOTH `safe` and `latest`
 * blocks agree on `(Active, holder, tokenId, generation, recordVersion)` with at most 60s outage grace. */
export function createV4ProfileChainPort(
  sourceOptions: () => Promise<SharedV4SourceOptions>,
  cacheOptions: ProfileChainCacheOptions = {},
): ProfileHostChainPort & { clearCache(): void } {
  const rawPort: ProfileHostChainPort = {
    async observeOwnership(tld: string, label: string): Promise<OnChainNameOwnership> {
      const live = await observeLiveNameSafeAndLatestV5(await sourceOptions(), tld, label);
      if (!live.active) {
        return { active: false, disagreement: live.disagreement };
      }
      return {
        active: true,
        disagreement: false,
        holder: live.holder,
        tokenId: live.tokenId,
        generation: live.generation,
        expiresAt: live.expiresAt,
        recordVersion: live.recordVersion,
      };
    },
  };
  return createCachedProfileChainPort(rawPort, cacheOptions);
}

/** Adapter bridging `pirate_v5_selected_handles` (Delivery 2 explicit choices) with a public profile reader.
 * Unchosen names NEVER resolve to a profile. Candidates are ordered earliest-chooser-first (`chosen_at_ms ASC`). */
export function createClaimDbProfileLookup(options: {
  db: D1Database;
  communityId?: Hex;
  resolveAuthorIdBySubject?: (subjectId: string) => Promise<string | null>;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
  readPublicProfile: (authorId: string) => Promise<MemberProfileSummary | null>;
}): ProfileHostLookupPort {
  const findSelectedHandles = async (tld: string, label: string): Promise<readonly ClaimedNameLink[]> => {
    const normalizedTld = tld.trim().toLowerCase();
    const normalizedLabel = label.trim().toLowerCase();
    if (!isCanonicalTldLabel(normalizedTld) || !isCanonicalSharedLabel(normalizedLabel, 1, { allowEmojiPunycode: true })) {
      return [];
    }
    const rows = await listSelectedHandlesForName(options.db, normalizedTld, normalizedLabel, options.communityId);
    const out: ClaimedNameLink[] = [];
    for (const row of rows) {
      const authorId =
        row.authorId ??
        (options.resolveAuthorIdBySubject ? await options.resolveAuthorIdBySubject(row.subjectId) : null);
      if (!authorId) continue;
      out.push({
        tld: row.tld,
        label: row.label,
        claimedWallet: row.chosenWallet,
        authorId,
        tokenId: row.tokenId,
        subjectId: row.subjectId,
        expectedRecordVersion: row.expectedRecordVersion,
        selectionRevision: row.selectionRevision,
        chosenAtMs: row.chosenAtMs,
      });
    }
    return out;
  };
  return {
    findSelectedHandles,
    async findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null> {
      const candidates = await findSelectedHandles(tld, label);
      return candidates[0] ?? null;
    },
    ...(options.isWalletLinked ? { isWalletLinked: options.isWalletLinked } : {}),
    readPublicProfile: options.readPublicProfile,
  };
}

function resolveCommunitySiteUpstream(upstream: CommunitySiteUpstreamConfig): {
  url: URL;
  caPem: string;
  serverName: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(upstream.upstreamUrl);
  } catch {
    throw new Error(`invalid_site_upstream: invalid upstreamUrl ${upstream.upstreamUrl}`);
  }
  if (parsed.protocol !== "https:" || !isLoopbackHost(parsed.hostname) || parsed.username || parsed.password) {
    throw new Error(`invalid_site_upstream: upstreamUrl must be a loopback https:// address (got ${upstream.upstreamUrl})`);
  }
  const serverName = typeof upstream.upstreamServerName === "string" ? upstream.upstreamServerName.trim() : "";
  if (!serverName) {
    throw new Error("invalid_site_upstream: upstreamServerName is required");
  }
  const caPem =
    typeof upstream.upstreamCaPem === "string" && upstream.upstreamCaPem.trim().length > 0
      ? upstream.upstreamCaPem
      : typeof upstream.upstreamCaFile === "string" && upstream.upstreamCaFile.trim().length > 0
        ? readFileSync(upstream.upstreamCaFile, "utf8")
        : "";
  if (!caPem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error("invalid_site_upstream: valid PEM upstreamCaFile or upstreamCaPem is required");
  }
  return { url: parsed, caPem, serverName };
}

function requestLoopbackHttpsJson(options: {
  upstream: { url: URL; caPem: string; serverName: string };
  path: string;
  communityHost: string;
  timeoutMs: number;
}): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolveReq, rejectReq) => {
    let settled = false;
    let activeRes: { destroy(err?: Error): void } | null = null;
    const signal = AbortSignal.timeout(Math.max(1, options.timeoutMs));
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
      const err = new Error("community_public_profile_timeout");
      finishReject(err);
      if (activeRes) activeRes.destroy(err);
      if (req) req.destroy(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const basePath = options.upstream.url.pathname.replace(/\/+$/, "");
    const port = options.upstream.url.port ? Number(options.upstream.url.port) : 443;
    req = httpsRequest(
      {
        hostname: options.upstream.url.hostname,
        port,
        path: `${basePath}${options.path}`,
        method: "GET",
        ca: options.upstream.caPem,
        servername: options.upstream.serverName,
        rejectUnauthorized: true,
        signal,
        headers: {
          host: options.communityHost,
          accept: "application/json",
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
          if (totalBytes > MAX_COMMUNITY_API_RESPONSE_BYTES) {
            const err = new Error("community_public_profile_body_too_large");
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
          finishReject(new Error("community_public_profile_aborted"));
        });
        res.on("close", () => {
          if (!res.complete) {
            finishReject(new Error("community_public_profile_incomplete"));
          }
        });
        res.on("end", () => {
          if (!res.complete) {
            finishReject(new Error("community_public_profile_incomplete"));
            return;
          }
          finishResolve({ status, bodyText: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", (err) => {
      finishReject(err);
    });
    req.on("close", () => {
      if (!settled && signal.aborted) {
        finishReject(new Error("community_public_profile_timeout"));
      }
    });
    req.end();
  });
}

/** Query the community site's public author endpoints (`/api/public/authors/<author>/activity`
 * and `/api/public/authors/<author>`). On a real server, requests use the private loopback HTTPS
 * upstream with CA pinning, expected TLS server name, and `Host: <communityOrigin host>` — identical
 * to Caddy (`deploy/linux/public-ingress.ts`). Never falls back to `communityOrigin` directly. */
export async function fetchCommunityPublicProfile(
  authorId: string,
  options: {
    communityOrigin: string;
    siteUpstream?: CommunitySiteUpstreamConfig;
    /** Unit-test-only fetch injection (must not be used on a real server without `siteUpstream`). */
    siteBaseUrl?: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<MemberProfileSummary | null> {
  if (!/^0x[0-9a-f]{64}$/i.test(authorId)) return null;
  const communityOrigin = normalizeOrigin(options.communityOrigin);
  const communityHost = new URL(communityOrigin).host;
  const normalizedAuthor = authorId.toLowerCase();
  const timeoutMs = options.timeoutMs ?? 5_000;
  const deadlineMs = Date.now() + timeoutMs;
  const remainingTimeoutMs = (): number => {
    const left = deadlineMs - Date.now();
    if (left <= 0) throw new Error("community_public_profile_timeout");
    return left;
  };

  let getJson: (path: string) => Promise<{ status: number; bodyText: string }>;
  if (options.siteUpstream) {
    const resolvedUpstream = resolveCommunitySiteUpstream(options.siteUpstream);
    getJson = (path) =>
      requestLoopbackHttpsJson({
        upstream: resolvedUpstream,
        path,
        communityHost,
        timeoutMs: remainingTimeoutMs(),
      });
  } else if (options.fetch) {
    const base = (options.siteBaseUrl ?? communityOrigin).replace(/\/+$/, "");
    const injectedFetch = options.fetch;
    getJson = async (path) => {
      const res = await injectedFetch(`${base}${path}`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(remainingTimeoutMs()),
        headers: { accept: "application/json" },
      });
      return { status: res.status, bodyText: await res.text() };
    };
  } else {
    throw new Error(
      "site_upstream_required: configure siteUpstream { upstreamUrl, upstreamCaFile, upstreamServerName } matching Caddy's private HTTPS upstream",
    );
  }

  const mapProfileFields = (
    rawProfile: Record<string, unknown>,
    posts: MemberProfilePostSummary[],
  ): MemberProfileSummary => {
    const avatarRef = typeof rawProfile.avatarRef === "string" ? rawProfile.avatarRef : null;
    const coverRef = typeof rawProfile.coverRef === "string" ? rawProfile.coverRef : null;
    return {
      displayName: typeof rawProfile.displayName === "string" ? rawProfile.displayName : null,
      bio: typeof rawProfile.bio === "string" ? rawProfile.bio : null,
      avatarUrl: avatarRef ? safeRelativeOrHttpsHref(communityOrigin, avatarRef) : null,
      coverUrl: coverRef ? safeRelativeOrHttpsHref(communityOrigin, coverRef) : null,
      posts,
    };
  };

  // Prefer `/api/public/authors/<author>/activity?limit=20` which returns both public profile
  // and current public songs in one request (404 when missing).
  const activityRes = await getJson(`/api/public/authors/${encodeURIComponent(normalizedAuthor)}/activity?limit=20`);
  if (activityRes.status === 404) return null;
  if (activityRes.status === 200) {
    const payload = JSON.parse(activityRes.bodyText) as {
      profile?: Record<string, unknown>;
      items?: Array<{
        manifest?: { postId?: string; title?: string; publishedAt?: string };
        artist?: string;
        postUrl?: string;
      }>;
    };
    if (!payload.profile || typeof payload.profile !== "object") {
      throw new Error("invalid_public_author_activity_payload");
    }
    const posts: MemberProfilePostSummary[] = Array.isArray(payload.items)
      ? payload.items
          .filter((item) => item?.manifest?.postId && item?.manifest?.title && item?.postUrl)
          .map((item) => ({
            postId: String(item.manifest!.postId),
            title: String(item.manifest!.title),
            ...(typeof item.artist === "string" && item.artist ? { artist: item.artist } : {}),
            postUrl: String(item.postUrl),
            ...(typeof item.manifest!.publishedAt === "string" ? { publishedAt: item.manifest!.publishedAt } : {}),
          }))
      : [];
    return mapProfileFields(payload.profile, posts);
  }

  // Fallback to `/api/public/authors/<author>` ONLY if `/activity` returned 503 (catalogue temporarily unavailable).
  if (activityRes.status !== 503) {
    throw new Error(`community_public_profile_http_${activityRes.status}`);
  }
  const authorRes = await getJson(`/api/public/authors/${encodeURIComponent(normalizedAuthor)}`);
  if (authorRes.status === 404) return null;
  if (authorRes.status !== 200) {
    throw new Error(`community_public_profile_http_${authorRes.status}`);
  }
  const rawProfile = JSON.parse(authorRes.bodyText) as Record<string, unknown>;
  return mapProfileFields(rawProfile, []);
}

export interface ProfileCacheOptions {
  /** Freshness window per `authorId` in ms (default 30s). Set 0 to disable caching. */
  freshTtlMs?: number;
  /** Maximum age of a prior confirmed answer served during a site outage in ms (default and hard cap 60s). */
  staleGraceMs?: number;
  /** Cooldown window after an upstream site failure during which cached answers return immediately (default 10s). */
  outageCooldownMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
}

/** Cache public member profiles per `authorId` for 30s, coalesce concurrent visitors onto one
 * upstream request, fall back to the last confirmed profile for at most 60s during site outages,
 * and apply `404` (`null`) immediately so missing/removed members disappear at once. */
export function createCachedCommunityProfileReader(
  inner: (authorId: string) => Promise<MemberProfileSummary | null>,
  options: ProfileCacheOptions = {},
): ((authorId: string) => Promise<MemberProfileSummary | null>) & { clearCache(): void } {
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_PROFILE_CACHE_TTL_MS;
  const staleGraceMs = Math.min(
    Math.max(0, options.staleGraceMs ?? DEFAULT_PROFILE_STALE_GRACE_MS),
    MAX_OUTAGE_STALE_GRACE_MS,
  );
  const outageCooldownMs = options.outageCooldownMs ?? DEFAULT_PROFILE_OUTAGE_COOLDOWN_MS;
  const maxEntries = options.maxEntries ?? 4096;
  const nowMs = options.nowMs ?? Date.now;
  const cache = new Map<string, { value: MemberProfileSummary | null; confirmedAtMs: number }>();
  const inFlight = new Map<string, Promise<MemberProfileSummary | null>>();
  let outageUntilMs = 0;

  const reader = async (authorId: string): Promise<MemberProfileSummary | null> => {
    const key = authorId.trim().toLowerCase();
    const now = nowMs();
    const existing = cache.get(key);
    if (existing && freshTtlMs > 0 && now - existing.confirmedAtMs < freshTtlMs) {
      return existing.value;
    }
    if (
      outageCooldownMs > 0 &&
      now < outageUntilMs &&
      existing &&
      staleGraceMs > 0 &&
      now - existing.confirmedAtMs <= staleGraceMs
    ) {
      return existing.value;
    }
    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const fresh = await inner(key);
        outageUntilMs = 0;
        const confirmedAtMs = nowMs();
        if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        // Store both non-null profiles and explicit 404 (null) immediately!
        cache.set(key, { value: fresh, confirmedAtMs });
        return fresh;
      } catch (error) {
        const failNow = nowMs();
        if (outageCooldownMs > 0) {
          outageUntilMs = failNow + outageCooldownMs;
        }
        if (existing && staleGraceMs > 0 && failNow - existing.confirmedAtMs <= staleGraceMs) {
          return existing.value;
        }
        throw error;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, promise);
    return promise;
  };
  reader.clearCache = () => {
    cache.clear();
    inFlight.clear();
    outageUntilMs = 0;
  };
  return reader;
}

/** Production profile-host lookup: reads explicitly chosen handles (`pirate_v5_selected_handles`)
 * read-only from the claims SQLite DB and reads public profile/posts from the community site's
 * private loopback HTTPS upstream (`/api/public/authors/<author>` and `/activity`) with 30s caching,
 * request coalescing, and at most 60s outage fallback. Never opens the community DB. */
export function createCommunityApiProfileHostLookup(options: {
  claimsDbPath: string;
  communityId?: Hex;
  communityOrigin: string;
  siteUpstream?: CommunitySiteUpstreamConfig;
  siteBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  profileCache?: ProfileCacheOptions;
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>;
}): ProfileHostLookupPort & { clearProfileCache(): void } {
  const communityOrigin = normalizeOrigin(options.communityOrigin);
  // Fail fast at construction if neither siteUpstream nor test-injected fetch is provided.
  if (options.siteUpstream) {
    resolveCommunitySiteUpstream(options.siteUpstream);
  } else if (!options.fetch) {
    throw new Error(
      "site_upstream_required: configure siteUpstream { upstreamUrl, upstreamCaFile, upstreamServerName } matching Caddy's private HTTPS upstream",
    );
  }
  const cachedRead = createCachedCommunityProfileReader(
    (authorId) =>
      fetchCommunityPublicProfile(authorId, {
        communityOrigin,
        siteUpstream: options.siteUpstream,
        siteBaseUrl: options.siteBaseUrl,
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
      }),
    options.profileCache,
  );
  const findSelectedHandles = async (tld: string, label: string): Promise<readonly ClaimedNameLink[]> => {
    const claims = openReadOnlyClaimsDb(options.claimsDbPath);
    try {
      const rows = claims.listSelectedHandlesForName(tld, label, options.communityId);
      return rows
        .filter((hit) => hit.authorId !== null)
        .map((hit) => ({
          tld: hit.tld,
          label: hit.label,
          claimedWallet: hit.chosenWallet,
          authorId: hit.authorId!,
          tokenId: hit.tokenId,
          subjectId: hit.subjectId,
          expectedRecordVersion: hit.expectedRecordVersion,
          selectionRevision: hit.selectionRevision,
          chosenAtMs: hit.chosenAtMs,
        }));
    } finally {
      claims.close();
    }
  };
  return {
    clearProfileCache: () => cachedRead.clearCache(),
    findSelectedHandles,
    async findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null> {
      const candidates = await findSelectedHandles(tld, label);
      return candidates[0] ?? null;
    },
    ...(options.isWalletLinked ? { isWalletLinked: options.isWalletLinked } : {}),
    readPublicProfile: cachedRead,
  };
}

async function selectEligibleProfileCandidate(
  candidates: readonly ClaimedNameLink[],
  ownership: OnChainNameOwnership,
  isWalletLinked?: (subjectId: string, wallet: Address) => Promise<boolean>,
): Promise<ClaimedNameLink | null> {
  if (!ownership.active || !ownership.holder) return null;
  const liveHolder = getAddress(ownership.holder);
  for (const candidate of candidates) {
    if (getAddress(candidate.claimedWallet) !== liveHolder) continue;
    if (candidate.tokenId !== undefined && ownership.tokenId?.toString() !== candidate.tokenId) continue;
    if (candidate.expectedRecordVersion !== undefined) {
      if (
        ownership.recordVersion === undefined ||
        ownership.recordVersion.toString() !== candidate.expectedRecordVersion
      ) {
        continue;
      }
    }
    if (candidate.subjectId && isWalletLinked && !(await isWalletLinked(candidate.subjectId, candidate.claimedWallet))) {
      continue;
    }
    return candidate;
  }
  return null;
}

/** Resolve `(tld, label)` to either a verified member profile or a plain page.
 * Verifies chosen-handle eligibility against live ownership (safe+latest) before fetching
 * the profile, then rechecks BOTH choice revision and ownership freshness AFTER the async
 * profile lookup completes; on any change, mismatch, or uncertainty past 60s, serves the plain page. */
export async function resolveProfileHostView(options: {
  tld: string;
  label: string;
  communityName: string;
  communityOrigin: string;
  lookup: ProfileHostLookupPort;
  chain: ProfileHostChainPort;
}): Promise<ProfileHostResolution> {
  const tld = options.tld.trim().toLowerCase();
  const label = options.label.trim().toLowerCase();
  const hostname = `${label}.${tld}`;
  const plain: ProfileHostResolution = {
    schema: "pirate.profile-host-view/1",
    kind: "plain",
    hostname,
    tld,
    label,
    communityName: options.communityName,
    communityOrigin: options.communityOrigin,
  };
  const readCandidates = async (): Promise<readonly ClaimedNameLink[]> => {
    if (options.lookup.findSelectedHandles) {
      return options.lookup.findSelectedHandles(tld, label);
    }
    const single = await options.lookup.findClaimedName(tld, label);
    return single ? [single] : [];
  };

  let beforeCandidates: readonly ClaimedNameLink[];
  try {
    beforeCandidates = await readCandidates();
  } catch {
    return plain;
  }
  if (beforeCandidates.length === 0) return plain;

  let ownershipBefore: OnChainNameOwnership;
  try {
    ownershipBefore = await options.chain.observeOwnership(tld, label);
  } catch {
    // Past the 60s outage cap (or on RPC/stale uncertainty), show the plain page.
    return plain;
  }
  const winnerBefore = await selectEligibleProfileCandidate(
    beforeCandidates,
    ownershipBefore,
    options.lookup.isWalletLinked,
  );
  if (!winnerBefore) return plain;

  let profile: MemberProfileSummary | null;
  try {
    profile = await options.lookup.readPublicProfile(winnerBefore.authorId);
  } catch {
    return plain;
  }
  if (!profile) return plain;

  // Post-lookup recheck (Review-13 point 10):
  //  1) Second chain check may use a cached answer at most 15s old (and never past expiry).
  //  2) Read the choice AFTER the last chain check finishes (sequential, not parallel),
  //     so a clear arriving while the chain check is in flight is always caught.
  let ownershipAfter: OnChainNameOwnership;
  let afterCandidates: readonly ClaimedNameLink[];
  try {
    ownershipAfter = await options.chain.observeOwnership(tld, label, {
      maxAgeMs: DEFAULT_OWNERSHIP_CACHE_TTL_MS,
    });
    afterCandidates = await readCandidates();
  } catch {
    return plain;
  }
  const winnerAfter = await selectEligibleProfileCandidate(
    afterCandidates,
    ownershipAfter,
    options.lookup.isWalletLinked,
  );
  if (
    !winnerAfter ||
    winnerAfter.authorId !== winnerBefore.authorId ||
    getAddress(winnerAfter.claimedWallet) !== getAddress(winnerBefore.claimedWallet) ||
    winnerAfter.tokenId !== winnerBefore.tokenId ||
    winnerAfter.expectedRecordVersion !== winnerBefore.expectedRecordVersion ||
    winnerAfter.selectionRevision !== winnerBefore.selectionRevision ||
    winnerAfter.subjectId !== winnerBefore.subjectId
  ) {
    return plain;
  }

  return {
    ...plain,
    kind: "profile",
    profile,
  };
}

function parseHostHeaderHostname(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@")) return null;
  const colonIdx = trimmed.lastIndexOf(":");
  const hostOnly = colonIdx > -1 ? trimmed.slice(0, colonIdx) : trimmed;
  return parseProfileHostname(hostOnly)?.hostname ?? null;
}

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Start the standalone profile host in either `standalone-tls` mode (direct TLS 1.3 with exact-name
 * SNI certs) or `caddy-loopback` mode (loopback plain HTTP + dedicated loopback Caddy `get_certificate` HTTP endpoint). */
export async function startPirateProfileHost(config: ProfileHostConfig): Promise<RunningProfileHost> {
  const mode: ProfileHostMode = config.mode ?? "standalone-tls";
  const listenHost = config.host ?? "127.0.0.1";
  const listenPort = config.port ?? 0;
  if (mode === "caddy-loopback" && !isLoopbackHost(listenHost)) {
    throw new Error(`caddy_loopback_requires_loopback_host: refused non-loopback host ${listenHost}`);
  }
  const communityOrigin = normalizeOrigin(config.communityOrigin);
  const communityName = config.communityName.trim();
  if (!communityName) throw new Error("invalid_community_name");

  const staticAllowedTlds = new Set<string>();
  const validateTld = (raw: string): string => {
    const tld = raw.trim().toLowerCase().replace(/^\./, "");
    if (!isCanonicalTldLabel(tld) || !/[a-z]/.test(tld) || tld === "localhost") {
      throw new Error(`invalid_allowed_tld: ${raw}`);
    }
    return tld;
  };
  const setAllowedTlds = (tlds: readonly string[]) => {
    const next = new Set<string>();
    for (const raw of tlds) next.add(validateTld(raw));
    staticAllowedTlds.clear();
    for (const t of next) staticAllowedTlds.add(t);
  };
  if (config.allowedTlds && config.allowedTlds.length > 0) {
    setAllowedTlds(config.allowedTlds);
  }

  // Merge static allowedTlds with live TLDs persisted in `pirate_v4_tlds` (when claimsDbPath is configured).
  // Retired TLDs (`retired = 1`) are ALWAYS excluded — even if present in staticAllowedTlds or across restarts.
  let lastKnownDbTlds = new Set<string>();
  let lastKnownRetiredTlds = new Set<string>();
  const readAllowedTlds = (strict = false): Set<string> => {
    const merged = new Set<string>(staticAllowedTlds);
    if (config.claimsDbPath) {
      try {
        const handle = openReadOnlyClaimsDb(config.claimsDbPath);
        try {
          if (strict && config.expectedScope) {
            if (config.expectedScope.communityId !== undefined) {
              requireNonzeroBytes32(config.expectedScope.communityId, "invalid_config");
            }
            handle.assertScopeMatches(config.expectedScope);
          }
          const nextDbTlds = new Set<string>();
          const nextRetiredTlds = new Set<string>();
          for (const row of handle.listTlds({ includeRetired: true })) {
            if (row.retired) {
              nextRetiredTlds.add(row.tld);
            } else {
              nextDbTlds.add(row.tld);
              merged.add(row.tld);
            }
          }
          for (const retired of nextRetiredTlds) merged.delete(retired);
          lastKnownDbTlds = nextDbTlds;
          lastKnownRetiredTlds = nextRetiredTlds;
        } finally {
          handle.close();
        }
      } catch (err) {
        if (strict) throw err;
        for (const tld of lastKnownDbTlds) merged.add(tld);
        for (const retired of lastKnownRetiredTlds) merged.delete(retired);
      }
    }
    return merged;
  };
  if (readAllowedTlds(true).size === 0) {
    throw new Error("allowed_tlds_required: provide allowedTlds or a claimsDbPath containing pirate_v4_tlds");
  }

  const excluded = new Set<string>();
  for (const raw of config.excludedHostnames ?? []) {
    const parsed = parseProfileHostname(raw);
    if (!parsed) throw new Error(`invalid_excluded_hostname: ${raw}`);
    excluded.add(parsed.hostname);
  }

  const certCache = new ExactNameCertCache({
    keyMaterial: config.keyMaterial,
    maxEntries: config.maxCachedCerts,
    validityDays: config.certValidityDays,
    nowMs: config.nowMs,
  });
  const staleRetryAfterSeconds = config.staleRetryAfterSeconds ?? 15;

  const isAllowedHostname = (hostname: string): { label: string; tld: string; hostname: string } | null => {
    const parsed = parseProfileHostname(hostname);
    if (!parsed) return null;
    if (excluded.has(parsed.hostname)) return null;
    if (!readAllowedTlds().has(parsed.tld)) return null;
    return parsed;
  };

  const send = (
    res: ServerResponse,
    status: number,
    contentType: string,
    body: string,
    headOnly: boolean,
    extra?: Record<string, string>,
  ) => {
    const buf = Buffer.from(body, "utf8");
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": contentType,
      "content-length": String(buf.byteLength),
      ...(extra ?? {}),
    });
    res.end(headOnly ? undefined : buf);
  };

  const handleProfileRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const headOnly = req.method === "HEAD";
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        send(res, 405, "text/plain; charset=utf-8", "Method Not Allowed", headOnly);
        return;
      }
      const host = parseHostHeaderHostname(req.headers.host);
      if (mode === "standalone-tls") {
        const socket = req.socket as TLSSocket;
        const sni = typeof socket.servername === "string" ? parseProfileHostname(socket.servername)?.hostname ?? null : null;
        if (!sni || !host || sni !== host) {
          send(res, 421, "text/plain; charset=utf-8", "Misdirected Request", headOnly);
          return;
        }
      } else if (!host) {
        send(res, 400, "text/plain; charset=utf-8", "Invalid Host", headOnly);
        return;
      }
      const parsed = isAllowedHostname(host);
      if (!parsed) {
        send(res, 404, "text/plain; charset=utf-8", "Not Found", headOnly);
        return;
      }
      const url = new URL(req.url ?? "/", `https://${parsed.hostname}`);
      if (url.pathname !== "/") {
        send(res, 404, "text/plain; charset=utf-8", "Not Found", headOnly);
        return;
      }
      const view = await resolveProfileHostView({
        tld: parsed.tld,
        label: parsed.label,
        communityName,
        communityOrigin,
        lookup: config.lookup,
        chain: config.chain,
      });
      const html = view.kind === "profile" ? renderProfilePageHtml(view) : renderPlainPageHtml(view);
      send(res, 200, "text/html; charset=utf-8", html, headOnly);
    } catch (error) {
      if (error instanceof V4RegistryError && error.code === "stale_state") {
        send(res, 503, "text/plain; charset=utf-8", "Waiting for fresh safe block", headOnly, {
          "retry-after": String(staleRetryAfterSeconds),
        });
        return;
      }
      send(res, 503, "text/plain; charset=utf-8", "Service Unavailable", headOnly, {
        "retry-after": String(staleRetryAfterSeconds),
      });
    }
  };

  let mainServer: HttpsServer | HttpServer;
  let certServer: HttpServer | undefined;
  let certPort: number | undefined;
  let certUrl: string | undefined;
  let resolvedCertSecret: string | undefined;

  if (mode === "standalone-tls") {
    const firstTld = Array.from(readAllowedTlds())[0]!;
    const fallbackCert = certCache.getOrMint(`profile.${firstTld}`).minted.certPem;
    mainServer = createHttpsServer(
      {
        key: config.keyMaterial.privateKeyPem,
        cert: fallbackCert,
        minVersion: "TLSv1.3",
        SNICallback(servername, cb) {
          try {
            const parsed = isAllowedHostname(servername);
            if (!parsed) {
              cb(new Error("unrecognized_profile_sni"));
              return;
            }
            const { context } = certCache.getOrMint(parsed.hostname);
            cb(null, context);
          } catch (error) {
            cb(error instanceof Error ? error : new Error(String(error)));
          }
        },
      },
      handleProfileRequest,
    );
  } else {
    if (config.certSecret !== undefined) {
      const cleaned = config.certSecret.trim();
      if (cleaned.length < 16 || /[\s/?#%\\]/.test(cleaned)) {
        throw new Error("invalid_cert_secret: certSecret must be at least 16 URL-safe characters");
      }
      resolvedCertSecret = cleaned;
    } else {
      resolvedCertSecret = randomBytes(16).toString("hex");
    }
    const expectedCertPath = `/cert/${encodeURIComponent(resolvedCertSecret)}`;
    const expectedPathBuf = Buffer.from(expectedCertPath, "utf8");

    mainServer = createHttpServer(handleProfileRequest);
    // Dedicated loopback-only HTTP server implementing Caddy `tls { get_certificate http ... }`.
    // Caddy passes `?server_name=<hostname>` and treats 204 as "no certificate for this name".
    // Requires the configured secret path segment so arbitrary local processes cannot fetch the private key.
    certServer = createHttpServer((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(405, { "cache-control": "no-store" }).end();
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const actualPathBuf = Buffer.from(reqUrl.pathname, "utf8");
      if (
        actualPathBuf.byteLength !== expectedPathBuf.byteLength ||
        !timingSafeEqual(actualPathBuf, expectedPathBuf)
      ) {
        res.writeHead(403, { "cache-control": "no-store" }).end();
        return;
      }
      const serverName = reqUrl.searchParams.get("server_name") ?? "";
      const parsed = isAllowedHostname(serverName);
      if (!parsed) {
        res.writeHead(204, { "cache-control": "no-store" }).end();
        return;
      }
      const { minted } = certCache.getOrMint(parsed.hostname);
      const pemBundle = `${minted.certPem}${config.keyMaterial.privateKeyPem}`;
      const buf = Buffer.from(pemBundle, "utf8");
      res.writeHead(200, {
        "content-type": "application/x-pem-file",
        "content-length": String(buf.byteLength),
        "cache-control": "no-store",
      });
      res.end(buf);
    });
    certServer.requestTimeout = 5_000;
    certServer.headersTimeout = 3_000;
  }

  mainServer.requestTimeout = 15_000;
  mainServer.headersTimeout = 5_000;
  mainServer.keepAliveTimeout = 5_000;

  await new Promise<void>((resolveListen, rejectListen) => {
    mainServer.once("error", rejectListen);
    mainServer.listen(listenPort, listenHost, () => {
      mainServer.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = mainServer.address();
  if (!addr || typeof addr === "string") {
    mainServer.close();
    throw new Error("profile_host_bind_failed");
  }

  if (certServer) {
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        certServer!.once("error", rejectListen);
        certServer!.listen(config.certPort ?? 0, listenHost, () => {
          certServer!.off("error", rejectListen);
          resolveListen();
        });
      });
      const cAddr = certServer.address();
      if (!cAddr || typeof cAddr === "string") throw new Error("profile_host_cert_bind_failed");
      certPort = cAddr.port;
      certUrl = `http://${cAddr.address}:${cAddr.port}/cert/${encodeURIComponent(resolvedCertSecret!)}`;
    } catch (err) {
      mainServer.closeAllConnections();
      mainServer.close();
      throw err;
    }
  }

  return {
    mode,
    server: mainServer,
    host: addr.address,
    port: addr.port,
    ...(certServer ? { certServer, certPort, certUrl } : {}),
    spkiSha256: config.keyMaterial.spkiSha256,
    tlsaRecord: config.keyMaterial.tlsaRecord,
    addTld(tld: string) {
      staticAllowedTlds.add(validateTld(tld));
    },
    setAllowedTlds,
    allowedTlds: () => Array.from(readAllowedTlds()),
    close: async () => {
      if (certServer) {
        await new Promise<void>((resolveClose, rejectClose) => {
          certServer!.closeAllConnections();
          certServer!.close((err) => (err ? rejectClose(err) : resolveClose()));
        });
      }
      await new Promise<void>((resolveClose, rejectClose) => {
        mainServer.closeAllConnections();
        mainServer.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

// --- Standalone runnable CLI entrypoint ---

export function isMainEntrypoint(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: { config: { type: "string" } },
  });
  const configPath = values.config ?? process.env.PIRATE_PROFILE_HOST_CONFIG_PATH;
  if (!configPath) {
    throw new Error("usage: node services/pirate-profile-host.ts --config <path.json>");
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const mode = (raw.mode ?? "caddy-loopback") as ProfileHostMode;
  if (mode !== "standalone-tls" && mode !== "caddy-loopback") {
    throw new Error(`invalid_config: unsupported mode ${String(mode)}`);
  }
  const keyPem =
    process.env.PIRATE_PROFILE_HOST_KEY_PEM ??
    (typeof raw.keyFilePath === "string" ? readFileSync(raw.keyFilePath, "utf8") : undefined);
  if (!keyPem) {
    throw new Error("invalid_config: keyFilePath or PIRATE_PROFILE_HOST_KEY_PEM is required");
  }
  const keyMaterial = loadProfileHostKeyPair(keyPem);
  const source = parseSharedRegistrySourceV4(raw.source);
  const expectedSourceSha256 = sharedSourceSha256V4(source);
  const rpcUrl = String(raw.rpcUrl ?? "");
  const maxAgeSeconds = Number(raw.maxSourceAgeSeconds ?? DEFAULT_PROFILE_HOST_MAX_SOURCE_AGE_SECONDS);
  if ((source.chainId === 6343 || source.chainId === 4326) && maxAgeSeconds < DEFAULT_PROFILE_HOST_MAX_SOURCE_AGE_SECONDS) {
    throw new Error(`invalid_config: maxSourceAgeSeconds must be >= ${DEFAULT_PROFILE_HOST_MAX_SOURCE_AGE_SECONDS} on MegaETH`);
  }
  const claimsDbPath = String(raw.claimsDbPath ?? process.env.PIRATE_CLAIMS_DB_PATH ?? "").trim();
  if (!claimsDbPath) {
    throw new Error("invalid_config: claimsDbPath is required");
  }
  const communityOrigin = String(raw.communityOrigin ?? "").trim();
  if (!communityOrigin) {
    throw new Error("invalid_config: communityOrigin is required");
  }
  const rawUpstream = raw.siteUpstream as Record<string, unknown> | undefined;
  if (!rawUpstream || typeof rawUpstream !== "object" || Array.isArray(rawUpstream)) {
    throw new Error(
      "invalid_config: siteUpstream { upstreamUrl, upstreamCaFile, upstreamServerName } is required (never falls back to communityOrigin)",
    );
  }
  const siteUpstream: CommunitySiteUpstreamConfig = {
    upstreamUrl: String(rawUpstream.upstreamUrl ?? ""),
    ...(typeof rawUpstream.upstreamCaFile === "string" ? { upstreamCaFile: rawUpstream.upstreamCaFile } : {}),
    ...(typeof rawUpstream.upstreamCaPem === "string" ? { upstreamCaPem: rawUpstream.upstreamCaPem } : {}),
    upstreamServerName: String(rawUpstream.upstreamServerName ?? ""),
  };
  resolveCommunitySiteUpstream(siteUpstream);

  let certPort: number | undefined;
  let certSecret: string | undefined;
  if (mode === "caddy-loopback") {
    if (typeof raw.certPort !== "number" || !Number.isInteger(raw.certPort) || raw.certPort < 1 || raw.certPort > 65535) {
      throw new Error("invalid_config: caddy-loopback mode requires a fixed integer certPort (1..65535)");
    }
    certPort = raw.certPort;
    certSecret = (process.env.PIRATE_PROFILE_HOST_CERT_SECRET ?? (typeof raw.certSecret === "string" ? raw.certSecret : "")).trim();
    if (certSecret.length < 16) {
      throw new Error("invalid_config: caddy-loopback mode requires certSecret (or PIRATE_PROFILE_HOST_CERT_SECRET) of at least 16 chars");
    }
  }

  const rawCommunityId = raw.communityId ?? process.env.PIRATE_COMMUNITY_ID;
  if (typeof rawCommunityId !== "string" || !rawCommunityId.trim()) {
    throw new Error("invalid_config: communityId is required when claimsDbPath is configured");
  }
  const trimmedCommunityId = rawCommunityId.trim();
  try {
    requireNonzeroBytes32(trimmedCommunityId, "invalid_config");
  } catch {
    throw new Error("invalid_config: communityId must be a canonical nonzero 32-byte hex string");
  }
  const communityId = trimmedCommunityId.toLowerCase() as Hex;
  const expectedScope: ClaimsDbScopeExpectation = {
    communityId,
    chainId: source.chainId,
    registry: source.registry,
    deploymentBlock: source.deployment.blockNumber,
  };

  const running = await startPirateProfileHost({
    mode,
    host: typeof raw.host === "string" ? raw.host : "127.0.0.1",
    port: raw.port !== undefined ? Number(raw.port) : 8790,
    ...(certPort !== undefined ? { certPort } : {}),
    ...(certSecret !== undefined ? { certSecret } : {}),
    communityName: String(raw.communityName ?? ""),
    communityOrigin,
    ...(Array.isArray(raw.allowedTlds) ? { allowedTlds: raw.allowedTlds.map(String) } : {}),
    claimsDbPath,
    expectedScope,
    ...(Array.isArray(raw.excludedHostnames) ? { excludedHostnames: raw.excludedHostnames.map(String) } : {}),
    keyMaterial,
    lookup: createCommunityApiProfileHostLookup({
      claimsDbPath,
      ...(communityId ? { communityId } : {}),
      communityOrigin,
      siteUpstream,
      profileCache: {
        ...(raw.profileCacheFreshTtlMs !== undefined ? { freshTtlMs: Number(raw.profileCacheFreshTtlMs) } : {}),
        ...(raw.profileCacheStaleGraceMs !== undefined ? { staleGraceMs: Number(raw.profileCacheStaleGraceMs) } : {}),
        ...(raw.profileCacheOutageCooldownMs !== undefined ? { outageCooldownMs: Number(raw.profileCacheOutageCooldownMs) } : {}),
      },
    }),
    chain: createV4ProfileChainPort(
      async () => ({ source, expectedSourceSha256, rpcUrl, maxAgeSeconds, cacheVerifiedDeployment: true }),
      {
        ...(raw.cacheFreshTtlMs !== undefined ? { freshTtlMs: Number(raw.cacheFreshTtlMs) } : {}),
        ...(raw.cacheStaleGraceMs !== undefined ? { staleGraceMs: Number(raw.cacheStaleGraceMs) } : {}),
        ...(raw.cacheOutageCooldownMs !== undefined ? { outageCooldownMs: Number(raw.cacheOutageCooldownMs) } : {}),
      },
    ),
  });

  process.stdout.write(
    `${JSON.stringify({
      event: "profile_host_started",
      mode: running.mode,
      host: running.host,
      port: running.port,
      ...(running.certPort ? { certPort: running.certPort } : {}),
      tlsaRecord: running.tlsaRecord,
      allowedTlds: running.allowedTlds(),
    })}\n`,
  );
  const handleSignal = (signal: string) => {
    void running.close().then(
      () => {
        process.stdout.write(`${JSON.stringify({ event: "profile_host_stopped", signal })}\n`);
        process.exit(0);
      },
      (err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
}

if (isMainEntrypoint()) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
