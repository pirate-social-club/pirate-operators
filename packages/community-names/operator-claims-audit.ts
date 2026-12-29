// Dedicated SQLite store for operator `claimsEnabled` transition audits and
// completed-only scoped `requestId` idempotency. Refuses claims or policy DBs.
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";

export interface OperatorClaimsAuditEntry {
  readonly auditId: Hex; readonly requestId: Hex | null; readonly payloadHash: Hex | null;
  readonly expectedVersion: number; readonly actorId: string;
  readonly actorRole: "community_admin" | "tld_delegate"; readonly timestampMs: number;
  readonly communityId: Hex; readonly chainId: number; readonly registry: Address;
  readonly tld: string; readonly namespaceId: Hex; readonly enrollmentEpoch: number;
  readonly beforeClaimsEnabled: boolean; readonly afterClaimsEnabled: boolean;
  readonly observedSalesEnabled: boolean | null; readonly outcome: "pending" | "completed";
}
export interface StoredClaimsIdempotency { readonly payloadHash: Hex; readonly response: Record<string, unknown> }
export interface OperatorClaimsAuditStore {
  getIdempotency(scopeKey: string, requestId: Hex): StoredClaimsIdempotency | undefined;
  recordIdempotency(scopeKey: string, requestId: Hex, payloadHash: Hex, response: Record<string, unknown>, nowMs: number): void;
  reserveAudit(scopeKey: string, entry: OperatorClaimsAuditEntry): void;
  finalizeTransition(scopeKey: string, auditId: Hex, update: { afterClaimsEnabled: boolean; observedSalesEnabled: boolean | null; timestampMs: number }, idempotency?: { requestId: Hex; payloadHash: Hex; response: Record<string, unknown> }): void;
  releasePendingAudit(auditId: Hex): void;
  reconcilePending(scopeKey: string, currentVersion: number, activeAuditIds: ReadonlySet<string>): void;
  listAudits(scopeKey: string, limit?: number): OperatorClaimsAuditEntry[];
}

export const claimsScopeKey = (i: {
  communityId: Hex; chainId: number; registry: Address; deploymentBlock: string; tld: string; namespaceId: Hex; enrollmentEpoch: number;
}): string => [i.communityId.toLowerCase(), i.chainId, i.registry.toLowerCase(), i.deploymentBlock, i.tld.toLowerCase(), i.namespaceId.toLowerCase(), i.enrollmentEpoch].join(":");

export const deriveClaimsAuditId = (scopeKey: string, requestId: Hex | null): Hex =>
  `0x${createHash("sha256").update(`pirate.operator-claims-audit/2:${scopeKey}:${requestId ? requestId.toLowerCase() : randomBytes(16).toString("hex")}`).digest("hex")}`;

const ALLOWED = new Set(["operator_claims_audit", "operator_claims_idempotency"]);
const mapAudit = (r: Record<string, unknown>): OperatorClaimsAuditEntry => ({
  auditId: String(r.audit_id) as Hex, requestId: r.request_id === null ? null : (String(r.request_id) as Hex),
  payloadHash: r.payload_hash === null ? null : (String(r.payload_hash) as Hex), expectedVersion: Number(r.expected_version),
  actorId: String(r.actor_id), actorRole: String(r.actor_role) as "community_admin" | "tld_delegate",
  timestampMs: Number(r.timestamp_ms), communityId: String(r.community_id) as Hex, chainId: Number(r.chain_id),
  registry: String(r.registry) as Address, tld: String(r.tld), namespaceId: String(r.namespace_id) as Hex,
  enrollmentEpoch: Number(r.enrollment_epoch), beforeClaimsEnabled: Number(r.before_claims_enabled) === 1,
  afterClaimsEnabled: Number(r.after_claims_enabled) === 1,
  observedSalesEnabled: r.observed_sales_enabled === null ? null : Number(r.observed_sales_enabled) === 1,
  outcome: String(r.outcome) as "pending" | "completed",
});

