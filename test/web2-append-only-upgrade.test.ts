// Focused offline unit & storage qualification for append-only schema-migrating
// Linux Web2 upgrades (bounded 0022 + 0023 privateDance profile):
// 1. Pure-append SQL top-level statement parser (with trigger BEGIN..END blocks),
//    reviewed profile check, negative DDL/ledger/overlay refusals, and exact
//    b427d02b -> dec6ff5f sqlite_schema equivalence.
// 2. Atomic D1 upgradeWeb2Schema applying 0022+0023 over populated b427d02b
//    state, preserving populated rows & live guards/triggers, idempotent restart,
//    and pre-existing drift & downgrade refusals.
// 3. WAL-backed populated pre-migration backup with uncheckpointed -wal frames,
//    multi-SQLite per-file integrity vs single app-DB checks, trial-restore to a
//    separate directory, private control-file custody, Miniflare R2 object-storage
//    dependency & post-upgrade Dance media accounting, and corrupt/mismatched
//    archive refusals.
import test from "node:test";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import { finishCommunityReturn, recheckCommunityReturn } from "../deploy/linux/community-return-finish.ts";
import { assertStartAllowed, RETURN_GUARD } from "../deploy/linux/maintenance-guard.ts";
import { readReturnedPlan, replaceReturnedPlan, type CommunityReturn } from "../deploy/linux/community-return-plan.ts";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";
import type { Address, Hex } from "viem";
import { scanSessionDescendants } from "../deploy/linux/backend-command.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  parseTopLevelAdditiveSqlStatement,
  REVIEWED_APPEND_ONLY_MIGRATIONS,
  type ReviewedMigration,
  validateAppendOnlyMigrationTransition,
} from "../deploy/linux/web2-append-only-migrations.ts";
import {
  cleanupStaleBackupStagingDirectories,
  collectObjectStorageInventory,
  createAndVerifyPreMigrationBackup,
  inspectQueueStateForRestore,
  readQueueStateSummary,
  verifyAppendOnlySchemaEquivalence,
  verifyPreMigrationBackupArchive,
  type MigrationPlanDocument,
} from "../deploy/linux/web2-append-only-backup.ts";
import maintenanceBootstrap from "../deploy/linux/maintenance.bootstrap.mjs";
import {
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../packages/community/native-business-binding.ts";
import { requirePaidLivePlan } from "../deploy/linux/web2-live-paid-ledger.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { makeUpMigration } from "./fixtures/web2-next-migration.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import type {
  Web2NativeOriginal,
  Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";

const REPO_ROOT = process.cwd();
const MIGRATIONS_DIR = join(
  REPO_ROOT,
  "apps/community-wizard/infra/migrations",
);
/** The b427d02b schema. Frozen because CI's shallow checkout lacks that commit. */
const B427D02B_SCHEMA = join(REPO_ROOT, "test/fixtures/web2-schema-b427d02b");

const sha256Text = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

function buildMigrationPlanDoc(options: {
  privateDance: boolean;
  studyGraderV5?: boolean;
  liveSwarm?: boolean;
  livePaid?: boolean;
  quicknet?: boolean;
  drawingSender?: boolean;
  current?: boolean;
  frozenSchema: string | null;
  releaseSha256: string;
}): MigrationPlanDocument {
  const allNames = options.frozenSchema
    ? (JSON.parse(
        readFileSync(join(options.frozenSchema, "migrations.json"), "utf8"),
      ) as string[])
    : execFileSync("ls", ["-1", MIGRATIONS_DIR], {
        encoding: "utf8",
      })
        .trim()
        .split("\n");
  // Historical releases end before the first mandatory song migration.
  const selectedNames = communityMigrations(options.current ? allNames : allNames.filter(name => name < "0033"), {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
    ...(options.privateDance ? { privateDance: true } : {}),
    ...(options.liveSwarm ? { liveSwarm: true } : {}),
    ...(options.livePaid ? { livePaid: true } : {}),
    ...(options.quicknet ? { quicknet: true } : {}),
    ...(options.drawingSender ? { drawingSender: true } : {}),
    ...(options.studyGraderV5 ? { studyGraderV5: true } : {}),
  });
  const migrations = JSON.parse(
    execFileSync(
      "python3",
      [
        "-B",
        join(REPO_ROOT, "deploy/linux/split-migrations.py"),
        MIGRATIONS_DIR,
        JSON.stringify(selectedNames),
      ],
      { encoding: "utf8" },
    ),
  ) as MigrationPlanDocument["migrations"];
  const overlaySpecs = [
    [
      "packages/community/catalog-phase-rebuild.sql",
      "-- catalog-phase-statement\n",
    ],
    [
      "packages/community/catalog-obligation.sql",
      "-- catalog-obligation-statement\n",
    ],
    [
      "packages/community/native-business.sql",
      "-- native-transition-statement\n",
    ],
  ] as const;
  const overlays = overlaySpecs.map(([name, sep]) => {
    const sql = readFileSync(
      join(options.frozenSchema ?? REPO_ROOT, name),
      "utf8",
    );
    const parts = sql.split(sep);
    const statements = parts
      .map((p, i) => (i === 0 ? p : sep + p))
      .filter((s) => s.trim());
    return { name, sha256: sha256Text(sql), sql, statements };
  });
  return {
    schema: "pirate.linux-migration-plan/1",
    qualificationOnly: true,
    releaseSha256: options.releaseSha256,
    migrations,
    web2Schema: {
      schema: "pirate.linux-web2-schema/1",
      overlays,
    },
  };
}

function makeTestIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signingKey = privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = {
    keyId: "append-only-test-issuer",
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  return {
    trust,
    sign: <T>(body: T) => signRecord(body, trust, signingKey),
  };
}

test("pure-append SQL statement parser, bounded 0022+0023 profile, and exact b427d02b->dec6ff5f sqlite_schema equivalence", async () => {
  const priorPlan = buildMigrationPlanDoc({
    privateDance: false,
    frozenSchema: B427D02B_SCHEMA,
    releaseSha256: "1".repeat(64),
  });
  const successorPlan = buildMigrationPlanDoc({
    privateDance: true,
    frozenSchema: null,
    releaseSha256: "2".repeat(64),
  });

  // 1. Bounded reviewed append profile (0022 + 0023 + 0024) passes both transition and
  //    exact byte-identical sqlite_schema equivalence (including all 20 triggers in 0022
  //    and reward_offers.settled_at in 0024!).
  const transition = await validateAppendOnlyMigrationTransition(
    priorPlan.migrations,
    successorPlan.migrations,
  );
  assert.equal(transition.mode, "append_only");
  assert.equal(transition.profileId, "private-dance-rewards-expiry-v1");
  assert.equal(transition.requiresPrivateDance, true);
  assert.deepEqual(transition.allowedAlteredTables, ["reward_offers"]);
  assert.deepEqual(
    transition.appended.map((m) => m.name),
    [
      "0022_dance_private_practice.sql",
      "0023_dance_private_verdict_release.sql",
      "0024_reward_claim_expiry.sql",
    ],
  );
  const equiv = await verifyAppendOnlySchemaEquivalence(priorPlan, successorPlan);
  assert.equal(equiv.priorPrivateDance, false);
  assert.equal(equiv.successorPrivateDance, true);
  assert.equal(equiv.upgradedSchemaSha256, equiv.freshSuccessorSchemaSha256);
  assert(equiv.successorSchemaObjectCount > equiv.priorSchemaObjectCount);

  // Also verify bounded 0024-only profile (base rewards without privateDance) passes equivalence.
  const rewardsOnlySuccessor = buildMigrationPlanDoc({
    privateDance: false,
    frozenSchema: null,
    releaseSha256: "3".repeat(64),
  });
  const rewardsOnlyTransition = await validateAppendOnlyMigrationTransition(
    priorPlan.migrations,
    rewardsOnlySuccessor.migrations,
  );
  assert.equal(rewardsOnlyTransition.mode, "append_only");
  assert.equal(rewardsOnlyTransition.profileId, "rewards-expiry-v1");
  assert.equal(rewardsOnlyTransition.requiresPrivateDance, false);
  assert.deepEqual(rewardsOnlyTransition.allowedAlteredTables, ["reward_offers"]);
  const rewardsOnlyEquiv = await verifyAppendOnlySchemaEquivalence(
    priorPlan,
    rewardsOnlySuccessor,
  );
  assert.equal(
    rewardsOnlyEquiv.upgradedSchemaSha256,
    rewardsOnlyEquiv.freshSuccessorSchemaSha256,
  );

  // 2. Statement parser explicitly distinguishes BEFORE UPDATE/DELETE and internal
  //    UPDATE inside CREATE TRIGGER BEGIN..END from top-level destructive/DML statements!
  const triggerStmt = `CREATE TRIGGER dance_host_selection_update_generation AFTER UPDATE ON dance_host_selections
    BEGIN UPDATE dance_host_context SET revision=revision+1 WHERE community_id=NEW.community_id; END;`;
  assert.deepEqual(parseTopLevelAdditiveSqlStatement(triggerStmt, 22), {
    kind: "trigger",
    objectName: "dance_host_selection_update_generation",
  });
  assert.deepEqual(
    parseTopLevelAdditiveSqlStatement("INSERT INTO setup_schema(version) VALUES(22);", 22),
    { kind: "setup_schema_version", objectName: null },
  );

  for (const forbidden of [
    "DROP TABLE dance_captures;",
    "ALTER TABLE community_accounts ADD COLUMN extra TEXT;",
    "DELETE FROM community_accounts;",
    "UPDATE community_profiles SET display_name='x';",
    "INSERT INTO community_accounts(account_id) VALUES('evil');",
    "INSERT INTO setup_schema(version) VALUES(23);",
    "CREATE TEMP TABLE temp_leak(id INTEGER);",
    "CREATE TABLE stolen AS SELECT * FROM community_accounts;",
    `${triggerStmt} DROP TABLE community_accounts;`,
    "CREATE TABLE ok_a(id INTEGER); DROP TABLE community_accounts;",
    "PRAGMA foreign_keys = OFF;",
    "VACUUM;",
  ]) {
    assert.throws(
      () => parseTopLevelAdditiveSqlStatement(forbidden, 22),
      /web2_upgrade_non_additive_migration_statement/,
      `expected parser refusal for: ${forbidden}`,
    );
  }

  // 3. Reject non-pure-append ledgers: edited prior, reordered prior, deleted prior, unreviewed append.
  const editedPrior = structuredClone(successorPlan.migrations);
  editedPrior[0] = {
    ...editedPrior[0]!,
    sql: editedPrior[0]!.sql + "\n-- edit\n",
    statements: [...editedPrior[0]!.statements, "\n-- edit\n"],
    sha256: sha256Text(editedPrior[0]!.sql + "\n-- edit\n"),
  };
  await assert.rejects(
    () => validateAppendOnlyMigrationTransition(priorPlan.migrations, editedPrior),
    /web2_upgrade_migration_not_pure_append/,
  );

  const reordered = structuredClone(successorPlan.migrations);
  [reordered[2], reordered[3]] = [reordered[3]!, reordered[2]!];
  await assert.rejects(
    () => validateAppendOnlyMigrationTransition(priorPlan.migrations, reordered),
    /web2_upgrade_migration_not_pure_append/,
  );

  const deleted = priorPlan.migrations.slice(0, -1);
  await assert.rejects(
    () => validateAppendOnlyMigrationTransition(priorPlan.migrations, deleted),
    /web2_upgrade_migration_not_pure_append/,
  );

  const unreviewedSql = "CREATE TABLE extra_unreviewed(id TEXT PRIMARY KEY);\n";
  const unreviewed = [
    ...successorPlan.migrations,
    {
      name: "0025_unreviewed_extra.sql",
      sha256: sha256Text(unreviewedSql),
      sql: unreviewedSql,
      statements: [unreviewedSql],
    },
  ];
  await assert.rejects(
    () => validateAppendOnlyMigrationTransition(priorPlan.migrations, unreviewed),
    /web2_upgrade_unreviewed_migration_append_profile/,
  );

  // Tampered 0024 SQL (altered digest) MUST be rejected as unreviewed!
  const tampered0024Sql = "ALTER TABLE reward_offers ADD COLUMN evil INTEGER;\n";
  const tampered0024 = [
    ...successorPlan.migrations.slice(0, -1),
    {
      name: "0024_reward_claim_expiry.sql",
      sha256: sha256Text(tampered0024Sql),
      sql: tampered0024Sql,
      statements: [tampered0024Sql],
    },
  ];
  await assert.rejects(
    () => validateAppendOnlyMigrationTransition(priorPlan.migrations, tampered0024),
    /web2_upgrade_unreviewed_migration_append_profile/,
  );

  // 4. Reject unapproved overlay divergence in successorPlan.web2Schema!
  const driftedSuccessor = structuredClone(successorPlan);
  const extraOverlayStmt =
    "\n-- catalog-obligation-statement\nCREATE TABLE unauthorized_overlay_table(id INTEGER PRIMARY KEY);\n";
  driftedSuccessor.web2Schema.overlays[1]!.sql += extraOverlayStmt;
  driftedSuccessor.web2Schema.overlays[1]!.statements.push(extraOverlayStmt);
  driftedSuccessor.web2Schema.overlays[1]!.sha256 = sha256Text(
    driftedSuccessor.web2Schema.overlays[1]!.sql,
  );
  await assert.rejects(
    () => verifyAppendOnlySchemaEquivalence(priorPlan, driftedSuccessor),
    /web2_upgrade_schema_equivalence_failed/,
  );
});

test("Live appends the same tables, checks and indexes as the original Live package", () => {
  function schema(files: string[]) {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of files) db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
      return db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name")
        .all().map(({type,name,sql}) => ({
          type, name, sql: typeof sql === "string" ? sql.replace(/\s*,\s*/g, ",") : sql,
        }));
    } finally {
      db.close();
    }
  }
  const legacy = ["0025_live_swarm_publication.sql", "0026_live_broadcast_admission.sql", "0027_live_ingest_identity.sql"];
  assert.deepEqual(schema(["0029_live.sql", "0029_live.sql"]), schema(legacy));
});

