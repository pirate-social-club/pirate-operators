// Standalone cookie-free, sign-in-free HTTPS profile host for `<username>.<tld>`.
//
// Security invariants (REVIEW.md changes 1 & 3):
//  1. Uses ONE fixed ECDSA P-256 keypair and mints exact-name self-signed X.509 v3
//     certificates per `<label>.<tld>` via TLS SNI (no wildcard SAN), so every name
//     on every TLD verifies both hostname match and the same `TLSA 3 1 1 <spkiSha256>`.
//  2. Never accepts or sets cookies and exposes no sign-in or write routes.
//  3. Never resolves a profile directly from an on-chain wallet address (defeating
//     ERC-721 transfer deanonymization). A name opens a member's profile ONLY when
//     that member claimed (or accepted) `(tld, label)` in the community app, the chain
//     still reports that member's wallet as the active owner of that exact token, and
//     the community's public profile read returns an unblocked profile. Everything else
//     renders a plain page carrying only the name and a link back to the community.
import { createHash, X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { connect as tlsConnect, checkServerIdentity, type TLSSocket } from "node:tls";
import type { D1Database } from "@cloudflare/workers-types";
import { getAddress, type Address, type Hex } from "viem";
import {
  ExactNameCertCache,
  parseProfileHostname,
  type ProfileHostKeyMaterial,
} from "../packages/community-names/profile-host-certs.ts";
import {
  isCanonicalSharedLabel,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  verifySharedSourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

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
  /** Wallet address of the member who claimed (or accepted) this name in the app. */
  readonly claimedWallet: Address;
  /** Community author ID (random, stored only in the community's own DB). */
  readonly authorId: string;
  /** Optional exact on-chain tokenId minted for this claim so a later generation never inherits an older link. */
  readonly tokenId?: string;
}

/** Small interface isolating the profile host from v1-owned community DB/profile files.
 * Lookup takes `(tld, label)` and NEVER a wallet address. */
export interface ProfileHostLookupPort {
  findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null>;
  /** Same public profile read boundary as the main site: returns null for blocked, removed, or missing members. */
  readPublicProfile(authorId: string): Promise<MemberProfileSummary | null>;
}

export interface OnChainNameOwnership {
  readonly active: boolean;
  readonly holder?: Address;
  readonly tokenId?: bigint;
  readonly generation?: bigint;
  readonly expiresAt?: bigint;
}

export interface ProfileHostChainPort {
  observeOwnership(tld: string, label: string): Promise<OnChainNameOwnership>;
}

export interface ProfileHostConfig {
  host?: string;
  port?: number;
  communityName: string;
  communityOrigin: string;
  allowedTlds: readonly string[];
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
  readonly server: Server;
  readonly host: string;
  readonly port: number;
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
  const safeName = escapeHtml(view.hostname);
  const safeCommunity = escapeHtml(view.communityName);
  const safeOrigin = escapeHtml(view.communityOrigin);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeName}</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1.25rem;color:#111;background:#fafafa}
  main{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:2rem}
  h1{margin:0 0 .75rem;font-size:1.5rem;word-break:break-all}
  p{margin:.5rem 0;color:#555;line-height:1.5}
  a{color:#0f52ba;text-decoration:none;font-weight:500}
  a:hover{text-decoration:underline}
</style>
</head>
<body>
<main data-profile-kind="plain" data-hostname="${safeName}">
  <h1>${safeName}</h1>
  <p>No member profile is connected to this name.</p>
  <p><a href="${safeOrigin}">Visit ${safeCommunity}</a></p>
</main>
</body>
</html>`;
}

function renderProfilePageHtml(view: ProfileHostResolution): string {
  const profile = view.profile!;
  const safeName = escapeHtml(view.hostname);
  const safeDisplay = escapeHtml(profile.displayName?.trim() || view.hostname);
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
<title>${safeDisplay} (${safeName})</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1.25rem;color:#111;background:#fafafa}
  main{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:2rem}
  h1{margin:0;font-size:1.75rem;word-break:break-word}
  .handle{margin:.25rem 0 1rem;color:#666;font-family:monospace;word-break:break-all}
  .bio{margin:1rem 0;line-height:1.55;white-space:pre-wrap}
  ul{padding-left:1.25rem;line-height:1.7}
  a{color:#0f52ba;text-decoration:none;font-weight:500}
  a:hover{text-decoration:underline}
  footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #eee}
</style>
</head>
<body>
<main data-profile-kind="profile" data-hostname="${safeName}">
  <h1>${safeDisplay}</h1>
  <p class="handle">${safeName}</p>
  ${safeBio}
  ${postsHtml}
  <footer><a href="${safeOrigin}">Open ${safeCommunity}</a></footer>
</main>
</body>
</html>`;
}

/** Real SharedNameRegistryV4 ownership reader for the profile host (safe block verified). */
export function createV4ProfileChainPort(
  sourceOptions: () => Promise<SharedV4SourceOptions>,
): ProfileHostChainPort {
  return {
    async observeOwnership(tld: string, label: string): Promise<OnChainNameOwnership> {
      const normalizedTld = tld.trim().toLowerCase();
      const normalizedLabel = label.trim().toLowerCase();
      const namespaceId = sharedNamespaceIdFor(normalizedTld);
      const v = await verifySharedSourceV4(await sourceOptions());
      const [tokenId, generation, status] = (await v.reader.read(
        v.source.registry,
        v.abi,
        "currentToken",
        [namespaceId, normalizedLabel],
      )) as readonly [bigint, bigint, number];
      if (status !== 1 || generation === 0n) {
        await v.finish();
        return { active: false };
      }
      const expectedTokenId = sharedTokenIdFor(sharedNameKeyFor(namespaceId, normalizedLabel), generation);
      if (tokenId !== expectedTokenId) {
        throw new V4RegistryError("identity_mismatch", "V4 token identity differs");
      }
      const [holder, expiry, tokenNamespace] = (await Promise.all([
        v.reader.read(v.source.registry, v.abi, "effectiveOwner", [tokenId]),
        v.reader.read(v.source.registry, v.abi, "expiresAt", [tokenId]),
        v.reader.read(v.source.registry, v.abi, "namespaceOf", [tokenId]),
      ])) as [Address, bigint, Hex];
      await v.finish();
      const now = v.checkTime();
      if (
        tokenNamespace !== namespaceId ||
        holder === "0x0000000000000000000000000000000000000000" ||
        now >= expiry
      ) {
        return { active: false };
      }
      return {
        active: true,
        holder: getAddress(holder),
        tokenId,
        generation,
        expiresAt: expiry,
      };
    },
  };
}

/** In-memory test double for ProfileHostLookupPort (takes `(tld, label)` and never a wallet). */
export class InMemoryProfileHostLookup implements ProfileHostLookupPort {
  readonly #claims = new Map<string, ClaimedNameLink>();
  readonly #profiles = new Map<string, MemberProfileSummary>();
  readonly #blockedAuthors = new Set<string>();

  #key(tld: string, label: string): string {
    return `${tld.trim().toLowerCase()}|${label.trim().toLowerCase()}`;
  }

  registerClaimedName(link: ClaimedNameLink): void {
    const tld = link.tld.trim().toLowerCase();
    const label = link.label.trim().toLowerCase();
    this.#claims.set(this.#key(tld, label), {
      ...link,
      tld,
      label,
      claimedWallet: getAddress(link.claimedWallet),
    });
  }

  setProfile(authorId: string, profile: MemberProfileSummary): void {
    this.#profiles.set(authorId, structuredClone(profile));
  }

  setBlocked(authorId: string, blocked: boolean): void {
    if (blocked) this.#blockedAuthors.add(authorId);
    else this.#blockedAuthors.delete(authorId);
  }

  async findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null> {
    return this.#claims.get(this.#key(tld, label)) ?? null;
  }

  async readPublicProfile(authorId: string): Promise<MemberProfileSummary | null> {
    if (this.#blockedAuthors.has(authorId)) return null;
    return this.#profiles.get(authorId) ?? null;
  }

  /** Helper returning lowercase label -> lowercase claimedWallet map for a TLD (for zone sync). */
  hostedOwnersForTld(tld: string): Map<string, string> {
    const normalizedTld = tld.trim().toLowerCase();
    const out = new Map<string, string>();
    for (const link of this.#claims.values()) {
      if (link.tld === normalizedTld && !this.#blockedAuthors.has(link.authorId)) {
        out.set(link.label, link.claimedWallet.toLowerCase());
      }
    }
    return out;
  }
}

