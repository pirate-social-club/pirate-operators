import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const wizardRequire = createRequire(
  new URL("../../apps/community-wizard/package.json", import.meta.url),
);

export const LAUNCH1_ADMISSION_MIGRATION_NAME =
  "0005_managed_publishing_admission.sql";
export const LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME =
  "0006_managed_publishing_admission_window_rotation.sql";
export const LAUNCH1_RECOGNITION_MIGRATION_NAME =
  "0001_shared_recognition.sql";
export const LAUNCH1_ADMISSION_0005_SHA256 =
  "b8307810666e9a3820cfc61d77b48bf75b81968116264eca237e89d934132649";

// Exact launch1 0005_managed_publishing_admission.sql (4c9a3162, sha256 b8307810...).
export const LAUNCH1_ADMISSION_0005_SQL = `-- Unnumbered source only. Integrator selects an ordinal and qualifies the
-- Alchemy migration ledger. Requires existing owner budgets; never auto-applied.
CREATE TABLE managed_publishing_installation (
 origin TEXT PRIMARY KEY, epoch TEXT NOT NULL, restore_anchor_sha256 TEXT NOT NULL
);
CREATE TABLE managed_publishing_registrations (
 admission_reference TEXT PRIMARY KEY, original_id TEXT NOT NULL UNIQUE,
 record_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('provisioning','active','revoked','disabled'))
);
CREATE TABLE managed_publishing_admissions (
 original_id TEXT PRIMARY KEY,
 admission_reference TEXT NOT NULL UNIQUE REFERENCES managed_publishing_registrations(admission_reference),
 selection_digest TEXT NOT NULL UNIQUE, selection_json TEXT NOT NULL, registration_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('prepared','attaching','attached')), attached_at INTEGER,
 CHECK((state='attached' AND attached_at IS NOT NULL) OR (state!='attached' AND attached_at IS NULL))
);
`;

async function loadAlchemyMigrationRuntime() {
  const cloudRequire = createRequire(
    wizardRequire.resolve("@alchemy.run/cloudflare/D1/Database"),
  );
  const [Effect, NodeServices, Migrations, SqlFile] = await Promise.all([
    import(pathToFileURL(wizardRequire.resolve("effect/Effect")).href),
    import(
      pathToFileURL(wizardRequire.resolve("@effect/platform-node/NodeServices"))
        .href
    ),
    import(pathToFileURL(cloudRequire.resolve("@alchemy.run/sql/Migrations")).href),
    import(pathToFileURL(cloudRequire.resolve("@alchemy.run/sql/SqlFile")).href),
  ]);
  return { Effect, NodeServices, Migrations, SqlFile };
}

export async function splitAlchemySqliteStatements(
  sql: string,
): Promise<string[]> {
  const { SqlFile } = await loadAlchemyMigrationRuntime();
  return SqlFile.splitSqliteStatements(sql) as string[];
}

export async function applySqliteFileWithAlchemySplitter(
  db: D1Database,
  filePath: string,
): Promise<void> {
  const statements = await splitAlchemySqliteStatements(
    await readFile(filePath, "utf8"),
  );
  if (statements.length > 0) {
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}

/** Runs Alchemy's real migration engine (`@alchemy.run/sql/Migrations` `runMigrations`)
 * against a local Miniflare D1 database using a D1 `SqlExecutor` matching
 * `@alchemy.run/cloudflare/lib/D1/ApplyMigrations.js`. */
export async function runAlchemyD1Migrations(
  db: D1Database,
  migrationsDir: string,
  options: { table?: string } = {},
): Promise<{
  resolved: { dir: string; table: string };
  hashes: Record<string, string>;
}> {
  const { Effect, NodeServices, Migrations, SqlFile } =
    await loadAlchemyMigrationRuntime();
  const executor = {
    dialect: "sqlite" as const,
    query: (sql: string, params?: readonly unknown[]) =>
      Effect.tryPromise({
        try: async () => {
          const rendered =
            params && params.length > 0
              ? (Migrations.inlineSqlParams(sql, params, "sqlite") as string)
              : sql;
          const { results } = await db.prepare(rendered).all();
          return results ?? [];
        },
        catch: (cause: unknown) =>
          new Migrations.MigrationError({
            message: `D1 query failed: ${String(cause)}`,
            cause,
          }),
      }),
    batch: (statements: readonly string[]) =>
      Effect.tryPromise({
        try: async () => {
          const prepared = statements
            .flatMap((sql) => SqlFile.splitSqliteStatements(sql) as string[])
            .map((stmt) => db.prepare(stmt));
          if (prepared.length > 0) await db.batch(prepared);
        },
        catch: (cause: unknown) =>
          new Migrations.MigrationError({
            message: `D1 migration batch failed: ${String(cause)}`,
            cause,
          }),
      }),
  };
  return (await Effect.runPromise(
    Migrations.runMigrations({
      input: {
        dir: migrationsDir,
        ...(options.table ? { table: options.table } : {}),
      },
      stamped: {},
      withExecutor: (use: (exec: typeof executor) => unknown) => use(executor),
    }).pipe(Effect.provide(NodeServices.layer)),
  )) as {
    resolved: { dir: string; table: string };
    hashes: Record<string, string>;
  };
}

/** Creates a temporary launch1-shaped migrations directory (0001..0004 copied
 * from `sourceMigrationsDir` plus exact launch1 0005 sha256 b8307810...), runs
 * Alchemy's real migration engine against `db`, and cleans up the temp dir. */
export async function applyLaunch1BaseMigrationsThroughAlchemy(
  db: D1Database,
  sourceMigrationsDir: string,
  baseFiles: readonly string[] = [
    "0001_managed.sql",
    "0002_release_operations.sql",
    "0003_owner_curated.sql",
    "0004_owner_budget_windows.sql",
  ],
) {
  const computed0005 = createHash("sha256")
    .update(LAUNCH1_ADMISSION_0005_SQL, "utf8")
    .digest("hex");
  if (computed0005 !== LAUNCH1_ADMISSION_0005_SHA256) {
    throw new Error(`launch1_0005_fixture_sha256_mismatch:${computed0005}`);
  }
  const dir = await mkdtemp(join(tmpdir(), "pirate-launch1-migrations-"));
  try {
    for (const name of baseFiles) {
      await copyFile(join(sourceMigrationsDir, name), join(dir, name));
    }
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(dir, LAUNCH1_ADMISSION_MIGRATION_NAME),
      LAUNCH1_ADMISSION_0005_SQL,
      { mode: 0o600 },
    );
    return await runAlchemyD1Migrations(db, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function snapshotSqliteSchema(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT type, name, tbl_name, sql
         FROM sqlite_master
        WHERE name NOT LIKE 'sqlite_%'
          AND name != '__alchemy_migrations'
        ORDER BY type, name`,
    )
    .all<{ type: string; name: string; tbl_name: string; sql: string | null }>();
  return results;
}

export async function makeIsolatedTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}
