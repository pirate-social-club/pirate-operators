import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "../harness/local-miniflare.ts";
import {
  managedWeb2ServicesPackage,
  writeManagedWeb2ServicesPackage,
} from "../harness/managed-package.ts";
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
import { canonical, hashText } from "../packages/community/common.ts";
import {
  ownerBudgetKey,
  ownerGrantDigest,
  reserveOwnerBudget,
  settleOwnerBudget,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
import {
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
  revokeManagedPublishingAdmission,
  selectionFor,
  type ManagedPublishingConfiguration,
} from "../packages/release/managed-publishing-admission.ts";
import { configuredPublishingAdmission } from "../services/managed-publishing-admission.ts";

test("in-place D1 window-rotation migration from package output is idempotent, matches fresh D1 schema, and preserves every launch1 row byte-for-byte", async () => {
  const f = await managedServicesFixture();
  const work = await mkdtemp(join(tmpdir(), "pirate-rotation-pkg-"));
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(null, { status: 404 }); } };",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB", "FRESH"],
  });
  try {
    const db = await mf.getD1Database("DB");
    const freshDb = await mf.getD1Database("FRESH");
    const pkgInputs = f.packageInputs();
    const builtPkg = await managedWeb2ServicesPackage(
      {
        prefix: "pirate-rotation-test-pkg",
        planId: hashText("managed-publishing-window-rotation-test-plan"),
        publishing: pkgInputs.publishing,
        recognition: pkgInputs.recognition,
        trust: pkgInputs.trust,
        admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
        admissionWindowRotationMigrationName:
          LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
        recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
      },
      await ownedManagedPackageDependencies(),
    );
    const pkgCwd = await writeManagedWeb2ServicesPackage(
      join(work, "pkg"),
      builtPkg,
    );
    const packageMigrationsDir = join(pkgCwd, "migrations");
    const rotationMigrationFile = join(
      packageMigrationsDir,
      LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
    );

    // Seed DB with launch1's exact 0001..0005 history through Alchemy's engine.
    const launch1Seed = await applyLaunch1BaseMigrationsThroughAlchemy(
      db,
      packageMigrationsDir,
    );
    assert.equal(
      launch1Seed.hashes[LAUNCH1_ADMISSION_MIGRATION_NAME],
      LAUNCH1_ADMISSION_0005_SHA256,
    );

    const pkg = pkgInputs;
    const r1 = f.registration;
    const sel1 = selectionFor(r1);
    const attachedAt = Math.floor(Date.now() / 1000);

    // Populate launch1-shaped state under the old schema via real provisioning
    // + attachment + a settled historical song reservation.
    await provisionManagedPublishingInputs(db, pkg.publishing, pkg.trust);
    await db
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
    const jobId = "launch1-historical-job-1";
    await reserveOwnerBudget(
      db,
      r1.grant,
      "songs",
      `owner-song:${jobId}`,
      hashText("launch1-song-request"),
      "1",
    );
    await settleOwnerBudget(db, r1.grant, "songs", `owner-song:${jobId}`, "1");

    const tables = [
      "managed_publishing_installation",
      "managed_publishing_registrations",
      "managed_publishing_admissions",
      "owner_budget_windows",
      "spending_budgets",
      "spending_reservations",
    ] as const;

    const snapshotAll = async () => {
      const out: Record<string, string> = {};
      for (const table of tables) {
        const { results } = await db
          .prepare(`SELECT rowid, * FROM ${table} ORDER BY rowid`)
          .all();
        out[table] = canonical(results);
      }
      return out;
    };

    const before = await snapshotAll();

    const assertForeignKeysClean = async (label: string) => {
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
    };

    // Run 1: apply the written package's migrations directory through Alchemy's
    // real engine on the populated launch1 D1 (skips 0001..0005, runs 0006).
    const applied = await runAlchemyD1Migrations(db, packageMigrationsDir);
    assert.equal(
      applied.hashes[LAUNCH1_ADMISSION_MIGRATION_NAME],
      LAUNCH1_ADMISSION_0005_SHA256,
    );
    await assertForeignKeysClean("migration run 1");

    const afterRun1 = await snapshotAll();
    for (const table of tables) {
      assert.equal(
        afterRun1[table],
        before[table],
        `table ${table} changed after migration run 1`,
      );
    }

    // Fresh D1 migrated from scratch with the same package reaches identical schema.
    await runAlchemyD1Migrations(freshDb, packageMigrationsDir);
    assert.deepEqual(
      await snapshotSqliteSchema(freshDb),
      await snapshotSqliteSchema(db),
    );

    // Foreign keys and partial unique index are enforced post-migration.
    await assert.rejects(
      db
        .prepare(
          "INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state) VALUES(?,?,?,'active')",
        )
        .bind("duplicate-live-ref", r1.scope.enrollmentId, "{}")
        .run(),
    );

    // Run 2: idempotency on the already-migrated single-window database using
    // the package's emitted 0006 file.
    await applySqliteFileWithAlchemySplitter(db, rotationMigrationFile);
    await assertForeignKeysClean("migration run 2");
    const afterRun2 = await snapshotAll();
    for (const table of tables) {
      assert.equal(
        afterRun2[table],
        before[table],
        `table ${table} changed after migration run 2`,
      );
    }

    // Rotate to Window 2 on the migrated DB and verify Run 3 preserves BOTH windows.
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
    const signed2 = linux.provisionSigner(r2);
    const config2: ManagedPublishingConfiguration = {
      ...pkg.publishing,
      registrations: [signed2],
    };
    await provisionManagedPublishingInputs(
      db,
      config2,
      pkg.trust,
      validFrom2 + 1,
    );

    const beforeRun3 = await snapshotAll();
    const regsAfterRotation = (
      await db
        .prepare(
          "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
        )
        .all<{ admission_reference: string; state: string }>()
    ).results;
    assert.deepEqual(regsAfterRotation, [
      { admission_reference: r1.admissionReference, state: "superseded" },
      { admission_reference: r2.admissionReference, state: "active" },
    ]);

    // Run 3: idempotency when multiple rotated windows already exist for one original_id.
    await applySqliteFileWithAlchemySplitter(db, rotationMigrationFile);
    await assertForeignKeysClean("migration run 3");
    const afterRun3 = await snapshotAll();
    for (const table of tables) {
      assert.equal(
        afterRun3[table],
        beforeRun3[table],
        `table ${table} changed after migration run 3`,
      );
    }
  } finally {
    await mf.dispose();
    await f.close();
    await rm(work, { recursive: true, force: true });
  }
});