/** Adapter bridging `schema/pirate-name-claims-v4.sql` active claims with an injected
 * subject->authorId resolver and public profile reader (without importing v1 files). */
export function createClaimDbProfileLookup(options: {
  db: D1Database;
  resolveAuthorIdBySubject: (subjectId: string) => Promise<string | null>;
  readPublicProfile: (authorId: string) => Promise<MemberProfileSummary | null>;
}): ProfileHostLookupPort {
  return {
    async findClaimedName(tld: string, label: string): Promise<ClaimedNameLink | null> {
      const normalizedTld = tld.trim().toLowerCase();
      const normalizedLabel = label.trim().toLowerCase();
      if (!isCanonicalSharedLabel(normalizedTld, 1) || !isCanonicalSharedLabel(normalizedLabel, 1)) {
        return null;
      }
      const namespaceId = sharedNamespaceIdFor(normalizedTld);
      const row = await options.db
        .prepare(
          `SELECT c.subject_id, c.recipient, c.generation, o.state
           FROM pirate_v4_active_slots s
           JOIN pirate_v4_claims c ON c.request_id = s.request_id
           LEFT JOIN pirate_v4_claim_observations o ON o.request_id = c.request_id AND o.state = 'consumed'
           WHERE s.namespace_id = ? AND s.label = ?
           LIMIT 1`,
        )
        .bind(namespaceId, normalizedLabel)
        .first<{ subject_id: string; recipient: string; generation: string; state: string | null }>();
      if (!row || row.state !== "consumed") return null;
      const authorId = await options.resolveAuthorIdBySubject(row.subject_id);
      if (!authorId) return null;
      const tokenId = sharedTokenIdFor(
        sharedNameKeyFor(namespaceId, normalizedLabel),
        BigInt(row.generation),
      ).toString();
      return {
        tld: normalizedTld,
        label: normalizedLabel,
        claimedWallet: getAddress(row.recipient),
        authorId,
        tokenId,
      };
    },
    readPublicProfile: options.readPublicProfile,
  };
}

