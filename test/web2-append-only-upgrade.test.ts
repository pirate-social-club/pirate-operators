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
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";
import type { Address, Hex } from "viem";
import { scanSessionDescendants } from "../deploy/linux/backend-command.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  parseTopLevelAdditiveSqlStatement,
  validateAppendOnlyMigrationTransition,
} from "../deploy/linux/web2-append-only-migrations.ts";
import {
  cleanupStaleBackupStagingDirectories,
  createAndVerifyPreMigrationBackup,
  inspectQueueStateForRestore,
  readQueueStateSummary,
  verifyAppendOnlySchemaEquivalence,
  verifyPreMigrationBackupArchive,
  type MigrationPlanDocument,
} from "../deploy/linux/web2-append-only-backup.ts";
import maintenanceBootstrap from "../deploy/linux/maintenance.bootstrap.mjs";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import { verifyWeb2PlanForSigning } from "../deploy/linux/web2-plan-signing.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { dancePolicyHash, danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../packages/community/native-business-binding.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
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
const B427D02B_COMMIT = "b427d02b4971551ca26bdee7b763e1c35834084e";

const sha256Text = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

function buildMigrationPlanDoc(options: {
  privateDance: boolean;
  overlayCommit: string | null;
  releaseSha256: string;
}): MigrationPlanDocument {
  const allNames = options.overlayCommit
    ? execFileSync(
        "git",
        [
          "ls-tree",
          "--name-only",
          `${options.overlayCommit}:apps/community-wizard/infra/migrations`,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      )
        .trim()
        .split("\n")
    : execFileSync("ls", ["-1", MIGRATIONS_DIR], {
        encoding: "utf8",
      })
        .trim()
        .split("\n");
  const selectedNames = communityMigrations(allNames, {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
    ...(options.privateDance ? { privateDance: true } : {}),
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
    const sql = options.overlayCommit
      ? execFileSync("git", ["show", `${options.overlayCommit}:${name}`], {
          cwd: REPO_ROOT,
          encoding: "utf8",
        })
      : execFileSync("cat", [join(REPO_ROOT, name)], { encoding: "utf8" });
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
    overlayCommit: B427D02B_COMMIT,
    releaseSha256: "1".repeat(64),
  });
  const successorPlan = buildMigrationPlanDoc({
    privateDance: true,
    overlayCommit: null,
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
    overlayCommit: null,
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

test("atomic D1 upgradeWeb2Schema applies 0022+0023 over populated b427d02b state, preserves data and triggers, replays idempotently, and refuses drift/downgrade", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "pw2-append-d1-"));
  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  const issuer = makeTestIssuer();
  const priorReleaseSha = "a".repeat(64);
  const succReleaseSha = "b".repeat(64);
  const priorPlan = buildMigrationPlanDoc({
    privateDance: false,
    overlayCommit: B427D02B_COMMIT,
    releaseSha256: priorReleaseSha,
  });
  const succPlan = buildMigrationPlanDoc({
    privateDance: true,
    overlayCommit: null,
    releaseSha256: succReleaseSha,
  });

  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: { DB: "append-d1-test" },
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
    const makeSignedPlan = (generation: number, artifact: string, source: string) =>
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
        hostFingerprint: "fp-1",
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

    // 4. Downgrade back to gen-1 fails closed!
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
  } finally {
    await mf.dispose();
    await hosted.close();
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
      overlayCommit: B427D02B_COMMIT,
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

test("rev-2 privatePractice plan signing binds exact configuration SHA-256 and release profile/revision", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "pirate-pp-plan-sign-"));
  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  try {
    const issuer = makeTestIssuer();
    const trust = issuer.trust;
    const origin = "https://dance-sign.example.test";
    const input = await hosted.permissionless();
    input.config.app.origin = origin;
    input.config.feed.endpoint = origin + "/api/feed";
    const cfgBytes = new TextEncoder().encode(canonical(input.config));
    const cfgPin = await preparePin(cfgBytes, "application/json");
    hosted.pins.set(cfgPin.uri, cfgBytes);
    input.body.config = input.config;
    input.body.uri = cfgPin.uri;
    const prepared = await hosted.prepare(input);
    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("pp-sign-plan").slice(2),
      postingPeriod: "pp-sign-period",
      rpcUrl: "https://rpc.example.test",
      ipfsGateways: ["https://ipfs.example.test"],
      managedOrigin: "https://managed.example.test",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "600" },
    };
    const regTxHash = ("0x" + "1".repeat(64)) as Hex;
    const regBlockHash = ("0x" + "2".repeat(64)) as Hex;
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
            transactionHash: regTxHash,
            receipt: {
              transactionHash: regTxHash,
              blockNumber: String(input.profile.deploymentBlock + 1n),
              blockHash: regBlockHash,
              status: "success",
            },
          },
        ],
      },
      authorization: {
        enrollment: enrollmentDocument(prepared.e),
        controllerSignature: prepared.auth.controllerSignature,
      },
    });
    const rev2Config = {
      ...structuredClone(input.config),
      configurationRevision: 2,
      learningRecords: ("0x" + "9".repeat(40)) as Address,
    };
    const rev2Sha256 = canonicalDigest(rev2Config);
    assert.notEqual(rev2Sha256, canonicalDigest(draft.configuration));

    const installationId = "pp-sign-inst-1";
    const durableScope = "a".repeat(64);
    const targetDigest = "b".repeat(64);
    const hostFingerprint = "host-fp-pp-sign";
    const releaseArtifactDigest = ("0x" + "c".repeat(64)) as Hex;
    const releaseSourceDigest = ("0x" + "d".repeat(64)) as Hex;
    const registrationAuthority = {
      registrar: hosted.policy.registrar,
      registrarRevision: String(hosted.policy.registrarRevision),
      maxSafeBlockAgeSeconds: "600",
    };
    const currentAdmissionFile = join(workDir, "web2-host-admission.json");
    const boundRuntimeFile = join(workDir, "web2-upgrade-bound-runtime.json");
    const nowMs = Date.now();
    const hostAdmission = issuer.sign({
      schema: "pirate.linux-web2-host-admission/1",
      installationId,
      directoryInstallationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation: 2,
      issuedAt: nowMs - 5_000,
      expiresAt: nowMs + 3_600_000,
      hostFingerprint,
      releaseArtifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(draft),
      revokedPlanIds: [],
    });
    await writeFile(currentAdmissionFile, JSON.stringify(hostAdmission) + "\n", {
      mode: 0o600,
    });

    const writeBoundRelease = async (
      applicationBindings: Array<{ name: string; text?: string }>,
    ) => {
      const fullReleaseBody = {
        schema: "pirate.complete-linux-web2-release/1",
        artifactDigest: releaseArtifactDigest,
        sourceDigest: releaseSourceDigest,
        graph: {
          installationId,
          durableScope,
          directoryRuntimeBinding: JSON.stringify(draft.deployment),
          applicationBindings,
        },
      } as unknown as FullRelease;
      const signedFull = issuer.sign(fullReleaseBody);
      const signedApp = issuer.sign(
        web2ApplicationReleaseBody(fullReleaseBody),
      );
      await writeFile(
        boundRuntimeFile,
        JSON.stringify({
          schema: "pirate.web2-bound-runtime/1",
          release: signedFull,
          applicationRelease: signedApp,
          admission: hostAdmission,
        }) + "\n",
        { mode: 0o600 },
      );
    };

    const admission = {
      purpose: "install-plan" as const,
      generation: 2,
      durableScope,
      hostFingerprint,
      targetDigest,
      releaseArtifactDigest,
      releaseSourceDigest,
      registeredPlan: {
        currentAdmissionFile,
        boundRuntimeFile,
        registrationAuthority,
        privatePracticeConfigurationRevision: 2,
        privatePracticeConfigurationSha256: rev2Sha256,
      },
    };
    const nowSec = String(Math.floor(Date.now() / 1000) - 2);
    const planBody = {
      schema: "pirate.linux-web2-install-plan/1",
      planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
      installationId,
      durableScope,
      generation: 2,
      hostFingerprint,
      releaseArtifactDigest,
      releaseSourceDigest,
      targetDigest,
      registrationAuthority,
      draft,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        safeBlock: String(input.profile.deploymentBlock + 2n),
        safeBlockHash: "0x" + "3".repeat(64),
        observedAt: nowSec,
        configurationRevision: 2,
        configurationSha256: rev2Sha256,
        transactionHash: regTxHash,
        registrationBlock: String(input.profile.deploymentBlock + 1n),
        registrationBlockHash: regBlockHash,
      },
    };

    // Build real applicationBindings using the ACTUAL buildWeb2PrivatePracticeFromPolicy
    // release builder (never flat booleans!) so the signer is verified against the
    // exact descriptor-object schema emitted by the release builder.
    const pubKeyFile = join(workDir, "dance-pub.key");
    const opKeyFile = join(workDir, "op.key");
    const karKeyFile = join(workDir, "kar.key");
    const opStateDir = join(workDir, "op-state");
    const danceRendererDir = join(workDir, "dance-renderer");
    await mkdir(opStateDir, { mode: 0o700 });
    await mkdir(danceRendererDir, { mode: 0o700 });
    await writeFile(pubKeyFile, "0x" + "11".repeat(32), { mode: 0o600 });
    await writeFile(opKeyFile, "0x" + "22".repeat(32), { mode: 0o600 });
    await writeFile(karKeyFile, "0x" + "33".repeat(32), { mode: 0o600 });
    const docs = {
      rulesSha256: hashText("rules-v2") as Hex,
      termsSha256: hashText("terms-v2") as Hex,
      rubricSha256: hashText("rubric-v2") as Hex,
      mediaPolicySha256: hashText(canonical(DANCE_PRIVATE_MEDIA_POLICY)) as Hex,
      consentDisclosureSha256: hashText("disclosure-v2") as Hex,
      privacySha256: hashText("privacy-v2") as Hex,
    };
    const publicityPolicyHash = dancePolicyHash(docs);
    const danceDomain = {
      chainId: 6343n,
      verifier: ("0x" + "44".repeat(20)) as Address,
      communityId: draft.enrollment.communityId,
    };
    const dancePinStruct = {
      directory: draft.deployment.directoryProfile.directory,
      directoryRuntimeHash: draft.deployment.directoryProfile.directoryCodeHash,
      consentRegistry: rev2Config.learningRecords,
      consentRegistryRuntimeHash: hashText("lr-code") as Hex,
      posts: draft.deployment.posts.address,
      postsRuntimeHash: draft.deployment.posts.runtimeCodeHash,
      executionRule: hashText("directory-current-publisher/1") as Hex,
      learnerConsentPolicyHash: hashText("learner-policy") as Hex,
      reviewerConsentPolicyHash: hashText("reviewer-policy") as Hex,
      publicityPolicyHash,
      rulesSha256: docs.rulesSha256,
      termsSha256: docs.termsSha256,
      rubricSha256: docs.rubricSha256,
      mediaPolicySha256: docs.mediaPolicySha256,
      deploymentBlock: 10n,
      runtimeCodeHash: hashText("dance-code") as Hex,
    };
    const makeRealBindings = (danceRev: number) =>
      buildWeb2PrivatePracticeFromPolicy(
        draft.deployment,
        durableScope,
        {
          schema: "pirate.web2-private-practice-policy/1",
          learning: {
            study: true,
            karaoke: true,
            contract: rev2Config.learningRecords,
            releaseHash: hashText("pp-sign-release"),
            speechAdmission: {
              keyGeneration: "gen-1",
              dailyUnits: 10,
              websiteStudyReservedUnits: 5,
              telegramTrialUnits: 0,
            },
            speechBudget: { service: "operator", className: "SpeechBudget" },
            karaokeOperator: {
              service: "operator",
              stateRoot: opStateDir,
              address: ("0x" + "55".repeat(20)) as Address,
              issuerAddress: ("0x" + "66".repeat(20)) as Address,
              origin: draft.deployment.origin,
              communityAddress: input.config.controller,
              paymentChainId: 6343,
              signatureChainId: 6343,
              paymentToken: ("0x" + "77".repeat(20)) as Address,
              paymentsContract: ("0x" + "00".repeat(20)) as Address,
              rpcUrl: "https://rpc.example.test",
              signerKeyFile: karKeyFile,
              operatorKeyFile: opKeyFile,
              quoteValidFrom: 1,
              quoteValidUntil: 2_000_000_000,
              cutoff: 2_000_000_000,
              realtimeSpeechUrl: "wss://speech.example.test/rt",
            },
          },
          dance: {
            policy: {
              version: "pirate.dance-private-policy/2",
              configurationRevision: danceRev,
              rulesEpoch: 0,
              mediaEpoch: 0,
              captureTtlMs: 600_000,
              consent: {
                version: "private-review-v2",
                termsHash: docs.termsSha256,
                publicityPolicyHash,
                text: "terms",
                admission: "admitted",
              },
              reviewerConsent: {
                version: "operator-disclosure-v2",
                termsHash: docs.consentDisclosureSha256,
                publicityPolicyHash,
                text: "disclosure",
                admission: "admitted",
              },
              rulesDocument: "rules-v2",
              rubricText: "rubric-v2",
              mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
            },
            source: {
              schema: "pirate.dance-canonical-source/2",
              domain: {
                chainId: "6343",
                verifier: danceDomain.verifier,
                communityId: danceDomain.communityId,
              },
              pin: { ...dancePinStruct, deploymentBlock: "10" },
              sourceHash: danceSourceHash(danceDomain, dancePinStruct),
              capturePolicy: ("0x" + "88".repeat(20)) as Address,
              capturePolicyRuntimeHash: hashText("cap-policy-code") as Hex,
            },
            rendererService: "dance-renderer",
            rendererStateRoot: danceRendererDir,
            rendererUpstreamUrl: "https://renderer.example.test/render",
            publisherKeyFile: pubKeyFile,
          },
        },
      ).applicationBindings;

    const realRev2Bindings = makeRealBindings(2);

    // 1. Valid real release-builder rev-2 Dance+Study release matching exact selected rev2Sha256 passes,
    //    even though KARAOKE_COMMUNITY_ADDRESS is the controller wallet (distinct from learningRecords).
    assert.notEqual(
      input.config.controller.toLowerCase(),
      rev2Config.learningRecords.toLowerCase(),
    );
    await writeBoundRelease(realRev2Bindings);
    await verifyWeb2PlanForSigning(planBody, admission, trust, workDir);

    // 1b. Flat boolean profile shape (non-canonical) MUST refuse via readPrivatePracticeProfile!
    await writeBoundRelease([
      {
        name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
        text: JSON.stringify({ study: true, karaoke: true, dance: true }),
      },
      {
        name: "DANCE_PRIVATE_V2_POLICY_JSON",
        text: JSON.stringify({ configurationRevision: 2 }),
      },
      {
        name: "KARAOKE_COMMUNITY_ADDRESS",
        text: rev2Config.learningRecords,
      },
    ]);
    await assert.rejects(
      () => verifyWeb2PlanForSigning(planBody, admission, trust, workDir),
      /web2_plan_private_practice_profile_invalid/,
    );

    // 2. Arbitrary different 64-hex configurationSha256 MUST refuse!
    await writeBoundRelease(realRev2Bindings);
    await assert.rejects(
      () =>
        verifyWeb2PlanForSigning(
          {
            ...planBody,
            enrollment: {
              ...planBody.enrollment,
              configurationSha256: "f".repeat(64),
            },
          },
          admission,
          trust,
          workDir,
        ),
      /web2_plan_private_practice_configuration_mismatch/,
    );

    // 3. Missing DANCE_PRIVATE_V2_POLICY_JSON when dance is selected MUST refuse!
    await writeBoundRelease(
      realRev2Bindings.filter((b) => b.name !== "DANCE_PRIVATE_V2_POLICY_JSON"),
    );
    await assert.rejects(
      () => verifyWeb2PlanForSigning(planBody, admission, trust, workDir),
      /web2_plan_private_practice_dance_policy_required/,
    );

    // 4. Mismatched DANCE_PRIVATE_V2_POLICY_JSON revision emitted by real builder MUST refuse!
    await writeBoundRelease(makeRealBindings(3));
    await assert.rejects(
      () => verifyWeb2PlanForSigning(planBody, admission, trust, workDir),
      /web2_plan_private_practice_revision_mismatch/,
    );

    // 5. Missing STUDY_PRIVATE_V5_PROFILE when study/karaoke selected MUST refuse!
    await writeBoundRelease(
      realRev2Bindings.filter((b) => b.name !== "STUDY_PRIVATE_V5_PROFILE"),
    );
    await assert.rejects(
      () => verifyWeb2PlanForSigning(planBody, admission, trust, workDir),
      /web2_plan_private_practice_study_profile_mismatch/,
    );

    // 5b. Missing DANCE_PRIVATE_V2_SOURCE_JSON when dance selected MUST refuse!
    await writeBoundRelease(
      realRev2Bindings.filter((b) => b.name !== "DANCE_PRIVATE_V2_SOURCE_JSON"),
    );
    await assert.rejects(
      () => verifyWeb2PlanForSigning(planBody, admission, trust, workDir),
      /web2_plan_private_practice_dance_source_required/,
    );

    // 6. Pre-registration installation-authorization schema with rev-2 pinned MUST refuse!
    await writeBoundRelease(realRev2Bindings);
    await assert.rejects(
      () =>
        verifyWeb2PlanForSigning(
          {
            ...planBody,
            enrollment: {
              schema: "pirate.linux-web2-installation-authorization/1",
              safeBlock: String(input.profile.deploymentBlock + 2n),
              safeBlockHash: "0x" + "3".repeat(64),
              observedAt: nowSec,
              configurationRevision: 2,
              configurationSha256: rev2Sha256,
              enrollmentId: draft.enrollment.enrollmentId,
              controller: input.config.controller,
              enrollmentSha256: canonicalDigest(draft.authorization!.enrollment),
              expiresAt: String(Math.floor(Date.now() / 1000) + 3600),
            },
          },
          admission,
          trust,
          workDir,
        ),
      /web2_plan_private_practice_configuration_mismatch/,
    );
  } finally {
    await hosted.close();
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
