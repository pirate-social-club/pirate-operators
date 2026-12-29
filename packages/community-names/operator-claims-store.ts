// Dedicated SQLite store for operator `claimsEnabled` operations, unique C2
// transaction claims, and append-only durable audit entries.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";

export type OperatorClaimsMode = "local_only_stop" | "combined_stop" | "combined_open" | "free_only_open";
export type OperatorClaimsOpStatus = "awaiting_sales_tx" | "sales_confirmed" | "partial_completion" | "complete" | "conflict";
export interface ReviewedBindingRef { readonly bindingRevision: string; readonly authorizationHash: Hex; readonly operator?: Address }
export interface SalesTxProof { readonly txHash: Hex; readonly blockNumber: string; readonly blockHash: Hex; readonly transactionIndex: number }

export interface OperatorClaimsOperationImmutable {
  readonly scopeKey: string; readonly requestId: string; readonly operationId: Hex; readonly payloadHash: Hex;
  readonly communityId: Hex; readonly chainId: number; readonly registry: Address; readonly deploymentBlock: string;
  readonly tld: string; readonly namespaceId: Hex; readonly enrollmentEpoch: number; readonly mode: OperatorClaimsMode;
  readonly desiredClaimsEnabled: boolean; readonly localOnly: boolean; readonly reopenSales: boolean; readonly confirmReopenSales: boolean;
  readonly requiredSalesEnabled: boolean | null; readonly expectedOperator: Address | null; readonly expectedCalldata: Hex | null;
  readonly expectedUpdatedAtMs: number; readonly reviewedBinding: ReviewedBindingRef | null; readonly createdAtMs: number;
}

export interface OperatorClaimsOperationState {
  readonly status: OperatorClaimsOpStatus; readonly pendingTxHashes: readonly Hex[]; readonly salesProof: SalesTxProof | null;
  readonly salesCompleted: boolean; readonly claimsCompleted: boolean; readonly beforeClaimsEnabled: boolean;
  readonly afterClaimsEnabled: boolean | null; readonly beforeSalesEnabled: boolean | null;
  readonly afterSalesEnabled: boolean | null; readonly updatedAtMs: number; readonly lastError?: string;
}

export interface StoredClaimsOperation {
  readonly immutable: OperatorClaimsOperationImmutable; readonly state: OperatorClaimsOperationState; readonly version: number;
}

export interface OperatorClaimsAuditEntry {
  readonly auditId: Hex; readonly operationId: Hex; readonly requestId: string; readonly scopeKey: string;
  readonly actorId: string; readonly actorRole: "community_admin" | "tld_delegate"; readonly timestampMs: number;
  readonly communityId: Hex; readonly chainId: number; readonly registry: Address; readonly tld: string;
  readonly namespaceId: Hex; readonly enrollmentEpoch: number; readonly mode: OperatorClaimsMode;
  readonly beforeClaimsEnabled: boolean; readonly afterClaimsEnabled: boolean;
  readonly beforeSalesEnabled: boolean | null; readonly afterSalesEnabled: boolean | null;
  readonly c2TxHash: Hex | null; readonly c2BlockNumber: string | null; readonly c2BlockHash: Hex | null;
  readonly outcome: "completed";
}

export interface OperatorClaimsStore {
  getByRequestId(scopeKey: string, requestId: string): StoredClaimsOperation | undefined;
  getByOperationId(scopeKey: string, operationId: Hex): StoredClaimsOperation | undefined;
  getActiveOperation(scopeKey: string): StoredClaimsOperation | undefined;
  createOperation(immutable: OperatorClaimsOperationImmutable, initialState: OperatorClaimsOperationState): { created: boolean; operation: StoredClaimsOperation };
  advanceOperation(current: StoredClaimsOperation, nextState: OperatorClaimsOperationState): boolean;
  claimTx(chainId: number, txHash: Hex, operationId: Hex, claimedAtMs: number): { ok: true } | { ok: false; claimedBy: Hex };
  recordAudit(entry: OperatorClaimsAuditEntry): boolean;
  listAudits(scopeKey: string, limit?: number): OperatorClaimsAuditEntry[];
}

