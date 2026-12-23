// Refusals, rollback, Docker client changes and lost replies of the upgrade in
// web2-state-preserving-upgrade.test.ts. Separate files let CI run them on separate machines.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  connect as createNetConnection,
  createServer as createNetServer,
} from "node:net";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createWalletClient,
  encodeFunctionData,
  http,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { type NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type {
  FullRelease,
  Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import {
  createLocalController,
  type InstalledContainer,
  type InstalledTarget,
} from "../deploy/linux/local-target-controller.ts";
import maintenanceBootstrap from "../deploy/linux/maintenance.bootstrap.mjs";
import { startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { type PublicIngress } from "../deploy/linux/public-ingress.ts";
import {
  upgradeWeb2Schema,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import {
  authenticateWeb2Enrollment,
  type Web2ChainAuthority,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  assertNoInProgressWeb2Upgrade,
  deriveWeb2SuccessorInputs,
  type CompletedWeb2UpgradeReceipt,
  type Web2StatePreservingUpgradeOutcome,
  type Web2UpgradeJournal,
  type Web2UpgradeOfflineStatus,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2UpgradeOperationConfiguration } from "../deploy/linux/web2-upgrade-cli.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  enrollmentDocument,
  policyDocument,
} from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { nativeCanonical } from "../packages/community/native-business-binding.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import {
  ABSENT_REGISTRATION,
  validatePost,
} from "../packages/community/post-manifest.ts";
import {
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import linuxApplication from "../services/linux-community.ts";
import { Miniflare } from "miniflare";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import {
  DISPOSABLE_CONTAINER_SCRIPT,
  GEN1_SOURCE_HEAD,
  GEN2_SOURCE_HEAD,
  QUALIFIED_MIRROR_CID,
  assertCliRefusal,
  assertInjectedDockerFailureReached,
  createDisposableInstallationFixture,
  createUpgradeDockerStub,
  execFileAsync,
  extractCookieHeader,
  generateSelfSignedTls,
  httpsCall,
  loadMigrationAndSchemaPlan,
  releaseSafeTempRoot,
  reserveDistinctLoopbackPorts,
  restoreWritable,
  runOperatorCli,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";
import { hashTree } from "./fixtures/web2-upgrade-boot-entry.ts";

test("fail-closed negative controls: embedded keys, invalid authority/mirrors, schema drift, downgrade, and conflicting receipts", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const baselineStops = (await f.docker.readState()).counts.stop;

  // 1. Embedded private key in CLI configuration is refused immediately.
  const badKeyCfg = join(f.root, "bad-key-config.json");
  await f.writeCliConfig(
    {
      trust: {
        keyId: "bad-privateKey-embedded",
        spki: f.trust.spki,
      },
    },
    badKeyCfg,
  );
  const badKeyRun = await runOperatorCli(badKeyCfg, "upgrade");
  assert.notEqual(badKeyRun.exitCode, 0);
  assert.match(badKeyRun.stderr, /production_issuer_private_key_refused/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 2. Reused gen-1 approval signature refused with zero container stops.
  const gen1Approval = await f.signControllerApproval(
    1,
    f.gen1Bootstrap.body.artifactDigest as Hex,
    f.gen1Bootstrap.body.sourceDigest as Hex,
    f.gen1TargetDigest,
  );
  const reusedApprovalCfg = join(f.root, "reused-approval.json");
  await f.writeCliConfig(
    { controllerApproval: gen1Approval },
    reusedApprovalCfg,
  );
  const negJournalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const reusedRun = await runOperatorCli(reusedApprovalCfg, "upgrade");
  await assertCliRefusal({
    label: "neg-reused-gen1-approval",
    result: reusedRun,
    expectedErrorId: "web2_installation_review_changed",
    journalPath: negJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 3. Stranger controller signature refused with zero container stops.
  const stranger = privateKeyToAccount(`0x${"77".repeat(32)}`);
  const strangerApproval = await f.signControllerApproval(
    2,
    f.gen2Bootstrap.body.artifactDigest as Hex,
    f.gen2Bootstrap.body.sourceDigest as Hex,
    f.gen2TargetDigest,
    stranger,
  );
  const strangerCfg = join(f.root, "stranger-approval.json");
  await f.writeCliConfig({ controllerApproval: strangerApproval }, strangerCfg);
  const strangerRun = await runOperatorCli(strangerCfg, "upgrade");
  await assertCliRefusal({
    label: "neg-stranger-approval",
    result: strangerRun,
    expectedErrorId: "controller_proof_invalid",
    journalPath: negJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 4. Malformed COMMUNITY_MIRRORS_JSON refused with zero container stops.
  const badMirrorPolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.successorPolicy.body),
    graph: {
      ...structuredClone(f.successorPolicy.body.graph),
      applicationBindings: [
        {
          name: "COMMUNITY_MIRRORS_JSON",
          text: JSON.stringify(["https://not-a-cid.example"]),
        },
      ],
    },
  };
  const badMirrorCfg = join(f.root, "bad-mirror.json");
  await f.writeCliConfig(
    {
      successorPolicy: signRecord(badMirrorPolicyBody, f.trust, f.signingKey),
    },
    badMirrorCfg,
  );
  const badMirrorRun = await runOperatorCli(badMirrorCfg, "upgrade");
  assert.notEqual(badMirrorRun.exitCode, 0);
  assert.match(badMirrorRun.stderr, /invalid_community_mirrors/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 4b. Pre-stop successor image missing on daemon refused with ZERO stops!
  const missingImgState = await f.docker.readState();
  const savedImages = [...missingImgState.availableImages];
  missingImgState.availableImages = [f.gen1Bootstrap.body.imageId];
  await f.docker.writeState(missingImgState);
  const missingImgRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  await assertCliRefusal({
    label: "neg-missing-successor-image",
    result: missingImgRun,
    expectedErrorId: "backend_command_failed_or_custody_uncertain",
    journalPath: negJournalPath,
    expectedJournalPhase: "staged",
  });
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);
  assert.equal((await f.docker.readState()).containers[0]?.State.Running, true);

  // 4c. Pre-stop daemon-effective Config digest mismatch refused with ZERO stops!
  const driftState = await f.docker.readState();
  driftState.availableImages = savedImages;
  driftState.injectConfigDriftImage = f.gen2Bootstrap.body.imageId;
  await f.docker.writeState(driftState);
  const driftRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(driftRun.exitCode, 0);
  assert.match(driftRun.stderr, /successor_daemon_config_digest_mismatch/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);
  assert.equal((await f.docker.readState()).containers[0]?.State.Running, true);
  // Restore clean image & clear preflight journal so subsequent negative controls start clean.
  const cleanState = await f.docker.readState();
  cleanState.injectConfigDriftImage = null;
  await f.docker.writeState(cleanState);
  await rm(join(f.dirs.plan, "web2-upgrade-journal.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-staged.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-bound-runtime.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-admission.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-prior-admission.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-prior-launch.json"), { force: true });

  // 4d. Target spec mismatch against local signed predecessor refused with ZERO stops!
  const badMountPolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.successorPolicy.body),
    target: {
      ...structuredClone(f.successorPolicy.body.target),
      containers: f.successorPolicy.body.target.containers.map((c) => ({
        ...c,
        mounts: c.mounts.map((m) =>
          m.source === f.dirs.database
            ? { ...m, target: "/wrong/database/path" }
            : m,
        ),
      })),
    },
  };
  const badMountCfg = join(f.root, "bad-mount.json");
  await f.writeCliConfig(
    { successorPolicy: signRecord(badMountPolicyBody, f.trust, f.signingKey) },
    badMountCfg,
  );
  const badMountRun = await runOperatorCli(badMountCfg, "upgrade");
  assert.notEqual(badMountRun.exitCode, 0);
  assert.match(badMountRun.stderr, /web2_upgrade_target_durable_mount_changed/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 5. Conflicting web2-upgrade-completed.json refused with zero container stops.
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  await writeFile(
    completedPath,
    JSON.stringify({
      schema: "pirate.web2-state-preserving-upgrade-completed/1",
      installationId: f.installationId,
      durableScope: f.durableScope,
      originalPlanDigest: "a".repeat(64),
      originalDigest: "b".repeat(64),
      previousGeneration: 1,
      generation: 2,
      previousReleaseSha256: "c".repeat(64),
      releaseSha256: "d".repeat(64),
      priorPolicyDigest: "e".repeat(64),
      successorPolicyDigest: "f".repeat(64),
      successorBootstrapDigest: "1".repeat(64),
      controllerApprovalDigest: "2".repeat(64),
      targetDigest: "3".repeat(64),
      upgradeDigest: "4".repeat(64),
    }) + "\n",
    { mode: 0o600 },
  );
  const conflictRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(conflictRun.exitCode, 0);
  assert.match(conflictRun.stderr, /web2_upgrade_completed_conflict/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);
  await rm(completedPath);

  // 6. Execute valid upgrade so we can test direct D1 downgrade / schema-drift / uninitialized-upgrade refusals.
  const okRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(okRun.exitCode, 0, okRun.stderr);
  const upgradeRecord = await readPrivateJSON<Web2NativeUpgrade>(
    join(f.dirs.plan, "web2-upgrade.json"),
  );
  const originalNative = await readPrivateJSON<Web2NativeOriginal>(
    join(f.dirs.plan, "web2-original-native.json"),
  );

  // Stop gen-2 before directly inspecting/probing the persisted D1 database.
  const gen2Id = (await f.docker.readState()).containers[0]!.Id;
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2Id,
  ]);

  const probeMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('probe'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: { DB: `database-${f.durableScope}` },
    r2Buckets: { MEDIA: `objects-${f.durableScope}` },
    d1Persist: f.dirs.database,
    r2Persist: f.dirs.objects,
  });
  try {
    const db = await probeMf.getD1Database("DB");
    const media = (await probeMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;

    // 6a. Downgrade attempt via maintenance.bootstrap.mjs with gen-1 release plan refuses!
    await assert.rejects(
      maintenanceBootstrap.fetch(
        new Request("http://maintenance.internal/initialize", { method: "POST" }),
        {
          DB: db,
          MEDIA: media,
          MIGRATION_PLAN_JSON: JSON.stringify(f.gen1MigrationPlan),
          NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
        },
      ),
      /Migration ledger changed/,
    );

    // 6b. Downgrade attempt at runtime (gen-1 env without NATIVE_APPLICATION_UPGRADE_JSON against upgraded DB) returns 503!
    const downgradeAppRes = await linuxApplication.fetch(
      new Request(f.origin + "/.well-known/pirate-client.json"),
      {
        DB: db,
        MEDIA: media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("ok") },
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(
          f.gen1OriginalPlanBody.draft.deployment,
        ),
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
        COMMUNITY_NAME: f.gen1OriginalPlanBody.draft.name,
        PLAN_ID: f.gen1OriginalPlanBody.draft.deployment.planId,
      } as unknown as Parameters<typeof linuxApplication.fetch>[1],
    );
    assert.equal(downgradeAppRes.status, 503);
    assert.equal(
      ((await downgradeAppRes.json()) as { error: string }).error,
      "web2_native_upgrade_required",
    );

    // 6c. Unauthorized schema overlay plan refuses with web2_schema_plan_invalid!
    const driftedOverlay: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: [
        ...f.gen2MigrationPlan.web2Schema.overlays,
        {
          name: "unauthorized-drift.sql",
          sha256: hash("CREATE TABLE unauthorized_drift(id INT);"),
          sql: "CREATE TABLE unauthorized_drift(id INT);",
          statements: ["CREATE TABLE unauthorized_drift(id INT);"],
        },
      ],
    };
    await assert.rejects(
      () =>
        upgradeWeb2Schema(
          db,
          driftedOverlay,
          {
            migrations: f.gen2MigrationPlan.migrations,
            previousReleaseSha256: f.gen1MigrationPlan.releaseSha256,
            releaseSha256: f.gen2MigrationPlan.releaseSha256,
            originalRaw: nativeCanonical(originalNative),
            upgradeRaw: nativeCanonical(upgradeRecord),
          },
        ),
      /web2_schema_plan_invalid/,
    );
  } finally {
    await probeMf.dispose();
  }

  // 6d. Uninitialized NATIVE_APPLICATION_UPGRADE_JSON + unauthorized DDL drift against a fresh gen-1-only DB refuse!
  const uninitMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('uninit'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    r2Buckets: ["MEDIA"],
  });
  try {
    const db = await uninitMf.getD1Database("DB");
    const media = (await uninitMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const initGen1Only = await maintenanceBootstrap.fetch(
      new Request("http://maintenance.internal/initialize", { method: "POST" }),
      {
        DB: db,
        MEDIA: media,
        MIGRATION_PLAN_JSON: JSON.stringify(f.gen1MigrationPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
      },
    );
    assert.equal(initGen1Only.status, 200);
    const uninitRes = await linuxApplication.fetch(
      new Request(f.origin + "/.well-known/pirate-client.json"),
      {
        DB: db,
        MEDIA: media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("ok") },
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(
          f.gen1OriginalPlanBody.draft.deployment,
        ),
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
        NATIVE_APPLICATION_UPGRADE_JSON: nativeCanonical(upgradeRecord),
        COMMUNITY_NAME: f.gen1OriginalPlanBody.draft.name,
        PLAN_ID: f.gen1OriginalPlanBody.draft.deployment.planId,
      } as unknown as Parameters<typeof linuxApplication.fetch>[1],
    );
    assert.equal(uninitRes.status, 503);
    assert.equal(
      ((await uninitRes.json()) as { error: string }).error,
      "web2_native_upgrade_uninitialized",
    );
    // Unauthorized table added to D1 refuses upgradeWeb2Schema with web2_schema_refusal!
    await db.prepare("CREATE TABLE unauthorized_drift(id TEXT)").run();
    await assert.rejects(
      () =>
        upgradeWeb2Schema(db, f.gen2MigrationPlan.web2Schema, {
          migrations: f.gen2MigrationPlan.migrations,
          previousReleaseSha256: f.gen1MigrationPlan.releaseSha256,
          releaseSha256: f.gen2MigrationPlan.releaseSha256,
          originalRaw: nativeCanonical(originalNative),
          upgradeRaw: nativeCanonical(upgradeRecord),
        }),
      /web2_schema_refusal/,
    );
  } finally {
    await uninitMf.dispose();
  }
});

test("multi-container partial create reconciles existing container without recreation and creates remaining containers", async (t) => {
  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, "pirate-web2-partial-create-"));
  await chmod(root, 0o700);
  const dirs = {
    lease: join(root, "lease"),
    dockerConfig: join(root, "docker-config"),
    maintenance: join(root, "maintenance"),
    resources: join(root, "resources"),
    output: join(root, "output"),
    state: join(root, "state"),
    db: join(root, "state/db"),
    aux: join(root, "state/aux"),
    plan: join(root, "plan"),
  };
  for (const d of Object.values(dirs)) await mkdir(d, { recursive: true, mode: 0o700 });

  const daemonId = "DAEMON-PARTIAL-CREATE-01";
  const networkId = hash("network:partial-create");
  const installationId = "linux-web2-partial-create";
  const imgA = "sha256:" + hash("img:multi-a");
  const imgB = "sha256:" + hash("img:multi-b");
  const logFile = join(root, "container.log");
  await writeFile(logFile, "", { mode: 0o600 });

  const makeSpec = (key: string, name: string, imageId: string, stateDir: string): InstalledContainer => {
    const argv = ["/opt/release/node", "/opt/release/run.mjs", key];
    const cfg = {
      Image: imageId,
      Entrypoint: [argv[0]!],
      Cmd: argv.slice(1),
      User: "1000:1000",
      Hostname: name,
      Labels: { "io.pirate.installation": installationId, "io.pirate.resource": key },
    };
    return {
      key,
      name,
      imageId,
      configurationDigest: canonicalDigest(cfg),
      ingress: false,
      user: "1000:1000",
      argv,
      roles: [key],
      network: networkId,
      ports: [],
      mounts: [
        { source: stateDir, target: stateDir, readOnly: false },
        { source: dirs.plan, target: dirs.plan, readOnly: true },
      ],
    };
  };
  const specA = makeSpec("application", "pirate-multi-a", imgA, dirs.db);
  const specB = makeSpec("worker", "pirate-multi-b", imgB, dirs.aux);

  const docker = await createUpgradeDockerStub(root, {
    daemonId,
    networkId,
    containerScript: DISPOSABLE_CONTAINER_SCRIPT,
    logFile,
    availableImages: [imgA, imgB],
    containers: [],
    counts: { create: 0, start: 0, stop: 0, rm: 0 },
    injectLostReply: "create", // Crash right after container A is created, BEFORE container B!
  });
  const sock = join(root, "docker.sock");
  const srv = createNetServer();
  srv.listen(sock);
  await once(srv, "listening");
  await chmod(sock, 0o600);

  t.after(async () => {
    await docker.stopAllProcesses();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  const self = await processIdentity(process.pid);
  assert(self);
  const lease = await acquireOperation(
    dirs.lease,
    "partial-create-op",
    installationId,
    { test: "partial-create" },
    self.pidNamespace,
  );
  const target: InstalledTarget = {
    installationId,
    daemonId,
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket: sock,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [dirs.plan],
    allowedWritableRoots: [dirs.state],
    containers: [specA, specB],
  };

  const controller = await createLocalController(target, lease);
  try {
    // First attempt creates container A and loses its reply (leaving partial state: 1 created, 1 missing!).
    await assert.rejects(() =>
      controller.reconcileCreatedForUpgrade(
        AbortSignal.timeout(30_000),
        async () => lease.assertHeld(),
      ),
    );
    const mid = await docker.readState();
    assert.equal(mid.counts.create, 1);
    assert.equal(mid.containers.length, 1);
    assert.equal(mid.containers[0]!.Name, "/pirate-multi-a");

    // Retry MUST verify container A without recreating it and create ONLY container B!
    const reconciled = await controller.reconcileCreatedForUpgrade(
      AbortSignal.timeout(30_000),
      async () => lease.assertHeld(),
    );
    const after = await docker.readState();
    assert.equal(after.counts.create, 2);
    assert.equal(after.containers.length, 2);
    assert.equal(reconciled.resources.length, 2);
    assert(reconciled.resources.every((r) => r.actual?.State.Status === "created"));
  } finally {
    await controller.dispose();
  }
});

test("real local Docker daemon executes operator CLI upgrade with daemon-effective Config preflight, SIGTERM ExitCode 0, launcher initialize, and full cold restart", async (t) => {
  const realDockerBin = "/usr/bin/docker";
  const realDockerSock = "/run/docker.sock";
  let realDaemonId = "";
  let realImageId = "";
  try {
    realDaemonId = (
      await execFileAsync(realDockerBin, ["info", "--format", "{{.ID}}"])
    ).stdout.trim();
    realImageId = (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "image",
        "--format",
        "{{.Id}}",
        "node:24.18.1-bookworm",
      ])
    ).stdout.trim();
  } catch {
    t.skip("local Docker daemon or node:24.18.1-bookworm image unavailable");
    return;
  }
  assert(realDaemonId.length > 0 && /^sha256:[a-f0-9]{64}$/.test(realImageId));
  const realDockerSha256 = hash(await readFile(realDockerBin));

  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, "pirate-web2-real-docker-"));
  await chmod(root, 0o700);

  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  t.after(() => hosted.close());
  hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signingKey = privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = {
    keyId: "real-docker-host-issuer-v1",
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };

  const suffix = randomBytes(4).toString("hex");
  const installationId = `linux-web2-real-docker-${suffix}`;
  const durableScope = hash("durable-scope:" + installationId);
  const origin = "https://upgrade-real-docker.example";
  const originHost = new URL(origin).host;
  const [upstreamPort, bridgeRelayPort, ingressHttpPort, ingressHttpsPort] =
    await reserveDistinctLoopbackPorts(4);
  const upstreamServerName = "pirate-app.internal";
  const networkName = `pirate-upgrade-net-${suffix}`;
  const gen1ContainerName = `pirate-real-gen1-${suffix}`;
  const gen2ContainerName = `pirate-real-gen2-${suffix}`;
  const octet2 = 200 + (parseInt(suffix.slice(0, 2), 16) % 50);
  const octet3 = 10 + (parseInt(suffix.slice(2, 4), 16) % 230);
  const bridgeSubnet = `10.${octet2}.${octet3}.0/24`;
  const bridgeGateway = `10.${octet2}.${octet3}.1`;

  // Create isolated disposable Docker bridge network with explicit private subnet
  // and host TCP relay to hosted.proxyUrl.
  await execFileAsync(realDockerBin, [
    "network",
    "create",
    "--driver",
    "bridge",
    "--subnet",
    bridgeSubnet,
    "--gateway",
    bridgeGateway,
    networkName,
  ]);
  t.after(async () => {
    for (const cname of [gen1ContainerName, gen2ContainerName]) {
      await execFileAsync(realDockerBin, ["container", "rm", "-f", cname]).catch(
        () => {},
      );
    }
    await execFileAsync(realDockerBin, ["network", "rm", networkName]).catch(
      () => {},
    );
  });
  const netInfo = JSON.parse(
    (
      await execFileAsync(realDockerBin, ["network", "inspect", networkName])
    ).stdout,
  )[0] as { Id: string };
  const networkId = netInfo.Id;
  const hostedUrl = new URL(hosted.proxyUrl);
  const hostedPort = Number(hostedUrl.port);
  const bridgeRelay = createNetServer((client) => {
    const upstream = createNetConnection(hostedPort, "127.0.0.1");
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    bridgeRelay.once("error", reject);
    bridgeRelay.listen(bridgeRelayPort, bridgeGateway, () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        bridgeRelay.close(() => resolve());
      }),
  );

  const dirs = {
    control: join(root, "control"),
    keyLease: join(root, "key-lease"),
    keyAgent: join(root, "key-agent"),
    web2Signing: join(root, "web2-signing"),
    secrets: join(root, "secrets"),
    plan: join(root, "plan"),
    admission: join(root, "admission"),
    state: join(root, "state"),
    database: join(root, "state/database"),
    objects: join(root, "state/objects"),
    jobs: join(root, "state/jobs"),
    scheduler: join(root, "state/scheduler"),
    readiness: join(root, "state/readiness"),
    containerTmp: join(root, "state/tmp"),
    runtime: join(root, "runtime"),
    maintenance: join(root, "maintenance"),
    resources: join(root, "resources"),
    output: join(root, "output"),
    dockerConfig: join(root, "docker-config"),
    ingressConfig: join(root, "ingress-config"),
    ingressData: join(root, "ingress-data"),
    gen1Release: join(root, "release-gen1"),
    gen2Release: join(root, "release-gen2"),
  };
  for (const dir of Object.values(dirs)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  let keyServer: { close(): Promise<void> } | undefined;
  t.after(async () => {
    await keyServer?.close().catch(() => {});
    await restoreWritable(dirs.gen1Release);
    await restoreWritable(dirs.gen2Release);
    await rm(root, { recursive: true, force: true });
  });

  const tls = await generateSelfSignedTls(dirs.secrets, upstreamServerName);
  const upstreamCa = await readFile(tls.certificateFile);
  const ingressCertDir = join(dirs.secrets, "ingress-tls");
  await mkdir(ingressCertDir, { recursive: true, mode: 0o700 });
  const ingressTls = await generateSelfSignedTls(ingressCertDir, originHost);
  const ingressCa = await readFile(ingressTls.certificateFile);
  const ingressPkiDir = join(dirs.ingressData, "pki", "authorities", "local");
  await mkdir(ingressPkiDir, { recursive: true, mode: 0o700 });
  await writeFile(join(ingressPkiDir, "root.crt"), ingressCa, { mode: 0o600 });
  const readbackKeyFile = join(dirs.secrets, "readback.key");
  await writeFile(readbackKeyFile, randomBytes(32), { mode: 0o600 });
  const publisherKeyFile = join(dirs.secrets, "publisher.key");
  await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
    mode: 0o600,
  });
  await writeFile(join(dirs.plan, "probe-plan.json"), "{}\n", { mode: 0o600 });
  const caddyStubPath = join(dirs.secrets, "caddy-stub.mjs");
  const caddyProxyScript = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request as httpsReq } from "node:https";
