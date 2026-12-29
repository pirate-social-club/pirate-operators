// Unmounted operator HTTP handler for toggling `claimsEnabled` with C2 `salesEnabled`
// coordination, fail-closed auth/Origin/CSRF, and serialized claim-server writer handoff.
import { createHash } from "node:crypto";
import { decodeEventLog, encodeFunctionData, getAddress, isAddress, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { canonicalReceiptTransaction } from "../packages/community/canonical-transaction.ts";
import { parseTldLabel } from "../packages/community-names/name-label.ts";
import {
  claimsScopeKey, deriveClaimsAuditId, deriveClaimsOperationId,
  type OperatorClaimsMode, type OperatorClaimsStore, type ReviewedBindingRef, type SalesTxProof, type StoredClaimsOperation,
} from "../packages/community-names/operator-claims-store.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "../packages/community-names/tld-store.ts";
import type { AuthorityStateV4, ScopeStateV4 } from "../packages/community-names/v4-claims.ts";
import { sharedNamespaceIdFor, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import {
  parseSharedRegistrySourceV4, PinnedV4Reader, sharedRegistryV4Abi, verifySharedSourceV4,
  type PinnedBlock, type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

export interface SerializedClaimsWriterPort {
  setClaimsEnabled(input: {
    tld: string; enabled: boolean; expectedEnrollmentEpoch: number; expectedUpdatedAtMs: number;
  }): Promise<
    | { ok: true; claimsEnabled: boolean; updatedAtMs: number }
    | { ok: false; reason: "tld_not_found" | "tld_retired" | "enrollment_changed" | "version_changed" }
  >;
}

export type OperatorClaimsAuthResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | { status: "authenticated"; actorId: string; role: "community_admin" | "tld_delegate"; delegatedTlds?: readonly string[]; csrfVerified?: boolean };

export type OperatorClaimsPricingState = "paid" | "free_only" | "unknown";

export interface OperatorClaimsApiOptions {
  claimsDbPath: string;
  communityId: Hex;
  sourceOptions: SharedV4SourceOptions;
  trustedOrigin: string;
  store: OperatorClaimsStore;
  claimWriter: SerializedClaimsWriterPort;
  authenticate(request: Request): Promise<OperatorClaimsAuthResult> | OperatorClaimsAuthResult;
  recheckAuthorization?(request: Request): Promise<OperatorClaimsAuthResult> | OperatorClaimsAuthResult;
  verifyCsrf?(request: Request): Promise<boolean> | boolean;
  readPricingState(tld: string, safeBlock: PinnedBlock | null): Promise<OperatorClaimsPricingState> | OperatorClaimsPricingState;
  verifySignerConfig(tld: string): Promise<{ ok: true } | { ok: false; reason?: string }> | { ok: true } | { ok: false; reason?: string };
  nowMs?(): number;
}

class ApiIssue extends Error {
  readonly status: number;
  readonly body?: Record<string, unknown>;
  constructor(status: number, error: string, body?: Record<string, unknown>) { super(error); this.status = status; this.body = body; }
}

type AuthenticatedActor = Extract<OperatorClaimsAuthResult, { status: "authenticated" }>;
type VerifiedSource = Awaited<ReturnType<typeof verifySharedSourceV4>>;
type SaleConfig = { operator: Address; payee: Address; pirateFeeBps: number; salesEnabled: boolean; royaltyBps: number };
type SuccessorState = { active: Address; pending: Address; activateAfter: bigint };

const ROUTE_RE = /^\/api\/pirate-names\/operator\/tlds\/([^/]+)\/claims-enabled$/;
const UNKNOWN_NS = toFunctionSelector("NamespaceUnknown()");
const MAX_BODY_BYTES = 16_384;
const MAX_PENDING_TXS = 8;
const POST_KEYS = new Set([
  "operationId", "requestId", "desiredClaimsEnabled", "localOnly", "reopenSales",
  "confirmReopenSales", "expectedEnrollmentEpoch", "expectedUpdatedAtMs", "reviewedBinding", "transactionHash",
]);

const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v)), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "Cookie", "x-content-type-options": "nosniff", ...extra },
  });

