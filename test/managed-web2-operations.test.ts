import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import { privateKeyToAccount } from "viem/accounts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import {
  managedWeb2ServicesPackage,
  writeManagedWeb2ServicesPackage,
} from "../harness/managed-package.ts";
import {
  executeManagedWeb2Deploy,
  loadManagedWeb2Package,
  provisionManagedWeb2Journals,
  recoverManagedWeb2Deployment,
  validateManagedWeb2Plan,
  verifyManagedWeb2DeploymentReadback,
  verifyManagedWeb2ProvisionedReadiness,
  verifyManagedWeb2PublishingReady,
  type ManagedWeb2DeploymentReadback,
  type ManagedWeb2PlanSummary,
} from "../harness/managed-web2-operations.ts";
import {
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
  runAlchemyD1Migrations,
} from "./fixtures/alchemy-d1-migrations.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";

const execFileAsync = promisify(execFile);

async function runCli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["harness/managed-web2-cli.ts", ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function validPlanFor(prefix: string): ManagedWeb2PlanSummary {
  return {
    stack: prefix,
    resources: [
      { id: "Database", type: "Cloudflare.D1.Database", name: `${prefix}-db`, action: "create" },
      {
        id: "Media",
        type: "Cloudflare.R2.Bucket",
        name: `${prefix}-media`,
        action: "create",
        publicAccess: false,
      },
      { id: "Jobs", type: "Cloudflare.Queues.Queue", name: `${prefix}-jobs`, action: "create" },
      { id: "App", type: "Cloudflare.Worker", name: prefix, action: "create" },
      { id: "Consumer", type: "Cloudflare.Queues.Consumer", name: prefix, action: "create" },
      {
        id: "RecognitionDatabase",
        type: "Cloudflare.D1.Database",
        name: `${prefix}-recognition-db`,
        action: "create",
      },
      {
        id: "RecognitionJobs",
        type: "Cloudflare.Queues.Queue",
        name: `${prefix}-recognition-jobs`,
        action: "create",
      },
      {
        id: "RecognitionApp",
        type: "Cloudflare.Worker",
        name: `${prefix}-recognition`,
        action: "create",
      },
      {
        id: "RecognitionConsumer",
        type: "Cloudflare.Queues.Consumer",
        name: `${prefix}-recognition`,
        action: "create",
      },
    ],
  };
}

function validReadbackFor(
  prefix: string,
  publishingBundleSha256: `0x${string}`,
  recognitionBundleSha256: `0x${string}`,
  publishingMigrations: readonly string[],
): ManagedWeb2DeploymentReadback {
  return {
    publishingWorker: {
      name: prefix,
      versionId: "ver-pub-001",
      bundleSha256: publishingBundleSha256,
      bindings: ["DB", "MEDIA", "JOBS"],
    },
    recognitionWorker: {
      name: `${prefix}-recognition`,
      versionId: "ver-rec-001",
      bundleSha256: recognitionBundleSha256,
      bindings: ["DB", "ADMISSION_DB", "JOBS"],
    },
    publishingDatabase: {
      id: "d1-pub-001",
      name: `${prefix}-db`,
      migrationsApplied: [
        ...publishingMigrations,
        LAUNCH1_ADMISSION_MIGRATION_NAME,
        LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
      ],
    },
    recognitionDatabase: {
      id: "d1-rec-001",
      name: `${prefix}-recognition-db`,
      migrationsApplied: [LAUNCH1_RECOGNITION_MIGRATION_NAME, "0002_recognition_operations.sql"],
    },
    mediaBucket: {
      name: `${prefix}-media`,
      publicAccess: false,
    },
  };
}

test("managed Web2 operations: plan validation, truthful deploy recovery, combined D1 provisioning, and 3-stage health on real Workers", async t => {
  const fixture = await managedServicesFixture({ deferredOriginal: true });
  const workDir = await mkdtemp(join(tmpdir(), "pirate-managed-ops-"));
  let runtime: Miniflare | undefined;
  let brokenRecognitionRuntime: Miniflare | undefined;
  try {
    const { publishing, recognition, trust } = fixture.packageInputs();
    const prefix = "pirate-stage-ops-test";
    const planId = hashText("managed-web2-operations-integration-plan");
    const deps = await ownedManagedPackageDependencies();
    const pkg = await managedWeb2ServicesPackage(
      {
        prefix,
        planId,
        publishing,
        recognition,
        trust,
        admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
        admissionWindowRotationMigrationName:
          LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
        recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
      },
      deps,
    );
    const packageDir = await writeManagedWeb2ServicesPackage(
      join(workDir, "pkg"),
      pkg,
    );
    const stateDir = join(workDir, "state");

    // 1. Package loading verifies profileHash and trust signatures.
    const loaded = await loadManagedWeb2Package(packageDir, pkg.profileHash);
    assert.equal(loaded.profileHash, pkg.profileHash);
    assert.equal(loaded.profile.prefix, prefix);
    await assert.rejects(
      () => loadManagedWeb2Package(packageDir, hashText("wrong-profile-hash")),
      (err: unknown) =>
        err instanceof CommunityError && err.code === "managed_web2_package_changed",
    );

    // 2. Plan validation rejects incomplete plans, destructive/unknown actions, wrong stack, and missing/true R2 publicAccess.
    const plan = validPlanFor(prefix);
    const validatedPlan = validateManagedWeb2Plan(loaded, plan);
    assert.equal(validatedPlan.resourceCount, 9);
    assert.equal(validatedPlan.mediaPublicAccessFalse, true);

    assert.throws(
      () => validateManagedWeb2Plan(loaded, { ...plan, stack: "wrong-stack" }),
      (err: unknown) => err instanceof CommunityError && err.code === "managed_web2_plan_stack_mismatch",
    );
    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: plan.resources.map((r) => (r.id === "App" ? { ...r, action: "delete" } : r)),
        }),
      (err: unknown) => err instanceof CommunityError && err.code === "managed_web2_plan_destructive",
    );
    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: plan.resources.map((r) =>
            r.id === "App" ? ({ ...r, action: "destroy" } as unknown as (typeof plan.resources)[number]) : r,
          ),
        }),
      (err: unknown) => err instanceof CommunityError && err.code === "managed_web2_plan_destructive",
    );
    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: [...plan.resources, plan.resources[0]!],
        }),
      (err: unknown) => err instanceof CommunityError && err.code === "managed_web2_plan_incomplete",
    );

    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: plan.resources.filter((r) => r.id !== "RecognitionDatabase"),
        }),
      (err: unknown) =>
        err instanceof CommunityError && err.code === "managed_web2_plan_incomplete",
    );
    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: plan.resources.map((r) =>
            r.id === "Database" ? { ...r, action: "replace" } : r,
          ),
        }),
      (err: unknown) =>
        err instanceof CommunityError && err.code === "managed_web2_plan_destructive",
    );
    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: plan.resources.map((r) =>
            r.id === "Media"
              ? { id: r.id, type: r.type, name: r.name, action: r.action }
              : r,
          ),
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_media_privacy_unverified",
    );
    assert.throws(
      () =>
        validateManagedWeb2Plan(loaded, {
          ...plan,
          resources: plan.resources.map((r) =>
            r.id === "Media" ? { ...r, publicAccess: true } : r,
          ),
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_media_privacy_unverified",
    );

    // 3. Deploy intent durability: post-deploy failure MUST report liveDeployExecuted: true
    // and refuse blind second dispatch until readback-only recovery settles it.
    let deployCalls = 0;
    const readback = validReadbackFor(
      prefix,
      loaded.profile.bundles[0]!.sha256,
      loaded.profile.bundles[1]!.sha256,
      loaded.profile.migrations,
    );

    const interrupted = await executeManagedWeb2Deploy({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      stateDir,
      plan,
      dispatchDeploy: async () => {
        deployCalls++;
        return { stackUrl: publishing.origin };
      },
      readbackDeployment: async () => {
        throw new Error("simulated_post_deploy_readback_timeout");
      },
    });
    assert.equal(deployCalls, 1);
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.liveDeployExecuted, true);
    assert.equal(interrupted.recoveryRequired, true);
    assert.equal(interrupted.phase, "dispatched");
    const dispatched = JSON.parse(await readFile(join(stateDir, "deploy-intent.json"), "utf8"));

    // Blind retry MUST refuse without invoking dispatchDeploy again.
    await assert.rejects(
      () =>
        executeManagedWeb2Deploy({
          packageDir,
          expectedProfileHash: pkg.profileHash,
          stateDir,
          plan,
          dispatchDeploy: async () => {
            deployCalls++;
            return { stackUrl: publishing.origin };
          },
          readbackDeployment: async () => readback,
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_deploy_recovery_required",
    );
    assert.equal(deployCalls, 1);

    // Readback-only recovery refuses mismatched bundle or absent R2 publicAccess.
    assert.throws(
      () =>
        verifyManagedWeb2DeploymentReadback(loaded, {
          ...readback,
          mediaBucket: { name: `${prefix}-media` },
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_media_privacy_unverified",
    );
    await assert.rejects(
      () =>
        recoverManagedWeb2Deployment({
          packageDir,
          expectedProfileHash: pkg.profileHash,
          stateDir,
          readbackDeployment: async () => ({
            ...readback,
            publishingWorker: {
              ...readback.publishingWorker,
              bundleSha256: hashText("wrong-bundle"),
            },
          }),
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_deployment_readback_mismatch",
    );

    // Readback-only recovery succeeds with exact readback and emits DeploymentVerifiedReceipt,
    // and repeating recovery preserves recoveredFromInterruptedDeploy: true.
    const recovered = await recoverManagedWeb2Deployment({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      stateDir,
      readbackDeployment: async () => readback,
    });
    assert.equal(recovered.schema, "pirate.managed-web2-deployment-verified/1");
    assert.equal(recovered.profileHash, pkg.profileHash);
    assert.equal(recovered.recoveredFromInterruptedDeploy, true);
    assert.equal(deployCalls, 1);
    const recoveredAgain = await recoverManagedWeb2Deployment({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      stateDir,
      readbackDeployment: async () => readback,
    });
    assert.equal(recoveredAgain.recoveredFromInterruptedDeploy, true);

    // Dispatch failure itself must also record liveDeployExecuted: true and sanitized errorCode.
    const failDispatchDir = join(workDir, "state-fail-dispatch");
    const dispatchFailed = await executeManagedWeb2Deploy({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      plan,
      stateDir: failDispatchDir,
      dispatchDeploy: async () => {
        throw new Error("secret_token_should_not_persist_in_intent");
      },
      readbackDeployment: async () => readback,
    });
    assert.equal(dispatchFailed.ok, false);
    assert.equal(dispatchFailed.liveDeployExecuted, true);
    assert.equal(dispatchFailed.phase, "dispatching");
    assert.equal(dispatchFailed.errorCode, "managed_web2_external_error");
    const savedFailIntent = await readFile(join(failDispatchDir, "deploy-intent.json"), "utf8");
    assert.equal(savedFailIntent.includes("secret_token"), false);

    // Clean first-try deploy succeeds in a fresh stateDir.
    const cleanStateDir = join(workDir, "state-clean");
    const cleanDeploy = await executeManagedWeb2Deploy({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      plan,
      stateDir: cleanStateDir,
      dispatchDeploy: async () => {},
      readbackDeployment: async () => readback,
    });
    assert.equal(cleanDeploy.ok, true);
    assert.equal(cleanDeploy.receipt?.recoveredFromInterruptedDeploy, false);

    const verified = JSON.parse(await readFile(join(stateDir, "deploy-intent.json"), "utf8"));
    const journal = async (intent?: unknown, receipt?: unknown) => {
      const dir = await mkdtemp(join(workDir, "interrupted-"));
      const save = (file: string, value: unknown) => writeFile(join(dir, file), canonical(value) + "\n", { mode: 0o600 });
      if (intent !== undefined) await save("deploy-intent.json", intent);
      if (receipt !== undefined) await save("deployment-verified.json", receipt);
      return { packageDir, stateDir: dir, expectedProfileHash: pkg.profileHash, readbackDeployment: async () => readback };
    };
    await t.test("recovery preserves the first durable receipt across the final intent write", async () => {
      const input = await journal(dispatched, recovered);
      const path = join(input.stateDir, "deployment-verified.json"), original = await lstat(path);
      const drift = { ...readback, publishingDatabase: { ...readback.publishingDatabase, id: "replacement" } };
      await assert.rejects(recoverManagedWeb2Deployment({ ...input, readbackDeployment: async () => drift }));
      assert.deepEqual(await recoverManagedWeb2Deployment(input), recovered);
      assert.deepEqual(await recoverManagedWeb2Deployment(input), recovered);
      assert.equal((await lstat(path)).ino, original.ino);
      assert.equal(JSON.parse(await readFile(join(input.stateDir, "deploy-intent.json"), "utf8")).phase, "verified");
      const clean = await journal(dispatched, cleanDeploy.receipt);
      const saved = join(clean.stateDir, "deployment-verified.json"), bytes = await readFile(saved);
      assert.deepEqual(await recoverManagedWeb2Deployment(clean), cleanDeploy.receipt);
      assert.deepEqual(await recoverManagedWeb2Deployment(clean), cleanDeploy.receipt);
      assert.deepEqual(await readFile(saved), bytes);
    });
    await t.test("ambiguous deployment evidence cannot authorize a new effect or repair", async () => {
      for (const name of ["services-initialized", "publishing-ready"]) {
        const input = await journal();
        await writeFile(join(input.stateDir, name + ".json"), "{}", { mode: 0o600 });
        let calls = 0;
        await assert.rejects(executeManagedWeb2Deploy({ ...input, plan, dispatchDeploy: async () => calls++ }));
        assert.equal(calls, 0);
      }
      for (const input of [
        await journal(null), await journal({ ...dispatched, phase: "unknown" }),
        await journal(undefined, recovered), await journal(verified),
        await journal(dispatched, { ...recovered, planDigest: hashText("another plan") }),
        await journal(dispatched, null),
      ]) {
        let calls = 0;
        const dispatchDeploy = async () => { calls++; };
        await assert.rejects(executeManagedWeb2Deploy({ ...input, plan, dispatchDeploy }));
        assert.equal(calls, 0);
        await assert.rejects(recoverManagedWeb2Deployment(input));
      }
    });
    await t.test("either legacy lock holds standalone operations without reclamation", async () => {
      for (const [name, bytes] of [
        ["install-lock.json", JSON.stringify({ pid: 1, action: "recover", commitment: hashText("old") })],
        ["deploy-intent.lock", "1\n"], ["install-lock.json", ""], ["deploy-intent.lock", "alias"],
      ]) {
        const input = await journal(dispatched);
        const path = join(input.stateDir, name);
        if (bytes === "alias") await symlink("absent", path);
        else await writeFile(path, bytes, { mode: 0o600 });
        const original = await lstat(path);
        await assert.rejects(recoverManagedWeb2Deployment(input), /managed_deploy_locked/);
        assert.equal((await lstat(path)).ino, original.ino);
        if (bytes !== "alias") assert.equal(await readFile(path, "utf8"), bytes);
      }
    });

    // CLI subprocess tests: verify-package, validate-plan, recover-readback, and negative guards.
    const cliVerify = await runCli(["verify-package", "--package-dir", packageDir, "--profile-hash", pkg.profileHash]);
    assert.equal(cliVerify.code, 0, cliVerify.stderr);
    assert.equal(JSON.parse(cliVerify.stdout).profileHash, pkg.profileHash);

    const planFile = join(workDir, "plan.json");
    const readbackFile = join(workDir, "readback.json");
    await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
    await writeFile(readbackFile, JSON.stringify(readback), { mode: 0o600 });
    const cliPlan = await runCli([
      "validate-plan",
      "--package-dir",
      packageDir,
      "--profile-hash",
      pkg.profileHash,
      "--plan-file",
      planFile,
    ]);
    assert.equal(cliPlan.code, 0, cliPlan.stderr);
    assert.equal(JSON.parse(cliPlan.stdout).resourceCount, 9);

    const cliRecover = await runCli([
      "recover-readback",
      "--package-dir",
      packageDir,
      "--profile-hash",
      pkg.profileHash,
      "--state-dir",
      failDispatchDir,
      "--readback-file",
      readbackFile,
    ]);
    assert.equal(cliRecover.code, 0, cliRecover.stderr);
    assert.equal(JSON.parse(cliRecover.stdout).receipt.recoveredFromInterruptedDeploy, true);

    const badCustody = await runCli([
      "verify-scoped-health",
      "--package-dir",
      packageDir,
      "--profile-hash",
      pkg.profileHash,
      "--community-id",
      fixture.registration.scope.communityId,
      "--grant-sha256",
      fixture.registration.grant.sha256,
      "--pin-custody",
      "managd",
    ]);
    assert.equal(badCustody.code, 1);
    assert.equal(JSON.parse(badCustody.stderr).error, "invalid_pin_custody");

    const extraPositional = await runCli(["verify-package", "extra-arg", "--package-dir", packageDir]);
    assert.equal(extraPositional.code, 1);
    assert.equal(JSON.parse(extraPositional.stderr).error, "managed_web2_cli_command_required");

    const badJsonFile = join(workDir, "bad.json");
    await writeFile(badJsonFile, "NOT_JSON_SENSITIVE_MARKER", { mode: 0o600 });
    const badJsonCli = await runCli([
      "validate-plan",
      "--package-dir",
      packageDir,
      "--profile-hash",
      pkg.profileHash,
      "--plan-file",
      badJsonFile,
    ]);
    assert.equal(badJsonCli.code, 1);
    assert.equal(badJsonCli.stderr.includes("SENSITIVE_MARKER"), false);
    assert.equal(JSON.parse(badJsonCli.stderr).error, "managed_web2_cli_invalid_json");

    // 4. Mount the actual packaged Worker bundles in Miniflare with fresh migrated D1 databases.
    const pubScript = await readFile(join(packageDir, "worker/worker.mjs"), "utf8");
    const recScript = await readFile(join(packageDir, "worker/recognition.mjs"), "utf8");
    const serviceProfileHash = hashText("managed-web2-ops-service-profile");
    const moderationSignerKey = `0x${"41".repeat(32)}` as const;
    const recognitionSignerKey = `0x${"73".repeat(32)}` as const;
    assert.equal(
      privateKeyToAccount(recognitionSignerKey).address.toLowerCase(),
      recognition.body.profile.signer,
    );

    const outbound = async (request: {
      url: string;
      method: string;
      headers: Iterable<[string, string]>;
      arrayBuffer(): Promise<ArrayBuffer>;
    }) => {
      const url = new URL(request.url);
      if (url.origin === new URL(fixture.chain.deployment.rpcUrl).origin) {
        const res = await fetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          ...(!["GET", "HEAD"].includes(request.method)
            ? { body: await request.arrayBuffer() }
            : {}),
          redirect: "manual",
        });
        return new MiniflareResponse(
          [204, 205, 304].includes(res.status) ? null : await res.arrayBuffer(),
          {
            status: res.status,
            statusText: res.statusText,
            headers: Object.fromEntries(res.headers),
          },
        );
      }
      return new MiniflareResponse(null, { status: 404 });
    };

    const pubEnv = {
      MANAGED_PUBLISHING_PROFILE: "managed-web2",
      MANAGED_CONFIGURATION_DIGEST: loaded.profile.configurationDelivery.publishing,
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
      SERVICE_ORIGIN: publishing.origin,
      SERVICE_PROFILE_HASH: serviceProfileHash,
      PAIRINGS_JSON: "[]",
      DIRECTORY_PROFILES_JSON: "[]",
      SERVICE_BUDGET_PERIOD: "managed-fixture",
      SERVICE_REQUEST_CAP: "8",
      ACRCLOUD_HOST: "identify-eu-west-1.acrcloud.com",
      ACRCLOUD_ACCESS_KEY: "explicit-fixture-key",
      ACRCLOUD_ACCESS_SECRET: "explicit-fixture-secret",
      MODERATION_SIGNER_PRIVATE_KEY: moderationSignerKey,
    };
    const recEnv = {
      MANAGED_CONFIGURATION_DIGEST: loaded.profile.configurationDelivery.recognition,
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
      RECOGNITION_SIGNER_PRIVATE_KEY: recognitionSignerKey,
      ACRCLOUD_HOST: "identify-eu-west-1.acrcloud.com",
      ACRCLOUD_ACCESS_KEY: "explicit-fixture-key",
      ACRCLOUD_ACCESS_SECRET: "explicit-fixture-secret",
      ACRCLOUD_CATALOG_TOKEN: "explicit-outside-provider-fixture-token",
    };

    runtime = new Miniflare({
      d1Persist: join(workDir, "d1"),
      workers: [
        {
          name: "managed",
          modules: true,
          script: pubScript,
          compatibilityDate: "2026-08-06",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: { DB: "managed-db" },
          r2Buckets: ["MEDIA"],
          queueProducers: { JOBS: "managed" },
          bindings: pubEnv,
          outboundService: outbound,
        },
        {
          name: "recognition",
          modules: true,
          script: recScript,
          compatibilityDate: "2026-08-06",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: { DB: "recognition-db", ADMISSION_DB: "managed-db" },
          queueProducers: { JOBS: "recognition" },
          bindings: recEnv,
          outboundService: outbound,
        },
      ],
    });

    const pubDb = await runtime.getD1Database("DB", "managed");
    const recDb = await runtime.getD1Database("DB", "recognition");
    await runAlchemyD1Migrations(pubDb, join(packageDir, "migrations"));
    await runAlchemyD1Migrations(recDb, join(packageDir, "recognition-migrations"));

    const dispatch = async (request: Request): Promise<Response> => {
      const target =
        new URL(request.url).origin === recognition.body.profile.origin
          ? "recognition"
          : "managed";
      const worker = await runtime!.getWorker(target);
      const res = await worker.fetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        redirect: "manual",
        ...(!["GET", "HEAD"].includes(request.method)
          ? { body: await request.arrayBuffer() }
          : {}),
      });
      return new Response(
        [204, 205, 304].includes(res.status) ? null : await res.arrayBuffer(),
        {
          status: res.status,
          statusText: res.statusText,
          headers: Object.fromEntries(res.headers),
        },
      );
    };

    // Before D1 provisioning, Stage 2 readiness MUST fail (503 installation unqualified).
    await assert.rejects(
      () =>
        verifyManagedWeb2ProvisionedReadiness({
          loaded,
          publishingDb: pubDb,
          recognitionDb: recDb,
          transport: dispatch,
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_publishing_not_provisioned",
    );

    // Provisioning MUST refuse when soleWriterVerified is false.
    await assert.rejects(
      () =>
        provisionManagedWeb2Journals({
          packageDir,
          expectedProfileHash: pkg.profileHash,
          stateDir,
          publishingDb: pubDb,
          recognitionDb: recDb,
          soleWriterVerified: false,
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_recognition_sole_writer_unverified",
    );

    // Provision BOTH D1 journals directly from the authenticated package artifact.
    const initialized = await provisionManagedWeb2Journals({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      stateDir,
      publishingDb: pubDb,
      recognitionDb: recDb,
      soleWriterVerified: true,
    });
    assert.equal(initialized.schema, "pirate.managed-web2-services-initialized/1");
    assert.equal(initialized.publishingOrigin, publishing.origin);
    assert.equal(initialized.recognitionNamespace, recognition.body.profile.namespace);
    assert.equal(initialized.registrationCount, 1);

    // Repeat provisioning is idempotent and preserves rows without error.
    const initializedAgain = await provisionManagedWeb2Journals({
      packageDir,
      expectedProfileHash: pkg.profileHash,
      stateDir,
      publishingDb: pubDb,
      recognitionDb: recDb,
      soleWriterVerified: true,
    });
    assert.equal(initializedAgain.profileHash, initialized.profileHash);

    // Stage 2 readiness PASSES on provisioned, unattached Workers:
    // publishing returns 403 managed_scoped_health_required; recognition returns 404.
    const stage2 = await verifyManagedWeb2ProvisionedReadiness({
      loaded,
      publishingDb: pubDb,
      recognitionDb: recDb,
      transport: dispatch,
    });
    assert.equal(stage2.publishingUnscopedStatus, 403);
    assert.equal(stage2.publishingUnscopedError, "managed_scoped_health_required");
    assert.equal(stage2.recognitionProbeStatus, 404);
    assert.equal(stage2.recognitionProbeError, "not_found");
    assert.equal(stage2.journalsVerified, true);

    // Generic HTML/empty 404 from recognition origin MUST fail Stage 2 (cannot spoof provisioned Worker).
    await assert.rejects(
      () =>
        verifyManagedWeb2ProvisionedReadiness({
          loaded,
          publishingDb: pubDb,
          recognitionDb: recDb,
          transport: async (req) => {
            if (new URL(req.url).origin === recognition.body.profile.origin) {
              return new Response("<html>404 Not Found</html>", { status: 404 });
            }
            return dispatch(req);
          },
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_recognition_unhealthy",
    );

    // Misconfigured recognition Worker (returns 503 recognition_configuration_unavailable) MUST fail Stage 2.
    brokenRecognitionRuntime = new Miniflare({
      d1Persist: join(workDir, "d1-broken"),
      workers: [
        {
          name: "recognition",
          modules: true,
          script: recScript,
          compatibilityDate: "2026-08-06",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: { DB: "recognition-db", ADMISSION_DB: "managed-db" },
          queueProducers: { JOBS: "recognition" },
          bindings: {
            ...recEnv,
            RECOGNITION_SIGNER_PRIVATE_KEY: `0x${"99".repeat(32)}`,
          },
          outboundService: outbound,
        },
      ],
    });
    await assert.rejects(
      () =>
        verifyManagedWeb2ProvisionedReadiness({
          loaded,
          publishingDb: pubDb,
          recognitionDb: recDb,
          transport: async (req) => {
            if (new URL(req.url).origin === recognition.body.profile.origin) {
              const worker = await brokenRecognitionRuntime!.getWorker("recognition");
              const res = await worker.fetch(req.url, { method: req.method });
              return new Response(await res.arrayBuffer(), {
                status: res.status,
                headers: Object.fromEntries(res.headers),
              });
            }
            return dispatch(req);
          },
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_recognition_unhealthy",
    );

    // Before grant attachment, Stage 3 scoped health MUST fail closed (403).
    await assert.rejects(
      () =>
        verifyManagedWeb2PublishingReady({
          loaded,
          stateDir,
          expectedServiceProfileHash: serviceProfileHash,
          communityId: fixture.registration.scope.communityId,
          grantSha256: fixture.registration.grant.sha256,
          expectedSelectionDigest: fixture.selection.selectionDigest,
          expectedAdmissionReference: fixture.registration.admissionReference,
          pinCustody: "community",
          transport: dispatch,
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_scoped_health_failed",
    );

    // Perform Wizard-owned grant prepare + attach against the real publishing Worker.
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${fixture.credential}`,
      "x-pirate-installation": fixture.registration.scope.hostInstallationId,
      "x-pirate-admission": fixture.registration.admissionReference,
    };
    const prepRes = await dispatch(
      new Request(`${publishing.origin}/v1/managed-publishing/prepare`, {
        method: "POST",
        headers: authHeaders,
        body: canonical({ scope: fixture.registration.scope }),
      }),
    );
    assert.equal(prepRes.status, 200);
    const attachRes = await dispatch(
      new Request(`${publishing.origin}/v1/managed-publishing/attach`, {
        method: "POST",
        headers: authHeaders,
        body: canonical({ selectionDigest: fixture.selection.selectionDigest }),
      }),
    );
    assert.equal(attachRes.status, 200);

    // Stage 3 scoped health PASSES with community pin custody and writes PublishingReadyReceipt.
    const stage3 = await verifyManagedWeb2PublishingReady({
      loaded,
      stateDir,
      expectedServiceProfileHash: serviceProfileHash,
      communityId: fixture.registration.scope.communityId,
      grantSha256: fixture.registration.grant.sha256,
      expectedSelectionDigest: fixture.selection.selectionDigest,
      expectedAdmissionReference: fixture.registration.admissionReference,
      pinCustody: "community",
      transport: dispatch,
    });
    assert.equal(stage3.schema, "pirate.managed-web2-publishing-ready/1");
    assert.equal(stage3.profileHash, pkg.profileHash);
    assert.equal(stage3.serviceProfileHash, serviceProfileHash);
    assert.equal(stage3.selectionDigest, fixture.selection.selectionDigest);
    assert.equal(stage3.admissionReference, fixture.registration.admissionReference);
    assert.equal(stage3.releaseConfigured, false);

    // A safe block that is behind or too old is told apart from a broken Worker.
    for (const [error, status, code] of [
      ["managed_canonical_unavailable", 503, "managed_canonical_unavailable"],
      ["managed_registration_not_safe", 503, "managed_registration_not_safe"],
      ["managed_canonical_unavailable", 409, "managed_web2_scoped_health_failed"],
      ["managed_service_unavailable", 503, "managed_web2_scoped_health_failed"],
    ] as const)
      await assert.rejects(verifyManagedWeb2PublishingReady({
        loaded, expectedServiceProfileHash: serviceProfileHash,
        communityId: fixture.registration.scope.communityId,
        grantSha256: fixture.registration.grant.sha256, pinCustody: "community",
        transport: async () => Response.json({ error }, { status }),
      }), { code });

    // Stage 3 fails closed for managed pinCustody without FILEBASE_IPFS_TOKEN and for mismatched profile hash.
    await assert.rejects(
      () =>
        verifyManagedWeb2PublishingReady({
          loaded,
          expectedServiceProfileHash: serviceProfileHash,
          communityId: fixture.registration.scope.communityId,
          grantSha256: fixture.registration.grant.sha256,
          pinCustody: "managed",
          transport: dispatch,
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_scoped_health_failed",
    );
    await assert.rejects(
      () =>
        verifyManagedWeb2PublishingReady({
          loaded,
          expectedServiceProfileHash: hashText("wrong-service-profile"),
          communityId: fixture.registration.scope.communityId,
          grantSha256: fixture.registration.grant.sha256,
          pinCustody: "community",
          transport: dispatch,
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_scoped_health_mismatch",
    );

    // Tampering with on-disk worker bundle MUST fail loadManagedWeb2Package.
    await writeFile(join(packageDir, "worker/worker.mjs"), "// tampered\n", { mode: 0o600 });
    await assert.rejects(
      () => loadManagedWeb2Package(packageDir, pkg.profileHash),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "managed_web2_bundle_digest_mismatch",
    );
  } finally {
    await brokenRecognitionRuntime?.dispose();
    await runtime?.dispose();
    await fixture.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