const key = readFileSync(${JSON.stringify(ingressTls.keyFile)});
const cert = readFileSync(${JSON.stringify(ingressTls.certificateFile)});
const ca = readFileSync(${JSON.stringify(tls.certificateFile)});
const server = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== ${JSON.stringify(originHost)}) {
    res.writeHead(421).end("wrong host");
    return;
  }
  const headers = { ...req.headers, host: ${JSON.stringify(originHost)} };
  const forward = httpsReq(
    {
      hostname: "127.0.0.1",
      port: ${upstreamPort},
      servername: ${JSON.stringify(upstreamServerName)},
      ca,
      method: req.method,
      path: req.url,
      headers,
      timeout: 15000,
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  forward.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("upstream error");
  });
  req.pipe(forward);
});
server.listen(${ingressHttpsPort}, "127.0.0.1");
const stop = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  await writeFile(caddyStubPath, caddyProxyScript, { mode: 0o700 });
  const signingKeyFile = join(dirs.keyAgent, "issuer.pkcs8");
  await writeFile(signingKeyFile, signingKey, { mode: 0o600 });
  const keyAuthBytes = randomBytes(32);
  const keyAuthenticationFile = join(dirs.secrets, "key-auth.bin");
  await writeFile(keyAuthenticationFile, keyAuthBytes, { mode: 0o600 });

  // Register community on local Anvil + Directory V3.
  const recognitionSigner = privateKeyToAccount(`0x${"56".repeat(32)}`);
  const recognitionPublicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("real-docker-recognition-namespace") as Hex,
    origin: "https://recognition.real-docker.example",
    signer: recognitionSigner.address.toLowerCase() as Address,
    providerBindingSha256: hashText("real-docker-provider-binding") as Hex,
  };
  const recognitionProfile = {
    ...recognitionPublicProfile,
    sha256: hashJson(recognitionPublicProfile) as Hex,
  };
  const publisherWallet = createWalletClient({
    account: hosted.accounts.publisher,
    chain: { ...foundry, id: 6343 },
    transport: http(hosted.proxyUrl, { retryCount: 0 }),
  });
  const input = await hosted.permissionless();
  input.config.app.origin = origin;
  input.config.feed.endpoint = origin + "/api/feed";
  input.config.policies.admission = {
    version: CATALOG_OWNER_POLICY_VERSION,
    sha256: CATALOG_OWNER_POLICY_HASH,
  };
  input.config.policies.recognition = recognitionProfile;
  const configurationBytes = new TextEncoder().encode(canonical(input.config));
  const configurationPin = await preparePin(
    configurationBytes,
    "application/json",
  );
  hosted.pins.set(configurationPin.uri, configurationBytes);
  input.body.config = input.config;
  input.body.uri = configurationPin.uri;
  const prepared = await hosted.prepare(input);
  const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
  assert.equal(redeemed.status, 200);
  await hosted.mine();
  const registrationTxHash = (
    redeemed.body as {
      operations: Array<{ kind: string; transactionHash?: Hex }>;
    }
  ).operations.find((op) => op.kind === "registration")?.transactionHash;
  assert(registrationTxHash);
  const regReceipt = await hosted.client.getTransactionReceipt({
    hash: registrationTxHash,
  });

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin,
    name: input.config.app.label,
    planId: hashText("real-docker-upgrade-plan").slice(2),
    postingPeriod: "real-docker-upgrade-period",
    rpcUrl: hosted.proxyUrl,
    ipfsGateways: [hosted.proxyUrl],
    managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument(input.profile),
    posts: hosted.posts,
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const draft: LinuxWeb2Draft = linuxWeb2DraftFrom({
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
          transactionHash: registrationTxHash,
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

  // Build real immutable gen-1 and gen-2 release trees whose toolchain/node execs
  // native /usr/local/bin/node and whose full-launch.mjs forwards local loopback RPC
  // across the bridge gateway and runs disposable-web2-container.ts!
  const gen1ReleaseSha256 = hash("real-docker-gen1:" + GEN1_SOURCE_HEAD);
  const gen2ReleaseSha256 = hash("real-docker-gen2:" + GEN2_SOURCE_HEAD);
  const gen1MigrationPlan = await loadMigrationAndSchemaPlan(gen1ReleaseSha256);
  const gen2MigrationPlan = await loadMigrationAndSchemaPlan(gen2ReleaseSha256);

  const buildDockerReleaseTree = async (
    releaseRoot: string,
    sourceHead: string,
    sourceTree: string,
    migrationPlan: Record<string, unknown>,
    marker: string,
  ) => {
    const files = new Map<string, Uint8Array>();
    const put = (path: string, content: string) =>
      files.set(path, new TextEncoder().encode(content));
    put("toolchain/node", "#!/bin/sh\nexec /usr/local/bin/node \"$@\"\n");
    put("toolchain/node_modules/tsx/dist/loader.mjs", "export {}\n");
    put(
      "toolchain/node_modules/tsx/package.json",
      JSON.stringify({ name: "tsx", version: "4.20.6" }),
    );
    put("source/package.json", JSON.stringify({ type: "module" }));
    for (const path of [
      "source/backend.ts",
      "source/deploy/linux/local-install-main.ts",
      "source/deploy/linux/local-installation.ts",
      "source/deploy/linux/web2-local-installation.ts",
      "source/deploy/linux/web2-launch.ts",
      "source/deploy/linux/web2-service.ts",
      "source/deploy/linux/web2-runtime-binding.ts",
      "source/packages/community/web2-native-business-binding.ts",
      "source/services/community-application.ts",
      "source/services/linux-community.ts",
    ]) {
      put(path, `// docker fixture ${marker} ${path}\n`);
    }
    if (marker !== "gen1") {
      files.set(
        "source/deploy/linux/web2-production-bootstrap.ts",
        await readFile(
          new URL("../deploy/linux/web2-production-bootstrap.ts", import.meta.url),
        ),
      );
    }
    put("wizard/index.html", `<!doctype html><!-- ${marker} -->\n`);
    for (const path of [
      "application.mjs",
      "queue.mjs",
      "maintenance.mjs",
      "database.worker.js",
      "bucket.worker.js",
      "object-entry.worker.js",
      "shared.worker.js",
      "zod.worker.js",
      "assets.worker.mjs",
      "asset-index.json",
      "egress-policy.worker.mjs",
      "deny.worker.mjs",
      "full-gateway.worker.mjs",
      "full-startup.worker.mjs",
      "selected-handler-observer.worker.mjs",
      "maintenance.bootstrap.mjs",
      "cold-reconcile.worker.mjs",
      "workerd",
      "workerd.capnp",
    ]) {
      put(path, `// docker fixture ${marker} ${path}\n`);
    }
    put(
      "full-launch.mjs",
      `import { createServer, connect } from "node:net";
const relay = createServer((client) => {
  const up = connect(${bridgeRelayPort}, ${JSON.stringify(bridgeGateway)});
  client.pipe(up);
  up.pipe(client);
  client.on("error", () => up.destroy());
  up.on("error", () => client.destroy());
});
await new Promise((resolve, reject) => {
  relay.once("error", reject);
  relay.listen(${hostedPort}, "127.0.0.1", () => resolve());
});
process.once("SIGTERM", () => relay.close());
await import(${JSON.stringify(DISPOSABLE_CONTAINER_SCRIPT)});
`,
    );
    put("migration-plan.json", JSON.stringify(migrationPlan) + "\n");
    for (const [path, bytes] of files) {
      const dest = join(releaseRoot, path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, bytes, { mode: 0o600 });
    }
    const inventory: Record<string, string> = {};
    const sourceHashes: Record<string, string> = {};
    for (const [path, bytes] of files) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      inventory[path] = digest;
      if (path.startsWith("source/") && !path.split("/").includes("node_modules"))
        sourceHashes[path.slice(7)] = digest;
    }
    async function freeze(directory: string) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const target = join(directory, entry.name);
        if (entry.isDirectory()) await freeze(target);
      }
      await chmod(directory, 0o555);
    }
    for (const path of files.keys())
      await chmod(
        join(releaseRoot, path),
        path === "toolchain/node" ? 0o555 : 0o444,
      );
    await freeze(releaseRoot);
    return signRecord<Web2BootstrapRelease>(
      {
        schema: "pirate.linux-web2-bootstrap-release/1",
        sourceHead,
        sourceTree,
        root: releaseRoot,
        sourceRoot: join(releaseRoot, "source"),
        execution: {
          node: "toolchain/node",
          nodeSha256: inventory["toolchain/node"]!,
          nodeVersion: "v24.18.1",
          loader: "toolchain/node_modules/tsx/dist/loader.mjs",
          tsxVersion: "4.20.6",
          backend: "source/backend.ts",
        },
        files: Object.fromEntries(
          [...files.keys()].sort().map((k) => [k, inventory[k]!]),
        ),
        sourceHashes,
        artifactDigest: "0x" + canonicalDigest(inventory),
        sourceDigest: "0x" + canonicalDigest(sourceHashes),
        imageId: realImageId,
      },
      trust,
      signingKey,
    );
  };

  const gen1Bootstrap = await buildDockerReleaseTree(
    dirs.gen1Release,
    GEN1_SOURCE_HEAD,
    "1".repeat(40),
    gen1MigrationPlan,
    "docker-gen1",
  );
  const gen2Bootstrap = await buildDockerReleaseTree(
    dirs.gen2Release,
    GEN2_SOURCE_HEAD,
    "2".repeat(40),
    gen2MigrationPlan,
    "docker-gen2",
  );
  const gen2BootstrapFile = join(dirs.secrets, "gen2-bootstrap.json");
  await writeFile(
    gen2BootstrapFile,
    JSON.stringify(gen2Bootstrap, null, 2) + "\n",
    { mode: 0o600 },
  );

  const worktreeRoot = await realpath(process.cwd());
  const stateRoots = {
    configuration: dirs.plan,
    database: dirs.database,
    objects: dirs.objects,
    jobs: dirs.jobs,
    scheduler: dirs.scheduler,
    readiness: dirs.readiness,
  };
  const probeRealDockerConfigDigest = async (
    name: string,
    argv: string[],
  ): Promise<string> => {
    const probeName = `${name}-measure-${randomBytes(4).toString("hex")}`;
    const probeId = (
      await execFileAsync(realDockerBin, [
        "container",
        "create",
        "--pull=never",
        "--name",
        probeName,
        "--hostname",
        name,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--restart=no",
        "--user",
        "1000:1000",
        "--network",
        networkId,
        "--label",
        `io.pirate.installation=${installationId}`,
        "--label",
        "io.pirate.resource=application",
        "--publish",
        `127.0.0.1:${upstreamPort}:8443`,
        "--entrypoint",
        argv[0]!,
        realImageId,
        ...argv.slice(1),
      ])
    ).stdout.trim();
    try {
      const inspected = JSON.parse(
        (
          await execFileAsync(realDockerBin, [
            "inspect",
            "--type",
            "container",
            probeId,
          ])
        ).stdout,
      )[0] as { Config: unknown };
      return canonicalDigest(inspected.Config);
    } finally {
      await execFileAsync(realDockerBin, ["container", "rm", probeId]).catch(
        () => {},
      );
    }
  };

  const makeRealDockerSpec = async (
    releaseRoot: string,
    containerName: string,
  ): Promise<InstalledContainer> => {
    const argv = [
      join(releaseRoot, "toolchain/node"),
      join(releaseRoot, "full-launch.mjs"),
      join(dirs.plan, "web2-launch.json"),
    ];
    const configurationDigest = await probeRealDockerConfigDigest(
      containerName,
      argv,
    );
    return {
      key: "application",
      name: containerName,
      imageId: realImageId,
      configurationDigest,
      ingress: true,
      user: "1000:1000",
      argv,
      roles: [
        "application",
        "database",
        "objects",
        "jobs",
        "scheduler",
        "assets",
      ],
      network: networkId,
      ports: [{ ip: "127.0.0.1", host: upstreamPort, container: 8443 }],
      mounts: [
        { source: releaseRoot, target: releaseRoot, readOnly: true },
        { source: worktreeRoot, target: worktreeRoot, readOnly: true },
        { source: dirs.plan, target: dirs.plan, readOnly: true },
        { source: dirs.secrets, target: dirs.secrets, readOnly: true },
        { source: dirs.admission, target: dirs.admission, readOnly: true },
        { source: dirs.maintenance, target: dirs.maintenance, readOnly: true },
        { source: dirs.database, target: dirs.database, readOnly: false },
        { source: dirs.objects, target: dirs.objects, readOnly: false },
        { source: dirs.jobs, target: dirs.jobs, readOnly: false },
        { source: dirs.scheduler, target: dirs.scheduler, readOnly: false },
        { source: dirs.readiness, target: dirs.readiness, readOnly: false },
        { source: dirs.runtime, target: dirs.runtime, readOnly: false },
        { source: dirs.containerTmp, target: "/tmp", readOnly: false },
      ],
    };
  };

  const gen1Spec = await makeRealDockerSpec(dirs.gen1Release, gen1ContainerName);
  const gen2Spec = await makeRealDockerSpec(dirs.gen2Release, gen2ContainerName);

  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  const hostFingerprint = canonicalDigest({
    machineId,
    daemonId: realDaemonId,
    installationId,
    stateRoot: root,
  });

  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName,
    upstreamCaFile: tls.certificateFile,
    upstreamCaSha256: tls.caSha256,
    executable: caddyStubPath,
    executableSha256: hash(await readFile(caddyStubPath)),
    configurationFile: join(dirs.ingressConfig, "Caddyfile"),
    dataDirectory: dirs.ingressData,
    httpPort: ingressHttpPort,
    httpsPort: ingressHttpsPort,
    tls: { kind: "local-fixture-ca" },
  };

  const makeTarget = (spec: InstalledContainer): InstalledTarget => ({
    installationId,
    daemonId: realDaemonId,
    docker: realDockerBin,
    dockerSha256: realDockerSha256,
    socket: realDockerSock,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" },
    hostWriters: [],
    allowedReadOnlyRoots: [
      dirs.gen1Release,
      dirs.gen2Release,
      worktreeRoot,
      dirs.plan,
      dirs.secrets,
      dirs.admission,
      dirs.maintenance,
    ],
    allowedWritableRoots: [dirs.state, dirs.runtime],
    containers: [spec],
  });

  const makeGraph = (
    releaseRoot: string,
    extraBindings: NativeGraph["applicationBindings"] = [],
  ): Omit<NativeGraph, "directoryRuntimeBinding"> => ({
    installationId,
    durableScope,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots,
    socket: join(dirs.runtime, "control.sock"),
    applicationBindings: [
      { name: "APPLICATION_PROFILE_HASH", text: hashText("real-docker-app") },
      {
        name: "RECOGNITION_PROFILE_JSON",
        text: JSON.stringify(recognitionProfile),
      },
      ...extraBindings,
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope },
    allowedOrigins: [origin, hosted.proxyUrl],
    secretBindings: [
      { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
    ],
    listenAddress: "0.0.0.0:8443",
    tls: { keyFile: tls.keyFile, certificateFile: tls.certificateFile },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile: join(dirs.plan, "probe-plan.json"),
    readbackKeyFile,
  });

  const gen1Target = makeTarget(gen1Spec);
  const gen2Target = makeTarget(gen2Spec);
  const nowMs = Date.now();
  const currentAdmissionFile = join(dirs.admission, "web2-host-admission.json");
  const activationFile = join(dirs.admission, "web2-publishing-activation.json");

  const priorPolicyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    generation: 1,
    issuedAt: nowMs - 120_000,
    expiresAt: nowMs + 86_400_000,
    origin,
    hostFingerprint,
    bootstrapArtifactDigest: gen1Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen1Bootstrap.body.sourceDigest,
    bindingDirectory: dirs.plan,
    currentAdmissionFile,
    nativeRuntimeDirectory: dirs.runtime,
    publisherCustody: {
      keyReference: "publisher-signing-key",
      generation: 1,
      publisher: input.config.publisher,
    },
    target: gen1Target,
    ingress,
    graph: makeGraph(dirs.gen1Release, []),
  };
  const successorPolicyBody: Web2RuntimeBindingPolicy = {
    ...priorPolicyBody,
    generation: 2,
    bootstrapArtifactDigest: gen2Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen2Bootstrap.body.sourceDigest,
    target: gen2Target,
    graph: makeGraph(dirs.gen2Release, [
      {
        name: "COMMUNITY_MIRRORS_JSON",
        text: JSON.stringify([QUALIFIED_MIRROR_CID]),
      },
    ]),
  };
  const priorPolicy = signRecord(priorPolicyBody, trust, signingKey);
  const successorPolicy = signRecord(successorPolicyBody, trust, signingKey);

  const {
    communityId: _c,
    communityKey: _k,
    installationId: _i,
    ...directoryDeployment
  } = draft.enrollment.profile;
  const chain: Web2ChainAuthority = {
    client: hosted.client,
    send: communityIpfsTransport(deployment),
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: 600n,
    deployment: directoryDeployment,
    registrar: hosted.policy.registrar,
    registrarRevision: BigInt(hosted.policy.registrarRevision),
  };

  const gen1Evidence = await authenticateWeb2Enrollment(chain, draft);
  const gen1TargetDigest = web2TargetDigest(gen1Target, ingress, dirs.runtime);
  const gen2TargetDigest = web2TargetDigest(gen2Target, ingress, dirs.runtime);
  const gen1OriginalPlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
    installationId,
    durableScope,
    generation: 1,
    draft,
    releaseArtifactDigest: gen1Bootstrap.body.artifactDigest,
    releaseSourceDigest: gen1Bootstrap.body.sourceDigest,
    targetDigest: gen1TargetDigest,
    hostFingerprint,
    enrollment: gen1Evidence,
    registrationAuthority: {
      registrar: hosted.policy.registrar,
      registrarRevision: String(hosted.policy.registrarRevision),
      maxSafeBlockAgeSeconds: deployment.freshness.maxSafeBlockAgeSeconds,
    },
  };
  const signedOriginalPlan = signRecord(gen1OriginalPlanBody, trust, signingKey);
  await writeFile(
    join(dirs.plan, "web2-original.json"),
    JSON.stringify(signedOriginalPlan, null, 2) + "\n",
    { mode: 0o600 },
  );

  // Write gen-1 admission & launch files.
  const signedGen1Admission = signRecord<Web2HostAdmission>(
    {
      schema: "pirate.linux-web2-host-admission/1",
      installationId,
      directoryInstallationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation: 1,
      issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 86_400_000,
      hostFingerprint,
      releaseArtifactDigest: gen1Bootstrap.body.artifactDigest,
      targetDigest: gen1TargetDigest,
      draftDigest: canonicalDigest(draft),
      revokedPlanIds: [],
    },
    trust,
    signingKey,
  );
  await writeFile(
    currentAdmissionFile,
    JSON.stringify(signedGen1Admission, null, 2) + "\n",
    { mode: 0o600 },
  );
  const gen1Graph: NativeGraph = {
    ...structuredClone(priorPolicyBody.graph),
    directoryRuntimeBinding: JSON.stringify(deployment),
    applicationBindings: [
      ...structuredClone(priorPolicyBody.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: draft.name },
      { name: "PLAN_ID", text: draft.deployment.planId },
    ],
  };
  const gen1FullRelease: FullRelease = {
    ...structuredClone(gen1Bootstrap.body),
    schema: "pirate.complete-linux-web2-release/1",
    graph: gen1Graph,
    requiredRoles: gen1Graph.requiredRoles,
  };
  const signedGen1Release = signRecord(gen1FullRelease, trust, signingKey);
  const signedGen1AppRelease = signRecord(
    web2ApplicationReleaseBody(gen1FullRelease),
    trust,
    signingKey,
  );
  await writeFile(
    join(dirs.plan, "web2-launch.json"),
    JSON.stringify(
      {
        schema: "pirate.linux-web2-launch/1",
        release: signedGen1Release,
        applicationRelease: signedGen1AppRelease,
        trust,
        currentAdmissionFile,
        minimumGeneration: 1,
        privateRuntimeDirectory: dirs.runtime,
        maintenanceDirectory: dirs.maintenance,
      } satisfies Web2LaunchConfiguration,
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  // Create and start the REAL gen-1 Docker container via createLocalController!
  const selfProc = await processIdentity(process.pid);
  assert(selfProc);
  const bootLease = await acquireOperation(
    dirs.keyLease,
    "real-docker-key-and-boot",
    installationId,
    { kind: "real-docker-test" },
    selfProc.pidNamespace,
  );
  const gen1Controller = await createLocalController(gen1Target, bootLease);
  try {
    await gen1Controller.create(AbortSignal.timeout(60_000), async () =>
      bootLease.assertHeld(),
    );
    await gen1Controller.start(AbortSignal.timeout(60_000), async () =>
      bootLease.assertHeld(),
    );
  } finally {
    await gen1Controller.dispose();
  }
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    30_000,
  );

  // Populate gen-1 over REAL HTTPS through Docker port publish: MOSS login + owner profile!
  const ownerAccount = hosted.accounts.controller;
  const chRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/auth/challenge",
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ address: ownerAccount.address }),
  });
  assert.equal(chRes.status, 200);
  const ch = JSON.parse(chRes.body.toString("utf8")) as {
    id: string;
    message: string;
  };
  const vRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/auth/verify",
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      id: ch.id,
      signature: await ownerAccount.signMessage({ message: ch.message }),
    }),
  });
  assert.equal(vRes.status, 200);
  const sessionCookie = extractCookieHeader(vRes.headers);
  const gen1Sess = JSON.parse(
    (
      await httpsCall({
        port: upstreamPort,
        ca: upstreamCa,
        serverName: upstreamServerName,
        host: originHost,
        path: "/api/session",
        headers: { cookie: sessionCookie },
      })
    ).body.toString("utf8"),
  ) as { authenticated: boolean; authorId: Hex; mossAddress: string; csrf: string };
  assert.equal(gen1Sess.authenticated, true);

  const pPut = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/profile/owner",
    method: "PUT",
    headers: {
      origin,
      cookie: sessionCookie,
      "x-csrf-token": gen1Sess.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      mutationId: "44444444-4444-4444-8444-444444444444",
      expectedRevision: 0,
      displayName: "Docker Steward",
      bio: "Verified on real local Docker daemon",
      avatarRef: null,
      coverRef: null,
    }),
  });
  assert.equal(pPut.status, 200);
  const gen1Owner = JSON.parse(
    (
      await httpsCall({
        port: upstreamPort,
        ca: upstreamCa,
        serverName: upstreamServerName,
        host: originHost,
        path: "/api/profile/owner",
        headers: { cookie: sessionCookie },
      })
    ).body.toString("utf8"),
  ) as { accountId: string };

  // Publish song on-chain + seed D1 obligations & R2 audio while gen-1 is stopped, then restart gen-1!
  const audioBytes = new Uint8Array(4096);
  for (let i = 0; i < audioBytes.length; i++)
    audioBytes[i] = (i * 41 + 7) & 0xff;
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  hosted.pins.set(audioPin.uri, audioBytes);
  const postId = hashText("real-docker-post-4") as Hex;
  const lyricsObj = createLyrics(
    {
      chainId: 6343,
      postsContract: input.config.postsContract,
      communityId: input.config.communityId,
      postId,
    },
    "Real Docker line one\nReal Docker line two",
    "en",
  );
  const lyricsBytes = new TextEncoder().encode(canonical(lyricsObj));
  const lyricsPin = await preparePin(lyricsBytes, "application/json");
  hosted.pins.set(lyricsPin.uri, lyricsBytes);
  const reservationId = hashText("real-docker-res") as Hex;
  const recordingId = hashText("real-docker-rec") as Hex;
  const intentJson = canonical({
    communityId: input.config.communityId,
    postId,
    reservationId,
    recordingId,
  });
  const intentSha256 = hashText(intentJson) as Hex;
  const postManifest = validatePost({
    schema: "pirate.community-post/4" as const,
    chainId: 6343 as const,
    postsContract: input.config.postsContract,
    communityId: input.config.communityId,
    postId,
    authorId: gen1Sess.authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: input.config.configurationRevision,
    publishedAt: hosted.state.clock,
    title: "Real Docker Signal",
    language: "en",
    rating: "general" as const,
    media: [
      {
        role: "audio" as const,
        uri: audioPin.uri,
        sha256: audioPin.sha256,
        byteLength: audioBytes.byteLength,
        mediaType: "audio/mpeg" as const,
      },
      {
        role: "lyrics" as const,
        uri: lyricsPin.uri,
        sha256: lyricsPin.sha256,
        byteLength: lyricsBytes.byteLength,
        mediaType: "application/json" as const,
      },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish" as const,
      rating: "general" as const,
      coverDisplayed: false,
      evidenceSha256: hashText("real-docker-ev") as Hex,
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: ABSENT_REGISTRATION,
    terms: { revision: 1, allowsDerivatives: false },
    recognition: {
      namespace: input.config.policies.recognition!.namespace,
      profileSha256: input.config.policies.recognition!.sha256,
      intentSha256,
      reservationId,
      recordingId,
    },
  });
  const postManifestBytes = new TextEncoder().encode(canonical(postManifest));
  const postManifestPin = await preparePin(
    postManifestBytes,
    "application/json",
  );
  hosted.pins.set(postManifestPin.uri, postManifestBytes);
  const publishTxHash = await publisherWallet.sendTransaction({
    to: input.config.postsContract,
    data: encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        input.config.communityId,
        postId,
        0n,
        BigInt(input.config.configurationRevision),
        gen1Sess.authorId,
        0,
        postManifestPin.sha256,
        postManifestPin.uri,
      ],
    }),
  });
  await hosted.mine();

  await execFileAsync(realDockerBin, [
    "container",
    "stop",
    "--time",
    "30",
    gen1ContainerName,
  ]);
  const seedMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('seed'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: { DB: `database-${durableScope}` },
    r2Buckets: { MEDIA: `objects-${durableScope}` },
    d1Persist: dirs.database,
    r2Persist: dirs.objects,
  });
  try {
    const db = await seedMf.getD1Database("DB");
    const media = (await seedMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const subId = "55555555-5555-4555-8555-555555555555";
    const jobId = "66666666-6666-4666-8666-666666666666";
    const nowSec = hosted.state.clock;
    await media.put(`submissions/${subId}/audio.mp3`, audioBytes, {
      httpMetadata: { contentType: "audio/mpeg" },
    });
    await db.batch([
      db
        .prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,object_etag,created_at,sealed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          subId,
          gen1Owner.accountId,
          gen1Sess.authorId,
          postId,
          "idem-real-docker-1",
          hashText("req-real-docker-1"),
          JSON.stringify({
            title: postManifest.title,
            language: postManifest.language,
            rating: postManifest.rating,
            lyricsText: lyricsObj.sourceText,
          }),
          ownerAccount.address.toLowerCase(),
          JSON.stringify({ mode: "owner_curated" }),
          audioPin.sha256,
          audioBytes.byteLength,
          `submissions/${subId}/audio.mp3`,
          "sealed",
          "etag-real-docker-1",
          nowSec,
          nowSec,
        ),
      db
        .prepare(
          `INSERT INTO publication_jobs(
            job_id,submission_id,input_hash,authority_json,phase,
            progress_json,revision,due_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          jobId,
          subId,
          hashText("job-real-docker-1"),
          JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
          "publication",
          JSON.stringify({ transactionHash: publishTxHash }),
          1,
          nowSec,
          nowSec,
          nowSec,
        ),
      db
        .prepare(
          `INSERT INTO publication_catalog_obligations(
            job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
          ) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .bind(
          jobId,
          intentJson,
          intentSha256,
          reservationId,
          "complete",
          JSON.stringify({ postId, transactionHash: publishTxHash }),
          JSON.stringify({ transactionHash: publishTxHash, status: "success" }),
          JSON.stringify({ promoted: true, reservationId }),
        ),
      db
        .prepare(
          "UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?",
        )
        .bind(nowSec, jobId),
    ]);
  } finally {
    await seedMf.dispose();
  }
  await execFileAsync(realDockerBin, ["container", "start", gen1ContainerName]);
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    30_000,
  );

  // Start real managed key agent & write operator CLI config.
  const keySocket = join(dirs.keyAgent, "key-agent.sock");
  keyServer = await startManagedKeyAgent({
    directory: dirs.keyAgent,
    socket: keySocket,
    installationId,
    authenticationKey: keyAuthBytes,
    lease: bootLease,
    keys: [],
    signingKeyFile,
    trust,
    permittedProfileDigests: new Set<string>(),
    web2Signing: {
      directory: dirs.web2Signing,
      admissions: [
        {
          purpose: "full-release",
          generation: 2,
          bootstrapFile: gen2BootstrapFile,
          durableScope,
        },
        {
          purpose: "application-release",
          generation: 2,
          bootstrapFile: gen2BootstrapFile,
          durableScope,
        },
        {
          purpose: "host-admission",
          generation: 2,
          hostFingerprint,
          releaseArtifactDigest: gen2Bootstrap.body.artifactDigest,
          targetDigest: gen2TargetDigest,
        },
        {
          purpose: "install-plan",
          generation: 2,
          durableScope,
          hostFingerprint,
          releaseArtifactDigest: gen2Bootstrap.body.artifactDigest,
          releaseSourceDigest: gen2Bootstrap.body.sourceDigest,
          targetDigest: gen2TargetDigest,
          registeredPlan: {
            currentAdmissionFile: join(dirs.plan, "web2-upgrade-admission.json"),
            boundRuntimeFile: join(dirs.plan, "web2-upgrade-bound-runtime.json"),
            registrationAuthority: gen1OriginalPlanBody.registrationAuthority,
          },
        },
      ],
    },
    capturedRoots: [dirs.plan, dirs.database, dirs.objects],
  });

  const unsignedApproval = unsignedInstallationPlanCommitment({
    enrollmentId: draft.enrollment.enrollmentId,
    installationId: draft.enrollment.installationId,
    communityId: draft.enrollment.communityId,
    generation: 2,
    planId: gen1OriginalPlanBody.planId,
    durableScope,
    releaseArtifactDigest: gen2Bootstrap.body.artifactDigest as Hex,
    releaseSourceDigest: gen2Bootstrap.body.sourceDigest as Hex,
    targetDigest: gen2TargetDigest,
    hostFingerprint,
  });
  const gen2Approval: Web2InstallationPlanCommitment = {
    schema: "pirate.web2-installation-plan-commitment/1",
    ...unsignedApproval,
    controllerSignature: await hosted.accounts.controller.signTypedData(
      installationPlanCommitmentTypedData(
        parseWeb2ProfileDocument(draft.enrollment.profile),
        unsignedApproval,
      ),
    ),
  };

  const cliConfigPath = join(root, "real-docker-upgrade-op.json");
  await writeFile(
    cliConfigPath,
    JSON.stringify(
      {
        schema: "pirate.linux-web2-upgrade-operation/1",
        installationId,
        controlDirectory: dirs.control,
        trust,
        priorPolicy,
        successorBootstrap: gen2Bootstrap,
        successorPolicy,
        controllerApproval: gen2Approval,
        keyAuthenticationFile,
        keyAgent: { socket: keySocket, web2SigningDirectory: dirs.web2Signing },
        rpcTransportUrl: hosted.proxyUrl,
        policy: policyDocument(hosted.policy),
        allowHeadlessWithoutServiceBoot: true,
        readback: { expectedPostId: postId, timeoutMs: 40_000 },
      } satisfies Web2UpgradeOperationConfiguration,
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  // Execute the REAL operator CLI against the REAL local Docker daemon!
  const cliResult = await runOperatorCli(cliConfigPath, "upgrade");
  if (cliResult.exitCode !== 0) {
    const g1State = await execFileAsync(realDockerBin, [
      "inspect",
      "--type",
      "container",
      "--format",
      "{{json .State}}",
      gen1ContainerName,
    ]).then((r) => r.stdout.trim(), () => "missing");
    const g1Logs = await execFileAsync(realDockerBin, [
      "logs",
      gen1ContainerName,
    ]).then((r) => r.stdout + r.stderr, () => "no-logs");
    assert.fail(
      `Real Docker CLI failed: ${cliResult.stderr}\ngen1State=${g1State}\ngen1Logs=${g1Logs}`,
    );
  }
  const outcome = JSON.parse(
    cliResult.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  assert.equal(outcome.generation, 2);

  // Verify initialize receipt on disk proves upgraded=true & exact upgradeDigest.
  const initReceipt = await readPrivateJSON<{
    upgradeDigest: string;
    reply: { initialized: boolean; upgraded: boolean; upgradeDigest: string };
  }>(join(dirs.readiness, "web2-initialize-receipt.json"));
  assert.equal(initReceipt.upgradeDigest, outcome.upgradeDigest);
  assert.equal(initReceipt.reply.upgraded, true);

  // Verify gen-1 container is gone and gen-2 container is running on REAL Docker!
  await assert.rejects(() =>
    execFileAsync(realDockerBin, ["inspect", "--type", "container", gen1ContainerName]),
  );
  const gen2BeforeRestart = JSON.parse(
    (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "container",
        gen2ContainerName,
      ])
    ).stdout,
  )[0] as { State: { Running: boolean; Pid: number; ExitCode: number } };
  assert.equal(gen2BeforeRestart.State.Running, true);
  assert(gen2BeforeRestart.State.Pid > 0);

  // Execute REAL COLD RESTART on REAL Docker: stop (verify real SIGTERM ExitCode === 0!) + start!
  await execFileAsync(realDockerBin, [
    "container",
    "stop",
    "--time",
    "30",
    gen2ContainerName,
  ]);
  const gen2Stopped = JSON.parse(
    (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "container",
        gen2ContainerName,
      ])
    ).stdout,
  )[0] as { State: { Running: boolean; Pid: number; ExitCode: number } };
  assert.equal(gen2Stopped.State.Running, false);
  assert.equal(gen2Stopped.State.ExitCode, 0);

  await execFileAsync(realDockerBin, ["container", "start", gen2ContainerName]);
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    30_000,
  );
  const gen2AfterRestart = JSON.parse(
    (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "container",
        gen2ContainerName,
      ])
    ).stdout,
  )[0] as { State: { Running: boolean; Pid: number } };
  assert.equal(gen2AfterRestart.State.Running, true);
  assert(
    gen2AfterRestart.State.Pid > 0 &&
      gen2AfterRestart.State.Pid !== gen2BeforeRestart.State.Pid,
  );

  // Verify ALL populated-state reads over REAL HTTPS through REAL Docker port mapping after cold restart!
  const ext = "https://jazleeuw.eth.limo";
  const cRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/.well-known/pirate-client.json",
    headers: { origin: ext },
  });
  assert.equal(cRes.status, 200);
  assert.equal(cRes.headers["access-control-allow-origin"], "*");
  assert.deepEqual(
    (JSON.parse(cRes.body.toString("utf8")) as { mirrors: string[] }).mirrors,
    [QUALIFIED_MIRROR_CID],
  );

  const feedRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/feed",
    headers: { origin: ext },
  });
  assert.equal(feedRes.status, 200);
  assert.equal(
    (
      JSON.parse(feedRes.body.toString("utf8")) as {
        posts: Array<{ manifest: { postId: string } }>;
      }
    ).posts[0]?.manifest.postId,
    postId,
  );

  const proofRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: `/api/public/posts/${postId}/proof`,
    headers: { origin: ext },
  });
  assert.equal(proofRes.status, 200);
  assert.equal(proofRes.headers["access-control-allow-origin"], "*");

  for (const [start, end] of [
    [0, 1023],
    [1024, 2047],
  ] as const) {
    const aRes = await httpsCall({
      port: upstreamPort,
      ca: upstreamCa,
      serverName: upstreamServerName,
      host: originHost,
      path: `/api/public/posts/${postId}/audio`,
      headers: { origin: ext, range: `bytes=${start}-${end}` },
    });
    assert.equal(aRes.status, 206);
    assert.equal(aRes.headers["access-control-allow-origin"], "*");
    assert.deepEqual(
      new Uint8Array(aRes.body),
      audioBytes.subarray(start, end + 1),
    );
  }

  const sessRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/session",
    headers: { cookie: sessionCookie, origin: ext },
  });
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.headers["access-control-allow-origin"], undefined);
  assert.equal(
    (JSON.parse(sessRes.body.toString("utf8")) as { authorId: string }).authorId,
    gen1Sess.authorId,
  );

  const profRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/profile/owner",
    headers: { cookie: sessionCookie },
  });
  assert.equal(profRes.status, 200);
  assert.equal(
    (
      JSON.parse(profRes.body.toString("utf8")) as {
        profile: { displayName: string };
      }
    ).profile.displayName,
    "Docker Steward",
  );
});

