// Pure, Worker-safe shared community operator role resolver and isolated
// private loopback recheck HTTP handler (`POST /internal/pirate-names/operator-recheck`).
// Zero Node-only imports (`node:*`, `Buffer`, or `import.meta.url`) so
// Cloudflare `workerd` bundles run cleanly.
import type { D1Database } from "@cloudflare/workers-types";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import type { AccountSession, AuthContext } from "../packages/community/accounts.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import { isCanonicalTldLabel, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";

export const OPERATOR_RECHECK_PATH = "/internal/pirate-names/operator-recheck";
export const OPERATOR_RECHECK_TOKEN_HEADER = "x-pirate-operator-recheck-token";

export type CommunityOperatorRoleResolution =
  | { role: "community_admin" }
  | { role: "tld_delegate"; delegatedTlds: readonly string[] };

export type ResolvedCommunityOperator =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | {
      status: "authenticated";
      accountId: string;
      sessionHash: string;
      bindingId: string;
      wallet: Address;
      role: "community_admin";
    }
  | {
      status: "authenticated";
      accountId: string;
      sessionHash: string;
      bindingId: string;
      wallet: Address;
      role: "tld_delegate";
      delegatedTlds: readonly string[];
    };

export interface CommunityOperatorPolicyPorts {
  readonly db: D1Database;
  readonly context: AuthContext;
  /** Returns the current live community controller wallet (or null if unavailable). */
  readonly getCurrentController: () => Promise<Address | null> | Address | null;
  /** Optional live per-TLD delegation lookup for non-controller delegates. */
  readonly getDelegatedTlds?: (input: {
    accountId: string;
    wallet: Address;
    bindingId: string;
  }) => Promise<readonly string[]> | readonly string[];
  readonly nowMs?: () => number;
}

export interface OperatorRoleRecheckApiOptions extends CommunityOperatorPolicyPorts {
  /** Separate service-to-service shared secret; never cookies. */
  readonly serviceAuthToken: string;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const MAX_RECHECK_BODY_BYTES = 4096;

async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    globalThis.crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(a)),
    globalThis.crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}

