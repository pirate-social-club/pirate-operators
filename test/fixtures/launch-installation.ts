// One synthetic installation that was deployed and not yet initialized, and the
// replies that Cloudflare and ACRCloud would give about it. Nothing here opens a
// connection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { canonicalDigest, readPrivateJSON, signRecord, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import { runInstallation, type InstallConfig } from "../../harness/managed-install.ts";
import { MANAGED_MIGRATIONS, managedMigrations } from "../../harness/package-migrations.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import type { SharedRecognitionConfiguration } from "../../services/shared-recognition-configuration.ts";
import { disposableIssuer, finished, privateFiles, root, syntheticCommunity } from "./synthetic-launch-signing.ts";

export const accountId = "a".repeat(32), installationId = "synthetic-host";
export const base = "https://api.cloudflare.com/client/v4/accounts/" + accountId, acr = "https://api-v2.acrcloud.com/api/";
export const sha = (value: string | Uint8Array) => "0x" + createHash("sha256").update(value).digest("hex");
export const databases = { publishing: "11111111-1111-4111-8111-111111111111", recognition: "22222222-2222-4222-8222-222222222222" };
export type Read = { url: string; sql?: string; capturedAtMs?: number; response: any };
export type Service = keyof typeof databases;
export const ok = (result: unknown) => ({ success: true, errors: [], messages: [], result });
export const timed = (reads: Read[], at = Date.now()) => reads.map((read) => ({ capturedAtMs: at, ...read }));
export const readbackOf = (reads: Read[], at?: number) => ({ schema: "pirate.provider-readback/1", reads: timed(reads, at) });
/** The reply for one page of a list, with the counts that the provider reports. */
export const listed = (url: string, all: unknown[], page = 1, size = 100): Read => {
  const result = all.slice((page - 1) * size, page * size);
  return { url: `${url}?per_page=100&page=${page}`, response: { ...ok(result), result_info: { page, per_page: size, count: result.length,
    total_count: all.length, total_pages: Math.ceil(all.length / size) } } };
};
export const accessKey = "synthetic-access-key";

export const catalogReads = (): Read[] => [
  { url: acr + "base-projects/1", response: { data: { id: 1, uid: 9, state: 1, region: "eu-west-1", buckets: [{ id: 2 }], access_key: accessKey } } },
  { url: acr + "buckets/2", response: { data: { id: 2, uid: 9, state: 1, region: "eu-west-1", type: "File",
    access_permission: "private", num: 0, size: 0 } } },
  { url: acr + "base-projects/1/buckets-status", response: { data: { File: [{ nodes: { status: 1 }, buckets: [{ id: 2 }] }] } } },
];

/** The replies that D1 gives for this database, in the wire form of its query API. */
function databaseReads(db: DatabaseSync, id: string, name: string): Read[] {
  const query = (sql: string): Read => ({ url: `${base}/d1/database/${id}/query`, sql,
    response: ok([{ results: db.prepare(sql).all(), success: true, meta: { served_by_primary: true, changes: 0 } }]) });
  const tables = query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  const names: string[] = tables.response.result[0].results.map((row: { name: string }) => row.name);
  return JSON.parse(JSON.stringify([{ url: `${base}/d1/database/${id}`, response: ok({ uuid: id, name }) },
    query("SELECT id,name,hash FROM __alchemy_migrations ORDER BY id"), tables,
    ...names.filter((table) => !/^(sqlite_|_cf_|__alchemy)/.test(table)).map((table) => query(`SELECT count(*) AS n FROM "${table}"`))]));
}