test("S4 zero-effect rollback refusal, zero-vs-partial rollback recovery, offline completed replay/status, audio/session readback, and release input derivation", async (t) => {
  // Part A: S4 (successor already ran while journal still says "created").
  // Prove rollback makes ZERO disk/journal/container mutations and exact forward recovery succeeds,
  // including verified audio range SHA-256 + private session/profile continuity with zero secrets in receipts.
  const f1 = await createDisposableInstallationFixture(t);
  const s4State = await f1.docker.readState();
  s4State.injectLostReply = "start";
  await f1.docker.writeState(s4State);

  const journalPath = join(f1.dirs.plan, "web2-upgrade-journal.json");
  const lostStart = await runOperatorCli(f1.cliConfigPath, "upgrade");
  const journalBefore = (await assertInjectedDockerFailureReached({
    label: "s4-partA-lost-start",
    result: lostStart,
    docker: f1.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "starting",
  }))!;

  // Rewrite journal from "starting" back to "created", stop gen-2 after D1 init, and remove
  // its initialize receipt to model the exact S4 state (external start while journal says "created").
  const s4Journal: Web2UpgradeJournal = { ...journalBefore, phase: "created" };
  await writeFile(journalPath, JSON.stringify(s4Journal) + "\n", { mode: 0o600 });

  const startedGen2 = (await f1.docker.readState()).containers[0]!;
  assert.equal(startedGen2.State.Running, true);
  await waitForUpstreamReady(
    f1.upstreamPort,
    f1.upstreamCa,
    f1.upstreamServerName,
    f1.originHost,
    60_000,
    {
      checkAlive: () => f1.assertContainerAlive(startedGen2.Id),
      logFile: f1.containerLogFile,
    },
  );
  await execFileAsync(f1.docker.docker, ["container", "stop", "--time", "30", startedGen2.Id]);
  await rm(join(f1.dirs.readiness, "web2-initialize-receipt.json"), { force: true });

  const snapshotDirs = async () => ({
    plan: await hashTree(f1.dirs.plan),
    admission: await hashTree(f1.dirs.admission),
    maintenance: await hashTree(f1.dirs.maintenance),
    resources: await hashTree(f1.dirs.resources),
    database: await hashTree(f1.dirs.database),
    objects: await hashTree(f1.dirs.objects),
    readiness: await hashTree(f1.dirs.readiness),
  });
  const snapshotContainers = async () => {
    const st = await f1.docker.readState();
    return {
      counts: structuredClone(st.counts),
      containers: st.containers.map((c) => ({
        Id: c.Id,
        Name: c.Name,
        Status: c.State.Status,
        Running: c.State.Running,
        Pid: c.State.Pid,
        StartedAt: c.State.StartedAt,
      })),
    };
  };

  const beforeFiles = await snapshotDirs();
  const beforeDocker = await snapshotContainers();

  // S4-1: Rollback omitting successorPolicy at phase "created" refuses with zero changes!
  const noSuccessorCfg = join(f1.root, "rollback-no-successor.json");
  await f1.writeCliConfig({ successorPolicy: undefined }, noSuccessorCfg);
  const rbNoSucc = await runOperatorCli(noSuccessorCfg, "rollback");
  assert.notEqual(rbNoSucc.exitCode, 0);
  assert.match(rbNoSucc.stderr, /web2_upgrade_rollback_successor_policy_required/);
  assert.deepEqual(await snapshotDirs(), beforeFiles);
  assert.deepEqual(await snapshotContainers(), beforeDocker);

  // S4-2: Rollback with successorPolicy refuses BEFORE writing rolling_back with ZERO changes!
  const rbS4 = await runOperatorCli(f1.cliConfigPath, "rollback");
  assert.notEqual(rbS4.exitCode, 0);
  assert.match(rbS4.stderr, /web2_upgrade_rollback_successor_already_started/);
  assert.deepEqual(await snapshotDirs(), beforeFiles);
  assert.deepEqual(await snapshotContainers(), beforeDocker);
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(journalPath)).phase, "created");

  // Prepare runtime-only mode-0600 session cookie file + known audio byte range SHA-256!
  const audioRange0To1023Sha256 = hash(f1.audioBytes.subarray(0, 1024));
  const sessionCookieFile = join(f1.root, "runtime-session-cookie.txt");
  await writeFile(sessionCookieFile, f1.sessionCookie + "\n", { mode: 0o600 });

  // Verify embedded raw session cookie in CLI config is strictly refused!
  const badEmbeddedCfg = join(f1.root, "bad-embedded-cookie.json");
  const rawCfg = JSON.parse(await readFile(f1.cliConfigPath, "utf8")) as Record<string, unknown>;
  await writeFile(
    badEmbeddedCfg,
    JSON.stringify({ ...rawCfg, readback: { expectedPostId: f1.postId, sessionCookie: f1.sessionCookie } }) + "\n",
    { mode: 0o600 },
  );
  const badCookieRun = await runOperatorCli(badEmbeddedCfg, "upgrade");
  assert.notEqual(badCookieRun.exitCode, 0);
  assert.match(badCookieRun.stderr, /web2_upgrade_embedded_session_secret_refused/);

  // Exact forward recovery with audio digest + private session/profile continuity checks!
  const strictReadbackCfg = join(f1.root, "strict-readback.json");
  await f1.writeCliConfig(
    {
      readback: {
        expectedPostId: f1.postId,
        expectedPostAudioRange: "bytes=0-1023",
        expectedPostAudioRangeSha256: audioRange0To1023Sha256,
        sessionCookieFile,
        expectedSessionAuthorId: f1.gen1Session.authorId,
        expectedProfileDisplayName: f1.gen1Profile.profile.displayName,
        timeoutMs: 30_000,
      },
    },
    strictReadbackCfg,
  );
  const s4Forward = await runOperatorCli(strictReadbackCfg, "upgrade");
  assert.equal(s4Forward.exitCode, 0, s4Forward.stderr);
  const s4Outcome = JSON.parse(s4Forward.stdout.trim()) as Web2StatePreservingUpgradeOutcome;
  assert.equal(s4Outcome.generation, 2);

  // Confirm ZERO session secrets appear in CLI output or any persisted receipt!
  const cookieToken = f1.sessionCookie.split("=")[1]!;
  assert(cookieToken.length > 8);
  assert(!s4Forward.stdout.includes(cookieToken));
  for (const receiptFile of [
    join(f1.dirs.plan, "web2-upgrade-completed.json"),
    join(f1.dirs.plan, "web2-upgrade.json"),
    join(f1.dirs.readiness, "web2-initialize-receipt.json"),
  ]) {
    const content = await readFile(receiptFile, "utf8");
    assert(!content.includes(cookieToken), `session secret leaked into ${receiptFile}`);
  }

  // Part B: Offline completed replay & --action status WITHOUT remote RPC or managed key agent!
  // Simulate a lost reply with lingering journal + staged file from cleanup tail, STOP the
  // managed key agent, and point rpcTransportUrl at an unreachable port!
  await writeFile(
    journalPath,
    JSON.stringify({ ...journalBefore, phase: "completed", upgradeDigest: s4Outcome.upgradeDigest }) + "\n",
    { mode: 0o600 },
  );
  await writeFile(join(f1.dirs.plan, "web2-upgrade-staged.json"), "{}\n", { mode: 0o600 });
  await f1.keyServer.close();

  const offlineCfg = join(f1.root, "offline-replay.json");
  await f1.writeCliConfig(
    {
      rpcTransportUrl: "http://127.0.0.1:1/unreachable-offline-rpc",
      readback: {
        expectedPostId: f1.postId,
        expectedPostAudioRange: "bytes=0-1023",
        expectedPostAudioRangeSha256: audioRange0To1023Sha256,
        sessionCookieFile,
        expectedSessionAuthorId: f1.gen1Session.authorId,
        expectedProfileDisplayName: f1.gen1Profile.profile.displayName,
        timeoutMs: 30_000,
      },
    },
    offlineCfg,
  );
  const countsBeforeOffline = structuredClone((await f1.docker.readState()).counts);

  // Offline --action status works with ZERO mutations, ZERO key agent, ZERO RPC!
  const statusRun = await runOperatorCli(offlineCfg, "status");
  assert.equal(statusRun.exitCode, 0, statusRun.stderr);
  const statusBody = JSON.parse(statusRun.stdout.trim()) as Web2UpgradeOfflineStatus;
  assert.equal(statusBody.offline, true);
  assert.equal(statusBody.state, "completed");
  assert.equal(statusBody.forwardOnlyBoundaryCrossed, true);
  assert.deepEqual(statusBody.completedOutcome, s4Outcome);
  assert(!statusRun.stdout.includes(cookieToken));

  // Offline --action upgrade recovers the exact outcome, cleans up lingering tail files,
  // and executes ZERO container mutations and ZERO remote/key-agent calls!
  const offlineReplay = await runOperatorCli(offlineCfg, "upgrade");
  assert.equal(offlineReplay.exitCode, 0, offlineReplay.stderr);
  assert.deepEqual(JSON.parse(offlineReplay.stdout.trim()), s4Outcome);
  assert.deepEqual((await f1.docker.readState()).counts, countsBeforeOffline);
  await assert.rejects(() => lstat(journalPath));
  await assert.rejects(() => lstat(join(f1.dirs.plan, "web2-upgrade-staged.json")));

  // Part C: Release tooling helper deriveWeb2SuccessorInputs derives valid successor inputs!
  const derived = deriveWeb2SuccessorInputs({
    sourceHead: f1.gen2Bootstrap.body.sourceHead,
    sourceTree: f1.gen2Bootstrap.body.sourceTree,
    installedReleaseRoot: f1.gen2Bootstrap.body.root,
    imageId: f1.gen2Bootstrap.body.imageId,
    builtArtifacts: {
      files: f1.gen2Bootstrap.body.files,
      sourceHashes: f1.gen2Bootstrap.body.sourceHashes,
      execution: f1.gen2Bootstrap.body.execution,
    },
    priorPolicy: f1.priorPolicy.body,
    originalPlan: f1.gen1OriginalPlanBody,
    successorContainers: f1.successorPolicy.body.target.containers.map((c) => ({
      key: c.key,
      name: c.name,
      configurationDigest: c.configurationDigest,
      argv: c.argv,
    })),
    mirrors: [QUALIFIED_MIRROR_CID],
    issuedAt: f1.successorPolicy.body.issuedAt,
    expiresAt: f1.successorPolicy.body.expiresAt,
  });
  assert.equal(derived.successorBootstrapBody.artifactDigest, f1.gen2Bootstrap.body.artifactDigest);
  assert.equal(derived.successorBootstrapBody.sourceDigest, f1.gen2Bootstrap.body.sourceDigest);
  assert.equal(derived.successorPolicyBody.generation, 2);
  assert.equal(
    derived.successorPolicyBody.graph.schemaPath,
    join(f1.gen2Bootstrap.body.root, "workerd.capnp"),
  );
  assert.equal(derived.targetDigest, web2TargetDigest(f1.successorPolicy.body.target, f1.ingress, f1.dirs.runtime));
  assert.equal(derived.unsignedControllerCommitment.generation, 2);
  assert.equal(derived.unsignedControllerCommitment.targetDigest, derived.targetDigest);
  assert.equal(derived.controllerCommitmentTypedData.primaryType, "InstallationPlan");

});

