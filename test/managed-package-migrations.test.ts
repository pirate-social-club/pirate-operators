import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "../harness/local-miniflare.ts";
import {
  managedWeb2ServicesPackage,
  writeManagedWeb2ServicesPackage,
} from "../harness/managed-package.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import {
  ownerGrantDigest,
  reserveOwnerBudget,
  settleOwnerBudget,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
import {
  provisionManagedPublishingInputs,
  selectionFor,
  type ManagedPublishingConfiguration,
} from "../packages/release/managed-publishing-admission.ts";
import {
  applyLaunch1BaseMigrationsThroughAlchemy,
  applySqliteFileWithAlchemySplitter,
  LAUNCH1_ADMISSION_0005_SHA256,
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
  runAlchemyD1Migrations,
  snapshotSqliteSchema,
} from "./fixtures/alchemy-d1-migrations.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";

const sha256Hex = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

async function assertForeignKeysClean(db: D1Database, label: string) {
  const fk = await db
    .prepare("PRAGMA foreign_keys")
    .first<{ foreign_keys: number }>();
  assert.equal(
    fk?.foreign_keys,
    1,
    `PRAGMA foreign_keys must be ON after ${label}`,
  );
  const fkCheck = await db.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(
    fkCheck.results,
    [],
    `PRAGMA foreign_key_check must return zero rows after ${label}`,
  );
}