test(
  "explicit D1 window rotation keeps expired-window ops readable/replayable, blocks new expired effects, and selects one live admission",
  { timeout: 300_000 },
  async () => {
    const f = await managedServicesFixture({
      typedOwnerAuthorization: true,
      grantSeconds: 95,
      confirmPins: true,
    });
  try {
    const lr = await f.chain.deployLearningResultsV5();
    await f.chain.publishPrivatePracticeRevision(lr);
    await f.setPrivatePracticeTargets({ [f.registration.scope.communityId]: lr });

    // Window 1: attach, complete Song 1 recognition + pin.
    assert.equal((await f.prepare()).status, 200);
    assert.equal((await f.attach()).status, 200);
    const song1 = await f.acceptCanonicalIntent();
    await assert.rejects(f.recognitionClient().reserve(song1));
    const ready1 = await f.waitRecognitionReady(song1);
    assert.equal(ready1.state, "ready");
    const pin1 = await f.pinAudioOriginal(song1);
    assert.equal(pin1.status, 200, await pin1.clone().text());
    assert.equal(
      ((await pin1.json()) as { result: { state: string } }).result.state,
      "confirmed",
    );
    assert.equal(f.pinAdds(), 1);

    // Wait for Window 1 expiry in real D1 clock.
    await f.waitForDatabaseExpiry();
    assert.equal((await f.ownerRequest()).status, 403);

    // Overlapping window and scope-mismatched rotations MUST refuse without mutating D1.
    const regsBeforeRefusals = (
      await f.db
        .prepare("SELECT * FROM managed_publishing_registrations ORDER BY rowid")
        .all()
    ).results;
    await assert.rejects(
      f.provisionRotatedWindow({
        validFrom: f.registration.grant.expiresAt - 10,
        expiresAt: f.registration.grant.expiresAt + 1800,
        deployWorkers: false,
      }),
      /owner_budget_window_overlap/,
    );
    await assert.rejects(
      f.provisionRotatedWindow({
        validFrom: f.registration.grant.expiresAt,
        expiresAt: f.registration.grant.expiresAt + 1800,
        mutate: (r) => {
          r.configurationSha256 = hashText("tampered-config-sha256");
        },
        deployWorkers: false,
      }),
      /managed_original_conflict/,
    );
    assert.deepEqual(
      (
        await f.db
          .prepare("SELECT * FROM managed_publishing_registrations ORDER BY rowid")
          .all()
      ).results,
      regsBeforeRefusals,
    );

    // Valid non-overlapping rotation to Window 2.
    const w2 = await f.provisionRotatedWindow({
      validFrom: f.registration.grant.expiresAt,
      expiresAt: f.registration.grant.expiresAt + 1800,
    });

    // Re-provisioning superseded Window 1 must refuse (never reactivate).
    const pkg = f.packageInputs();
    await assert.rejects(
      provisionManagedPublishingInputs(
        f.db,
        pkg.publishing,
        pkg.trust,
        f.registration.grant.validFrom + 1,
      ),
      /managed_admission_revoked/,
    );

    // Before Window 2 is attached, effect-mode /health refuses (Window 1 is superseded).
    assert.equal((await w2.health()).status, 403);

    // Attach Window 2.
    assert.equal((await w2.prepare()).status, 200);
    assert.equal((await w2.attach()).status, 200);

    // Exactly one current admission is selectable: Window 2 health passes,
    // while Window 1 grant digest fails with 409 managed_selection_changed.
    const w2Health = await w2.health();
    assert.equal(w2Health.status, 200, await w2Health.clone().text());
    const w2HealthJson = (await w2Health.json()) as {
      ownerRelease: {
        configured: boolean;
        grantSha256: string;
        admissionReference: string;
      };
    };
    assert.equal(w2HealthJson.ownerRelease.configured, true);
    assert.equal(w2HealthJson.ownerRelease.grantSha256, w2.registration.grant.sha256);
    assert.equal(
      w2HealthJson.ownerRelease.admissionReference,
      w2.registration.admissionReference,
    );
    assert.equal((await f.ownerRequest()).status, 409);

    // Historical Window 1 operations stay replayable and readable!
    assert.equal((await (await f.reconcile()).json()).state, "attached");
    assert.equal(
      (await (await f.prepare()).json()).selectionDigest,
      f.selection.selectionDigest,
    );
    const status1 = await f.pinAudioStatus(song1);
    assert.equal(status1.status, 200, await status1.clone().text());
    assert.equal(
      ((await status1.json()) as { result: { state: string } }).result.state,
      "confirmed",
    );
    const replay1 = await f.pinAudioOriginal(song1);
    assert.equal(replay1.status, 200, await replay1.clone().text());
    assert.equal(f.pinAdds(), 1);

    // New effects under expired/superseded Window 1 fail closed (gate + SQL fence).
    const w1Gate = f.admissionGate(f.registration);
    const badOp = {
      operationId: "expired-w1-new-effect",
      requestHash: hashText("new-effect-under-superseded-window-1"),
      asset: "pin_adds" as const,
      requested: "1",
    };
    await assert.rejects(w1Gate.reservationCondition(f.registration.grant, badOp));
    await assert.rejects(w1Gate.beforeDispatch(f.registration.grant, badOp));

    // Verify configuredPublishingAdmission.forCommunity selects Window 2 in effect
    // mode and Window 1 in read mode for song1.jobId.
    const service = configuredPublishingAdmission({
      DB: f.db,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical({
        ...pkg.publishing,
        registrations: [w2.signed],
        privatePracticeTargets: { [f.registration.scope.communityId]: lr },
      }),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(pkg.trust),
    });
    const selectedEffect = await service.forCommunity(
      f.registration.scope.communityId,
      "effect",
    );
    assert.equal(
      selectedEffect.admissionReference,
      w2.registration.admissionReference,
    );
    const selectedHistorical = await service.forCommunity(
      f.registration.scope.communityId,
      "read",
      song1.jobId,
    );
    assert.equal(
      selectedHistorical.admissionReference,
      f.registration.admissionReference,
    );

    // Switch host to Window 2's fresh OwnerAuthorization and prove NEW Song 2
    // completes recognition + pin cleanly under Window 2!
    await w2.activateHostWindow();
    const song2 = await f.acceptCanonicalIntent(1);
    assert.notEqual(song2.jobId, song1.jobId);
    await assert.rejects(f.recognitionClient().reserve(song2));
    const ready2 = await f.waitRecognitionReady(song2);
    assert.equal(ready2.state, "ready");
    const pin2 = await f.pinAudioOriginal(song2);
    assert.equal(pin2.status, 200, await pin2.clone().text());
    assert.equal(
      ((await pin2.json()) as { result: { state: string } }).result.state,
      "confirmed",
    );
    assert.equal(f.pinAdds(), 2);

    // Confirm both admissions are preserved in D1.
    const allAdmissions = await f.rows();
    assert.equal(allAdmissions.length, 2);
  } finally {
    await f.close();
  }
});

