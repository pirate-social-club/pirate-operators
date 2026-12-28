// Shared persistent TLD registry, chosen-handle queries, indexed-label helpers, and read-only
// claim lookup backed by the claims SQLite/D1 DB.
// Keeps the configured list of TLDs, display order, open/closed claim state, retirement state,
// and holdings-index backfill progress in one durable table (`pirate_v4_tlds`) read by the claim
// server, the DNS updater, and the profile host.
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
  readonly retired: boolean;
  readonly backfilledBlock: bigint | null;
  readonly authorizationJson: string | null;
  readonly zonePolicyJson: string | null;
  readonly specialRulesJson: string | null;
  readonly updatedAtMs: number;
}

export interface SelectedHandleRecord {
  readonly communityId: Hex;
  readonly subjectId: string;
  readonly authorId: Hex | null;
  readonly status: "selected" | "cleared";
  readonly tld: string | null;
  readonly namespaceId: Hex | null;
  readonly label: string | null;
  readonly tokenId: string | null;
  readonly generation: string | null;
  readonly expectedRecordVersion: string | null;
  readonly chosenWallet: Address | null;
  readonly selectionRevision: number;
  readonly chosenAtMs: number;
  readonly updatedAtMs: number;
  readonly sourceRequestId: Hex | null;
}

export interface ActiveSelectedHandleRecord extends SelectedHandleRecord {
  readonly status: "selected";
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly label: string;
  readonly tokenId: string;
  readonly generation: string;
  readonly expectedRecordVersion: string;
  readonly chosenWallet: Address;
}

interface RawTldRow {
  tld: string;
  namespace_id: Hex;
  sort_order: number;
  claims_enabled: number;
  retired: number;
  backfilled_block: string | null;
  authorization_json: string | null;
  zone_policy_json: string | null;
  special_rules_json: string | null;
  updated_at_ms: number;
}

interface RawSelectedHandleRow {
  community_id: string;
  subject_id: string;
  author_id: string | null;
  status: string;
  tld: string | null;
  namespace_id: string | null;
  label: string | null;
  token_id: string | null;
  generation: string | null;
  expected_record_version: string | null;
  chosen_wallet: string | null;
  selection_revision: number;
  chosen_at_ms: number;
  updated_at_ms: number;
  source_request_id: string | null;
}