/** Resolve `(tld, label)` to either a verified member profile or a plain page.
 * Throws `V4RegistryError("stale_state")` if the chain safe block is stale so the
 * HTTP handler returns a retryable 503 instead of guessing. */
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
  const claimed = await options.lookup.findClaimedName(tld, label);
  if (!claimed) return plain;

  const ownership = await options.chain.observeOwnership(tld, label);
  if (!ownership.active || !ownership.holder) return plain;
  if (getAddress(ownership.holder) !== getAddress(claimed.claimedWallet)) return plain;
  if (claimed.tokenId !== undefined && ownership.tokenId?.toString() !== claimed.tokenId) return plain;

  const profile = await options.lookup.readPublicProfile(claimed.authorId);
  if (!profile) return plain;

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

/** Start the standalone HTTPS profile host with exact-name certificates minted from one fixed key. */
export async function startPirateProfileHost(config: ProfileHostConfig): Promise<RunningProfileHost> {
  const communityOrigin = normalizeOrigin(config.communityOrigin);
  const communityName = config.communityName.trim();
  if (!communityName) throw new Error("invalid_community_name");
  const allowedTlds = new Set<string>();
  const setAllowedTlds = (tlds: readonly string[]) => {
    const next = new Set<string>();
    for (const raw of tlds) {
      const tld = raw.trim().toLowerCase().replace(/^\./, "");
      if (!isCanonicalSharedLabel(tld, 1) || !/[a-z]/.test(tld) || tld === "localhost") {
        throw new Error(`invalid_allowed_tld: ${raw}`);
      }
      next.add(tld);
    }
    if (next.size === 0) throw new Error("allowed_tlds_required");
    allowedTlds.clear();
    for (const t of next) allowedTlds.add(t);
  };
  setAllowedTlds(config.allowedTlds);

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
  // Default fallback cert for Node's createServer signature (SNICallback handles every real host).
  const firstTld = Array.from(allowedTlds)[0]!;
  const fallbackCert = certCache.getOrMint(`profile.${firstTld}`).minted.certPem;

  const send = (res: ServerResponse, status: number, contentType: string, body: string, headOnly: boolean, extra?: Record<string, string>) => {
    const buf = Buffer.from(body, "utf8");
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": contentType,
      "content-length": String(buf.byteLength),
      ...(extra ?? {}),
    });
    res.end(headOnly ? undefined : buf);
  };

  const server = createServer(
    {
      key: config.keyMaterial.privateKeyPem,
      cert: fallbackCert,
      minVersion: "TLSv1.3",
      SNICallback(servername, cb) {
        try {
          const parsed = parseProfileHostname(servername);
          if (!parsed || !allowedTlds.has(parsed.tld) || excluded.has(parsed.hostname)) {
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
    async (req: IncomingMessage, res: ServerResponse) => {
      const headOnly = req.method === "HEAD";
      try {
        if (req.method !== "GET" && req.method !== "HEAD") {
          send(res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "method_not_allowed" }), headOnly);
          return;
        }
        const socket = req.socket as TLSSocket;
        const sni = typeof socket.servername === "string" ? parseProfileHostname(socket.servername)?.hostname ?? null : null;
        const host = parseHostHeaderHostname(req.headers.host);
        if (!sni || !host || sni !== host) {
          send(res, 421, "application/json; charset=utf-8", JSON.stringify({ error: "misdirected_request" }), headOnly);
          return;
        }
        const parsed = parseProfileHostname(host);
        if (!parsed || !allowedTlds.has(parsed.tld) || excluded.has(parsed.hostname)) {
          send(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "not_found" }), headOnly);
          return;
        }
        const url = new URL(req.url ?? "/", `https://${parsed.hostname}`);
        if (url.pathname !== "/" && url.pathname !== "/.well-known/pirate-profile.json") {
          send(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "not_found" }), headOnly);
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
        const acceptHeader = (req.headers.accept ?? "").toLowerCase();
        const wantsJson =
          url.pathname === "/.well-known/pirate-profile.json" ||
          (acceptHeader.includes("application/json") && !acceptHeader.includes("text/html"));
        if (wantsJson) {
          send(res, 200, "application/json; charset=utf-8", JSON.stringify(view), headOnly);
          return;
        }
        const html = view.kind === "profile" ? renderProfilePageHtml(view) : renderPlainPageHtml(view);
        send(res, 200, "text/html; charset=utf-8", html, headOnly);
      } catch (error) {
        if (error instanceof V4RegistryError && error.code === "stale_state") {
          send(
            res,
            503,
            "application/json; charset=utf-8",
            JSON.stringify({ error: "stale_state", message: "waiting for fresh safe block" }),
            headOnly,
            { "retry-after": String(staleRetryAfterSeconds) },
          );
          return;
        }
        send(
          res,
          503,
          "application/json; charset=utf-8",
          JSON.stringify({ error: "service_unavailable" }),
          headOnly,
        );
      }
    },
  );

  server.requestTimeout = 15_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;

  const listenHost = config.host ?? "127.0.0.1";
  const listenPort = config.port ?? 0;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(listenPort, listenHost, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("profile_host_bind_failed");
  }

  return {
    server,
    host: addr.address,
    port: addr.port,
    spkiSha256: config.keyMaterial.spkiSha256,
    tlsaRecord: config.keyMaterial.tlsaRecord,
    addTld(tld: string) {
      const normalized = tld.trim().toLowerCase().replace(/^\./, "");
      if (!isCanonicalSharedLabel(normalized, 1) || !/[a-z]/.test(normalized) || normalized === "localhost") {
        throw new Error(`invalid_allowed_tld: ${tld}`);
      }
      allowedTlds.add(normalized);
    },
    setAllowedTlds,
    allowedTlds: () => Array.from(allowedTlds),
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

export interface DaneHttpsResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  peerSpkiSha256: string;
  peerSan: string | undefined;
  tlsProtocol: string | null;
}

