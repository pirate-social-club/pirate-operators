import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { Miniflare } from "miniflare";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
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
import { configuredPublishingAdmission } from "../services/managed-publishing-admission.ts";

const wizardRequire = createRequire(
  new URL("../apps/community-wizard/package.json", import.meta.url),
);

async function splitSql(sql: string): Promise<string[]> {
  const owned = createRequire(
    wizardRequire.resolve("@alchemy.run/cloudflare/D1/Database"),
  );
  const parser = await import(
    pathToFileURL(owned.resolve("@alchemy.run/sql/SqlFile")).href
  );
  return parser.splitSqliteStatements(sql);
}

const LEGACY_LAUNCH1_ADMISSION_SCHEMA = `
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

test("in-place D1 window-rotation migration is idempotent and preserves every launch1 row byte-for-byte", async () => {
  const f = await managedServicesFixture({ grantSeconds: 30 });
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(null, { status: 404 }); } };",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  try {
    const db = await mf.getD1Database("DB");
    for (const name of [
      "0001_managed.sql",
      "0002_release_operations.sql",
      "0003_owner_curated.sql",
      "0004_owner_budget_windows.sql",
    ]) {
      const statements = await splitSql(
        await readFile("apps/managed-moderation/migrations/" + name, "utf8"),
      );
      await db.batch(statements.map((s) => db.prepare(s)));
    }
    const legacyStatements = await splitSql(LEGACY_LAUNCH1_ADMISSION_SCHEMA);
    await db.batch(legacyStatements.map((s) => db.prepare(s)));

    const pkg = f.packageInputs();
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

    // Run 1: apply the in-place migration on the populated launch1 schema.
    const migrationSql = await readFile(
      "packages/release/schema/managed-publishing-admission-window-rotation.sql",
      "utf8",
    );
    const migrationStatements = await splitSql(migrationSql);
    await db.batch(migrationStatements.map((s) => db.prepare(s)));
    await assertForeignKeysClean("migration run 1");

    const afterRun1 = await snapshotAll();
    for (const table of tables) {
      assert.equal(
        afterRun1[table],
        before[table],
        `table ${table} changed after migration run 1`,
      );
    }

    // Foreign keys and partial unique index are enforced post-migration.
    await assert.rejects(
      db
        .prepare(
          "INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state) VALUES(?,?,?,'active')",
        )
        .bind("duplicate-live-ref", r1.scope.enrollmentId, "{}")
        .run(),
    );

    // Run 2: idempotency on the already-migrated single-window database.
    await db.batch(migrationStatements.map((s) => db.prepare(s)));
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
    await db.batch(migrationStatements.map((s) => db.prepare(s)));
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
  }
});

test("explicit D1 window rotation keeps expired-window ops readable/replayable, blocks new expired effects, and selects one live admission", async () => {
  const f = await managedServicesFixture({
    typedOwnerAuthorization: true,
    grantSeconds: 65,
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