export function claimsScopeKey(i: {
  communityId: Hex; chainId: number; registry: Address; deploymentBlock: string; tld: string; namespaceId: Hex; enrollmentEpoch: number;
}): string {
  return [i.communityId.toLowerCase(), i.chainId, i.registry.toLowerCase(), i.deploymentBlock, i.tld.toLowerCase(), i.namespaceId.toLowerCase(), i.enrollmentEpoch].join(":");
}

const sha256Hex = (data: string): Hex => `0x${createHash("sha256").update(data).digest("hex")}`;
export const deriveClaimsOperationId = (scopeKey: string, requestId: string): Hex => sha256Hex(`pirate.operator-claims-op/1:${scopeKey}:${requestId}`);
export const deriveClaimsAuditId = (scopeKey: string, operationId: Hex): Hex => sha256Hex(`pirate.operator-claims-audit/1:${scopeKey}:${operationId.toLowerCase()}`);

const ALLOWED_TABLES = new Set(["operator_claims_operation", "operator_claims_tx_claim", "operator_claims_audit"]);
const mapOp = (r: Record<string, unknown>): StoredClaimsOperation => ({
  immutable: JSON.parse(String(r.immutable)) as OperatorClaimsOperationImmutable,
  state: JSON.parse(String(r.state)) as OperatorClaimsOperationState,
  version: Number(r.version),
});
const mapAudit = (r: Record<string, unknown>): OperatorClaimsAuditEntry => ({
  auditId: String(r.audit_id) as Hex, operationId: String(r.operation_id) as Hex, requestId: String(r.request_id),
  scopeKey: String(r.scope_key), actorId: String(r.actor_id), actorRole: String(r.actor_role) as "community_admin" | "tld_delegate",
  timestampMs: Number(r.timestamp_ms), communityId: String(r.community_id) as Hex, chainId: Number(r.chain_id),
  registry: String(r.registry) as Address, tld: String(r.tld), namespaceId: String(r.namespace_id) as Hex,
  enrollmentEpoch: Number(r.enrollment_epoch), mode: String(r.mode) as OperatorClaimsMode,
  beforeClaimsEnabled: Number(r.before_claims_enabled) === 1, afterClaimsEnabled: Number(r.after_claims_enabled) === 1,
  beforeSalesEnabled: r.before_sales_enabled === null ? null : Number(r.before_sales_enabled) === 1,
  afterSalesEnabled: r.after_sales_enabled === null ? null : Number(r.after_sales_enabled) === 1,
  c2TxHash: r.c2_tx_hash === null ? null : (String(r.c2_tx_hash) as Hex),
  c2BlockNumber: r.c2_block_number === null ? null : String(r.c2_block_number),
  c2BlockHash: r.c2_block_hash === null ? null : (String(r.c2_block_hash) as Hex),
  outcome: "completed",
});

