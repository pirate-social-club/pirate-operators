// Unmounted operator HTTP handler for toggling local `claimsEnabled` with
// fail-closed auth/Origin/CSRF, serialized claim-server writer handoff, and audit.
import { createHash } from "node:crypto";
import { getAddress, hashTypedData, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { parseTldLabel } from "../packages/community-names/name-label.ts";
import { claimsScopeKey, deriveClaimsAuditId, type OperatorClaimsAuditStore } from "../packages/community-names/operator-claims-audit.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "../packages/community-names/tld-store.ts";
import { scopeAuthorizationTypedDataV4, type AuthorityStateV4, type ScopeAuthorizationV4, type ScopeStateV4 } from "../packages/community-names/v4-claims.ts";
import { sharedNamespaceIdFor, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import { parseSharedRegistrySourceV4, PinnedV4Reader, sharedRegistryV4Abi, verifySharedSourceV4, type PinnedBlock, type SharedV4SourceOptions } from "../packages/community-names/v4-source.ts";

export interface SerializedClaimsWriterPort {
  setClaimsEnabled(input: {
    tld: string; enabled: boolean; expectedEnrollmentEpoch: number; expectedUpdatedAtMs: number;
    notAfterUnixSec?: bigint; nowUnixSec?: () => bigint;
  }): Promise<
    | { ok: true; claimsEnabled: boolean; updatedAtMs: number }
    | { ok: false; reason: "tld_not_found" | "tld_retired" | "enrollment_changed" | "version_changed" | "authority_lapsed" }
  >;
}

export type OperatorClaimsAuthResult =
  | { status: "unauthenticated" } | { status: "forbidden" }
  | { status: "authenticated"; actorId: string; role: "community_admin" | "tld_delegate"; delegatedTlds?: readonly string[]; csrfVerified?: boolean };
export type OperatorClaimsPricingState = "paid" | "free_only" | "unknown";
export type SalesHeadAgreement = "agreed" | "heads_unsettled" | "unavailable";

export interface OperatorClaimsApiOptions {
  claimsDbPath: string; communityId: Hex; sourceOptions: SharedV4SourceOptions; trustedOrigin: string;
  auditStore: OperatorClaimsAuditStore; claimWriter: SerializedClaimsWriterPort;
  authenticate(request: Request): Promise<OperatorClaimsAuthResult> | OperatorClaimsAuthResult;
  recheckAuthorization?(request: Request): Promise<OperatorClaimsAuthResult> | OperatorClaimsAuthResult;
  verifyCsrf?(request: Request): Promise<boolean> | boolean;
  expectedScopeAuthorizationHash?(tld: string): Hex | null;
  readPricingState(tld: string, safeBlock: PinnedBlock | null): Promise<OperatorClaimsPricingState> | OperatorClaimsPricingState;
  verifySignerConfig(tld: string): Promise<{ ok: true } | { ok: false; reason?: string }> | { ok: true } | { ok: false; reason?: string };
  nowMs?(): number;
}

class ApiIssue extends Error { readonly status: number; constructor(status: number, error: string) { super(error); this.status = status; } }
type AuthenticatedActor = Extract<OperatorClaimsAuthResult, { status: "authenticated" }>;
type SaleConfig = { operator: Address; payee: Address; pirateFeeBps: number; salesEnabled: boolean; royaltyBps: number };
type SuccessorState = { active: Address; pending: Address; activateAfter: bigint };

const ROUTE_RE = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/claims-enabled$/;
const UNKNOWN_NS = toFunctionSelector("NamespaceUnknown()");
const MAX_BODY_BYTES = 16_384;
const inFlightRequests = new Map<string, Hex>();
const activeAudits = new Set<string>();
const scopeCommitQueues = new Map<string, Promise<void>>();

async function withScopeCommitLock<T>(scopeKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = scopeCommitQueues.get(scopeKey) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((r) => { release = r; }));
  scopeCommitQueues.set(scopeKey, tail);
  await prev;
  try { return await fn(); } finally { release(); if (scopeCommitQueues.get(scopeKey) === tail) scopeCommitQueues.delete(scopeKey); }
}

const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v)), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "Cookie", "x-content-type-options": "nosniff", ...extra },
  });