test("Live appends to Study v5 without replacing the installed ledger or widening prior grants", async () => {
  for (const privateDance of [true, false]) {
    const plan = (liveSwarm: boolean, studyGraderV5 = true) => buildMigrationPlanDoc({
      privateDance, studyGraderV5, liveSwarm, frozenSchema: null,
      releaseSha256: sha256Text(JSON.stringify({ privateDance, liveSwarm, studyGraderV5 })),
    });
    const prior = plan(false);
    const next = plan(true);
    const step = await validateAppendOnlyMigrationTransition(prior.migrations, next.migrations);
    assert.equal(step.mode, "append_only");
    assert.equal(step.requiresPrivateDance, privateDance);
    assert.deepEqual(step.allowedAlteredTables, []);
    assert.deepEqual(step.appended.map((m) => m.name), ["0029_live.sql"]);
    const eq = await verifyAppendOnlySchemaEquivalence(prior, next);
    assert.equal(eq.upgradedSchemaSha256, eq.freshSuccessorSchemaSha256);

    const live = next.migrations.at(-1)!;
    const mixed = [...plan(true, false).migrations, prior.migrations.at(-1)!];
    await assert.rejects(validateAppendOnlyMigrationTransition(mixed, [...mixed, live]),
      /web2_upgrade_unreviewed_migration_append_profile/);
    const sql = live.sql + "DROP TABLE study_attempts;\n";
    await assert.rejects(validateAppendOnlyMigrationTransition(prior.migrations, [
      ...prior.migrations,
      { ...live, sql, sha256: sha256Text(sql), statements: [...live.statements, "DROP TABLE study_attempts;\n"] },
    ]), /web2_upgrade_unreviewed_migration_append_profile/);
    for (const base of [plan(false, false), plan(true, false)]) {
      await assert.rejects(validateAppendOnlyMigrationTransition(
        base.migrations, [...base.migrations, live],
      ), /web2_upgrade_unreviewed_migration_append_profile/);
    }
    await assert.rejects(validateAppendOnlyMigrationTransition(
      next.migrations, prior.migrations,
    ), /web2_upgrade_migration_not_pure_append/);
  }
});

const liveQuicknetAppend = ["0029_live.sql", "0030_quicknet.sql"];

function liveQuicknetPlans(
  privateDance: boolean,
  previousRelease = sha256Text("study-v5"),
  release = sha256Text("live-quicknet"),
) {
  const base = { privateDance, studyGraderV5: true, frozenSchema: null };
  return {
    prior: buildMigrationPlanDoc({ ...base, releaseSha256: previousRelease }),
    next: buildMigrationPlanDoc({
      ...base, liveSwarm: true, quicknet: true, releaseSha256: release,
    }),
  };
}

test("Quicknet selection requires Study v5, reward closure and the Quicknet file", () => {
  const files = ["0028_study_grader_v5.sql", ...liveQuicknetAppend];
  const selected = {
    rewards: true, ownerPublishing: true, v4: true, rewardClosure: true,
    studyGraderV5: true, liveSwarm: true, quicknet: true,
  };
  assert.deepEqual(communityMigrations([...files].reverse(), selected), files);
  assert.deepEqual(
    communityMigrations(files, { ...selected, quicknet: false }),
    files.slice(0, -1),
  );
  for (const options of [
    { ...selected, studyGraderV5: false },
    { ...selected, rewardClosure: false },
    { ...selected, rewards: false, ownerPublishing: false, v4: false, rewardClosure: false },
  ]) {
    assert.throws(() => communityMigrations(files, options), /quicknet_schema_required/);
  }
  assert.throws(
    () => communityMigrations(files.slice(0, -1), selected),
    /quicknet_schema_required/,
  );
});

test("Live and Quicknet together preserve the installed Study v5 Dance selection", async () => {
  for (const privateDance of [false, true]) {
    const { prior, next } = liveQuicknetPlans(privateDance);
    assert.equal(prior.migrations.at(-1)!.name, "0028_study_grader_v5.sql");
    assert.deepEqual(next.migrations.slice(0, prior.migrations.length), prior.migrations);
    const step = await validateAppendOnlyMigrationTransition(prior.migrations, next.migrations);
    assert.equal(step.mode, "append_only");
    assert.equal(step.requiresPrivateDance, privateDance);
    assert.deepEqual(step.allowedAlteredTables, ["reward_inventory"]);
    assert.deepEqual(step.appended.map((m) => m.name), liveQuicknetAppend);
    const eq = await verifyAppendOnlySchemaEquivalence(prior, next);
    assert.equal(eq.priorPrivateDance, privateDance);
    assert.equal(eq.successorPrivateDance, privateDance);
    assert.equal(eq.upgradedSchemaSha256, eq.freshSuccessorSchemaSha256);
  }
});

test("the pair requires an unchanged 0028 without legacy Live, and Quicknet cannot step over Live", async () => {
  const plans = liveQuicknetPlans(false);
  const prior = plans.prior.migrations;
  const next = plans.next.migrations;
  const study = prior.at(-1)!;
  const live = next.at(-2)!;
  const quicknet = next.at(-1)!;
  const beforeStudy = prior.slice(0, -1);
  const legacy = buildMigrationPlanDoc({
    privateDance: false, liveSwarm: true, frozenSchema: null,
    releaseSha256: sha256Text("legacy-live"),
  }).migrations;
  const changed = "\n" + study.sql;
  const differentStudy = {
    ...study, sql: changed, sha256: sha256Text(changed),
    statements: ["\n" + study.statements[0]!, ...study.statements.slice(1)],
  };
  const unreviewed = /web2_upgrade_unreviewed_migration_append_profile/;
  for (const base of [
    beforeStudy,
    [...legacy, study],
    [...beforeStudy, differentStudy],
    prior.filter((entry) => entry.name !== "0011_manual_rewards.sql"),
    prior.filter((entry) => entry.name !== "0014_reward_closure_snapshots.sql"),
    prior.filter((entry) => entry.name !== "0024_reward_claim_expiry.sql"),
  ]) {
    await assert.rejects(
      validateAppendOnlyMigrationTransition(base, [...base, live, quicknet]),
      unreviewed,
    );
  }
  // A site that skipped releases, before 0028 or between the two.
  for (const [base, names] of [
    [beforeStudy, ["0028_study_grader_v5.sql", ...liveQuicknetAppend]],
    [[...prior, live], ["0030_quicknet.sql"]],
  ] as const) {
    const step = await validateAppendOnlyMigrationTransition(base, next);
    assert.deepEqual(step.appended.map((m) => m.name), names);
  }
  await assert.rejects(validateAppendOnlyMigrationTransition(prior, [...prior, quicknet]), unreviewed);
  for (const suffix of [[quicknet, live], [live, live, quicknet], [live, quicknet, quicknet]]) {
    await assert.rejects(
      validateAppendOnlyMigrationTransition(prior, [...prior, ...suffix]),
      /web2_upgrade_migration_not_pure_append/,
    );
  }
  await assert.rejects(
    validateAppendOnlyMigrationTransition(next, prior),
    /web2_upgrade_migration_not_pure_append/,
  );
});

/** Everything a public release carries. */
const EVERYTHING = { current: true, privateDance: true, liveSwarm: true, livePaid: true, quicknet: true, drawingSender: true };

test("every migration after 0021 is reviewed for an upgrade, with the bytes it has", () => {
  // The earlier Live tables. No release that an upgrade can install appends them.
  const never = /^002[567]_/;
  assert.deepEqual(
    REVIEWED_APPEND_ONLY_MIGRATIONS.map(({ name, sha256 }) => ({ name, sha256 })),
    readdirSync(MIGRATIONS_DIR).filter((name) => name > "0022" && !never.test(name)).sort()
      .map((name) => ({ name, sha256: sha256Text(readFileSync(join(MIGRATIONS_DIR, name), "utf8")) })),
  );
  const everything = buildMigrationPlanDoc({
    ...EVERYTHING, studyGraderV5: true, frozenSchema: null, releaseSha256: sha256Text("everything"),
  });
  assert.deepEqual(
    REVIEWED_APPEND_ONLY_MIGRATIONS.map((row) => row.statements),
    everything.migrations.filter((m) => m.name > "0022").map((m) => m.statements.length),
  );
});

test("the song append requires the reviewed six statements and preserves earlier feature gaps", async () => {
  const newest = buildMigrationPlanDoc({
    ...EVERYTHING, studyGraderV5: true, frozenSchema: null, releaseSha256: sha256Text("songs"),
  }).migrations;
  const order = newest.at(-1)!, next = newest.slice(0, -1);
  assert.equal(order.name, "0034_song_publication_order.sql");
  assert.equal((await validateAppendOnlyMigrationTransition(next, newest)).profileId, "append-0034-v1");
  const prior = next.slice(0, -1), song = next.at(-1)!;
  assert.equal(song.name, "0033_song_engagement.sql");
  assert.equal(song.sql, readFileSync(join(REPO_ROOT, "packages/community/song-engagement.sql"), "utf8"));
  assert.equal(song.statements.length, 6);
  const step = await validateAppendOnlyMigrationTransition(prior, next);
  assert.equal(step.profileId, "append-0033-v1");
  assert.deepEqual(step.allowedAlteredTables, []);
  const sql = song.sql + "\nCREATE TABLE extra (id TEXT);";
  await assert.rejects(validateAppendOnlyMigrationTransition(prior, [...prior,
    { ...song, sql, sha256: sha256Text(sql), statements: [...song.statements, "\nCREATE TABLE extra (id TEXT);"] }]),
    /web2_upgrade_unreviewed_migration_append_profile/);
  await assert.rejects(validateAppendOnlyMigrationTransition(prior, [...prior, { ...song, statements: [song.sql] }]),
    /web2_upgrade_non_additive_migration_statement/);
  const missingAccounts = next.filter(row => row.name !== "0002_first_song.sql");
  await assert.rejects(validateAppendOnlyMigrationTransition(missingAccounts.slice(0, -1), missingAccounts),
    /web2_upgrade_unreviewed_migration_append_profile/);
  const beforeDrawing = prior.slice(0, -1);
  await assert.rejects(validateAppendOnlyMigrationTransition(beforeDrawing, [...beforeDrawing, song]),
    /web2_upgrade_unreviewed_migration_append_profile/);
  await assert.rejects(validateAppendOnlyMigrationTransition(next, prior), /web2_upgrade_migration_not_pure_append/);
});

test("every ledger a release can have goes to the newest in one step, and to the schema of a fresh site", async t => {
  // How this could fail: a site must take each release in turn; a step leaves out
  // tables that the site can then never get; the result differs from a fresh site.
  const live = { liveSwarm: true }, paid = { ...live, livePaid: true };
  const quicknet = { quicknet: true }, drawing = { ...quicknet, drawingSender: true };
  const all = { ...paid, ...drawing };
  // Installed options, the options of the newest release that still fits after
  // them, and what it appends. Nothing can be added before an installed migration.
  const steps = [
    [{}, all, ["0029", "0030", "0031", "0032"]],
    [live, all, ["0030", "0031", "0032"]],
    [{ ...live, ...quicknet }, all, ["0031", "0032"]],
    [{ ...paid, ...quicknet }, all, ["0032"]],
    [quicknet, drawing, ["0032"]],
    [all, all, []],
    [all, { ...all, current: true }, ["0033", "0034"]],
    [{ ...all, current: true }, { ...all, current: true }, []],
    [paid, paid, []],
    [drawing, drawing, []],
    [{ ...live, ...drawing }, { ...live, ...drawing }, []],
  ] as const;
  for (const privateDance of [true, false]) {
    const plan = (options: object) => buildMigrationPlanDoc({
      privateDance, studyGraderV5: true, frozenSchema: null, ...options,
      releaseSha256: sha256Text(JSON.stringify([privateDance, options])),
    });
    for (const [installed, newest, numbers] of steps) {
      const prior = plan(installed), next = plan(newest);
      const step = await validateAppendOnlyMigrationTransition(prior.migrations, next.migrations);
      assert.deepEqual(step.appended.map((m) => m.name.slice(0, 4)), numbers);
      if (!numbers.length) {
        assert.equal(step.mode, "same_schema");
        continue;
      }
      assert(step.profileId);
      assert.equal(step.requiresPrivateDance, privateDance);
      const equal = await verifyAppendOnlySchemaEquivalence(prior, next);
      assert.equal(equal.upgradedSchemaSha256, equal.freshSuccessorSchemaSha256);
    }
    // Each of these would shut a feature of the site out for good.
    for (const [installed, next] of [
      [{}, quicknet], [{}, paid], [live, paid], [{}, { ...live, ...drawing }],
      [{ ...live, ...quicknet }, { ...live, ...drawing }],
    ] as const) {
      await assert.rejects(
        validateAppendOnlyMigrationTransition(plan(installed).migrations, plan(next).migrations),
        /web2_upgrade_unreviewed_migration_append_profile/,
        JSON.stringify([installed, next]),
      );
    }
  }

  // The oldest supported site too, but not without the reward claim expiry.
  const oldest = buildMigrationPlanDoc({
    privateDance: false, frozenSchema: B427D02B_SCHEMA, releaseSha256: sha256Text("oldest"),
  });
  const newest = buildMigrationPlanDoc({
    ...EVERYTHING, studyGraderV5: true, frozenSchema: null, releaseSha256: sha256Text("newest"),
  });
  const jump = await verifyAppendOnlySchemaEquivalence(oldest, newest);
  assert.equal(jump.upgradedSchemaSha256, jump.freshSuccessorSchemaSha256);
  for (const missing of ["0023", "0024", "0028"]) {
    await assert.rejects(
      validateAppendOnlyMigrationTransition(oldest.migrations,
        newest.migrations.filter((m) => !m.name.startsWith(missing))),
      /web2_upgrade_unreviewed_migration_append_profile/,
      missing,
    );
  }

  // A row that names no feature is for every site, so no later one may pass it.
  const list = REVIEWED_APPEND_ONLY_MIGRATIONS as ReviewedMigration[];
  const sql = "CREATE TABLE made_up_later (id TEXT PRIMARY KEY);";
  const later = { name: "0036_made_up.sql", sql, sha256: sha256Text(sql), statements: [sql] };
  const row = { name: later.name, sha256: later.sha256, statements: 1 };
  list.push(row);
  t.after(() => void list.splice(list.indexOf(row), 1));
  const passes = async (installed: MigrationPlanDocument["migrations"], left: MigrationPlanDocument["migrations"][number], following = later) => {
    await assert.rejects(validateAppendOnlyMigrationTransition(installed, [...installed, following]),
      /web2_upgrade_unreviewed_migration_append_profile/, left.name);
    await validateAppendOnlyMigrationTransition(installed, [...installed, left, following]);
  };
  // 0028 on a site without rewards and Live, where no other row asks for it.
  const study = newest.migrations.find((m) => m.name.startsWith("0028"))!;
  await passes(newest.migrations.filter((m) => m.name < "0022" && m.name !== "0011_manual_rewards.sql"), study,
    newest.migrations.find((m) => m.name.startsWith("0033"))!);
  const made = makeUpMigration("live_paid_orders");
  t.after(made.review());
  await passes(newest.migrations, made.migration);
});