function normalizeDelegatedTlds(raw: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (!isCanonicalTldLabel(normalized)) continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Single shared live community operator resolver used at both:
 *   1. The community proxy edge (`createProxyOperatorRoleResolver`), and
 *   2. The isolated private loopback recheck endpoint (`operatorRoleRecheckApi`).
 *
 * Re-reads the exact active, unblocked `(session_hash, binding_id)` row from
 * `community_sessions` + `credential_bindings` and requires either:
 *   - `session.wallet === currentController` (`"community_admin"`), OR
 *   - explicit live per-TLD delegation for the requested `tld` (`"tld_delegate"`).
 *
 * Unscoped operator routes (`tld === undefined`) strictly require `"community_admin"`.
 */
export async function resolveCommunityOperatorRole(
  input: {
    sessionHash: string;
    bindingId: string;
    accountId?: string;
    tld?: string;
  },
  ports: CommunityOperatorPolicyPorts,
): Promise<ResolvedCommunityOperator> {
  const sessionHash = typeof input.sessionHash === "string" ? input.sessionHash.trim() : "";
  const bindingId = typeof input.bindingId === "string" ? input.bindingId.trim() : "";
  if (!sessionHash || !bindingId) {
    return { status: "unauthenticated" };
  }
  let targetTld: string | undefined;
  if (input.tld !== undefined) {
    const normalized = input.tld.trim().toLowerCase();
    if (!isCanonicalTldLabel(normalized)) {
      return { status: "forbidden" };
    }
    targetTld = normalized;
  }

  const now = (ports.nowMs ?? Date.now)();
  const row = await ports.db
    .prepare(
      `SELECT s.session_hash, s.account_id, s.binding_id, s.expires_at,
              c.subject AS wallet, ${isBlocked("s.account_id")} AS blocked
       FROM community_sessions s
       JOIN community_accounts a ON a.account_id = s.account_id
       JOIN credential_bindings c ON c.binding_id = s.binding_id AND c.account_id = s.account_id
       WHERE s.session_hash = ?
         AND s.binding_id = ?
         AND s.expires_at > ?
         AND s.community_id = ?
         AND s.community_origin = ?`,
    )
    .bind(sessionHash, bindingId, now, ports.context.communityId, ports.context.origin)
    .first<{
      session_hash: string;
      account_id: string;
      binding_id: string;
      expires_at: number;
      wallet: string;
      blocked: number;
    }>();

  if (!row) {
    return { status: "unauthenticated" };
  }
  if (input.accountId !== undefined && row.account_id !== input.accountId) {
    return { status: "unauthenticated" };
  }
  if (row.blocked) {
    return { status: "forbidden" };
  }
  if (typeof row.wallet !== "string" || !isAddress(row.wallet)) {
    return { status: "forbidden" };
  }
  const wallet = getAddress(row.wallet);

  let rawController: Address | null;
  try {
    rawController = await ports.getCurrentController();
  } catch {
    return { status: "forbidden" };
  }
  if (!rawController || !isAddress(rawController) || getAddress(rawController) === zeroAddress) {
    return { status: "forbidden" };
  }
  if (getAddress(rawController) === wallet) {
    return {
      status: "authenticated",
      accountId: row.account_id,
      sessionHash: row.session_hash,
      bindingId: row.binding_id,
      wallet,
      role: "community_admin",
    };
  }

  // Unscoped operator routes strictly require `community_admin`.
  if (!targetTld) {
    return { status: "forbidden" };
  }

  if (ports.getDelegatedTlds) {
    const delegated = normalizeDelegatedTlds(
      await ports.getDelegatedTlds({
        accountId: row.account_id,
        wallet,
        bindingId: row.binding_id,
      }),
    );
    if (delegated.length > 0 && delegated.includes(targetTld)) {
      return {
        status: "authenticated",
        accountId: row.account_id,
        sessionHash: row.session_hash,
        bindingId: row.binding_id,
        wallet,
        role: "tld_delegate",
        delegatedTlds: delegated,
      };
    }
  }

  return { status: "forbidden" };
}

/**
 * Adapts the shared community operator resolver for `PirateNamesProxyPorts.resolveOperatorRole`.
 */
export function createCommunityOperatorRoleResolver(
  ports: CommunityOperatorPolicyPorts,
): (input: {
  session: AccountSession;
  wallets: readonly Address[];
  request: Request;
  tld?: string;
}) => Promise<CommunityOperatorRoleResolution | null> {
  return async (input) => {
    const resolved = await resolveCommunityOperatorRole(
      {
        sessionHash: input.session.session_hash,
        bindingId: input.session.binding_id,
        accountId: input.session.account_id,
        ...(input.tld !== undefined ? { tld: input.tld } : {}),
      },
      ports,
    );
    if (resolved.status !== "authenticated") return null;
    if (resolved.role === "community_admin") {
      return { role: "community_admin" };
    }
    return { role: "tld_delegate", delegatedTlds: resolved.delegatedTlds };
  };
}

export const createProxyOperatorRoleResolver = createCommunityOperatorRoleResolver;

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

async function readBoundedJson(request: Request): Promise<Record<string, unknown> | null> {
  const ct = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const lenHeader = request.headers.get("content-length");
  if (ct !== "application/json" || !request.body || (lenHeader !== null && Number(lenHeader) > MAX_RECHECK_BODY_BYTES)) {
    return null;
  }
  const reader = request.body.getReader();
  try {
    const buf = new Uint8Array(MAX_RECHECK_BODY_BYTES);
    let len = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (len + value.length > MAX_RECHECK_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      buf.set(value, len);
      len += value.length;
    }
    const parsed = JSON.parse(TEXT_DECODER.decode(buf.subarray(0, len)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Isolated internal community HTTP handler (`POST /internal/pirate-names/operator-recheck`)
 * for private loopback HTTPS operator permission rechecks from the claim server.
 * Authenticated strictly with a separate service-to-service secret; rejects cookies.
 */
export async function operatorRoleRecheckApi(
  request: Request,
  options: OperatorRoleRecheckApiOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== OPERATOR_RECHECK_PATH) return null;
  if (request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST" });
  }
  if (url.search) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  if (request.headers.get("cookie") !== null) {
    return jsonResponse({ error: "cookie_not_allowed" }, 403);
  }
  const expectedToken = typeof options.serviceAuthToken === "string" ? options.serviceAuthToken.trim() : "";
  if (!expectedToken) {
    return jsonResponse({ error: "recheck_misconfigured" }, 503);
  }
  const providedToken = request.headers.get(OPERATOR_RECHECK_TOKEN_HEADER)?.trim() ?? "";
  if (!providedToken || !(await timingSafeEqualStrings(providedToken, expectedToken))) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const body = await readBoundedJson(request);
  if (!body) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const allowedKeys = new Set(["communityId", "actorId", "sessionHash", "bindingId", "tld"]);
  if (Object.keys(body).some((k) => !allowedKeys.has(k))) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const communityId = typeof body.communityId === "string" ? body.communityId.trim() : "";
  const actorId = typeof body.actorId === "string" ? body.actorId.trim() : "";
  const sessionHash = typeof body.sessionHash === "string" ? body.sessionHash.trim() : "";
  const bindingId = typeof body.bindingId === "string" ? body.bindingId.trim() : "";
  const tld = body.tld === undefined ? undefined : typeof body.tld === "string" ? body.tld.trim().toLowerCase() : null;
  if (!actorId || !sessionHash || !bindingId || tld === null) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  try {
    requireNonzeroBytes32(communityId, "invalid_request");
  } catch {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  if (communityId.toLowerCase() !== options.context.communityId.toLowerCase()) {
    return jsonResponse({ error: "community_mismatch" }, 403);
  }
  if (tld !== undefined && !isCanonicalTldLabel(tld)) {
    return jsonResponse({ error: "invalid_tld" }, 400);
  }

  try {
    const resolved = await resolveCommunityOperatorRole(
      {
        sessionHash,
        bindingId,
        accountId: actorId,
        ...(tld !== undefined ? { tld } : {}),
      },
      options,
    );
    if (resolved.status !== "authenticated") {
      return jsonResponse({ status: resolved.status }, 200);
    }
    return jsonResponse(
      {
        status: "authenticated",
        accountId: resolved.accountId,
        sessionHash: resolved.sessionHash,
        bindingId: resolved.bindingId,
        wallet: resolved.wallet,
        role: resolved.role,
        ...(resolved.role === "tld_delegate" ? { delegatedTlds: resolved.delegatedTlds } : {}),
      },
      200,
    );
  } catch {
    return jsonResponse({ error: "recheck_unavailable" }, 503);
  }
}