function authorizeForTld(auth: OperatorClaimsAuthResult, tld: string): AuthenticatedActor {
  if (auth.status === "unauthenticated") throw new ApiIssue(401, "unauthenticated");
  if (auth.status !== "authenticated" || typeof auth.actorId !== "string" || !auth.actorId.trim()) throw new ApiIssue(403, "forbidden");
  if (auth.role === "community_admin") return auth;
  if (auth.role === "tld_delegate" && Array.isArray(auth.delegatedTlds) && auth.delegatedTlds.some((d) => typeof d === "string" && parseTldLabel(d) === tld)) return auth;
  throw new ApiIssue(403, "forbidden");
}

async function verifyPostGuards(request: Request, auth: AuthenticatedActor, options: OperatorClaimsApiOptions) {
  let trusted: string;
  try {
    const u = new URL(options.trustedOrigin);
    if (u.origin !== options.trustedOrigin || (u.protocol !== "http:" && u.protocol !== "https:")) throw new Error();
    trusted = u.origin;
  } catch { throw new ApiIssue(503, "invalid_config"); }
  if (request.headers.get("origin") !== trusted) throw new ApiIssue(403, "invalid_origin");
  const sfs = request.headers.get("sec-fetch-site");
  if (sfs !== null && sfs.trim().toLowerCase() !== "same-origin") throw new ApiIssue(403, "cross_site_forbidden");
  if (auth.csrfVerified === false) throw new ApiIssue(403, "csrf_failed");
  if (!(options.verifyCsrf ? (await options.verifyCsrf(request)) === true : auth.csrfVerified === true)) throw new ApiIssue(403, "csrf_failed");
}

