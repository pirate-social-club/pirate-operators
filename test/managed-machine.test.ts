import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { launchManagedMachine, type MachinePorts } from "../harness/managed-machine.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";
import {
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
} from "./fixtures/alchemy-d1-migrations.ts";

// Failure modes include a changed package or operation, mutable review input,
// login fallback, account substitution, short lifetime, credential exposure
// through errors or child inheritance, and repeated dispatch after lost replies.
test("machine CLI rejects fresh creation before login or opening a config", async () => {
  await assert.rejects(promisify(execFile)(process.execPath,
    ["harness/managed-machine.ts", "--action", "deploy"], { env: {} }),
  (e: any) => e.code === 1 && e.stdout === "" &&
    e.stderr === '{"error":"machine_existing_operation_required"}\n');
});

test("a reviewed existing deployment binds one bounded machine handoff to its actual package", async t => {
  const fixture = await managedServicesFixture({ deferredOriginal: true });
  t.after(() => fixture.close());
  const dir = await mkdtemp(join(tmpdir(), "managed-machine-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { publishing, recognition, trust } = fixture.packageInputs();
  const prefix = "pirate-machine-test";
  const pkg = await managedWeb2ServicesPackage({
    prefix, planId: hashText("machine-test"), publishing, recognition, trust,
    admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
    admissionWindowRotationMigrationName: LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
    recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
  }, await ownedManagedPackageDependencies());
  const packageDir = await writeManagedWeb2ServicesPackage(join(dir, "pkg"), pkg);
  const accountId = "a".repeat(32), cloudTokenId = "b".repeat(32);
  const bindingDigest = hashJson(recognition.body.binding);
  const profileHash = pkg.profileHash;
  const config = join(dir, "config.json");
  const input = { accountId, cloudTokenId, bootstrapTokenId: "d".repeat(32), packageDir, profileHash, custody: { bindingDigest } };
  await writeFile(config, JSON.stringify(input), { mode: 0o600 });
  const commitment = hashJson(input);
  const operation = "health";
  const projectId = "12345678-1234-1234-1234-123456789012";
  const targetDigest = hashJson({accountId, prefix, profileHash, packageDir, bindingDigest, operation});
  const sanitized = (code: string) => (error: unknown) =>
    error instanceof CommunityError && error.code === code && error.message === code && error.cause === undefined;
  const args = { operation, projectId, config, commitment };
  const now = Date.now(), deadline = now + 900000;
  const grant = { scope: "existing-only", commitment, targetDigest, projectId, cloudTokenId, validUntilMs: deadline+60000 };
  let review = JSON.stringify(grant), reviewKey = "MANAGED_ACCESS_APPROVAL_HEALTH";
  let activation: string | null = null;
  let identity = cloudTokenId, expiration = deadline + 60000;
  let logins = 0, launches = 0, clock = now;
  const reads: string[] = [];
  const ports: MachinePorts = {
    now: () => clock,
    async login() {
      logins++;
      return {
        check(end) { assert.equal(end, deadline); },
        async read(where) {
          assert.equal(where.environment, "staging");
          assert.equal(where.projectId, projectId);
          assert.equal(where.secretPath, "/services/pirate-machine-test/automation");
          assert.equal(where.includeImports, false);
          assert.equal(where.expandSecretReferences, false);
          reads.push(where.secretName);
          return where.secretName === reviewKey ? review : "fixture-" + where.secretName;
        },
      };
    },
    async verify(url, options) {
      assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/tokens/verify");
      assert.equal(options.redirect, "error");
      assert.equal(options.method, "GET");
      return Response.json({ success: true, errors: [], result: {
        status: "active", id: identity, not_before: activation, expires_on: new Date(expiration).toISOString(),
      }});
    },
    async dispatch(request, env) {
      launches++;
      assert.deepEqual(request, args);
      assert.deepEqual(Object.keys(env).sort(), [
        "ACRCLOUD_CATALOG_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN",
        "PIRATE_M4_DEADLINE_MS", "PIRATE_M4_OPERATION", "PIRATE_M4_SCOPE",
        "PIRATE_M4_TARGET_DIGEST", "PIRATE_M4_TOKEN_ID", "PIRATE_WIZARD_STATE_PASSWORD",
      ]);
      assert.equal(env.PIRATE_M4_TARGET_DIGEST, targetDigest);
      assert.equal(env.PIRATE_M4_DEADLINE_MS, String(deadline));
      assert.equal(env.PIRATE_M4_TOKEN_ID, cloudTokenId);
      assert.equal(env.PIRATE_M4_OPERATION, operation);
      assert.equal(env.PIRATE_M4_SCOPE, "existing-only");
      return JSON.stringify({ action: operation, commitment }) + "\n";
    },
  };
  for (const change of [{operation:"deploy"}, {operation:"seal"}, {signer:config}, {commitment: hashText("changed")}]) {
    await assert.rejects(launchManagedMachine({...args, ...change}, ports));
  }
  assert.equal(logins, 0);
  for (const change of [{targetDigest:hashText("other")}, {scope:"admin"}, {validUntilMs:deadline}]) {
    review = JSON.stringify({...grant, ...change});
    await assert.rejects(launchManagedMachine(args, ports), /machine_approval_required/);
  }
  assert.deepEqual(reads, Array(3).fill("MANAGED_ACCESS_APPROVAL_HEALTH"));
  review = JSON.stringify(grant);
  identity = "c".repeat(32);
  await assert.rejects(launchManagedMachine(args, ports), /machine_account_unverified/);
  identity = cloudTokenId;
  expiration = deadline + 30000;
  await assert.rejects(launchManagedMachine(args, ports), /machine_account_unverified/);
  expiration++;
  activation = new Date(now + 60000).toISOString();
  await assert.rejects(launchManagedMachine(args, ports), sanitized("machine_account_unverified"));
  activation = null;
  assert(!reads.includes("ACRCLOUD_CATALOG_TOKEN"));
  await assert.rejects(launchManagedMachine(args, {...ports, verify: async () => {
    throw Error("fixture-sensitive");
  }}), sanitized("machine_account_unverified"));
  assert.equal(launches, 0);
  await assert.rejects(launchManagedMachine(args, {...ports, login: async () => {
    throw Error("fixture-sensitive");
  }}), sanitized("machine_custody_unavailable"));
  const receipt = await launchManagedMachine(args, ports);
  assert.deepEqual(receipt, { operation, commitment, targetDigest });
  assert.equal(launches, 1);
  await assert.rejects(launchManagedMachine(args, {...ports, dispatch: async () => {
    launches++;
    throw Error("fixture-sensitive");
  }}), sanitized("machine_outcome_unknown"));
  assert.equal(launches, 2);
  await assert.rejects(launchManagedMachine(args, {...ports, verify: async (...a) => {
    clock = deadline;
    return ports.verify(...a);
  }}));
  assert.equal(launches, 2);
  clock = now;
  // A lost or malformed seal receipt must never leak child data or trigger a retry.
  const sealDigest = hashText("sealed fixture packet");
  const sealTarget = hashJson({accountId, prefix, profileHash, packageDir, bindingDigest, operation: "seal"});
  const sealArgs = { ...args, operation: "seal", signer: join(dir, "fixture-signer") };
  await writeFile(sealArgs.signer, "fixture", { mode: 0o600 });
  const unknown = sanitized("machine_outcome_unknown");
  await assert.rejects(launchManagedMachine(args, { ...ports, dispatch: async () =>
    JSON.stringify({ action: "health", commitment, sealDigest }) }), unknown);
  reviewKey = "MANAGED_ACCESS_APPROVAL_SEAL";
  review = JSON.stringify({ ...grant, targetDigest: sealTarget });
  let attempts = 0;
  const seal = (stdout: string) => launchManagedMachine(sealArgs, {
    ...ports, async dispatch(request, env) {
      attempts++;
      assert.deepEqual(request, sealArgs);
      assert.equal(env.PIRATE_M4_OPERATION, "seal");
      assert.equal(env.PIRATE_M4_TARGET_DIGEST, sealTarget);
      return stdout;
    },
  });
  const child = { action: "seal", commitment, sealDigest };
  assert.deepEqual(await seal(JSON.stringify(child) + "\n"),
    { operation: "seal", commitment, targetDigest: sealTarget, sealDigest });
  const invalid = [
    "fixture-sensitive", JSON.stringify({ action: "seal", commitment }),
    JSON.stringify({ ...child, sealDigest: "0x" + "0".repeat(64) }),
    JSON.stringify({ ...child, sealDigest: sealDigest + "\n" }),
    JSON.stringify({ ...child, sealDigest: "fixture-sensitive" }),
    JSON.stringify({ ...child, action: "health" }),
    JSON.stringify({ ...child, commitment: hashText("other") }),
    JSON.stringify({ ...child, extra: "fixture-sensitive" }),
  ];
  for (const reply of invalid) await assert.rejects(seal(reply), unknown);
  assert.equal(attempts, invalid.length + 1);
});