function mapRow(row: RawTldRow): StoredTldRecord {
  return {
    tld: row.tld,
    namespaceId: row.namespace_id,
    sortOrder: Number(row.sort_order),
    claimsEnabled: Number(row.claims_enabled) === 1,
    retired: Number(row.retired ?? 0) === 1,
    backfilledBlock:
      typeof row.backfilled_block === "string" && /^\d+$/.test(row.backfilled_block)
        ? BigInt(row.backfilled_block)
        : null,
    authorizationJson: row.authorization_json ?? null,
    zonePolicyJson: row.zone_policy_json ?? null,
    specialRulesJson: row.special_rules_json ?? null,
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function mapSelectedHandleRow(row: RawSelectedHandleRow): SelectedHandleRecord {
  const status = row.status === "selected" ? "selected" : "cleared";
  return {
    communityId: row.community_id.toLowerCase() as Hex,
    subjectId: String(row.subject_id),
    authorId:
      typeof row.author_id === "string" && row.author_id.length > 0
        ? (row.author_id.toLowerCase() as Hex)
        : null,
    status,
    tld: row.tld ? String(row.tld).toLowerCase() : null,
    namespaceId: row.namespace_id ? (row.namespace_id.toLowerCase() as Hex) : null,
    label: row.label ? String(row.label).toLowerCase() : null,
    tokenId: row.token_id !== null && row.token_id !== undefined ? String(row.token_id) : null,
    generation: row.generation !== null && row.generation !== undefined ? String(row.generation) : null,
    expectedRecordVersion:
      row.expected_record_version !== null && row.expected_record_version !== undefined
        ? String(row.expected_record_version)
        : null,
    chosenWallet:
      typeof row.chosen_wallet === "string" && row.chosen_wallet.length === 42
        ? getAddress(row.chosen_wallet)
        : null,
    selectionRevision: Number(row.selection_revision),
    chosenAtMs: Number(row.chosen_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    sourceRequestId:
      typeof row.source_request_id === "string" && row.source_request_id.length === 66
        ? (row.source_request_id.toLowerCase() as Hex)
        : null,
  };
}

function isActiveSelected(row: SelectedHandleRecord): row is ActiveSelectedHandleRecord {
  return (
    row.status === "selected" &&
    row.tld !== null &&
    row.namespaceId !== null &&
    row.label !== null &&
    row.tokenId !== null &&
    row.generation !== null &&
    row.expectedRecordVersion !== null &&
    row.chosenWallet !== null
  );
}

/** Verify an existing claims database has all required constraints and tables
 * (including Delivery 2 holdings index, selected handles, and published DNS tables).
 * Existing databases created before schema upgrades refuse to start rather than failing mid-claim. */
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
           'pirate_v4_tlds',
           'pirate_v5_indexed_blocks',
           'pirate_v5_tokens',
           'pirate_v5_selected_handles',
           'pirate_v5_published_dns'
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
  const tldsSql = byName.get("pirate_v4_tlds");
  if (!tldsSql) {
    problems.push("pirate_v4_tlds table missing");
  } else {
    if (!tldsSql.includes("retired")) problems.push("pirate_v4_tlds missing retired column");
    if (!tldsSql.includes("backfilled_block")) problems.push("pirate_v4_tlds missing backfilled_block column");
  }
  if (!byName.has("pirate_v5_indexed_blocks")) problems.push("pirate_v5_indexed_blocks table missing");
  if (!byName.has("pirate_v5_tokens")) problems.push("pirate_v5_tokens table missing");
  if (!byName.has("pirate_v5_selected_handles")) problems.push("pirate_v5_selected_handles table missing");
  if (!byName.has("pirate_v5_published_dns")) problems.push("pirate_v5_published_dns table missing");
  if (problems.length > 0) {
    throw new Error(
      `claims_schema_outdated: existing claims database uses older table constraints (${problems.join("; ")}); migrate the database before starting`,
    );
  }
}

export async function listStoredTlds(
  db: D1Database,
  options: { includeRetired?: boolean } = {},
): Promise<StoredTldRecord[]> {
  const where = options.includeRetired ? "" : "WHERE retired = 0";
  const rows = (
    await db
      .prepare(
        `SELECT tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block,
                authorization_json, zone_policy_json, special_rules_json, updated_at_ms
         FROM pirate_v4_tlds ${where} ORDER BY sort_order ASC, tld ASC`,
      )
      .all<RawTldRow>()
  ).results;
  return rows.map(mapRow);
}

/** Seed a configured TLD into `pirate_v4_tlds` without overwriting existing persisted state
 * (so a closed or retired TLD stays closed or retired across restarts). */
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
         tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block,
         authorization_json, zone_policy_json, special_rules_json, updated_at_ms
       ) VALUES(?,?,?,?,0,NULL,?,?,?,?)`,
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
    retired?: boolean;
    authorizationJson?: string | null;
    zonePolicyJson?: string | null;
    specialRulesJson?: string | null;
    nowMs?: number;
  },
): Promise<void> {
  const normalized = parseTldLabel(input.tld);
  if (!normalized) throw new Error(`invalid_tld: ${input.tld}`);
  const namespaceId = sharedNamespaceIdFor(normalized);
  const retiredParam = input.retired === undefined ? null : input.retired ? 1 : 0;
  await db
    .prepare(
      `INSERT INTO pirate_v4_tlds(
         tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block,
         authorization_json, zone_policy_json, special_rules_json, updated_at_ms
       ) VALUES(?,?,?,?,?,NULL,?,?,?,?)
       ON CONFLICT(tld) DO UPDATE SET
         sort_order = excluded.sort_order,
         claims_enabled = excluded.claims_enabled,
         retired = COALESCE(?, pirate_v4_tlds.retired),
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
      input.retired ? 1 : 0,
      input.authorizationJson ?? null,
      input.zonePolicyJson ?? null,
      input.specialRulesJson ?? null,
      input.nowMs ?? Date.now(),
      retiredParam,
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
    .prepare("UPDATE pirate_v4_tlds SET claims_enabled=?, updated_at_ms=? WHERE tld=? AND retired=0")
    .bind(claimsEnabled ? 1 : 0, nowMs, normalized)
    .run();
  if ((res.meta?.changes ?? 0) === 0) {
    throw new Error(`unknown_or_retired_tld: ${tld}`);
  }
}