test(
  "F7: atomic single-batch grant rotation recovers from a lost provisioning reply on retry while preserving prior counters and refusing missing ceilings",
  { timeout: 120_000 },
  async () => {
    const f = await managedServicesFixture();
    const work = await mkdtemp(join(tmpdir(), "pirate-f7-lost-reply-"));
    const mf = new Miniflare({
      modules: true,
      script:
        "export default { fetch() { return new Response(null, { status: 404 }); } };",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB"],
    });
    try {
      const inputs = f.packageInputs();
      const deps = await ownedManagedPackageDependencies();
      const pkg = await managedWeb2ServicesPackage(
        {
          prefix: "pirate-f7-lost-reply",
          planId: hashText("f7-lost-reply-test-plan"),
          publishing: inputs.publishing,
          recognition: inputs.recognition,
          trust: inputs.trust,
          admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
          admissionWindowRotationMigrationName:
            LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
          recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
        },
        deps,
      );
      const pkgCwd = await writeManagedWeb2ServicesPackage(
        join(work, "pkg"),
        pkg,
      );
      const db = await mf.getD1Database("DB");
      await runAlchemyD1Migrations(db, join(pkgCwd, "migrations"));

      // Provision Window 1 and record real spending counters in Window 1.
      const r1 = f.registration;
      await provisionManagedPublishingInputs(
        db,
        inputs.publishing,
        inputs.trust,
      );
      await reserveOwnerBudget(
        db,
        r1.grant,
        "songs",
        "owner-song:f7-window-1-job",
        hashText("f7-window-1-song"),
        "1",
      );
      await settleOwnerBudget(
        db,
        r1.grant,
        "songs",
        "owner-song:f7-window-1-job",
        "1",
      );
      const w1Key = ownerBudgetKey(r1.grant, "songs");
      const w1BudgetsBefore = (
        await db
          .prepare(
            "SELECT * FROM spending_budgets WHERE scope=? AND period=? ORDER BY asset",
          )
          .bind(w1Key.scope, w1Key.period)
          .all()
      ).results;
      const w1ReservationsBefore = (
        await db
          .prepare("SELECT * FROM spending_reservations ORDER BY rowid")
          .all()
      ).results;

      // Prepare strictly non-overlapping Window 2 successor.
      const r2 = structuredClone(r1);
      r2.admissionReference = `${r1.admissionReference}:f7-window-2`;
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
      const window2Config = {
        ...inputs.publishing,
        registrations: [linux.provisionSigner(r2)],
      };
      const w2Now = validFrom2 + 1;

      // Simulate a lost D1 reply right after the single provisioning batch commits
      // on the database, before state transitions from 'provisioning' to 'active'.
      let lostBatchCount = 0;
      const lostReplyDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              await target.batch(statements);
              lostBatchCount++;
              throw new Error("simulated_lost_d1_provisioning_reply");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            lostReplyDb,
            window2Config,
            inputs.trust,
            w2Now,
          ),
        /simulated_lost_d1_provisioning_reply/,
      );
      assert.equal(lostBatchCount, 1);

      // Even before retry, the single atomic batch already superseded Window 1,
      // inserted Window 2 as 'provisioning', advanced owner_budget_windows, and
      // claimed all 5 Window 2 ceilings while preserving Window 1 counters.
      const regsMidFlight = (
        await db
          .prepare(
            "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
          )
          .all<{ admission_reference: string; state: string }>()
      ).results;
      assert.deepEqual(regsMidFlight, [
        { admission_reference: r1.admissionReference, state: "superseded" },
        { admission_reference: r2.admissionReference, state: "provisioning" },
      ]);
      const w2Key = ownerBudgetKey(r2.grant, "songs");
      const windowMidFlight = await db
        .prepare(
          "SELECT valid_from, expires_at FROM owner_budget_windows WHERE scope=?",
        )
        .bind(w2Key.scope)
        .first<{ valid_from: number; expires_at: number }>();
      assert.deepEqual(windowMidFlight, {
        valid_from: validFrom2,
        expires_at: expiresAt2,
      });
      assert.equal(
        (
          await db
            .prepare(
              "SELECT asset FROM spending_budgets WHERE scope=? AND period=?",
            )
            .bind(w2Key.scope, w2Key.period)
            .all()
        ).results.length,
        5,
      );

      // Retry against the exact same database completes cleanly and promotes
      // Window 2 to 'active' without resetting any Window 1 counter.
      await provisionManagedPublishingInputs(
        db,
        window2Config,
        inputs.trust,
        w2Now,
      );
      const regsAfterRetry = (
        await db
          .prepare(
            "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
          )
          .all<{ admission_reference: string; state: string }>()
      ).results;
      assert.deepEqual(regsAfterRetry, [
        { admission_reference: r1.admissionReference, state: "superseded" },
        { admission_reference: r2.admissionReference, state: "active" },
      ]);
      const w1BudgetsAfter = (
        await db
          .prepare(
            "SELECT * FROM spending_budgets WHERE scope=? AND period=? ORDER BY asset",
          )
          .bind(w1Key.scope, w1Key.period)
          .all()
      ).results;
      const w1ReservationsAfter = (
        await db
          .prepare("SELECT * FROM spending_reservations ORDER BY rowid")
          .all()
      ).results;
      assert.deepEqual(w1BudgetsAfter, w1BudgetsBefore);
      assert.deepEqual(w1ReservationsAfter, w1ReservationsBefore);

      // Negative guard: if established ceilings are genuinely missing on retry,
      // provisioning must still refuse with managed_provisioning_unknown (503).
      await db
        .prepare(
          "DELETE FROM spending_budgets WHERE scope=? AND period=? AND asset='songs'",
        )
        .bind(w2Key.scope, w2Key.period)
        .run();
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            db,
            window2Config,
            inputs.trust,
            w2Now,
          ),
        /managed_provisioning_unknown/,
      );

      // Negative guard (t4v R2 P2): rotating past an explicitly 'revoked' prior
      // registration for the same original must be refused with 409 managed_original_conflict.
      await revokeManagedPublishingAdmission(
        db,
        r2.admissionReference,
        "revoked",
      );
      const r3 = structuredClone(r2);
      r3.admissionReference = `${r1.admissionReference}:f7-window-3-after-revoked`;
      const validFrom3 = expiresAt2;
      const expiresAt3 = validFrom3 + 1800;
      r3.grant = validateOwnerGrant({
        ...r3.grant,
        validFrom: validFrom3,
        expiresAt: expiresAt3,
        sha256: ownerGrantDigest({
          ...r3.grant,
          validFrom: validFrom3,
          expiresAt: expiresAt3,
        }),
      });
      const regsBeforeRevokedRotate = (
        await db
          .prepare(
            "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
          )
          .all()
      ).results;
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            db,
            {
              ...inputs.publishing,
              registrations: [linux.provisionSigner(r3)],
            },
            inputs.trust,
            validFrom3 + 1,
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string; status?: number }).code ===
            "managed_original_conflict" &&
          (err as { code?: string; status?: number }).status === 409,
      );
      assert.deepEqual(
        (
          await db
            .prepare(
              "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
            )
            .all()
        ).results,
        regsBeforeRevokedRotate,
      );
    } finally {
      await mf.dispose();
      await f.close();
      await rm(work, { recursive: true, force: true });
    }
  },
);