test("S4 zero-effect rollback leaves forward retry viable", async (t) => {
  // Part D: Distinguish zero-effect rollback (rollbackEffectsApplied=false -> forward retry viable)
  // from partially applied rollback (rollbackEffectsApplied=true -> forward retry refused, rollback completes).
  const f2 = await createDisposableInstallationFixture(t);
  const f2St = await f2.docker.readState();
  f2St.injectRefusalNoEffect = "start";
  await f2.docker.writeState(f2St);
  const f2JournalPath = join(f2.dirs.plan, "web2-upgrade-journal.json");
  const f2Journal = (await assertInjectedDockerFailureReached({
    label: "s4-partD-f2-start-refusal",
    result: await runOperatorCli(f2.cliConfigPath, "upgrade"),
    docker: f2.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: f2JournalPath,
    expectedJournalPhase: "starting",
  }))!;

  // Set journal to rolling_back with rollbackEffectsApplied=false (crash/race before any rollback effect).
  await writeFile(
    f2JournalPath,
    JSON.stringify({
      ...f2Journal,
      phase: "rolling_back",
      rollbackFromPhase: "created",
      rollbackEffectsApplied: false,
    }) + "\n",
    { mode: 0o600 },
  );
  const f2Status = JSON.parse((await runOperatorCli(f2.cliConfigPath, "status")).stdout.trim()) as Web2UpgradeOfflineStatus;
  assert.equal(f2Status.state, "rolling_back");
  assert.equal(f2Status.rollbackEffectsApplied, false);

  // Forward retry clears zero-effect rollback and completes cleanly!
  const f2Forward = await runOperatorCli(f2.cliConfigPath, "upgrade");
  assert.equal(f2Forward.exitCode, 0, f2Forward.stderr);
  assert.equal((JSON.parse(f2Forward.stdout.trim()) as Web2StatePreservingUpgradeOutcome).generation, 2);

});