function authorizeForTld(auth: OperatorClaimsAuthResult, tld: string): AuthenticatedActor {
  if (auth.status === "unauthenticated") throw new ApiIssue(401, "unauthenticated");
  if (auth.status !== "authenticated" || typeof auth.actorId !== "string" || !auth.actorId.trim()) throw new ApiIssue(403, "forbidden");
  if (auth.role === "community_admin") return auth;
  if (auth.role === "tld_delegate" && Array.isArray(auth.delegatedTlds) && auth.delegatedTlds.some((d) => typeof d === "string" && parseTldLabel(d) === tld)) {
    return auth;
  }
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
  const csrfOk = auth.csrfVerified === true || (options.verifyCsrf ? (await options.verifyCsrf(request)) === true : false);
  if (!csrfOk) throw new ApiIssue(403, "csrf_failed");
}

async function readBoundedJson(request: Request): Promise<Record<string, unknown>> {
  const ct = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const lenHeader = request.headers.get("content-length");
  if (ct !== "application/json" || !request.body || (lenHeader !== null && Number(lenHeader) > MAX_BODY_BYTES)) throw new ApiIssue(400, "invalid_request");
  const reader = request.body.getReader();
  try {
    const buf = new Uint8Array(MAX_BODY_BYTES);
    let len = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (len + value.length > MAX_BODY_BYTES) { void reader.cancel().catch(() => {}); throw new ApiIssue(400, "invalid_request"); }
      buf.set(value, len); len += value.length;
    }
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len))) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiIssue(400, "invalid_request");
    return parsed as Record<string, unknown>;
  } catch (e) { if (e instanceof ApiIssue) throw e; throw new ApiIssue(400, "invalid_request"); }
  finally { reader.releaseLock(); }
}

function parseHex32(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value) || /^0x0+$/i.test(value)) throw new ApiIssue(400, "invalid_request");
  return value.toLowerCase() as Hex;
}

function parsePostBody(body: Record<string, unknown>) {
  if (Object.keys(body).some((k) => !POST_KEYS.has(k))) throw new ApiIssue(400, "invalid_request");
  const transactionHash = body.transactionHash === undefined ? null : parseHex32(body.transactionHash);
  if (body.operationId !== undefined) {
    if (Object.keys(body).some((k) => k !== "operationId" && k !== "transactionHash")) throw new ApiIssue(400, "invalid_request");
    return { kind: "resume" as const, operationId: parseHex32(body.operationId), transactionHash };
  }
  const { requestId, desiredClaimsEnabled, localOnly = false, reopenSales = false, confirmReopenSales = false } = body;
  if (typeof requestId !== "string" || requestId.length < 1 || requestId.length > 128 || /[\x00-\x1f]/.test(requestId) ||
      typeof desiredClaimsEnabled !== "boolean" || typeof localOnly !== "boolean" ||
      typeof reopenSales !== "boolean" || typeof confirmReopenSales !== "boolean" ||
      (localOnly && desiredClaimsEnabled) || (reopenSales && !desiredClaimsEnabled) || (confirmReopenSales && !reopenSales)) {
    throw new ApiIssue(400, "invalid_request");
  }
  const intOpt = (val: unknown) => {
    if (val === undefined) return null;
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) throw new ApiIssue(400, "invalid_request");
    return val;
  };
  const expectedEnrollmentEpoch = intOpt(body.expectedEnrollmentEpoch);
  const expectedUpdatedAtMs = intOpt(body.expectedUpdatedAtMs);
  let reviewedBinding: ReviewedBindingRef | null = null;
  if (body.reviewedBinding !== undefined) {
    const rb = body.reviewedBinding;
    if (!rb || typeof rb !== "object" || Array.isArray(rb)) throw new ApiIssue(400, "invalid_request");
    const rec = rb as Record<string, unknown>;
    if (Object.keys(rec).some((k) => k !== "bindingRevision" && k !== "authorizationHash" && k !== "operator") ||
        typeof rec.bindingRevision !== "string" || !/^[1-9][0-9]{0,19}$/.test(rec.bindingRevision)) throw new ApiIssue(400, "invalid_request");
    const authorizationHash = parseHex32(rec.authorizationHash);
    let operator: Address | undefined;
    if (rec.operator !== undefined) {
      if (typeof rec.operator !== "string" || !isAddress(rec.operator) || rec.operator === zeroAddress) throw new ApiIssue(400, "invalid_request");
      operator = getAddress(rec.operator);
    }
    reviewedBinding = { bindingRevision: rec.bindingRevision, authorizationHash, ...(operator ? { operator } : {}) };
  }
  const payloadHash = `0x${createHash("sha256").update(JSON.stringify({
    desiredClaimsEnabled, localOnly, reopenSales, confirmReopenSales, expectedEnrollmentEpoch, expectedUpdatedAtMs, reviewedBinding,
  })).digest("hex")}` as Hex;
  return {
    kind: "toggle" as const, requestId, desiredClaimsEnabled, localOnly, reopenSales, confirmReopenSales,
    expectedEnrollmentEpoch, expectedUpdatedAtMs, reviewedBinding, transactionHash, payloadHash,
  };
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