test(
  "delta F1/F2: concurrent revocation before batch and disabled successor preflight leave registrations and ledger unchanged",
  { timeout: 120_000 },
  async () => {
    const f = await managedServicesFixture();
    const work = await mkdtemp(join(tmpdir(), "pirate-delta-f1-f2-"));
    const mf = new Miniflare({
      modules: true,
      script:
        "export default { fetch() { return new Response(null, { status: 404 }); } };",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB_DISABLED", "DB_REVOKED_ACTIVE", "DB_REVOKED_DISABLED", "DB_DISABLED_ACTIVE"],
    });
    const snapshotLedger = async (db: D1Database) => ({
      registrations: (
        await db
          .prepare(
            "SELECT rowid, * FROM managed_publishing_registrations ORDER BY rowid",
          )
          .all()
      ).results,
      admissions: (
        await db
          .prepare(
            "SELECT rowid, * FROM managed_publishing_admissions ORDER BY rowid",
          )
          .all()
      ).results,
      windows: (
        await db
          .prepare("SELECT * FROM owner_budget_windows ORDER BY scope")
          .all()
      ).results,
      budgets: (
        await db
          .prepare(
            "SELECT * FROM spending_budgets ORDER BY scope, period, asset",
          )
          .all()
      ).results,
      reservations: (
        await db
          .prepare("SELECT rowid, * FROM spending_reservations ORDER BY rowid")
          .all()
      ).results,
    });
    try {
      const inputs = f.packageInputs();
      const deps = await ownedManagedPackageDependencies();
      const pkg = await managedWeb2ServicesPackage(
        {
          prefix: "pirate-delta-f1-f2",
          planId: hashText("delta-f1-f2-test-plan"),
          publishing: inputs.publishing,
          recognition: inputs.recognition,
          trust: inputs.trust,
          admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
          admissionWindowRotationMigrationName:
            LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
          recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
        },
        deps,
      );
      const pkgCwd = await writeManagedWeb2ServicesPackage(
        join(work, "pkg"),
        pkg,
      );
      const migrationsDir = join(pkgCwd, "migrations");

      const r1 = f.registration;
      const validFrom2 = r1.grant.expiresAt;
      const expiresAt2 = validFrom2 + 1800;
      const makeSuccessor = (suffix: string) => {
        const next = structuredClone(r1);
        next.admissionReference = `${r1.admissionReference}:${suffix}`;
        next.grant = validateOwnerGrant({
          ...next.grant,
          validFrom: validFrom2,
          expiresAt: expiresAt2,
          sha256: ownerGrantDigest({
            ...next.grant,
            validFrom: validFrom2,
            expiresAt: expiresAt2,
          }),
        });
        return next;
      };
      const linux = await f.linuxInputs();
      const w2Now = validFrom2 + 1;

      // Finding 2: a disabled incoming admission reference must be refused with
      // 403 managed_admission_revoked before any rotation writes, leaving all
      // registration and ledger tables byte-for-byte unchanged and allowing a
      // corrected successor reference to rotate cleanly afterwards.
      const dbDisabled = await mf.getD1Database("DB_DISABLED");
      await runAlchemyD1Migrations(dbDisabled, migrationsDir);
      await provisionManagedPublishingInputs(
        dbDisabled,
        inputs.publishing,
        inputs.trust,
      );
      await new ManagedPublishingJournal(dbDisabled, inputs.publishing).prepare(r1);
      await reserveOwnerBudget(
        dbDisabled,
        r1.grant,
        "songs",
        "owner-song:delta-f2-w1",
        hashText("delta-f2-w1-song"),
        "1",
      );
      await settleOwnerBudget(
        dbDisabled,
        r1.grant,
        "songs",
        "owner-song:delta-f2-w1",
        "1",
      );
      const disabledBefore = await snapshotLedger(dbDisabled);
      const r2Disabled = makeSuccessor("delta-f2-disabled");
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            dbDisabled,
            {
              ...inputs.publishing,
              registrations: [linux.provisionSigner(r2Disabled)],
              disabledAdmissionReferences: [r2Disabled.admissionReference],
            },
            inputs.trust,
            w2Now,
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string; status?: number }).code ===
            "managed_admission_revoked" &&
          (err as { code?: string; status?: number }).status === 403,
      );
      assert.equal(
        canonical(await snapshotLedger(dbDisabled)),
        canonical(disabledBefore),
        "refused disabled successor must leave registrations and ledger byte-for-byte unchanged",
      );
      const r2Clean = makeSuccessor("delta-f2-corrected");
      await provisionManagedPublishingInputs(
        dbDisabled,
        {
          ...inputs.publishing,
          registrations: [linux.provisionSigner(r2Clean)],
          disabledAdmissionReferences: [r2Disabled.admissionReference],
        },
        inputs.trust,
        w2Now,
      );
      const regsAfterCorrected = (
        await dbDisabled
          .prepare(
            "SELECT admission_reference, state FROM managed_publishing_registrations ORDER BY rowid",
          )
          .all<{ admission_reference: string; state: string }>()
      ).results;
      assert.deepEqual(regsAfterCorrected, [
        { admission_reference: r1.admissionReference, state: "superseded" },
        { admission_reference: r2Clean.admissionReference, state: "active" },
      ]);

      // Finding 1a: revocation of the active predecessor committed between the
      // pre-batch read and db.batch() must prevent supersession, successor
      // insertion, budget window advancement, and ceiling creation.
      const dbRevokedActive = await mf.getD1Database("DB_REVOKED_ACTIVE");
      await runAlchemyD1Migrations(dbRevokedActive, migrationsDir);
      await provisionManagedPublishingInputs(
        dbRevokedActive,
        inputs.publishing,
        inputs.trust,
      );
      await reserveOwnerBudget(
        dbRevokedActive,
        r1.grant,
        "songs",
        "owner-song:delta-f1a-w1",
        hashText("delta-f1a-w1-song"),
        "1",
      );
      await settleOwnerBudget(
        dbRevokedActive,
        r1.grant,
        "songs",
        "owner-song:delta-f1a-w1",
        "1",
      );
      const f1aBefore = await snapshotLedger(dbRevokedActive);
      const r2F1a = makeSuccessor("delta-f1a-raced");
      const w2KeyF1a = ownerBudgetKey(r2F1a.grant, "songs");
      let f1aInjected = 0;
      const racedActiveDb = new Proxy(dbRevokedActive, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (f1aInjected === 0) {
                f1aInjected++;
                await revokeManagedPublishingAdmission(
                  target,
                  r1.admissionReference,
                  "revoked",
                );
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            racedActiveDb,
            {
              ...inputs.publishing,
              registrations: [linux.provisionSigner(r2F1a)],
            },
            inputs.trust,
            w2Now,
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string; status?: number }).code ===
            "managed_original_conflict" &&
          (err as { code?: string; status?: number }).status === 409,
      );
      assert.equal(f1aInjected, 1);
      const f1aAfter = await snapshotLedger(dbRevokedActive);
      assert.deepEqual(
        f1aAfter.registrations.map((row) => ({
          admission_reference: (row as { admission_reference: string })
            .admission_reference,
          state: (row as { state: string }).state,
        })),
        [{ admission_reference: r1.admissionReference, state: "revoked" }],
      );
      assert.equal(canonical(f1aAfter.windows), canonical(f1aBefore.windows));
      assert.equal(canonical(f1aAfter.budgets), canonical(f1aBefore.budgets));
      assert.equal(
        canonical(f1aAfter.reservations),
        canonical(f1aBefore.reservations),
      );
      assert.equal(
        (
          await dbRevokedActive
            .prepare(
              "SELECT asset FROM spending_budgets WHERE scope=? AND period=?",
            )
            .bind(w2KeyF1a.scope, w2KeyF1a.period)
            .all()
        ).results.length,
        0,
      );
      assert.deepEqual(
        (await dbRevokedActive.prepare("PRAGMA foreign_key_check").all())
          .results,
        [],
      );

      // Finding 1b: revocation of a disabled predecessor (priorActive === undefined)
      // committed between the read and db.batch() must also refuse insertion and
      // leave the successor and its budget window absent.
      const dbRevokedDisabled = await mf.getD1Database("DB_REVOKED_DISABLED");
      await runAlchemyD1Migrations(dbRevokedDisabled, migrationsDir);
      await provisionManagedPublishingInputs(
        dbRevokedDisabled,
        inputs.publishing,
        inputs.trust,
      );
      await revokeManagedPublishingAdmission(
        dbRevokedDisabled,
        r1.admissionReference,
        "disabled",
      );
      const f1bBefore = await snapshotLedger(dbRevokedDisabled);
      const r2F1b = makeSuccessor("delta-f1b-raced");
      const w2KeyF1b = ownerBudgetKey(r2F1b.grant, "songs");
      let f1bInjected = 0;
      const racedDisabledDb = new Proxy(dbRevokedDisabled, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (f1bInjected === 0) {
                f1bInjected++;
                await revokeManagedPublishingAdmission(
                  target,
                  r1.admissionReference,
                  "revoked",
                );
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            racedDisabledDb,
            {
              ...inputs.publishing,
              registrations: [linux.provisionSigner(r2F1b)],
            },
            inputs.trust,
            w2Now,
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string; status?: number }).code ===
            "managed_original_conflict" &&
          (err as { code?: string; status?: number }).status === 409,
      );
      assert.equal(f1bInjected, 1);
      const f1bAfter = await snapshotLedger(dbRevokedDisabled);
      assert.deepEqual(
        f1bAfter.registrations.map((row) => ({
          admission_reference: (row as { admission_reference: string })
            .admission_reference,
          state: (row as { state: string }).state,
        })),
        [{ admission_reference: r1.admissionReference, state: "revoked" }],
      );
      assert.equal(canonical(f1bAfter.windows), canonical(f1bBefore.windows));
      assert.equal(canonical(f1bAfter.budgets), canonical(f1bBefore.budgets));
      assert.equal(
        (
          await dbRevokedDisabled
            .prepare(
              "SELECT asset FROM spending_budgets WHERE scope=? AND period=?",
            )
            .bind(w2KeyF1b.scope, w2KeyF1b.period)
            .all()
        ).results.length,
        0,
      );

      // Finding 1c: when replacing an active predecessor, disabling it between
      // the read and db.batch() prevents the expected active -> superseded
      // transition, so insertion and ledger writes must not occur.
      const dbDisabledActive = await mf.getD1Database("DB_DISABLED_ACTIVE");
      await runAlchemyD1Migrations(dbDisabledActive, migrationsDir);
      await provisionManagedPublishingInputs(
        dbDisabledActive,
        inputs.publishing,
        inputs.trust,
      );
      const f1cBefore = await snapshotLedger(dbDisabledActive);
      const r2F1c = makeSuccessor("delta-f1c-raced");
      let f1cInjected = 0;
      const racedDisableActiveDb = new Proxy(dbDisabledActive, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (f1cInjected === 0) {
                f1cInjected++;
                await revokeManagedPublishingAdmission(
                  target,
                  r1.admissionReference,
                  "disabled",
                );
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(
        () =>
          provisionManagedPublishingInputs(
            racedDisableActiveDb,
            {
              ...inputs.publishing,
              registrations: [linux.provisionSigner(r2F1c)],
            },
            inputs.trust,
            w2Now,
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string; status?: number }).code ===
            "managed_original_conflict" &&
          (err as { code?: string; status?: number }).status === 409,
      );
      assert.equal(f1cInjected, 1);
      const f1cAfter = await snapshotLedger(dbDisabledActive);
      assert.deepEqual(
        f1cAfter.registrations.map((row) => ({
          admission_reference: (row as { admission_reference: string })
            .admission_reference,
          state: (row as { state: string }).state,
        })),
        [{ admission_reference: r1.admissionReference, state: "disabled" }],
      );
      assert.equal(canonical(f1cAfter.windows), canonical(f1cBefore.windows));
      assert.equal(canonical(f1cAfter.budgets), canonical(f1cBefore.budgets));
    } finally {
      await mf.dispose();
      await f.close();
      await rm(work, { recursive: true, force: true });
    }
  },
);
