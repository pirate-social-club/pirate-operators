import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { createWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { runInstallation, type InstallConfig, type InstallPorts } from "../harness/managed-install.ts";
import { deliver } from "../harness/managed-install-host.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";
import { web2Controller } from "./fixtures/web2-first-song-chain.ts";
import { runAlchemyD1Migrations } from "./fixtures/alchemy-d1-migrations.ts";

test("fresh install reconciles a lost deployment and Wizard attachment without repeating either", async t => {
  const root = await mkdtemp(join(tmpdir(), "managed-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await managedServicesFixture({ deferredOriginal: true, typedOwnerAuthorization: true });
  t.after(() => f.close());
  const host = await f.linuxInputs(), r = f.registration, prefix = "pirate-install-test";
  const pkg = await managedWeb2ServicesPackage({
    ...f.packageInputs(), prefix, planId: hashText("create stack"),
    admissionMigrationName: "0005_managed_publishing_admission.sql",
    admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
    recognitionMigrationName: "0001_shared_recognition.sql",
  }, await ownedManagedPackageDependencies());
  const packageDir = await writeManagedWeb2ServicesPackage(join(root, "pkg"), pkg);
  const other = new Miniflare({ modules: true, script: "export default {}", d1Databases: ["DB"] });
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
  };
  const worker = (i: number) => ({
    name: prefix + (i ? "-recognition" : ""), versionId: "revision-" + i,
    bundleSha256: pkg.profile.bundles[i]!.sha256, bindings: ["DB", "JOBS", i ? "ADMISSION_DB" : "MEDIA"],
  });
  const rb = {
    publishingWorker: worker(0), recognitionWorker: worker(1),
    publishingDatabase: { id: "pub", name: prefix + "-db", migrationsApplied: [...pkg.profile.migrations,
      pkg.profile.admissionMigrationName, pkg.profile.admissionWindowRotationMigrationName] },
    recognitionDatabase: { id: "rec", name: prefix + "-recognition-db", migrationsApplied: [pkg.profile.recognitionMigrationName] },
    mediaBucket: { name: prefix + "-media", publicAccess: false },
    queues: { publishingQueueName: prefix + "-jobs", recognitionQueueName: prefix + "-recognition-jobs",
      publishingConsumerWorker: prefix, recognitionConsumerWorker: prefix + "-recognition" },
  };
  let dispatched = 0, loseReadiness = false;
  const ports: InstallPorts = {
    async deploy() { dispatched++; throw Error("lost reply"); },
    async inspect() { return { readback: rb, publishingDb: f.db, recognitionDb }; },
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
  assert.equal(dispatched, 0);
  await assert.rejects(run("deploy"));
  await assert.rejects(run("deploy"));
  assert.equal(dispatched, 1);
  await run("recover");
  const replay = JSON.parse((await cli("--action", "deploy", "--config", configFile, "--commitment", intent.commitment)).stdout);
  assert.equal(replay.replayed, true);
  await assert.rejects(run("seal"));
  loseReadiness = true;
  await assert.rejects(run("init"), /interrupted after provisioning/);
  assert.equal((await f.db.prepare("SELECT count(*) n FROM spending_budgets").first())?.n, 5);
  const proof = JSON.parse(await readFile(join(stateDir, "initializing.json"), "utf8"));
  assert.deepEqual(proof.rollback, ["managed_publishing_installation", "shared_recognition_installation"]);
  loseReadiness = false;
  await run("init");
  await run("init");
  assert.equal((await f.db.prepare("SELECT count(*) n FROM spending_budgets").first())?.n, 5);
  // The deferred fixture starts with an empty Worker registry. Load the exact already initialized original.
  await f.admitDerivedRegistration(host.record.body.registration);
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
  const receiver = join(root, "receiver.json");
  await writeFile(receiver, JSON.stringify(recipient), {mode: 0o600});
  const delivered = await cli("--action", "deliver", "--config", receiver, "--packet", packet,
    "--commitment", hashJson(recipient), "--seal-digest", sealed.sealDigest!);
  const receipt = JSON.parse(delivered.stdout);
  assert.deepEqual(await deliver(recipient, packet, sealed.sealDigest!), receipt);
  assert(!JSON.stringify({ receipt, sealed }).includes(f.credential));
  const save = (name: string, value: unknown) => writeFile(join(stateDir, name + ".json"), JSON.stringify(value), { mode: 0o600 });
  await save("delivery", receipt);
  await assert.rejects(run("attach"));
  const record = JSON.parse(await readFile(recipient.managedInputsFile, "utf8"));
  const { managedGrant } = await createWeb2ManagedServiceInputs({ ...host, record, trust: config.inputsTrust, currentInstalled: async () => record });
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
  await run("attach");
  await assert.rejects(run("health"));
  await f.setManagedProfileHash(pkg.profileHash);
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