/** Dedicated SQLite store for operator claims toggles. Refuses to install tables into a claims or policy DB. */
export function sqliteOperatorClaimsStore(path: string): OperatorClaimsStore {
  function use<T>(run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      const foreign = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      if (foreign.some((row) => !ALLOWED_TABLES.has(row.name))) throw new Error("dedicated_claims_store_required");
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_claims_operation (
          scope_key TEXT NOT NULL, request_id TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE,
          payload_hash TEXT NOT NULL, immutable TEXT NOT NULL, state TEXT NOT NULL,
          version INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY (scope_key, request_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS operator_claims_tx_claim (
          chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, operation_id TEXT NOT NULL,
          claimed_at_ms INTEGER NOT NULL, PRIMARY KEY (chain_id, tx_hash)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS operator_claims_audit (
          audit_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL,
          scope_key TEXT NOT NULL, actor_id TEXT NOT NULL, actor_role TEXT NOT NULL, timestamp_ms INTEGER NOT NULL,
          community_id TEXT NOT NULL, chain_id INTEGER NOT NULL, registry TEXT NOT NULL, tld TEXT NOT NULL,
          namespace_id TEXT NOT NULL, enrollment_epoch INTEGER NOT NULL, mode TEXT NOT NULL,
          before_claims_enabled INTEGER NOT NULL, after_claims_enabled INTEGER NOT NULL,
          before_sales_enabled INTEGER, after_sales_enabled INTEGER,
          c2_tx_hash TEXT, c2_block_number TEXT, c2_block_hash TEXT, outcome TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_operator_claims_audit_scope ON operator_claims_audit(scope_key, timestamp_ms DESC, audit_id DESC);
      `);
      return run(db);
    } finally { db.close(); }
  }

  return {
    getByRequestId: (scopeKey, requestId) => use((db) => {
      const row = db.prepare("SELECT immutable, state, version FROM operator_claims_operation WHERE scope_key=? AND request_id=?")
        .get(scopeKey, requestId) as Record<string, unknown> | undefined;
      return row ? mapOp(row) : undefined;
    }),
    getByOperationId: (scopeKey, operationId) => use((db) => {
      const row = db.prepare("SELECT immutable, state, version FROM operator_claims_operation WHERE scope_key=? AND operation_id=?")
        .get(scopeKey, operationId.toLowerCase()) as Record<string, unknown> | undefined;
      return row ? mapOp(row) : undefined;
    }),
    getActiveOperation: (scopeKey) => use((db) => {
      const rows = db.prepare("SELECT immutable, state, version FROM operator_claims_operation WHERE scope_key=? ORDER BY created_at_ms DESC, rowid DESC LIMIT 20")
        .all(scopeKey) as Array<Record<string, unknown>>;
      return rows.map(mapOp).find((op) => op.state.status !== "complete" && op.state.status !== "conflict");
    }),
    createOperation: (im, init) => use((db) => {
      const res = db.prepare("INSERT INTO operator_claims_operation VALUES (?,?,?,?,?,?,0,?) ON CONFLICT(scope_key, request_id) DO NOTHING")
        .run(im.scopeKey, im.requestId, im.operationId.toLowerCase(), im.payloadHash.toLowerCase(), JSON.stringify(im), JSON.stringify(init), im.createdAtMs);
      const row = db.prepare("SELECT immutable, state, version FROM operator_claims_operation WHERE scope_key=? AND request_id=?")
        .get(im.scopeKey, im.requestId) as Record<string, unknown>;
      return { created: res.changes === 1, operation: mapOp(row) };
    }),
    advanceOperation: (cur, next) => use((db) =>
      db.prepare("UPDATE operator_claims_operation SET state=?, version=version+1 WHERE operation_id=? AND version=?")
        .run(JSON.stringify(next), cur.immutable.operationId.toLowerCase(), cur.version).changes === 1),
    claimTx: (chainId, txHash, operationId, claimedAtMs) => use((db) => {
      const h = txHash.toLowerCase(), op = operationId.toLowerCase();
      db.exec("BEGIN IMMEDIATE");
      try {
        const ex = db.prepare("SELECT operation_id FROM operator_claims_tx_claim WHERE chain_id=? AND tx_hash=?")
          .get(chainId, h) as { operation_id: string } | undefined;
        if (ex) { db.exec("COMMIT"); return ex.operation_id === op ? { ok: true } : { ok: false, claimedBy: ex.operation_id as Hex }; }
        db.prepare("INSERT INTO operator_claims_tx_claim VALUES (?,?,?,?)").run(chainId, h, op, claimedAtMs);
        db.exec("COMMIT");
        return { ok: true };
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    }),
    recordAudit: (e) => use((db) =>
      db.prepare("INSERT OR IGNORE INTO operator_claims_audit VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        e.auditId.toLowerCase(), e.operationId.toLowerCase(), e.requestId, e.scopeKey, e.actorId, e.actorRole,
        e.timestampMs, e.communityId.toLowerCase(), e.chainId, e.registry, e.tld, e.namespaceId.toLowerCase(),
        e.enrollmentEpoch, e.mode, e.beforeClaimsEnabled ? 1 : 0, e.afterClaimsEnabled ? 1 : 0,
        e.beforeSalesEnabled === null ? null : e.beforeSalesEnabled ? 1 : 0,
        e.afterSalesEnabled === null ? null : e.afterSalesEnabled ? 1 : 0,
        e.c2TxHash ? e.c2TxHash.toLowerCase() : null, e.c2BlockNumber, e.c2BlockHash ? e.c2BlockHash.toLowerCase() : null, e.outcome,
      ).changes === 1),
    listAudits: (scopeKey, limit = 20) => use((db) =>
      (db.prepare("SELECT * FROM operator_claims_audit WHERE scope_key=? ORDER BY timestamp_ms DESC, audit_id DESC LIMIT ?")
        .all(scopeKey, Math.max(1, Math.min(100, Math.trunc(limit)))) as Array<Record<string, unknown>>).map(mapAudit)),
  };
}
