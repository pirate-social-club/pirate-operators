import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, cp, link, lstat, mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { canonicalDigest, readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { createWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { managedDigest } from "../packages/release/managed-publishing-admission.ts";
import { launchManagedMachine, type MachinePorts } from "../harness/managed-machine.ts";
import { executeManagedWeb2Deploy, loadManagedWeb2Package, provisionManagedWeb2Journals,
  recoverManagedWeb2Deployment, verifyManagedWeb2PublishingReady } from "../harness/managed-web2-operations.ts";
import { runInstallation, type InstallConfig, type InstallPorts } from "../harness/managed-install.ts";
import { checkCommunity } from "../harness/managed-install-cloud.ts";
import { deliver, type Recipient } from "../harness/managed-install-host.ts";
import { installationEntryPoints, packageClosure } from "../harness/linux-full-target/build-local-installation.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";
import { web2Controller } from "./fixtures/web2-first-song-chain.ts";
import { runAlchemyD1Migrations } from "./fixtures/alchemy-d1-migrations.ts";

// Stop at actual readback, after lock acquisition. A lost launcher reply
// leaves a writer alive. Only the child's exit ends that lifetime.
async function holdReadback(config: string, commitment: string, standalone = false) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { readPrivateJSON } from "./deploy/linux/installed-records.ts";
    import { runInstallation } from "./harness/managed-install.ts";
    import { recoverManagedWeb2Deployment } from "./harness/managed-web2-operations.ts";
    const [, file, commitment, mode] = process.argv;
    const input = await readPrivateJSON(file);
    // A blocking lock regression must fail the signal assertion, not hang
    // the entire suite. No time measurement determines writer ownership.
    setTimeout(() => process.exit(2), 60_000);
    process.once("disconnect", () => process.exit(3));
    function pause() {
      process.send("inspecting");
      return new Promise(() => {});
    }
    if (mode === "standalone") await recoverManagedWeb2Deployment({
      stateDir: input.stateDir, expectedProfileHash: input.profileHash,
      packageDir: input.packageDir, readbackDeployment: pause,
    });
    else await runInstallation("recover", input, commitment, { inspect: pause });
  `, config, commitment, standalone ? "standalone" : "install"], { env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = once(child, "close");
  const ready = Promise.race([once(child, "message").then(([message]) => message), closed]);
  try {
    assert.equal(await ready, "inspecting");
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    throw error;
  }
  return async (signal: "SIGKILL" | "SIGTERM") => {
    assert(child.kill(signal));
    assert.deepEqual(await closed, [null, signal]);
  };
}

async function packagedDelivery(root: string, recipient: Recipient, packet: string, sealDigest: string) {
  const release = join(root, "release"), repo = join(import.meta.dirname, "..");
  const entry = installationEntryPoints("web2-first-song/1")
    .find(e => e.source === "deploy/linux/web2-managed-delivery-cli.ts");
  assert(entry);
  // Use real copies, with the receiver as the only harness module. The host
  // gets no operator CLI, cloud tooling or inherited loader settings.
  const host = "harness/managed-install-host.ts";
  for (const path of ["package.json", "packages", "services", "deploy/linux", host]) {
    await cp(join(repo, path), join(release, "source", path), { recursive: true });
  }
  const wizard = join(repo, "apps/community-wizard"), signal = new AbortController().signal;
  const libraries = ["viem", "multiformats", "ipfs-unixfs-importer"].map(name => ({ name, from: repo }));
  const modules = [
    ...await packageClosure(libraries, repo, "source", signal),
    ...await packageClosure([{ name: "tsx", from: wizard }], wizard, "toolchain", signal),
  ];
  for (const row of modules) {
    const file = join(release, row.output);
    await mkdir(dirname(file), { recursive: true });
    await copyFile(row.source, file);
  }
  const loader = "toolchain/node_modules/tsx/dist/loader.mjs";
  const run = (args: string[]) => promisify(execFile)(process.execPath, ["--no-global-search-paths", ...args],
    { cwd: release, env: { TMPDIR: root, PATH: "" }, timeout: 60_000 });
  const probe = () => run(entry.importArgs(release, loader));
  assert.deepEqual(await probe(), { stdout: "", stderr: "" });

  const config = join(root, "host-receiver.json");
  await writeFile(config, JSON.stringify(recipient), { mode: 0o600 });
  const commitment = hashJson(recipient);
  const invoke = (action = "deliver", expected = commitment, digest = sealDigest, ...extra: string[]) =>
    run(["--import", join(release, loader), join(release, "source", entry.source),
      "--action", action, "--config", config, "--packet", packet, "--commitment", expected, "--seal-digest", digest, ...extra]);
  const denied = (error: string) => ({ code: 1, stdout: "", stderr: JSON.stringify({ error }) + "\n" });
  const absent = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });
  await assert.rejects(invoke("deploy"), denied("install_arguments_required"));
  await assert.rejects(invoke("deliver", commitment, sealDigest, "--action", "deliver"), denied("install_arguments_required"));
  await assert.rejects(invoke("deliver", hashText("wrong receiver")), denied("install_receiver_changed"));
  await assert.rejects(invoke("deliver", commitment, hashText("wrong seal")), denied("install_handover_required"));
  const handback = await readFile(recipient.handbackFile, "utf8");
  await writeFile(recipient.handbackFile, JSON.stringify({ ...JSON.parse(handback), agentStopped: false }));
  await assert.rejects(invoke(), denied("install_handback_changed"));
  await writeFile(recipient.handbackFile, handback);
  const { credentialFile, managedInputsFile } = recipient;
  await absent(credentialFile);
  await absent(managedInputsFile);
  const record = JSON.parse(await readFile(packet, "utf8")).record;
  // The trailing space parses like the required newline and has the same length.
  for (const [file, conflict] of [
    [credentialFile, "{}"], [managedInputsFile, "{}"], [managedInputsFile, "null"],
    [managedInputsFile, JSON.stringify(record) + " "],
  ]) {
    await writeFile(file, conflict, { mode: 0o600, flag: "wx" });
    const original = await lstat(file);
    await assert.rejects(invoke(), denied("install_destination_conflict"));
    assert.equal((await lstat(file)).ino, original.ino);
    assert.equal(await readFile(file, "utf8"), conflict);
    await absent(file === credentialFile ? managedInputsFile : credentialFile);
    await unlink(file);
  }
  const first = await invoke();
  assert.equal(first.stderr, "");
  const bytes = async () => [await readFile(credentialFile), await readFile(managedInputsFile)];
  const installed = await bytes();
  assert(installed[0].equals(await readFile(recipient.source)));
  assert.deepEqual(JSON.parse(installed[1].toString()), record);
  for (const missing of [undefined, managedInputsFile, credentialFile]) {
    if (missing) await unlink(missing);
    const retained = missing === credentialFile ? managedInputsFile : credentialFile;
    const original = await lstat(retained);
    assert.deepEqual(await invoke(), first);
    assert.equal((await lstat(retained)).ino, original.ino);
    const retry = await bytes();
    assert(retry[0].equals(installed[0]) && retry[1].equals(installed[1]));
  }

  // Model interruption between link and unlink on a separate pair. Leave
  // both names intact for the fixture's teardown, with the peer still absent.
  const interrupted = { ...recipient, credentialFile: join(root, "paused-role"), managedInputsFile: join(root, "paused-inputs") };
  await writeFile(config, JSON.stringify(interrupted));
  const alias = join(root, ".paused-write");
  await copyFile(managedInputsFile, alias);
  await link(alias, interrupted.managedInputsFile);
  const linked = await lstat(alias);
  await assert.rejects(invoke("deliver", hashJson(interrupted)), denied("install_unconfirmed"));
  await absent(interrupted.credentialFile);
  for (const name of [alias, interrupted.managedInputsFile]) {
    const current = await lstat(name);
    assert.equal(current.ino, linked.ino);
    assert.equal(current.nlink, 2);
    assert(installed[1].equals(await readFile(name)));
  }
  await unlink(join(release, "source", host));
  await assert.rejects(probe(), /ERR_MODULE_NOT_FOUND/);
  return JSON.parse(first.stdout);
}

test("fresh install reconciles a lost deployment and Wizard attachment without repeating either", async t => {
  const root = await mkdtemp(join(tmpdir(), "managed-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await managedServicesFixture({ deferredOriginal: true, typedOwnerAuthorization: true });
  t.after(() => f.close());
  // The registration is included but stays ahead of safe for all of setup.
  const registered = await f.chain.client.getTransactionReceipt({ hash: f.chain.original.transactionHash });
  await f.chain.holdSafe(registered.blockNumber - 1n);
  const host = await f.linuxInputs(), r = f.registration, prefix = "pirate-install-test";
  const learningRecords = await f.chain.deployLearningResultsV5(), practice = { [r.scope.communityId]: learningRecords };
  const inputs = f.packageInputs();
  const pkg = await managedWeb2ServicesPackage({
    ...inputs, publishing: { ...inputs.publishing, privatePracticeTargets: practice }, prefix, planId: hashText("create stack"),
    admissionMigrationName: "0005_managed_publishing_admission.sql",
    admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
    recognitionMigrationName: "0001_shared_recognition.sql",
  }, await ownedManagedPackageDependencies());
  const packageDir = await writeManagedWeb2ServicesPackage(join(root, "pkg"), pkg);
  const other = new Miniflare({ modules: true, script: "export default {}", d1Databases: ["DB", "EMPTY"] });
  t.after(() => other.dispose());
  const recognitionDb = await other.getD1Database("DB");
  await runAlchemyD1Migrations(recognitionDb, join(packageDir, "recognition-migrations"));
  const stateDir = join(root, "journal");
  await mkdir(stateDir, { mode: 0o700 });
  const pair = generateKeyPairSync("ed25519");
  const signer = join(root, "issuer");
  await writeFile(signer, pair.privateKey.export({ format: "der", type: "pkcs8" }), { mode: 0o600 });
  const inventory = {
    schema: "pirate.managed-catalog-custody/1", accountId: "a".repeat(32), installationId: host.installationId,
    profileHash: pkg.profileHash, binding: pkg.profile.recognition.body.binding, writer: prefix + "-recognition",
    httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [], evidenceDigest: hashText("assignment"),
  };
  await writeFile(join(stateDir, "catalog-custody.json"), JSON.stringify(inventory), {mode: 0o600});
  const config: InstallConfig = {
    packageDir, stateDir, bootstrapTokenId: "b".repeat(32), cloudTokenId: "c".repeat(32), profileHash: pkg.profileHash, accountId: "a".repeat(32),
    installationId: host.installationId, registrationDigest: hashJson(host.record.body.registration),
    serviceTrust: host.trust, hostTrust: host.trust, publisherPolicy: host.record.body.publisherPolicy,
    inputsTrust: { keyId: "inputs", spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") },
    planId: "install", planDigest: canonicalDigest({ plan: "install" }), draftDigest: hashText("draft"),
    custody: { bindingDigest: hashJson(pkg.profile.recognition.body.binding), writers: [prefix + "-recognition"],
      inventoryDigest: hashJson(inventory) },
    confirmation: "included",
  };
  const worker = (i: number) => ({
    name: prefix + (i ? "-recognition" : ""), versionId: "revision-" + i,
    bundleSha256: pkg.profile.bundles[i]!.sha256, bindings: ["DB", "JOBS", i ? "ADMISSION_DB" : "MEDIA"],
  });
  const rb = {
    publishingWorker: worker(0), recognitionWorker: worker(1),
    publishingDatabase: { id: "pub", name: prefix + "-db", migrationsApplied: [...pkg.profile.migrations,
      pkg.profile.admissionMigrationName, pkg.profile.admissionWindowRotationMigrationName] },
    recognitionDatabase: { id: "rec", name: prefix + "-recognition-db", migrationsApplied: [pkg.profile.recognitionMigrationName, pkg.profile.recognitionOperationsMigrationName] },
    mediaBucket: { name: prefix + "-media", publicAccess: false },
    queues: { publishingQueueName: prefix + "-jobs", recognitionQueueName: prefix + "-recognition-jobs",
      publishingConsumerWorker: prefix, recognitionConsumerWorker: prefix + "-recognition" },
  };
  let dispatched = 0, loseReadiness = false;
  const ports: InstallPorts = {
    async deploy() { dispatched++; throw Error("lost reply"); },
    // The real community check, with a simulated readback of the resources.
    async inspect(loaded, confirmation, finishing) {
      // Nothing else mines here. Keep the head fresh on a slow machine.
      const head = await f.chain.client.getBlock({ blockTag: "latest" });
      if (Date.now() / 1000 - Number(head.timestamp) > 400) await f.chain.rpc("evm_mine");
      await checkCommunity(loaded, confirmation, finishing);
      return { readback: rb, publishingDb: f.db, recognitionDb };
    },
    async transport(request) {
      if (loseReadiness) throw Error("interrupted after provisioning");
      if (new URL(request.url).origin === r.serviceOrigin) return host.transport(request);
      const response = await (await f.recognitionWorker()).fetch(request.url);
      return new Response(await response.text(), { status: response.status });
    },
  };
  const run = (op: string, digest = hashJson(config)) => runInstallation(op, config, digest, ports, signer);
  await assert.rejects(runInstallation("intent", { ...config, custody: { ...config.custody, writers: [] } }, undefined, ports));
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["harness/managed-install-cli.ts", ...args]);
  const configFile = join(root, "config.json");
  await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  const intent = JSON.parse((await cli("--action", "intent", "--config", configFile)).stdout);
  const approvalEnv = {
    CLOUDFLARE_ACCOUNT_ID: config.accountId, PIRATE_M4_SCOPE: "existing-only", PIRATE_M4_TOKEN_ID: config.cloudTokenId,
    PIRATE_M4_OPERATION: "deploy", PIRATE_M4_DEADLINE_MS: String(Date.now() + 600000),
    PIRATE_M4_TARGET_DIGEST: hashJson({accountId: config.accountId, prefix, profileHash: pkg.profileHash, packageDir,
      bindingDigest: config.custody.bindingDigest, operation: "deploy"}),
  };
  await assert.rejects(promisify(execFile)(process.execPath, ["harness/managed-install-cli.ts", "--action", "deploy",
    "--config", configFile, "--commitment", intent.commitment], {env: {...process.env, ...approvalEnv}}),
    (e: any) => !e.stdout && JSON.parse(e.stderr.trim().split("\n").at(-1)).error === "install_bootstrap_required");
  const conflict = {...inventory, httpWriters: ["existing"]};
  await writeFile(join(stateDir, "catalog-custody.json"), JSON.stringify(conflict));
  await assert.rejects(run("deploy"));
  await writeFile(join(stateDir, "catalog-custody.json"), JSON.stringify(inventory));
  assert.equal(intent.commitment, hashJson(config));
  await assert.rejects(run("deploy", hashText("other intent")));
  await t.test("legacy locks and contradictory records stop before deployment", async () => {
    for (const [name, bytes] of [
      ["install-lock.json", "{"], ["deploy-intent.lock", "1\n"],
      ["deploy-intent.json", "null"], ["initialized.json", "{}"], ["sealed.json", "{}"],
      ["web2-publishing-activation.json", "{}"], ["web2-publishing-activation-applied.json", "{}"],
    ]) {
      const dir = await mkdtemp(join(root, "contradiction-")), isolated = { ...config, stateDir: dir };
      await copyFile(join(stateDir, "catalog-custody.json"), join(dir, "catalog-custody.json"));
      const { commitment } = await runInstallation("intent", isolated, undefined, ports);
      const path = join(dir, name);
      await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      let effects = 0;
      await assert.rejects(runInstallation("deploy", isolated, commitment, { ...ports, async deploy() { effects++; } }));
      assert.equal(await readFile(path, "utf8"), bytes);
      assert.equal(effects, 0);
    }
  });
  assert.equal(dispatched, 0);
  await assert.rejects(run("deploy"));
  await assert.rejects(run("deploy"));
  assert.equal(dispatched, 1);
  // Exercise the existing install result contract with synthetic machine custody
  // and the same simulated inspection and Worker transport as the install fixture.
  let sessions = 0;
  async function existing(operation: "recover" | "init" | "seal" | "init-seal" | "attach" | "health" | "attach-health",
    dispatch?: MachinePorts["dispatch"]): ReturnType<typeof launchManagedMachine> {
    const { accountId, cloudTokenId, profileHash, custody: { bindingDigest } } = config;
    const commitment = hashJson(config), projectId = "12345678-1234-1234-1234-123456789012";
    const digestFor = (part: string) => hashJson({ accountId, prefix, profileHash, packageDir, bindingDigest, operation: part });
    const targetDigest = digestFor(operation), sealing = operation === "seal" || operation === "init-seal";
    const now = Date.now(), validUntilMs = now + 960_000;
    const grant = { scope: "existing-only", commitment, projectId, cloudTokenId, validUntilMs };
    const output = await launchManagedMachine({
      operation, projectId, config: configFile, commitment, signer: sealing ? signer : undefined,
    }, {
      now: () => now,
      async login() {
        sessions++;
        return {
          check(end) { assert.equal(end, now + 900_000); },
          async read({ secretName }) {
            const part = /^MANAGED_ACCESS_APPROVAL_(.*)$/.exec(secretName)?.[1];
            return part ? JSON.stringify({ ...grant, targetDigest: digestFor(part.toLowerCase()) }) : "fixture-" + secretName;
          },
        };
      },
      async verify() {
        return Response.json({ success: true, errors: [], result: {
          status: "active", id: cloudTokenId, expires_on: new Date(validUntilMs).toISOString(),
        } });
      },
      async dispatch(request, env) {
        assert.equal(env.PIRATE_M4_OPERATION, operation);
        assert.equal(env.PIRATE_M4_TARGET_DIGEST, targetDigest);
        if (dispatch) return dispatch(request, env);
        const input = await readPrivateJSON<InstallConfig>(request.config);
        const result = await runInstallation(request.operation, input, managedDigest(request.commitment), ports, request.signer);
        return JSON.stringify(result) + "\n";
      },
    });
    const expected = { action: operation, commitment, targetDigest };
    if (sealing) {
      const sealDigest = hashJson(await readPrivateJSON(join(stateDir, "sealed.json")));
      assert.deepEqual(output, { ...expected, sealDigest });
    } else assert.deepEqual(output, expected);
    return output;
  }
  const offline = { packageDir, stateDir, expectedProfileHash: pkg.profileHash, readbackDeployment: async () => rb };
  const standalone = () => recoverManagedWeb2Deployment(offline);
  const { plan } = JSON.parse(await readFile(join(stateDir, "installation.json"), "utf8"));
  const pending = await readFile(join(stateDir, "deploy-intent.json"));
  assert.equal(JSON.parse(pending.toString()).phase, "dispatching");
  let stop: Awaited<ReturnType<typeof holdReadback>> | undefined;
  await assert.rejects(existing("recover", async request => {
    stop = await holdReadback(request.config, request.commitment);
    throw Error("launcher lost child reply");
  }), /machine_outcome_unknown/);
  assert(stop);
  try {
    await assert.rejects(existing("recover"), /machine_outcome_unknown/);
    await assert.rejects(standalone(), /managed_deploy_locked/);
    await assert.rejects(executeManagedWeb2Deploy({ ...offline, plan, dispatchDeploy: async () => dispatched++ }),
      /managed_deploy_locked/);
  } finally { await stop("SIGKILL"); }
  for (const file of ["install-lock.json", "deploy-intent.lock", "deployment-verified.json"])
    await assert.rejects(lstat(join(stateDir, file)), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(stateDir, "deploy-intent.json")), pending);
  await assert.rejects(run("deploy"), /install_recover_by_readback/);
  await assert.rejects(standalone(), /managed_installation_state/);
  await existing("recover");
  assert.equal(sessions, 3);
  assert.equal(dispatched, 1);
  // Verified install readback no longer needs a nested deploy call. It must
  // still exclude the standalone CLI, and vice versa.
  const cancel = await holdReadback(configFile, intent.commitment);
  try { await assert.rejects(standalone(), /managed_deploy_locked/); }
  finally { await cancel("SIGTERM"); }
  const dir = await mkdtemp(join(root, "offline-")), isolated = { ...config, stateDir: dir };
  const file = join(root, "offline.json");
  await writeFile(file, JSON.stringify(isolated), { mode: 0o600 });
  await copyFile(join(stateDir, "catalog-custody.json"), join(dir, "catalog-custody.json"));
  await writeFile(join(dir, "deploy-intent.json"), pending, { mode: 0o600 });
  const offlineIntent = () => runInstallation("intent", isolated, undefined, ports);
  const kill = await holdReadback(file, hashJson(isolated), true);
  let competingReads = 0;
  try {
    await assert.rejects(offlineIntent(), /managed_deploy_locked/);
    await assert.rejects(recoverManagedWeb2Deployment({ ...offline, stateDir: dir,
      async readbackDeployment() { competingReads++; return rb; } }), /managed_deploy_locked/);
    assert.equal(competingReads, 0);
  }
  finally { await kill("SIGKILL"); }
  await assert.rejects(offlineIntent(), /managed_installation_state/);
  await recoverManagedWeb2Deployment({ ...offline, stateDir: dir });
  await assert.rejects(provisionManagedWeb2Journals({ ...offline, publishingDb: f.db, recognitionDb,
    soleWriterVerified: true }), /managed_installation_state/);
  let probes = 0;
  await assert.rejects(verifyManagedWeb2PublishingReady({
    loaded: await loadManagedWeb2Package(packageDir, pkg.profileHash), stateDir,
    communityId: r.scope.communityId, grantSha256: r.grant.sha256, pinCustody: "community",
    async transport() { probes++; throw Error("unexpected health probe"); },
  }), /managed_installation_state/);
  assert.equal(probes, 0);
  // Crash after publishing the receipt and before finalizing the intent.
  const receiptFile = join(stateDir, "deployment-verified.json");
  const retained = await readFile(receiptFile);
  await writeFile(join(stateDir, "deploy-intent.json"), pending);
  for (const item of [rb.publishingWorker, rb.recognitionWorker, rb.publishingDatabase, rb.recognitionDatabase]) {
    const old = { ...item };
    if ("versionId" in item) item.versionId += "-changed";
    else item.id += "-changed";
    await assert.rejects(existing("recover"), /machine_outcome_unknown/);
    Object.assign(item, old);
    assert.deepEqual(await readFile(receiptFile), retained);
    assert.deepEqual(await readFile(join(stateDir, "deploy-intent.json")), pending);
  }
  await existing("recover");
  await existing("recover");
  assert.deepEqual(await readFile(receiptFile), retained);
  const replay = JSON.parse((await cli("--action", "deploy", "--config", configFile, "--commitment", intent.commitment)).stdout);
  assert.equal(replay.replayed, true);
  await assert.rejects(run("seal"));
  // A row in any table refuses the combined run before it writes anything.
  await f.db.prepare("CREATE TABLE unexpected (id INTEGER PRIMARY KEY)").run();
  await f.db.prepare("INSERT INTO unexpected VALUES(1)").run();
  await assert.rejects(run("init-seal"), /install_nonempty_database/);
  for (const name of ["empty-databases", "initializing", "sealed"])
    await assert.rejects(lstat(join(stateDir, name + ".json")), { code: "ENOENT" });
  await f.db.prepare("DROP TABLE unexpected").run();
  loseReadiness = true;
  await assert.rejects(run("init-seal"), /interrupted after provisioning/);
  const proven = JSON.parse(await readFile(join(stateDir, "empty-databases.json"), "utf8"));
  assert(proven.publishing.includes("spending_budgets") && proven.recognition.includes("shared_recognition_reservations"));
  for (const name of ["initialized", "sealed"])
    await assert.rejects(lstat(join(stateDir, name + ".json")), { code: "ENOENT" });
  assert.equal((await f.db.prepare("SELECT count(*) n FROM spending_budgets").first())?.n, 5);
  const proof = JSON.parse(await readFile(join(stateDir, "initializing.json"), "utf8"));
  assert.deepEqual(proof.rollback, ["managed_publishing_installation", "shared_recognition_installation"]);
  loseReadiness = false;
  await writeFile(join(stateDir, "initializing.json"), JSON.stringify({ ...proof, deployment: hashText("other") }));
  await assert.rejects(existing("init"), /machine_outcome_unknown/);
  await writeFile(join(stateDir, "initializing.json"), JSON.stringify(proof));
  const services = join(stateDir, "services-initialized.json"), original = await readFile(services);
  const serviceInode = (await lstat(services)).ino;
  const empty = await other.getD1Database("EMPTY");
  await runAlchemyD1Migrations(empty, join(packageDir, "recognition-migrations"));
  await assert.rejects(runInstallation("init", config, intent.commitment, {
    ...ports, async inspect() { return { readback: rb, publishingDb: f.db, recognitionDb: empty }; },
  }));
  assert.equal((await empty.prepare("SELECT count(*) n FROM shared_recognition_installation").first())?.n, 0);
  const alias = join(root, "linked-services");
  await link(services, alias);
  await assert.rejects(existing("init"), /machine_outcome_unknown/);
  await unlink(alias);
  const altered = JSON.stringify({ ...JSON.parse(original.toString()), recognitionJournalEpoch: hashText("other epoch") });
  await writeFile(services, altered);
  await assert.rejects(existing("init"), /machine_outcome_unknown/);
  assert.equal(await readFile(services, "utf8"), altered);
  await writeFile(services, original);
  await t.test("a resumed init cannot finish if the grant expires during readiness", async context => {
    await assert.rejects(runInstallation("init", config, intent.commitment, {
      ...ports, async transport(request) {
        const response = await ports.transport!(request);
        if (new URL(request.url).origin === pkg.profile.recognition.body.profile.origin)
          context.mock.timers.enable({ apis: ["Date"], now: r.grant.expiresAt * 1000 });
        return response;
      },
    }), /owner_grant_outside_window/);
    await assert.rejects(lstat(join(stateDir, "initialized.json")), { code: "ENOENT" });
    assert.deepEqual(await readFile(services), original);
  });
  // The combined run continues the interrupted preparation, reads the
  // deployment once and seals. Its result is what the two single runs accept.
  await f.admitDerivedRegistration(host.record.body.registration);
  await f.setPrivatePracticeTargets(practice);
  let inspections = 0;
  const inspect = ports.inspect;
  ports.inspect = (...args) => { inspections++; return inspect(...args); };
  const together = await existing("init-seal");
  assert.equal(inspections, 1);
  ports.inspect = inspect;
  assert.deepEqual(await existing("init-seal"), together);
  assert.equal((await existing("seal")).sealDigest, together.sealDigest);
  // Go back to the interrupted preparation for the two single runs.
  await unlink(join(stateDir, "sealed.json"));
  await unlink(join(stateDir, "initialized.json"));
  await existing("init");
  await run("init");
  assert.deepEqual(await readFile(services), original);
  assert.equal((await lstat(services)).ino, serviceInode);
  assert.equal((await f.db.prepare("SELECT count(*) n FROM spending_budgets").first())?.n, 5);
  await writeFile(services, altered);
  await assert.rejects(existing("seal"), /machine_outcome_unknown/);
  await assert.rejects(lstat(join(stateDir, "sealed.json")), { code: "ENOENT" });
  await writeFile(services, original);
  async function expireDuringSeal(context: TestContext) {
    const marker = join(stateDir, "initialized.json"), initialized = await readFile(marker);
    let reachedRecognition = false;
    await assert.rejects(runInstallation("seal", config, intent.commitment, {
      ...ports, async transport(request) {
        const response = await ports.transport!(request);
        if (new URL(request.url).origin === pkg.profile.recognition.body.profile.origin) {
          reachedRecognition = true;
          context.mock.timers.enable({ apis: ["Date"], now: r.grant.expiresAt * 1000 });
        }
        return response;
      },
    }, signer), { code: "owner_grant_outside_window", status: 403 });
    assert.equal(reachedRecognition, true);
    assert.deepEqual(await readFile(marker), initialized);
    assert.deepEqual(await readFile(services), original);
  }
  await t.test("expiry during readiness blocks the first seal of an initialized installation", async context => {
    await expireDuringSeal(context);
    await assert.rejects(lstat(join(stateDir, "sealed.json")), { code: "ENOENT" });
  });
  const machineSeal = await existing("seal");
  assert(machineSeal.sealDigest);
  const packetFile = join(stateDir, "sealed.json"), inode = (await lstat(packetFile)).ino;
  await t.test("expiry during readiness leaves the authenticated seal intact", async context => {
    const packet = await readFile(packetFile);
    await expireDuringSeal(context);
    assert.deepEqual(await readFile(packetFile), packet);
    assert.equal((await lstat(packetFile)).ino, inode);
  });
  assert.deepEqual(await existing("seal"), machineSeal);
  assert.equal((await lstat(packetFile)).ino, inode);
  const sealed = await run("seal");
  assert.deepEqual(await run("seal"), sealed);
  const incoming = join(root, "incoming");
  await writeFile(incoming, f.credential, { mode: 0o600 });
  const handback = { schema: "pirate.managed-install-handback/1", installationId: host.installationId,
    serviceStopped: true, leaseReleased: true, agentStopped: true, evidenceDigest: hashText("handback evidence") };
  const handbackFile = join(root, "handback.json");
  await writeFile(handbackFile, JSON.stringify(handback), {mode: 0o600});
  const recipient = { installationId: config.installationId, inputsTrust: config.inputsTrust,
    source: incoming, credentialFile: join(root, "fourth"), managedInputsFile: join(root, "managed-inputs.json"),
    credential: r.credential, stopped: true, handbackFile, handbackDigest: hashJson(handback) };
  const packet = join(stateDir, "sealed.json");
  await assert.rejects(deliver(recipient, packet, hashText("wrong delivery")));
  await assert.rejects(deliver({ ...recipient, stopped: false }, packet, sealed.sealDigest!));
  await assert.rejects(deliver({ ...recipient, handbackDigest: hashText("other handback") }, packet, sealed.sealDigest!));
  const receipt = await packagedDelivery(root, recipient, packet, machineSeal.sealDigest);
  // Exercise the original source CLI on fresh destinations as well.
  const separate = { ...recipient, credentialFile: join(root, "other-role"), managedInputsFile: join(root, "other-inputs.json") };
  const receiver = join(root, "receiver.json");
  await writeFile(receiver, JSON.stringify(separate), {mode: 0o600});
  const delivered = await cli("--action", "deliver", "--config", receiver, "--packet", packet,
    "--commitment", hashJson(separate), "--seal-digest", sealed.sealDigest!);
  assert.deepEqual(JSON.parse(delivered.stdout), receipt);
  assert.deepEqual(await deliver(recipient, packet, sealed.sealDigest!), receipt);
  assert(!JSON.stringify({ receipt, sealed }).includes(f.credential));
  const save = (name: string, value: unknown) => writeFile(join(stateDir, name + ".json"), JSON.stringify(value), { mode: 0o600 });
  await save("delivery", receipt);
  await assert.rejects(run("attach"));
  const record = JSON.parse(await readFile(recipient.managedInputsFile, "utf8"));
  const { managedGrant } = await createWeb2ManagedServiceInputs({ ...host, record, trust: config.inputsTrust, currentInstalled: async () => record });
  // A retained selection would return historical evidence without a live read.
  assert.equal((await f.rows()).length, 0);
  const { client, rpc } = f.chain;
  // The disposable chain is idle during packaging and interruption checks.
  // Leave one second per confirmation so the new head stays within wall time, and
  // one more: the block of approval 4 below is always at least a second later.
  const tip = await client.getBlock({ blockTag: "latest" });
  const confirmations = 64, firstTimestamp = host.now() - confirmations - 1;
  assert(BigInt(firstTimestamp) > tip.timestamp);
  await rpc("evm_setNextBlockTimestamp", [firstTimestamp]);
  await rpc("evm_mine");
  await rpc("anvil_mine", [`0x${confirmations.toString(16)}`, "0x1"]);
  const safe = await client.getBlock({ blockTag: "safe" });
  assert(safe.number > tip.number && safe.timestamp >= BigInt(firstTimestamp));
  const confirmed = await client.getBlock({ blockNumber: safe.number });
  assert.equal(confirmed.number, safe.number);
  assert.equal(confirmed.hash, safe.hash);
  assert.equal(confirmed.timestamp, safe.timestamp);
  const now = host.now(), age = BigInt(now) - safe.timestamp;
  t.diagnostic(JSON.stringify({ safeHeight: safe.number.toString(), safeAgeSeconds: age.toString(),
    grantRemainingSeconds: r.grant.expiresAt - now }));
  assert(age >= 0n && age <= BigInt(r.deployment.freshness.maxSafeBlockAgeSeconds));
  assert(now >= r.grant.validFrom && now < r.grant.expiresAt);
  const selection = await managedGrant.prepare(r.scope);
  const { communityId, ownerWallet, policy, validFrom, expiresAt } = r.grant;
  const authorization = { schema: "pirate.owner-publishing-authorization/2" as const, communityId, ownerWallet, policy, validFrom, expiresAt };
  const signature = await web2Controller.signTypedData(ownerAuthorizationTypedData(authorization, f.chain.current()));
  const body = { schema: "pirate.web2-publishing-attachment/1", selection, authorization: { authorization, signature },
    custodyBindingDigest: r.custody.custodyBindingDigest };
  const attachment = { ...body, digest: hashJson(body) };
  const activation = { schema: "pirate.web2-publishing-activation/1", installationId: config.installationId,
    generation: 1, planId: config.planId, draftDigest: config.draftDigest, attachmentDigest: attachment.digest, attachment,
    managedProfileHash: pkg.profileHash, managedProfileGeneration: 1 };
  await save("web2-publishing-activation", host.provisionSigner(activation));
  const applied = { schema: "pirate.web2-publishing-activation-applied/1", planId: config.planId, planDigest: config.planDigest,
    activationDigest: canonicalDigest(activation), containers: [{ key: "app", id: "container", startedAt: new Date().toISOString() }] };
  await save("web2-publishing-activation-applied", applied);
  await assert.rejects(run("attach"));
  f.loseReply("attach");
  assert.equal((await managedGrant.attach(selection.selectionDigest)).state, "unknown");
  // Approval 4 is in a block, and safe is still behind the registration. That is
  // enough to end setup, but not for a step that sets up budgets or a seal.
  await f.chain.publishPrivatePracticeRevision(learningRecords);
  for (const action of ["recover", "init", "seal"])
    await assert.rejects(run(action), { code: "managed_registration_not_safe" });
  await existing("attach");
  await assert.rejects(run("health"));
  // Both in one process. If health fails, the same command goes on.
  await assert.rejects(run("attach-health"));
  await assert.rejects(readFile(join(stateDir, "publishing-ready.json")), { code: "ENOENT" });
  await f.setManagedProfileHash(pkg.profileHash);
  await existing("attach-health");
  const ready = await readPrivateJSON<{ selectionDigest: string; admissionReference: string; serviceProfileHash: string }>(
    join(stateDir, "publishing-ready.json"));
  assert.equal(ready.selectionDigest, selection.selectionDigest);
  assert.equal(ready.admissionReference, r.admissionReference);
  assert.equal(ready.serviceProfileHash, pkg.profileHash);
  // Setup has ended. The same config now needs a safe registration.
  const receiptBytes = await readFile(join(stateDir, "publishing-ready.json"));
  for (const action of ["recover", "health"])
    await assert.rejects(run(action), { code: "managed_registration_not_safe" });
  assert.deepEqual(await readFile(join(stateDir, "publishing-ready.json")), receiptBytes);
  f.chain.releaseSafe();
  assert.equal((await run("recover")).action, "recover");
  assert.equal((await run("health")).action, "health");
  assert.equal(f.attachCalls(), 1);
  await save("web2-publishing-activation-applied", { ...applied, activationDigest: "stale" });
  await assert.rejects(run("health"));
  assert.equal(dispatched, 1);
  await f.artifact("fresh-install-approval-three");
});

test("the remote D1 adapter preserves integer binds, batch atomicity and primary read requirements", async t => {
  const { database } = await import("../harness/managed-install-cloud.ts");
  const mf = new Miniflare({ modules: true, script: "export default {}", d1Databases: ["DB"] });
  t.after(() => mf.dispose());
  const native = await mf.getD1Database("DB");
  await native.prepare("CREATE TABLE sample (id INTEGER PRIMARY KEY)").run();
  let calls = 0, primary = true;
  const db = database(async wire => {
    calls++;
    const entries = "batch" in wire ? wire.batch : [wire];
    const rows = await native.batch(entries.map(x => native.prepare(x.sql).bind(...x.params)));
    return rows.map(row => ({ ...row, meta: { ...row.meta, served_by_primary: primary } }));
  });
  const add = db.prepare("INSERT INTO sample(id) VALUES(?)").bind(2);
  await assert.rejects(db.batch([add, add]));
  assert.equal(calls, 1);
  assert.deepEqual(await db.withSession("first-primary").prepare("SELECT COUNT(*) = ? AS ok FROM sample").bind(0).first(), { ok: 1 });
  primary = false;
  await assert.rejects(db.prepare("SELECT ? AS value").bind("read").all());
});