test("neither member of the pair permits changed SQL or forged statement boundaries", async () => {
  const { prior, next } = liveQuicknetPlans(true);
  const pair = next.migrations.slice(prior.migrations.length);
  for (const entry of pair) {
    const validate = (replacement: typeof entry) =>
      validateAppendOnlyMigrationTransition(prior.migrations, [
        ...prior.migrations,
        ...pair.map((m) => m === entry ? replacement : m),
      ]);
    const statements = entry.statements.map((s) =>
      s.replace("live_broadcasts_visible", "live_broadcasts_other")
        .replace("funding_high TEXT", "funding_high INTEGER"),
    );
    const sql = statements.join("");
    assert.notEqual(sql, entry.sql);
    await assert.rejects(validate({ ...entry, sql, statements }), /Migration bytes changed/);
    await assert.rejects(
      validate({ ...entry, sql, statements, sha256: sha256Text(sql) }),
      /web2_upgrade_unreviewed_migration_append_profile/,
    );

    // Keep the reviewed bytes. Shift a boundary without changing the count,
    // then merge across each of the first two boundaries.
    const [first, second, third, ...rest] = entry.statements;
    assert(first && second && third);
    const cut = Math.floor(second.length / 2);
    for (const forged of [
      [first + second.slice(0, cut), second.slice(cut), third, ...rest],
      [first + second, third, ...rest],
      [first, second + third, ...rest],
    ]) {
      assert.equal(forged.join(""), entry.sql);
      await assert.rejects(
        validate({ ...entry, statements: forged }),
        /web2_upgrade_non_additive_migration_statement/,
      );
    }
  }
});

test("0028 is the only rebuild an upgrade may run, from whichever schema it finds", async () => {
  const plan = (
    privateDance: boolean,
    studyGraderV5: boolean,
    frozenSchema: string | null = null,
  ) =>
    buildMigrationPlanDoc({
      privateDance,
      studyGraderV5,
      frozenSchema,
      releaseSha256: sha256Text(`${privateDance} ${studyGraderV5} ${frozenSchema}`),
    });
  const oldest = plan(false, false, B427D02B_SCHEMA);
  for (const [prior, successor, profileId, requiresPrivateDance] of [
    [plan(true, false), plan(true, true), "study-grader-v5-v1", true],
    [plan(false, false), plan(false, true), "study-grader-v5-v1", false],
    [oldest, plan(true, true), "private-dance-rewards-expiry-study-grader-v5-v1", true],
    [oldest, plan(false, true), "rewards-expiry-study-grader-v5-v1", false],
  ] as const) {
    const transition = await validateAppendOnlyMigrationTransition(
      prior.migrations,
      successor.migrations,
    );
    assert.equal(transition.profileId, profileId);
    assert.equal(transition.requiresPrivateDance, requiresPrivateDance);
    assert(transition.allowedAlteredTables.includes("study_attempts"));
    assert.equal(transition.appended.at(-1)!.name, "0028_study_grader_v5.sql");
    const equivalence = await verifyAppendOnlySchemaEquivalence(prior, successor);
    assert.equal(
      equivalence.upgradedSchemaSha256,
      equivalence.freshSuccessorSchemaSha256,
    );
  }

  // Going back would leave a v5 attempt the older schema cannot hold.
  await assert.rejects(
    validateAppendOnlyMigrationTransition(
      plan(true, true).migrations,
      plan(true, false).migrations,
    ),
    /web2_upgrade_migration_not_pure_append/,
  );

  // Nothing close to it will do: not without the copy, in another order, or
  // with rows left behind. Neither a new digest nor the old one excuses it.
  const prior = plan(true, false).migrations;
  const successor = plan(true, true).migrations;
  const rebuild = successor.at(-1)!;
  for (const [label, change] of [
    ["no copy", (sql: string) => sql.replace(/INSERT INTO study_attempts_v5[^;]*;/, "")],
    ["some rows", (sql: string) => sql.replace("FROM study_attempts;", "FROM study_attempts LIMIT 1;")],
    ["no index", (sql: string) => sql.replace(/CREATE INDEX[^;]*;/, "")],
    ["another drop", (sql: string) => sql.replace("DROP TABLE study_attempts;", "DROP TABLE study_attempts; DROP TABLE study_lessons;")],
  ] as const) {
    const sql = change(rebuild.sql!);
    assert.notEqual(sql, rebuild.sql, label);
    const statements = sql.split(/(?<=;\n)/);
    assert.equal(statements.join(""), sql);
    for (const [sha256, refusal] of [
      [sha256Text(sql), /web2_upgrade_unreviewed_migration_append_profile/],
      [rebuild.sha256, /Migration bytes changed/],
    ] as const)
      await assert.rejects(
        validateAppendOnlyMigrationTransition(prior, [
          ...successor.slice(0, -1),
          { ...rebuild, sql, sha256, statements },
        ]),
        refusal,
        label,
      );
  }
  // Nor the reviewed bytes divided so that the drop runs with something else.
  const [first, ...rest] = rebuild.statements;
  for (const statements of [
    [rebuild.sql!],
    [first!, rest.join("")],
    [first! + rest[0]!, ...rest.slice(1)],
  ]) {
    assert.equal(statements.join(""), rebuild.sql);
    await assert.rejects(
      validateAppendOnlyMigrationTransition(prior, [
        ...successor.slice(0, -1),
        { ...rebuild, statements },
      ]),
      /web2_upgrade_non_additive_migration_statement/,
    );
  }
});

