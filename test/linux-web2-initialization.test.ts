import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Miniflare } from "../harness/local-miniflare.ts";
import {
  nativeMigrationNames,
  nativeProducerFixture,
} from "./application-native-producer-fixture.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import {
  initializeWeb2Schema,
  selectWeb2PrivateDance,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { nativeCanonical } from "../packages/community/native-business-binding.ts";

const overlays = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];
async function sourcePlan(): Promise<Web2SchemaPlan> {
  const { stdout } = await promisify(execFile)(
    "/usr/bin/python3",
    [
      "-B",
      "deploy/linux/split-migrations.py",
      process.cwd(),
      JSON.stringify(overlays),
      "web2-first-song/1",
    ],
    { maxBuffer: 1024 ** 2 },
  );
  return { schema: "pirate.linux-web2-schema/1", overlays: JSON.parse(stdout) };
}
// Credible failures: lost initialization acknowledgement, changed source,
// unknown executable schema and partial DDL. Exercise real transactional D1.
test(
  "fresh Web2 schema applies pinned overlays atomically and retains account data through exact restart",
  { timeout: 30000 },
  async (t) => {
    const f = await nativeProducerFixture(false);
    t.after(f.dispose);
    await f.login();
    const accounts = (
      await f.db
        .prepare("SELECT * FROM community_accounts ORDER BY account_id")
        .all()
    ).results;
    assert.equal(accounts.length, 1);
    const plan = await sourcePlan(),
      release = "ab".repeat(32);
    const first = await initializeWeb2Schema(f.db, plan, release);
    assert.equal(first.alreadyInitialized, false);
    const schema = (await f.db
      .prepare("SELECT schema_json FROM _pirate_web2_schema")
      .first())!;
    const restart = await initializeWeb2Schema(f.db, plan, release);
    assert.equal(restart.alreadyInitialized, true);
    assert.equal(restart.manifestSha256, first.manifestSha256);
    assert.deepEqual(
      (
        await f.db
          .prepare("SELECT * FROM community_accounts ORDER BY account_id")
          .all()
      ).results,
      accounts,
    );
    assert.deepEqual(
      await f.db.prepare("SELECT schema_json FROM _pirate_web2_schema").first(),
      schema,
    );
    const changed = structuredClone(plan);
    changed.overlays[0]!.sql += "\n";
    await assert.rejects(
      initializeWeb2Schema(f.db, changed, release),
      /web2_schema_source_changed/,
    );
    await assert.rejects(
      initializeWeb2Schema(f.db, plan, "cd".repeat(32)),
      /web2_schema_refusal/,
    );
    await f.db.prepare("CREATE TABLE unexpected_schema(id TEXT)").run();
    await assert.rejects(
      initializeWeb2Schema(f.db, plan, release),
      /web2_schema_refusal/,
    );
    assert.deepEqual(
      (
        await f.db
          .prepare("SELECT * FROM community_accounts ORDER BY account_id")
          .all()
      ).results,
      accounts,
    );
    await mkdir(".local/linux-web2-installation", { recursive: true });
    await writeFile(
      ".local/linux-web2-installation/schema-restart.json",
      JSON.stringify({
        first,
        restart,
        accountsRetained: accounts.length,
        changedSourceAndSchemaRefused: true,
      }) + "\n",
    );
  },
);

test(
  "fresh Web2 schema refuses unknown executable input without leaving a partial overlay or ledger",
  { timeout: 30000 },
  async (t) => {
    const f = await nativeProducerFixture(false);
    t.after(f.dispose);
    await f.db
      .prepare(
        "CREATE TRIGGER unexpected_input AFTER INSERT ON community_accounts BEGIN SELECT 1; END",
      )
      .run();
    const before = (
      await f.db
        .prepare(
          "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name",
        )
        .all()
    ).results;
    await assert.rejects(
      initializeWeb2Schema(f.db, await sourcePlan(), "ab".repeat(32)),
      /catalog_phase_schema_refusal/,
    );
    assert.deepEqual(
      (
        await f.db
          .prepare(
            "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name",
          )
          .all()
      ).results,
      before,
    );
  },
);