async function readPostBody(request: Request) {
  const ct = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const lenHeader = request.headers.get("content-length");
  if (ct !== "application/json" || !request.body || (lenHeader !== null && Number(lenHeader) > MAX_BODY_BYTES)) throw new ApiIssue(400, "invalid_request");
  const reader = request.body.getReader();
  let parsed: unknown;
  try {
    const buf = new Uint8Array(MAX_BODY_BYTES);
    let len = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (len + value.length > MAX_BODY_BYTES) { void reader.cancel().catch(() => {}); throw new ApiIssue(400, "invalid_request"); }
      buf.set(value, len); len += value.length;
    }
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len)));
  } catch (e) { if (e instanceof ApiIssue) throw e; throw new ApiIssue(400, "invalid_request"); }
  finally { reader.releaseLock(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiIssue(400, "invalid_request");
  const body = parsed as Record<string, unknown>;
  if (Object.keys(body).some((k) => k !== "claimsEnabled" && k !== "reviewedVersion" && k !== "requestId")) throw new ApiIssue(400, "invalid_request");
  const { claimsEnabled, reviewedVersion, requestId } = body;
  if (typeof claimsEnabled !== "boolean" || typeof reviewedVersion !== "number" || !Number.isSafeInteger(reviewedVersion) || reviewedVersion < 0) throw new ApiIssue(400, "invalid_request");
  let normalizedReqId: Hex | null = null;
  if (requestId !== undefined) {
    if (typeof requestId !== "string" || !/^0x[0-9a-f]{64}$/i.test(requestId) || /^0x0+$/i.test(requestId)) throw new ApiIssue(400, "invalid_request");
    normalizedReqId = requestId.toLowerCase() as Hex;
  }
  const payloadHash = `0x${createHash("sha256").update(JSON.stringify({ claimsEnabled, reviewedVersion })).digest("hex")}` as Hex;
  return { claimsEnabled, reviewedVersion, requestId: normalizedReqId, payloadHash };
}

function readLocalScopeAndTld(options: OperatorClaimsApiOptions, tld: string) {
  let source;
  try { source = parseSharedRegistrySourceV4(options.sourceOptions.source); } catch { throw new ApiIssue(503, "invalid_config"); }
  if (!/^0x[0-9a-f]{64}$/i.test(options.communityId) || source.chainId === 4326) throw new ApiIssue(503, "invalid_config");
  const scope = { communityId: options.communityId.toLowerCase() as Hex, chainId: source.chainId, registry: getAddress(source.registry), deploymentBlock: source.deployment.blockNumber };
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  try {
    if (!claims.assertScopeMatches(scope)) throw new ApiIssue(503, "indexer_scope_mismatch");
    const row = claims.listTlds({ includeRetired: true }).find((r) => r.tld === tld);
    if (!row) throw new ApiIssue(404, "tld_not_found");
    if (row.namespaceId.toLowerCase() !== sharedNamespaceIdFor(tld).toLowerCase()) throw new ApiIssue(503, "indexer_scope_mismatch");
    if (row.retired) throw new ApiIssue(409, "tld_retired");
    return { scope, row };
  } catch (e) {
    if (e instanceof ApiIssue) throw e;
    if (e instanceof V4RegistryError && e.code === "indexer_scope_mismatch") throw new ApiIssue(503, "indexer_scope_mismatch");
    throw new ApiIssue(503, "claims_db_unavailable");
  } finally { claims.close(); }
}

const headsOrdered = (safe: PinnedBlock, latest: PinnedBlock) =>
  latest.number >= safe.number && latest.timestamp >= safe.timestamp && (latest.number !== safe.number || latest.hash === safe.hash);

async function readAuthoritySafe(reader: PinnedV4Reader, registry: Address, namespaceId: Hex, tld: string) {
  try {
    const state = (await reader.read(registry, sharedRegistryV4Abi, "authority", [namespaceId])) as AuthorityStateV4;
    if (!state.tld || state.revision === 0n) return null;
    if (state.tld !== tld) throw new ApiIssue(409, "identity_mismatch");
    return state;
  } catch (e) {
    if (e instanceof ApiIssue) throw e;
    if (e instanceof V4RegistryError && e.code === "rpc_error" && e.message.includes(UNKNOWN_NS)) return null;
    throw e;
  }
}

async function readAgreedSales(options: OperatorClaimsApiOptions, namespaceId: Hex): Promise<{ salesEnabled: boolean | null; salesHeadAgreement: SalesHeadAgreement; safeBlock: PinnedBlock | null }> {
  try {
    const v = await verifySharedSourceV4(options.sourceOptions);
    const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(v.source.chainId), options.sourceOptions.rpcRetry);
    if (!headsOrdered(v.reader.block, latest.block)) return { salesEnabled: null, salesHeadAgreement: "heads_unsettled", safeBlock: null };
    const [safeSale, latestSale] = await Promise.all([
      v.reader.read(v.source.registry, sharedRegistryV4Abi, "saleConfig", [namespaceId]) as Promise<SaleConfig>,
      latest.read(v.source.registry, sharedRegistryV4Abi, "saleConfig", [namespaceId]) as Promise<SaleConfig>,
    ]);
    await Promise.all([latest.verifyCanonical(), v.finish()]);
    if (safeSale.salesEnabled !== latestSale.salesEnabled) return { salesEnabled: null, salesHeadAgreement: "heads_unsettled", safeBlock: null };
    return { salesEnabled: safeSale.salesEnabled, salesHeadAgreement: "agreed", safeBlock: v.reader.block };
  } catch { return { salesEnabled: null, salesHeadAgreement: "unavailable", safeBlock: null }; }
}