/** Handshake/DANE HTTPS client helper: connects to a resolved IP, enforces TLS 1.3,
 * verifies exact hostname identity (`tls.checkServerIdentity`), verifies the peer SPKI
 * SHA-256 matches the DNSSEC-verified `TLSA 3 1 1` record, and reads the HTTP response. */
export async function fetchDaneVerifiedHttps(options: {
  connectHost: string;
  connectPort: number;
  hostname: string;
  expectedTlsaRecords: readonly string[];
  path?: string;
  accept?: string;
  hostHeader?: string;
  timeoutMs?: number;
}): Promise<DaneHttpsResult> {
  const parsed = parseProfileHostname(options.hostname);
  if (!parsed) throw new Error(`invalid_hostname: ${options.hostname}`);
  const expectedPins = new Set(
    options.expectedTlsaRecords
      .map((raw) => raw.trim().toLowerCase().replace(/\s+/g, " "))
      .filter((r) => r.startsWith("3 1 1 "))
      .map((r) => r.slice("3 1 1 ".length)),
  );
  if (expectedPins.size === 0) {
    throw new Error("dane_tlsa_pin_required");
  }

  return new Promise<DaneHttpsResult>((resolve, reject) => {
    const socket = tlsConnect({
      host: options.connectHost,
      port: options.connectPort,
      servername: parsed.hostname,
      rejectUnauthorized: false, // Self-signed DANE-EE leaf; we verify identity + SPKI pin explicitly below!
      minVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
    });
    const timer = setTimeout(() => {
      socket.destroy(new Error("dane_https_timeout"));
    }, options.timeoutMs ?? 10_000);

    const fail = (err: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.once("error", fail);
    socket.once("secureConnect", () => {
      try {
        const peer = socket.getPeerCertificate(true);
        if (!peer || !peer.raw || peer.raw.length === 0) {
          throw new Error("dane_missing_peer_cert");
        }
        const hostErr = checkServerIdentity(parsed.hostname, peer);
        if (hostErr) {
          throw new Error(`dane_hostname_mismatch: ${hostErr.message}`);
        }
        const x509 = new X509Certificate(peer.raw);
        if (x509.checkHost(parsed.hostname, { wildcards: false, subject: "never" }) === undefined) {
          throw new Error(`dane_exact_hostname_mismatch: ${parsed.hostname}`);
        }
        const spkiDer = x509.publicKey.export({ format: "der", type: "spki" });
        if (!spkiDer || spkiDer.length === 0) {
          throw new Error("dane_missing_peer_spki");
        }
        const peerSpkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
        if (!expectedPins.has(peerSpkiSha256)) {
          throw new Error(`dane_tlsa_mismatch: peer=${peerSpkiSha256}`);
        }

        const reqPath = options.path ?? "/";
        const hostHdr = options.hostHeader ?? parsed.hostname;
        const acceptHdr = options.accept ?? "text/html, application/xhtml+xml";
        socket.write(
          `GET ${reqPath} HTTP/1.1\r\nHost: ${hostHdr}\r\nAccept: ${acceptHdr}\r\nConnection: close\r\n\r\n`,
        );

        const chunks: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => chunks.push(chunk));
        socket.once("end", () => {
          clearTimeout(timer);
          const raw = Buffer.concat(chunks).toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep === -1) {
            reject(new Error("dane_malformed_http_response"));
            return;
          }
          const headerBlock = raw.slice(0, sep).split("\r\n");
          const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(headerBlock[0] ?? "");
          if (!statusMatch) {
            reject(new Error("dane_malformed_http_status"));
            return;
          }
          const headers: Record<string, string> = {};
          for (const line of headerBlock.slice(1)) {
            const idx = line.indexOf(":");
            if (idx > 0) {
              headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
            }
          }
          resolve({
            status: Number(statusMatch[1]),
            headers,
            body: raw.slice(sep + 4),
            peerSpkiSha256,
            peerSan: peer.subjectaltname,
            tlsProtocol: socket.getProtocol(),
          });
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}
