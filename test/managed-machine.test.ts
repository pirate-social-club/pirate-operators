import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { cloud } from "../harness/managed-install-cloud.ts";
import type { InstallConfig } from "../harness/managed-install.ts";
import { loadManagedWeb2Package } from "../harness/managed-web2-operations.ts";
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
  // Only the refusals that waiting clears, and a wrong clock, pass under their own names.
  const unsettled = { error: "managed_registration_not_safe" };
  for (const wait of [unsettled, { error: "managed_canonical_unavailable" }, { error: "install_clock_behind_chain" }])
    await assert.rejects(launchManagedMachine(args, { ...ports, dispatch: async () => JSON.stringify(wait) }), sanitized(wait.error));
  for (const other of [{ ...unsettled, detail: "fixture-sensitive" }, { error: "managed_canonical_scope_changed" }])
    await assert.rejects(launchManagedMachine(args, { ...ports, dispatch: async () => JSON.stringify(other) }), unknown);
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

  // Preparing and sealing together needs each of the two approvals, for its own
  // operation. One of them, or one approval used for both, starts nothing.
  const partTarget = (part: string) => hashJson({ ...target, operation: part });
  const both = { INIT: partTarget("init"), SEAL: partTarget("seal") };
  const together = (digests: Record<string, string>, operation = "init-seal", said?: object) => launchManagedMachine({ ...(operation === "init-seal" ? sealArgs : args), operation }, {
    ...ports,
    async login() {
      return { check() {}, async read({ secretName }) {
        const part = /^MANAGED_ACCESS_APPROVAL_(.*)$/.exec(secretName)?.[1];
        return part ? JSON.stringify({ ...grant, targetDigest: digests[part] }) : "fixture-" + secretName;
      } };
    },
    async dispatch(_, env) {
      attempts++;
      assert.equal(env.PIRATE_M4_OPERATION, operation);
      assert.equal(env.PIRATE_M4_TARGET_DIGEST, partTarget(operation));
      return JSON.stringify(said ?? (operation === "init-seal" ? { ...child, action: operation } : { action: operation, commitment }));
    },
  });
  attempts = 0;
  for (const wrong of [{ ...both, INIT: both.SEAL }, { ...both, SEAL: both.INIT },
    { INIT: partTarget("init-seal"), SEAL: partTarget("init-seal") }])
    await assert.rejects(together(wrong), sanitized("machine_approval_required"));
  assert.equal(attempts, 0);
  assert.deepEqual(await together(both), { action: "init-seal", commitment, targetDigest: partTarget("init-seal"), sealDigest });
  await assert.rejects(launchManagedMachine({ ...args, operation: "init-seal" }, ports), sanitized("machine_target_changed"));

  // The same for attach and health.
  attempts = 0;
  const finish = { ATTACH: partTarget("attach"), HEALTH: partTarget("health") };
  for (const wrong of [{ ...finish, ATTACH: finish.HEALTH }, { ...finish, HEALTH: finish.ATTACH }])
    await assert.rejects(together(wrong, "attach-health"), sanitized("machine_approval_required"));
  assert.equal(attempts, 0);
  assert.deepEqual(await together(finish, "attach-health"), { action: "attach-health", commitment, targetDigest: partTarget("attach-health") });
  await assert.rejects(together(finish, "attach-health", unsettled), sanitized(unsettled.error));
});

// Ways the song recovery actions could go wrong, written before them:
// 1. A changing action runs without the reviewed pair, or a reading one takes it.
// 2. The login, secrets or approval come from another site or environment.
// 3. A secret reaches the child's arguments, the output or an error.
// 4. Child text that is not a known field, or an unclear result, is passed on.
// 5. An approval for one action allows another, or a refusal starts a repeat.
// 6. An approval for one song or its evidence allows another.
// 7. The recovery command derives another digest than the launcher and always refuses.
const reservation = hashText("reservation"), evidence = hashText("evidence"), at = 1_700_000_000_000;
const reports = {
  "recognition-inspect": { inspectedAt: at, status: "resolvable", reason: "identification_inconclusive", reservationId: reservation,
    communityId: hashText("community"), evidenceSha256: evidence, operationId: null, lastSentAt: at, answerStatus: 200 },
  "recognition-readback": { inspectedAt: at, status: "adoptable", evidenceSha256: evidence, reservationId: reservation, recordingState: "upload_unknown" },
  "recognition-resolve": { ranAt: at, reservationId: reservation, dispositionSha256: hashText("disposition"), alreadyResolved: false, recordedAt: null },
  "recognition-adopt": { ranAt: at, reservationId: reservation, evidenceSha256: evidence, recordedAt: at, alreadyAdopted: true },
};
type Song = keyof typeof reports;
const approvalName = (operation: string) => "MANAGED_ACCESS_APPROVAL_" + operation.toUpperCase().replace("-", "_");
const pair = (operation: string) => /resolve|adopt/.test(operation) ? { reservation, evidence } : {};