export function sqliteOperatorClaimsAuditStore(path: string): OperatorClaimsAuditStore {
  function use<T>(run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=150");
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      if (tables.some((t) => !ALLOWED.has(t.name))) throw new Error("dedicated_claims_audit_store_required");
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_claims_audit (
          audit_id TEXT PRIMARY KEY, request_id TEXT, payload_hash TEXT, expected_version INTEGER NOT NULL, scope_key TEXT NOT NULL,
          actor_id TEXT NOT NULL, actor_role TEXT NOT NULL, timestamp_ms INTEGER NOT NULL, community_id TEXT NOT NULL, chain_id INTEGER NOT NULL,
          registry TEXT NOT NULL, tld TEXT NOT NULL, namespace_id TEXT NOT NULL, enrollment_epoch INTEGER NOT NULL,
          before_claims_enabled INTEGER NOT NULL, after_claims_enabled INTEGER NOT NULL, observed_sales_enabled INTEGER, outcome TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_operator_claims_audit_scope ON operator_claims_audit(scope_key, timestamp_ms DESC, audit_id DESC);
        CREATE TABLE IF NOT EXISTS operator_claims_idempotency (
          scope_key TEXT NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL, response_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL, PRIMARY KEY (scope_key, request_id)
        ) STRICT;
      `);
      return run(db);
    } finally { db.close(); }
  }
  const tx = <T>(run: (db: DatabaseSync) => T): T => use((db) => {
    db.exec("BEGIN IMMEDIATE");
    try { const res = run(db); db.exec("COMMIT"); return res; }
    catch (err) { try { db.exec("ROLLBACK"); } catch { /* ignore */ } throw err; }
  });

  return {
    getIdempotency: (scopeKey, requestId) => use((db) => {
      const row = db.prepare("SELECT payload_hash, response_json FROM operator_claims_idempotency WHERE scope_key=? AND request_id=?")
        .get(scopeKey, requestId.toLowerCase()) as { payload_hash: string; response_json: string } | undefined;
      return row ? { payloadHash: row.payload_hash as Hex, response: JSON.parse(row.response_json) as Record<string, unknown> } : undefined;
    }),
    recordIdempotency: (scopeKey, requestId, payloadHash, response, nowMs) => tx((db) => {
      db.prepare("INSERT OR IGNORE INTO operator_claims_idempotency VALUES (?,?,?,?,?)")
        .run(scopeKey, requestId.toLowerCase(), payloadHash.toLowerCase(), JSON.stringify(response), nowMs);
    }),
    reserveAudit: (scopeKey, e) => tx((db) => {
      db.prepare("INSERT OR IGNORE INTO operator_claims_audit VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        e.auditId.toLowerCase(), e.requestId ? e.requestId.toLowerCase() : null, e.payloadHash ? e.payloadHash.toLowerCase() : null,
        e.expectedVersion, scopeKey, e.actorId, e.actorRole, e.timestampMs, e.communityId.toLowerCase(), e.chainId, e.registry,
        e.tld, e.namespaceId.toLowerCase(), e.enrollmentEpoch, e.beforeClaimsEnabled ? 1 : 0, e.afterClaimsEnabled ? 1 : 0,
        e.observedSalesEnabled === null ? null : e.observedSalesEnabled ? 1 : 0, "pending",
      );
    }),
    finalizeTransition: (scopeKey, auditId, u, idem) => tx((db) => {
      const obs = u.observedSalesEnabled === null ? null : u.observedSalesEnabled ? 1 : 0;
      db.prepare("UPDATE operator_claims_audit SET after_claims_enabled=?, observed_sales_enabled=?, timestamp_ms=?, outcome='completed' WHERE audit_id=?")
        .run(u.afterClaimsEnabled ? 1 : 0, obs, u.timestampMs, auditId.toLowerCase());
      if (idem) db.prepare("INSERT OR IGNORE INTO operator_claims_idempotency VALUES (?,?,?,?,?)").run(scopeKey, idem.requestId.toLowerCase(), idem.payloadHash.toLowerCase(), JSON.stringify(idem.response), u.timestampMs);
    }),
    releasePendingAudit: (auditId) => {
      try { tx((db) => { db.prepare("DELETE FROM operator_claims_audit WHERE audit_id=? AND outcome='pending'").run(auditId.toLowerCase()); }); }
      catch { /* best-effort cleanup */ }
    },
    reconcilePending: (scopeKey, currentVersion, activeAuditIds) => tx((db) => {
      const rows = db.prepare("SELECT * FROM operator_claims_audit WHERE scope_key=? AND outcome='pending'").all(scopeKey) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const id = String(r.audit_id).toLowerCase();
        if (activeAuditIds.has(id)) continue;
        if (currentVersion > Number(r.expected_version)) {
          db.prepare("UPDATE operator_claims_audit SET outcome='completed' WHERE audit_id=?").run(id);
          if (r.request_id !== null && r.payload_hash !== null) {
            const response = {
              claimsEnabled: Number(r.after_claims_enabled) === 1, changed: true, version: currentVersion, enrollmentEpoch: Number(r.enrollment_epoch),
              salesEnabled: r.observed_sales_enabled === null ? null : Number(r.observed_sales_enabled) === 1, existingClaimsPreserved: true, auditId: id,
            };
            db.prepare("INSERT OR IGNORE INTO operator_claims_idempotency VALUES (?,?,?,?,?)").run(scopeKey, String(r.request_id).toLowerCase(), String(r.payload_hash).toLowerCase(), JSON.stringify(response), Number(r.timestamp_ms));
          }
        } else db.prepare("DELETE FROM operator_claims_audit WHERE audit_id=? AND outcome='pending'").run(id);
      }
    }),
    listAudits: (scopeKey, limit = 20) => use((db) =>
      (db.prepare("SELECT * FROM operator_claims_audit WHERE scope_key=? AND outcome='completed' ORDER BY timestamp_ms DESC, audit_id DESC LIMIT ?")
        .all(scopeKey, Math.max(1, Math.min(100, Math.trunc(limit)))) as Array<Record<string, unknown>>).map(mapAudit)),
  };
}