async function readNamespaceSnapshot(reader: PinnedV4Reader, registry: Address, communityId: Hex, row: StoredTldRecord) {
  const read = <T>(fn: string, args: readonly unknown[]) => reader.read(registry, sharedRegistryV4Abi, fn, args) as Promise<T>;
  const [authority, sale, scope, successor] = await Promise.all([
    readAuthoritySafe(reader, registry, row.namespaceId, row.tld),
    read<SaleConfig>("saleConfig", [row.namespaceId]),
    read<ScopeStateV4>("scope", [row.namespaceId, communityId]),
    read<SuccessorState>("successor", [row.namespaceId]),
  ]);
  return { authority, sale, scope, successor };
}

function headsOrdered(safe: PinnedBlock, latest: PinnedBlock) {
  return latest.number >= safe.number && latest.timestamp >= safe.timestamp && (latest.number !== safe.number || latest.hash === safe.hash);
}

function assertOpenPreconditions(
  v: VerifiedSource, latest: PinnedV4Reader,
  s: Awaited<ReturnType<typeof readNamespaceSnapshot>>, l: Awaited<ReturnType<typeof readNamespaceSnapshot>>,
  reviewedBinding: ReviewedBindingRef | null,
) {
  const a = s.authority, b = l.authority;
  if (!a || !b) throw new ApiIssue(409, "authority_not_opened");
  if (a.opened !== b.opened || a.paused !== b.paused || a.issuanceEnabled !== b.issuanceEnabled ||
      a.bindingRevision !== b.bindingRevision || a.authorizationHash.toLowerCase() !== b.authorizationHash.toLowerCase() ||
      s.sale.salesEnabled !== l.sale.salesEnabled || getAddress(s.sale.operator) !== getAddress(l.sale.operator) ||
      s.scope.enabled !== l.scope.enabled || s.scope.namespaceAuthorizationRevision !== l.scope.namespaceAuthorizationRevision ||
      s.scope.namespaceAuthorizationHash.toLowerCase() !== l.scope.namespaceAuthorizationHash.toLowerCase() ||
      getAddress(s.successor.active) !== getAddress(l.successor.active)) {
    throw new ApiIssue(200, "heads_unsettled", { status: "waiting", reason: "heads_unsettled" });
  }
  if (!a.opened || a.bindingRevision === 0n) throw new ApiIssue(409, "authority_not_opened");
  if (a.paused) throw new ApiIssue(409, "authority_paused");
  if (!a.issuanceEnabled) throw new ApiIssue(409, "issuance_disabled");
  const validUntil = a.validUntil < b.validUntil ? a.validUntil : b.validUntil;
  if (validUntil <= v.checkTime() || validUntil <= latest.block.timestamp) throw new ApiIssue(409, "authority_lapsed");
  if (getAddress(s.successor.active) !== zeroAddress) throw new ApiIssue(409, "successor_active");
  if (!s.scope.enabled || s.scope.namespaceAuthorizationHash.toLowerCase() !== a.authorizationHash.toLowerCase() ||
      s.scope.namespaceAuthorizationRevision !== a.bindingRevision) throw new ApiIssue(409, "scope_not_authorized");
  if (getAddress(s.sale.operator) === zeroAddress) throw new ApiIssue(409, "operator_unavailable");
  if (reviewedBinding && (BigInt(reviewedBinding.bindingRevision) !== a.bindingRevision ||
      reviewedBinding.authorizationHash.toLowerCase() !== a.authorizationHash.toLowerCase() ||
      (reviewedBinding.operator && getAddress(reviewedBinding.operator) !== getAddress(s.sale.operator)))) {
    throw new ApiIssue(409, "binding_changed");
  }
}

