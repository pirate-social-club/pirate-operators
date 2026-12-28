/** Node-side schema equivalence verification, quiesced WAL-safe pre-migration
 * SQLite backup (with trial-restore verification to a separate directory),
 * private control-file custody, object-storage dependency accounting,
 * successor-state preservation, and atomic resumable database directory swap. */
import { createHash, randomBytes } from "node:crypto";
import type { UpgradePredecessor } from "./web2-state-preserving-upgrade.ts";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { insist } from "../../packages/community/common.ts";
import { privateDirectory, syncDirectory } from "./backend-state.ts";
import {
  validateAppendOnlyMigrationTransition,
  type MigrationPlanEntry,
} from "./web2-append-only-migrations.ts";
import {
  selectWeb2PrivateDance,
  validateWeb2SchemaPlan,
  type Web2SchemaPlan,
} from "./web2-initialization.ts";

export interface MigrationPlanDocument {
  schema: "pirate.linux-migration-plan/1";
  qualificationOnly: true;
  releaseSha256: string;
  migrations: MigrationPlanEntry[];
  web2Schema: Web2SchemaPlan;
}

export interface BackupFileRecord {
  relativePath: string;
  backupRelPath: string;
  size: number;
  sha256: string;
  kind: "sqlite" | "other";
}

export interface PreservedControlFileRecord {
  key:
    | "hostAdmission"
    | "web2Launch"
    | "web2BoundRuntime"
    | "ingressCaddyfile"
    | "serviceBackend"
    | "serviceRuntimeProfile"
    | "serviceLocalInstallation";
  originalPath: string;
  backupRelPath: string;
  size: number;
  sha256: string;
}

export interface ObjectInventoryRecord {
  relativePath: string;
  blobRelPath?: string;
  size: number;
  sha256: string;
}

export interface Web2PreMigrationBackupManifest {
  schema: "pirate.web2-pre-migration-backup/1";
  createdAt: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  previousGeneration: number;
  targetGeneration: number;
  previousReleaseSha256: string;
  targetReleaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  priorMigrationCount: number;
  priorMigrationLedgerDigest: string;
  appendedMigrations: Array<{ name: string; sha256: string }>;
  /** Absent when the successor keeps the predecessor's exact schema. */
  appendProfileId?: string;
  predecessorBaseline: unknown;
  predecessor?: UpgradePredecessor;
  upgradeDigest?: string;
  applicationDatabaseRelPath: string;
  databaseFiles: BackupFileRecord[];
  preservedControlFiles: PreservedControlFileRecord[];
  objectInventory: ObjectInventoryRecord[];
  trialRestoreVerified: {
    verifiedAt: string;
    sqliteFilesChecked: number;
    applicationDatabaseVerified: boolean;
    populatedRowCounts: Record<string, number>;
  };
}

export interface PreservedSuccessorManifest {
  schema: "pirate.web2-restore-preserved-successor/1";
  preservedAt: string;
  restoreId: string;
  installationId: string;
  backupManifestSha256: string;
  databaseFiles: BackupFileRecord[];
  controlFiles: Array<{
    label: string;
    originalPath: string;
    backupRelPath: string;
    size: number;
    sha256: string;
  }>;
  objectStorageAccounting: {
    preUpgradeObjectsVerified: number;
    postUpgradeAddedObjects: ObjectInventoryRecord[];
    postUpgradeObjectsRetainedOnDisk: true;
    rewoundDatabaseNote: string;
  };
}

const CATALOG_PRIVATE_DANCE_CONTEXT =
  "UPDATE catalog_phase_schema_guard SET private_dance=";
const DEFAULT_NATIVE_PRIVATE_DANCE_CONTEXT =
  "WITH private_dance_context(enabled) AS (VALUES (0)),";
const ENABLED_NATIVE_PRIVATE_DANCE_CONTEXT =
  "WITH private_dance_context(enabled) AS (VALUES (1)),";

const SCHEMA_QUERY = `SELECT json_group_array(json_array(type,name,tbl_name,sql)) AS doc FROM
  (SELECT type,name,tbl_name,sql FROM sqlite_schema
   WHERE name<>'_pirate_web2_transition_guard' ORDER BY type,name,tbl_name)`;

const POPULATED_CHECK_TABLES = [
  "native_application_original",
  "application_identity",
  "community_accounts",
  "community_sessions",
  "community_profiles",
  "native_business_bindings",
  "publication_catalog_obligations",
] as const;

