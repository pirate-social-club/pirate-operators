import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { launchManagedMachine, requireSecretMatch, type MachinePorts } from "../harness/managed-machine.ts";
import { managedMachineFixture } from "./fixtures/managed-machine.ts";

// Failure modes include a changed package or operation, mutable review input,
// login fallback, account substitution, short lifetime, credential exposure
// through errors or child inheritance, and repeated dispatch after lost replies.
test("machine CLI rejects fresh creation before login or opening a config", async () => {
  await assert.rejects(promisify(execFile)(process.execPath,
    ["harness/managed-machine.ts", "--action", "deploy"], { env: {} }),
  (e: any) => e.code === 1 && e.stdout === "" &&
    e.stderr === '{"error":"machine_existing_operation_required"}\n');
});

// Failure modes include a refused machine login shape, a missing project, a
// second project id that disagrees, another secret's record and a hidden value.
test("a secret record must name the exact project, environment, path and key", () => {
  const projectId = "11111111-2222-3333-4444-555555555555";
  const other = "99999999-2222-3333-4444-555555555555";
  const locator = {
    projectId, environment: "staging", secretPath: "/services/pirate-machine-test/automation",
    secretName: "CLOUDFLARE_API_TOKEN", includeImports: false, expandSecretReferences: false,
  } as const;
  const record = {
    secretKey: "CLOUDFLARE_API_TOKEN", environment: "staging",
    secretPath: "/services/pirate-machine-test/automation",
    secretValue: "fixture-sensitive", secretValueHidden: false,
  };
  const observed = { ...record, workspace: projectId };
  const accepted: [string, object][] = [
    ["observed machine login shape", observed],
    ["workspaceId only", { ...record, workspaceId: projectId }],
    ["both equal", { ...observed, workspaceId: projectId }],
  ];
  for (const [name, item] of accepted)
    assert.doesNotThrow(() => requireSecretMatch(item, locator), name);

  const refused: [string, object][] = [
    ["both missing", record],
    ["wrong workspace", { ...record, workspace: other }],
    ["wrong workspaceId", { ...record, workspaceId: other }],
    ["conflict in workspaceId", { ...observed, workspaceId: other }],
    ["conflict in workspace", { ...record, workspaceId: projectId, workspace: other }],
    ["both wrong", { ...record, workspaceId: other, workspace: other }],
    ["null beside a match", { ...observed, workspaceId: null }],
    ["undefined beside a match", { ...observed, workspaceId: undefined }],
    ["wrong name", { ...observed, secretKey: "ACRCLOUD_CATALOG_TOKEN" }],
    ["wrong path", { ...observed, secretPath: "/services/other/automation" }],
    ["wrong environment", { ...observed, environment: "prod" }],
    ["hidden value", { ...observed, secretValueHidden: true }],
  ];
  for (const [name, item] of refused)
    assert.throws(() => requireSecretMatch(item, locator), (error: unknown) =>
      error instanceof CommunityError && error.code === "machine_custody_unavailable" &&
      error.message === "machine_custody_unavailable" && error.cause === undefined, name);
});

test("a reviewed existing deployment binds one bounded machine handoff to its actual package", async t => {
  const { config, commitment, projectId, cloudTokenId, signer, target } = await managedMachineFixture(t);
  const { accountId } = target;
  const operation = "health";
  const targetDigest = hashJson({ ...target, operation });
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
  assert.deepEqual(receipt, { action: operation, commitment, targetDigest });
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
  const sealTarget = hashJson({ ...target, operation: "seal" });
  const sealArgs = { ...args, operation: "seal", signer };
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
    { action: "seal", commitment, targetDigest: sealTarget, sealDigest });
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