function resolveExpectedScopeHash(options: OperatorClaimsApiOptions, v: Awaited<ReturnType<typeof verifySharedSourceV4>>, row: StoredTldRecord): Hex | null {
  if (options.expectedScopeAuthorizationHash) return options.expectedScopeAuthorizationHash(row.tld);
  if (!row.authorizationJson) return null;
  try {
    const raw = JSON.parse(row.authorizationJson) as Record<string, unknown>;
    const auth: ScopeAuthorizationV4 = {
      namespaceId: raw.namespaceId as Hex, communityId: raw.communityId as Hex, installationId: raw.installationId as Hex,
      controller: raw.controller as Address, namespaceAuthorizationHash: raw.namespaceAuthorizationHash as Hex,
      namespaceAuthorizationRevision: BigInt(String(raw.namespaceAuthorizationRevision)), evidenceHash: raw.evidenceHash as Hex,
    };
    return hashTypedData(scopeAuthorizationTypedDataV4(sharedRegistryV4Abi, v.preparationSource, auth));
  } catch { return null; }
}

async function verifyOpenChainAndSigner(options: OperatorClaimsApiOptions, communityId: Hex, row: StoredTldRecord) {
  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>, latest: PinnedV4Reader;
  try {
    v = await verifySharedSourceV4(options.sourceOptions);
    latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(v.source.chainId), options.sourceOptions.rpcRetry);
  } catch { throw new ApiIssue(503, "source_unavailable"); }
  if (!headsOrdered(v.reader.block, latest.block)) throw new ApiIssue(409, "heads_unsettled");
  const snap = async (r: PinnedV4Reader) => {
    const read = <T>(fn: string, args: readonly unknown[]) => r.read(v.source.registry, sharedRegistryV4Abi, fn, args) as Promise<T>;
    const [authority, sale, scope, successor] = await Promise.all([
      readAuthoritySafe(r, v.source.registry, row.namespaceId, row.tld), read<SaleConfig>("saleConfig", [row.namespaceId]),
      read<ScopeStateV4>("scope", [row.namespaceId, communityId]), read<SuccessorState>("successor", [row.namespaceId]),
    ]);
    return { authority, sale, scope, successor };
  };
  const [s, l] = await Promise.all([snap(v.reader), snap(latest)]);
  const a = s.authority, b = l.authority;
  if (!a || !b) throw new ApiIssue(409, "authority_not_opened");
  if (a.opened !== b.opened || a.paused !== b.paused || a.issuanceEnabled !== b.issuanceEnabled ||
      a.bindingRevision !== b.bindingRevision || a.authorizationHash.toLowerCase() !== b.authorizationHash.toLowerCase() ||
      s.sale.salesEnabled !== l.sale.salesEnabled || getAddress(s.sale.operator) !== getAddress(l.sale.operator) ||
      s.scope.enabled !== l.scope.enabled || s.scope.revision !== l.scope.revision ||
      s.scope.authorizationHash.toLowerCase() !== l.scope.authorizationHash.toLowerCase() ||
      s.scope.namespaceAuthorizationRevision !== l.scope.namespaceAuthorizationRevision ||
      s.scope.namespaceAuthorizationHash.toLowerCase() !== l.scope.namespaceAuthorizationHash.toLowerCase() ||
      getAddress(s.successor.active) !== getAddress(l.successor.active)) throw new ApiIssue(409, "heads_unsettled");
  if (!a.opened || a.bindingRevision === 0n) throw new ApiIssue(409, "authority_not_opened");
  if (a.paused) throw new ApiIssue(409, "authority_paused");
  if (!a.issuanceEnabled) throw new ApiIssue(409, "issuance_disabled");
  const validUntil = a.validUntil < b.validUntil ? a.validUntil : b.validUntil;
  if (validUntil <= v.checkTime() || validUntil <= latest.block.timestamp) throw new ApiIssue(409, "authority_lapsed");
  if (getAddress(s.successor.active) !== zeroAddress) throw new ApiIssue(409, "successor_active");
  const expectedScopeHash = resolveExpectedScopeHash(options, v, row);
  if (!s.scope.enabled || s.scope.namespaceAuthorizationHash.toLowerCase() !== a.authorizationHash.toLowerCase() ||
      s.scope.namespaceAuthorizationRevision !== a.bindingRevision || !expectedScopeHash ||
      s.scope.authorizationHash.toLowerCase() !== expectedScopeHash.toLowerCase()) throw new ApiIssue(409, "scope_not_authorized");
  const signer = await options.verifySignerConfig(row.tld);
  if (!signer.ok) throw new ApiIssue(409, signer.reason || "signer_not_ready");
  if (validUntil <= v.checkTime()) throw new ApiIssue(409, "authority_lapsed");
  await Promise.all([latest.verifyCanonical(), v.finish()]);
  if (validUntil <= v.checkTime()) throw new ApiIssue(409, "authority_lapsed");
  return { salesEnabled: s.sale.salesEnabled, validUntil, checkTime: v.checkTime };
}