/** Permanently retire a community TLD (survives restarts): disables claims, marks retired=1,
 * ends its chosen handles on the profile host, and causes DNS sync to remove managed defaults. */
export async function retireStoredTld(
  db: D1Database,
  tld: string,
  nowMs = Date.now(),
): Promise<void> {
  const normalized = parseTldLabel(tld);
  if (!normalized) throw new Error(`invalid_tld: ${tld}`);
  const res = await db
    .prepare("UPDATE pirate_v4_tlds SET retired=1, claims_enabled=0, updated_at_ms=? WHERE tld=?")
    .bind(nowMs, normalized)
    .run();
  if ((res.meta?.changes ?? 0) === 0) {
    throw new Error(`unknown_tld: ${tld}`);
  }
}

export async function setStoredTldBackfilledBlock(
  db: D1Database,
  tld: string,
  blockNumber: bigint | null,
  nowMs = Date.now(),
): Promise<void> {
  const normalized = parseTldLabel(tld);
  if (!normalized) throw new Error(`invalid_tld: ${tld}`);
  await db
    .prepare("UPDATE pirate_v4_tlds SET backfilled_block=?, updated_at_ms=? WHERE tld=?")
    .bind(blockNumber !== null ? blockNumber.toString() : null, nowMs, normalized)
    .run();
}

/** Query ordered active selected handle candidates for `(tld, label)` on a non-retired community TLD.
 * Ordered earliest-chooser-first (`chosen_at_ms ASC, selection_revision ASC, subject_id ASC`). */
export async function listSelectedHandlesForName(
  db: D1Database,
  tld: string,
  label: string,
): Promise<ActiveSelectedHandleRecord[]> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return [];
  const normalizedLabel = label.trim().toLowerCase();
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const rows = (
    await db
      .prepare(
        `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
         FROM pirate_v5_selected_handles h
         JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
         WHERE t.retired = 0 AND h.status = 'selected' AND h.namespace_id = ? AND h.label = ?
         ORDER BY h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
      )
      .bind(namespaceId, normalizedLabel)
      .all<RawSelectedHandleRow>()
  ).results;
  return rows.map(mapSelectedHandleRow).filter(isActiveSelected);
}

/** Query all active selected handles for one non-retired community TLD, ordered earliest-chooser-first per label. */
export async function listSelectedHandlesForTld(
  db: D1Database,
  tld: string,
): Promise<ActiveSelectedHandleRecord[]> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return [];
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const rows = (
    await db
      .prepare(
        `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
         FROM pirate_v5_selected_handles h
         JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
         WHERE t.retired = 0 AND h.status = 'selected' AND h.namespace_id = ?
         ORDER BY h.label ASC, h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
      )
      .bind(namespaceId)
      .all<RawSelectedHandleRow>()
  ).results;
  return rows.map(mapSelectedHandleRow).filter(isActiveSelected);
}

/** Deterministic fingerprint of selection state for a TLD so DNS sync detects concurrent choice changes during patch. */
export async function readSelectionRevisionDigestForTld(db: D1Database, tld: string): Promise<string> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return "";
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const tldRow = await db
    .prepare("SELECT retired FROM pirate_v4_tlds WHERE lower(namespace_id) = ?")
    .bind(namespaceId)
    .first<{ retired: number }>();
  const rows = (
    await db
      .prepare(
        `SELECT subject_id, status, label, token_id, expected_record_version, chosen_wallet, selection_revision
         FROM pirate_v5_selected_handles
         WHERE namespace_id = ? OR status = 'cleared'
         ORDER BY subject_id ASC`,
      )
      .bind(namespaceId)
      .all<{
        subject_id: string;
        status: string;
        label: string | null;
        token_id: string | null;
        expected_record_version: string | null;
        chosen_wallet: string | null;
        selection_revision: number;
      }>()
  ).results;
  return JSON.stringify({
    retired: tldRow ? Number(tldRow.retired) : -1,
    rows: rows.map((r) => [
      r.subject_id,
      r.status,
      r.label,
      r.token_id,
      r.expected_record_version,
      r.chosen_wallet,
      Number(r.selection_revision),
    ]),
  });
}