async function classifySafePin(v: VerifiedSource, proof: SalesTxProof): Promise<"canonical" | "orphaned" | "unverified"> {
  const blockNum = BigInt(proof.blockNumber);
  if (blockNum > v.reader.block.number) return "unverified";
  const block = await v.reader.client.getBlock({ blockNumber: blockNum });
  return block.hash.toLowerCase() === proof.blockHash.toLowerCase() ? "canonical" : "orphaned";
}

async function verifySalesTxAtSafe(
  v: VerifiedSource, op: StoredClaimsOperation, txHash: Hex,
): Promise<{ status: "verified"; proof: SalesTxProof } | { status: "unverified" | "invalid" }> {
  let receipt;
  try { receipt = await v.reader.client.getTransactionReceipt({ hash: txHash }); } catch { return { status: "unverified" }; }
  if (!receipt || receipt.blockNumber > v.reader.block.number) return { status: "unverified" };
  let tx;
  try { ({ transaction: tx } = await canonicalReceiptTransaction(v.reader.client, { hash: txHash, receipt, head: v.reader.block.number })); }
  catch { return { status: "unverified" }; }
  const { registry, chainId, expectedOperator, expectedCalldata, namespaceId, requiredSalesEnabled } = op.immutable;
  if (receipt.status !== "success" || (tx.chainId !== undefined && tx.chainId !== chainId) ||
      !tx.to || getAddress(tx.to) !== getAddress(registry) || !expectedOperator || getAddress(tx.from) !== getAddress(expectedOperator) ||
      tx.value !== 0n || !expectedCalldata || tx.input.toLowerCase() !== expectedCalldata.toLowerCase()) {
    return { status: "invalid" };
  }
  for (const log of receipt.logs) {
    if (log.removed || getAddress(log.address) !== getAddress(registry)) continue;
    try {
      const dec = decodeEventLog({ abi: sharedRegistryV4Abi, data: log.data, topics: log.topics, strict: true });
      const args = dec.args as Record<string, unknown>;
      if (dec.eventName === "SalesEnabledSet" && typeof args.namespaceId === "string" &&
          args.namespaceId.toLowerCase() === namespaceId.toLowerCase() && args.enabled === requiredSalesEnabled) {
        return { status: "verified", proof: { txHash: txHash.toLowerCase() as Hex, blockNumber: receipt.blockNumber.toString(),
          blockHash: receipt.blockHash.toLowerCase() as Hex, transactionIndex: receipt.transactionIndex } };
      }
    } catch { /* ignore unrelated events */ }
  }
  return { status: "invalid" };
}

const waitingResponse = (op: StoredClaimsOperation, claimsEnabled: boolean, salesEnabled: boolean | null) =>
  json({ status: "waiting", reason: "heads_unsettled", operationId: op.immutable.operationId, claimsEnabled, salesEnabled,
    salesCompleted: false, claimsCompleted: false, existingClaimsPreserved: true });

const awaitingResponse = (op: StoredClaimsOperation, claimsEnabled: boolean, salesEnabled: boolean | null) =>
  json({ status: "awaiting_sales_tx", operationId: op.immutable.operationId, mode: op.immutable.mode, claimsEnabled, salesEnabled,
    requiredSalesEnabled: op.immutable.requiredSalesEnabled, expectedOperator: op.immutable.expectedOperator,
    call: { chainId: op.immutable.chainId, from: op.immutable.expectedOperator, to: op.immutable.registry, data: op.immutable.expectedCalldata, value: "0" },
    claimsCompleted: op.state.claimsCompleted, salesCompleted: op.state.salesCompleted, existingClaimsPreserved: true });

const completeResponse = (op: StoredClaimsOperation) =>
  json({ status: "complete", operationId: op.immutable.operationId, mode: op.immutable.mode, claimsEnabled: op.state.afterClaimsEnabled,
    salesEnabled: op.state.afterSalesEnabled, salesCompleted: op.state.salesCompleted, claimsCompleted: op.state.claimsCompleted,
    c2Proof: op.state.salesProof, updatedAtMs: op.state.updatedAtMs, existingClaimsPreserved: true });

const partialResponse = (op: StoredClaimsOperation, row: StoredTldRecord, error: string, status: number) =>
  json({ status: "partial_completion", error, operationId: op.immutable.operationId, mode: op.immutable.mode,
    claimsEnabled: row.claimsEnabled, salesEnabled: op.state.afterSalesEnabled, salesCompleted: true, claimsCompleted: false,
    c2Proof: op.state.salesProof, existingClaimsPreserved: true }, status);