test("S4 partial rollback requires rollback completion before forward retry", async (t) => {
  // Now prove partially applied rollback (rollbackEffectsApplied=true) STILL blocks forward retry
  // and lets rollback retry finish restoring gen-1!
  const f3 = await createDisposableInstallationFixture(t);
  const f3St = await f3.docker.readState();
  f3St.injectRefusalNoEffect = "start";
  await f3.docker.writeState(f3St);
  const f3JournalPath = join(f3.dirs.plan, "web2-upgrade-journal.json");
  const f3Journal = (await assertInjectedDockerFailureReached({
    label: "s4-partD-f3-start-refusal",
    result: await runOperatorCli(f3.cliConfigPath, "upgrade"),
    docker: f3.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: f3JournalPath,
    expectedJournalPhase: "starting",
  }))!;
  await writeFile(
    f3JournalPath,
    JSON.stringify({
      ...f3Journal,
      phase: "rolling_back",
      rollbackFromPhase: "created",
      rollbackEffectsApplied: true,
    }) + "\n",
    { mode: 0o600 },
  );
  const f3ForwardRefused = await runOperatorCli(f3.cliConfigPath, "upgrade");
  assert.notEqual(f3ForwardRefused.exitCode, 0);
  assert.match(f3ForwardRefused.stderr, /web2_upgrade_rollback_in_progress/);

  const f3RollbackFinish = await runOperatorCli(f3.cliConfigPath, "rollback");
  assert.equal(f3RollbackFinish.exitCode, 0, f3RollbackFinish.stderr);
  assert.equal((JSON.parse(f3RollbackFinish.stdout.trim()) as { restoredGeneration: number }).restoredGeneration, 1);
  assert.equal(
    (await f3.docker.readState()).containers[0]?.Name,
    "/" + f3.priorPolicy.body.target.containers[0]!.name,
  );
  assert.equal((await f3.docker.readState()).containers[0]?.State.Running, true);

});