test("song recovery runs as its own process with private credentials and reports only known fields", async t => {
  const f = await managedMachineFixture(t), { accountId } = f.target;
  // The real launcher and its real child start. Only the login, the network and
  // the recovery command are stand-ins, placed beside a copy of the launcher.
  const tree = await realpath(await mkdtemp(join(tmpdir(), "machine-tree-")));
  t.after(() => rm(tree, { recursive: true, force: true }));
  for (const name of await readdir("."))
    if (name !== "harness") await symlink(resolve(name), join(tree, name));
  await cp("harness", join(tree, "harness"), { recursive: true });
  const names = ["CLOUDFLARE_API_TOKEN", "PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"];
  const secrets: Record<string, string> = Object.fromEntries(names.map(name => [name, "fixture-sensitive-" + name]));
  const later = Date.now() + 3_600_000;
  for (const operation of Object.keys(reports)) secrets[approvalName(operation)] = JSON.stringify({ scope: "existing-only", commitment: f.commitment,
    targetDigest: hashJson({ ...f.target, operation, ...pair(operation) }), projectId: f.projectId, cloudTokenId: f.cloudTokenId, validUntilMs: later, ...pair(operation) });
  const log = join(tree, "events.json");
  await writeFile(join(tree, "harness/managed-gate-lifetime.ts"), `
    import { appendFileSync } from "node:fs";
    const secrets = ${JSON.stringify(secrets)};
    const mark = (row: unknown) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(row) + "\\n");
    globalThis.fetch = (async (url: string, options: any) => {
      mark({ url, sent: options.headers.authorization });
      return Response.json({ success: true, errors: [], result: { status: "active", id: ${JSON.stringify(f.cloudTokenId)},
        expires_on: new Date(${later}).toISOString() } });
    }) as typeof fetch;
    export const assertManagedInfisicalLifetime = () => {};
    export const preflightManagedInfisicalGate = async ({ env }: any) => {
      mark({ login: env });
      return { secrets: () => ({ async getSecret(at: any) {
        mark({ read: [at.projectId, at.environment, at.secretPath, at.secretName] });
        return { ...at, secretKey: at.secretName, workspace: at.projectId, secretValue: (secrets as any)[at.secretName] };
      } }) };
    };
  `);
  await writeFile(join(tree, "harness/recognition-recovery-cli.ts"), `
    import { appendFileSync } from "node:fs";
    const operation = process.argv[3], refuse = ${JSON.stringify(join(tree, "refuse"))};
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
    const { existsSync, readFileSync } = await import("node:fs");
    if (existsSync(refuse)) { process.stderr.write(readFileSync(refuse, "utf8")); process.exitCode = 1; }
    else process.stdout.write(JSON.stringify({ action: operation, ...(${JSON.stringify(reports)} as any)[operation] }) + "\\n");
  `);
  async function launch(operation: Song) {
    await rm(log, { force: true });
    const args = ["--action", operation, "--config", f.config, "--commitment", f.commitment, ...Object.entries(pair(operation)).flatMap(([key, value]) => ["--" + key, value])];
    const result = await promisify(execFile)(process.execPath, [join(tree, "harness/managed-machine.ts"), ...args, "--project", f.projectId,
      "--infisical-url", "https://eu.infisical.com", "--infisical-environment", "production"], { cwd: tree, env: {
      INFISICAL_CLIENT_ID: "fixture-client", INFISICAL_CLIENT_SECRET: "fixture-sensitive-login", TMPDIR: tmpdir() } })
      .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), ({ code, stdout, stderr }) => ({ code, stdout, stderr }));
    assert(!(result.stdout + result.stderr).includes("fixture-sensitive"));
    const events = (await readFile(log, "utf8")).trim().split("\n").map(row => JSON.parse(row));
    return { args, result, events };
  }
  for (const operation of Object.keys(reports) as Song[]) {
    const targetDigest = hashJson({ ...f.target, operation, ...pair(operation) }), { args, result, events } = await launch(operation);
    assert.deepEqual({ ...result, stdout: JSON.parse(result.stdout || "null") },
      { code: 0, stderr: "", stdout: { action: operation, commitment: f.commitment, targetDigest, ...reports[operation] } });
    const read = (name: string) => ({ read: [f.projectId, "production", "/services/pirate-machine-test/automation", name] });
    const child = events.pop();
    assert.deepEqual(events, [
      { login: { INFISICAL_AUTH_MODE: "machine", INFISICAL_SITE_URL: "https://eu.infisical.com",
        INFISICAL_CLIENT_ID: "fixture-client", INFISICAL_CLIENT_SECRET: "fixture-sensitive-login" } },
      read(approvalName(operation)), read(names[0]!),
      { url: "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/tokens/verify", sent: "Bearer " + secrets[names[0]!] },
      read(names[1]!), read(names[2]!),
    ]);
    assert.deepEqual(child.args, args);
    const { PIRATE_M4_DEADLINE_MS, ...env } = child.env;
    assert(Number(PIRATE_M4_DEADLINE_MS) > Date.now());
    assert.deepEqual(env, { PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), CLOUDFLARE_ACCOUNT_ID: accountId,
      PIRATE_M4_OPERATION: operation, PIRATE_M4_SCOPE: "existing-only", PIRATE_M4_TARGET_DIGEST: targetDigest,
      PIRATE_M4_TOKEN_ID: f.cloudTokenId, ...Object.fromEntries(names.map(name => [name, secrets[name]])) });
  }
  // A fixed refusal keeps its code. Any other failure text does not leave the launcher.
  for (const [text, code] of [['{"error":"recognition_recovery_evidence_changed"}\n', "recognition_recovery_evidence_changed"],
    ['{"error":"fixture-sensitive"}\n', "machine_outcome_unknown"], ["fixture-sensitive stack", "machine_outcome_unknown"]] as const) {
    await writeFile(join(tree, "refuse"), text);
    const { result, events } = await launch("recognition-resolve");
    assert.deepEqual(result, { code: 1, stdout: "", stderr: JSON.stringify({ error: code }) + "\n" });
    assert.equal(events.filter(row => row.args).length, 1);
  }

  // The same checks without a process, for inputs that must stop before the login.
  let logins = 0, launches = 0, reply: unknown;
  const now = Date.now();
  const ports: MachinePorts = {
    now: () => now,
    async login() { logins++; return { check() {}, async read(where) { return secrets[where.secretName]!; } }; },
    verify: async () => Response.json({ success: true, errors: [], result: { status: "active", id: f.cloudTokenId, expires_on: new Date(later).toISOString() } }),
    async dispatch() { launches++; return typeof reply === "string" ? reply : JSON.stringify(reply); },
  };
  const run = (operation: string, change: object = {}) => launchManagedMachine({ operation, config: f.config, commitment: f.commitment,
    projectId: f.projectId, ...pair(operation), ...change }, ports);
  const refusedBefore: [string, object][] = [
    ["recognition-clear", {}], ["recognition", {}], ["recognition-inspect\n", {}],
    ...["recognition-inspect", "recognition-readback", "health"].flatMap((operation): [string, object][] =>
      [[operation, { reservation }], [operation, { evidence }], [operation, { reservation, evidence }]]),
    ...["recognition-resolve", "recognition-adopt"].flatMap((operation): [string, object][] => [[operation, { reservation: undefined }],
      [operation, { evidence: undefined }], [operation, { evidence: "0x1" }], [operation, { reservation: reservation + "\n" }],
      [operation, { reservation: "--force" }], [operation, { signer: f.signer }]]),
    ["recognition-inspect", { projectId: "other" }], ["recognition-inspect", { projectId: f.projectId + "\n" }],
    ...["http://eu.infisical.com", "https://user:pass@eu.infisical.com", "https://eu.infisical.com/", "https://eu.infisical.com?x=1", ""]
      .map((siteUrl): [string, object] => ["health", { siteUrl }]),
    ...["Production", "prod/other", "prod\n", ""].map((environment): [string, object] => ["health", { environment }]),
  ];
  for (const [operation, change] of refusedBefore)
    await assert.rejects(run(operation, change), /machine_(?:target_changed|existing_operation_required)$/,
      operation + JSON.stringify(change));
  assert.equal(logins, 0);

  const good = { action: "recognition-resolve", ...reports["recognition-resolve"] };
  for (reply of ["fixture-sensitive", { ...good, action: "recognition-adopt" }, { ...good, note: "fixture-sensitive" }, { ...good, constructor: "x" },
    { ...good, reservationId: evidence }, { ...good, dispositionSha256: "fixture-sensitive" }, { ...good, ranAt: undefined },
    { error: "fixture-sensitive" }, { ...good, error: "recognition_recovery_evidence_changed" }]) {
    const before = launches;
    await assert.rejects(run("recognition-resolve"), { code: "machine_outcome_unknown", message: "machine_outcome_unknown" });
    assert.equal(launches, before + 1);
  }
  // An approval recorded for reading does not allow a change.
  secrets[approvalName("recognition-resolve")] = secrets[approvalName("recognition-inspect")]!;
  const before = launches;
  await assert.rejects(run("recognition-resolve"), { code: "machine_approval_required" });
  assert.equal(launches, before);
});

