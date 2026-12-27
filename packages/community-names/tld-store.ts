// Shared persistent TLD registry and read-only claim lookup backed by the claims SQLite/D1 DB.
// Keeps the configured list of TLDs, their display order, and open/closed claim state in one
// durable table (`pirate_v4_tlds`) read by the claim server, the DNS updater, and the profile host.
// Also enforces schema compatibility on startup so older SQLite tables fail closed loudly.
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { getAddress, type Address, type Hex } from "viem";
import { parseTldLabel } from "./name-label.ts";
import { sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor } from "./v4-codec.ts";

export interface StoredTldRecord {
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly sortOrder: number;
  readonly claimsEnabled: boolean;
  readonly authorizationJson: string | null;
  readonly zonePolicyJson: string | null;
  readonly specialRulesJson: string | null;
  readonly updatedAtMs: number;
}

interface RawTldRow {
  tld: string;
  namespace_id: Hex;
  sort_order: number;
  claims_enabled: number;
  authorization_json: string | null;
  zone_policy_json: string | null;
  special_rules_json: string | null;
  updated_at_ms: number;
}

function mapRow(row: RawTldRow): StoredTldRecord {
  return {
    tld: row.tld,
    namespaceId: row.namespace_id,
    sortOrder: Number(row.sort_order),
    claimsEnabled: Number(row.claims_enabled) === 1,
    authorizationJson: row.authorization_json ?? null,
    zonePolicyJson: row.zone_policy_json ?? null,
    specialRulesJson: row.special_rules_json ?? null,
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/** Verify an existing claims database has the required updated CHECK constraints and `pirate_v4_tlds` table.
 * Existing databases created before the multi-TLD / policy-revision / emoji-length schema changes retain
 * older CHECK constraints in SQLite; refuse to start rather than failing mid-claim later. */
export async function assertClaimsSchemaUpToDate(db: D1Database): Promise<void> {
  const rows = (
    await db
      .prepare(
        `SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN (
           'pirate_v4_claims',
           'pirate_v4_active_slots',
           'pirate_v4_slot_releases',
           'pirate_v4_nonce_releases',
           'pirate_v4_account_claim_releases',
           'pirate_v4_tlds'
         )`,
      )
      .all<{ name: string; sql: string | null }>()
  ).results;

  const byName = new Map<string, string>();
  for (const r of rows) {
    if (typeof r.sql === "string") byName.set(r.name, r.sql);
  }

  const problems: string[] = [];
  const acctRelSql = byName.get("pirate_v4_account_claim_releases");
  if (!acctRelSql || !acctRelSql.includes("released_generation") || !acctRelSql.includes("policy_revision_superseded")) {
    problems.push("pirate_v4_account_claim_releases missing released_generation/policy_revision_superseded CHECK");
  }
  const slotRelSql = byName.get("pirate_v4_slot_releases");
  if (!slotRelSql || !slotRelSql.includes("policy_revision_superseded")) {
    problems.push("pirate_v4_slot_releases missing policy_revision_superseded CHECK");
  }
  const nonceRelSql = byName.get("pirate_v4_nonce_releases");
  if (!nonceRelSql || !nonceRelSql.includes("policy_revision_superseded")) {
    problems.push("pirate_v4_nonce_releases missing policy_revision_superseded CHECK");
  }
  const claimsSql = byName.get("pirate_v4_claims");
  if (!claimsSql || claimsSql.includes("BETWEEN 8 AND 63")) {
    problems.push("pirate_v4_claims still restricts label length to BETWEEN 8 AND 63");
  }
  if (!claimsSql || !claimsSql.includes("author_id")) {
    problems.push("pirate_v4_claims missing author_id column");
  }
  const slotsSql = byName.get("pirate_v4_active_slots");
  if (!slotsSql || slotsSql.includes("BETWEEN 8 AND 63")) {
    problems.push("pirate_v4_active_slots still restricts label length to BETWEEN 8 AND 63");
  }
  if (!byName.has("pirate_v4_tlds")) {
    problems.push("pirate_v4_tlds table missing");
  }
  if (problems.length > 0) {
    throw new Error(
      `claims_schema_outdated: existing claims database uses older table constraints (${problems.join("; ")}); migrate the database before starting`,
    );
  }
}

export async function listStoredTlds(db: D1Database): Promise<StoredTldRecord[]> {
  const rows = (
    await db
      .prepare(
        `SELECT tld, namespace_id, sort_order, claims_enabled, authorization_json, zone_policy_json, special_rules_json, updated_at_ms
         FROM pirate_v4_tlds ORDER BY sort_order ASC, tld ASC`,
      )
      .all<RawTldRow>()
  ).results;
  return rows.map(mapRow);
}

/** Seed a configured TLD into `pirate_v4_tlds` without overwriting existing persisted state (so a closed TLD stays closed across restarts). */
export async function seedStoredTld(
  db: D1Database,
  input: {
    tld: string;
    sortOrder: number;
    claimsEnabled: boolean;
    authorizationJson?: string | null;
    zonePolicyJson?: string | null;
    specialRulesJson?: string | null;
    nowMs?: number;
  },
): Promise<void> {
  const normalized = parseTldLabel(input.tld);
  if (!normalized) throw new Error(`invalid_tld: ${input.tld}`);
  const namespaceId = sharedNamespaceIdFor(normalized);
  await db
    .prepare(
      `INSERT OR IGNORE INTO pirate_v4_tlds(
         tld, namespace_id, sort_order, claims_enabled, authorization_json, zone_policy_json, special_rules_json, updated_at_ms
       ) VALUES(?,?,?,?,?,?,?,?)`,
    )
    .bind(
      normalized,
      namespaceId,
      input.sortOrder,
      input.claimsEnabled ? 1 : 0,
      input.authorizationJson ?? null,
      input.zonePolicyJson ?? null,
      input.specialRulesJson ?? null,
      input.nowMs ?? Date.now(),
    )
    .run();
}

export async function upsertStoredTld(
  db: D1Database,
  input: {
    tld: string;
    sortOrder: number;
    claimsEnabled: boolean;
    authorizationJson?: string | null;
    zonePolicyJson?: string | null;
    specialRulesJson?: string | null;
    nowMs?: number;
  },
): Promise<void> {
  const normalized = parseTldLabel(input.tld);
  if (!normalized) throw new Error(`invalid_tld: ${input.tld}`);
  const namespaceId = sharedNamespaceIdFor(normalized);
  await db
    .prepare(
      `INSERT INTO pirate_v4_tlds(
         tld, namespace_id, sort_order, claims_enabled, authorization_json, zone_policy_json, special_rules_json, updated_at_ms
       ) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(tld) DO UPDATE SET
         sort_order = excluded.sort_order,
         claims_enabled = excluded.claims_enabled,
         authorization_json = COALESCE(excluded.authorization_json, pirate_v4_tlds.authorization_json),
         zone_policy_json = COALESCE(excluded.zone_policy_json, pirate_v4_tlds.zone_policy_json),
         special_rules_json = COALESCE(excluded.special_rules_json, pirate_v4_tlds.special_rules_json),
         updated_at_ms = excluded.updated_at_ms`,
    )
    .bind(
      normalized,
      namespaceId,
      input.sortOrder,
      input.claimsEnabled ? 1 : 0,
      input.authorizationJson ?? null,
      input.zonePolicyJson ?? null,
      input.specialRulesJson ?? null,
      input.nowMs ?? Date.now(),
    )
    .run();
}

export async function setStoredTldClaimsEnabled(
  db: D1Database,
  tld: string,
  claimsEnabled: boolean,
  nowMs = Date.now(),
): Promise<void> {
  const normalized = parseTldLabel(tld);
  if (!normalized) throw new Error(`invalid_tld: ${tld}`);
  const res = await db
    .prepare("UPDATE pirate_v4_tlds SET claims_enabled=?, updated_at_ms=? WHERE tld=?")
    .bind(claimsEnabled ? 1 : 0, nowMs, normalized)
    .run();
  if ((res.meta?.changes ?? 0) === 0) {
    throw new Error(`unknown_tld: ${tld}`);
  }
}

/** Query active consumed app-claimed `(label -> lowercase recipient wallet)` for one TLD. */
export async function readHostedOwnersFromClaimsDb(db: D1Database, tld: string): Promise<Map<string, string>> {
  const normalized = parseTldLabel(tld);
  if (!normalized) return new Map();
  const namespaceId = sharedNamespaceIdFor(normalized);
  const rows = (
    await db
      .prepare(
        `SELECT s.label, c.recipient
         FROM pirate_v4_active_slots s
         JOIN pirate_v4_claims c ON c.request_id = s.request_id
         JOIN pirate_v4_claim_observations o ON o.request_id = c.request_id AND o.state = 'consumed'
         WHERE s.namespace_id = ?`,
      )
      .bind(namespaceId)
      .all<{ label: string; recipient: string }>()
  ).results;
  const out = new Map<string, string>();
  for (const r of rows) {
    out.set(r.label.toLowerCase(), r.recipient.toLowerCase());
  }
  return out;
}

export interface ReadOnlyClaimsDbHandle {
  listTlds(): StoredTldRecord[];
  readHostedOwners(tld: string): Map<string, string>;
  findClaimedName(tld: string, label: string): {
    tld: string;
    label: string;
    subjectId: string;
    authorId: string | null;
    claimedWallet: Address;
    tokenId: string;
  } | null;
  close(): void;
}

const REQUIRED_READONLY_TABLES = [
  "pirate_v4_tlds",
  "pirate_v4_claims",
  "pirate_v4_active_slots",
  "pirate_v4_claim_observations",
] as const;

/** Open the claims SQLite database read-only for the DNS updater and profile host.
 * Refuses to open a database missing required claims tables (including `pirate_v4_tlds`)
 * so callers fail closed loudly instead of mistaking a missing table for an empty TLD list.
 * Compatible with unprivileged separate Unix users (no write permission on file or dir)
 * because the claim server uses rollback-journal (`DELETE`) mode rather than WAL `-shm`. */
export function openReadOnlyClaimsDb(sqlitePath: string): ReadOnlyClaimsDbHandle {
  const trimmed = sqlitePath.trim();
  if (!trimmed) throw new Error("invalid_config: claimsDbPath must be non-empty");
  const sqlite = new DatabaseSync(trimmed, { readOnly: true });
  try {
    sqlite.exec("PRAGMA busy_timeout = 5000;");
    const existing = new Set<string>(
      (
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
               'pirate_v4_tlds','pirate_v4_claims','pirate_v4_active_slots','pirate_v4_claim_observations'
             )`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => String(r.name)),
    );
    const missing = REQUIRED_READONLY_TABLES.filter((t) => !existing.has(t));
    if (missing.length > 0) {
      throw new Error(
        `claims_schema_missing_tables: ${trimmed} is missing required tables (${missing.join(", ")})`,
      );
    }
  } catch (err) {
    sqlite.close();
    throw err;
  }
  let closed = false;

  return {
    listTlds(): StoredTldRecord[] {
      const rows = sqlite
        .prepare(
          `SELECT tld, namespace_id, sort_order, claims_enabled, authorization_json, zone_policy_json, special_rules_json, updated_at_ms
           FROM pirate_v4_tlds ORDER BY sort_order ASC, tld ASC`,
        )
        .all() as unknown as RawTldRow[];
      return rows.map((r) => mapRow(Object.assign({}, r)));
    },
    readHostedOwners(tld: string): Map<string, string> {
      const normalized = parseTldLabel(tld);
      if (!normalized) return new Map();
      const namespaceId = sharedNamespaceIdFor(normalized);
      const rows = sqlite
        .prepare(
          `SELECT s.label, c.recipient
           FROM pirate_v4_active_slots s
           JOIN pirate_v4_claims c ON c.request_id = s.request_id
           JOIN pirate_v4_claim_observations o ON o.request_id = c.request_id AND o.state = 'consumed'
           WHERE s.namespace_id = ?`,
        )
        .all(namespaceId) as Array<{ label: string; recipient: string }>;
      const out = new Map<string, string>();
      for (const r of rows) {
        out.set(String(r.label).toLowerCase(), String(r.recipient).toLowerCase());
      }
      return out;
    },
    findClaimedName(tld: string, label: string) {
      const normalizedTld = parseTldLabel(tld);
      if (!normalizedTld) return null;
      const normalizedLabel = label.trim().toLowerCase();
      const namespaceId = sharedNamespaceIdFor(normalizedTld);
      const row = sqlite
        .prepare(
          `SELECT c.subject_id, c.author_id, c.recipient, c.generation, o.state
           FROM pirate_v4_active_slots s
           JOIN pirate_v4_claims c ON c.request_id = s.request_id
           LEFT JOIN pirate_v4_claim_observations o ON o.request_id = c.request_id AND o.state = 'consumed'
           WHERE s.namespace_id = ? AND s.label = ?
           LIMIT 1`,
        )
        .get(namespaceId, normalizedLabel) as
        | { subject_id: string; author_id: string | null; recipient: string; generation: string; state: string | null }
        | undefined;
      if (!row || row.state !== "consumed") return null;
      const tokenId = sharedTokenIdFor(
        sharedNameKeyFor(namespaceId, normalizedLabel),
        BigInt(row.generation),
      ).toString();
      return {
        tld: normalizedTld,
        label: normalizedLabel,
        subjectId: String(row.subject_id),
        authorId: typeof row.author_id === "string" && row.author_id.length > 0 ? row.author_id.toLowerCase() : null,
        claimedWallet: getAddress(String(row.recipient)),
        tokenId,
      };
    },
    close() {
      if (!closed) {
        closed = true;
        sqlite.close();
      }
    },
  };
}