test("atomic D1 upgradeWeb2Schema applies 0022+0023 over populated b427d02b state, preserves data and triggers, replays idempotently, and refuses drift/downgrade", async t => {
  const workDir = await mkdtemp(join(tmpdir(), "pw2-append-d1-"));
  const issuer = makeTestIssuer();
  const priorReleaseSha = "a".repeat(64);
  const succReleaseSha = "b".repeat(64);
  const priorPlan = buildMigrationPlanDoc({
    privateDance: false,
    frozenSchema: B427D02B_SCHEMA,
    releaseSha256: priorReleaseSha,
  });
  const succPlan = buildMigrationPlanDoc({
    privateDance: true,
    frozenSchema: null,
    releaseSha256: succReleaseSha,
  });

  // Opened last: if building a plan failed, this would keep the process alive.
  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: {
      DB: "append-d1-test",
      PAIR: "append-live-quicknet",
      PRIVATE_PAIR: "append-private-live-quicknet",
      JUMP: "append-everything",
      FRESH: "fresh-everything",
      OLDEST: "append-everything-and-more",
    },
    r2Buckets: { MEDIA: "append-r2-test" },
    d1Persist: join(workDir, "d1"),
    r2Persist: join(workDir, "r2"),
  });
  try {
    const db = await mf.getD1Database("DB");
    const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;

    const origin = "https://append-d1.example";
    const input = await hosted.permissionless();
    input.config.app.origin = origin;
    input.config.feed.endpoint = origin + "/api/feed";
    input.config.policies.admission = {
      version: CATALOG_OWNER_POLICY_VERSION,
      sha256: CATALOG_OWNER_POLICY_HASH,
    };
    const recognitionPub = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: hashText("append-d1-recognition-ns") as Hex,
      origin: "https://recognition.append.example",
      signer: ("0x" + "55".repeat(20)) as Address,
      providerBindingSha256: hashText("append-d1-provider") as Hex,
    };
    input.config.policies.recognition = {
      ...recognitionPub,
      sha256: hashJson(recognitionPub) as Hex,
    };
    const cfgBytes = new TextEncoder().encode(canonical(input.config));
    const cfgPin = await preparePin(cfgBytes, "application/json");
    hosted.pins.set(cfgPin.uri, cfgBytes);
    input.body.config = input.config;
    input.body.uri = cfgPin.uri;
    const prepared = await hosted.prepare(input);
    const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
    assert.equal(redeemed.status, 200);
    await hosted.mine();
    const regOp = (
      redeemed.body as { operations: Array<{ kind: string; transactionHash?: Hex }> }
    ).operations.find((op) => op.kind === "registration")!;
    assert(regOp?.transactionHash);
    const regReceipt = await hosted.client.getTransactionReceipt({
      hash: regOp.transactionHash,
    });

    const durableScope = sha256Text("scope-append-d1");
    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("append-d1-plan").slice(2),
      postingPeriod: "p1",
      rpcUrl: hosted.proxyUrl,
      ipfsGateways: [hosted.proxyUrl],
      managedOrigin: "https://managed.example",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "600" },
    };
    const draft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: input.config,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: prepared.e.id,
        communityId: input.config.communityId,
        installationId: input.config.installationId,
        profile: deployment.directoryProfile,
        configurationUri: input.body.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: regOp.transactionHash,
            receipt: {
              transactionHash: regReceipt.transactionHash,
              blockNumber: String(regReceipt.blockNumber),
              blockHash: regReceipt.blockHash,
              status: regReceipt.status,
            },
          },
        ],
      },
      authorization: {
        enrollment: enrollmentDocument(prepared.e),
        controllerSignature: prepared.auth.controllerSignature,
      },
    });
    const planId = "web2-" + draft.enrollment.enrollmentId.slice(2);
    const makeSignedPlan = (generation: number, artifact: string, source: string, host = "fp-1") =>
      issuer.sign<Web2InstallPlan>({
        schema: "pirate.linux-web2-install-plan/1",
        planId,
        installationId: "append-d1-inst",
        durableScope,
        generation,
        draft,
        releaseArtifactDigest: artifact,
        releaseSourceDigest: source,
        targetDigest: "77".repeat(32),
        hostFingerprint: host,
        enrollment: {
          schema: "pirate.linux-web2-enrollment-evidence/1",
          transactionHash: regOp.transactionHash!,
          registrationBlock: String(regReceipt.blockNumber),
          registrationBlockHash: regReceipt.blockHash,
          safeBlock: String(regReceipt.blockNumber),
          safeBlockHash: regReceipt.blockHash,
          observedAt: String(Math.floor(Date.now() / 1000)),
          configurationRevision: 1,
          configurationSha256: cfgPin.sha256,
        },
        registrationAuthority: {
          registrar: hosted.policy.registrar,
          registrarRevision: String(hosted.policy.registrarRevision),
          maxSafeBlockAgeSeconds: String(hosted.policy.maxSafeBlockAgeSeconds),
        },
      });
    const makeAppRelease = (artifact: string, source: string) =>
      issuer.sign<Web2NativeOriginal["release"]["body"]>({
        schema: "pirate.complete-linux-web2-release/1",
        artifactDigest: artifact,
        sourceDigest: source,
        graph: {
          installationId: "append-d1-inst",
          durableScope,
          directoryRuntimeBinding: JSON.stringify(deployment),
        },
      });

    const gen1Plan = makeSignedPlan(1, "0x" + "1a".repeat(32), "0x" + "1b".repeat(32));
    const gen1App = makeAppRelease("0x" + "1a".repeat(32), "0x" + "1b".repeat(32));
    const origNative: Web2NativeOriginal = {
      schema: "pirate.web2-native-application-original/1",
      record: gen1Plan,
      release: gen1App,
      trust: issuer.trust,
      durableScope,
    };
    const origRaw = nativeCanonical(origNative);

    // 1. Initialize fresh gen-1 b427d02b database (19 migrations).
    const res1 = await maintenanceBootstrap.fetch(
      new Request("http://maintenance.internal/initialize", { method: "POST" }),
      {
        DB: db,
        MEDIA: media,
        MIGRATION_PLAN_JSON: JSON.stringify(priorPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
      },
    );
    assert.equal(res1.status, 200, await res1.clone().text());
    const init1 = (await res1.json()) as { initialized: boolean; migrations: number };
    assert.equal(init1.initialized, true);
    assert.equal(init1.migrations, 19);

    // Populate account + profile on gen-1 (application_identity(id=1) already created by initializeWeb2NativeOriginal)!
    await db
      .prepare(
        "INSERT INTO community_accounts(account_id, author_id, created_at) VALUES('acc-1', '0x" +
          "11".repeat(32) +
          "', 1000)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO community_profiles(community_id, account_id, revision, display_name, bio) VALUES(?, 'acc-1', 1, 'Original Steward', 'Bio')",
      )
      .bind(draft.enrollment.communityId)
      .run();

    // 1b. Unauthorized pre-existing DDL drift must fail closed atomically before creating any Dance tables!
    const gen2Plan = makeSignedPlan(2, "0x" + "2a".repeat(32), "0x" + "2b".repeat(32));
    const gen2App = makeAppRelease("0x" + "2a".repeat(32), "0x" + "2b".repeat(32));
    const upgradeObj: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1",
      originalDigest: nativeDigest(origNative),
      previousGeneration: 1,
      previousPlanDigest: nativeDigest(gen1Plan.body),
      previousReleaseSha256: priorReleaseSha,
      releaseSha256: succReleaseSha,
      record: gen2Plan,
      release: gen2App,
      trust: issuer.trust,
      durableScope,
    };
    const upgradeRaw = nativeCanonical(upgradeObj);

    await db.prepare("CREATE TABLE rogue_drift_table(id INTEGER PRIMARY KEY)").run();
    await assert.rejects(
      () =>
        maintenanceBootstrap.fetch(
          new Request("http://maintenance.internal/initialize", { method: "POST" }),
          {
            DB: db,
            MEDIA: media,
            MIGRATION_PLAN_JSON: JSON.stringify(succPlan),
            NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
            NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
          },
        ),
      /web2_schema_refusal/,
    );
    const danceAfterDrift = await db
      .prepare("SELECT name FROM sqlite_schema WHERE name='dance_host_context'")
      .first();
    assert.equal(danceAfterDrift, null);
    await db.prepare("DROP TABLE rogue_drift_table").run();

    // 2. Run atomic append-only upgrade to gen-2 (22 migrations: +0022, +0023, +0024).

    const res2 = await maintenanceBootstrap.fetch(
      new Request("http://maintenance.internal/initialize", { method: "POST" }),
      {
        DB: db,
        MEDIA: media,
        MIGRATION_PLAN_JSON: JSON.stringify(succPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
        NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
      },
    );
    assert.equal(res2.status, 200, await res2.clone().text());
    const init2 = (await res2.json()) as {
      initialized: boolean;
      upgraded: boolean;
      migrations: number;
      appendedMigrations: Array<{ name: string; sha256: string }>;
    };
    assert.equal(init2.upgraded, true);
    assert.equal(init2.migrations, 22);
    assert.deepEqual(
      init2.appendedMigrations.map((m) => m.name),
      [
        "0022_dance_private_practice.sql",
        "0023_dance_private_verdict_release.sql",
        "0024_reward_claim_expiry.sql",
      ],
    );
    const rewardOffersSql = await db
      .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='reward_offers'")
      .first<{ sql: string }>();
    assert.ok(
      rewardOffersSql?.sql.includes("settled_at INTEGER"),
      `expected 0024 settled_at column on reward_offers, got: ${rewardOffersSql?.sql}`,
    );

    // Verify existing populated data intact + new 0022/0023 tables & triggers active!
    const prof = await db
      .prepare("SELECT display_name FROM community_profiles WHERE account_id='acc-1'")
      .first<{ display_name: string }>();
    assert.equal(prof?.display_name, "Original Steward");

    await db
      .prepare(
        "INSERT INTO dance_host_context(community_id, revision, body_json) VALUES(?, 1, '{}')",
      )
      .bind(draft.enrollment.communityId)
      .run();
    await assert.rejects(
      () =>
        db
          .prepare("DELETE FROM dance_host_context WHERE community_id=?")
          .bind(draft.enrollment.communityId)
          .run(),
      /dance_host_context_retained/,
    );

    // 3. Idempotent gen-2 restart succeeds cleanly!
    const res3 = await maintenanceBootstrap.fetch(
      new Request("http://maintenance.internal/initialize", { method: "POST" }),
      {
        DB: db,
        MEDIA: media,
        MIGRATION_PLAN_JSON: JSON.stringify(succPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
        NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
      },
    );
    assert.equal(res3.status, 200, await res3.clone().text());

    // 4. Gen-3 rebuilds study_attempts for grader v5 and keeps every v4 attempt.
    const attempt = (id: string, policy: string) =>
      db
        .prepare(
          `INSERT INTO study_attempts(attempt_id,account_id,community_id,request_id,line_json,policy,
            started_at,completed_at,state,lesson_id,presentation_number,take_number,grade_json)
           VALUES(?,'acc-1',?,?,'{"lineId":"l1"}',?,1000,2000,'assessed','lesson-1',1,1,'{"correct":true}')`,
        )
        .bind(id, draft.enrollment.communityId, `request-${id}`, policy)
        .run();
    const attempts = async () =>
      (await db.prepare("SELECT * FROM study_attempts ORDER BY attempt_id").all()).results;
    await db
      .prepare(
        "INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,song_json,state_json,revision,started_at) VALUES('lesson-1','acc-1',?,'lesson-request','{}','{}',1,1000)",
      )
      .bind(draft.enrollment.communityId)
      .run();
    await attempt("a1", "script_aware_token_phonetic_v4");
    await attempt("a2", "script_aware_token_phonetic_v4");
    await assert.rejects(
      attempt("a3", "script_aware_token_phonetic_v5"),
      /CHECK constraint failed/,
    );
    const history = await attempts();

    const gen3ReleaseSha = "c".repeat(64);
    const gen3Migrations = JSON.stringify(
      buildMigrationPlanDoc({
        privateDance: true,
        studyGraderV5: true,
        frozenSchema: null,
        releaseSha256: gen3ReleaseSha,
      }),
    );
    const gen3Raw = nativeCanonical({
      ...upgradeObj,
      previousGeneration: 2,
      previousPlanDigest: nativeDigest(gen2Plan.body),
      previousUpgradeDigest: nativeDigest(upgradeObj),
      previousReleaseSha256: succReleaseSha,
      releaseSha256: gen3ReleaseSha,
      record: makeSignedPlan(3, "0x" + "3a".repeat(32), "0x" + "3b".repeat(32)),
      release: makeAppRelease("0x" + "3a".repeat(32), "0x" + "3b".repeat(32)),
    });
    const startGen3 = () =>
      maintenanceBootstrap.fetch(
        new Request("http://maintenance.internal/initialize", { method: "POST" }),
        {
          DB: db,
          MEDIA: media,
          MIGRATION_PLAN_JSON: gen3Migrations,
          NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
          NATIVE_APPLICATION_UPGRADE_JSON: gen3Raw,
        },
      );
    // A refused upgrade leaves the old table, and everything in it, in place.
    await db.prepare("CREATE TABLE rogue_drift_table(id INTEGER PRIMARY KEY)").run();
    await assert.rejects(startGen3, /web2_schema_refusal/);
    assert.deepEqual(await attempts(), history);
    await assert.rejects(
      attempt("a3", "script_aware_token_phonetic_v5"),
      /CHECK constraint failed/,
    );
    await db.prepare("DROP TABLE rogue_drift_table").run();

    const res4 = await startGen3();
    assert.equal(res4.status, 200, await res4.clone().text());
    assert.deepEqual(
      ((await res4.json()) as typeof init2).appendedMigrations.map((m) => m.name),
      ["0028_study_grader_v5.sql"],
    );
    assert.deepEqual(await attempts(), history);
    await attempt("a3", "script_aware_token_phonetic_v5");
    await assert.rejects(
      attempt("a4", "script_aware_token_phonetic_v6"),
      /CHECK constraint failed/,
    );
    const upgraded = await attempts();
    assert.equal((await startGen3()).status, 200);
    assert.deepEqual(await attempts(), upgraded);

    // 5. Downgrade back to gen-2 or gen-1 fails closed!
    await assert.rejects(
      () =>
        maintenanceBootstrap.fetch(
          new Request("http://maintenance.internal/initialize", { method: "POST" }),
          {
            DB: db,
            MEDIA: media,
            MIGRATION_PLAN_JSON: JSON.stringify(succPlan),
            NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
            NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
          },
        ),
      /Migration ledger changed/,
    );
    assert.deepEqual(await attempts(), upgraded);
    await assert.rejects(
      () =>
        maintenanceBootstrap.fetch(
          new Request("http://maintenance.internal/initialize", { method: "POST" }),
          {
            DB: db,
            MEDIA: media,
            MIGRATION_PLAN_JSON: JSON.stringify(priorPlan),
            NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
          },
        ),
      /Foreign migration ledger/,
    );

    // A populated Study v5 installation can enable Live without a table rebuild.
    const gen3 = JSON.parse(gen3Raw) as Web2NativeUpgrade;
    const gen4 = {
      ...gen3,
      previousGeneration: 3,
      previousPlanDigest: nativeDigest(gen3.record.body),
      previousUpgradeDigest: nativeDigest(gen3),
      previousReleaseSha256: gen3ReleaseSha,
      releaseSha256: "d".repeat(64),
      record: makeSignedPlan(4, "0x" + "4a".repeat(32), "0x" + "4b".repeat(32)),
      release: makeAppRelease("0x" + "4a".repeat(32), "0x" + "4b".repeat(32)),
    };
    const livePlan = buildMigrationPlanDoc({
      privateDance: true, studyGraderV5: true, liveSwarm: true,
      frozenSchema: null, releaseSha256: gen4.releaseSha256,
    });
    const startLive = () => maintenanceBootstrap.fetch(
      new Request("http://maintenance.internal/initialize", { method: "POST" }),
      {
        DB: db,
        MEDIA: media,
        MIGRATION_PLAN_JSON: JSON.stringify(livePlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
        NATIVE_APPLICATION_UPGRADE_JSON: nativeCanonical(gen4),
      },
    );
    const liveResponse = await startLive();
    assert.equal(liveResponse.status, 200, await liveResponse.clone().text());
    assert.deepEqual(((await liveResponse.json()) as typeof init2).appendedMigrations.map((m) => m.name), ["0029_live.sql"]);
    const insert = db.prepare(
      "INSERT INTO live_swarm_publication_events (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,ingest_sha256,capture_completed_at_ms) VALUES(?,?,?,'segment-1.m4s','media','confirmed',123,1234,?,1200)",
    );
    const identity = draft.enrollment.communityId;
    await insert.bind(identity, "one", 1, "f".repeat(64)).run();
    assert.equal((await startLive()).status, 200);
    await assert.rejects(insert.bind(identity, "one", 2, "f".repeat(64)).run(), /UNIQUE constraint/);
    assert.equal(await db.prepare("SELECT capture_completed_at_ms FROM live_swarm_publication_events").first("capture_completed_at_ms"), 1200);
    assert.deepEqual(await attempts(), upgraded);
    await assert.rejects(startGen3, /Migration ledger changed/);
    assert.deepEqual(await attempts(), upgraded);

    // This site was upgraded three times. Its server is lost, and a fresh setup on
    // another machine wrote and signed its own first plan. Ways to fail: another
    // machine, community or release gets in; the old plan is lost or half replaced;
    // members' records no longer belong to the site; the first start then refuses.
    await db.prepare(`INSERT INTO native_business_bindings(kind,record_id,account_id,request_id,original_digest,lesson_id)
      VALUES('learning','lesson-1','acc-1','lesson-request',?,'lesson-1')`).bind(nativeDigest(origNative)).run();
    const newOriginal = (host: string, plan = makeSignedPlan(1, "0x" + "5a".repeat(32), "0x" + "5b".repeat(32), host)) =>
      nativeCanonical({ ...origNative, record: plan, release: makeAppRelease("0x" + "5a".repeat(32), "0x" + "5b".repeat(32)) });
    const kept = await readReturnedPlan(db);
    assert.equal(kept.original, origRaw);
    assert.equal(kept.upgrade, nativeCanonical(gen4));
    const permit: CommunityReturn = {
      schema: "pirate.web2-community-return/1", installationId: "append-d1-inst", durableScope, communityId: identity,
      copySha256: "9".repeat(64), originalDigest: kept.digest, hostFingerprint: "fp-2",
    };
    const returnedPlan = { ...livePlan, releaseSha256: "e".repeat(64) };
    const asked: string[] = [];
    const bringBack = (changed: Partial<Parameters<typeof replaceReturnedPlan>[0]> = {}) => replaceReturnedPlan({
      db, permit: issuer.sign(permit), plan: newOriginal("fp-2"), migrationPlan: returnedPlan, hostFingerprint: "fp-2", kept,
      assertStopped: async () => { asked.push("stopped"); },
      assertApproved: async () => { asked.push("approved"); },
      ...changed,
    });
    const storedNow = async () => JSON.stringify(await Promise.all(
      ["native_application_original", "native_business_bindings", "_pirate_web2_active_release", "_pirate_linux_migrations",
        "_pirate_web2_schema", "study_attempts"].map(async (table) => (await db.prepare(`SELECT * FROM ${table}`).all()).results)));
    const untouched = await storedNow();
    const otherPlan = makeSignedPlan(1, "0x" + "5a".repeat(32), "0x" + "5b".repeat(32), "fp-2").body;
    for (const [changed, reason] of [
      [{ hostFingerprint: "fp-3" }, /community_return_other_machine/],
      [{ plan: newOriginal("fp-3") }, /community_return_other_machine/],
      [{ permit: issuer.sign({ ...permit, communityId: "0x" + "12".repeat(32) }) }, /community_return_permit_changed/],
      [{ permit: issuer.sign({ ...permit, originalDigest: "8".repeat(64) }) }, /community_return_permit_changed/],
      [{ permit: makeTestIssuer().sign(permit) }, /./],
      [{ plan: newOriginal("fp-2", issuer.sign({ ...otherPlan, enrollment: { ...otherPlan.enrollment, transactionHash: ("0x" + "13".repeat(32)) as Hex } } as Web2InstallPlan)) }, /./],
      [{ migrationPlan: { ...returnedPlan, migrations: returnedPlan.migrations.slice(0, -1) } }, /community_return_other_release/],
      [{ copyRelease: "4".repeat(40), thisRelease: "5".repeat(40) }, /community_return_other_release/],
      [{ assertStopped: async () => { throw Error("still running"); } }, /still running/],
      [{ assertApproved: async () => { throw Error("not signed"); } }, /not signed/],
    ] as [Parameters<typeof bringBack>[0], RegExp][]) {
      await assert.rejects(bringBack(changed), reason);
      assert.equal(await storedNow(), untouched);
    }
    // The database changes after everything was checked: the transaction refuses.
    await db.prepare("CREATE TABLE rogue_drift_table(id INTEGER PRIMARY KEY)").run();
    await assert.rejects(bringBack(), /community_return_refusal/);
    await db.prepare("DROP TABLE rogue_drift_table").run();
    assert.equal(await storedNow(), untouched);

    // The whole last part of a return, on the file of this same database, as the
    // service runs it. Ways to fail: something changes before the owner's approval
    // is checked; the site can start after a cut; a cut run cannot go on.
    const firstPlan = newOriginal("fp-2");
    const state = join(workDir, "returning"), maintenance = join(state, "maintenance"), plans = join(state, "plans");
    for (const folder of ["", "maintenance", "plans", "returned", "data", "data/db", "wizard", "wizard/telegram-bot"])
      await mkdir(join(state, folder), { mode: 0o700 });
    const keep = (path: string, value: unknown) => writeFile(join(state, path), JSON.stringify(value), { mode: 0o600 });
    const source = readdirSync(join(workDir, "d1"), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".sqlite"))
      .map((name) => join(workDir, "d1", name));
    const file = join(state, "data/db/community.sqlite");
    let found = 0;
    for (const [i, from] of source.entries()) {
      // workerd still has the file open, so read a copy of it with its log.
      const copy = join(workDir, `copied-${i}.sqlite`);
      await copyFile(from, copy);
      await copyFile(from + "-wal", copy + "-wal").catch(() => {});
      const read = new DatabaseSync(copy);
      if (read.prepare("SELECT 1 FROM sqlite_schema WHERE name='_pirate_web2_active_release'").get()) {
        read.exec(`VACUUM INTO '${file}'`);
        found++;
      }
      read.close();
    }
    assert.equal(found, 1);
    await chmod(file, 0o600);
    const readAt = Date.now(), guardFile = join(maintenance, "maintenance-guard.json"), botFile = join(state, "wizard/telegram-bot/state.json");
    const site = { schema: "pirate.community-return-site/1", hostname: "append-d1.example", own: ["127.0.0.9"], old: ["127.0.0.4"],
      accounts: { publisher: { address: "0x01", transactions: 5 }, operator: { address: "0x02", transactions: 7 } }, readAt };
    await keep("maintenance/maintenance-guard.json", { schema: RETURN_GUARD, copySha256: permit.copySha256 });
    await keep("returned/placed.json", { copySha256: permit.copySha256 });
    await keep("returned/site.json", site);
    await keep("plans/web2-return.json", issuer.sign(permit));
    await keep("wizard/telegram-bot/state.json", { schema: "pirate.web2-telegram-setup/1", state: "connected", generation: 3, botId: "9" });
    const inputs = (changed: Partial<Parameters<typeof finishCommunityReturn>[0]> = {}): Parameters<typeof finishCommunityReturn>[0] => ({
      maintenance, plans, stores: { database: join(state, "data/db") }, plan: firstPlan, migrationPlan: async () => returnedPlan, hostFingerprint: "fp-2",
      transactions: async (address) => address === "0x02" ? 7 : 5, assertStopped: async () => {}, assertApproved: async () => {},
      now: () => readAt + 600_000, look: { addresses: async () => [], port: 1, timeoutMs: 1000 }, ...changed,
    });
    const finish = (changed?: Parameters<typeof inputs>[0]) => finishCommunityReturn(inputs(changed));
    const digests = () => {
      const read = new DatabaseSync(file, { readOnly: true });
      try { return ["native_application_original", "native_business_bindings"].map((table) =>
        read.prepare(`SELECT DISTINCT original_digest AS d FROM ${table}`).all().map((row) => row.d)); } finally { read.close(); }
    };
    const oldDigests = [[kept.digest], [kept.digest]], newDigest = nativeDigest(JSON.parse(firstPlan)), bot = await readFile(botFile, "utf8");
    const blocked = () => assert.rejects(assertStartAllowed(maintenance), /deployment_in_maintenance/);
    for (const [changed, reason] of [
      [{ now: () => readAt + 1000 }, /community_return_too_early/],
      [{ transactions: async (address) => address === "0x02" ? 7 : 6 }, /community_return_keys_in_use/],
      [{ look: { addresses: async () => { throw Error("community_return_address_unread"); } } }, /community_return_address_unread/],
      [{ assertStopped: async () => { throw Error("still running"); } }, /still running/],
      [{ assertApproved: async () => { throw Error("not signed"); } }, /not signed/],
    ] as [NonNullable<Parameters<typeof finish>[0]>, RegExp][]) {
      await assert.rejects(finish(changed), reason);
      assert.deepEqual(digests(), oldDigests);
      assert.equal(await readFile(botFile, "utf8"), bot);
      await blocked();
      if (!changed.transactions) continue;
      // The old server sent something. The next try waits again, and compares with the new counts.
      await assert.rejects(finish(changed), /community_return_too_early/);
      const later = { ...changed, now: () => readAt + 1_200_000 };
      await assert.rejects(finish({ ...later, transactions: async () => 8 }), { name: "AssertionError", message: "community_return_keys_in_use" }, "it still sends");
      await assert.rejects(finish({ transactions: async () => 8, now: () => readAt + 1_800_000,
        assertApproved: async () => { throw Error("past the counts"); } }), /past the counts/);
      await keep("returned/site.json", site);
    }
    // Same tables, different recorded release commit in state/returned: refused before settling or changing Telegram, naming both releases.
    await mkdir(join(state, "returned/state/service"), { recursive: true, mode: 0o700 });
    await keep("returned/state/service/web2-local-installation.json", { release: { body: { sourceHead: "4".repeat(40) } } });
    await assert.rejects(finish({ sourceHead: "5".repeat(40) }), (error: unknown) => {
      const err = error as { code?: string; status?: number; details?: Record<string, unknown> };
      assert.equal(err.code, "community_return_other_release");
      assert.equal(err.status, 409);
      assert.deepEqual(err.details, { copyRelease: "4".repeat(40), thisRelease: "5".repeat(40) });
      return true;
    });
    assert.deepEqual(digests(), oldDigests);
    assert.equal(await readFile(botFile, "utf8"), bot);
    await blocked();
    await rm(join(state, "returned/state/service/web2-local-installation.json"));
    // A directory in place of the hold must stop the return before settlement.
    const holdFile = join(plans, RETURN_HOLD);
    await mkdir(holdFile);
    await assert.rejects(finish(), { code: "EISDIR" });
    assert.deepEqual(digests(), oldDigests);
    assert.equal(await readFile(botFile, "utf8"), bot);
    await blocked();
    await rmdir(holdFile);

    // Cut after settling, before the plan.
    let approvals = 0;
    await assert.rejects(finish({ assertApproved: async () => { if (++approvals === 2) throw Error("cut"); } }), /cut/);
    assert.deepEqual(digests(), oldDigests);
    assert.equal(JSON.parse(await readFile(botFile, "utf8")).state, "disconnected");
    await blocked();
    const holdBytes = await readFile(holdFile);
    const { returnId, ...hold } = JSON.parse(holdBytes.toString("utf8"));
    assert.deepEqual(hold, { schema: "pirate.community-return-hold/1", copySha256: permit.copySha256 });
    assert.match(returnId, /^[0-9a-f]{64}$/);

    // Cut at final approval, after both tables commit and before startup is allowed.
    const newDigests = [[newDigest], [newDigest]];
    const afterCommit = Error("cut after plan commit");
    await assert.rejects(finish({ assertApproved: async (plan) => {
      assert.equal(nativeDigest(plan), newDigest);
      if (isDeepStrictEqual(digests(), newDigests)) throw afterCommit;
    } }), (error: unknown) => error === afterCommit);
    assert.deepEqual(digests(), newDigests);
    assert.deepEqual(await readFile(holdFile), holdBytes);
    await blocked();

    assert.equal((await finish())?.replaced, false);
    assert.deepEqual(digests(), newDigests);
    assert.deepEqual(await readFile(holdFile), holdBytes);
    assert.deepEqual(JSON.parse(await readFile(join(state, "returned/plan.json"), "utf8")), kept, "the old plan is kept");
    await assert.rejects(lstat(guardFile), { code: "ENOENT" });
    await assertStartAllowed(maintenance);
    assert.equal(await finish(), null, "it never runs twice");

    // A retry must still select this committed plan, machine and copy. A bad
    // read must not consume the baseline, but a changed count starts a new wait.
    const retry = (changed?: Parameters<typeof inputs>[0]) => recheckCommunityReturn(inputs(changed));
    await assert.rejects(retry({ hostFingerprint: "fp-3" }), /community_return_other_machine/);
    await assert.rejects(retry({ plan: newOriginal("fp-2", issuer.sign({ ...otherPlan, generation: 2 })) }), /community_return_plan_changed/);
    await keep("plans/" + RETURN_HOLD, { ...hold, returnId, copySha256: "b".repeat(64) });
    await assert.rejects(retry(), /community_return_hold_changed/);
    await writeFile(holdFile, holdBytes);
    const baseline = join(state, "returned/site.json");
    const saved = await readFile(baseline);
    await assert.rejects(retry({ assertApproved: async () => { throw Error("approval lost"); } }), /approval lost/);
    await assert.rejects(retry({ transactions: async () => NaN }), /community_return_chain_unreadable/);
    assert.deepEqual(await readFile(baseline), saved);
    const changed = { transactions: async (address: string) => address === "0x02" ? 8 : 5 };
    await assert.rejects(retry(changed), /community_return_keys_in_use/);
    await assert.rejects(retry(changed), /community_return_too_early/);
    await retry({ ...changed, now: () => readAt + 900_000 });
    assert.deepEqual(digests(), [[newDigest], [newDigest]]);
    await assertStartAllowed(maintenance);

    asked.length = 0;
    const replacedWithWarn = await bringBack({ plan: firstPlan, copyRelease: null, thisRelease: "5".repeat(40) });
    assert.equal(replacedWithWarn.digest, nativeDigest(JSON.parse(firstPlan)));
    assert.equal(replacedWithWarn.replaced, true);
    assert.deepEqual(replacedWithWarn.releaseWarning, {
      copyRelease: "missing",
      thisRelease: "5".repeat(40),
      copyReleaseSha256: livePlan.releaseSha256,
      thisReleaseSha256: returnedPlan.releaseSha256,
    });
    assert.deepEqual(asked, ["stopped", "approved"]);
    assert.deepEqual(await bringBack({ plan: firstPlan }), { digest: nativeDigest(JSON.parse(firstPlan)), replaced: false });
    await assert.rejects(bringBack({ plan: newOriginal("fp-2", issuer.sign({ ...otherPlan, generation: 2 })) }), /community_return_plan_changed/);
    assert.deepEqual(await readReturnedPlan(db), { digest: nativeDigest(JSON.parse(firstPlan)), original: firstPlan, upgrade: null });
    assert.equal(await db.prepare("SELECT original_digest FROM native_business_bindings WHERE record_id='lesson-1'").first("original_digest"),
      nativeDigest(JSON.parse(firstPlan)));
    assert.deepEqual(await attempts(), upgraded);
    await assert.rejects(db.prepare("UPDATE native_application_original SET original_json='{}'").run(), /native_original_immutable/);
    await assert.rejects(db.prepare("UPDATE native_business_bindings SET request_id='x'").run(), /native_business_binding_immutable/);
    // The ordinary first start of the new machine, and a restart.
    for (let start = 0; start < 2; start++) {
      const first = await maintenanceBootstrap.fetch(new Request("http://maintenance.internal/initialize", { method: "POST" }),
        { DB: db, MEDIA: media, MIGRATION_PLAN_JSON: JSON.stringify(returnedPlan), NATIVE_APPLICATION_ORIGINAL_JSON: firstPlan });
      assert.equal(first.status, 200, await first.clone().text());
    }
    // The old machine's records no longer start this database.
    await assert.rejects(startLive);

    // Use separate installations so the Live-only upgrade above remains covered.
    for (const privateDance of [false, true]) {
      const pairDb = await mf.getD1Database(privateDance ? "PRIVATE_PAIR" : "PAIR");
      const { prior, next } = liveQuicknetPlans(privateDance, priorReleaseSha, succReleaseSha);
      const initialize = (plan: MigrationPlanDocument, upgrade?: string) =>
        maintenanceBootstrap.fetch(
          new Request("http://maintenance.internal/initialize", { method: "POST" }),
          {
            DB: pairDb,
            MEDIA: media,
            MIGRATION_PLAN_JSON: JSON.stringify(plan),
            NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
            ...(upgrade ? { NATIVE_APPLICATION_UPGRADE_JSON: upgrade } : {}),
          },
        );
      const installed = await initialize(prior);
      assert.equal(installed.status, 200, await installed.clone().text());
      await pairDb.prepare(`INSERT INTO study_attempts
        (attempt_id,account_id,community_id,request_id,line_json,policy,started_at,state)
        VALUES ('a1','acc-1',?,'r1','{}','script_aware_token_phonetic_v5',1000,'ready')`)
        .bind(identity).run();
      const savedAttempt = () => pairDb.prepare("SELECT * FROM study_attempts WHERE attempt_id='a1'").first();
      const before = await savedAttempt();
      assert(before);
      await pairDb.batch([
        pairDb.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES ('p1','retained')"),
        pairDb.prepare(`INSERT INTO reward_inventory
          (program_id,received_atomic,reserved_atomic,paid_atomic,cost_atomic,audit_cursor)
          VALUES ('p1','9007199254741001','123','17','41','cursor-a')`),
      ]);
      const inventory = () => pairDb.prepare("SELECT * FROM reward_inventory WHERE program_id='p1'").first();
      const stock = await inventory();
      assert(stock);
      const columns = async () => (await pairDb.prepare("PRAGMA table_info(reward_inventory)")
        .all<{ name: string; type: string; notnull: number }>()).results;
      const oldColumns = await columns();
      assert(oldColumns.length > 0);
      const indexes = async () => (await pairDb.prepare(
        "SELECT name,tbl_name,sql FROM sqlite_schema WHERE type='index' ORDER BY name",
      ).all<{ name: string; tbl_name: string; sql: string | null }>()).results;
      const priorIndexes = await indexes();
      assert(priorIndexes.some((row) => row.name === "study_attempts_owner"));

      // A failed batch must leave neither a partial Live ledger nor new columns.
      const wrongPlan = structuredClone(next);
      const tail = wrongPlan.migrations.at(-1)!;
      tail.statements = [tail.sql];
      await assert.rejects(initialize(wrongPlan, upgradeRaw), /web2_upgrade_non_additive_migration_statement/);
      assert.deepEqual(await inventory(), stock);
      assert.deepEqual(await columns(), oldColumns);
      assert.equal(await pairDb.prepare("SELECT 1 FROM sqlite_schema WHERE name='live_broadcasts'").first(), null);

      const response = await initialize(next, upgradeRaw);
      assert.equal(response.status, 200, await response.clone().text());
      const result = (await response.json()) as typeof init2;
      assert.equal(result.upgraded, true);
      assert.deepEqual(result.appendedMigrations.map((m) => m.name), liveQuicknetAppend);
      const after = await columns();
      assert.deepEqual(after.slice(0, oldColumns.length), oldColumns);
      assert.deepEqual(
        after.slice(oldColumns.length).map(({ name, type, notnull }) => [name, type, notnull]),
        [["funding_high", "TEXT", 0], ["audit_high", "TEXT", 0]],
      );
      const names = new Set(priorIndexes.map((row) => row.name));
      assert.deepEqual((await indexes()).filter((row) => names.has(row.name)), priorIndexes);
      assert.equal(await pairDb.prepare("SELECT count(*) AS n FROM reward_anchor_slots").first("n"), 0);
      assert.equal(await pairDb.prepare("SELECT count(*) AS n FROM live_broadcasts").first("n"), 0);
      assert.deepEqual(await inventory(), { ...stock, funding_high: null, audit_high: null });
      await pairDb.prepare("UPDATE reward_inventory SET funding_high='001',audit_high='002' WHERE program_id='p1'").run();
      const slot = pairDb.prepare(`INSERT INTO reward_anchor_slots
        (sender,program_id,offer_id,commitment,opening_nonce,seal_nonce,opening_hash,seal_hash)
        VALUES (?,?,'o1','commitment','1','2',?,?)`);
      await assert.rejects(slot.bind("s1", "p1", null, "sealed").run(), /CHECK constraint/);
      await assert.rejects(slot.bind("s1", "missing", null, null).run(), /FOREIGN KEY constraint/);
      await slot.bind("s1", "p1", "opened", "sealed").run();
      await assert.rejects(slot.bind("s1", "p1", null, null).run(), /UNIQUE constraint/);
      const replay = await initialize(next, upgradeRaw);
      assert.equal(replay.status, 200, await replay.clone().text());
      assert.deepEqual(await savedAttempt(), before);
      assert.deepEqual(await inventory(), { ...stock, funding_high: "001", audit_high: "002" });
      assert.equal(await pairDb.prepare("SELECT seal_hash FROM reward_anchor_slots WHERE sender='s1'").first("seal_hash"), "sealed");
      assert.deepEqual(
        (await pairDb.prepare("SELECT name,sha256 FROM _pirate_linux_migrations ORDER BY ordinal").all()).results,
        next.migrations.map(({ name, sha256 }) => ({ name, sha256 })),
      );
    }

    // A site that skipped every release: from the oldest schema to the newest in
    // one step, with a row in each table that some migration changes.
    const jumpDb = await mf.getD1Database("JUMP");
    const everything = buildMigrationPlanDoc({
      ...EVERYTHING, studyGraderV5: true, frozenSchema: null, releaseSha256: succReleaseSha,
    });
    const jump = (target: typeof jumpDb, plan: MigrationPlanDocument, upgrade?: string) =>
      maintenanceBootstrap.fetch(
        new Request("http://maintenance.internal/initialize", { method: "POST" }),
        {
          DB: target,
          MEDIA: media,
          MIGRATION_PLAN_JSON: JSON.stringify(plan),
          NATIVE_APPLICATION_ORIGINAL_JSON: origRaw,
          ...(upgrade ? { NATIVE_APPLICATION_UPGRADE_JSON: upgrade } : {}),
        },
      );
    const installed = await jump(jumpDb, priorPlan);
    assert.equal(installed.status, 200, await installed.clone().text());
    await jumpDb.prepare("INSERT INTO community_accounts VALUES ('acc-1','author-1',1000)").run();
    const offer = (id: string, state: string) => jumpDb.prepare(`INSERT INTO reward_offers
      (program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state)
      VALUES ('p1',?,?,'song',2000,1000,'h','[]','i','e',?)`).bind(id, id, state);
    await jumpDb.batch([
      jumpDb.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES ('p1','retained')"),
      jumpDb.prepare(`INSERT INTO reward_inventory
        (program_id,received_atomic,reserved_atomic,paid_atomic,cost_atomic,audit_cursor)
        VALUES ('p1','9007199254741001','123','17','41','cursor-a')`),
      offer("open", "open"),
      offer("settled", "settled"),
      jumpDb.prepare(`INSERT INTO study_attempts
        (attempt_id,account_id,community_id,request_id,line_json,policy,started_at,state)
        VALUES ('a1','acc-1',?,'r1','{}','script_aware_token_phonetic_v4',1000,'ready')`).bind(identity),
    ]);
    const rows = async (table: string) =>
      (await jumpDb.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()).results;
    const [stock, offers, study] = [await rows("reward_inventory"), await rows("reward_offers"), await rows("study_attempts")];
    const began = Date.now();
    const jumped = await jump(jumpDb, everything, upgradeRaw);
    assert.equal(jumped.status, 200, await jumped.clone().text());
    assert.deepEqual(((await jumped.json()) as typeof init2).appendedMigrations.map((m) => m.name.slice(0, 4)),
      ["0022", "0023", "0024", "0028", "0029", "0030", "0031", "0032", "0033", "0034"]);
    assert.deepEqual(await rows("study_attempts"), study);
    assert.deepEqual(await rows("reward_inventory"), stock.map((row) => ({ ...row, funding_high: null, audit_high: null })));
    const after = await rows("reward_offers");
    assert.deepEqual(after.map(({ settled_at: _, ...row }) => row), offers);
    assert.equal(after[0]!.settled_at, null);
    // The month to claim an old prize begins with the upgrade.
    assert(Math.abs(Number(after[1]!.settled_at) - began) < 120_000);

    const freshDb = await mf.getD1Database("FRESH");
    const fresh = await jump(freshDb, everything);
    assert.equal(fresh.status, 200, await fresh.clone().text());
    const schema = async (target: typeof jumpDb) => (await target.prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type,name").all()).results;
    const names = (list: Record<string, unknown>[]) => list.map((row) => row.name);
    const [upgradedSchema, freshSchema] = [await schema(jumpDb), await schema(freshDb)];
    const own = (list: Record<string, unknown>[]) => list.filter((row) => !String(row.name).startsWith("_pirate_"));
    assert.deepEqual(names(own(upgradedSchema)), names(own(freshSchema)));
    assert.deepEqual(own(upgradedSchema), own(freshSchema));
    const songTables = ["song_participants", "song_commands", "song_memberships", "song_comments", "song_votes"];
    assert.equal(await jumpDb.prepare("SELECT author_id FROM community_accounts WHERE account_id='acc-1'").first("author_id"), "author-1");
    assert(names(upgradedSchema).includes("song_thread"));
    for (const table of songTables) assert.deepEqual(await rows(table), []);
    // Reopening a populated ledger must preserve a revoked membership and its reservation.
    await jumpDb.batch([
      jumpDb.prepare("INSERT INTO song_participants VALUES (?, 'acc-1', 'subject')").bind(identity),
      jumpDb.prepare("INSERT INTO song_commands VALUES ('request','payload','attempt','comment')"),
      jumpDb.prepare("INSERT INTO song_memberships VALUES (?, 'acc-1','subject','issuer','credential','request','attempt',0)").bind(identity),
      jumpDb.prepare("INSERT INTO song_comments VALUES (1,'comment',?,'post','acc-1',NULL,NULL,1,'kept')").bind(identity),
      jumpDb.prepare("INSERT INTO song_votes VALUES (?,'post','comment','acc-1',-1,2)").bind(identity),
    ]);
    const savedSongs = await Promise.all(songTables.map(rows));
    assert.equal((await jump(jumpDb, everything, upgradeRaw)).status, 200);
    assert.deepEqual(await Promise.all(songTables.map(rows)), savedSongs);

    // The release after the newest one brings a migration that changes the table
    // of the paid lives. One row in the list is all it needs.
    await jumpDb.prepare(`INSERT INTO live_paid_orders VALUES
      (?,'setup','acc-1','host','owner','payer','nonce','1','1',1,2048,1,'tx',5,'hash',0)`).bind(identity).run();
    const orders = await rows("live_paid_orders");
    const { migration: madeUpMigration, review } = makeUpMigration("live_paid_orders");
    const later: MigrationPlanDocument = {
      ...everything, releaseSha256: gen3ReleaseSha, migrations: [...everything.migrations, madeUpMigration],
    };
    const laterPlan = Buffer.from(JSON.stringify(later));
    const files = Object.fromEntries(later.migrations.map((m) => ["sql/" + m.name, m.sha256]));
    files["migration-plan.json"] = createHash("sha256").update(laterPlan).digest("hex");
    assert.throws(() => requirePaidLivePlan(files, laterPlan), /web2_live_paid_ledger_required/);
    await assert.rejects(jump(jumpDb, later, gen3Raw), /web2_upgrade_unreviewed_migration_append_profile/);
    const forget = review();
    t.after(forget);
    requirePaidLivePlan(files, laterPlan);
    const equal = await verifyAppendOnlySchemaEquivalence(everything, later);
    assert.equal(equal.upgradedSchemaSha256, equal.freshSuccessorSchemaSha256);
    // Its columns must be the reviewed ones, and all of them.
    for (const statements of [
      [madeUpMigration.statements[0]! + madeUpMigration.statements[1]!, madeUpMigration.statements[2]!],
      [madeUpMigration.sql],
    ]) await assert.rejects(
      jump(jumpDb, { ...later, migrations: [...everything.migrations, { ...madeUpMigration, statements }] }, gen3Raw),
      /web2_upgrade_non_additive_migration_statement/,
    );
    assert.deepEqual(await rows("live_paid_orders"), orders);
    const response = await jump(jumpDb, later, gen3Raw);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(((await response.json()) as typeof init2).appendedMigrations.map((m) => m.name), [madeUpMigration.name]);
    assert.deepEqual(await rows("live_paid_orders"), orders.map((row) => ({ ...row, note: null, tip: "none" })));
    const columns = async (target: typeof jumpDb, table: string) =>
      (await target.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map((row) => row.name);

    // The same from 0030, where a skipped migration only now makes that table.
    const pairDb = await mf.getD1Database("PRIVATE_PAIR");
    assert.deepEqual(await columns(pairDb, "live_paid_orders"), []);
    const skipping = await jump(pairDb, later, gen3Raw);
    assert.equal(skipping.status, 200, await skipping.clone().text());
    assert.deepEqual(((await skipping.json()) as typeof init2).appendedMigrations.map((m) => m.name.slice(0, 4)),
      ["0031", "0032", "0033", "0034", "0035"]);
    assert.deepEqual((await columns(pairDb, "live_paid_orders")).slice(-2), ["note", "tip"]);
    forget();

    // And from the oldest schema, where a skipped migration rebuilds the table.
    const study34 = makeUpMigration("study_attempts");
    t.after(study34.review());
    const oldestDb = await mf.getD1Database("OLDEST");
    const oldest = await jump(oldestDb, priorPlan);
    assert.equal(oldest.status, 200, await oldest.clone().text());
    await oldestDb.prepare(`INSERT INTO study_attempts
      (attempt_id,account_id,community_id,request_id,line_json,policy,started_at,state)
      VALUES ('a1','acc-1',?,'r1','{}','script_aware_token_phonetic_v4',1000,'ready')`).bind(identity).run();
    const all = { ...everything, migrations: [...everything.migrations, study34.migration] };
    const whole = await jump(oldestDb, all, upgradeRaw);
    assert.equal(whole.status, 200, await whole.clone().text());
    assert.deepEqual((await oldestDb.prepare("SELECT attempt_id,policy,note,tip FROM study_attempts").all()).results,
      [{ attempt_id: "a1", policy: "script_aware_token_phonetic_v4", note: null, tip: "none" }]);
  } finally {
    await mf.dispose();
    await hosted.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("the backup lists 140,000 stored files", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "pw2-many-files-"));
  try {
    const blobs = join(workDir, "objects-site/blobs");
    await mkdir(blobs, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 140_000; i++) writeFileSync(join(blobs, String(i)), String(i));
    const inventory = await collectObjectStorageInventory(workDir);
    assert.equal(inventory.length, 140_000);
    const found = new Map(inventory.map((row) => [row.relativePath, row]));
    for (const i of ["0", "139999"])
      assert.deepEqual(found.get("objects-site/blobs/" + i), {
        relativePath: "objects-site/blobs/" + i, size: i.length,
        sha256: createHash("sha256").update(i).digest("hex"),
      });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("WAL-backed populated pre-migration backup trial-restores to a separate directory, preserves private control files, accounts for R2 objects, and rejects corrupt/mismatched archives", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "pw2-wal-backup-"));
  try {
    const dbRoot = join(workDir, "state/database");
    const objRoot = join(workDir, "state/objects");
    const ctrlRoot = join(workDir, "state/configuration");
    const backupsRoot = join(workDir, "state/maintenance/backups");
    await mkdir(dbRoot, { recursive: true, mode: 0o700 });
    await mkdir(objRoot, { recursive: true, mode: 0o700 });
    await mkdir(ctrlRoot, { recursive: true, mode: 0o700 });

    const priorReleaseSha = "c".repeat(64);
    const priorPlan = buildMigrationPlanDoc({
      privateDance: false,
      frozenSchema: B427D02B_SCHEMA,
      releaseSha256: priorReleaseSha,
    });
    const originalDigest = "d".repeat(64);
    const priorPolicyDigest = "e".repeat(64);
    const durableScope = "f".repeat(64);

    // Create TWO SQLite files under stateRoots.database:
    // (a) Main WAL-backed populated app D1 DB with UNCHECKPOINTED WAL frames!
    // (b) Auxiliary SQLite file proving per-file integrity vs single app-DB checks.
    const appDbPath = join(dbRoot, "app-d1.sqlite");
    const auxDbPath = join(dbRoot, "aux-meta.sqlite");

    const appDb = new DatabaseSync(appDbPath);
    try {
      appDb.exec("PRAGMA journal_mode = WAL;");
      appDb.exec("PRAGMA wal_autocheckpoint = 0;");
      appDb.exec("PRAGMA foreign_keys = ON;");
      appDb.exec(
        `CREATE TABLE _pirate_linux_migrations(ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, release_sha256 TEXT NOT NULL);`,
      );
      for (let i = 0; i < priorPlan.migrations.length; i++) {
        const m = priorPlan.migrations[i]!;
        for (const stmt of m.statements) {
          if (stmt.trim()) appDb.exec(stmt);
        }
        appDb
          .prepare("INSERT INTO _pirate_linux_migrations VALUES(?,?,?,?)")
          .run(i + 1, m.name, m.sha256, priorReleaseSha);
      }
      appDb.exec(
        "CREATE TABLE _pirate_web2_schema(singleton INTEGER PRIMARY KEY CHECK(singleton=1),manifest_sha256 TEXT NOT NULL,release_sha256 TEXT NOT NULL,schema_json TEXT NOT NULL);",
      );
      for (const overlay of priorPlan.web2Schema.overlays) {
        for (const stmt of overlay.statements) {
          appDb.exec(stmt);
        }
      }
      appDb
        .prepare(
          "INSERT INTO native_application_original(singleton, original_digest, original_json) VALUES(1, ?, '{}')",
        )
        .run(originalDigest);
      const schemaDoc = (
        appDb
          .prepare(
            `SELECT json_group_array(json_array(type,name,tbl_name,sql)) AS doc FROM
             (SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name)`,
          )
          .get() as { doc: string }
      ).doc;
      appDb
        .prepare("INSERT INTO _pirate_web2_schema VALUES(1, ?, ?, ?)")
        .run("1".repeat(64), priorReleaseSha, schemaDoc);
      appDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      appDb
        .prepare(
          "INSERT INTO community_accounts(account_id, author_id, created_at) VALUES('wal-acc-1', '0x" +
            "aa".repeat(32) +
            "', 2000)",
        )
        .run();
      appDb
        .prepare(
          "INSERT INTO community_profiles(community_id, account_id, revision, display_name, bio) VALUES('0x" +
            "11".repeat(32) +
            "', 'wal-acc-1', 1, 'WAL Uncheckpointed Steward', 'Only in WAL before backup')",
        )
        .run();
      const walStat = await lstat(appDbPath + "-wal");
      assert(walStat.size > 0, "expected non-empty active WAL file");

      // Capture a true crash image WHILE the writer connection is still open so
      // WAL-only rows remain uncheckpointed in -wal (not yet in the main file!).
      const liveMainPath = join(workDir, "live-main-only.sqlite");
      await copyFile(appDbPath, liveMainPath);
      const mainOnlyDb = new DatabaseSync(liveMainPath, { readOnly: true });
      try {
        const mainOnlyAccounts = (
          mainOnlyDb.prepare("SELECT count(*) AS c FROM community_accounts").get() as {
            c: number;
          }
        ).c;
        assert.equal(
          mainOnlyAccounts,
          0,
          "WAL-only rows must not exist in main file before checkpoint",
        );
      } finally {
        mainOnlyDb.close();
      }
      const crashCopyDir = join(workDir, "crash-db-copy");
      await mkdir(crashCopyDir, { recursive: true, mode: 0o700 });
      await copyFile(appDbPath, join(crashCopyDir, "app-d1.sqlite"));
      await copyFile(appDbPath + "-wal", join(crashCopyDir, "app-d1.sqlite-wal"));
      try {
        await copyFile(appDbPath + "-shm", join(crashCopyDir, "app-d1.sqlite-shm"));
      } catch {
        /* shm is optional on crash image */
      }
      appDb.close();
      // Replace dbRoot/app-d1.sqlite* with the exact uncheckpointed crash image!
      await rm(appDbPath + "-wal", { force: true });
      await rm(appDbPath + "-shm", { force: true });
      await copyFile(join(crashCopyDir, "app-d1.sqlite"), appDbPath);
      await copyFile(join(crashCopyDir, "app-d1.sqlite-wal"), appDbPath + "-wal");
      const crashWalStat = await lstat(appDbPath + "-wal");
      assert(crashWalStat.size > 0, "crash image must retain active -wal frames");
    } catch (err) {
      try {
        appDb.close();
      } catch {
        /* already closed */
      }
      throw err;
    }

    const auxDb = new DatabaseSync(auxDbPath);
    try {
      auxDb.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);");
      auxDb.exec("INSERT INTO meta VALUES('version', '1');");
    } finally {
      auxDb.close();
    }

    // Populate real Miniflare R2 object under stateRoots.objects!
    const mfR2 = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      compatibilityDate: "2026-08-06",
      r2Buckets: { MEDIA: "wal-test-r2" },
      r2Persist: objRoot,
    });
    const r2 = await mfR2.getR2Bucket("MEDIA");
    await r2.put("submissions/song-1/audio.mp3", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    await mfR2.dispose();

    // Create private prior control files (mode 0600).
    const admissionPath = join(ctrlRoot, "host-admission.json");
    const launchPath = join(ctrlRoot, "web2-launch.json");
    const boundPath = join(ctrlRoot, "web2-bound-runtime.json");
    await writeFile(admissionPath, JSON.stringify({ gen: 1, kind: "admission" }) + "\n", { mode: 0o600 });
    await writeFile(launchPath, JSON.stringify({ gen: 1, kind: "launch" }) + "\n", { mode: 0o600 });
    await writeFile(boundPath, JSON.stringify({ gen: 1, kind: "bound" }) + "\n", { mode: 0o600 });

    const priorLedgerDigest = sha256Text(
      JSON.stringify(priorPlan.migrations.map((m) => ({ name: m.name, sha256: m.sha256 }))),
    );
    const created = await createAndVerifyPreMigrationBackup({
      backupsRoot,
      backupDirName: "wal-test-backup",
      databaseRoot: dbRoot,
      objectsRoot: objRoot,
      installationId: "wal-inst-1",
      durableScope,
      originalDigest,
      previousGeneration: 1,
      targetGeneration: 2,
      previousReleaseSha256: priorReleaseSha,
      targetReleaseSha256: "2".repeat(64),
      priorPolicyDigest,
      successorPolicyDigest: "3".repeat(64),
      priorMigrations: priorPlan.migrations,
      priorMigrationLedgerDigest: priorLedgerDigest,
      appendedMigrations: [
        {
          name: "0022_dance_private_practice.sql",
          sha256: "18c41e8e0bcb281ceda86b1bd6f3f3859232c143bd8728aebbd5bd1597f6f4d3",
        },
        {
          name: "0023_dance_private_verdict_release.sql",
          sha256: "dfa29b5cfa6bf55317506be2862ab3a1c9dbaf362fc719d539a84ed43aaaa57f",
        },
      ],
      appendProfileId: "private-dance-v1",
      predecessorBaseline: {
        schema: "pirate.web2-upgrade-baseline/1",
        communityId: "0x" + "11".repeat(32),
        canonicalOrigin: "https://wal.example",
        emptyFeed: true,
      },
      controlFilesToPreserve: [
        { key: "hostAdmission", sourcePath: admissionPath, required: true },
        { key: "web2Launch", sourcePath: launchPath, required: true },
        { key: "web2BoundRuntime", sourcePath: boundPath, required: false },
      ],
    });

    assert.equal(created.manifest.trialRestoreVerified.sqliteFilesChecked, 2);
    assert.equal(created.manifest.trialRestoreVerified.applicationDatabaseVerified, true);
    assert.equal(created.manifest.applicationDatabaseRelPath, "app-d1.sqlite");
    assert.equal(created.manifest.trialRestoreVerified.populatedRowCounts.community_accounts, 1);
    assert.equal(created.manifest.trialRestoreVerified.populatedRowCounts.community_profiles, 1);
    assert.equal(created.manifest.preservedControlFiles.length, 3);
    assert(
      created.manifest.objectInventory.some(
        (o) => o.relativePath === "r2:submissions/song-1/audio.mp3",
      ),
    );

    // Prove the WAL-written row actually exists inside the standalone backed-up SQLite!
    const backupDb = new DatabaseSync(
      join(created.backupDir, "database/app-d1.sqlite"),
      { readOnly: true },
    );
    try {
      const row = backupDb
        .prepare("SELECT display_name FROM community_profiles WHERE account_id='wal-acc-1'")
        .get() as { display_name: string } | undefined;
      assert.equal(row?.display_name, "WAL Uncheckpointed Steward");
    } finally {
      backupDb.close();
    }

    // Add a post-upgrade Dance media object to R2 and verify accounting!
    const mfR2After = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      compatibilityDate: "2026-08-06",
      r2Buckets: { MEDIA: "wal-test-r2" },
      r2Persist: objRoot,
    });
    const r2After = await mfR2After.getR2Bucket("MEDIA");
    await r2After.put("dance/submissions/rev-1/video.mp4", new Uint8Array([9, 8, 7, 6, 5]));
    await mfR2After.dispose();

    const verifiedOk = await verifyPreMigrationBackupArchive({
      manifestPath: created.manifestPath,
      expectedManifestSha256: created.manifestSha256,
      installationId: "wal-inst-1",
      durableScope,
      originalDigest,
      priorPolicyDigest,
      objectsRoot: objRoot,
      trialVerifyRoot: backupsRoot,
    });
    assert.equal(verifiedOk.objectDiff.preUpgradeObjectsVerified, 1);
    assert.equal(verifiedOk.objectDiff.postUpgradeAddedObjects.length, 1);
    assert.equal(
      verifiedOk.objectDiff.postUpgradeAddedObjects[0]!.relativePath,
      "r2:dance/submissions/rev-1/video.mp4",
    );

    // Negative controls:
    await assert.rejects(
      () =>
        verifyPreMigrationBackupArchive({
          manifestPath: created.manifestPath,
          expectedManifestSha256: "0".repeat(64),
          installationId: "wal-inst-1",
          durableScope,
          originalDigest,
          priorPolicyDigest,
          objectsRoot: objRoot,
          trialVerifyRoot: backupsRoot,
        }),
      /web2_restore_backup_manifest_digest_mismatch/,
    );
    await assert.rejects(
      () =>
        verifyPreMigrationBackupArchive({
          manifestPath: created.manifestPath,
          expectedManifestSha256: created.manifestSha256,
          installationId: "wrong-inst",
          durableScope,
          originalDigest,
          priorPolicyDigest,
          objectsRoot: objRoot,
          trialVerifyRoot: backupsRoot,
        }),
      /web2_restore_backup_identity_mismatch/,
    );

    const savedCtrlBytes = await readFile(
      join(created.backupDir, "control-files/hostAdmission.json"),
    );
    await writeFile(
      join(created.backupDir, "control-files/hostAdmission.json"),
      "{\"tampered\":true}\n",
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        verifyPreMigrationBackupArchive({
          manifestPath: created.manifestPath,
          expectedManifestSha256: created.manifestSha256,
          installationId: "wal-inst-1",
          durableScope,
          originalDigest,
          priorPolicyDigest,
          objectsRoot: objRoot,
          trialVerifyRoot: backupsRoot,
        }),
      /web2_restore_backup_control_file_corrupt/,
    );
    await writeFile(
      join(created.backupDir, "control-files/hostAdmission.json"),
      savedCtrlBytes,
      { mode: 0o600 },
    );

    const savedDbBytes = await readFile(
      join(created.backupDir, "database/aux-meta.sqlite"),
    );
    await writeFile(
      join(created.backupDir, "database/aux-meta.sqlite"),
      Buffer.from("not-a-valid-sqlite-database"),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        verifyPreMigrationBackupArchive({
          manifestPath: created.manifestPath,
          expectedManifestSha256: created.manifestSha256,
          installationId: "wal-inst-1",
          durableScope,
          originalDigest,
          priorPolicyDigest,
          objectsRoot: objRoot,
          trialVerifyRoot: backupsRoot,
        }),
      /web2_restore_backup_file_digest_mismatch/,
    );
    await writeFile(
      join(created.backupDir, "database/aux-meta.sqlite"),
      savedDbBytes,
      { mode: 0o600 },
    );

    await chmod(created.manifestPath, 0o644);
    await assert.rejects(
      () =>
        verifyPreMigrationBackupArchive({
          manifestPath: created.manifestPath,
          expectedManifestSha256: created.manifestSha256,
          installationId: "wal-inst-1",
          durableScope,
          originalDigest,
          priorPolicyDigest,
          objectsRoot: objRoot,
          trialVerifyRoot: backupsRoot,
        }),
      /web2_restore_backup_custody_invalid/,
    );
    await chmod(created.manifestPath, 0o600);

    // Only root can give a file away, as in the root shards.
    if (process.getuid!() === 0) {
      for (const path of [created.manifestPath, created.backupDir]) {
        await chown(path, 1, 1);
        await assert.rejects(
          () =>
            verifyPreMigrationBackupArchive({
              manifestPath: created.manifestPath,
              expectedManifestSha256: created.manifestSha256,
              installationId: "wal-inst-1",
              durableScope,
              originalDigest,
              priorPolicyDigest,
              objectsRoot: objRoot,
              trialVerifyRoot: backupsRoot,
            }),
          /web2_restore_backup_custody_invalid/,
        );
        await chown(path, 0, 0);
      }
    }

    const preObj = created.manifest.objectInventory[0]!;
    assert(preObj.blobRelPath);
    const blobPath = join(objRoot, preObj.blobRelPath);
    const savedBlob = await readFile(blobPath);
    await writeFile(blobPath, Buffer.from("corrupted-audio-blob"));
    await assert.rejects(
      () =>
        verifyPreMigrationBackupArchive({
          manifestPath: created.manifestPath,
          expectedManifestSha256: created.manifestSha256,
          installationId: "wal-inst-1",
          durableScope,
          originalDigest,
          priorPolicyDigest,
          objectsRoot: objRoot,
          trialVerifyRoot: backupsRoot,
        }),
      /web2_restore_pre_upgrade_object_missing_or_changed/,
    );
    await writeFile(blobPath, savedBlob);

    // Stale staging directory cleanup removes .staging-* / .trial-restore-* while preserving completed backups.
    const staleStage = join(backupsRoot, ".staging-wal-inst-1-gen1-to-gen2-deadbeef");
    const staleTrial = join(backupsRoot, ".trial-restore-wal-inst-1-gen1-to-gen2-cafebabe");
    await mkdir(staleStage, { recursive: true, mode: 0o700 });
    await mkdir(staleTrial, { recursive: true, mode: 0o700 });
    const removed = await cleanupStaleBackupStagingDirectories(
      backupsRoot,
      "wal-inst-1-gen1-to-gen2",
    );
    assert.deepEqual(removed, [
      ".staging-wal-inst-1-gen1-to-gen2-deadbeef",
      ".trial-restore-wal-inst-1-gen1-to-gen2-cafebabe",
    ]);
    await lstat(created.manifestPath);

    // Cross-generation queue state compatibility check (stateRoots.jobs)
    // matching real workerd PersistentQueue storage (V8 0xFF0F blobs, _cf_KV,
    // _cf_METADATA, and metadata.sqlite _cf_ALARM):
    const jobsRoot = join(workDir, "state/jobs");
    const nsDir = join(jobsRoot, `queue-v1-${durableScope}`);
    await mkdir(nsDir, { recursive: true, mode: 0o700 });
    const queueDbPath = join(nsDir, `${"a".repeat(64)}.sqlite`);
    const metaDbPath = join(nsDir, "metadata.sqlite");
    const v8Blob = (tag: string) =>
      Buffer.concat([Buffer.from([0xff, 0x0f]), Buffer.from(tag, "utf8")]);
    {
      const qDb = new DatabaseSync(queueDbPath);
      try {
        qDb.exec(
          "CREATE TABLE _cf_KV(key TEXT PRIMARY KEY, value BLOB); CREATE TABLE _cf_METADATA(key TEXT PRIMARY KEY, value BLOB);",
        );
        qDb
          .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
          .run("identity", v8Blob("identity-v1"));
        qDb
          .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
          .run("stats", v8Blob("stats-idle"));
        qDb
          .prepare("INSERT INTO _cf_METADATA VALUES(?, ?)")
          .run("version", v8Blob("1"));
      } finally {
        qDb.close();
      }
      const mDb = new DatabaseSync(metaDbPath);
      try {
        mDb.exec("CREATE TABLE _cf_ALARM(id INTEGER PRIMARY KEY, time INTEGER);");
      } finally {
        mDb.close();
      }
    }
    const idleReport = await inspectQueueStateForRestore(jobsRoot);
    assert.equal(idleReport.compatible, true);
    assert.equal(idleReport.sqliteFilesChecked, 2);
    assert.equal(idleReport.pendingMessages, 0);
    assert.equal(idleReport.deadMessages, 0);
    assert.equal(idleReport.pendingAlarms, 0);

    // Inert dead letter (`d:*`) with zero pending messages and zero alarms MUST
    // be preserved and allowed, reporting count without exposing contents!
    const deadSecretSentinel = "DEAD_LETTER_PAYLOAD_MUST_NOT_LEAK_7731";
    {
      const qDb = new DatabaseSync(queueDbPath);
      try {
        qDb
          .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
          .run("d:dead-job-1", v8Blob(deadSecretSentinel));
      } finally {
        qDb.close();
      }
    }
    const deadReport = await inspectQueueStateForRestore(jobsRoot);
    assert.equal(deadReport.compatible, true);
    assert.equal(deadReport.pendingMessages, 0);
    assert.equal(deadReport.deadMessages, 1);
    assert.equal(deadReport.pendingAlarms, 0);
    assert.ok(
      !JSON.stringify(deadReport).includes(deadSecretSentinel),
      "queue summary must never expose dead-letter contents",
    );

    // Enqueue a pending cross-generation Dance job (`m:` + `t:` + `_cf_ALARM`)
    // -> restore MUST refuse before mutation!
    {
      const qDb2 = new DatabaseSync(queueDbPath);
      try {
        qDb2
          .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
          .run("t:0000001796600000:dance-job-1", v8Blob("dance-job-1"));
        qDb2
          .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
          .run("m:dance-job-1", v8Blob("community-media/1-secret-payload"));
      } finally {
        qDb2.close();
      }
      const mDb2 = new DatabaseSync(metaDbPath);
      try {
        mDb2.prepare("INSERT INTO _cf_ALARM VALUES(1, 1796600000000)").run();
      } finally {
        mDb2.close();
      }
    }
    const pendingSummary = await readQueueStateSummary(jobsRoot);
    assert.equal(pendingSummary.compatible, false);
    assert.equal(pendingSummary.reason, "pending_queue_messages");
    assert.equal(pendingSummary.pendingMessages, 1);
    assert.equal(pendingSummary.deadMessages, 1);
    assert.equal(pendingSummary.pendingAlarms, 1);
    assert.ok(
      !JSON.stringify(pendingSummary).includes("secret-payload"),
      "queue summary must never expose pending message contents",
    );
    await assert.rejects(
      () => inspectQueueStateForRestore(jobsRoot),
      /web2_restore_queue_state_incompatible/,
    );

    // Active `_cf_ALARM` alone (without m:/t: keys) ALSO fails closed.
    {
      const qDb3 = new DatabaseSync(queueDbPath);
      try {
        qDb3.exec("DELETE FROM _cf_KV WHERE key LIKE 't:%' OR key LIKE 'm:%'");
      } finally {
        qDb3.close();
      }
    }
    const alarmSummary = await readQueueStateSummary(jobsRoot);
    assert.equal(alarmSummary.compatible, false);
    assert.equal(alarmSummary.reason, "pending_queue_alarms");
    assert.equal(alarmSummary.pendingAlarms, 1);
    await assert.rejects(
      () => inspectQueueStateForRestore(jobsRoot),
      /web2_restore_queue_state_incompatible/,
    );

    // Unrecognized non-empty SQLite schema in jobsRoot also fails closed.
    const unknownJobsRoot = join(workDir, "state/jobs-unknown");
    await mkdir(unknownJobsRoot, { recursive: true, mode: 0o700 });
    const uDb = new DatabaseSync(join(unknownJobsRoot, "custom.sqlite"));
    try {
      uDb.exec("CREATE TABLE custom_jobs(id TEXT PRIMARY KEY);");
      uDb.exec("INSERT INTO custom_jobs VALUES('j1');");
    } finally {
      uDb.close();
    }
    await assert.rejects(
      () => inspectQueueStateForRestore(unknownJobsRoot),
      /web2_restore_queue_state_incompatible/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("acquireWeb2ServiceControl cleans owned lock inode if post-link syncDirectory fails", async () => {
  const controlDir = await mkdtemp(join(tmpdir(), "pirate-lease-sync-fail-"));
  await chmod(controlDir, 0o700);
  try {
    await assert.rejects(
      () =>
        acquireWeb2ServiceControl(controlDir, "lease-sync-fail-inst", {
          syncDirectory: async () => {
            throw new Error("injected_post_link_sync_failure");
          },
        }),
      /injected_post_link_sync_failure/,
    );
    // Owned single-link untagged service lock MUST have been unlinked cleanly!
    await assert.rejects(
      () => lstat(join(controlDir, "active-web2-service.json")),
      /ENOENT/,
    );
    // Subsequent normal acquisition succeeds cleanly without EEXIST!
    const ctrl = await acquireWeb2ServiceControl(
      controlDir,
      "lease-sync-fail-inst",
    );
    try {
      await ctrl.lease.assertHeld();
    } finally {
      await ctrl.closeControl();
    }
    await assert.rejects(
      () => lstat(join(controlDir, "active-web2-service.json")),
      /ENOENT/,
    );
  } finally {
    await rm(controlDir, { recursive: true, force: true });
  }
});

test("scanSessionDescendants ignores ENOENT and ESRCH per-PID races while failing closed on other errors and live descendants", async () => {
  const errWithCode = (code: string) =>
    Object.assign(new Error(`simulated_${code}`), { code });

  // ENOENT and ESRCH disappearances are skipped; live descendants (including comm with spaces/parens) are returned.
  const found = await scanSessionDescendants(4242, {
    readdir: async () => ["self", "101", "102", "103", "104", "105"],
    readFile: async (path) => {
      if (path === "/proc/101/stat") throw errWithCode("ENOENT");
      if (path === "/proc/102/stat") throw errWithCode("ESRCH");
      if (path === "/proc/103/stat") return "103 (worker (sub) 1) S 100 4242 4242 0 -1";
      if (path === "/proc/104/stat") return "104 (unrelated) S 1 9999 9999 0 -1";
      if (path === "/proc/105/stat") return "105 (child) R 103 4242 4242 0 -1";
      throw new Error("unexpected_path:" + path);
    },
  });
  assert.deepEqual(found, [103, 105]);

  // Empty when every scanned PID disappeared with ENOENT or ESRCH.
  const empty = await scanSessionDescendants(4242, {
    readdir: async () => ["201", "202"],
    readFile: async (path) => {
      throw errWithCode(path === "/proc/201/stat" ? "ENOENT" : "ESRCH");
    },
  });
  assert.deepEqual(empty, []);

  // Any other error (e.g. EACCES / EIO) MUST fail closed rather than being swallowed.
  for (const code of ["EACCES", "EIO"]) {
    await assert.rejects(
      () =>
        scanSessionDescendants(4242, {
          readdir: async () => ["301"],
          readFile: async () => {
            throw errWithCode(code);
          },
        }),
      (error: unknown) => (error as NodeJS.ErrnoException)?.code === code,
    );
  }
});