test("one approval covers one reservation with one evidence hash, in the launcher and the recovery command", async t => {
  const f = await managedMachineFixture(t), now = Date.now(), later = now + 3_600_000;
  const others = { reservation: hashText("another reservation"), evidence: hashText("another evidence") };
  const child: { env: Record<string, string>; operation: string }[] = [];
  let grant: object = {}, reads: string[] = [];
  const ports: MachinePorts = {
    now: () => now,
    login: async () => ({ check() {}, async read({ secretName }) {
      reads.push(secretName);
      return secretName.startsWith("MANAGED_ACCESS_APPROVAL_") ? JSON.stringify(grant) : "fixture-" + secretName;
    } }),
    verify: async () => Response.json({ success: true, errors: [], result: { status: "active", id: f.cloudTokenId, expires_on: new Date(later).toISOString() } }),
    async dispatch({ operation, reservation: reservationId }, env) {
      child.push({ env, operation });
      return JSON.stringify({ action: operation, ...reports[operation as Song], reservationId });
    },
  };
  const run = (operation: string, change: object = {}) => launchManagedMachine({ operation, config: f.config, commitment: f.commitment,
    projectId: f.projectId, ...pair(operation), ...change }, ports);
  const base = { scope: "existing-only", commitment: f.commitment, projectId: f.projectId, cloudTokenId: f.cloudTokenId, validUntilMs: later };
  const approve = (operation: string, values: object) => ({ ...base, ...values, targetDigest: hashJson({ ...f.target, operation, ...values }) });
  const config = JSON.parse(await readFile(f.config, "utf8")) as InstallConfig;
  const loaded = await loadManagedWeb2Package(config.packageDir, f.target.profileHash);

  for (const operation of ["recognition-resolve", "recognition-adopt"] as const) {
    const values = { reservation, evidence }, exact = approve(operation, values);
    const refused: [string, object, object][] = [
      ["another reservation", exact, { reservation: others.reservation }],
      ["another evidence", exact, { evidence: others.evidence }],
      ["the pair exchanged", exact, { reservation: evidence, evidence: reservation }],
      ["the earlier form for the whole installation", approve(operation, {}), {}],
      ["the fields without the digest", { ...approve(operation, {}), ...values }, {}],
      ["the digest without the fields", { ...base, targetDigest: exact.targetDigest }, {}],
      ["a named reservation that differs from the digest", { ...exact, reservation: others.reservation }, {}],
      ["a named evidence that differs from the digest", { ...exact, evidence: others.evidence }, {}],
    ];
    for (const [name, record, change] of refused) {
      grant = record;
      reads = [];
      await assert.rejects(run(operation, change), { code: "machine_approval_required" }, name);
      assert.deepEqual(reads, [approvalName(operation)], name);
    }
    assert.equal(child.length, 0);
    grant = exact;
    assert.equal((await run(operation)).targetDigest, exact.targetDigest);

    // The real check in the recovery command accepts this digest only with the same pair.
    const { env } = child.pop()!, saved = { ...process.env }, fetched = globalThis.fetch;
    let requests = 0;
    try {
      Object.assign(process.env, env);
      globalThis.fetch = async () => { requests++; throw Error("stop after the scope check"); };
      assert.throws(() => cloud(config, operation), { code: "install_cloud_scope_changed" });
      for (const action of ["recognition-inspect", "init", "deploy"])
        assert.throws(() => cloud(config, action, values), { code: "install_cloud_scope_changed" });
      const injected = { ...values, operation: "recognition-inspect" };
      assert.throws(() => cloud(config, operation, injected), { code: "invalid_fields" });
      for (const malformed of [{ ...values, reservation: "x" }, { ...values, evidence: evidence + "\n" }])
        assert.throws(() => cloud(config, operation, malformed), { code: "invalid_managed_digest" });
      for (const wrong of [{ ...values, reservation: others.reservation }, { ...values, evidence: others.evidence }])
        await assert.rejects(cloud(config, operation, wrong).inspect(loaded), { code: "install_cloud_scope_changed" });
      assert.equal(requests, 0);
      await assert.rejects(cloud(config, operation, values).inspect(loaded), /stop after the scope check/);
      assert.equal(requests, 1);
    } finally {
      globalThis.fetch = fetched;
      for (const key of Object.keys(env)) if (key in saved) process.env[key] = saved[key]; else delete process.env[key];
    }
  }
  // Reading keeps its earlier digest and form. An added pair is refused.
  grant = approve("recognition-inspect", {});
  assert.equal((await run("recognition-inspect")).targetDigest, hashJson({ ...f.target, operation: "recognition-inspect" }));
  grant = { ...grant, reservation, evidence };
  await assert.rejects(run("recognition-inspect"), { code: "machine_approval_required" });
});
