// Separate SQLite migration for the claim server. No transition is available
// to an online writer. A future offline migration must replace the state guards
// transactionally while every reader and writer is stopped.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import type { BoundClaimsDbScope } from "./tld-store.ts";

const version = 3;
const state = "pirate_v5_installation_state";
const retired = "pirate_v5_retired_budgets";
const scope = "pirate_v5_db_scope";
const publicationTables = ["pirate_v5_publication_wallets", "pirate_v5_publication_revisions", "pirate_v5_primary_quotes"];
const publicationObjects = [...publicationTables, "pirate_v5_primary_quotes_subject_idx"];
const tables = [
  "pirate_v4_claims", "pirate_v4_active_slots", "pirate_v4_slot_releases", "pirate_v4_claim_artifacts",
  "pirate_v4_active_nonces", "pirate_v4_nonce_releases", "pirate_v4_claim_observations", "pirate_v4_claim_budgets",
  "pirate_v4_transaction_guards", "pirate_v4_subject_claims", "pirate_v4_recipient_claims",
  "pirate_v4_account_claim_releases", "pirate_v4_tlds", "pirate_v5_indexed_blocks", "pirate_v5_tokens",
  "pirate_v5_selected_handles", "pirate_v5_published_dns",
];

const generationValid = `length(generation_id)=66 AND substr(generation_id,1,2)='0x'
  AND substr(generation_id,3) NOT GLOB '*[^0-9a-f]*' AND generation_id<>'0x'||lower(hex(zeroblob(32)))`;

// Use the same positive predicate for dispatch and SQLite. An empty state
// or scope must never pass through SQL's three-valued comparison rules.
const readState = `SELECT generation_id, generation_seq, hold_state FROM ${state} i
  JOIN ${scope} s USING(id,community_id,chain_id,registry,deployment_block)
  WHERE i.id=1 AND generation_seq BETWEEN 1 AND 9007199254740991 AND ${generationValid}`;
const active = readState + " AND hold_state='active'";

const rowidTable = `CREATE TABLE ${retired} (
    bucket TEXT PRIMARY KEY CHECK(length(bucket)=66 AND substr(bucket,1,2)='0x' AND substr(bucket,3) NOT GLOB '*[^0-9a-f]*'),
    generation_id TEXT NOT NULL CHECK(${generationValid})
  ) STRICT`;
// The bucket must be the only conflict key, including on connections with
// recursive triggers disabled. REPLACE must never evict a different bucket.
const retirementTable = rowidTable + ", WITHOUT ROWID";

const migration = [
  `CREATE TABLE ${state} (
    id INTEGER PRIMARY KEY CHECK(id=1),
    generation_seq INTEGER NOT NULL CHECK(generation_seq BETWEEN 1 AND 9007199254740991),
    generation_id TEXT NOT NULL CHECK(${generationValid}),
    hold_state TEXT NOT NULL CHECK(hold_state IN ('active','installing','held')),
    community_id TEXT NOT NULL, chain_id INTEGER NOT NULL, registry TEXT NOT NULL, deployment_block TEXT NOT NULL
  ) STRICT`,
  retirementTable,
];

function trigger(name: string, table: string, action: string, when = "", error = "restore_hold") {
  return `CREATE TRIGGER pirate_hold_${name} BEFORE ${action} ON ${table}${when ? " WHEN " + when : ""}
    BEGIN SELECT RAISE(ABORT,'${error}'); END`;
}

const publicationGuards: string[] = [];
// INSERT OR REPLACE can bypass delete triggers. Seal inserts as well.
for (const action of ["insert", "update", "delete"]) {
  for (const table of publicationTables) {
    publicationGuards.push(trigger(table + "_" + action, table, action, `NOT EXISTS (${active})`));
  }
  migration.push(trigger("state_" + action, state, action));
  for (const table of tables) migration.push(trigger(table + "_" + action, table, action, `NOT EXISTS (${active})`));
}
const retirementGuards = [
  trigger("retired_update", retired, "update", "", "budget_retired"),
  trigger("retired_delete", retired, "delete", "", "budget_retired"),
  trigger("retired_insert", retired, "insert", `EXISTS (SELECT 1 FROM ${retired} WHERE bucket=NEW.bucket)`, "budget_retired"),
];
migration.push(trigger("scope_insert", scope, "insert"), ...retirementGuards);
for (const action of ["insert", "update"]) {
  migration.push(trigger("budget_" + action, "pirate_v4_claim_budgets", action,
    `EXISTS (SELECT 1 FROM ${retired} WHERE bucket=lower(NEW.bucket))`, "budget_retired"));
}

