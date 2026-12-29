// Atomic single-transaction writer for `pirate_v4_tlds.claims_enabled` and
// `operator_claims_audit` in the claims SQLite DB, plus read-only audit lookup.
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";

export interface OperatorClaimsAuditEntry {
  readonly auditId: Hex; readonly actorId: string; readonly actorRole: "community_admin" | "tld_delegate";
  readonly timestampMs: number; readonly communityId: Hex; readonly chainId: number;
  readonly registry: Address; readonly tld: string; readonly namespaceId: Hex; readonly enrollmentEpoch: number;
  readonly beforeClaimsEnabled: boolean; readonly afterClaimsEnabled: boolean;
  readonly observedSalesEnabled: boolean | null; readonly outcome: "completed";
}
export type BeforeCommitResult = { observedSalesEnabled?: boolean | null; notAfterUnixSec?: bigint; nowUnixSec?: () => bigint } | void;
export interface SerializedClaimsWriterPort {
  setClaimsEnabled(input: {
    tld: string; enabled: boolean; expectedEnrollmentEpoch: number; expectedUpdatedAtMs: number;
    notAfterUnixSec?: bigint; nowUnixSec?: () => bigint; beforeCommit?: () => Promise<BeforeCommitResult>;
    scopeKey: string; audit: OperatorClaimsAuditEntry;
  }): Promise<{ ok: true; claimsEnabled: boolean; updatedAtMs: number } | { ok: false; reason: "tld_not_found" | "tld_retired" | "enrollment_changed" | "version_changed" | "authority_lapsed" }>;
}

export const claimsScopeKey = (i: {
  communityId: Hex; chainId: number; registry: Address; deploymentBlock: string; tld: string; namespaceId: Hex; enrollmentEpoch: number;
}): string => [i.communityId.toLowerCase(), i.chainId, i.registry.toLowerCase(), i.deploymentBlock, i.tld.toLowerCase(), i.namespaceId.toLowerCase(), i.enrollmentEpoch].join(":");

export const deriveClaimsAuditId = (scopeKey: string): Hex =>
  `0x${createHash("sha256").update(`pirate.operator-claims-audit/3:${scopeKey}:${randomBytes(16).toString("hex")}`).digest("hex")}`;

const AUDIT_DDL = `
  CREATE TABLE IF NOT EXISTS operator_claims_audit (
    audit_id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, actor_id TEXT NOT NULL, actor_role TEXT NOT NULL,
    timestamp_ms INTEGER NOT NULL, community_id TEXT NOT NULL, chain_id INTEGER NOT NULL, registry TEXT NOT NULL,
    tld TEXT NOT NULL, namespace_id TEXT NOT NULL, enrollment_epoch INTEGER NOT NULL,
    before_claims_enabled INTEGER NOT NULL, after_claims_enabled INTEGER NOT NULL, observed_sales_enabled INTEGER, outcome TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_operator_claims_audit_scope ON operator_claims_audit(scope_key, timestamp_ms DESC, audit_id DESC);
`;
const mapAudit = (r: Record<string, unknown>): OperatorClaimsAuditEntry => ({
  auditId: String(r.audit_id) as Hex, actorId: String(r.actor_id), actorRole: String(r.actor_role) as "community_admin" | "tld_delegate",
  timestampMs: Number(r.timestamp_ms), communityId: String(r.community_id) as Hex, chainId: Number(r.chain_id),
  registry: String(r.registry) as Address, tld: String(r.tld), namespaceId: String(r.namespace_id) as Hex,
  enrollmentEpoch: Number(r.enrollment_epoch), beforeClaimsEnabled: Number(r.before_claims_enabled) === 1,
  afterClaimsEnabled: Number(r.after_claims_enabled) === 1,
  observedSalesEnabled: r.observed_sales_enabled === null ? null : Number(r.observed_sales_enabled) === 1, outcome: "completed",
});

