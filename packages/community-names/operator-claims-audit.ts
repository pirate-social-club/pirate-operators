// Dedicated SQLite store for operator `claimsEnabled` transition audits and
// scoped `requestId` idempotency. Refuses to install into a claims or policy DB.
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";

export interface OperatorClaimsAuditEntry {
  readonly auditId: Hex; readonly requestId: Hex | null; readonly actorId: string;
  readonly actorRole: "community_admin" | "tld_delegate"; readonly timestampMs: number;
  readonly communityId: Hex; readonly chainId: number; readonly registry: Address;
  readonly tld: string; readonly namespaceId: Hex; readonly enrollmentEpoch: number;
  readonly beforeClaimsEnabled: boolean; readonly afterClaimsEnabled: boolean;
  readonly observedSalesEnabled: boolean | null; readonly outcome: "completed";
}

export interface StoredClaimsIdempotency { readonly payloadHash: Hex; readonly response: Record<string, unknown> }

export interface OperatorClaimsAuditStore {
  getIdempotency(scopeKey: string, requestId: Hex): StoredClaimsIdempotency | undefined;
  recordIdempotency(scopeKey: string, requestId: Hex, payloadHash: Hex, response: Record<string, unknown>, nowMs: number): boolean;
  recordTransition(
    scopeKey: string,
    entry: OperatorClaimsAuditEntry,
    idempotency?: { requestId: Hex; payloadHash: Hex; response: Record<string, unknown> },
  ): boolean;
  listAudits(scopeKey: string, limit?: number): OperatorClaimsAuditEntry[];
}

export function claimsScopeKey(i: {
  communityId: Hex; chainId: number; registry: Address; deploymentBlock: string;
  tld: string; namespaceId: Hex; enrollmentEpoch: number;
}): string {
  return [i.communityId.toLowerCase(), i.chainId, i.registry.toLowerCase(), i.deploymentBlock, i.tld.toLowerCase(), i.namespaceId.toLowerCase(), i.enrollmentEpoch].join(":");
}

export function deriveClaimsAuditId(scopeKey: string, requestId: Hex | null): Hex {
  const seed = requestId ? requestId.toLowerCase() : randomBytes(16).toString("hex");
  return `0x${createHash("sha256").update(`pirate.operator-claims-audit/2:${scopeKey}:${seed}`).digest("hex")}`;
}

const ALLOWED = new Set(["operator_claims_audit", "operator_claims_idempotency"]);
const mapAudit = (r: Record<string, unknown>): OperatorClaimsAuditEntry => ({
  auditId: String(r.audit_id) as Hex, requestId: r.request_id === null ? null : (String(r.request_id) as Hex),
  actorId: String(r.actor_id), actorRole: String(r.actor_role) as "community_admin" | "tld_delegate",
  timestampMs: Number(r.timestamp_ms), communityId: String(r.community_id) as Hex, chainId: Number(r.chain_id),
  registry: String(r.registry) as Address, tld: String(r.tld), namespaceId: String(r.namespace_id) as Hex,
  enrollmentEpoch: Number(r.enrollment_epoch), beforeClaimsEnabled: Number(r.before_claims_enabled) === 1,
  afterClaimsEnabled: Number(r.after_claims_enabled) === 1,
  observedSalesEnabled: r.observed_sales_enabled === null ? null : Number(r.observed_sales_enabled) === 1,
  outcome: "completed",
});

export function sqliteOperatorClaimsAuditStore(path: string): OperatorClaimsAuditStore {
  function use<T>(run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      if (tables.some((t) => !ALLOWED.has(t.name))) throw new Error("dedicated_claims_audit_store_required");
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_claims_audit (
          audit_id TEXT PRIMARY KEY, request_id TEXT, scope_key TEXT NOT NULL,
          actor_id TEXT NOT NULL, actor_role TEXT NOT NULL, timestamp_ms INTEGER NOT NULL,
          community_id TEXT NOT NULL, chain_id INTEGER NOT NULL, registry TEXT NOT NULL,
          tld TEXT NOT NULL, namespace_id TEXT NOT NULL, enrollment_epoch INTEGER NOT NULL,
          before_claims_enabled INTEGER NOT NULL, after_claims_enabled INTEGER NOT NULL,
          observed_sales_enabled INTEGER, outcome TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_operator_claims_audit_scope ON operator_claims_audit(scope_key, timestamp_ms DESC, audit_id DESC);
        CREATE TABLE IF NOT EXISTS operator_claims_idempotency (
          scope_key TEXT NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
          response_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY (scope_key, request_id)
        ) STRICT;
      `);
      return run(db);
    } finally { db.close(); }
  }

  return {
    getIdempotency: (scopeKey, requestId) => use((db) => {
      const row = db.prepare("SELECT payload_hash, response_json FROM operator_claims_idempotency WHERE scope_key=? AND request_id=?")
        .get(scopeKey, requestId.toLowerCase()) as { payload_hash: string; response_json: string } | undefined;
      return row ? { payloadHash: row.payload_hash as Hex, response: JSON.parse(row.response_json) as Record<string, unknown> } : undefined;
    }),
    recordIdempotency: (scopeKey, requestId, payloadHash, response, nowMs) => use((db) =>
      db.prepare("INSERT OR IGNORE INTO operator_claims_idempotency VALUES (?,?,?,?,?)")
        .run(scopeKey, requestId.toLowerCase(), payloadHash.toLowerCase(), JSON.stringify(response), nowMs).changes === 1),
    recordTransition: (scopeKey, e, idem) => use((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = db.prepare("INSERT OR IGNORE INTO operator_claims_audit VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
          e.auditId.toLowerCase(), e.requestId ? e.requestId.toLowerCase() : null, scopeKey,
          e.actorId, e.actorRole, e.timestampMs, e.communityId.toLowerCase(), e.chainId, e.registry,
          e.tld, e.namespaceId.toLowerCase(), e.enrollmentEpoch,
          e.beforeClaimsEnabled ? 1 : 0, e.afterClaimsEnabled ? 1 : 0,
          e.observedSalesEnabled === null ? null : e.observedSalesEnabled ? 1 : 0, e.outcome,
        );
        if (idem) {
          db.prepare("INSERT OR IGNORE INTO operator_claims_idempotency VALUES (?,?,?,?,?)")
            .run(scopeKey, idem.requestId.toLowerCase(), idem.payloadHash.toLowerCase(), JSON.stringify(idem.response), e.timestampMs);
        }
        db.exec("COMMIT");
        return res.changes === 1;
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    }),
    listAudits: (scopeKey, limit = 20) => use((db) =>
      (db.prepare("SELECT * FROM operator_claims_audit WHERE scope_key=? ORDER BY timestamp_ms DESC, audit_id DESC LIMIT ?")
        .all(scopeKey, Math.max(1, Math.min(100, Math.trunc(limit)))) as Array<Record<string, unknown>>).map(mapAudit)),
  };
}
