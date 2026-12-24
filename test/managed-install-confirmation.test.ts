import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { checkCommunity } from "../harness/managed-install-cloud.ts";
import type { InstallConfig } from "../harness/managed-install.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { loadManagedWeb2Package } from "../harness/managed-web2-operations.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

// The real command, package, signatures and chain reads. Only the provider
// replies are simulated. No provider resource can be created.
test("the deploy command accepts an included first registration only when the reviewed config selects it", async t => {
  const root = await mkdtemp(join(tmpdir(), "install-confirmation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await managedServicesFixture({ deferredOriginal: true, typedOwnerAuthorization: true });
  t.after(() => f.close());
  const host = await f.linuxInputs(), prefix = "pirate-confirmation-test";
  const learningRecords = await f.chain.deployLearningResultsV5();
  const inputs = f.packageInputs();
  const pkg = await managedWeb2ServicesPackage({
    ...inputs, prefix, planId: hashText("create stack"),
    publishing: { ...inputs.publishing, privatePracticeTargets: { [f.registration.scope.communityId]: learningRecords } },
    admissionMigrationName: "0005_managed_publishing_admission.sql",
    admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
    recognitionMigrationName: "0001_shared_recognition.sql",
  }, "owned");
  const packageDir = await writeManagedWeb2ServicesPackage(join(root, "pkg"), pkg);
  const accountId = "a".repeat(32), bindingDigest = hashJson(pkg.profile.recognition.body.binding);
  const inventory = {
    schema: "pirate.managed-catalog-custody/1", accountId, installationId: host.installationId,
    profileHash: pkg.profileHash, binding: pkg.profile.recognition.body.binding, writer: prefix + "-recognition",
    httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [], evidenceDigest: hashText("assignment"),
  };
  const spki = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const base = {
    packageDir, profileHash: pkg.profileHash, accountId, bootstrapTokenId: "b".repeat(32), cloudTokenId: "c".repeat(32),
    installationId: host.installationId, registrationDigest: hashJson(host.record.body.registration),
    serviceTrust: host.trust, hostTrust: host.trust, inputsTrust: { keyId: "inputs", spki },
    publisherPolicy: host.record.body.publisherPolicy, planId: "install", planDigest: canonicalDigest({ plan: "install" }),
    draftDigest: hashText("draft"),
    custody: { bindingDigest, writers: [prefix + "-recognition"], inventoryDigest: hashJson(inventory) },
  };
  const provider = join(import.meta.dirname, "fixtures/managed-install-provider.ts");

  async function installation(name: string, extra: object) {
    const stateDir = join(root, name), file = join(root, name + ".json"), log = join(root, name + ".log");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(stateDir, "catalog-custody.json"), JSON.stringify(inventory), { mode: 0o600 });
    const config = { ...base, stateDir, ...extra } as InstallConfig;
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    async function command(action: string, env: Record<string, string> = {}) {
      await writeFile(log, "");
      const args = ["--import", provider, "harness/managed-install-cli.ts", "--action", action, "--config", file,
        ...(action === "intent" ? [] : ["--commitment", hashJson(config)])];
      const result = await promisify(execFile)(process.execPath, args, { timeout: 300_000, env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: tmpdir(), INSTALL_PROVIDER_LOG: log,
        INSTALL_PROVIDER_TOKEN: action === "deploy" ? config.bootstrapTokenId : config.cloudTokenId, ...env,
      } }).catch((error: { code: number | null; stdout: string; stderr: string }) => error);
      const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as [string, string]);
      const code = "code" in result ? result.code : 0;
      return { calls, code, output: code === 0 ? JSON.parse(result.stdout) : undefined,
        error: code === 1 ? JSON.parse(result.stderr.trim().split("\n").at(-1)!).error : undefined };
    }
    const secrets = {
      CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: "fixture-token", PIRATE_WIZARD_STATE_PASSWORD: "x".repeat(32),
      MODERATION_SIGNER_PRIVATE_KEY: `0x${"41".repeat(32)}`, RECOGNITION_SIGNER_PRIVATE_KEY: `0x${"73".repeat(32)}`,
      ACRCLOUD_ACCESS_KEY: "explicit-fixture-key", ACRCLOUD_ACCESS_SECRET: "explicit-fixture-secret",
      ACRCLOUD_CATALOG_TOKEN: "fixture-catalog",
    };
    const deadline = () => String(Date.now() + 600_000);
    return {
      config, command,
      files: async () => (await readdir(stateDir)).sort(),
      deploy: (planDigest: string) => command("deploy", { ...secrets, PIRATE_BOOTSTRAP_TOKEN_ID: config.bootstrapTokenId,
        PIRATE_BOOTSTRAP_PLAN_DIGEST: planDigest, PIRATE_BOOTSTRAP_COMMITMENT: hashJson(config),
        PIRATE_BOOTSTRAP_DEADLINE_MS: deadline() }),
      recover: () => command("recover", { ...secrets, PIRATE_M4_SCOPE: "existing-only", PIRATE_M4_TOKEN_ID: config.cloudTokenId,
        PIRATE_M4_OPERATION: "recover", PIRATE_M4_DEADLINE_MS: deadline(),
        PIRATE_M4_TARGET_DIGEST: hashJson({ accountId, prefix, profileHash: pkg.profileHash, packageDir, bindingDigest, operation: "recover" }) }),
    };
  }

  const registered = (await f.chain.client.getTransactionReceipt({ hash: f.chain.original.transactionHash })).blockNumber;
  const reviewed = ["catalog-custody.json", "installation.json"];
  await f.chain.holdSafe(registered - 1n);

  await t.test("without the option deploy stops before dispatch", async () => {
    const plain = await installation("plain", {});
    const { planDigest } = (await plain.command("intent")).output;
    const { error, calls } = await plain.deploy(planDigest);
    assert.equal(error, "managed_registration_not_safe");
    // The community check runs before the catalog reads.
    assert.deepEqual(calls.map(([kind]) => kind), ["provider"]);
    assert.deepEqual(await plain.files(), reviewed);
  });

  await t.test("an unknown option value is refused before any intent", async () => {
    for (const [i, confirmation] of ["latest", "safe", null, true].entries()) {
      const invalid = await installation("invalid-" + i, { confirmation });
      assert.equal((await invalid.command("intent")).error, "install_confirmation_invalid");
      assert.deepEqual(await invalid.files(), ["catalog-custody.json"]);
    }
  });

  await t.test("with the option deploy and recovery pass the registration check", async () => {
    const included = await installation("included", { confirmation: "included" });
    const { planDigest } = (await included.command("intent")).output;
    const { code, calls } = await included.deploy(planDigest);
    // Preflight consumed all four replies, then the real stack tool made its
    // first request. That request ended the process, so the intent remains.
    assert.deepEqual(calls.map(([kind]) => kind), ["provider", "provider", "provider", "provider", "refused"]);
    assert.equal(code, 70);
    assert.deepEqual(await included.files(), ["catalog-custody.json", "deploy-intent.json", "installation.json"]);
    // Recovery inspects again. It passes the same check, then finds no stack.
    const recovered = await included.recover();
    assert.equal(recovered.calls.filter(([kind]) => kind === "provider").length, 4);
    assert.equal(recovered.error, "install_stack_incomplete");
  });

  await t.test("a later configuration needs safe, except to end setup with exactly approval 4", async () => {
    const loaded = await loadManagedWeb2Package(packageDir, pkg.profileHash);
    await checkCommunity(loaded, "included");
    await assert.rejects(checkCommunity(loaded), { code: "managed_registration_not_safe" });
    let before = await f.chain.rpc("evm_snapshot", []);
    const first = structuredClone(f.chain.current());
    await f.chain.transferController(web2Other, learningRecords);
    await assert.rejects(checkCommunity(loaded, "included", true), { code: "managed_canonical_scope_changed" }, "another owner");
    assert.equal(await f.chain.rpc("evm_revert", [before]), true);
    before = await f.chain.rpc("evm_snapshot", []);
    const other = await f.chain.deployLearningResultsV5();
    await f.chain.publishRevision(() => ({ ...first, configurationRevision: 2, learningRecords: other }));
    await assert.rejects(checkCommunity(loaded, "included", true), { code: "managed_canonical_scope_changed" }, "another contract");
    assert.equal(await f.chain.rpc("evm_revert", [before]), true);
    await f.chain.publishRevision(() => ({ ...first, configurationRevision: 2, learningRecords }));
    await checkCommunity(loaded, "included", true);
    // Not before the end of setup, and not once setup has ended.
    await assert.rejects(checkCommunity(loaded, "included"), { code: "managed_registration_not_safe" });
    await assert.rejects(checkCommunity(loaded, undefined, true), { code: "managed_registration_not_safe" });
    f.chain.releaseSafe();
    await checkCommunity(loaded, "included");
    await checkCommunity(loaded);
  });

  await t.test("a clock behind the chain has its own name, a safe block that is too old does not", async t => {
    const loaded = await loadManagedWeb2Package(packageDir, pkg.profileHash);
    const safe = Number((await f.chain.client.getBlock({ blockTag: "safe" })).timestamp);
    const clock = t.mock.method(Date, "now", () => (safe - 60) * 1000);
    await assert.rejects(checkCommunity(loaded), { code: "install_clock_behind_chain" });
    clock.mock.mockImplementation(() => (safe + 3600) * 1000);
    await assert.rejects(checkCommunity(loaded), { code: "managed_canonical_unavailable" });
  });

  // Setup reads the newest block. A clock that is a second behind it must not end
  // the setup, and one that stays behind must be named, also when safe is older.
  await t.test("during setup a clock just behind the newest block is waited for, one far behind is named", async t => {
    const loaded = await loadManagedWeb2Package(packageDir, pkg.profileHash);
    await f.chain.holdSafe(registered - 1n);
    const newest = Number((await f.chain.client.getBlock({ blockTag: "latest" })).timestamp) + 100;
    await f.chain.rpc("evm_setNextBlockTimestamp", [newest]);
    await f.chain.rpc("evm_mine");
    const started = performance.now();
    const clock = t.mock.method(Date, "now", () => Math.floor((newest - 1) * 1000 + performance.now() - started));
    await checkCommunity(loaded, "included", true);
    clock.mock.mockImplementation(() => (newest - 30) * 1000);
    await assert.rejects(checkCommunity(loaded, "included", true), { code: "install_clock_behind_chain" });
    clock.mock.restore();
    f.chain.releaseSafe();
  });
});