type SchemaRow = { name: string; tbl_name: string; sql: string };
const inventory = "SELECT name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'";

function installationVersion(rows: SchemaRow[], marker: unknown) {
  if (marker !== 0 && marker !== 1 && marker !== 2 && marker !== version) throw new Error("installation_incomplete");
  // Older releases either have no publication schema or the entire unguarded
  // set. Never infer an empty history from a missing table, index or guard.
  const objects = rows.filter(r => publicationObjects.includes(r.name.toLowerCase()));
  const hasPublication = objects.length > 0;
  if ((hasPublication || marker === version) && !publicationObjects.every(name => objects.some(r => r.name === name))) {
    throw new Error("installation_incomplete");
  }
  const required = marker === 0 ? [] : migration.map(sql => marker === 1 && sql === retirementTable ? rowidTable : sql);
  if (marker === version) required.push(...publicationGuards);
  const installed = rows.filter(r => {
    const name = r.name.toLowerCase();
    return name === state || name === retired || name.startsWith("pirate_hold_") ||
      (publicationTables.includes(r.tbl_name.toLowerCase()) && !publicationObjects.includes(name));
  });
  const definitions = new Set(installed.map(r => r.sql));
  if (installed.length !== required.length || required.some(sql => !definitions.has(sql))) {
    throw new Error("installation_incomplete");
  }
  return { marker, hasPublication };
}

// SQLite omits leading comments, IF NOT EXISTS and the final terminator
// from stored definitions. Reuse the shipped DDL for both checks and upgrades.
function publicationMigration(rows: SchemaRow[], baseSchema: string[], hasPublication: boolean) {
  const definitions = new Set(rows.map(r => r.sql));
  const setup: string[] = [];
  for (const statement of baseSchema) {
    const sql = statement.replace(/^(?:--[^\n]*\n)*/, "").replace(" IF NOT EXISTS ", " ").replace(/;$/, "");
    if (sql.startsWith("INSERT OR IGNORE INTO pirate_v5_publication_revisions(")) {
      setup.push(statement);
      continue;
    }
    const name = /^CREATE (?:TABLE|INDEX) (\w+)/.exec(sql)?.[1];
    if (name && publicationObjects.includes(name) && !hasPublication) {
      setup.push(sql);
    } else if (!definitions.has(sql)) {
      throw new Error("claims_schema_outdated: installation_incomplete");
    }
  }
  return setup;
}

// A counter may be initialized once on upgrade. After that, losing either
// side of a wallet snapshot is damage, even when the tables are intact.
function invalidPublication(current: boolean) {
  return `SELECT 1 FROM pirate_v5_publication_wallets w
      LEFT JOIN pirate_v5_publication_revisions r USING(community_id,subject_id)
      WHERE w.community_id IS NOT (SELECT community_id FROM ${scope} WHERE id=1)
        ${current ? "OR r.extra_revision IS NULL" : ""}
        OR EXISTS (SELECT 1 FROM json_each(w.wallets_json)
          WHERE type <> 'text' OR length(value)<>42 OR substr(value,1,2)<>'0x'
            OR substr(value,3) GLOB '*[^0-9a-f]*' OR value='0x'||lower(hex(zeroblob(20))))
    UNION ALL SELECT 1 FROM pirate_v5_publication_revisions r
      LEFT JOIN pirate_v5_publication_wallets w USING(community_id,subject_id)
      WHERE w.subject_id IS NULL OR typeof(r.extra_revision)<>'integer'
        OR r.extra_revision NOT BETWEEN 0 AND 9007199254740991
    UNION ALL SELECT 1 FROM pirate_v5_primary_quotes
      WHERE community_id IS NOT (SELECT community_id FROM ${scope} WHERE id=1)
        OR typeof(attempts)<>'integer' OR attempts<0 OR withdrawn NOT IN (0,1)
    LIMIT 1`;
}

export function inspectInstallation(sqlite: DatabaseSync) {
  const rows = sqlite.prepare(inventory).all() as SchemaRow[];
  const { marker, hasPublication } = installationVersion(rows, sqlite.prepare("PRAGMA user_version").get()?.user_version);
  if (hasPublication && sqlite.prepare(invalidPublication(marker === version)).get()) throw new Error("installation_invalid");
  if (!marker) return null;
  const row = sqlite.prepare(readState).get();
  if (!row || !["active", "held", "installing"].includes(String(row.hold_state))) {
    throw new Error("installation_invalid");
  }
  return { generation: String(row.generation_id), sequence: Number(row.generation_seq), state: String(row.hold_state) };
}