/** Query indexed labels for one TLD when the holdings index has caught up through a canonical block. */
export async function readIndexedLabelsForTld(
  db: D1Database,
  tld: string,
): Promise<{ ready: boolean; cursorBlock: bigint | null; labels: string[] }> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return { ready: false, cursorBlock: null, labels: [] };
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const tldRow = await db
    .prepare("SELECT retired, backfilled_block FROM pirate_v4_tlds WHERE lower(namespace_id)=?")
    .bind(namespaceId)
    .first<{ retired: number; backfilled_block: string | null }>();
  const tipRow = await db
    .prepare("SELECT MAX(block_number) AS max_block FROM pirate_v5_indexed_blocks")
    .first<{ max_block: number | null }>();
  if (
    !tldRow ||
    tipRow?.max_block === null ||
    tipRow?.max_block === undefined ||
    !tldRow.backfilled_block ||
    !/^\d+$/.test(tldRow.backfilled_block)
  ) {
    return { ready: false, cursorBlock: null, labels: [] };
  }
  const cursorBlock = BigInt(tipRow.max_block);
  const backfilled = BigInt(tldRow.backfilled_block);
  if (backfilled < cursorBlock) {
    return { ready: false, cursorBlock, labels: [] };
  }
  const rows = (
    await db
      .prepare("SELECT DISTINCT label FROM pirate_v5_tokens WHERE namespace_id = ? ORDER BY label ASC")
      .bind(namespaceId)
      .all<{ label: string }>()
  ).results;
  return {
    ready: true,
    cursorBlock,
    labels: rows.map((r) => String(r.label).toLowerCase()),
  };
}

/** Query explicitly chosen `(label -> lowercase chosen wallet)` for one active TLD.
 * Under Delivery 2, nothing is public before the member explicitly chooses it. */
export async function readHostedOwnersFromClaimsDb(db: D1Database, tld: string): Promise<Map<string, string>> {
  const handles = await listSelectedHandlesForTld(db, tld);
  const out = new Map<string, string>();
  for (const h of handles) {
    if (!out.has(h.label)) {
      out.set(h.label, h.chosenWallet.toLowerCase());
    }
  }
  return out;
}

export interface ReadOnlyClaimsDbHandle {
  listTlds(options?: { includeRetired?: boolean }): StoredTldRecord[];
  readHostedOwners(tld: string): Map<string, string>;
  listSelectedHandlesForName(tld: string, label: string): ActiveSelectedHandleRecord[];
  listSelectedHandlesForTld(tld: string): ActiveSelectedHandleRecord[];
  readSelectionRevisionDigestForTld(tld: string): string;
  readIndexedLabelsForTld(tld: string): { ready: boolean; cursorBlock: bigint | null; labels: string[] };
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
  "pirate_v5_indexed_blocks",
  "pirate_v5_tokens",
  "pirate_v5_selected_handles",
] as const;

