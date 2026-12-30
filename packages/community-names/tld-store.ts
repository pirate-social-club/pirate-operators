// Shared persistent TLD registry, chosen-handle queries, indexed-label helpers, and read-only
// claim lookup backed by the claims SQLite/D1 DB.
// Keeps the configured list of TLDs, display order, open/closed claim state, retirement state,
// and holdings-index backfill progress in one durable table (`pirate_v4_tlds`) read by the claim
// server, the DNS updater, and the profile host.
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { getAddress, keccak256, stringToHex, type Address, type Hex } from "viem";
import { assertActiveReader, inspectInstallation } from "./restore-hold.ts";
import { parseTldLabel } from "./name-label.ts";
import { sharedNameKeyFor, sharedNamespaceIdFor, sharedTokenIdFor, V4RegistryError } from "./v4-codec.ts";

export function primaryChoiceDecisionDigest(requestId: Hex): Hex {
  return keccak256(stringToHex(`pirate.v5-primary-choice-decision/1:${requestId.toLowerCase()}`));
}

export interface ClaimsDbScopeExpectation {
  readonly communityId?: Hex;
  readonly chainId: number;
  readonly registry: Address;
  readonly deploymentBlock: bigint | string;
}

export interface BoundClaimsDbScope {
  readonly communityId: Hex;
  readonly chainId: number;
  readonly registry: Address;
  readonly deploymentBlock: string;
}

export interface StoredTldRecord {
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly sortOrder: number;
  readonly claimsEnabled: boolean;
  readonly retired: boolean;
  readonly enrollmentEpoch: number;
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
  enrollment_epoch: number;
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
    enrollmentEpoch: Number(row.enrollment_epoch ?? 1),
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
           'pirate_v5_db_scope',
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
    if (!tldsSql.includes("enrollment_epoch")) problems.push("pirate_v4_tlds missing enrollment_epoch column");
    if (!tldsSql.includes("backfilled_block")) problems.push("pirate_v4_tlds missing backfilled_block column");
  }
  if (!byName.has("pirate_v5_db_scope")) problems.push("pirate_v5_db_scope table missing");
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

function checkScopeMatch(
  actual: { community_id?: string; chain_id?: number; registry?: string; deployment_block?: string },
  expected: ClaimsDbScopeExpectation,
  sourceLabel: string,
): void {
  const expectedCommunity = expected.communityId?.toLowerCase();
  const expectedRegistry = getAddress(expected.registry).toLowerCase();
  const expectedDeploy = String(expected.deploymentBlock);
  if (
    (expectedCommunity !== undefined &&
      actual.community_id !== undefined &&
      actual.community_id.toLowerCase() !== expectedCommunity) ||
    (actual.chain_id !== undefined && Number(actual.chain_id) !== expected.chainId) ||
    (actual.registry !== undefined && actual.registry.toLowerCase() !== expectedRegistry) ||
    (actual.deployment_block !== undefined && String(actual.deployment_block) !== expectedDeploy)
  ) {
    throw new V4RegistryError(
      "indexer_scope_mismatch",
      `claims DB (${sourceLabel}) is bound to a different community, chain, registry, or deployment block`,
    );
  }
}

/** Verify an existing D1/SQLite claims DB matches `(communityId?, chainId, registry, deploymentBlock)`
 * across `pirate_v5_db_scope`, `pirate_v5_indexed_blocks`, `pirate_v4_claims`, `pirate_v5_selected_handles`,
 * and `pirate_v4_tlds`. Throws `V4RegistryError("indexer_scope_mismatch")` on any mismatch. */