test(
  "managed Web2 package ships launch1-compatible 0005 and forward 0006 rotation migration through Alchemy without RewrittenMigrationHistoryError and matches fresh D1 schema",
  { timeout: 120_000 },
  async () => {
    const f = await managedServicesFixture();
    const work = await mkdtemp(join(tmpdir(), "pirate-managed-pkg-mig-"));
    const mf = new Miniflare({
      modules: true,
      script:
        "export default { fetch() { return new Response(null, { status: 404 }); } };",
      compatibilityDate: "2026-08-06",
      d1Databases: ["LAUNCH1", "FRESH"],
    });
    try {
      const inputs = f.packageInputs();
      const deps = await ownedManagedPackageDependencies();
      const basePackageInput = {
        prefix: "pirate-managed-mig-test",
        planId: hashText("managed-package-migrations-test-plan"),
        publishing: inputs.publishing,
        recognition: inputs.recognition,
        trust: inputs.trust,
        admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
        admissionWindowRotationMigrationName:
          LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
        recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
      };
      const pkg = await managedWeb2ServicesPackage(basePackageInput, deps);
      const pkgCwd = await writeManagedWeb2ServicesPackage(
        join(work, "pkg"),
        pkg,
      );
      const packageMigrationsDir = join(pkgCwd, "migrations");

      // 1. Seed LAUNCH1 D1 through Alchemy's real migration engine using exact
      //    launch1 history (0001..0004 + launch1 0005 sha256 b8307810...).
      const launch1Db = await mf.getD1Database("LAUNCH1");
      const seeded = await applyLaunch1BaseMigrationsThroughAlchemy(
        launch1Db,
        packageMigrationsDir,
      );
      assert.equal(
        seeded.hashes[LAUNCH1_ADMISSION_MIGRATION_NAME],
        LAUNCH1_ADMISSION_0005_SHA256,
      );

      // Populate launch1 rows before the forward upgrade.
      const r1 = f.registration;
      const sel1 = selectionFor(r1);
      const attachedAt = Math.floor(Date.now() / 1000);
      await provisionManagedPublishingInputs(
        launch1Db,
        inputs.publishing,
        inputs.trust,
      );
      await launch1Db
        .prepare(
          `INSERT INTO managed_publishing_admissions(original_id,admission_reference,selection_digest,selection_json,registration_json,state,attached_at)
           VALUES(?,?,?,?,?,'attached',?)`,
        )
        .bind(
          r1.scope.enrollmentId,
          r1.admissionReference,
          sel1.selectionDigest,
          canonical(sel1),
          canonical(r1),
          attachedAt,
        )
        .run();
      await reserveOwnerBudget(
        launch1Db,
        r1.grant,
        "songs",
        "owner-song:pkg-mig-job-1",
        hashText("pkg-mig-song-1"),
        "1",
      );
      await settleOwnerBudget(
        launch1Db,
        r1.grant,
        "songs",
        "owner-song:pkg-mig-job-1",
        "1",
      );

      const trackedTables = [
        "managed_publishing_installation",
        "managed_publishing_registrations",
        "managed_publishing_admissions",
        "owner_budget_windows",
        "spending_budgets",
        "spending_reservations",
      ] as const;
      const snapshotRows = async (db: D1Database) => {
        const out: Record<string, string> = {};
        for (const table of trackedTables) {
          const { results } = await db
            .prepare(`SELECT rowid, * FROM ${table} ORDER BY rowid`)
            .all();
          out[table] = canonical(results);
        }
        return out;
      };
      const rowsBeforeUpgrade = await snapshotRows(launch1Db);

      // 2. Run Alchemy's real migration engine directly over the written
      //    package's migrations directory against LAUNCH1 D1. On 2083cf11 this
      //    fails immediately with RewrittenMigrationHistoryError because 0005
      //    was edited in place instead of shipping a forward 0006 migration.
      const upgraded = await runAlchemyD1Migrations(
        launch1Db,
        packageMigrationsDir,
      );
      assert.equal(
        upgraded.hashes[LAUNCH1_ADMISSION_MIGRATION_NAME],
        LAUNCH1_ADMISSION_0005_SHA256,
      );
      assert.ok(
        upgraded.hashes[LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME],
        "package must ship forward 0006 rotation migration",
      );
      await assertForeignKeysClean(launch1Db, "Alchemy launch1 forward upgrade");

      const appliedRows = (
        await launch1Db
          .prepare("SELECT name, hash FROM __alchemy_migrations ORDER BY id")
          .all<{ name: string; hash: string }>()
      ).results;
      assert.deepEqual(
        appliedRows.map((row) => row.name),
        [
          "0001_managed.sql",
          "0002_release_operations.sql",
          "0003_owner_curated.sql",
          "0004_owner_budget_windows.sql",
          LAUNCH1_ADMISSION_MIGRATION_NAME,
          LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
        ],
      );
      assert.equal(
        appliedRows.find((r) => r.name === LAUNCH1_ADMISSION_MIGRATION_NAME)
          ?.hash,
        LAUNCH1_ADMISSION_0005_SHA256,
      );

      // Every launch1 row and rowid is preserved byte-for-byte.
      assert.deepEqual(await snapshotRows(launch1Db), rowsBeforeUpgrade);

      // Verify package metadata, source hashes, and written directory layout.
      const emittedFiles = (await readdir(packageMigrationsDir)).sort();
      assert.deepEqual(emittedFiles, [
        "0001_managed.sql",
        "0002_release_operations.sql",
        "0003_owner_curated.sql",
        "0004_owner_budget_windows.sql",
        LAUNCH1_ADMISSION_MIGRATION_NAME,
        LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
      ]);
      assert.equal(
        sha256Hex(
          await readFile(
            join(packageMigrationsDir, LAUNCH1_ADMISSION_MIGRATION_NAME),
          ),
        ),
        LAUNCH1_ADMISSION_0005_SHA256,
      );
      assert.equal(
        pkg.profile.admissionWindowRotationMigrationName,
        LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
      );
      assert.equal(
        pkg.profile.sourceHashes[
          "packages/release/schema/managed-publishing-admission.sql"
        ],
        `0x${LAUNCH1_ADMISSION_0005_SHA256}`,
      );
      assert.equal(
        pkg.profile.sourceHashes[
          "packages/release/schema/managed-publishing-admission-window-rotation.sql"
        ],
        hashText(
          await readFile(
            join(packageMigrationsDir, LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME),
            "utf8",
          ),
        ),
      );

      // Re-running Alchemy's engine against the upgraded DB is an idempotent no-op.
      await runAlchemyD1Migrations(launch1Db, packageMigrationsDir);
      await assertForeignKeysClean(launch1Db, "Alchemy repeat run");
      assert.deepEqual(await snapshotRows(launch1Db), rowsBeforeUpgrade);

      // Re-applying the shipped 0006 rotation SQL directly is also idempotent.
      await applySqliteFileWithAlchemySplitter(
        launch1Db,
        join(packageMigrationsDir, LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME),
      );
      await assertForeignKeysClean(launch1Db, "direct 0006 idempotency replay");
      assert.deepEqual(await snapshotRows(launch1Db), rowsBeforeUpgrade);

      // 3. Migrate a brand-new FRESH D1 from scratch through Alchemy's engine
      //    using the exact same package migrations directory, and verify both
      //    DBs reach the exact same final schema.
      const freshDb = await mf.getD1Database("FRESH");
      await runAlchemyD1Migrations(freshDb, packageMigrationsDir);
      await assertForeignKeysClean(freshDb, "Alchemy fresh D1 install");
      assert.deepEqual(
        await snapshotSqliteSchema(freshDb),
        await snapshotSqliteSchema(launch1Db),
      );

      // 4. Confirm the upgraded launch1 D1 actually supports Window 2 rotation.
      const r2 = structuredClone(r1);
      r2.admissionReference = `${r1.admissionReference}:window-2`;
      const validFrom2 = r1.grant.expiresAt;
      const expiresAt2 = validFrom2 + 1800;
      r2.grant = validateOwnerGrant({
        ...r2.grant,
        validFrom: validFrom2,
        expiresAt: expiresAt2,
        sha256: ownerGrantDigest({
          ...r2.grant,
          validFrom: validFrom2,
          expiresAt: expiresAt2,
        }),
      });
      const linux = await f.linuxInputs();
      const config2: ManagedPublishingConfiguration = {
        ...inputs.publishing,
        registrations: [linux.provisionSigner(r2)],
      };
      await provisionManagedPublishingInputs(
        launch1Db,
        config2,
        inputs.trust,
        validFrom2 + 1,
      );
      const regs = (
        await launch1Db
          .prepare(
            "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
          )
          .all<{ admission_reference: string; state: string }>()
      ).results;
      assert.deepEqual(regs, [
        { admission_reference: r1.admissionReference, state: "superseded" },
        { admission_reference: r2.admissionReference, state: "active" },
      ]);

      // 5. Validation checks on admissionWindowRotationMigrationName.
      await assert.rejects(
        () =>
          managedWeb2ServicesPackage(
            {
              ...basePackageInput,
              admissionWindowRotationMigrationName: "invalid-name.sql",
            },
            deps,
          ),
        /reviewed_schema_migration_name_required/,
      );
      await assert.rejects(
        () =>
          managedWeb2ServicesPackage(
            {
              ...basePackageInput,
              admissionWindowRotationMigrationName:
                LAUNCH1_ADMISSION_MIGRATION_NAME,
            },
            deps,
          ),
        /managed_migration_name_conflict/,
      );
      await assert.rejects(
        () =>
          managedWeb2ServicesPackage(
            {
              ...basePackageInput,
              admissionWindowRotationMigrationName: "0005_earlier_or_equal.sql",
            },
            deps,
          ),
        /managed_migration_order_invalid/,
      );

      // 6. Negative check: modifying 0005 in place makes Alchemy's real engine
      //    fail with RewrittenMigrationHistoryError.
      const tamperedDir = join(work, "tampered-migrations");
      await cp(packageMigrationsDir, tamperedDir, { recursive: true });
      await writeFile(
        join(tamperedDir, LAUNCH1_ADMISSION_MIGRATION_NAME),
        "-- rewritten in place\n" +
          (await readFile(
            join(tamperedDir, LAUNCH1_ADMISSION_MIGRATION_NAME),
            "utf8",
          )),
        { mode: 0o600 },
      );
      await assert.rejects(
        () => runAlchemyD1Migrations(launch1Db, tamperedDir),
        (error: unknown) => {
          const tagged = error as {
            _tag?: string;
            changed?: string[];
            message?: string;
          };
          return (
            tagged._tag === "RewrittenMigrationHistoryError" &&
            Array.isArray(tagged.changed) &&
            tagged.changed.includes(LAUNCH1_ADMISSION_MIGRATION_NAME) &&
            typeof tagged.message === "string" &&
            tagged.message.includes(
              "Add a new forward migration instead of editing or deleting already-applied files.",
            )
          );
        },
      );
    } finally {
      await mf.dispose();
      await f.close();
      await rm(work, { recursive: true, force: true });
    }
  },
);