/** Open the claims SQLite database read-only for the DNS updater and profile host.
 * Refuses to open a database missing required claims or Delivery 2 tables so callers
 * fail closed loudly instead of mistaking a missing table for an empty TLD list.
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
               'pirate_v4_tlds','pirate_v4_claims','pirate_v4_active_slots','pirate_v4_claim_observations',
               'pirate_v5_indexed_blocks','pirate_v5_tokens','pirate_v5_selected_handles'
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

  const listSelectedHandlesForTldSync = (tld: string): ActiveSelectedHandleRecord[] => {
    const normalizedTld = parseTldLabel(tld);
    if (!normalizedTld) return [];
    const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
    const rows = sqlite
      .prepare(
        `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
         FROM pirate_v5_selected_handles h
         JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
         WHERE t.retired = 0 AND h.status = 'selected' AND h.namespace_id = ?
         ORDER BY h.label ASC, h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
      )
      .all(namespaceId) as unknown as RawSelectedHandleRow[];
    return rows.map((r) => mapSelectedHandleRow(Object.assign({}, r))).filter(isActiveSelected);
  };

  return {
    listTlds(options: { includeRetired?: boolean } = {}): StoredTldRecord[] {
      const where = options.includeRetired ? "" : "WHERE retired = 0";
      const rows = sqlite
        .prepare(
          `SELECT tld, namespace_id, sort_order, claims_enabled, retired, backfilled_block,
                  authorization_json, zone_policy_json, special_rules_json, updated_at_ms
           FROM pirate_v4_tlds ${where} ORDER BY sort_order ASC, tld ASC`,
        )
        .all() as unknown as RawTldRow[];
      return rows.map((r) => mapRow(Object.assign({}, r)));
    },
    listSelectedHandlesForName(tld: string, label: string): ActiveSelectedHandleRecord[] {
      const normalizedTld = parseTldLabel(tld);
      if (!normalizedTld) return [];
      const normalizedLabel = label.trim().toLowerCase();
      const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
      const rows = sqlite
        .prepare(
          `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                  h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                  h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
           FROM pirate_v5_selected_handles h
           JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
           WHERE t.retired = 0 AND h.status = 'selected' AND h.namespace_id = ? AND h.label = ?
           ORDER BY h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
        )
        .all(namespaceId, normalizedLabel) as unknown as RawSelectedHandleRow[];
      return rows.map((r) => mapSelectedHandleRow(Object.assign({}, r))).filter(isActiveSelected);
    },
    listSelectedHandlesForTld: listSelectedHandlesForTldSync,
    readSelectionRevisionDigestForTld(tld: string): string {
      const normalizedTld = parseTldLabel(tld);
      if (!normalizedTld) return "";
      const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
      const tldRow = sqlite
        .prepare("SELECT retired FROM pirate_v4_tlds WHERE lower(namespace_id) = ?")
        .get(namespaceId) as { retired: number } | undefined;
      const rows = sqlite
        .prepare(
          `SELECT subject_id, status, label, token_id, expected_record_version, chosen_wallet, selection_revision
           FROM pirate_v5_selected_handles
           WHERE namespace_id = ? OR status = 'cleared'
           ORDER BY subject_id ASC`,
        )
        .all(namespaceId) as Array<{
        subject_id: string;
        status: string;
        label: string | null;
        token_id: string | null;
        expected_record_version: string | null;
        chosen_wallet: string | null;
        selection_revision: number;
      }>;
      return JSON.stringify({
        retired: tldRow ? Number(tldRow.retired) : -1,
        rows: rows.map((r) => [
          String(r.subject_id),
          String(r.status),
          r.label,
          r.token_id,
          r.expected_record_version,
          r.chosen_wallet,
          Number(r.selection_revision),
        ]),
      });
    },
    readIndexedLabelsForTld(tld: string) {
      const normalizedTld = parseTldLabel(tld);
      if (!normalizedTld) return { ready: false, cursorBlock: null, labels: [] };
      const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
      const tldRow = sqlite
        .prepare("SELECT retired, backfilled_block FROM pirate_v4_tlds WHERE lower(namespace_id)=?")
        .get(namespaceId) as { retired: number; backfilled_block: string | null } | undefined;
      const tipRow = sqlite
        .prepare("SELECT MAX(block_number) AS max_block FROM pirate_v5_indexed_blocks")
        .get() as { max_block: number | null } | undefined;
      if (
        !tldRow ||
        tipRow?.max_block === null ||
        tipRow?.max_block === undefined ||
        !tldRow.backfilled_block ||
        !/^\d+$/.test(tldRow.backfilled_block)
      ) {
        return { ready: false, cursorBlock: null, labels: [] };
      }
      const cursorBlock = BigInt(tipRow.max_block);
      const backfilled = BigInt(tldRow.backfilled_block);
      if (backfilled < cursorBlock) {
        return { ready: false, cursorBlock, labels: [] };
      }
      const rows = sqlite
        .prepare("SELECT DISTINCT label FROM pirate_v5_tokens WHERE namespace_id = ? ORDER BY label ASC")
        .all(namespaceId) as Array<{ label: string }>;
      return {
        ready: true,
        cursorBlock,
        labels: rows.map((r) => String(r.label).toLowerCase()),
      };
    },
    readHostedOwners(tld: string): Map<string, string> {
      const handles = listSelectedHandlesForTldSync(tld);
      const out = new Map<string, string>();
      for (const h of handles) {
        if (!out.has(h.label)) {
          out.set(h.label, h.chosenWallet.toLowerCase());
        }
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