export async function assertClaimsDbScopeMatches(
  db: D1Database,
  expected: ClaimsDbScopeExpectation,
): Promise<BoundClaimsDbScope | null> {
  const scopeRow = await db
    .prepare("SELECT community_id, chain_id, registry, deployment_block FROM pirate_v5_db_scope WHERE id=1")
    .first<{ community_id: string; chain_id: number; registry: string; deployment_block: string }>();
  if (scopeRow) {
    checkScopeMatch(scopeRow, expected, "pirate_v5_db_scope");
  }
  const blockScopes = (
    await db
      .prepare(
        "SELECT DISTINCT community_id, chain_id, registry, deployment_block FROM pirate_v5_indexed_blocks LIMIT 2",
      )
      .all<{ community_id: string; chain_id: number; registry: string; deployment_block: string }>()
  ).results;
  for (const row of blockScopes) {
    checkScopeMatch(row, expected, "pirate_v5_indexed_blocks");
  }
  if (expected.communityId) {
    const claimCommunities = (
      await db.prepare("SELECT DISTINCT community_id FROM pirate_v4_claims LIMIT 2").all<{ community_id: string }>()
    ).results;
    for (const row of claimCommunities) {
      checkScopeMatch({ community_id: row.community_id }, expected, "pirate_v4_claims");
    }
    const handleCommunities = (
      await db
        .prepare("SELECT DISTINCT community_id FROM pirate_v5_selected_handles LIMIT 2")
        .all<{ community_id: string }>()
    ).results;
    for (const row of handleCommunities) {
      checkScopeMatch({ community_id: row.community_id }, expected, "pirate_v5_selected_handles");
    }
    const tldAuths = (
      await db
        .prepare("SELECT authorization_json FROM pirate_v4_tlds WHERE authorization_json IS NOT NULL")
        .all<{ authorization_json: string }>()
    ).results;
    for (const row of tldAuths) {
      let parsed: { communityId?: unknown } | null = null;
      try {
        parsed = JSON.parse(row.authorization_json) as { communityId?: unknown };
      } catch {
        // Ignore malformed legacy metadata; schema check handles JSON validity.
      }
      if (parsed && typeof parsed.communityId === "string" && parsed.communityId.length === 66) {
        checkScopeMatch({ community_id: parsed.communityId }, expected, "pirate_v4_tlds");
      }
    }
  }
  if (!scopeRow) return null;
  return {
    communityId: scopeRow.community_id.toLowerCase() as Hex,
    chainId: Number(scopeRow.chain_id),
    registry: getAddress(scopeRow.registry),
    deploymentBlock: String(scopeRow.deployment_block),
  };
}

/** Durably bind a writable claims DB to `(communityId, chainId, registry, deploymentBlock)` at startup
 * (inserting `pirate_v5_db_scope` row 1 if absent, or refusing with `indexer_scope_mismatch` on mismatch). */