function sha256Buffer(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256String(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sqlStringLiteral(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

async function syncFilePath(path: string): Promise<void> {
  const fh = await open(path, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await privateDirectory(dir);
}

async function writeAtomicPrivateJsonFile(
  path: string,
  value: unknown,
): Promise<{ raw: string; sha256: string }> {
  await ensurePrivateDir(dirname(path));
  const raw = JSON.stringify(value, null, 2) + "\n";
  const tmp = path + ".tmp-" + randomBytes(10).toString("hex");
  const fh = await open(tmp, "wx", 0o600);
  try {
    try {
      await fh.writeFile(raw, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
    await syncDirectory(dirname(path));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { raw, sha256: sha256String(raw) };
}

async function copyPrivateFileVerified(
  src: string,
  dst: string,
): Promise<{ size: number; sha256: string }> {
  const st = await lstat(src);
  insist(!st.isSymbolicLink() && st.isFile(), "web2_backup_source_not_regular_file", 409);
  await ensurePrivateDir(dirname(dst));
  const bytes = await readFile(src);
  const tmp = dst + ".tmp-" + randomBytes(8).toString("hex");
  const fh = await open(tmp, "wx", 0o600);
  try {
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, dst);
    await syncDirectory(dirname(dst));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { size: bytes.byteLength, sha256: sha256Buffer(bytes) };
}

async function collectRegularFilesSorted(
  rootDir: string,
  currentDir: string = rootDir,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const st = await lstat(full);
    insist(!st.isSymbolicLink(), "web2_backup_symlink_refused", 409);
    if (st.isDirectory()) {
      // Not one push with all of them: a call takes only about 120,000 arguments.
      for (const path of await collectRegularFilesSorted(rootDir, full))
        results.push(path);
    } else if (st.isFile()) {
      results.push(relative(rootDir, full).replace(/\\/g, "/"));
    } else {
      insist(false, "web2_backup_special_file_refused", 409);
    }
  }
  return results.sort();
}

function isSqliteSidecar(relPath: string): boolean {
  return (
    relPath.endsWith(".sqlite-wal") ||
    relPath.endsWith(".sqlite-shm") ||
    relPath.endsWith(".sqlite3-wal") ||
    relPath.endsWith(".sqlite3-shm") ||
    relPath.endsWith(".db-wal") ||
    relPath.endsWith(".db-shm") ||
    relPath.endsWith("-journal")
  );
}

function isSqliteMainFile(relPath: string): boolean {
  return (
    relPath.endsWith(".sqlite") ||
    relPath.endsWith(".sqlite3") ||
    relPath.endsWith(".db")
  );
}

/** Apply a full migration plan + Web2 overlays to an in-memory SQLite DB. */
function applyFreshPlanToMemoryDb(
  db: DatabaseSync,
  plan: MigrationPlanDocument,
  privateDance: boolean,
): void {
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(
    `CREATE TABLE IF NOT EXISTS _pirate_linux_migrations(
      ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL,
      release_sha256 TEXT NOT NULL)`,
  );
  for (let i = 0; i < plan.migrations.length; i++) {
    const m = plan.migrations[i]!;
    db.exec("BEGIN");
    try {
      for (const stmt of m.statements) {
        if (stmt.trim()) db.exec(stmt);
      }
      db.prepare("INSERT INTO _pirate_linux_migrations VALUES(?,?,?,?)").run(
        i + 1,
        m.name,
        m.sha256,
        plan.releaseSha256,
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  db.exec("BEGIN");
  try {
    db.exec(
      "CREATE TABLE _pirate_web2_schema(singleton INTEGER PRIMARY KEY CHECK(singleton=1),manifest_sha256 TEXT NOT NULL,release_sha256 TEXT NOT NULL,schema_json TEXT NOT NULL)",
    );
    for (const [overlayIdx, overlay] of plan.web2Schema.overlays.entries()) {
      for (const [stmtIdx, sql] of overlay.statements.entries()) {
        if (privateDance && overlayIdx === 0 && stmtIdx === 2) {
          db.exec(CATALOG_PRIVATE_DANCE_CONTEXT + "1 WHERE singleton=1;");
        } else if (privateDance && overlayIdx === 2 && stmtIdx === 3) {
          db.exec(
            sql.replace(
              DEFAULT_NATIVE_PRIVATE_DANCE_CONTEXT,
              ENABLED_NATIVE_PRIVATE_DANCE_CONTEXT,
            ),
          );
        } else {
          db.exec(sql);
        }
      }
    }
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    insist(fk.length === 0, "web2_upgrade_schema_equivalence_fk_failed", 409);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Deterministic pre-stop proof that upgrading a priorPlan database by
 * applying ONLY the appended migrations produces the exact byte-identical
 * sqlite_schema (including every table, column, index, autoindex, view, and
 * all 20 triggers from 0022) as a fresh successorPlan installation. */
export async function verifyAppendOnlySchemaEquivalence(
  priorPlan: MigrationPlanDocument,
  successorPlan: MigrationPlanDocument,
): Promise<{
  priorPrivateDance: boolean;
  successorPrivateDance: boolean;
  priorSchemaObjectCount: number;
  successorSchemaObjectCount: number;
  upgradedSchemaSha256: string;
  freshSuccessorSchemaSha256: string;
}> {
  const transition = await validateAppendOnlyMigrationTransition(
    priorPlan.migrations,
    successorPlan.migrations,
  );
  insist(transition.mode === "append_only", "web2_upgrade_expected_append_only", 409);

  const priorPrivateDance = selectWeb2PrivateDance(priorPlan.migrations);
  const successorPrivateDance = selectWeb2PrivateDance(successorPlan.migrations);
  insist(
    transition.requiresPrivateDance === successorPrivateDance,
    "web2_upgrade_private_dance_mismatch",
    409,
  );
  await validateWeb2SchemaPlan(priorPlan.web2Schema, {
    privateDance: priorPrivateDance,
  });
  await validateWeb2SchemaPlan(successorPlan.web2Schema, {
    privateDance: successorPrivateDance,
  });

  const dbUpgraded = new DatabaseSync(":memory:");
  const dbFresh = new DatabaseSync(":memory:");
  try {
    applyFreshPlanToMemoryDb(dbUpgraded, priorPlan, priorPrivateDance);
    const priorDoc = String(
      (dbUpgraded.prepare(SCHEMA_QUERY).get() as { doc: string }).doc,
    );
    const priorRows = JSON.parse(priorDoc) as Array<[string, string, string, string | null]>;

    dbUpgraded.exec("BEGIN");
    try {
      for (const [offset, migration] of transition.appended.entries()) {
        for (const stmt of migration.statements) {
          if (stmt.trim()) dbUpgraded.exec(stmt);
        }
        dbUpgraded
          .prepare("INSERT INTO _pirate_linux_migrations VALUES(?,?,?,?)")
          .run(
            priorPlan.migrations.length + offset + 1,
            migration.name,
            migration.sha256,
            successorPlan.releaseSha256,
          );
      }
      dbUpgraded.exec("COMMIT");
    } catch (err) {
      dbUpgraded.exec("ROLLBACK");
      throw err;
    }

    const fkUpgraded = dbUpgraded.prepare("PRAGMA foreign_key_check").all();
    insist(fkUpgraded.length === 0, "web2_upgrade_schema_equivalence_fk_failed", 409);
    const upgradedDoc = String(
      (dbUpgraded.prepare(SCHEMA_QUERY).get() as { doc: string }).doc,
    );
    const upgradedRows = JSON.parse(upgradedDoc) as Array<
      [string, string, string, string | null]
    >;

    // Every pre-existing schema object must remain byte-identical after append,
    // except tables explicitly admitted by a reviewed additive column profile
    // (such as reward_offers in 0024_reward_claim_expiry.sql), whose exact
    // resulting schema is still proven byte-identical to freshDoc below.
    const allowedAltered = new Set(transition.allowedAlteredTables);
    const upgradedSet = new Set(upgradedRows.map((r) => JSON.stringify(r)));
    for (const priorRow of priorRows) {
      if (priorRow[0] === "table" && allowedAltered.has(priorRow[1])) {
        continue;
      }
      insist(
        upgradedSet.has(JSON.stringify(priorRow)),
        "web2_upgrade_schema_equivalence_prior_object_altered",
        409,
      );
    }

    // Build fresh successor DB and compare COMPLETE sqlite_schema byte-for-byte.
    applyFreshPlanToMemoryDb(dbFresh, successorPlan, successorPrivateDance);
    const fkFresh = dbFresh.prepare("PRAGMA foreign_key_check").all();
    insist(fkFresh.length === 0, "web2_upgrade_schema_equivalence_fk_failed", 409);
    const freshDoc = String(
      (dbFresh.prepare(SCHEMA_QUERY).get() as { doc: string }).doc,
    );

    insist(
      upgradedDoc === freshDoc,
      "web2_upgrade_schema_equivalence_failed",
      409,
    );

    return {
      priorPrivateDance,
      successorPrivateDance,
      priorSchemaObjectCount: priorRows.length,
      successorSchemaObjectCount: upgradedRows.length,
      upgradedSchemaSha256: sha256String(upgradedDoc),
      freshSuccessorSchemaSha256: sha256String(freshDoc),
    };
  } finally {
    dbUpgraded.close();
    dbFresh.close();
  }
}

/** Snapshot a SQLite database file cleanly (capturing any uncheckpointed WAL
 * frames transparently via SQLite VACUUM INTO into a single self-contained
 * file, then fsyncing it). */
async function snapshotSqliteFileQuiesced(
  sourcePath: string,
  destPath: string,
): Promise<{ size: number; sha256: string }> {
  await ensurePrivateDir(dirname(destPath));
  await rm(destPath, { force: true }).catch(() => {});
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    // Flush WAL if present so live file is also tidy, then VACUUM INTO produces
    // an atomic, self-contained, verified consistent SQLite image regardless of
    // prior journal_mode (WAL or DELETE).
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Read-only or non-WAL databases can still be snapshotted cleanly by VACUUM INTO.
    }
    db.exec(`VACUUM INTO ${sqlStringLiteral(destPath)};`);
  } finally {
    db.close();
  }
  await chmod(destPath, 0o600);
  await syncFilePath(destPath);
  await syncDirectory(dirname(destPath));
  const bytes = await readFile(destPath);
  return { size: bytes.byteLength, sha256: sha256Buffer(bytes) };
}

/** Run per-file SQLite integrity checks (PRAGMA integrity_check and
 * PRAGMA foreign_key_check) on a SQLite file, and report whether it is the
 * application D1 database containing native_application_original,
 * _pirate_linux_migrations, and _pirate_web2_schema. */
function inspectSqliteFileIntegrity(sqlitePath: string): {
  isApplicationDb: boolean;
} {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const ic = db.prepare("PRAGMA integrity_check").all() as Array<{
      integrity_check: string;
    }>;
    insist(
      ic.length === 1 && ic[0]?.integrity_check === "ok",
      "web2_backup_sqlite_integrity_failed",
      409,
    );
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    insist(fk.length === 0, "web2_backup_sqlite_fk_failed", 409);

    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    const isApplicationDb =
      tables.has("native_application_original") &&
      tables.has("_pirate_linux_migrations") &&
      tables.has("_pirate_web2_schema");
    return { isApplicationDb };
  } finally {
    db.close();
  }
}

/** Run application-DB-specific verification against expected immutable
 * originalDigest, prior migration ledger, prior schema manifest/postimage, and
 * capture populated table row counts. */
function verifyApplicationDatabaseContents(
  sqlitePath: string,
  expected: {
    originalDigest: string;
    previousReleaseSha256: string;
    priorMigrations?: ReadonlyArray<{ name: string; sha256: string }>;
    priorMigrationCount?: number;
    priorMigrationLedgerDigest?: string;
    priorSchemaManifestSha256?: string;
  },
): Record<string, number> {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const orig = db
      .prepare(
        "SELECT singleton, original_digest FROM native_application_original WHERE singleton = 1",
      )
      .get() as { singleton: number; original_digest: string } | undefined;
    insist(
      orig?.singleton === 1 && orig.original_digest === expected.originalDigest,
      "web2_backup_original_digest_mismatch",
      409,
    );

    const migrations = db
      .prepare(
        "SELECT ordinal, name, sha256, release_sha256 FROM _pirate_linux_migrations ORDER BY ordinal",
      )
      .all() as Array<{
      ordinal: number;
      name: string;
      sha256: string;
      release_sha256: string;
    }>;
    insist(migrations.length > 0, "web2_backup_migration_ledger_mismatch", 409);
    for (let i = 0; i < migrations.length; i++) {
      const row = migrations[i]!;
      insist(
        row.ordinal === i + 1 &&
          row.release_sha256 === expected.previousReleaseSha256,
        "web2_backup_migration_ledger_mismatch",
        409,
      );
    }
    if (expected.priorMigrations) {
      insist(
        migrations.length === expected.priorMigrations.length,
        "web2_backup_migration_ledger_mismatch",
        409,
      );
      for (let i = 0; i < expected.priorMigrations.length; i++) {
        insist(
          migrations[i]!.name === expected.priorMigrations[i]!.name &&
            migrations[i]!.sha256 === expected.priorMigrations[i]!.sha256,
          "web2_backup_migration_ledger_mismatch",
          409,
        );
      }
    }
    if (expected.priorMigrationCount !== undefined) {
      insist(
        migrations.length === expected.priorMigrationCount,
        "web2_backup_migration_ledger_mismatch",
        409,
      );
    }
    if (expected.priorMigrationLedgerDigest) {
      const actualLedgerDigest = sha256String(
        JSON.stringify(
          migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
        ),
      );
      insist(
        actualLedgerDigest === expected.priorMigrationLedgerDigest,
        "web2_backup_migration_ledger_mismatch",
        409,
      );
    }

    const schemaRow = db
      .prepare(
        "SELECT singleton, manifest_sha256, release_sha256, schema_json FROM _pirate_web2_schema WHERE singleton = 1",
      )
      .get() as
      | {
          singleton: number;
          manifest_sha256: string;
          release_sha256: string;
          schema_json: string;
        }
      | undefined;
    insist(
      schemaRow?.singleton === 1 &&
        schemaRow.release_sha256 === expected.previousReleaseSha256,
      "web2_backup_schema_mismatch",
      409,
    );
    if (expected.priorSchemaManifestSha256) {
      insist(
        schemaRow.manifest_sha256 === expected.priorSchemaManifestSha256,
        "web2_backup_schema_mismatch",
        409,
      );
    }
    const liveDoc = String(
      (db.prepare(SCHEMA_QUERY).get() as { doc: string }).doc,
    );
    insist(liveDoc === schemaRow.schema_json, "web2_backup_schema_mismatch", 409);

    const populatedCounts: Record<string, number> = {};
    for (const table of POPULATED_CHECK_TABLES) {
      const exists = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?")
        .get(table);
      if (!exists) continue;
      const c = db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as {
        c: number;
      };
      populatedCounts[table] = Number(c.c);
    }
    return populatedCounts;
  } finally {
    db.close();
  }
}

export async function collectObjectStorageInventory(
  objectsRoot: string,
): Promise<ObjectInventoryRecord[]> {
  const relFiles = await collectRegularFilesSorted(objectsRoot);
  const inventory: ObjectInventoryRecord[] = [];
  const coveredBlobRelPaths = new Set<string>();
  // The first file in sorted order with this blob's name.
  const blobPaths = new Map<string, string>();
  for (const relPath of relFiles) {
    const blobId = /(?:^|\/)blobs\/([^/]+)$/.exec(relPath)?.[1];
    if (blobId && !blobPaths.has(blobId)) blobPaths.set(blobId, relPath);
  }

  // Inspect Miniflare/workerd R2 metadata SQLite databases (_mf_objects) so
  // mutable R2 metadata updates from post-upgrade writes (e.g. new Dance media
  // or _qualification/<gen2>) do not falsely invalidate intact pre-upgrade
  // objects, while every pre-upgrade R2 key + blob digest is strictly verified
  // and every post-upgrade added R2 key + blob is explicitly accounted for.
  for (const relPath of relFiles) {
    if (!isSqliteMainFile(relPath)) continue;
    const full = join(objectsRoot, relPath);
    let rows: Array<{
      key: string;
      blob_id: string | null;
      size: number;
      etag: string;
    }> = [];
    const db = new DatabaseSync(full, { readOnly: true });
    try {
      const hasMfObjects = db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name='_mf_objects'",
        )
        .get();
      if (!hasMfObjects) continue;
      rows = db
        .prepare("SELECT key, blob_id, size, etag FROM _mf_objects ORDER BY key")
        .all() as typeof rows;
    } finally {
      db.close();
    }
    for (const row of rows) {
      if (row.blob_id) {
        const blobRelPath =
          blobPaths.get(row.blob_id) ?? `blobs/${row.blob_id}`;
        const blobFull = join(objectsRoot, blobRelPath);
        const bytes = await readFile(blobFull);
        coveredBlobRelPaths.add(blobRelPath);
        inventory.push({
          relativePath: `r2:${row.key}`,
          blobRelPath,
          size: bytes.byteLength,
          sha256: sha256Buffer(bytes),
        });
      } else {
        inventory.push({
          relativePath: `r2:${row.key}`,
          size: Number(row.size ?? 0),
          sha256: sha256String(`etag:${row.etag}:size:${row.size}`),
        });
      }
    }
  }

  for (const relPath of relFiles) {
    if (isSqliteMainFile(relPath) || isSqliteSidecar(relPath)) continue;
    if (coveredBlobRelPaths.has(relPath)) continue;
    const full = join(objectsRoot, relPath);
    const bytes = await readFile(full);
    inventory.push({
      relativePath: relPath,
      size: bytes.byteLength,
      sha256: sha256Buffer(bytes),
    });
  }
  return inventory.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** Take a quiesced pre-migration backup inside the stop barrier, preserve the
 * actual prior private control files, record object-storage dependencies, and
 * trial-restore the backup into a SEPARATE temporary directory to verify
 * per-file SQLite integrity and application-DB consistency BEFORE advancing
 * past backed_up. */
export async function cleanupStaleBackupStagingDirectories(
  rootDir: string,
  namePrefix?: string,
): Promise<string[]> {
  let entries;
  try {
    await privateDirectory(rootDir);
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const removed: string[] = [];
  for (const entry of entries) {
    const matchesStaging = namePrefix
      ? entry.name.startsWith(`.staging-${namePrefix}-`) ||
        entry.name.startsWith(`.trial-restore-${namePrefix}-`)
      : entry.name.startsWith(".staging-") ||
        entry.name.startsWith(".trial-restore-");
    if (!matchesStaging) continue;
    const full = join(rootDir, entry.name);
    const st = await lstat(full);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    await rm(full, { recursive: true, force: true });
    removed.push(entry.name);
  }
  if (removed.length > 0) {
    await syncDirectory(rootDir);
  }
  return removed.sort();
}

export interface QueueSqliteFileSummary {
  relPath: string;
  tables: Record<string, number>;
  keyPrefixCounts: Record<string, number>;
}

export interface QueueRestoreCompatibilityReport {
  compatible: boolean;
  reason: string | null;
  sqliteFilesChecked: number;
  pendingMessages: number;
  deadMessages: number;
  pendingAlarms: number;
  unknownEntries: number;
  files: QueueSqliteFileSummary[];
}

/** Read-only inspection of stateRoots.jobs SQLite files (without ever exposing
 * message values or contents). Reconciles real workerd PersistentQueue storage:
 * - _cf_KV `identity` and `stats` metadata rows are allowed (real values are
 *   V8-serialized `FF0F`, not JSON).
 * - _cf_KV `d:*` / `dead:*` dead letters are inert (never redelivered;
 *   PersistentQueue keeps the newest few); they are preserved and counted in `deadMessages`
 *   without blocking restore.
 * - _cf_KV `m:*` / `t:*` pending entries, active `_cf_ALARM` rows in
 *   `metadata.sqlite`, unknown `_cf_KV` keys, or non-empty unrecognized tables
 *   mark `compatible: false`. */
export async function readQueueStateSummary(
  jobsRoot: string,
): Promise<QueueRestoreCompatibilityReport> {
  let relFiles: string[];
  try {
    relFiles = await collectRegularFilesSorted(jobsRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        compatible: true,
        reason: null,
        sqliteFilesChecked: 0,
        pendingMessages: 0,
        deadMessages: 0,
        pendingAlarms: 0,
        unknownEntries: 0,
        files: [],
      };
    }
    throw err;
  }
  const sqliteFiles = relFiles.filter(isSqliteMainFile);
  let pendingMessages = 0;
  let deadMessages = 0;
  let pendingAlarms = 0;
  let unknownEntries = 0;
  let integrityFailed = false;
  const files: QueueSqliteFileSummary[] = [];

  for (const relPath of sqliteFiles) {
    const full = join(jobsRoot, relPath);
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(full, { readOnly: true });
    } catch {
      integrityFailed = true;
      files.push({ relPath, tables: {}, keyPrefixCounts: {} });
      continue;
    }
    try {
      const integrity = db.prepare("PRAGMA integrity_check").all() as Array<{
        integrity_check: string;
      }>;
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
        integrityFailed = true;
        files.push({ relPath, tables: {}, keyPrefixCounts: {} });
        continue;
      }
      const tableNames = (
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      const tableCounts: Record<string, number> = {};
      const keyPrefixCounts: Record<string, number> = {};
      for (const table of tableNames) {
        const safeName = `"${table.replace(/"/g, '""')}"`;
        const row = db
          .prepare(`SELECT COUNT(*) AS c FROM ${safeName}`)
          .get() as { c: number };
        tableCounts[table] = Number(row.c);
      }

      if (tableNames.includes("_cf_KV")) {
        // Read key names only (plus bounded preview of `stats` for JSON fallback);
        // never read or expose message bodies or dead-letter contents.
        const kvRows = db
          .prepare(
            "SELECT key, CASE WHEN key = 'stats' THEN substr(CAST(value AS TEXT), 1, 256) ELSE NULL END AS stats_preview FROM _cf_KV ORDER BY key",
          )
          .all() as Array<{ key: string; stats_preview: string | null }>;
        let fileMCount = 0;
        let fileTCount = 0;
        let fileDeadCount = 0;
        let statsPending = 0;
        let statsDead = 0;
        for (const row of kvRows) {
          const k = String(row.key);
          if (k === "identity") {
            keyPrefixCounts["identity"] =
              (keyPrefixCounts["identity"] ?? 0) + 1;
            continue;
          }
          if (k === "stats") {
            keyPrefixCounts["stats"] = (keyPrefixCounts["stats"] ?? 0) + 1;
            if (
              typeof row.stats_preview === "string" &&
              row.stats_preview.trim().startsWith("{")
            ) {
              try {
                const parsed = JSON.parse(row.stats_preview) as {
                  pending?: unknown;
                  dead?: unknown;
                };
                const p = Number(parsed.pending ?? 0);
                const d = Number(parsed.dead ?? 0);
                if (Number.isFinite(p) && p > 0) {
                  statsPending = Math.max(statsPending, Math.trunc(p));
                }
                if (Number.isFinite(d) && d > 0) {
                  statsDead = Math.max(statsDead, Math.trunc(d));
                }
              } catch {
                // Real workerd DO storage uses V8 binary serialization (0xFF0F).
              }
            }
            continue;
          }
          if (k.startsWith("m:")) {
            keyPrefixCounts["m:"] = (keyPrefixCounts["m:"] ?? 0) + 1;
            fileMCount++;
            continue;
          }
          if (k.startsWith("t:")) {
            keyPrefixCounts["t:"] = (keyPrefixCounts["t:"] ?? 0) + 1;
            fileTCount++;
            continue;
          }
          if (k.startsWith("d:")) {
            keyPrefixCounts["d:"] = (keyPrefixCounts["d:"] ?? 0) + 1;
            fileDeadCount++;
            continue;
          }
          if (k.startsWith("dead:")) {
            keyPrefixCounts["dead:"] = (keyPrefixCounts["dead:"] ?? 0) + 1;
            fileDeadCount++;
            continue;
          }
          keyPrefixCounts["unknown"] = (keyPrefixCounts["unknown"] ?? 0) + 1;
          unknownEntries++;
        }
        pendingMessages += Math.max(fileMCount, fileTCount, statsPending);
        deadMessages += Math.max(fileDeadCount, statsDead);
      }

      for (const table of tableNames) {
        const count = tableCounts[table] ?? 0;
        if (table === "_cf_KV" || table === "_cf_METADATA") continue;
        if (table === "_cf_ALARM") {
          pendingAlarms += count;
          continue;
        }
        if (count > 0) {
          unknownEntries += count;
        }
      }

      files.push({
        relPath,
        tables: tableCounts,
        keyPrefixCounts,
      });
    } finally {
      db.close();
    }
  }

  let reason: string | null = null;
  if (integrityFailed) reason = "sqlite_integrity_failed";
  else if (pendingMessages > 0) reason = "pending_queue_messages";
  else if (pendingAlarms > 0) reason = "pending_queue_alarms";
  else if (unknownEntries > 0) reason = "unrecognized_queue_state";

  return {
    compatible: reason === null,
    reason,
    sqliteFilesChecked: sqliteFiles.length,
    pendingMessages,
    deadMessages,
    pendingAlarms,
    unknownEntries,
    files,
  };
}

/** Inspect stateRoots.jobs BEFORE restore mutates DB or control files and
 * BEFORE starting the predecessor. Preserves inert dead letters (`d:*`), while
 * refusing fail-closed when pending messages, pending alarms, integrity errors,
 * or unrecognized non-empty queue state exist. `acceptPending` leaves pending
 * messages and alarms to the predecessor: each only wakes work whose state is
 * in the database, and one that the database does not know becomes a dead letter.
 * State that nobody recognizes refuses beside them too. */
export async function inspectQueueStateForRestore(
  jobsRoot: string,
  acceptPending = false,
): Promise<QueueRestoreCompatibilityReport> {
  const report = await readQueueStateSummary(jobsRoot);
  insist(
    report.compatible ||
      (acceptPending && report.unknownEntries === 0 &&
        (report.reason === "pending_queue_messages" || report.reason === "pending_queue_alarms")),
    "web2_restore_queue_state_incompatible",
    409,
  );
  return report;
}

export async function createAndVerifyPreMigrationBackup(options: {
  backupsRoot: string;
  backupDirName: string;
  databaseRoot: string;
  objectsRoot: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  previousGeneration: number;
  targetGeneration: number;
  previousReleaseSha256: string;
  targetReleaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  priorMigrations: ReadonlyArray<{ name: string; sha256: string }>;
  priorMigrationLedgerDigest: string;
  priorSchemaManifestSha256?: string;
  appendedMigrations: Array<{ name: string; sha256: string }>;
  /** Absent when the successor keeps the predecessor's exact schema. */
  appendProfileId?: string;
  predecessorBaseline: unknown;
  lineage?: { predecessor?: UpgradePredecessor; upgradeDigest: string };
  controlFilesToPreserve: Array<{
    key: PreservedControlFileRecord["key"];
    sourcePath: string;
    required: boolean;
  }>;
}): Promise<{
  backupDir: string;
  manifestPath: string;
  manifestSha256: string;
  manifest: Web2PreMigrationBackupManifest;
}> {
  await ensurePrivateDir(options.backupsRoot);
  await cleanupStaleBackupStagingDirectories(
    options.backupsRoot,
    options.backupDirName,
  );
  const backupDir = join(options.backupsRoot, options.backupDirName);
  const stagingDir = join(
    options.backupsRoot,
    `.staging-${options.backupDirName}-${randomBytes(6).toString("hex")}`,
  );
  const trialDir = join(
    options.backupsRoot,
    `.trial-restore-${options.backupDirName}-${randomBytes(6).toString("hex")}`,
  );

  await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  await rm(trialDir, { recursive: true, force: true }).catch(() => {});

  try {
    await ensurePrivateDir(stagingDir);
    const dbBackupRoot = join(stagingDir, "database");
    const ctrlBackupRoot = join(stagingDir, "control-files");
    await ensurePrivateDir(dbBackupRoot);
    await ensurePrivateDir(ctrlBackupRoot);

    const dbRelFiles = await collectRegularFilesSorted(options.databaseRoot);
    const databaseFiles: BackupFileRecord[] = [];
    for (const relPath of dbRelFiles) {
      if (isSqliteSidecar(relPath)) continue;
      const src = join(options.databaseRoot, relPath);
      const dst = join(dbBackupRoot, relPath);
      if (isSqliteMainFile(relPath)) {
        const snap = await snapshotSqliteFileQuiesced(src, dst);
        databaseFiles.push({
          relativePath: relPath,
          backupRelPath: join("database", relPath).replace(/\\/g, "/"),
          size: snap.size,
          sha256: snap.sha256,
          kind: "sqlite",
        });
      } else {
        const copied = await copyPrivateFileVerified(src, dst);
        databaseFiles.push({
          relativePath: relPath,
          backupRelPath: join("database", relPath).replace(/\\/g, "/"),
          size: copied.size,
          sha256: copied.sha256,
          kind: "other",
        });
      }
    }
    insist(
      databaseFiles.some((f) => f.kind === "sqlite"),
      "web2_upgrade_backup_no_sqlite_files",
      409,
    );

    const preservedControlFiles: PreservedControlFileRecord[] = [];
    for (const item of options.controlFilesToPreserve) {
      let exists = true;
      try {
        await lstat(item.sourcePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT" && !item.required) {
          exists = false;
        } else {
          throw err;
        }
      }
      if (!exists) continue;
      const backupRelPath =
        item.key === "ingressCaddyfile"
          ? "control-files/ingressCaddyfile.caddyfile"
          : `control-files/${item.key}.json`;
      const copied = await copyPrivateFileVerified(
        item.sourcePath,
        join(stagingDir, backupRelPath),
      );
      preservedControlFiles.push({
        key: item.key,
        originalPath: item.sourcePath,
        backupRelPath,
        size: copied.size,
        sha256: copied.sha256,
      });
    }

    const objectInventory = await collectObjectStorageInventory(
      options.objectsRoot,
    );

    // Trial-restore to a SEPARATE temporary directory BEFORE finalizing!
    await ensurePrivateDir(trialDir);
    const appDbMatches: string[] = [];
    let sqliteFilesChecked = 0;
    for (const entry of databaseFiles) {
      const stagedBackupFile = join(stagingDir, entry.backupRelPath);
      const trialFile = join(trialDir, entry.relativePath);
      const copied = await copyPrivateFileVerified(stagedBackupFile, trialFile);
      insist(
        copied.size === entry.size && copied.sha256 === entry.sha256,
        "web2_upgrade_backup_verification_failed",
        409,
      );
      if (entry.kind === "sqlite") {
        const { isApplicationDb } = inspectSqliteFileIntegrity(trialFile);
        sqliteFilesChecked++;
        if (isApplicationDb) appDbMatches.push(entry.relativePath);
      }
    }
    insist(
      appDbMatches.length === 1,
      "web2_upgrade_backup_app_db_not_unique",
      409,
    );
    const applicationDatabaseRelPath = appDbMatches[0]!;
    const populatedRowCounts = verifyApplicationDatabaseContents(
      join(trialDir, applicationDatabaseRelPath),
      {
        originalDigest: options.originalDigest,
        previousReleaseSha256: options.previousReleaseSha256,
        priorMigrations: options.priorMigrations,
        priorMigrationLedgerDigest: options.priorMigrationLedgerDigest,
        priorSchemaManifestSha256: options.priorSchemaManifestSha256,
      },
    );

    // Re-verify preserved control files in staging before committing backup dir.
    for (const ctrl of preservedControlFiles) {
      const p = join(stagingDir, ctrl.backupRelPath);
      const st = await lstat(p);
      insist(
        !st.isSymbolicLink() && st.isFile() && (st.mode & 0o777) === 0o600,
        "web2_upgrade_backup_control_custody_invalid",
        409,
      );
      const bytes = await readFile(p);
      insist(
        bytes.byteLength === ctrl.size && sha256Buffer(bytes) === ctrl.sha256,
        "web2_upgrade_backup_verification_failed",
        409,
      );
    }

    const manifest: Web2PreMigrationBackupManifest = {
      schema: "pirate.web2-pre-migration-backup/1",
      createdAt: new Date().toISOString(),
      installationId: options.installationId,
      durableScope: options.durableScope,
      originalDigest: options.originalDigest,
      previousGeneration: options.previousGeneration,
      targetGeneration: options.targetGeneration,
      previousReleaseSha256: options.previousReleaseSha256,
      targetReleaseSha256: options.targetReleaseSha256,
      priorPolicyDigest: options.priorPolicyDigest,
      successorPolicyDigest: options.successorPolicyDigest,
      priorMigrationCount: options.priorMigrations.length,
      priorMigrationLedgerDigest: options.priorMigrationLedgerDigest,
      appendedMigrations: options.appendedMigrations,
      ...(options.appendProfileId
        ? { appendProfileId: options.appendProfileId }
        : {}),
      predecessorBaseline: options.predecessorBaseline,
      ...(options.lineage ?? {}),
      applicationDatabaseRelPath,
      databaseFiles,
      preservedControlFiles,
      objectInventory,
      trialRestoreVerified: {
        verifiedAt: new Date().toISOString(),
        sqliteFilesChecked,
        applicationDatabaseVerified: true,
        populatedRowCounts,
      },
    };
    const { sha256: manifestSha256 } = await writeAtomicPrivateJsonFile(
      join(stagingDir, "web2-pre-migration-backup.json"),
      manifest,
    );

    // Commit backup directory atomically (clean any stale partial target first).
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    await rename(stagingDir, backupDir);
    await syncDirectory(options.backupsRoot);

    return {
      backupDir,
      manifestPath: join(backupDir, "web2-pre-migration-backup.json"),
      manifestSha256,
      manifest,
    };
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await rm(trialDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Verify a pre-migration backup archive independently against its trusted
 * manifest SHA-256, installation/original/policy identity, per-file SQLite
 * integrity + application-DB consistency (trial-restored into a separate temp
 * directory), preserved private control files, and object-storage dependencies. */
export async function verifyPreMigrationBackupArchive(options: {
  manifestPath: string;
  expectedManifestSha256: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  priorPolicyDigest: string;
  objectsRoot: string;
  trialVerifyRoot: string;
  /** This restore compared the objects before it replaced the database, and has
   * since started the predecessor, which works with them again. */
  predecessorOwnsObjects?: boolean;
}): Promise<{
  backupDir: string;
  manifest: Web2PreMigrationBackupManifest;
  manifestSha256: string;
  objectDiff: {
    preUpgradeObjectsVerified: number;
    postUpgradeAddedObjects: ObjectInventoryRecord[];
  };
}> {
  insist(
    /^[a-f0-9]{64}$/.test(options.expectedManifestSha256),
    "web2_restore_trusted_manifest_digest_required",
    409,
  );
  const backupDir = dirname(options.manifestPath);
  const dirStat = await lstat(backupDir);
  insist(
    !dirStat.isSymbolicLink() &&
      dirStat.isDirectory() &&
      dirStat.uid === process.getuid!() &&
      (dirStat.mode & 0o077) === 0,
    "web2_restore_backup_custody_invalid",
    409,
  );
  const mfStat = await lstat(options.manifestPath);
  insist(
    !mfStat.isSymbolicLink() &&
      mfStat.isFile() &&
      mfStat.uid === process.getuid!() &&
      (mfStat.mode & 0o077) === 0,
    "web2_restore_backup_custody_invalid",
    409,
  );
  const rawManifest = await readFile(options.manifestPath, "utf8");
  const actualManifestSha256 = sha256String(rawManifest);
  insist(
    actualManifestSha256 === options.expectedManifestSha256,
    "web2_restore_backup_manifest_digest_mismatch",
    409,
  );
  let manifest: Web2PreMigrationBackupManifest;
  try {
    manifest = JSON.parse(rawManifest) as Web2PreMigrationBackupManifest;
  } catch {
    throw Error("web2_restore_backup_manifest_invalid");
  }
  insist(
    manifest?.schema === "pirate.web2-pre-migration-backup/1" &&
      manifest.installationId === options.installationId &&
      manifest.durableScope === options.durableScope &&
      manifest.originalDigest === options.originalDigest &&
      manifest.priorPolicyDigest === options.priorPolicyDigest &&
      Array.isArray(manifest.databaseFiles) &&
      manifest.databaseFiles.length > 0 &&
      typeof manifest.applicationDatabaseRelPath === "string" &&
      Array.isArray(manifest.preservedControlFiles) &&
      Array.isArray(manifest.objectInventory),
    "web2_restore_backup_identity_mismatch",
    409,
  );

  // Verify every preserved control file under private custody.
  for (const ctrl of manifest.preservedControlFiles) {
    const full = join(backupDir, ctrl.backupRelPath);
    const st = await lstat(full);
    insist(
      !st.isSymbolicLink() && st.isFile() && (st.mode & 0o077) === 0,
      "web2_restore_backup_custody_invalid",
      409,
    );
    const bytes = await readFile(full);
    insist(
      bytes.byteLength === ctrl.size && sha256Buffer(bytes) === ctrl.sha256,
      "web2_restore_backup_control_file_corrupt",
      409,
    );
  }
  const ctrlKeys = new Set(manifest.preservedControlFiles.map((c) => c.key));
  insist(
    ctrlKeys.has("hostAdmission") && ctrlKeys.has("web2Launch"),
    "web2_restore_backup_control_files_incomplete",
    409,
  );

  // Verify DB archive files via trial-restore into a separate temp directory.
  await ensurePrivateDir(options.trialVerifyRoot);
  const trialDir = join(
    options.trialVerifyRoot,
    `.restore-verify-${randomBytes(8).toString("hex")}`,
  );
  try {
    await ensurePrivateDir(trialDir);
    const appDbMatches: string[] = [];
    for (const dbEntry of manifest.databaseFiles) {
      const archivePath = join(backupDir, dbEntry.backupRelPath);
      const st = await lstat(archivePath);
      insist(!st.isSymbolicLink() && st.isFile(), "web2_restore_backup_corrupt", 409);
      const trialPath = join(trialDir, dbEntry.relativePath);
      const copied = await copyPrivateFileVerified(archivePath, trialPath);
      insist(
        copied.size === dbEntry.size && copied.sha256 === dbEntry.sha256,
        "web2_restore_backup_file_digest_mismatch",
        409,
      );
      if (dbEntry.kind === "sqlite") {
        const { isApplicationDb } = inspectSqliteFileIntegrity(trialPath);
        if (isApplicationDb) appDbMatches.push(dbEntry.relativePath);
      }
    }
    insist(
      appDbMatches.length === 1 &&
        appDbMatches[0] === manifest.applicationDatabaseRelPath,
      "web2_restore_backup_app_db_mismatch",
      409,
    );
    verifyApplicationDatabaseContents(
      join(trialDir, manifest.applicationDatabaseRelPath),
      {
        originalDigest: manifest.originalDigest,
        previousReleaseSha256: manifest.previousReleaseSha256,
        priorMigrationCount: manifest.priorMigrationCount,
        priorMigrationLedgerDigest: manifest.priorMigrationLedgerDigest,
      },
    );
  } finally {
    await rm(trialDir, { recursive: true, force: true }).catch(() => {});
  }

  // Verify pre-upgrade object-storage dependencies are intact and account for
  // any post-upgrade object-storage additions (e.g. Dance submission media).
  const currentObjects = await collectObjectStorageInventory(options.objectsRoot);
  const currentByPath = new Map(currentObjects.map((o) => [o.relativePath, o]));
  const priorPaths = new Set<string>();
  for (const requiredObj of manifest.objectInventory) {
    priorPaths.add(requiredObj.relativePath);
    const liveObj = currentByPath.get(requiredObj.relativePath);
    insist(
      options.predecessorOwnsObjects === true ||
        (liveObj !== undefined &&
          liveObj.size === requiredObj.size &&
          liveObj.sha256 === requiredObj.sha256),
      "web2_restore_pre_upgrade_object_missing_or_changed",
      409,
    );
  }
  const postUpgradeAddedObjects = currentObjects.filter(
    (o) => !priorPaths.has(o.relativePath),
  );

  return {
    backupDir,
    manifest,
    manifestSha256: actualManifestSha256,
    objectDiff: {
      preUpgradeObjectsVerified: manifest.objectInventory.length,
      postUpgradeAddedObjects,
    },
  };
}

/** Preserve current successor database, control files, upgrade receipts, and
 * object-storage diff under private custody BEFORE replacing stateRoots.database. */
export async function preserveSuccessorStateForRestore(options: {
  preservedRoot: string;
  restoreId: string;
  snapshotSubdir?: string;
  installationId: string;
  backupManifestSha256: string;
  databaseRoot: string;
  controlFilesToSnapshot: Array<{ label: string; path: string }>;
  objectDiff: {
    preUpgradeObjectsVerified: number;
    postUpgradeAddedObjects: ObjectInventoryRecord[];
  };
}): Promise<{
  preservedDir: string;
  manifestPath: string;
  manifestSha256: string;
  manifest: PreservedSuccessorManifest;
}> {
  await ensurePrivateDir(options.preservedRoot);
  const subdir = options.snapshotSubdir ?? options.restoreId;
  const preservedDir = join(options.preservedRoot, subdir);
  const existingManifestPath = join(
    preservedDir,
    "web2-preserved-successor.json",
  );
  try {
    const rawExisting = await readFile(existingManifestPath, "utf8");
    const parsed = JSON.parse(rawExisting) as PreservedSuccessorManifest;
    if (
      parsed.schema === "pirate.web2-restore-preserved-successor/1" &&
      parsed.restoreId === options.restoreId &&
      parsed.backupManifestSha256 === options.backupManifestSha256
    ) {
      return {
        preservedDir,
        manifestPath: existingManifestPath,
        manifestSha256: sha256String(rawExisting),
        manifest: parsed,
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  await ensurePrivateDir(options.preservedRoot);
  await cleanupStaleBackupStagingDirectories(
    options.preservedRoot,
    subdir,
  );
  const stagingDir = join(
    options.preservedRoot,
    `.staging-${subdir}-${randomBytes(6).toString("hex")}`,
  );
  try {
    await ensurePrivateDir(stagingDir);
    const dbSnapRoot = join(stagingDir, "database");
    const ctrlSnapRoot = join(stagingDir, "control-files");
    await ensurePrivateDir(dbSnapRoot);
    await ensurePrivateDir(ctrlSnapRoot);

    const dbRelFiles = await collectRegularFilesSorted(options.databaseRoot);
    const databaseFiles: BackupFileRecord[] = [];
    for (const relPath of dbRelFiles) {
      if (isSqliteSidecar(relPath)) continue;
      const src = join(options.databaseRoot, relPath);
      const dst = join(dbSnapRoot, relPath);
      if (isSqliteMainFile(relPath)) {
        const snap = await snapshotSqliteFileQuiesced(src, dst);
        databaseFiles.push({
          relativePath: relPath,
          backupRelPath: join("database", relPath).replace(/\\/g, "/"),
          size: snap.size,
          sha256: snap.sha256,
          kind: "sqlite",
        });
      } else {
        const copied = await copyPrivateFileVerified(src, dst);
        databaseFiles.push({
          relativePath: relPath,
          backupRelPath: join("database", relPath).replace(/\\/g, "/"),
          size: copied.size,
          sha256: copied.sha256,
          kind: "other",
        });
      }
    }

    const controlFiles: PreservedSuccessorManifest["controlFiles"] = [];
    for (const item of options.controlFilesToSnapshot) {
      try {
        const st = await lstat(item.path);
        if (!st.isFile() || st.isSymbolicLink()) continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw err;
      }
      const backupRelPath =
        item.label === "ingressCaddyfile"
          ? "control-files/ingressCaddyfile.caddyfile"
          : `control-files/${item.label}.json`;
      const copied = await copyPrivateFileVerified(
        item.path,
        join(stagingDir, backupRelPath),
      );
      controlFiles.push({
        label: item.label,
        originalPath: item.path,
        backupRelPath,
        size: copied.size,
        sha256: copied.sha256,
      });
    }

    const manifest: PreservedSuccessorManifest = {
      schema: "pirate.web2-restore-preserved-successor/1",
      preservedAt: new Date().toISOString(),
      restoreId: options.restoreId,
      installationId: options.installationId,
      backupManifestSha256: options.backupManifestSha256,
      databaseFiles,
      controlFiles,
      objectStorageAccounting: {
        preUpgradeObjectsVerified: options.objectDiff.preUpgradeObjectsVerified,
        postUpgradeAddedObjects: options.objectDiff.postUpgradeAddedObjects,
        postUpgradeObjectsRetainedOnDisk: true,
        rewoundDatabaseNote:
          "Active SQLite database was rewound to the verified pre-migration backup; all post-upgrade database writes (including any post-upgrade Dance submissions) are preserved in this snapshot directory, and any post-upgrade object-storage files remain intact on disk as unreferenced post-upgrade artifacts.",
      },
    };
    const { sha256: manifestSha256 } = await writeAtomicPrivateJsonFile(
      join(stagingDir, "web2-preserved-successor.json"),
      manifest,
    );
    await rm(preservedDir, { recursive: true, force: true }).catch(() => {});
    await rename(stagingDir, preservedDir);
    await syncDirectory(options.preservedRoot);
    return {
      preservedDir,
      manifestPath: existingManifestPath,
      manifestSha256,
      manifest,
    };
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export interface RestoreSwapDurableEvidence {
  state: "not_started" | "mid_swap" | "swapped" | "ambiguous";
  oldDirExists: boolean;
  stageDirExists: boolean;
  databaseRootExists: boolean;
  matchesBackupExact: boolean;
  liveAppDbState: "successor" | "predecessor" | "ambiguous";
}

/** Determine whether the restore database swap has started or completed using
 * durable on-disk evidence (sibling .restore-db-old-<restoreId>, databaseRoot
 * existence, backup byte-match, and live SQLite _pirate_web2_schema +
 * _pirate_linux_migrations ledger), never the journal phase label alone. */
export async function inspectRestoreSwapEvidence(options: {
  databaseRoot: string;
  restoreId: string;
  manifest: Web2PreMigrationBackupManifest;
}): Promise<RestoreSwapDurableEvidence> {
  const parentDir = dirname(options.databaseRoot);
  const stageDir = join(parentDir, `.restore-db-stage-${options.restoreId}`);
  const oldDir = join(parentDir, `.restore-db-old-${options.restoreId}`);
  const exists = async (p: string): Promise<boolean> => {
    try {
      await lstat(p);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw err;
    }
  };
  const oldDirExists = await exists(oldDir);
  const stageDirExists = await exists(stageDir);
  const databaseRootExists = await exists(options.databaseRoot);

  let matchesBackupExact = false;
  let liveAppDbState: "successor" | "predecessor" | "ambiguous" = "ambiguous";

  if (databaseRootExists) {
    try {
      const liveFiles = await collectRegularFilesSorted(options.databaseRoot);
      const expectedFiles = options.manifest.databaseFiles
        .map((f) => f.relativePath)
        .sort();
      if (JSON.stringify(liveFiles) === JSON.stringify(expectedFiles)) {
        let allEqual = true;
        for (const entry of options.manifest.databaseFiles) {
          const bytes = await readFile(
            join(options.databaseRoot, entry.relativePath),
          );
          if (
            bytes.byteLength !== entry.size ||
            sha256Buffer(bytes) !== entry.sha256
          ) {
            allEqual = false;
            break;
          }
        }
        matchesBackupExact = allEqual;
      }
    } catch {
      matchesBackupExact = false;
    }

    const appDbFull = join(
      options.databaseRoot,
      options.manifest.applicationDatabaseRelPath,
    );
    if (await exists(appDbFull)) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(appDbFull, { readOnly: true });
        const schemaRow = db
          .prepare(
            "SELECT release_sha256 FROM _pirate_web2_schema WHERE singleton = 1",
          )
          .get() as { release_sha256?: string } | undefined;
        const migCount = (
          db
            .prepare("SELECT COUNT(*) AS c FROM _pirate_linux_migrations")
            .get() as { c: number }
        ).c;
        const expectedPriorCount = options.manifest.priorMigrationCount;
        const expectedSuccCount =
          expectedPriorCount + options.manifest.appendedMigrations.length;
        if (
          schemaRow?.release_sha256 === options.manifest.targetReleaseSha256 &&
          migCount === expectedSuccCount
        ) {
          liveAppDbState = "successor";
        } else if (
          schemaRow?.release_sha256 ===
            options.manifest.previousReleaseSha256 &&
          migCount === expectedPriorCount
        ) {
          liveAppDbState = "predecessor";
        }
      } catch {
        liveAppDbState = "ambiguous";
      } finally {
        db?.close();
      }
    }
  }

  let state: RestoreSwapDurableEvidence["state"];
  if (oldDirExists || !databaseRootExists) {
    state = "mid_swap";
  } else if (matchesBackupExact) {
    state = "swapped";
  } else if (liveAppDbState !== "ambiguous") {
    // A new version that failed before its migration leaves the predecessor's
    // database. The backup was written compact, so its bytes differ from it.
    state = "not_started";
  } else {
    state = "ambiguous";
  }

  return {
    state,
    oldDirExists,
    stageDirExists,
    databaseRootExists,
    matchesBackupExact,
    liveAppDbState,
  };
}

/** Atomically replace stateRoots.database with the verified backup database
 * files using a sibling staging directory on the same filesystem. Safe and
 * resumable across crashes at any rename boundary. */
export async function swapDatabaseDirectoryAtomically(options: {
  backupDir: string;
  manifest: Web2PreMigrationBackupManifest;
  databaseRoot: string;
  restoreId: string;
  injectCrashAfterMoveOld?: boolean;
}): Promise<void> {
  const parentDir = dirname(options.databaseRoot);
  const stageDir = join(parentDir, `.restore-db-stage-${options.restoreId}`);
  const oldDir = join(parentDir, `.restore-db-old-${options.restoreId}`);

  // If a prior interrupted run already renamed stageDir -> databaseRoot, verify
  // active databaseRoot matches the backup digests and just clean up oldDir.
  const activeMatchesBackup = async (): Promise<boolean> => {
    try {
      const liveFiles = await collectRegularFilesSorted(options.databaseRoot);
      const expectedFiles = options.manifest.databaseFiles
        .map((f) => f.relativePath)
        .sort();
      if (JSON.stringify(liveFiles) !== JSON.stringify(expectedFiles)) {
        return false;
      }
      for (const entry of options.manifest.databaseFiles) {
        const bytes = await readFile(join(options.databaseRoot, entry.relativePath));
        if (bytes.byteLength !== entry.size || sha256Buffer(bytes) !== entry.sha256) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  };

  if (await activeMatchesBackup()) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    await rm(oldDir, { recursive: true, force: true }).catch(() => {});
    await syncDirectory(parentDir);
    return;
  }

  // Stage a fresh verified copy of the backup database files on the same fs.
  await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  await ensurePrivateDir(stageDir);
  for (const entry of options.manifest.databaseFiles) {
    const src = join(options.backupDir, entry.backupRelPath);
    const dst = join(stageDir, entry.relativePath);
    const copied = await copyPrivateFileVerified(src, dst);
    insist(
      copied.size === entry.size && copied.sha256 === entry.sha256,
      "web2_restore_stage_digest_mismatch",
      409,
    );
  }
  await syncDirectory(stageDir);

  // Move live databaseRoot aside if still present (may already be absent if
  // crashed right after moving databaseRoot -> oldDir on a previous attempt).
  let liveExists = true;
  try {
    await lstat(options.databaseRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") liveExists = false;
    else throw err;
  }
  if (liveExists) {
    await rm(oldDir, { recursive: true, force: true }).catch(() => {});
    await rename(options.databaseRoot, oldDir);
    await syncDirectory(parentDir);
  }

  if (options.injectCrashAfterMoveOld) {
    throw Error("injected_restore_crash_during_database_swap");
  }

  await rename(stageDir, options.databaseRoot);
  await syncDirectory(parentDir);
  await rm(oldDir, { recursive: true, force: true }).catch(() => {});
  await syncDirectory(parentDir);
}