/** Atomically update `pirate_v4_tlds.claims_enabled` and insert the durable audit row in ONE
 * `BEGIN IMMEDIATE` transaction in the claims SQLite DB. Runs `beforeCommit` right before
 * `BEGIN IMMEDIATE`. The claim server runs this inside its serialized queue and updates its
 * in-memory TLD routing cache after commit. */
export async function writeClaimsEnabledWithAudit(
  claimsDbPath: string,
  input: Parameters<SerializedClaimsWriterPort["setClaimsEnabled"]>[0],
  nowMs: () => number = Date.now,
): ReturnType<SerializedClaimsWriterPort["setClaimsEnabled"]> {
  const fresh = await input.beforeCommit?.();
  const notAfter = fresh?.notAfterUnixSec ?? input.notAfterUnixSec;
  const nowUnix = fresh?.nowUnixSec ?? input.nowUnixSec;
  const observedSales = fresh && "observedSalesEnabled" in fresh ? (fresh.observedSalesEnabled ?? null) : input.audit.observedSalesEnabled;
  const db = new DatabaseSync(claimsDbPath);
  try {
    db.exec("PRAGMA busy_timeout=150");
    db.exec(AUDIT_DDL);
    db.exec("BEGIN IMMEDIATE");
    const abort = (reason: "tld_not_found" | "tld_retired" | "enrollment_changed" | "version_changed" | "authority_lapsed") => {
      db.exec("ROLLBACK");
      return { ok: false as const, reason };
    };
    try {
      const row = db.prepare("SELECT retired, enrollment_epoch, updated_at_ms FROM pirate_v4_tlds WHERE tld=?")
        .get(input.tld) as { retired: number; enrollment_epoch: number; updated_at_ms: number } | undefined;
      if (!row) return abort("tld_not_found");
      if (Number(row.retired) !== 0) return abort("tld_retired");
      if (Number(row.enrollment_epoch) !== input.expectedEnrollmentEpoch) return abort("enrollment_changed");
      if (Number(row.updated_at_ms) !== input.expectedUpdatedAtMs) return abort("version_changed");
      if (notAfter !== undefined && nowUnix && notAfter <= nowUnix()) return abort("authority_lapsed");
      const nextMs = Math.max(nowMs(), input.expectedUpdatedAtMs + 1);
      const upd = db.prepare("UPDATE pirate_v4_tlds SET claims_enabled=?, updated_at_ms=? WHERE tld=? AND retired=0 AND enrollment_epoch=? AND updated_at_ms=?")
        .run(input.enabled ? 1 : 0, nextMs, input.tld, input.expectedEnrollmentEpoch, input.expectedUpdatedAtMs);
      if (upd.changes !== 1) return abort("version_changed");
      const a = input.audit;
      db.prepare("INSERT INTO operator_claims_audit VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        a.auditId.toLowerCase(), input.scopeKey, a.actorId, a.actorRole, nextMs, a.communityId.toLowerCase(),
        a.chainId, a.registry, a.tld, a.namespaceId.toLowerCase(), a.enrollmentEpoch,
        a.beforeClaimsEnabled ? 1 : 0, input.enabled ? 1 : 0,
        observedSales === null ? null : observedSales ? 1 : 0, "completed",
      );
      db.exec("COMMIT");
      return { ok: true, claimsEnabled: input.enabled, updatedAtMs: nextMs };
    } catch (err) { try { db.exec("ROLLBACK"); } catch { /* ignore */ } throw err; }
  } finally { db.close(); }
}

/** Read-only query for recent completed transition audits in the claims SQLite DB. */
export function listOperatorClaimsAudits(claimsDbPath: string, scopeKey: string, limit = 20): OperatorClaimsAuditEntry[] {
  const db = new DatabaseSync(claimsDbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operator_claims_audit'").get()) return [];
    return (db.prepare("SELECT * FROM operator_claims_audit WHERE scope_key=? ORDER BY timestamp_ms DESC, audit_id DESC LIMIT ?")
      .all(scopeKey, Math.max(1, Math.min(100, Math.trunc(limit)))) as Array<Record<string, unknown>>).map(mapAudit);
  } finally { db.close(); }
}