async function commitLocalClaims(
  request: Request, options: OperatorClaimsApiOptions, actor: AuthenticatedActor, op: StoredClaimsOperation, row: StoredTldRecord,
): Promise<Response> {
  const rechecked = authorizeForTld(await (options.recheckAuthorization ?? options.authenticate)(request), row.tld);
  const nowMs = options.nowMs?.() ?? Date.now();
  let res: Awaited<ReturnType<SerializedClaimsWriterPort["setClaimsEnabled"]>>;
  try {
    res = await options.claimWriter.setClaimsEnabled({
      tld: row.tld, enabled: op.immutable.desiredClaimsEnabled,
      expectedEnrollmentEpoch: op.immutable.enrollmentEpoch, expectedUpdatedAtMs: op.immutable.expectedUpdatedAtMs,
    });
  } catch {
    if (op.state.salesCompleted) {
      options.store.advanceOperation(op, { ...op.state, status: "partial_completion", updatedAtMs: nowMs, lastError: "claims_write_failed" });
      return partialResponse(op, row, "claims_write_failed", 503);
    }
    throw new ApiIssue(503, "claims_write_failed");
  }
  if (!res.ok) {
    const code = res.reason === "tld_not_found" ? 404 : 409;
    if (op.state.salesCompleted) {
      options.store.advanceOperation(op, { ...op.state, status: "partial_completion", updatedAtMs: nowMs, lastError: res.reason });
      return partialResponse(op, row, res.reason, code);
    }
    throw new ApiIssue(code, res.reason);
  }
  const { immutable: im, state } = op;
  options.store.recordAudit({
    auditId: deriveClaimsAuditId(im.scopeKey, im.operationId), operationId: im.operationId, requestId: im.requestId,
    scopeKey: im.scopeKey, actorId: rechecked.actorId || actor.actorId, actorRole: rechecked.role, timestampMs: nowMs,
    communityId: im.communityId, chainId: im.chainId, registry: im.registry, tld: im.tld, namespaceId: im.namespaceId,
    enrollmentEpoch: im.enrollmentEpoch, mode: im.mode, beforeClaimsEnabled: state.beforeClaimsEnabled, afterClaimsEnabled: res.claimsEnabled,
    beforeSalesEnabled: state.beforeSalesEnabled, afterSalesEnabled: state.afterSalesEnabled, c2TxHash: state.salesProof?.txHash ?? null,
    c2BlockNumber: state.salesProof?.blockNumber ?? null, c2BlockHash: state.salesProof?.blockHash ?? null, outcome: "completed",
  });
  const done = { ...state, status: "complete" as const, claimsCompleted: true, afterClaimsEnabled: res.claimsEnabled, updatedAtMs: res.updatedAtMs, lastError: undefined };
  options.store.advanceOperation(op, done);
  return completeResponse({ ...op, state: done, version: op.version + 1 });
}