/** Generation two is signed for an updated Docker client. The old one is still installed. */
async function rotatedInstallation(t: TestContext) {
  const updatedFrom = (installed: Buffer) => Buffer.concat([installed, Buffer.from("// security update\n")]);
  const f = await createDisposableInstallationFixture(t, { rotatedDocker: (installed) => hash(updatedFrom(installed)) });
  const program = f.docker.docker, installed = await readFile(program), updated = updatedFrom(installed);
  const { dockerBinaryTransition, ...bare } = f.successorPolicy.body.target;
  assert(dockerBinaryTransition);
  return {
    f, program, installed, updated, dockerBinaryTransition, bare,
    unreviewed: Buffer.concat([updated, Buffer.from("// not reviewed\n")]),
    journalPath: join(f.dirs.plan, "web2-upgrade-journal.json"),
    /** Every command that changes Docker, each container, and the signed control files. */
    evidence: async () => {
      const { counts, containers } = await f.docker.readState();
      return { counts, containers, plan: await hashTree(f.dirs.plan), admission: await hashTree(f.dirs.admission),
        maintenance: await hashTree(f.dirs.maintenance) };
    },
  };
}

test("a reviewed Docker client replaces the installed one, and only the signed bytes ever run", async (t) => {
  const { f, program, installed, updated, unreviewed, dockerBinaryTransition, bare, journalPath } = await rotatedInstallation(t);
  const refused = async (label: string, expectedErrorId: string, config = f.cliConfigPath) => {
    const before = await f.docker.readState();
    await assertCliRefusal({ label, result: await runOperatorCli(config, "upgrade"),
      expectedErrorId, journalPath, expectedJournalPhase: null });
    const after = await f.docker.readState();
    assert.deepEqual([after.counts, after.containers], [before.counts, before.containers], label);
  };

  // The old client, and any third one, are refused before anything stops.
  await refused("old client", "web2_upgrade_docker_binary_not_rotated");
  await writeFile(program, unreviewed);
  await refused("unreviewed client", "web2_upgrade_docker_binary_not_rotated");
  await writeFile(program, updated);

  // A valid issuer signature does not replace the transition, or widen it.
  for (const [target, code] of [
    [bare, "web2_docker_binary_changed_without_transition"],
    [{ ...bare, dockerBinaryTransition: { ...dockerBinaryTransition, priorSha256: "0".repeat(64) } },
      "web2_docker_binary_transition_invalid"],
    [{ ...bare, dockerBinaryTransition: { ...dockerBinaryTransition, releaseArtifactDigest: "0x" + "0".repeat(64) } },
      "web2_docker_binary_transition_invalid"],
    [{ ...bare, dockerBinaryTransition, cwd: f.dirs.plan }, "web2_docker_binary_transition_invalid"],
  ] as const) {
    const successorPolicy = signRecord({ ...f.successorPolicy.body, target }, f.trust, f.signingKey);
    await refused(code, code, await f.writeCliConfig({ successorPolicy }, join(f.root, "tampered.json")));
  }

  // The update restarted the Docker daemon, which ended generation one. Its own
  // service refuses the new client, so the upgrade starts it for the baseline.
  await execFileAsync(program, ["container", "stop", f.gen1ContainerId]);
  const state = await f.docker.readState(), before = state.counts;
  await f.docker.writeState({ ...state, injectLostReply: "create" });
  await assertInjectedDockerFailureReached({
    label: "rotated create", result: await runOperatorCli(f.cliConfigPath, "upgrade"), docker: f.docker,
    injectedField: "injectLostReply", journalPath, expectedJournalPhase: "creating",
  });
  assert.equal((await f.docker.readState()).counts.start, before.start + 1);

  // Rollback needs the old client. Its refusal leaves the journal as it was.
  const journal = await readFile(journalPath, "utf8");
  await assertCliRefusal({ label: "rollback with the new client", result: await runOperatorCli(f.cliConfigPath, "rollback"),
    expectedErrorId: "web2_upgrade_rollback_prior_docker_binary_required", journalPath, expectedJournalPhase: "creating" });
  assert.equal(await readFile(journalPath, "utf8"), journal);
  await writeFile(program, installed);
  const back = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.equal(back.exitCode, 0, back.stderr);
  const restored = (await f.docker.readState()).containers;
  assert.deepEqual(restored.map((c) => [c.Name, c.State.Running]), [["/" + f.priorPolicy.body.target.containers[0]!.name, true]]);

  // With the reviewed client back in place the same signed operation completes.
  await writeFile(program, updated);
  const done = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(done.exitCode, 0, done.stderr);
  const receipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(join(f.dirs.plan, "web2-upgrade-completed.json"));
  assert.equal(receipt.targetDigest, web2TargetDigest(f.successorPolicy.body.target, f.ingress, f.dirs.runtime));
  assert.deepEqual((await f.docker.readState()).containers.map((c) => c.State.Running), [true]);
});