export function assertActiveReader(sqlite: DatabaseSync, generation: string | undefined) {
  if (generation === undefined) {
    if (sqlite.prepare("PRAGMA user_version").get()?.user_version === 0) return;
  } else if (sqlite.prepare(active + " AND generation_id=?").get(generation)) return;
  throw new Error("restore_hold");
}

// Only a genuinely blank new file may acquire a scope. A legacy upgrade
// requires the complete tables and a positive, previously verified binding.
export async function installClaimsBarrier(
  db: D1Database, expected: BoundClaimsDbScope, allowNew: boolean, baseSchema: string[],
  verifyLegacy: () => Promise<void>, nowMs: number,
) {
  const rows = (await db.prepare(inventory).all<SchemaRow>()).results;
  const { marker, hasPublication } = installationVersion(rows, await db.prepare("PRAGMA user_version").first("user_version"));
  const fresh = !rows.length && allowNew;
  const setup = fresh ? baseSchema : publicationMigration(rows, baseSchema, hasPublication);
  if (!fresh) {
    await verifyLegacy();
    if (hasPublication && await db.prepare(invalidPublication(marker === version)).first()) {
      throw new Error("installation_invalid");
    }
  }
  const readInstallation = async () => {
    const row = await db.prepare(readState).first<{ generation_id: string; hold_state: string }>();
    if (!row) throw new Error("installation_invalid");
    if (row.hold_state !== "active") throw new Error("restore_hold");
    return row.generation_id;
  };
  const generation = marker ? await readInstallation() : "0x" + randomBytes(32).toString("hex");
  if (marker !== version) {
    const changes = setup.map(sql => db.prepare(sql));
    if (fresh) {
      changes.push(db.prepare(`INSERT INTO ${scope} (id,community_id,chain_id,registry,deployment_block,bound_at_ms)
        VALUES (1,?,?,?,?,?)`).bind(expected.communityId.toLowerCase(), expected.chainId,
          expected.registry.toLowerCase(), expected.deploymentBlock, nowMs));
    }
    if (!marker) {
      changes.push(
        ...migration.slice(0, 2).map(sql => db.prepare(sql)),
        db.prepare(`INSERT INTO ${state} SELECT id,1,?,'active',community_id,chain_id,registry,deployment_block
          FROM ${scope} WHERE id=1`).bind(generation),
        ...migration.slice(2).map(sql => db.prepare(sql)),
      );
    } else if (marker === 1) {
      // Rebuild the old rowid table in the same transaction as publication.
      changes.push(
        db.prepare(`CREATE TABLE pirate_hold_saved AS SELECT bucket,generation_id FROM ${retired}`),
        db.prepare(`DROP TABLE ${retired}`),
        db.prepare(retirementTable),
        db.prepare(`INSERT INTO ${retired} SELECT bucket,generation_id FROM pirate_hold_saved`),
        db.prepare("DROP TABLE pirate_hold_saved"),
        ...retirementGuards.map(sql => db.prepare(sql)),
      );
    }
    await db.batch([
      ...changes,
      ...publicationGuards.map(sql => db.prepare(sql)),
      db.prepare(`INSERT INTO pirate_v4_transaction_guards(guard_id,valid)
        SELECT 'publication_installation',0 WHERE NOT EXISTS (${active} AND generation_id=?)
          OR EXISTS (${invalidPublication(true)})`).bind(generation),
      db.prepare("PRAGMA user_version=" + version),
    ]);
  }
  const pinned = db.prepare(active + " AND generation_id=?").bind(generation);
  return { generation, isActive: async () => Boolean(await pinned.first()) };
}

export async function retireMaskedBucket(db: D1Database, bucket: string) {
  await db.prepare(`INSERT INTO ${retired}(bucket,generation_id)
    SELECT ?,generation_id FROM ${state} WHERE id=1 AND hold_state='active'
    AND NOT EXISTS (SELECT 1 FROM ${retired} WHERE bucket=?)`)
    .bind(bucket.toLowerCase(), bucket.toLowerCase()).run();
}

export async function isRetiredBucket(db: D1Database, bucket: string) {
  return Boolean(await db.prepare(`SELECT 1 FROM ${retired} WHERE bucket=?`).bind(bucket.toLowerCase()).first());
}