async function resumeOperation(
  request: Request, options: OperatorClaimsApiOptions, actor: AuthenticatedActor,
  row: StoredTldRecord, initialOp: StoredClaimsOperation, txHash: Hex | null,
): Promise<Response> {
  let op = initialOp;
  if (op.state.status === "complete") return completeResponse(op);
  if (op.state.status === "conflict") throw new ApiIssue(409, op.state.lastError ?? "operation_conflict", { operationId: op.immutable.operationId });
  if (op.state.salesCompleted && !op.state.claimsCompleted) return commitLocalClaims(request, options, actor, op, row);
  const nowMs = options.nowMs?.() ?? Date.now();
  if (txHash && !op.state.pendingTxHashes.includes(txHash)) {
    if (op.state.pendingTxHashes.length >= MAX_PENDING_TXS) throw new ApiIssue(409, "too_many_pending_txs", { operationId: op.immutable.operationId });
    if (!options.store.claimTx(op.immutable.chainId, txHash, op.immutable.operationId, nowMs).ok) {
      throw new ApiIssue(409, "tx_already_claimed", { operationId: op.immutable.operationId });
    }
    const next = { ...op.state, pendingTxHashes: [...op.state.pendingTxHashes, txHash], updatedAtMs: nowMs };
    if (!options.store.advanceOperation(op, next)) throw new ApiIssue(409, "progress_changed", { operationId: op.immutable.operationId });
    op = { ...op, state: next, version: op.version + 1 };
  }
  if (!op.state.pendingTxHashes.length && !op.state.salesProof) return awaitingResponse(op, row.claimsEnabled, op.state.beforeSalesEnabled);
  let v: VerifiedSource;
  try { v = await verifySharedSourceV4(options.sourceOptions); } catch { throw new ApiIssue(503, "source_unavailable"); }
  let proof = op.state.salesProof;
  if (proof) {
    const pin = await classifySafePin(v, proof);
    if (pin === "unverified") return waitingResponse(op, row.claimsEnabled, op.state.beforeSalesEnabled);
    if (pin === "orphaned") proof = null;
  }
  let anyUnverified = false, allInvalid = op.state.pendingTxHashes.length > 0;
  if (!proof) {
    for (const hash of op.state.pendingTxHashes) {
      const checked = await verifySalesTxAtSafe(v, op, hash);
      if (checked.status === "verified") { proof = checked.proof; allInvalid = false; break; }
      if (checked.status === "unverified") { anyUnverified = true; allInvalid = false; }
    }
  }
  if (!proof) {
    await v.finish().catch(() => {});
    if (allInvalid && !anyUnverified) throw new ApiIssue(409, "transaction_mismatch", { operationId: op.immutable.operationId });
    return waitingResponse(op, row.claimsEnabled, op.state.beforeSalesEnabled);
  }
  const latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(v.source.chainId), options.sourceOptions.rpcRetry);
  if (!headsOrdered(v.reader.block, latest.block)) {
    options.store.advanceOperation(op, { ...op.state, salesProof: proof, updatedAtMs: nowMs });
    return waitingResponse(op, row.claimsEnabled, op.state.beforeSalesEnabled);
  }
  const [safeSnap, latestSnap] = await Promise.all([
    readNamespaceSnapshot(v.reader, v.source.registry, op.immutable.communityId, row),
    readNamespaceSnapshot(latest, v.source.registry, op.immutable.communityId, row),
  ]);
  if (safeSnap.sale.salesEnabled !== op.immutable.requiredSalesEnabled || latestSnap.sale.salesEnabled !== op.immutable.requiredSalesEnabled) {
    options.store.advanceOperation(op, { ...op.state, salesProof: proof, updatedAtMs: nowMs });
    return waitingResponse(op, row.claimsEnabled, latestSnap.sale.salesEnabled);
  }
  if (op.immutable.desiredClaimsEnabled) {
    assertOpenPreconditions(v, latest, safeSnap, latestSnap, op.immutable.reviewedBinding);
    const signer = await options.verifySignerConfig(row.tld);
    if (!signer.ok) throw new ApiIssue(409, signer.reason || "signer_not_ready");
  }
  await Promise.all([latest.verifyCanonical(), v.finish()]);
  const confirmed = {
    ...op.state, status: "sales_confirmed" as const, salesProof: proof, salesCompleted: true,
    afterSalesEnabled: op.immutable.requiredSalesEnabled, updatedAtMs: nowMs,
  };
  if (!options.store.advanceOperation(op, confirmed)) throw new ApiIssue(409, "progress_changed", { operationId: op.immutable.operationId });
  return commitLocalClaims(request, options, actor, { ...op, state: confirmed, version: op.version + 1 }, row);
}

async function bestEffortSalesRead(options: OperatorClaimsApiOptions, namespaceId: Hex) {
  try {
    const v = await verifySharedSourceV4(options.sourceOptions);
    const sale = (await v.reader.read(v.source.registry, sharedRegistryV4Abi, "saleConfig", [namespaceId])) as SaleConfig;
    const safeBlock = v.reader.block;
    await v.finish();
    return { salesEnabled: sale.salesEnabled, safeBlock };
  } catch { return { salesEnabled: null, safeBlock: null }; }
}