test("restore needs the old Docker client and its abort needs the new one", async (t) => {
  const { f, program, installed, updated, unreviewed, bare, journalPath, evidence } = await rotatedInstallation(t);
  const restoreJournalPath = join(f.dirs.plan, "web2-restore-journal.json");
  type Action = Parameters<typeof runOperatorCli>[1];
  const refused = async (label: string, action: Action, client: Buffer, expectedErrorId: string, config = f.cliConfigPath) => {
    await writeFile(program, client);
    const before = await evidence();
    await assertCliRefusal({ label, result: await runOperatorCli(config, action), expectedErrorId, journalPath, expectedJournalPhase: null });
    assert.deepEqual(await evidence(), before, label);
  };
  const running = async () => (await f.docker.readState()).containers.map((c) => [c.Name, c.State.Running]);
  const generation = (policy: typeof f.priorPolicy, up: boolean) => [["/" + policy.body.target.containers[0]!.name, up]];
  await writeFile(program, updated);
  const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);

  // The new generation keeps serving under its own client while restore refuses.
  await refused("restore, current client", "restore-backup", updated, "web2_restore_prior_docker_binary_required");
  await refused("restore, unreviewed client", "restore-backup", unreviewed, "web2_restore_prior_docker_binary_required");
  await refused("abort, old client", "abort-restore-pre-swap", installed, "web2_restore_abort_successor_docker_binary_required");
  // The right client does not excuse a signed policy without the transition.
  const unexplained = await f.writeCliConfig({
    successorPolicy: signRecord({ ...f.successorPolicy.body, target: bare }, f.trust, f.signingKey),
  }, join(f.root, "unexplained.json"));
  for (const [action, client] of [["restore-backup", installed], ["abort-restore-pre-swap", updated]] as const)
    await refused(action + " without the transition", action, client, "web2_docker_binary_changed_without_transition", unexplained);
  assert.deepEqual(await running(), generation(f.successorPolicy, true));

  // Interrupt a real restore at its stop. A lost reply would not do: restore
  // goes on when the container did stop. So Docker refuses, and the new
  // generation then ends by itself.
  await writeFile(program, installed);
  await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "stop" });
  await assertInjectedDockerFailureReached({
    label: "restore stop", result: await runOperatorCli(f.cliConfigPath, "restore-backup"), docker: f.docker,
    injectedField: "injectRefusalNoEffect", journalPath, expectedJournalPhase: null,
  });
  assert.equal((await readPrivateJSON<{ phase: string }>(restoreJournalPath)).phase, "stopping_successor");
  await execFileAsync(program, ["container", "stop", (await f.docker.readState()).containers[0]!.Id]);
  await refused("interrupted restore, new client", "restore-backup", updated, "web2_restore_prior_docker_binary_required");
  for (const client of [installed, unreviewed])
    await refused("interrupted abort", "abort-restore-pre-swap", client, "web2_restore_abort_successor_docker_binary_required");
  assert.deepEqual(await running(), generation(f.successorPolicy, false));

  // Each command completes with its own client, from the same records.
  await writeFile(program, updated);
  const aborted = await runOperatorCli(f.cliConfigPath, "abort-restore-pre-swap");
  assert.equal(aborted.exitCode, 0, aborted.stderr);
  assert.deepEqual(await running(), generation(f.successorPolicy, true));
  await assert.rejects(lstat(restoreJournalPath), { code: "ENOENT" });
  await waitForUpstreamReady(f.upstreamPort, f.upstreamCa, f.upstreamServerName, f.originHost, 60_000);
  await writeFile(program, installed);
  const restored = await runOperatorCli(f.cliConfigPath, "restore-backup");
  assert.equal(restored.exitCode, 0, restored.stderr);
  assert.deepEqual(await running(), generation(f.priorPolicy, true));
});

test("an upgrade that is never ready says whether its container ended, is still starting or answered wrongly", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const receiptPath = join(f.dirs.readiness, "web2-initialize-receipt.json");
  const { containerScript } = await f.docker.readState();
  const program = async (name: string, source: string) => {
    const path = join(f.root, name);
    await writeFile(path, source, { mode: 0o600 });
    await f.docker.writeState({ ...await f.docker.readState(), containerScript: path });
  };
  const refused = async (label: string, expectedErrorId: string, state: RegExp, timeoutMs = 1_500) => {
    const config = await f.writeCliConfig({ readback: { expectedPostId: f.postId, timeoutMs } },
      join(f.root, "never-ready-" + timeoutMs + ".json"));
    const result = await runOperatorCli(config, "upgrade");
    await assertCliRefusal({ label, result, expectedErrorId, journalPath, expectedJournalPhase: "starting" });
    assert.match(result.stderr, state, label);
  };

  // It has to outlive the start itself, which refuses a container that ends at
  // once with required_service_not_running, and then end inside the wait.
  await program("ends.mjs", "setTimeout(() => process.exit(7), 8_000);\n");
  await refused("ended", "web2_upgrade_container_stopped", /containers: '\S+ exited, exit code 1'/, 15_000);
  // The next attempt starts it again. Generation 1 left its own receipt or none.
  await program("waits.mjs", "setInterval(() => {}, 1_000);\n");
  await refused("starting", "web2_upgrade_initialize_receipt_missing", /containers: '\S+ running'/);
  await writeFile(receiptPath, JSON.stringify({ generation: 2 }), { mode: 0o600 });
  await refused("wrong receipt", "web2_upgrade_initialize_receipt_mismatch", /containers: '\S+ running'/);

  // Nothing was lost: with the real program the same upgrade finishes.
  await rm(receiptPath);
  const waiting = (await f.docker.readState()).containers[0]!;
  await execFileAsync(f.docker.docker, ["container", "stop", waiting.Id]);
  await f.docker.writeState({ ...await f.docker.readState(), containerScript });
  const done = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(done.exitCode, 0, done.stderr);
});