export async function ensureClaimsDbScopeBound(
  db: D1Database,
  expected: { communityId: Hex; chainId: number; registry: Address; deploymentBlock: bigint | string },
  nowMs = Date.now(),
): Promise<BoundClaimsDbScope> {
  const existing = await assertClaimsDbScopeMatches(db, expected);
  const communityLower = expected.communityId.toLowerCase() as Hex;
  const registryLower = getAddress(expected.registry).toLowerCase();
  const deployStr = String(expected.deploymentBlock);
  if (!existing) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO pirate_v5_db_scope(id, community_id, chain_id, registry, deployment_block, bound_at_ms)
         VALUES(1, ?, ?, ?, ?, ?)`,
      )
      .bind(communityLower, expected.chainId, registryLower, deployStr, nowMs)
      .run();
    const verified = await assertClaimsDbScopeMatches(db, expected);
    if (!verified) {
      throw new V4RegistryError("indexer_scope_mismatch", "failed to bind claims DB scope");
    }
    return verified;
  }
  return existing;
}

export async function listStoredTlds(
  db: D1Database,
  options: { includeRetired?: boolean } = {},
): Promise<StoredTldRecord[]> {
  const where = options.includeRetired ? "" : "WHERE retired = 0";
  const rows = (
    await db
      .prepare(
        `SELECT tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, backfilled_block,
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
         backfilled_block = CASE
           WHEN pirate_v4_tlds.retired = 1 AND COALESCE(?, pirate_v4_tlds.retired) = 0 THEN NULL
           ELSE pirate_v4_tlds.backfilled_block
         END,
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

/** Permanently retire a community TLD (survives restarts): atomically disables claims,
 * marks retired=1, increments `enrollment_epoch`, clears all chosen handles on that TLD,
 * AND cancels all undecided claim-attached primary wishes on that TLD in the same DB
 * transaction so re-adding the TLD later never brings old choices or wishes back. */
export async function retireStoredTld(
  db: D1Database,
  tld: string,
  nowMs = Date.now(),
): Promise<void> {
  const normalized = parseTldLabel(tld);
  if (!normalized) throw new Error(`invalid_tld: ${tld}`);
  const namespaceId = sharedNamespaceIdFor(normalized).toLowerCase();
  const existing = await db
    .prepare("SELECT tld FROM pirate_v4_tlds WHERE tld=?")
    .bind(normalized)
    .first<{ tld: string }>();
  if (!existing) {
    throw new Error(`unknown_tld: ${tld}`);
  }
  const undecidedWishes = (
    await db
      .prepare(
        `SELECT c.request_id
         FROM pirate_v4_claims c
         WHERE lower(c.namespace_id) = ?
           AND c.prepared_json LIKE '%"selectAsPrimary":true%'
           AND NOT EXISTS (
             SELECT 1 FROM pirate_v4_claim_observations o
             WHERE o.request_id = c.request_id
               AND json_extract(o.observation_json, '$.kind') = 'pirate.v5-primary-choice-decision/1'
           )`,
      )
      .bind(namespaceId)
      .all<{ request_id: Hex }>()
  ).results;

  const guardId = `retire:${normalized}:${nowMs}:${Math.random().toString(16).slice(2)}`;
  const cancelledPayload = JSON.stringify({
    kind: "pirate.v5-primary-choice-decision/1",
    decision: "skipped",
    reason: "tld_retired",
    decidedAtMs: nowMs,
  });
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        "UPDATE pirate_v4_tlds SET retired=1, claims_enabled=0, enrollment_epoch = enrollment_epoch + 1, updated_at_ms=? WHERE tld=?",
      )
      .bind(nowMs, normalized),
    db
      .prepare(
        `INSERT INTO pirate_v4_transaction_guards(guard_id, valid)
         SELECT ?, CASE WHEN changes()=1 THEN 1 ELSE 0 END`,
      )
      .bind(guardId),
    db.prepare("DELETE FROM pirate_v4_transaction_guards WHERE guard_id=?").bind(guardId),
    db
      .prepare(
        `UPDATE pirate_v5_selected_handles
         SET status='cleared', tld=NULL, namespace_id=NULL, label=NULL, token_id=NULL,
             generation=NULL, expected_record_version=NULL, chosen_wallet=NULL,
             selection_revision = selection_revision + 1, updated_at_ms = ?, source_request_id = NULL
         WHERE lower(namespace_id) = ? AND status = 'selected'`,
      )
      .bind(nowMs, namespaceId),
  ];
  for (const row of undecidedWishes) {
    const reqLower = row.request_id.toLowerCase() as Hex;
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO pirate_v4_claim_observations(request_id, observation_digest, state, observation_json, created_at_ms)
           VALUES(?, ?, 'pending', ?, ?)`,
        )
        .bind(reqLower, primaryChoiceDecisionDigest(reqLower), cancelledPayload, nowMs),
    );
  }
  await db.batch(stmts);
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
  communityId?: Hex,
): Promise<ActiveSelectedHandleRecord[]> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return [];
  const normalizedLabel = label.trim().toLowerCase();
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const rows = communityId
    ? (
        await db
          .prepare(
            `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                    h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                    h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
             FROM pirate_v5_selected_handles h
             JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
             WHERE t.retired = 0 AND h.status = 'selected' AND h.community_id = ? AND h.namespace_id = ? AND h.label = ?
             ORDER BY h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
          )
          .bind(communityId.toLowerCase(), namespaceId, normalizedLabel)
          .all<RawSelectedHandleRow>()
      ).results
    : (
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
  communityId?: Hex,
): Promise<ActiveSelectedHandleRecord[]> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return [];
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const rows = communityId
    ? (
        await db
          .prepare(
            `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                    h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                    h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
             FROM pirate_v5_selected_handles h
             JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
             WHERE t.retired = 0 AND h.status = 'selected' AND h.community_id = ? AND h.namespace_id = ?
             ORDER BY h.label ASC, h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
          )
          .bind(communityId.toLowerCase(), namespaceId)
          .all<RawSelectedHandleRow>()
      ).results
    : (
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

/** Query indexed labels for one TLD when the holdings index has caught up through a canonical block,
 * returning both the saved block number and saved block hash so DNS verifies the hash against chain. */
export async function readIndexedLabelsForTld(
  db: D1Database,
  tld: string,
): Promise<{ ready: boolean; cursorBlock: bigint | null; cursorBlockHash: Hex | null; labels: string[] }> {
  const normalizedTld = parseTldLabel(tld);
  if (!normalizedTld) return { ready: false, cursorBlock: null, cursorBlockHash: null, labels: [] };
  const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
  const tldRow = await db
    .prepare("SELECT retired, backfilled_block FROM pirate_v4_tlds WHERE lower(namespace_id)=?")
    .bind(namespaceId)
    .first<{ retired: number; backfilled_block: string | null }>();
  const tipRow = await db
    .prepare(
      "SELECT block_number, block_hash FROM pirate_v5_indexed_blocks ORDER BY block_number DESC LIMIT 1",
    )
    .first<{ block_number: number; block_hash: string }>();
  if (
    !tldRow ||
    !tipRow ||
    !tldRow.backfilled_block ||
    !/^\d+$/.test(tldRow.backfilled_block)
  ) {
    return { ready: false, cursorBlock: null, cursorBlockHash: null, labels: [] };
  }
  const cursorBlock = BigInt(tipRow.block_number);
  const cursorBlockHash = tipRow.block_hash.toLowerCase() as Hex;
  const backfilled = BigInt(tldRow.backfilled_block);
  if (backfilled < cursorBlock) {
    return { ready: false, cursorBlock, cursorBlockHash, labels: [] };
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
    cursorBlockHash,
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
  readonly installationSequence?: number;
  assertScopeMatches(expected: ClaimsDbScopeExpectation): BoundClaimsDbScope | null;
  listTlds(options?: { includeRetired?: boolean }): StoredTldRecord[];
  readHostedOwners(tld: string): Map<string, string>;
  listSelectedHandlesForName(tld: string, label: string, communityId?: Hex): ActiveSelectedHandleRecord[];
  listSelectedHandlesForTld(tld: string, communityId?: Hex): ActiveSelectedHandleRecord[];
  readSelectionRevisionDigestForTld(tld: string): string;
  readIndexedLabelsForTld(tld: string): {
    ready: boolean;
    cursorBlock: bigint | null;
    cursorBlockHash: Hex | null;
    labels: string[];
  };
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
  "pirate_v5_db_scope",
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
  let installation: ReturnType<typeof inspectInstallation>;
  try {
    sqlite.exec("PRAGMA busy_timeout = 5000;");
    const existing = new Set<string>(
      (
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
               'pirate_v4_tlds','pirate_v4_claims','pirate_v4_active_slots','pirate_v4_claim_observations',
               'pirate_v5_db_scope','pirate_v5_indexed_blocks','pirate_v5_tokens','pirate_v5_selected_handles'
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
    installation = inspectInstallation(sqlite);
    if (installation && installation.state !== "active") throw new Error("restore_hold");
  } catch (err) {
    sqlite.close();
    throw err;
  }
  const requireActive = () => assertActiveReader(sqlite, installation?.generation);
  let closed = false;

  const listSelectedHandlesForTldSync = (tld: string, communityId?: Hex): ActiveSelectedHandleRecord[] => {
    requireActive();
    const normalizedTld = parseTldLabel(tld);
    if (!normalizedTld) return [];
    const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
    const rows = (
      communityId
        ? sqlite
            .prepare(
              `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                      h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                      h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
               FROM pirate_v5_selected_handles h
               JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
               WHERE t.retired = 0 AND h.status = 'selected' AND h.community_id = ? AND h.namespace_id = ?
               ORDER BY h.label ASC, h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
            )
            .all(communityId.toLowerCase(), namespaceId)
        : sqlite
            .prepare(
              `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                      h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                      h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
               FROM pirate_v5_selected_handles h
               JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
               WHERE t.retired = 0 AND h.status = 'selected' AND h.namespace_id = ?
               ORDER BY h.label ASC, h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
            )
            .all(namespaceId)
    ) as unknown as RawSelectedHandleRow[];
    return rows.map((r) => mapSelectedHandleRow(Object.assign({}, r))).filter(isActiveSelected);
  };

  return {
    installationSequence: installation?.sequence,
    assertScopeMatches(expected: ClaimsDbScopeExpectation): BoundClaimsDbScope | null {
      requireActive();
      const scopeRow = sqlite
        .prepare("SELECT community_id, chain_id, registry, deployment_block FROM pirate_v5_db_scope WHERE id=1")
        .get() as { community_id: string; chain_id: number; registry: string; deployment_block: string } | undefined;
      if (scopeRow) {
        checkScopeMatch(scopeRow, expected, "pirate_v5_db_scope");
      }
      const blockScopes = sqlite
        .prepare(
          "SELECT DISTINCT community_id, chain_id, registry, deployment_block FROM pirate_v5_indexed_blocks LIMIT 2",
        )
        .all() as Array<{ community_id: string; chain_id: number; registry: string; deployment_block: string }>;
      for (const row of blockScopes) {
        checkScopeMatch(row, expected, "pirate_v5_indexed_blocks");
      }
      if (expected.communityId) {
        const claimCommunities = sqlite
          .prepare("SELECT DISTINCT community_id FROM pirate_v4_claims LIMIT 2")
          .all() as Array<{ community_id: string }>;
        for (const row of claimCommunities) {
          checkScopeMatch({ community_id: row.community_id }, expected, "pirate_v4_claims");
        }
        const handleCommunities = sqlite
          .prepare("SELECT DISTINCT community_id FROM pirate_v5_selected_handles LIMIT 2")
          .all() as Array<{ community_id: string }>;
        for (const row of handleCommunities) {
          checkScopeMatch({ community_id: row.community_id }, expected, "pirate_v5_selected_handles");
        }
        const tldAuths = sqlite
          .prepare("SELECT authorization_json FROM pirate_v4_tlds WHERE authorization_json IS NOT NULL")
          .all() as Array<{ authorization_json: string }>;
        for (const row of tldAuths) {
          let parsed: { communityId?: unknown } | null = null;
          try {
            parsed = JSON.parse(row.authorization_json) as { communityId?: unknown };
          } catch {}
          if (parsed && typeof parsed.communityId === "string" && parsed.communityId.length === 66) {
            checkScopeMatch({ community_id: parsed.communityId }, expected, "pirate_v4_tlds");
          }
        }
      }
      if (!scopeRow) return null;
      return {
        communityId: scopeRow.community_id.toLowerCase() as Hex,
        chainId: Number(scopeRow.chain_id),
        registry: getAddress(scopeRow.registry),
        deploymentBlock: String(scopeRow.deployment_block),
      };
    },
    listTlds(options: { includeRetired?: boolean } = {}): StoredTldRecord[] {
      requireActive();
      const where = options.includeRetired ? "" : "WHERE retired = 0";
      const rows = sqlite
        .prepare(
          `SELECT tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, backfilled_block,
                  authorization_json, zone_policy_json, special_rules_json, updated_at_ms
           FROM pirate_v4_tlds ${where} ORDER BY sort_order ASC, tld ASC`,
        )
        .all() as unknown as RawTldRow[];
      return rows.map((r) => mapRow(Object.assign({}, r)));
    },
    listSelectedHandlesForName(tld: string, label: string, communityId?: Hex): ActiveSelectedHandleRecord[] {
      requireActive();
      const normalizedTld = parseTldLabel(tld);
      if (!normalizedTld) return [];
      const normalizedLabel = label.trim().toLowerCase();
      const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
      const rows = (
        communityId
          ? sqlite
              .prepare(
                `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                        h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                        h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
                 FROM pirate_v5_selected_handles h
                 JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
                 WHERE t.retired = 0 AND h.status = 'selected' AND h.community_id = ? AND h.namespace_id = ? AND h.label = ?
                 ORDER BY h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
              )
              .all(communityId.toLowerCase(), namespaceId, normalizedLabel)
          : sqlite
              .prepare(
                `SELECT h.community_id, h.subject_id, h.author_id, h.status, h.tld, h.namespace_id,
                        h.label, h.token_id, h.generation, h.expected_record_version, h.chosen_wallet,
                        h.selection_revision, h.chosen_at_ms, h.updated_at_ms, h.source_request_id
                 FROM pirate_v5_selected_handles h
                 JOIN pirate_v4_tlds t ON lower(t.namespace_id) = h.namespace_id
                 WHERE t.retired = 0 AND h.status = 'selected' AND h.namespace_id = ? AND h.label = ?
                 ORDER BY h.chosen_at_ms ASC, h.selection_revision ASC, h.subject_id ASC`,
              )
              .all(namespaceId, normalizedLabel)
      ) as unknown as RawSelectedHandleRow[];
      return rows.map((r) => mapSelectedHandleRow(Object.assign({}, r))).filter(isActiveSelected);
    },
    listSelectedHandlesForTld: listSelectedHandlesForTldSync,
    readSelectionRevisionDigestForTld(tld: string): string {
      requireActive();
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
      requireActive();
      const normalizedTld = parseTldLabel(tld);
      if (!normalizedTld) return { ready: false, cursorBlock: null, cursorBlockHash: null, labels: [] };
      const namespaceId = sharedNamespaceIdFor(normalizedTld).toLowerCase();
      const tldRow = sqlite
        .prepare("SELECT retired, backfilled_block FROM pirate_v4_tlds WHERE lower(namespace_id)=?")
        .get(namespaceId) as { retired: number; backfilled_block: string | null } | undefined;
      const tipRow = sqlite
        .prepare("SELECT block_number, block_hash FROM pirate_v5_indexed_blocks ORDER BY block_number DESC LIMIT 1")
        .get() as { block_number: number; block_hash: string } | undefined;
      if (
        !tldRow ||
        !tipRow ||
        !tldRow.backfilled_block ||
        !/^\d+$/.test(tldRow.backfilled_block)
      ) {
        return { ready: false, cursorBlock: null, cursorBlockHash: null, labels: [] };
      }
      const cursorBlock = BigInt(tipRow.block_number);
      const cursorBlockHash = tipRow.block_hash.toLowerCase() as Hex;
      const backfilled = BigInt(tldRow.backfilled_block);
      if (backfilled < cursorBlock) {
        return { ready: false, cursorBlock, cursorBlockHash, labels: [] };
      }
      const rows = sqlite
        .prepare("SELECT DISTINCT label FROM pirate_v5_tokens WHERE namespace_id = ? ORDER BY label ASC")
        .all(namespaceId) as Array<{ label: string }>;
      return {
        ready: true,
        cursorBlock,
        cursorBlockHash,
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
      requireActive();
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

// Only for planning emergency pauses. Never expose a general claims handle,
// authorization, choice, DNS data or refresh capability from a held installation.
export function readPauseOnlyTlds(path: string, expected: ClaimsDbScopeExpectation & { communityId: Hex }): string[] {
  const sqlite = new DatabaseSync(path, { readOnly: true });
  try {
    sqlite.exec("BEGIN");
    if (inspectInstallation(sqlite)?.state !== "held") throw new Error("held_installation_required");
    const scope = sqlite.prepare("SELECT * FROM pirate_v5_db_scope WHERE id=1").get();
    if (!scope) throw new Error("claims_scope_unbound");
    checkScopeMatch(scope, expected, "pirate_v5_db_scope");
    return sqlite.prepare("SELECT tld, namespace_id FROM pirate_v4_tlds WHERE retired=0 ORDER BY sort_order,tld")
      .all().map(row => {
        const tld = String(row.tld);
        if (row.namespace_id !== sharedNamespaceIdFor(tld)) throw new Error("invalid_pause_namespace");
        return tld;
      });
  } finally { sqlite.close(); }
}
