// Separate SQLite migration for the claim server. No transition is available
// to an online writer. A future offline migration must replace the state guards
// transactionally while every reader and writer is stopped.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import type { BoundClaimsDbScope } from "./tld-store.ts";

const version = 2;
const state = "pirate_v5_installation_state";
const retired = "pirate_v5_retired_budgets";
const scope = "pirate_v5_db_scope";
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

// INSERT OR REPLACE can bypass delete triggers. Seal inserts as well.
for (const action of ["insert", "update", "delete"]) {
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

type SchemaRow = { name: string; sql: string };
const inventory = "SELECT name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'";

function installationVersion(rows: SchemaRow[], marker: unknown): number {
  if (marker === 0 && !rows.some(r => r.name === state || r.name === retired || r.name.startsWith("pirate_hold_"))) {
    return 0;
  }
  const definitions = new Set(rows.map(r => r.sql));
  if ((marker !== 1 && marker !== version) ||
      migration.some(sql => !definitions.has(marker === 1 && sql === retirementTable ? rowidTable : sql))) {
    throw new Error("installation_incomplete");
  }
  return marker;
}

// The original guards remain necessary while active. SQLite stores the
// trigger body without IF NOT EXISTS and the final statement terminator.
function verifyBaseGuards(rows: SchemaRow[], baseSchema: string[]) {
  const definitions = new Set(rows.map(r => r.sql));
  for (const statement of baseSchema) {
    if (!statement.startsWith("CREATE TRIGGER ")) continue;
    const expected = statement.replace("CREATE TRIGGER IF NOT EXISTS ", "CREATE TRIGGER ").replace(/;$/, "");
    if (!definitions.has(expected)) throw new Error("claims_schema_outdated: missing or changed claims guard");
  }
}

export function inspectInstallation(sqlite: DatabaseSync) {
  const rows = sqlite.prepare(inventory).all() as SchemaRow[];
  if (!installationVersion(rows, sqlite.prepare("PRAGMA user_version").get()?.user_version)) return null;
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
  const installed = installationVersion(rows, await db.prepare("PRAGMA user_version").first("user_version"));
  const fresh = !rows.length && allowNew;
  if (!fresh) {
    const names = new Set(rows.map(r => r.name));
    if (![scope, ...tables].every(name => names.has(name))) {
      throw new Error("claims_schema_outdated: installation_incomplete");
    }
    verifyBaseGuards(rows, baseSchema);
    await verifyLegacy();
  }
  if (!installed) {
    const setup = fresh ? [
      ...baseSchema.map(sql => db.prepare(sql)),
      db.prepare(`INSERT INTO ${scope} (id,community_id,chain_id,registry,deployment_block,bound_at_ms)
        VALUES (1,?,?,?,?,?)`).bind(expected.communityId.toLowerCase(), expected.chainId,
          expected.registry.toLowerCase(), expected.deploymentBlock, nowMs),
    ] : [];
    await db.batch([
      ...setup,
      ...migration.slice(0, 2).map(sql => db.prepare(sql)),
      db.prepare(`INSERT INTO ${state} SELECT id,1,?,'active',community_id,chain_id,registry,deployment_block
        FROM ${scope} WHERE id=1`).bind("0x" + randomBytes(32).toString("hex")),
      ...migration.slice(2).map(sql => db.prepare(sql)),
      db.prepare("PRAGMA user_version=" + version),
    ]);
  }
  const row = await db.prepare(readState).first<{ generation_id: string; hold_state: string }>();
  if (!row) throw new Error("installation_invalid");
  if (row.hold_state !== "active") throw new Error("restore_hold");
  if (installed === 1) {
    // Upgrade only an intact active installation. Rebuild in one transaction,
    // retaining every retirement and the original installation generation.
    await db.batch([
      db.prepare(`CREATE TABLE pirate_hold_saved AS SELECT bucket,generation_id FROM ${retired}`),
      db.prepare(`DROP TABLE ${retired}`),
      db.prepare(retirementTable),
      db.prepare(`INSERT INTO ${retired} SELECT bucket,generation_id FROM pirate_hold_saved`),
      db.prepare("DROP TABLE pirate_hold_saved"),
      ...retirementGuards.map(sql => db.prepare(sql)),
      db.prepare("PRAGMA user_version=" + version),
    ]);
  }
  const pinned = db.prepare(active + " AND generation_id=?").bind(row.generation_id);
  return { generation: row.generation_id, isActive: async () => Boolean(await pinned.first()) };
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