/** One installation that was deployed and not yet initialized. */
export async function installation(t: TestContext, change: { prefix?: string; anchor?: string; sharedEpoch?: boolean } = {}) {
  const files = await privateFiles(t), issuer = disposableIssuer("synthetic-service"), prefix = change.prefix ?? "pirate-synthetic";
  const c = await syntheticCommunity(), registrationFile = files.path("registration.json");
  const generated = await finished(process.execPath, [join(root, "harness/managed-registration-cli.ts"), "generate",
    "--input", await files.save("input.json", c.registrationInput), "--trust", await files.save("trust.json", issuer.trust),
    "--key", await files.save("key.der", issuer.der), "--output", registrationFile]);
  assert.equal(generated.code, 0, generated.stderr);
  const registration = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(registrationFile);

  const epochs = { publishing: hashText("publishing epoch"), recognition: hashText(change.sharedEpoch ? "publishing epoch" : "recognition epoch") };
  // The documented record as hand-written canonical text, not the function under test.
  const anchor = (service: Service) => sha(`{"epoch":"${epochs[service]}","schema":"pirate.managed-restore-anchor/1",` +
    `"service":"${service}","startsFrom":"empty-database"}`);
  const journal = (service: Service) => ({ epoch: epochs[service], restoreAnchorSha256: change.anchor ?? anchor(service) });
  const recognition = { ...c.recognitionBody(registration), journal: journal("recognition") } as SharedRecognitionConfiguration;

  // A package without a build: the loader checks digests, not what the Worker does.
  const packageDir = files.path("package"), stateDir = files.path("state");
  for (const path of [packageDir, stateDir, ...["worker", "migrations", "recognition-migrations"].map((name) => join(packageDir, name))])
    await mkdir(path, { mode: 0o700 });
  const migrations = managedMigrations(true), sourceHashes: Record<string, string> = {};
  assert(migrations.length >= MANAGED_MIGRATIONS.length);
  const sources: Record<Service, [string, string][]> = {
    publishing: [...migrations.map((name): [string, string] => [name, "apps/managed-moderation/migrations/" + name]),
      ["0005_managed_publishing_admission.sql", "packages/release/schema/managed-publishing-admission.sql"],
      ["0006_managed_publishing_admission_window_rotation.sql", "packages/release/schema/managed-publishing-admission-window-rotation.sql"]],
    recognition: [["0001_shared_recognition.sql", "packages/recognition/schema.sql"],
      ["0002_recognition_operations.sql", "packages/recognition/operations-schema.sql"]],
  };
  const open = {} as Record<Service, DatabaseSync>;
  for (const service of ["publishing", "recognition"] as const) {
    const db = open[service] = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE __alchemy_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL)");
    for (const [i, [name, source]] of sources[service].entries()) {
      const sql = await readFile(join(root, source), "utf8");
      sourceHashes[source] = sha(sql);
      await writeFile(join(packageDir, service === "publishing" ? "migrations" : "recognition-migrations", name), sql, { mode: 0o600 });
      db.exec(sql);
      db.prepare("INSERT INTO __alchemy_migrations VALUES(?,?,?)").run(i + 1, name, sha(sql).slice(2));
    }
  }
  const bundles: { path: string; sha256: string; bytes: number }[] = [];
  for (const path of ["worker/worker.mjs", "worker/recognition.mjs"]) {
    await writeFile(join(packageDir, path), "// synthetic " + path, { mode: 0o600 });
    bundles.push({ path, sha256: sha("// synthetic " + path), bytes: 1 });
  }
  const profile = { schema: "pirate.managed-web2-services-package/1", packageProfile: "managed-web2", prefix,
    identity: { prefix, packageProfile: "managed-web2", planId: hashText("stack"), state: { store: "pirate-encrypted-local", stack: prefix } },
    publishing: { schema: "pirate.managed-publishing-service/1", origin: registration.body.serviceOrigin,
      journal: journal("publishing"), registrations: [registration], disabledAdmissionReferences: [] },
    recognition: signRecord(recognition, issuer.trust, new Uint8Array(issuer.der)), trust: issuer.trust,
    admissionMigrationName: sources.publishing.at(-2)![0], admissionWindowRotationMigrationName: sources.publishing.at(-1)![0],
    recognitionMigrationName: "0001_shared_recognition.sql", recognitionOperationsMigrationName: "0002_recognition_operations.sql",
    migrations, bundles, sourceHashes };
  await writeFile(join(packageDir, "managed-web2-package.json"), JSON.stringify(profile), { mode: 0o600 });

  const writer = prefix + "-recognition", profileHash = hashJson(profile), d = c.registrationInput.deployment.directoryProfile;
  const custody = { schema: "pirate.managed-catalog-custody/1", accountId, installationId, profileHash, binding: recognition.binding, writer,
    httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [], evidenceDigest: hashText("synthetic evidence") };
  await files.save("state/catalog-custody.json", custody);
  const registrar = registration.body.scope.controller;
  const config: InstallConfig = { packageDir, stateDir, profileHash, accountId, cloudTokenId: "c".repeat(32),
    bootstrapTokenId: "b".repeat(32), installationId, registrationDigest: hashJson(registration), serviceTrust: issuer.trust,
    hostTrust: issuer.trust, inputsTrust: issuer.trust, planId: "synthetic", planDigest: canonicalDigest({ plan: "synthetic" }),
    draftDigest: hashText("synthetic draft"),
    publisherPolicy: { schema: "pirate.hosted-enrollment-policy/1", pilotId: "synthetic", serviceOrigin: "https://enroll.synthetic.invalid",
      deployment: { schema: d.schema, chainId: d.chainId, directory: d.directory, directoryCodeHash: d.directoryCodeHash,
        directoryAbiSha256: d.directoryAbiSha256, sourceCommit: d.sourceCommit, deploymentBlock: d.deploymentBlock },
      registrar, funder: registrar, registrarRevision: "1", noticeSha256: hashText("synthetic notice"), inviteMaxSeconds: 30,
      challengeSeconds: 10, maxSafeBlockAgeSeconds: 300, broadcastRetrySeconds: 1, maxBroadcastAttempts: 1, registrationGas: "3000000",
      topupGas: "50000", maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000", extraFeeCeiling: "0", extraFeeField: "none",
      globalCeiling: "1", communityCeiling: "1", recipientCeiling: "1", controllerInitialWei: "0", publisherInitialWei: "0" },
    custody: { bindingDigest: c.bindingDigest, writers: [writer], inventoryDigest: hashJson(custody) } };
  const worker = (name: string, i: number, bindings: string[]) => ({ name, versionId: "v" + i, bundleSha256: bundles[i]!.sha256, bindings });
  const readback = { publishingWorker: worker(prefix, 0, ["DB", "MEDIA", "JOBS"]), recognitionWorker: worker(writer, 1, ["DB", "ADMISSION_DB", "JOBS"]),
    publishingDatabase: { id: databases.publishing, name: prefix + "-db", migrationsApplied: sources.publishing.map(([name]) => name) },
    recognitionDatabase: { id: databases.recognition, name: writer + "-db", migrationsApplied: sources.recognition.map(([name]) => name) },
    mediaBucket: { name: prefix + "-media", publicAccess: false }, queues: { publishingQueueName: prefix + "-jobs",
      recognitionQueueName: writer + "-jobs", publishingConsumerWorker: prefix, recognitionConsumerWorker: writer } };
  const ports = { async deploy() {}, async inspect() { return { readback, publishingDb: null, recognitionDb: null } as never; } };
  const { commitment } = await runInstallation("intent", config, undefined, ports);
  await runInstallation("deploy", config, commitment, ports);

  const reads = (service: Service) => databaseReads(open[service], databases[service], service === "publishing" ? prefix + "-db" : writer + "-db");
  const paths = { config: await files.save("config.json", config),
    publishing: await files.save("publishing.json", readbackOf(reads("publishing"))),
    recognition: await files.save("recognition.json", readbackOf(reads("recognition"))) };
  return { files, config, stateDir, open, reads, paths, epochs, anchor };
}