type SplitMigrationRow = {
  name: string;
  sha256: string;
  sql: string;
  statements: string[];
};

async function splitNumberedMigrations(
  selected: Parameters<typeof communityMigrations>[1],
): Promise<SplitMigrationRow[]> {
  const dir = "apps/community-wizard/infra/migrations";
  const all = await readdir(dir);
  const chosen = communityMigrations(all, selected);
  const { stdout } = await promisify(execFile)(
    "/usr/bin/python3",
    ["-B", "deploy/linux/split-migrations.py", dir, JSON.stringify(chosen)],
    { maxBuffer: 2 * 1024 ** 2 },
  );
  return JSON.parse(stdout) as SplitMigrationRow[];
}

function signedWeb2NativeOriginalFixture() {
  const communityKey = ("0x" + "12".repeat(32)) as `0x${string}`;
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = ("0x" + "13".repeat(32)) as `0x${string}`;
  const directory = ("0x" + "21".repeat(20)) as `0x${string}`;
  const postsContract = ("0x" + "22".repeat(20)) as `0x${string}`;
  const controller = ("0x" + "23".repeat(20)) as `0x${string}`;
  const publisher = ("0x" + "24".repeat(20)) as `0x${string}`;
  const moderationSigner = ("0x" + "25".repeat(20)) as `0x${string}`;
  const postsRuntimeHash = ("0x" + "31".repeat(32)) as `0x${string}`;
  const origin = "https://community.web2-bootstrap.example";
  const name = "Web2 Bootstrap Community";
  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityId,
    communityKey,
    installationId,
  });
  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: ("0x" + "32".repeat(32)) as `0x${string}`,
    origin: "https://recognition.example",
    signer: ("0x" + "26".repeat(20)) as `0x${string}`,
    providerBindingSha256: ("0x" + "33".repeat(32)) as `0x${string}`,
  };
  const configuration = parseWeb2Configuration({
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory,
    communityKey,
    communityId,
    installationId,
    configurationRevision: 1,
    postsContract,
    controller,
    publisher,
    operatorPayments: "0x0000000000000000000000000000000000000000",
    learningRecords: "0x0000000000000000000000000000000000000000",
    app: { origin, label: name },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner,
      recognition: { ...recognitionBody, sha256: hashJson(recognitionBody) },
    },
    publisherRevocations: [],
  });
  const registrationTx = ("0x" + "41".repeat(32)) as `0x${string}`;
  const enrollmentId = ("0x" + "42".repeat(32)) as `0x${string}`;
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name,
    origin,
    deployment: {
      schema: "pirate.community-deployment/2",
      origin,
      name,
      planId: "0".repeat(64),
      postingPeriod: "web2-bootstrap-fixture",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://gateway.pinata.cloud"],
      managedOrigin: "https://managed.example",
      directoryProfile,
      posts: {
        address: postsContract,
        runtimeCodeHash: postsRuntimeHash,
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "600" },
    },
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId,
      communityId,
      installationId,
      profile: directoryProfile,
      configurationUri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: registrationTx,
          receipt: { blockNumber: "2", status: "success" },
        },
      ],
    },
    configuration,
  });
  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" });
  const trust = {
    keyId: "public-web2-private-dance-bootstrap-fixture",
    spki: keys.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const body = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
    installationId: "web2-private-dance-bootstrap-fixture",
    durableScope: "a".repeat(64),
    generation: 2,
    draft,
    releaseArtifactDigest: "0x" + "b".repeat(64),
    releaseSourceDigest: "0x" + "c".repeat(64),
    targetDigest: "d".repeat(64),
    hostFingerprint: "fixture-only-no-host-qualification",
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const,
      transactionHash: registrationTx,
      registrationBlock: "2",
      registrationBlockHash: ("0x" + "43".repeat(32)) as `0x${string}`,
      safeBlock: "3",
      safeBlockHash: ("0x" + "44".repeat(32)) as `0x${string}`,
      observedAt: "1700000000",
      configurationRevision: 1,
      configurationSha256: hashText(nativeCanonical(configuration)),
    },
    registrationAuthority: {
      registrar: ("0x" + "27".repeat(20)) as `0x${string}`,
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "600",
    },
  };
  const release = {
    schema: "pirate.complete-linux-web2-release/1" as const,
    artifactDigest: body.releaseArtifactDigest,
    sourceDigest: body.releaseSourceDigest,
    graph: {
      installationId: body.installationId,
      durableScope: body.durableScope,
      directoryRuntimeBinding: JSON.stringify(draft.deployment),
    },
  };
  return nativeCanonical({
    schema: "pirate.web2-native-application-original/1" as const,
    trust,
    durableScope: body.durableScope,
    record: signRecord(body, trust, privateKey),
    release: signRecord(release, trust, privateKey),
  });
}