/** Unmounted operator HTTP handler for GET/POST `/api/pirate-names/operator/tlds/:tld/claims-enabled`. */
export async function operatorClaimsApi(request: Request, options: OperatorClaimsApiOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const match = ROUTE_RE.exec(url.pathname);
  if (!match) return null;
  let inFlightKey: string | null = null;
  try {
    if (request.method !== "GET" && request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
    if (url.search) throw new ApiIssue(400, "invalid_request");
    let rawTld: string;
    try { rawTld = decodeURIComponent(match[1]); } catch { throw new ApiIssue(400, "invalid_tld"); }
    const tld = parseTldLabel(rawTld);
    if (!tld) throw new ApiIssue(400, "invalid_tld");
    const actor = authorizeForTld(await options.authenticate(request), tld);
    if (request.method === "POST") await verifyPostGuards(request, actor, options);
    const { scope, row } = readLocalScopeAndTld(options, tld);
    const scopeKey = claimsScopeKey({ ...scope, tld: row.tld, namespaceId: row.namespaceId, enrollmentEpoch: row.enrollmentEpoch });

    if (request.method === "GET") {
      try { options.auditStore.reconcilePending(scopeKey, row.updatedAtMs, activeAudits); } catch { /* ignore on read */ }
      const { salesEnabled, salesHeadAgreement, safeBlock } = await readAgreedSales(options, row.namespaceId);
      let pricingState: OperatorClaimsPricingState = "unknown";
      try { pricingState = await options.readPricingState(tld, safeBlock); } catch { pricingState = "unknown"; }
      return json({
        tld: row.tld, namespaceId: row.namespaceId, claimsEnabled: row.claimsEnabled, salesEnabled, salesHeadAgreement,
        pricingState, version: row.updatedAtMs, enrollmentEpoch: row.enrollmentEpoch, existingClaimsPreserved: true,
        recentAudits: options.auditStore.listAudits(scopeKey, 20),
      });
    }

    const { claimsEnabled: desired, reviewedVersion, requestId, payloadHash } = await readPostBody(request);
    if (requestId) {
      const key = `${scopeKey}:${requestId}`;
      const existing = inFlightRequests.get(key);
      if (existing) throw new ApiIssue(409, existing === payloadHash ? "request_in_progress" : "request_id_conflict");
      inFlightRequests.set(key, payloadHash); inFlightKey = key;
    }
    try { options.auditStore.reconcilePending(scopeKey, row.updatedAtMs, activeAudits); } catch { throw new ApiIssue(503, "audit_store_unavailable"); }
    if (requestId) {
      let stored;
      try { stored = options.auditStore.getIdempotency(scopeKey, requestId); } catch { throw new ApiIssue(503, "audit_store_unavailable"); }
      if (stored) { if (stored.payloadHash !== payloadHash) throw new ApiIssue(409, "request_id_conflict"); return json(stored.response); }
    }
    if (reviewedVersion !== row.updatedAtMs) throw new ApiIssue(409, "version_changed");
    const nowMs = options.nowMs?.() ?? Date.now();
    if (row.claimsEnabled === desired) {
      const body = { claimsEnabled: row.claimsEnabled, changed: false, version: row.updatedAtMs, enrollmentEpoch: row.enrollmentEpoch, salesEnabled: null, existingClaimsPreserved: true };
      if (requestId) { try { options.auditStore.recordIdempotency(scopeKey, requestId, payloadHash, body, nowMs); } catch { throw new ApiIssue(503, "audit_store_unavailable"); } }
      return json(body);
    }

    const openCheck = desired ? await verifyOpenChainAndSigner(options, scope.communityId, row) : null;
    const rechecked = authorizeForTld(await (options.recheckAuthorization ?? options.authenticate)(request), row.tld);
    if (openCheck && openCheck.validUntil <= openCheck.checkTime()) throw new ApiIssue(409, "authority_lapsed");

    return await withScopeCommitLock(scopeKey, async () => {
      if (openCheck && openCheck.validUntil <= openCheck.checkTime()) throw new ApiIssue(409, "authority_lapsed");
      const auditId = deriveClaimsAuditId(scopeKey, requestId);
      activeAudits.add(auditId.toLowerCase());
      let pendingReserved = false;
      try {
        try {
          options.auditStore.reserveAudit(scopeKey, {
            auditId, requestId, payloadHash, expectedVersion: row.updatedAtMs, actorId: rechecked.actorId || actor.actorId,
            actorRole: rechecked.role, timestampMs: nowMs, ...scope, tld: row.tld, namespaceId: row.namespaceId,
            enrollmentEpoch: row.enrollmentEpoch, beforeClaimsEnabled: row.claimsEnabled, afterClaimsEnabled: desired,
            observedSalesEnabled: openCheck?.salesEnabled ?? null, outcome: "pending",
          });
          pendingReserved = true;
        } catch { throw new ApiIssue(503, "audit_store_unavailable"); }
        if (openCheck && openCheck.validUntil <= openCheck.checkTime()) throw new ApiIssue(409, "authority_lapsed");
        const res = await options.claimWriter.setClaimsEnabled({
          tld: row.tld, enabled: desired, expectedEnrollmentEpoch: row.enrollmentEpoch, expectedUpdatedAtMs: row.updatedAtMs,
          ...(openCheck ? { notAfterUnixSec: openCheck.validUntil, nowUnixSec: openCheck.checkTime } : {}),
        });
        if (!res.ok) throw new ApiIssue(res.reason === "tld_not_found" ? 404 : 409, res.reason);
        pendingReserved = false;
        const body = { claimsEnabled: res.claimsEnabled, changed: true, version: res.updatedAtMs, enrollmentEpoch: row.enrollmentEpoch, salesEnabled: openCheck?.salesEnabled ?? null, existingClaimsPreserved: true, auditId };
        try {
          options.auditStore.finalizeTransition(scopeKey, auditId, { afterClaimsEnabled: res.claimsEnabled, observedSalesEnabled: openCheck?.salesEnabled ?? null, timestampMs: options.nowMs?.() ?? Date.now() }, requestId ? { requestId, payloadHash, response: body } : undefined);
        } catch { throw new ApiIssue(503, "audit_store_unavailable"); }
        return json(body);
      } catch (err) {
        if (pendingReserved) options.auditStore.releasePendingAudit(auditId);
        throw err;
      } finally { activeAudits.delete(auditId.toLowerCase()); }
    });
  } catch (error) {
    if (error instanceof ApiIssue) return json({ error: error.message }, error.status);
    return json({ error: "internal_error" }, 503);
  } finally { if (inFlightKey) inFlightRequests.delete(inFlightKey); }
}