test("a stopped predecessor starts only under a signed Docker change, after the journal records it", async (t) => {
  const { f, program, installed, updated, unreviewed, bare, dockerBinaryTransition, journalPath, evidence } = await rotatedInstallation(t);
  await execFileAsync(program, ["container", "stop", f.gen1ContainerId]);
  const stopped = await evidence();
  const readback = { expectedPostId: f.postId, timeoutMs: 5_000 };

  // The signed change does not start it with the old client, and there is
  // nothing to roll back with either one.
  await assertCliRefusal({ label: "old client", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    expectedErrorId: "web2_upgrade_docker_binary_not_rotated", journalPath, expectedJournalPhase: null });
  for (const client of [updated, installed]) {
    await writeFile(program, client);
    await assertCliRefusal({ label: "rollback", result: await runOperatorCli(f.cliConfigPath, "rollback"),
      expectedErrorId: "web2_upgrade_journal_missing", journalPath, expectedJournalPhase: null });
  }
  assert.deepEqual(await evidence(), stopped);

  // An ordinary upgrade leaves a stopped predecessor to its own service.
  const target = { ...bare, dockerSha256: dockerBinaryTransition.priorSha256 };
  const { artifactDigest, sourceDigest } = f.gen2Bootstrap.body;
  const ordinary = await f.writeCliConfig({
    readback, successorPolicy: signRecord({ ...f.successorPolicy.body, target }, f.trust, f.signingKey),
    controllerApproval: await f.signControllerApproval(2, artifactDigest as Hex, sourceDigest as Hex,
      web2TargetDigest(target, f.ingress, f.dirs.runtime)),
  }, join(f.root, "ordinary.json"));
  const unavailable = /^(ECONNREFUSED|web2_upgrade_baseline_capture_failed)$/;
  await assertCliRefusal({ label: "no transition", result: await runOperatorCli(ordinary, "upgrade"),
    expectedErrorId: unavailable, journalPath, expectedJournalPhase: null });
  assert.deepEqual(await evidence(), stopped);
  // Without a signed change, the command check refuses the other client.
  await writeFile(program, updated);
  const swapped = await runOperatorCli(ordinary, "upgrade");
  assert.notEqual(swapped.exitCode, 0);
  for (const digest of [hash(updated), dockerBinaryTransition.priorSha256]) assert(swapped.stderr.includes(digest), swapped.stderr);
  assert.deepEqual(await evidence(), stopped);

  // A signed change starts the existing container. It never creates one.
  await writeFile(program, updated);
  const state = await f.docker.readState();
  await f.docker.writeState({ ...state, containers: [] });
  await assertCliRefusal({ label: "missing predecessor",
    result: await runOperatorCli(await f.writeCliConfig({ readback }, join(f.root, "missing.json")), "upgrade"),
    expectedErrorId: unavailable, journalPath, expectedJournalPhase: null });
  assert.deepEqual((await f.docker.readState()).containers, []);

  // Another operation's guard forbids the start. The refusal leaves the guard
  // as it is and writes no journal, whose rollback would remove it.
  await f.docker.writeState(state);
  const guardPath = join(f.dirs.maintenance, "maintenance-guard.json");
  const guard = JSON.stringify({ schema: "pirate.maintenance-guard/1", installationId: f.installationId,
    operationId: "unrelated-operation" }) + "\n";
  await writeFile(guardPath, guard, { mode: 0o600, flag: "wx" });
  const guarded = await evidence();
  await assertCliRefusal({ label: "unrelated guard", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    expectedErrorId: "deployment_in_maintenance_reconcile_original_operation", journalPath, expectedJournalPhase: null });
  assert.deepEqual(await evidence(), guarded);
  assert.equal(await readFile(guardPath, "utf8"), guard);
  await rm(guardPath);

  // The start fails here, and the journal is already on disk.
  await f.docker.writeState({ ...state, injectStartFailure: true });
  await assertInjectedDockerFailureReached({
    label: "failed start", result: await runOperatorCli(f.cliConfigPath, "upgrade"), docker: f.docker,
    injectedField: "injectStartFailure", journalPath, expectedJournalPhase: "starting_predecessor",
  });
  assert.deepEqual((await evidence()).containers, stopped.containers);
  await assert.rejects(assertNoInProgressWeb2Upgrade(f.dirs.plan), /web2_upgrade_in_progress_control_service_refused/);

  const starts = async () => (await f.docker.readState()).counts.start - stopped.counts.start;
  const refused = async (phase: Web2UpgradeJournal["phase"], action: "upgrade" | "rollback", client: Buffer, expectedErrorId: string) => {
    await writeFile(program, client);
    const before = await evidence();
    await assertCliRefusal({ label: action + " at " + phase, result: await runOperatorCli(f.cliConfigPath, action),
      expectedErrorId, journalPath, expectedJournalPhase: phase });
    assert.deepEqual(await evidence(), before);
  };
  // Neither command accepts a client that its signed policy does not name.
  const refuseSwaps = async (phase: Web2UpgradeJournal["phase"]) => {
    for (const client of [installed, unreviewed]) await refused(phase, "upgrade", client, "web2_upgrade_docker_binary_not_rotated");
    for (const client of [updated, unreviewed]) await refused(phase, "rollback", client, "web2_upgrade_rollback_prior_docker_binary_required");
  };
  // Rollback with the old client restores the same, untouched container.
  const rollBack = async () => {
    await writeFile(program, installed);
    const back = await runOperatorCli(f.cliConfigPath, "rollback");
    assert.equal(back.exitCode, 0, back.stderr);
    await assert.rejects(lstat(journalPath), { code: "ENOENT" });
    const { containers, counts } = await f.docker.readState();
    assert.deepEqual(containers.map((c) => [c.Id, c.State.Running]), [[f.gen1ContainerId, true]]);
    assert.deepEqual([counts.create, counts.rm], [stopped.counts.create, stopped.counts.rm]);
    await waitForUpstreamReady(f.upstreamPort, f.upstreamCa, f.upstreamServerName, f.originHost, 60_000);
  };
  await refuseSwaps("starting_predecessor");
  assert.equal(await starts(), 0);
  await rollBack();
  assert.equal(await starts(), 1);

  // Again, from an update that stopped it to just before the cutover.
  await execFileAsync(program, ["container", "stop", f.gen1ContainerId]);
  await writeFile(program, updated);
  await f.docker.writeState({ ...await f.docker.readState(), injectStartFailure: true });
  await assertInjectedDockerFailureReached({
    label: "second failed start", result: await runOperatorCli(f.cliConfigPath, "upgrade"), docker: f.docker,
    injectedField: "injectStartFailure", journalPath, expectedJournalPhase: "starting_predecessor",
  });
  await f.docker.writeState({ ...await f.docker.readState(), injectLostReply: "stop" });
  await assertInjectedDockerFailureReached({
    label: "retry", result: await runOperatorCli(f.cliConfigPath, "upgrade"), docker: f.docker,
    injectedField: "injectLostReply", journalPath, expectedJournalPhase: "stopping",
  });
  assert.equal(await starts(), 2);
  await refuseSwaps("stopping");
  await rollBack();
  assert.equal(await starts(), 3);
});

test("rollback refuses a started successor whichever Docker client is installed", async (t) => {
  const { f, program, installed, updated, unreviewed, journalPath, evidence } = await rotatedInstallation(t);
  await writeFile(program, updated);
  await f.docker.writeState({ ...await f.docker.readState(), injectLostReply: "create" });
  await assertInjectedDockerFailureReached({
    label: "create", result: await runOperatorCli(f.cliConfigPath, "upgrade"), docker: f.docker,
    injectedField: "injectLostReply", journalPath, expectedJournalPhase: "creating",
  });
  // The signed client starts the signed runtime, outside the upgrade.
  const id = (await f.docker.readState()).containers[0]!.Id;
  await execFileAsync(program, ["container", "start", id]);
  await waitForUpstreamReady(f.upstreamPort, f.upstreamCa, f.upstreamServerName, f.originHost, 60_000);
  const refused = async (label: string, client: Buffer, expectedErrorId: string) => {
    await writeFile(program, client);
    const before = await evidence();
    await assertCliRefusal({ label, result: await runOperatorCli(f.cliConfigPath, "rollback"),
      expectedErrorId, journalPath, expectedJournalPhase: "creating" });
    assert.deepEqual(await evidence(), before, label);
  };
  for (const client of [updated, installed])
    await refused("initialized successor", client, "web2_upgrade_rollback_past_start_boundary");

  // Without the receipt, the container itself still shows that it started.
  await rm(join(f.dirs.readiness, "web2-initialize-receipt.json"));
  for (const client of [updated, unreviewed])
    await refused("wrong client", client, "web2_upgrade_rollback_prior_docker_binary_required");
  await refused("running successor", installed, "web2_upgrade_rollback_successor_already_started");
  assert.deepEqual((await f.docker.readState()).containers.map((c) => [c.Id, c.State.Running]), [[id, true]]);

  // Forward recovery is still open with the signed client.
  await writeFile(program, updated);
  await execFileAsync(program, ["container", "stop", id]);
  const done = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.deepEqual((await f.docker.readState()).containers.map((c) => [c.Id, c.State.Running]), [[id, true]]);
});

test("S4 a start racing rollback prevents removal but allows forward recovery", async (t) => {
  // Part E: S4 racing start BETWEEN pre-write read-only inspect and removeUnstartedOrStoppedForRollback!
  // Rollback sees Status="created" on pre-write inspect, writes rolling_back(rollbackEffectsApplied=false),
  // then a racing start flips gen-2 to StartedAt!=empty before removal. Rollback must refuse with ZERO
  // container removals, revert web2-upgrade-journal.json back to "created", and leave exact forward recovery viable!
  const f4 = await setupRaceFixture(t);
  const f4JournalPath = join(f4.dirs.plan, "web2-upgrade-journal.json");
  const f4Before = await readPrivateJSON<Web2UpgradeJournal>(f4JournalPath);
  await writeFile(f4JournalPath, JSON.stringify({ ...f4Before, phase: "created" }) + "\n", { mode: 0o600 });
  const f4St = await f4.docker.readState();
  const f4RmBefore = f4St.counts.rm;
  f4St.injectRaceStartAfterNextInspect = f4.successorPolicy.body.target.containers[0]!.name;
  await f4.docker.writeState(f4St);

  const racedRollback = await runOperatorCli(f4.cliConfigPath, "rollback");
  assert.notEqual(racedRollback.exitCode, 0);
  assert.match(racedRollback.stderr, /web2_upgrade_rollback_successor_already_started/);
  assert.equal((await f4.docker.readState()).counts.rm, f4RmBefore);
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(f4JournalPath)).phase, "created");

  const racedForward = await runOperatorCli(f4.cliConfigPath, "upgrade");
  assert.equal(racedForward.exitCode, 0, racedForward.stderr);
  assert.equal((JSON.parse(racedForward.stdout.trim()) as Web2StatePreservingUpgradeOutcome).generation, 2);

});

test("S4 a lost create reply and externally started successor preserve data on recovery", async (t) => {
  // Part F (L2): lost create reply (journal at "creating", no resource evidence),
  // then verified signed successor starts outside the upgrade, initializes D1, stops,
  // and receipt is removed. Rollback must refuse with ZERO file/container changes,
  // and exact forward retry must recover without manual cleanup and serve HTTPS!
  const f5 = await createDisposableInstallationFixture(t);
  const f5St = await f5.docker.readState();
  f5St.injectLostReply = "create";
  await f5.docker.writeState(f5St);
  const f5JournalPath = join(f5.dirs.plan, "web2-upgrade-journal.json");
  await assertInjectedDockerFailureReached({
    label: "s4-partF-f5-lost-create",
    result: await runOperatorCli(f5.cliConfigPath, "upgrade"),
    docker: f5.docker,
    injectedField: "injectLostReply",
    journalPath: f5JournalPath,
    expectedJournalPhase: "creating",
  });
  const f5Gen2Id = (await f5.docker.readState()).containers[0]!.Id;
  await execFileAsync(f5.docker.docker, ["container", "start", f5Gen2Id]);
  await waitForUpstreamReady(f5.upstreamPort, f5.upstreamCa, f5.upstreamServerName, f5.originHost, 60_000);
  await execFileAsync(f5.docker.docker, ["container", "stop", "--time", "30", f5Gen2Id]);
  await rm(join(f5.dirs.readiness, "web2-initialize-receipt.json"), { force: true });

  const f5SnapDirs = async () => ({
    plan: await hashTree(f5.dirs.plan),
    admission: await hashTree(f5.dirs.admission),
    maintenance: await hashTree(f5.dirs.maintenance),
    resources: await hashTree(f5.dirs.resources),
    database: await hashTree(f5.dirs.database),
    objects: await hashTree(f5.dirs.objects),
    readiness: await hashTree(f5.dirs.readiness),
  });
  const f5SnapDocker = async () => {
    const st = await f5.docker.readState();
    return {
      counts: structuredClone(st.counts),
      containers: st.containers.map((c) => ({
        Id: c.Id,
        Name: c.Name,
        Status: c.State.Status,
        Running: c.State.Running,
        Pid: c.State.Pid,
        StartedAt: c.State.StartedAt,
      })),
    };
  };
  const f5BeforeFiles = await f5SnapDirs();
  const f5BeforeDocker = await f5SnapDocker();
  const f5Rb = await runOperatorCli(f5.cliConfigPath, "rollback");
  assert.notEqual(f5Rb.exitCode, 0);
  assert.match(f5Rb.stderr, /web2_upgrade_rollback_successor_already_started/);
  assert.deepEqual(await f5SnapDirs(), f5BeforeFiles);
  assert.deepEqual(await f5SnapDocker(), f5BeforeDocker);
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(f5JournalPath)).phase, "creating");

  const f5Forward = await runOperatorCli(f5.cliConfigPath, "upgrade");
  assert.equal(f5Forward.exitCode, 0, f5Forward.stderr);
  const f5Outcome = JSON.parse(f5Forward.stdout.trim()) as Web2StatePreservingUpgradeOutcome;
  assert.equal(f5Outcome.generation, 2);
  const f5Receipt = await readPrivateJSON<{ upgradeDigest: string; generation: number }>(
    join(f5.dirs.readiness, "web2-initialize-receipt.json"),
  );
  assert.equal(f5Receipt.upgradeDigest, f5Outcome.upgradeDigest);
  assert.equal(f5Receipt.generation, 2);
  await assert.rejects(() => lstat(f5JournalPath));
  await assert.rejects(() => lstat(join(f5.dirs.maintenance, "maintenance-guard.json")));
  assert(await lstat(join(f5.dirs.plan, "web2-upgrade-completed.json")));
  const f5ReadyClient = await httpsCall({
    port: f5.upstreamPort,
    ca: f5.upstreamCa,
    serverName: f5.upstreamServerName,
    host: f5.originHost,
    path: "/.well-known/pirate-client.json",
  });
  assert.equal(f5ReadyClient.status, 200);
  assert.deepEqual(
    (JSON.parse(f5ReadyClient.body.toString("utf8")) as { mirrors: string[] }).mirrors,
    [QUALIFIED_MIRROR_CID],
  );
});

async function setupRaceFixture(t: TestContext) {
  const f = await createDisposableInstallationFixture(t);
  const st = await f.docker.readState();
  st.injectRefusalNoEffect = "start";
  await f.docker.writeState(st);
  await assertInjectedDockerFailureReached({
    label: "setupRaceFixture-start-refusal",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: join(f.dirs.plan, "web2-upgrade-journal.json"),
    expectedJournalPhase: "starting",
  });
  return f;
}