test(
  "privateDance Web2 schema requires exact 0022+0023 selection and fails closed on missing or altered 0022 triggers",
  { timeout: 45000 },
  async (t) => {
    const baseSelection = {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
    };
    const songMigrations = await splitNumberedMigrations(baseSelection);
    const privateDanceMigrations = await splitNumberedMigrations({
      ...baseSelection,
      privateDance: true,
    });
    assert.equal(selectWeb2PrivateDance(songMigrations), false);
    assert.equal(selectWeb2PrivateDance(privateDanceMigrations), true);
    const addedPrivateDance = privateDanceMigrations.filter(
      (row) => !songMigrations.some((base) => base.name === row.name),
    );
    assert.deepEqual(
      addedPrivateDance.map((r) => r.name),
      [
        "0022_dance_private_practice.sql",
        "0023_dance_private_verdict_release.sql",
      ],
    );
    const dance0022 = addedPrivateDance[0]!;
    const dance0023 = addedPrivateDance[1]!;
    // Partial, reordered, or hash-tampered plans refuse cleanly.
    assert.throws(
      () =>
        selectWeb2PrivateDance(
          privateDanceMigrations.filter((r) => r.name !== dance0023.name),
        ),
      /web2_private_dance_migrations_changed/,
    );
    assert.throws(
      () => selectWeb2PrivateDance([...songMigrations, dance0023]),
      /web2_private_dance_migrations_changed/,
    );
    assert.throws(
      () => selectWeb2PrivateDance([...songMigrations, dance0023, dance0022]),
      /web2_private_dance_migrations_changed/,
    );
    assert.throws(
      () =>
        selectWeb2PrivateDance(
          privateDanceMigrations.map((r) =>
            r.name === dance0023.name ? { ...r, sha256: "00".repeat(32) } : r,
          ),
        ),
      /web2_private_dance_migrations_changed/,
    );

    const f = await nativeProducerFixture(false);
    t.after(f.dispose);
    for (const row of addedPrivateDance) {
      await f.db.batch(
        row.statements.filter((s) => s.trim()).map((s) => f.db.prepare(s)),
      );
    }
    const plan = await sourcePlan();
    const release = "ef".repeat(32);
    const schemaBefore = (
      await f.db
        .prepare(
          "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name",
        )
        .all()
    ).results;

    // Default Song invocation (privateDance omitted) must refuse 0022 triggers.
    await assert.rejects(
      initializeWeb2Schema(f.db, plan, release),
      /catalog_phase_schema_refusal/,
    );
    assert.deepEqual(
      (
        await f.db
          .prepare(
            "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name",
          )
          .all()
      ).results,
      schemaBefore,
    );

    // Dropping any single 0022 trigger must refuse even when privateDance: true.
    const source3Trigger = await f.db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='dance_source3_request_no_delete'",
      )
      .first<{ sql: string }>();
    assert(source3Trigger);
    await f.db.prepare("DROP TRIGGER dance_source3_request_no_delete").run();
    await assert.rejects(
      initializeWeb2Schema(f.db, plan, release, { privateDance: true }),
      /catalog_phase_schema_refusal/,
    );
    // Altering its body must also refuse.
    await f.db
      .prepare(
        "CREATE TRIGGER dance_source3_request_no_delete BEFORE DELETE ON dance_source3_requests BEGIN SELECT 1; END",
      )
      .run();
    await assert.rejects(
      initializeWeb2Schema(f.db, plan, release, { privateDance: true }),
      /catalog_phase_schema_refusal/,
    );
    await f.db.prepare("DROP TRIGGER dance_source3_request_no_delete").run();
    await f.db.prepare(source3Trigger.sql).run();

    // Exact 0022+0023 trigger/table set succeeds atomically and binds privateDance into the ledger.
    const first = await initializeWeb2Schema(f.db, plan, release, {
      privateDance: true,
    });
    assert.equal(first.alreadyInitialized, false);
    const rerun = await initializeWeb2Schema(f.db, plan, release, {
      privateDance: true,
    });
    assert.deepEqual(rerun, {
      manifestSha256: first.manifestSha256,
      alreadyInitialized: true,
    });
    // Restarting the initialized privateDance DB as default Song refuses.
    await assert.rejects(
      initializeWeb2Schema(f.db, plan, release),
      /web2_schema_refusal/,
    );
  },
);