/** Unmounted operator HTTP handler for GET/POST `/api/pirate-names/operator/tlds/:tld/claims-enabled`. */
export async function operatorClaimsApi(request: Request, options: OperatorClaimsApiOptions): Promise<Response | null> {
  const url = new URL(request.url);
  const match = ROUTE_RE.exec(url.pathname);
  if (!match) return null;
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
      const { salesEnabled, safeBlock } = await bestEffortSalesRead(options, row.namespaceId);
      let pricingState: OperatorClaimsPricingState = "unknown";
      try { pricingState = await options.readPricingState(tld, safeBlock); } catch { pricingState = "unknown"; }
      const active = options.store.getActiveOperation(scopeKey);
      return json({
        tld: row.tld, namespaceId: row.namespaceId, enrollmentEpoch: row.enrollmentEpoch, updatedAtMs: row.updatedAtMs,
        claimsEnabled: row.claimsEnabled, salesEnabled, pricingState, existingClaimsPreserved: true,
        activeOperation: active ? { operationId: active.immutable.operationId, mode: active.immutable.mode, status: active.state.status,
          requiredSalesEnabled: active.immutable.requiredSalesEnabled, salesCompleted: active.state.salesCompleted, claimsCompleted: active.state.claimsCompleted } : null,
        recentAudits: options.store.listAudits(scopeKey, 20),
      });
    }

    const parsed = parsePostBody(await readBoundedJson(request));
    if (parsed.kind === "resume") {
      const existing = options.store.getByOperationId(scopeKey, parsed.operationId);
      if (!existing) throw new ApiIssue(404, "operation_not_found");
      return await resumeOperation(request, options, actor, row, existing, parsed.transactionHash);
    }
    const existing = options.store.getByRequestId(scopeKey, parsed.requestId);
    if (existing) {
      if (existing.immutable.payloadHash !== parsed.payloadHash) throw new ApiIssue(409, "request_id_conflict", { operationId: existing.immutable.operationId });
      return await resumeOperation(request, options, actor, row, existing, parsed.transactionHash);
    }
    if (parsed.expectedEnrollmentEpoch !== null && parsed.expectedEnrollmentEpoch !== row.enrollmentEpoch) throw new ApiIssue(409, "enrollment_changed");
    if (parsed.expectedUpdatedAtMs !== null && parsed.expectedUpdatedAtMs !== row.updatedAtMs) throw new ApiIssue(409, "version_changed");
    const nowMs = options.nowMs?.() ?? Date.now();
    const operationId = deriveClaimsOperationId(scopeKey, parsed.requestId);

    if (!parsed.desiredClaimsEnabled && parsed.localOnly) {
      const { salesEnabled } = await bestEffortSalesRead(options, row.namespaceId);
      if (!row.claimsEnabled) return json({ status: "unchanged", claimsEnabled: false, salesEnabled, existingClaimsPreserved: true });
      const { created, operation } = options.store.createOperation(
        { scopeKey, requestId: parsed.requestId, operationId, payloadHash: parsed.payloadHash, ...scope, tld: row.tld,
          namespaceId: row.namespaceId, enrollmentEpoch: row.enrollmentEpoch, mode: "local_only_stop", desiredClaimsEnabled: false,
          localOnly: true, reopenSales: false, confirmReopenSales: false, requiredSalesEnabled: null, expectedOperator: null,
          expectedCalldata: null, expectedUpdatedAtMs: row.updatedAtMs, reviewedBinding: null, createdAtMs: nowMs },
        { status: "sales_confirmed", pendingTxHashes: [], salesProof: null, salesCompleted: false, claimsCompleted: false,
          beforeClaimsEnabled: true, afterClaimsEnabled: null, beforeSalesEnabled: salesEnabled, afterSalesEnabled: salesEnabled, updatedAtMs: nowMs },
      );
      if (!created) {
        if (operation.immutable.payloadHash !== parsed.payloadHash) throw new ApiIssue(409, "request_id_conflict", { operationId: operation.immutable.operationId });
        return await resumeOperation(request, options, actor, row, operation, parsed.transactionHash);
      }
      return await commitLocalClaims(request, options, actor, operation, row);
    }

    let v: VerifiedSource, latest: PinnedV4Reader;
    try {
      v = await verifySharedSourceV4(options.sourceOptions);
      latest = await PinnedV4Reader.open(options.sourceOptions.rpcUrl, "latest", BigInt(v.source.chainId), options.sourceOptions.rpcRetry);
    } catch { throw new ApiIssue(503, "source_unavailable"); }
    if (!headsOrdered(v.reader.block, latest.block)) throw new ApiIssue(200, "heads_unsettled", { status: "waiting", reason: "heads_unsettled" });
    const [safeSnap, latestSnap] = await Promise.all([
      readNamespaceSnapshot(v.reader, v.source.registry, scope.communityId, row),
      readNamespaceSnapshot(latest, v.source.registry, scope.communityId, row),
    ]);
    if (safeSnap.sale.salesEnabled !== latestSnap.sale.salesEnabled || getAddress(safeSnap.sale.operator) !== getAddress(latestSnap.sale.operator)) {
      throw new ApiIssue(200, "heads_unsettled", { status: "waiting", reason: "heads_unsettled" });
    }

    const salesEnabled = safeSnap.sale.salesEnabled;
    const operator = getAddress(safeSnap.sale.operator);
    let mode: OperatorClaimsMode, needsC2 = false, requiredSalesEnabled: boolean | null = null;
    if (!parsed.desiredClaimsEnabled) {
      mode = "combined_stop";
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      if (!row.claimsEnabled && !salesEnabled) return json({ status: "unchanged", claimsEnabled: false, salesEnabled: false, existingClaimsPreserved: true });
      if (salesEnabled) {
        if (operator === zeroAddress) throw new ApiIssue(409, "operator_unavailable");
        needsC2 = true; requiredSalesEnabled = false;
      }
    } else {
      assertOpenPreconditions(v, latest, safeSnap, latestSnap, parsed.reviewedBinding);
      const signer = await options.verifySignerConfig(row.tld);
      if (!signer.ok) throw new ApiIssue(409, signer.reason || "signer_not_ready");
      await Promise.all([latest.verifyCanonical(), v.finish()]);
      if (!parsed.reopenSales) {
        mode = "free_only_open";
        if (row.claimsEnabled) return json({ status: "unchanged", claimsEnabled: true, salesEnabled, existingClaimsPreserved: true });
      } else {
        mode = "combined_open";
        const pricing = await options.readPricingState(tld, v.reader.block);
        if (pricing === "unknown") throw new ApiIssue(409, "pricing_refresh_required");
        if (pricing === "free_only") throw new ApiIssue(409, "no_paid_pricing_configured");
        if (!parsed.confirmReopenSales) throw new ApiIssue(400, "confirmation_required");
        if (row.claimsEnabled && salesEnabled) return json({ status: "unchanged", claimsEnabled: true, salesEnabled: true, existingClaimsPreserved: true });
        if (!salesEnabled) { needsC2 = true; requiredSalesEnabled = true; }
      }
    }

    const expectedCalldata = needsC2
      ? encodeFunctionData({ abi: sharedRegistryV4Abi, functionName: "setSalesEnabled", args: [row.namespaceId, requiredSalesEnabled!] })
      : null;
    const { created, operation } = options.store.createOperation(
      { scopeKey, requestId: parsed.requestId, operationId, payloadHash: parsed.payloadHash, ...scope, tld: row.tld,
        namespaceId: row.namespaceId, enrollmentEpoch: row.enrollmentEpoch, mode, desiredClaimsEnabled: parsed.desiredClaimsEnabled,
        localOnly: false, reopenSales: parsed.reopenSales, confirmReopenSales: parsed.confirmReopenSales, requiredSalesEnabled,
        expectedOperator: needsC2 ? operator : null, expectedCalldata, expectedUpdatedAtMs: row.updatedAtMs,
        reviewedBinding: parsed.reviewedBinding ?? (safeSnap.authority ? {
          bindingRevision: safeSnap.authority.bindingRevision.toString(),
          authorizationHash: safeSnap.authority.authorizationHash.toLowerCase() as Hex, operator,
        } : null), createdAtMs: nowMs },
      { status: needsC2 ? "awaiting_sales_tx" : "sales_confirmed", pendingTxHashes: [], salesProof: null, salesCompleted: false,
        claimsCompleted: false, beforeClaimsEnabled: row.claimsEnabled, afterClaimsEnabled: null,
        beforeSalesEnabled: salesEnabled, afterSalesEnabled: salesEnabled, updatedAtMs: nowMs },
    );
    if (!created) {
      if (operation.immutable.payloadHash !== parsed.payloadHash) throw new ApiIssue(409, "request_id_conflict", { operationId: operation.immutable.operationId });
      return await resumeOperation(request, options, actor, row, operation, parsed.transactionHash);
    }
    if (needsC2) return parsed.transactionHash ? await resumeOperation(request, options, actor, row, operation, parsed.transactionHash) : awaitingResponse(operation, row.claimsEnabled, salesEnabled);
    return await commitLocalClaims(request, options, actor, operation, row);
  } catch (error) {
    if (error instanceof ApiIssue) {
      return json(error.status === 200 ? { ...(error.body ?? {}), existingClaimsPreserved: true } : { error: error.message, ...(error.body ?? {}) }, error.status);
    }
    return json({ error: "internal_error" }, 503);
  }
}