test(
  "actual Linux Web2 maintenance.bootstrap.mjs installs privateDance profile end-to-end, verifies rerun ledger parity, preserves default Song, and refuses cross-release in-place upgrade",
  { timeout: 60000 },
  async (t) => {
    const bootstrapModule = (await import(
      new URL("../deploy/linux/maintenance.bootstrap.mjs", import.meta.url).href
    )) as {
      default: {
        fetch(
          request: Request,
          env: Record<string, unknown>,
        ): Promise<Response>;
      };
    };
    const baseSelection = {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
    };
    const songMigrations = await splitNumberedMigrations(baseSelection);
    const privateDanceMigrations = await splitNumberedMigrations({
      ...baseSelection,
      privateDance: true,
    });
    const web2Schema = await sourcePlan();
    const nativeOriginalRaw = signedWeb2NativeOriginalFixture();
    const digestPlan = (rows: SplitMigrationRow[]) =>
      createHash("sha256")
        .update(
          JSON.stringify({
            migrations: rows.map(({ name, sha256 }) => ({ name, sha256 })),
            overlays: web2Schema.overlays.map(({ name, sha256 }) => ({
              name,
              sha256,
            })),
          }),
        )
        .digest("hex");
    const songReleaseSha = digestPlan(songMigrations);
    const privateDanceReleaseSha = digestPlan(privateDanceMigrations);
    const songPlanJson = JSON.stringify({
      schema: "pirate.linux-migration-plan/1",
      qualificationOnly: true,
      releaseSha256: songReleaseSha,
      migrations: songMigrations,
      web2Schema,
    });
    const privateDancePlanJson = JSON.stringify({
      schema: "pirate.linux-migration-plan/1",
      qualificationOnly: true,
      releaseSha256: privateDanceReleaseSha,
      migrations: privateDanceMigrations,
      web2Schema,
    });

    // 1. Fresh install + same-release rerun via actual maintenance.bootstrap.mjs for privateDance: true.
    const privateRuntime = new Miniflare({
      modules: true,
      script:
        "export default {fetch(){return new Response('linux-web2-private-dance-bootstrap')}}",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB"],
      r2Buckets: ["MEDIA"],
    });
    t.after(() => privateRuntime.dispose());
    const db = (await privateRuntime.getD1Database("DB")) as unknown as D1Database;
    const media = (await privateRuntime.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const privateEnv = {
      DB: db,
      MEDIA: media,
      MIGRATION_PLAN_JSON: privateDancePlanJson,
      NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalRaw,
    };
    const firstResp = await bootstrapModule.default.fetch(
      new Request("http://bootstrap.local/initialize", { method: "POST" }),
      privateEnv,
    );
    assert.equal(firstResp.status, 200);
    const firstBody = (await firstResp.json()) as {
      initialized: boolean;
      migrations: number;
      releaseSha256: string;
      nativeObjectKey: string;
      objectEtag: string;
    };
    assert.equal(firstBody.initialized, true);
    assert.equal(firstBody.migrations, 22);
    assert.equal(firstBody.releaseSha256, privateDanceReleaseSha);

    const linuxLedger = (
      await db
        .prepare(
          "SELECT ordinal,name,sha256,release_sha256 FROM _pirate_linux_migrations ORDER BY ordinal",
        )
        .all()
    ).results;
    assert.equal(linuxLedger.length, 22);
    assert.equal(
      await db
        .prepare("SELECT count(*) AS n FROM setup_schema WHERE version=23")
        .first<number>("n"),
      1,
    );
    const web2Ledger = await db
      .prepare(
        "SELECT singleton,manifest_sha256,release_sha256 FROM _pirate_web2_schema",
      )
      .first<{
        singleton: number;
        manifest_sha256: string;
        release_sha256: string;
      }>();
    assert(web2Ledger);
    assert.equal(web2Ledger.release_sha256, privateDanceReleaseSha);

    // Seed real retained private Dance rows (capture, review, visibility, release) and verify rerun preserves them.
    const communityId = "0x" + "12".repeat(32);
    const accountId = "acct_linux_bootstrap_dancer";
    const captureId = "0x" + "34".repeat(32);
    await db.batch([
      db
        .prepare("INSERT INTO community_accounts VALUES(?,?,100)")
        .bind(accountId, "0x" + "56".repeat(32)),
      db
        .prepare("INSERT INTO dance_captures VALUES(?,?,?,?,?,?)")
        .bind(captureId, communityId, accountId, "cmd-1", "0x" + "78".repeat(32), "{}"),
      db
        .prepare(
          "INSERT INTO dance_reviews VALUES(?,?,?,?,?,?,?,1,'awaiting_review',0)",
        )
        .bind(
          captureId,
          communityId,
          accountId,
          "22222222-2222-4222-8222-222222222222",
          "0x" + "9a".repeat(32),
          "{}",
          "{}",
        ),
      db
        .prepare("INSERT INTO dance_private_visibility VALUES(?,?,?,?,?,?)")
        .bind(captureId, communityId, accountId, 0, 1, 1000),
      db
        .prepare(
          "INSERT INTO dance_private_video_releases VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,0,NULL,?)",
        )
        .bind(
          captureId,
          communityId,
          accountId,
          "0x" + "bc".repeat(32),
          1,
          0,
          "private_kept",
          2000,
        ),
    ]);
    const retainedBefore = await Promise.all(
      [
        "community_accounts",
        "dance_captures",
        "dance_reviews",
        "dance_private_visibility",
        "dance_private_video_releases",
      ].map(async (tbl) => (await db.prepare(`SELECT * FROM ${tbl}`).all()).results),
    );

    const rerunResp = await bootstrapModule.default.fetch(
      new Request("http://bootstrap.local/initialize", { method: "POST" }),
      privateEnv,
    );
    assert.equal(rerunResp.status, 200);
    const rerunBody = (await rerunResp.json()) as typeof firstBody;
    assert.equal(rerunBody.initialized, true);
    assert.equal(rerunBody.migrations, 22);
    assert.equal(rerunBody.releaseSha256, privateDanceReleaseSha);
    assert.deepEqual(
      (
        await db
          .prepare(
            "SELECT ordinal,name,sha256,release_sha256 FROM _pirate_linux_migrations ORDER BY ordinal",
          )
          .all()
      ).results,
      linuxLedger,
    );
    const retainedAfter = await Promise.all(
      [
        "community_accounts",
        "dance_captures",
        "dance_reviews",
        "dance_private_visibility",
        "dance_private_video_releases",
      ].map(async (tbl) => (await db.prepare(`SELECT * FROM ${tbl}`).all()).results),
    );
    assert.deepEqual(retainedAfter, retainedBefore);

    // 2. Plan/profile compatibility checks reject BEFORE the first DB mutation
    //    (zero sqlite_schema or _pirate_linux_migrations writes on fresh DB).
    const preflightRuntime = new Miniflare({
      modules: true,
      script:
        "export default {fetch(){return new Response('linux-preflight-refusal')}}",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB"],
      r2Buckets: ["MEDIA"],
    });
    t.after(() => preflightRuntime.dispose());
    const preflightDb = (await preflightRuntime.getD1Database("DB")) as unknown as D1Database;
    const preflightMedia = (await preflightRuntime.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const readSchema = async (target: D1Database) =>
      (
        await target
          .prepare(
            "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name<>'_cf_METADATA' ORDER BY type,name,tbl_name",
          )
          .all()
      ).results;
    const countDbAccess = (target: D1Database) => {
      let calls = 0;
      const proxy = new Proxy(target, {
        get(t, prop, receiver) {
          if (prop === "prepare" || prop === "batch" || prop === "exec") {
            return (...args: unknown[]) => {
              calls++;
              return Reflect.apply(Reflect.get(t, prop, receiver), t, args);
            };
          }
          const value = Reflect.get(t, prop, receiver);
          return typeof value === "function" ? value.bind(t) : value;
        },
      });
      return { proxy, calls: () => calls };
    };
    const emptySchemaBefore = await readSchema(preflightDb);

    // 2a. Historically incompatible non-Web2 original with privateDance migrations.
    const historicalMeter = countDbAccess(preflightDb);
    await assert.rejects(
      bootstrapModule.default.fetch(
        new Request("http://bootstrap.local/initialize", { method: "POST" }),
        {
          DB: historicalMeter.proxy,
          MEDIA: preflightMedia,
          MIGRATION_PLAN_JSON: JSON.stringify({
            schema: "pirate.linux-migration-plan/1",
            qualificationOnly: true,
            releaseSha256: privateDanceReleaseSha,
            migrations: privateDanceMigrations,
          }),
          NATIVE_APPLICATION_ORIGINAL_JSON: JSON.stringify({
            schema: "pirate.native-application-original/1",
          }),
        },
      ),
      /Private Dance requires the native Web2 schema/,
    );
    assert.equal(historicalMeter.calls(), 0);
    assert.deepEqual(await readSchema(preflightDb), emptySchemaBefore);

    // 2b. Partial (0022-only and 0023-only) and out-of-order (0023 before 0022) Dance pairs.
    const dance0022 = privateDanceMigrations.find(
      (r) => r.name === "0022_dance_private_practice.sql",
    )!;
    const dance0023 = privateDanceMigrations.find(
      (r) => r.name === "0023_dance_private_verdict_release.sql",
    )!;
    const nonDanceMigrations = privateDanceMigrations.filter(
      (r) => r !== dance0022 && r !== dance0023,
    );
    const dance0022Index = privateDanceMigrations.indexOf(dance0022);
    const withInsertedDance = (pair: typeof privateDanceMigrations) => [
      ...nonDanceMigrations.slice(0, dance0022Index),
      ...pair,
      ...nonDanceMigrations.slice(dance0022Index),
    ];
    for (const badMigrations of [
      withInsertedDance([dance0022]),
      withInsertedDance([dance0023]),
      withInsertedDance([dance0023, dance0022]),
    ]) {
      const badMeter = countDbAccess(preflightDb);
      await assert.rejects(
        bootstrapModule.default.fetch(
          new Request("http://bootstrap.local/initialize", { method: "POST" }),
          {
            DB: badMeter.proxy,
            MEDIA: preflightMedia,
            MIGRATION_PLAN_JSON: JSON.stringify({
              schema: "pirate.linux-migration-plan/1",
              qualificationOnly: true,
              releaseSha256: digestPlan(badMigrations),
              migrations: badMigrations,
              web2Schema,
            }),
            NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalRaw,
          },
        ),
        /web2_private_dance_migrations_changed/,
      );
      assert.equal(badMeter.calls(), 0);
      assert.deepEqual(await readSchema(preflightDb), emptySchemaBefore);
    }

    // 2c. Tampered migration bytes in 0023 fail before applying 0001..0022 or creating ledger.
    const tamperedMigrations = privateDanceMigrations.map((r) =>
      r === dance0023 ? { ...r, sql: r.sql + "\n" } : r,
    );
    const tamperedMeter = countDbAccess(preflightDb);
    await assert.rejects(
      bootstrapModule.default.fetch(
        new Request("http://bootstrap.local/initialize", { method: "POST" }),
        {
          DB: tamperedMeter.proxy,
          MEDIA: preflightMedia,
          MIGRATION_PLAN_JSON: JSON.stringify({
            schema: "pirate.linux-migration-plan/1",
            qualificationOnly: true,
            releaseSha256: privateDanceReleaseSha,
            migrations: tamperedMigrations,
            web2Schema,
          }),
          NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalRaw,
        },
      ),
      /Migration bytes changed/,
    );
    assert.equal(tamperedMeter.calls(), 0);
    assert.deepEqual(await readSchema(preflightDb), emptySchemaBefore);

    // 3. Default Song profile remains intact (20 migrations) and single-release bootstrap
    //    fails closed on incompatible plans and cross-release in-place upgrade without mutating
    //    sqlite_schema or retained migration ledgers.
    const songRuntime = new Miniflare({
      modules: true,
      script:
        "export default {fetch(){return new Response('linux-web2-song-default')}}",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB"],
      r2Buckets: ["MEDIA"],
    });
    t.after(() => songRuntime.dispose());
    const songDb = (await songRuntime.getD1Database("DB")) as unknown as D1Database;
    const songMedia = (await songRuntime.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const songResp = await bootstrapModule.default.fetch(
      new Request("http://bootstrap.local/initialize", { method: "POST" }),
      {
        DB: songDb,
        MEDIA: songMedia,
        MIGRATION_PLAN_JSON: songPlanJson,
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalRaw,
      },
    );
    assert.equal(songResp.status, 200);
    const songBody = (await songResp.json()) as typeof firstBody;
    assert.equal(songBody.migrations, 20);
    for (const table of [
      "dance_host_context",
      "dance_source3_requests",
      "dance_private_visibility",
      "dance_private_video_releases",
    ]) {
      assert.equal(
        await songDb
          .prepare(
            "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name=?",
          )
          .bind(table)
          .first<number>("n"),
        0,
        table,
      );
    }
    await songDb
      .prepare("INSERT INTO community_accounts VALUES('song-retained','0x11',10)")
      .run();
    const songSqliteSchemaBefore = await readSchema(songDb);
    const songLedgerBefore = (
      await songDb
        .prepare("SELECT * FROM _pirate_linux_migrations ORDER BY ordinal")
        .all()
    ).results;
    const songSchemaBefore = await songDb
      .prepare("SELECT * FROM _pirate_web2_schema")
      .first();

    // Historically incompatible and partial/out-of-order Dance plans reject against retained Song DB without mutation.
    await assert.rejects(
      bootstrapModule.default.fetch(
        new Request("http://bootstrap.local/initialize", { method: "POST" }),
        {
          DB: songDb,
          MEDIA: songMedia,
          MIGRATION_PLAN_JSON: JSON.stringify({
            schema: "pirate.linux-migration-plan/1",
            qualificationOnly: true,
            releaseSha256: privateDanceReleaseSha,
            migrations: privateDanceMigrations,
          }),
          NATIVE_APPLICATION_ORIGINAL_JSON: JSON.stringify({
            schema: "pirate.native-application-original/1",
          }),
        },
      ),
      /Private Dance requires the native Web2 schema/,
    );
    for (const badMigrations of [
      withInsertedDance([dance0022]),
      withInsertedDance([dance0023, dance0022]),
    ]) {
      await assert.rejects(
        bootstrapModule.default.fetch(
          new Request("http://bootstrap.local/initialize", { method: "POST" }),
          {
            DB: songDb,
            MEDIA: songMedia,
            MIGRATION_PLAN_JSON: JSON.stringify({
              schema: "pirate.linux-migration-plan/1",
              qualificationOnly: true,
              releaseSha256: digestPlan(badMigrations),
              migrations: badMigrations,
              web2Schema,
            }),
            NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalRaw,
          },
        ),
        /web2_private_dance_migrations_changed/,
      );
    }
    assert.deepEqual(await readSchema(songDb), songSqliteSchemaBefore);
    assert.deepEqual(
      (
        await songDb
          .prepare("SELECT * FROM _pirate_linux_migrations ORDER BY ordinal")
          .all()
      ).results,
      songLedgerBefore,
    );
    assert.deepEqual(
      await songDb.prepare("SELECT * FROM _pirate_web2_schema").first(),
      songSchemaBefore,
    );

    // Attempting an in-place cross-release upgrade via the single-release bootstrap fails closed.
    await assert.rejects(
      bootstrapModule.default.fetch(
        new Request("http://bootstrap.local/initialize", { method: "POST" }),
        {
          DB: songDb,
          MEDIA: songMedia,
          MIGRATION_PLAN_JSON: privateDancePlanJson,
          NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalRaw,
        },
      ),
      /Migration ledger changed/,
    );
    assert.deepEqual(await readSchema(songDb), songSqliteSchemaBefore);
    assert.deepEqual(
      (
        await songDb
          .prepare("SELECT * FROM _pirate_linux_migrations ORDER BY ordinal")
          .all()
      ).results,
      songLedgerBefore,
    );
    assert.deepEqual(
      await songDb.prepare("SELECT * FROM _pirate_web2_schema").first(),
      songSchemaBefore,
    );
    assert.equal(
      await songDb
        .prepare(
          "SELECT count(*) AS n FROM community_accounts WHERE account_id='song-retained'",
        )
        .first<number>("n"),
      1,
    );

    if (process.env.LINUX_WEB2_BOOTSTRAP_RECEIPT_PATH) {
      await mkdir(dirname(process.env.LINUX_WEB2_BOOTSTRAP_RECEIPT_PATH), {
        recursive: true,
      });
      await writeFile(
        process.env.LINUX_WEB2_BOOTSTRAP_RECEIPT_PATH,
        JSON.stringify(
          {
            schema: "pirate.linux-web2-private-dance-bootstrap-receipt/1",
            recordedAt: new Date().toISOString(),
            bootstrapEntrypoint: "deploy/linux/maintenance.bootstrap.mjs",
            privateDanceProfile: {
              selection: { ...baseSelection, privateDance: true },
              migrationsCount: firstBody.migrations,
              migrations: privateDanceMigrations.map((r) => ({
                name: r.name,
                sha256: r.sha256,
              })),
              overlays: web2Schema.overlays.map((r) => ({
                name: r.name,
                sha256: r.sha256,
              })),
              releaseSha256: privateDanceReleaseSha,
              web2SchemaManifestSha256: web2Ledger.manifest_sha256,
              setupSchemaVersion: 23,
              nativeObjectKey: firstBody.nativeObjectKey,
              sameReleaseRerunPreservedRetainedRows: true,
              nonWeb2ProfileRefused: true,
              preflightRefusalPreservedSchemaAndLedger: true,
            },
            defaultSongProfilePreserved: {
              selection: baseSelection,
              migrationsCount: songBody.migrations,
              releaseSha256: songReleaseSha,
              privateDanceTablesAbsent: true,
            },
            upgradeLimitationDocumentedAndVerified: {
              supportedAlchemyUpgradePath:
                "Alchemy D1 migrator upgrades 0001..0022 (and privateDance at 0022) to 0023_dance_private_verdict_release.sql in place while preserving retained rows and ledger (verified in test/dance-private-practice-migration.test.ts).",
              linuxSingleReleaseBootstrapRefusal:
                "deploy/linux/maintenance.bootstrap.mjs enforces per-row release_sha256 equality on _pirate_linux_migrations and exact manifest_sha256/release_sha256/schema_json equality on _pirate_web2_schema; cross-release in-place upgrade from default Song (20 migrations) to privateDance (22 migrations) fails closed with 'Migration ledger changed' leaving all retained data and ledgers untouched.",
            },
          },
          null,
          2,
        ) + "\n",
      );
    }
  },
);
