// Journal values and evidence digests on synthetic files. The package is signed,
// installation.json and deployment-verified.json come from the stock installer,
// and the D1 replies come from SQLite databases with the real migrations.
// Nothing here opens a connection.
//
// Ways the command could fail, written before the tests:
// 1. It gives an anchor for a database that has rows, is another database or was not read.
// 2. It takes an epoch that installation.json does not commit to.
// 3. It gives a digest for a missing, empty or linked file.
// 4. It accepts evidence about another account, project, bucket, namespace or writer.
// 5. It misses another Worker that holds the catalog token.
// 6. It accepts a reply from before the deployment, or a list with a cut page.
// 7. It takes a missing writer queue, access key or profile match for a passed check.
import assert from "node:assert/strict";
import { link, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { associationEvidence, custodyEvidence, emptyStartAnchor, initEpoch, journalValues } from "../harness/launch-journal-values.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { refused, runLaunch } from "./fixtures/launch-cli.ts";
import { accessKey, accountId, base, catalogReads, installation, installationId, listed, ok, readbackOf, sha, timed,
  type Read, type Service } from "./fixtures/launch-installation.ts";
import { privateFiles, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";

const SCRIPT = "launch-journal-values.ts", catalogAt = Date.now();
// The stock file checks put a comparison after their code, on later lines.
const refusal = (code: string) => (error: Error) => { assert.equal(error.message.split("\n", 1)[0], code); return true; };
const replaced = async (path: string, value: unknown) => {
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
};

test("the journal values follow installation.json to the signed epochs and need two empty databases", async (t) => {
  const f = await installation(t), { paths, open } = f;
  const result = await runLaunch(SCRIPT, ["journal", "--config", paths.config, "--publishing", paths.publishing, "--recognition", paths.recognition]);
  assert.equal(result.code, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  for (const service of ["publishing", "recognition"] as const) {
    assert.equal(printed[service].epoch, f.epochs[service]);
    assert.equal(printed[service].restoreAnchorSha256, f.anchor(service));
    assert.equal(printed[service].readbackSha256, sha(await readFile(paths[service])));
  }
  assert.equal(printed.installationSha256, sha(await readFile(join(f.stateDir, "installation.json"))));

  const refuses = (code: string, name: string, files = paths) => assert.rejects(journalValues(files), refusal(code), name);
  // Each change is made on the replies of a good readback, then undone.
  const changed = async (service: Service, code: string, name: string, change: (reads: Read[]) => unknown) => {
    const reads = f.reads(service);
    change(reads);
    await replaced(paths[service], readbackOf(reads));
    await refuses(code, name);
    await replaced(paths[service], readbackOf(f.reads(service)));
  };
  const at = (reads: Read[], text: string) => reads.findIndex((read) => read.sql?.includes(text));
  const row = (reads: Read[], text: string) => reads[at(reads, text)]!.response.result[0];

  // Real rows in the real tables: a song registration, a recording and a used nonce.
  for (const [service, table, insert] of [
    ["publishing", "managed_publishing_registrations", "INSERT INTO managed_publishing_registrations(admission_reference,original_id,record_json,state) VALUES('a','b','{}','active')"],
    ["recognition", "shared_recognition_recordings", "INSERT INTO shared_recognition_recordings(recording_id,namespace,creator_key,audio_sha256,audio_bytes,state) VALUES('a','n','c','s',1,'ready')"],
    ["recognition", "shared_recognition_request_nonces", "INSERT INTO shared_recognition_request_nonces VALUES('n','c','o','w',1)"],
  ] as const) {
    open[service].exec(insert);
    await replaced(paths[service], readbackOf(f.reads(service)));
    await refuses("journal_values_nonempty_database", table);
    open[service].exec("DELETE FROM " + table);
    await replaced(paths[service], readbackOf(f.reads(service)));
  }
  await changed("publishing", "journal_values_readback_missing", "a table without a count", (r) => r.splice(at(r, '"owner_releases"'), 1));
  await changed("publishing", "journal_values_readback_missing", "no migration ledger", (r) => r.splice(at(r, "__alchemy"), 1));
  await changed("publishing", "journal_values_tables_changed", "a required table is not listed", (r) => {
    const list = row(r, "sqlite_master");
    list.results = list.results.filter((x: { name: string }) => x.name !== "managed_publishing_registrations");
  });
  await changed("recognition", "journal_values_migrations_changed", "one migration did not run", (r) => row(r, "__alchemy").results.pop());
  await changed("recognition", "journal_values_migrations_changed", "another migration ran", (r) => { row(r, "__alchemy").results[0].hash = "0".repeat(64); });
  await changed("recognition", "journal_values_readback_unconfirmed", "a replica answered", (r) => { row(r, "shared_recognition_events").meta.served_by_primary = false; });
  await changed("recognition", "journal_values_readback_unconfirmed", "a failed query", (r) => { r[at(r, "shared_recognition_events")]!.response.success = false; });
  await changed("recognition", "journal_values_database_changed", "another database name", (r) => { r[0]!.response.result.name = "other-db"; });
  await changed("recognition", "journal_values_readback_foreign", "an unrelated reply", (r) => r.push({ url: base + "/d1/database/other", response: ok({}) }));
  await changed("recognition", "journal_values_readback_ambiguous", "a repeated reply", (r) => r.push(r[0]!));
  await refuses("journal_values_readback_missing", "the two databases exchanged",
    { ...paths, publishing: paths.recognition, recognition: paths.publishing });
  const { verifiedAt } = JSON.parse(await readFile(join(f.stateDir, "deployment-verified.json"), "utf8"));
  await changed("publishing", "journal_values_readback_stale", "one reply from before the deployment", (r) => { r[3]!.capturedAtMs = verifiedAt - 1; });
  await changed("publishing", "journal_values_capture_time_invalid", "a reply from the future", (r) => { r[0]!.capturedAtMs = Date.now() + 3_600_000; });
  await changed("publishing", "journal_values_capture_time_invalid", "a time that is not a number", (r) => { r[0]!.capturedAtMs = "1" as never; });
  await replaced(paths.recognition, readbackOf(f.reads("recognition"), verifiedAt));
  await journalValues(paths); // The time of the receipt itself is not older.
  const untimed = readbackOf(f.reads("recognition"));
  delete (untimed.reads[0] as Partial<Read>).capturedAtMs;
  await replaced(paths.recognition, untimed);
  await refuses("invalid_fields", "a reply without a time");
  await replaced(paths.recognition, readbackOf(f.reads("recognition")));
  await replaced(paths.publishing, { databaseIsEmpty: true });
  await refuses("invalid_fields", "a typed statement");
  await replaced(paths.publishing, readbackOf(f.reads("publishing")));

  for (const name of ["installation.json", "deployment-verified.json"]) {
    const path = join(f.stateDir, name), kept = f.files.path("kept-" + name), text = await readFile(path, "utf8");
    await rename(path, kept);
    await assert.rejects(journalValues(paths), { code: "ENOENT" }, name + " missing");
    await symlink(kept, path);
    await refuses("backend_file_not_canonical", name + " is a symbolic link");
    await rm(path);
    await link(kept, path);
    await refuses("backend_private_file_required", name + " is a hard link");
    await rm(path);
    for (const [value, code] of [["", "journal_values_file_empty"], ["{", "journal_values_file_invalid"]] as const) {
      await replaced(path, value);
      await refuses(code, name);
    }
    await replaced(path, name === "installation.json" ? { ...JSON.parse(text), epoch: hashText("typed") } : { ...JSON.parse(text), planDigest: hashText("other") });
    await refuses(name === "installation.json" ? "invalid_fields" : "journal_values_deployment_changed", name);
    await replaced(path, text);
  }
  const other = await f.files.save("other-config.json", { ...f.config, planId: "other" });
  await refuses("journal_values_installation_changed", "another config", { ...paths, config: other });
  await journalValues(paths); // Every change above was undone.
});

test("the journal command refuses a trailing hyphen, one epoch for both services and another signed anchor", async (t) => {
  const cases = [[{ prefix: "pirate-synthetic-" }, "journal_values_prefix_invalid"], [{ sharedEpoch: true }, "journal_values_epoch_reused"],
    [{ anchor: hashText("typed anchor") }, "journal_values_anchor_changed"]] as const;
  await Promise.all(cases.map(async ([change, message]) => {
    const { paths } = await installation(t, change);
    await assert.rejects(journalValues(paths), { message }, message);
  }));
});

function catalogEvidence() {
  const reads = catalogReads();
  const project = reads[0]!.response.data;
  delete project.access_key;
  project.accessKeySha256 = hashJson({ accessKey });
  return reads;
}

test("the evidence digests need the real files, and every custody field must agree", async (t) => {
  const files = await privateFiles(t), readback = await files.save("readback.json", readbackOf(catalogEvidence(), catalogAt));
  const { associationEvidenceSha256: _, ...stock } = (await syntheticCommunity()).recognitionBody({}).binding;
  const draft = { ...stock, accessKeySha256: hashJson({ accessKey }) };
  const writer = "pirate-synthetic-recognition", other = "pirate-other-recognition";
  const run = (command: string, options: Record<string, string>) =>
    runLaunch(SCRIPT, [command, ...Object.entries(options).flatMap(([name, value]) => ["--" + name, value])]);

  const associated = await run("association", { binding: await files.save("binding.json", draft), readback });
  assert.equal(associated.code, 0, associated.stderr);
  const associationEvidenceSha256 = sha(await readFile(readback));
  assert.deepEqual(JSON.parse(associated.stdout), { ok: true, associationEvidenceSha256 });

  const binding = { ...draft, associationEvidenceSha256 };
  const lists = { httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [] };
  const custody = { schema: "pirate.managed-catalog-custody/1", accountId, installationId, profileHash: hashText("profile"), binding, writer, ...lists };
  const settings = (name: string, ...names: string[]): Read =>
    ({ url: `${base}/workers/scripts/${name}/settings`, response: ok({ bindings: names.map((x) => ({ type: "secret_text", name: x })) }) });
  const queue = (consumer: string) => ({ queue_name: writer + "-jobs", producers: [{ type: "worker", script: writer }], consumers: [{ type: "worker", script_name: consumer }] });
  const mine = [settings(writer, "ACRCLOUD_CATALOG_TOKEN"), settings("pirate-synthetic", "ACRCLOUD_ACCESS_KEY")];
  const inventory = (workers: Read[] = mine, queues: object[] = [queue(writer)], size = 100) => ({
    schema: "pirate.catalog-writer-inventory/1", accountId, installationId, namespace: binding.namespace, projectId: "1", bucketId: "2", writer,
    ...lists, otherCatalogs: [] as object[], reads: timed([
      ...Array.from({ length: Math.ceil(workers.length / size) || 1 }, (_, i) =>
        listed(base + "/workers/workers", workers.map((w) => ({ id: "0".repeat(32), name: w.url.split("/").at(-2) })), i + 1, size)),
      ...workers, listed(base + "/queues", queues)]) as Read[] });

  const stateDir = files.path("state"), receipt = join(stateDir, "deployment-verified.json"), config = {
    profileHash: custody.profileHash, stateDir, accountId, installationId,
    custody: { bindingDigest: hashJson(binding), writers: [writer] },
  };
  await mkdir(stateDir, { mode: 0o700 });
  const paths = { config: await files.save("config.json", config), custody: await files.save("catalog-custody.json", custody), readback, inventory: await files.save("inventory.json", inventory()) };
  const first = await run("custody", paths);
  assert.equal(first.code, 0, first.stderr);
  const evidenceDigest = sha(`{"associationEvidenceSha256":"${associationEvidenceSha256}","inventorySha256":"${sha(await readFile(paths.inventory))}",` +
    `"schema":"pirate.catalog-custody-evidence/1"}`);
  assert.equal(JSON.parse(first.stdout).evidenceDigest, evidenceDigest);
  await replaced(paths.custody, { ...custody, evidenceDigest });
  assert.equal((await custodyEvidence(paths)).evidenceDigest, evidenceDigest);

  const refuses = async (code: string, name: string, change: Partial<Record<keyof typeof paths, unknown>>) => {
    const originals = { config, custody, readback: readbackOf(catalogEvidence(), catalogAt), inventory: inventory() };
    for (const [key, value] of Object.entries(change)) await replaced(paths[key as keyof typeof paths], value);
    await assert.rejects(custodyEvidence(paths), { message: code }, name);
    for (const key of Object.keys(change)) await replaced(paths[key as keyof typeof paths], originals[key as keyof typeof paths]);
  };
  await refuses("journal_values_evidence_changed", "a digest that was typed", { custody: { ...custody, evidenceDigest: hashText("typed") } });
  await replaced(paths.custody, custody);

  // The custody record and inventory can agree with each other but name another installation.
  for (const [label, change] of Object.entries({
    account: { accountId: "c".repeat(32) },
    installation: { installationId: "pirate-another" },
    digest: { custody: { ...config.custody, bindingDigest: hashText("foreign") } },
    writer: { custody: { ...config.custody, writers: [other] } },
    extra: { custody: { ...config.custody, writers: [writer, other] } },
  })) await refuses("journal_values_custody_changed", label, { config: { ...config, ...change } });

  // One changed field at a time, in the inventory and in catalog-custody.json.
  for (const [name, value] of Object.entries({ accountId: "b".repeat(32), installationId: "other-host", namespace: hashText("other"),
    projectId: "3", bucketId: "4", writer: other }))
    await refuses("journal_values_custody_changed", "inventory " + name, { inventory: { ...inventory(), [name]: value } });
  for (const [name, value] of Object.entries({ accountId: "b".repeat(32), installationId: "other-host", writer: other }))
    await refuses("journal_values_custody_changed", "custody " + name, { custody: { ...custody, [name]: value } });
  await refuses("journal_values_custody_changed", "custody namespace", { custody: { ...custody, binding: { ...binding, namespace: hashText("other") } } });
  for (const name of ["projectId", "bucketId"])
    await refuses("journal_values_custody_changed", "custody " + name, { custody: { ...custody, binding: { ...binding, [name]: "7" } } });
  for (const name of Object.keys(lists)) {
    await refuses("journal_values_other_writer", "inventory " + name, { inventory: { ...inventory(), [name]: [other] } });
    await refuses("journal_values_other_writer", "custody " + name, { custody: { ...custody, [name]: [other] } });
  }

  // Writers that only the saved Cloudflare replies show.
  const holder = [settings(writer, "ACRCLOUD_CATALOG_TOKEN"), settings(other, "ACRCLOUD_CATALOG_TOKEN")];
  const declared = (entry: object) => ({ ...inventory(holder), otherCatalogs: [entry] });
  await refuses("journal_values_other_writer", "an undeclared token holder", { inventory: inventory(holder) });
  await refuses("journal_values_other_writer", "another queue consumer", { inventory: inventory(undefined, [queue(other)]) });
  await refuses("journal_values_readback_incomplete", "a cut consumer list", { inventory: inventory(undefined, [{ ...queue(writer), consumers_total_count: 2 }]) });
  await refuses("journal_values_other_catalog_invalid", "a holder of the same bucket", { inventory: declared({ worker: other, projectId: "8", bucketId: "2" }) });
  const missing = inventory();
  await refuses("journal_values_readback_missing", "a Worker without settings", { inventory: { ...missing, reads: missing.reads.filter((r) => !r.url.endsWith("/settings")) } });
  // Every page counts, and a page that may be cut is refused in both lists.
  await replaced(paths.inventory, inventory(mine, undefined, 1));
  assert.equal((await custodyEvidence(paths)).phase, "deployed");
  const second = inventory(mine, undefined, 1);
  await refuses("journal_values_readback_missing", "a first page only", { inventory: { ...second, reads: second.reads.filter((r) => !r.url.endsWith("page=2")) } });
  await refuses("journal_values_other_writer", "a token holder on the second page", { inventory: inventory([mine[0]!, holder[1]!], undefined, 1) });
  for (const list of ["/workers/workers?", "/queues?"]) for (const [name, change] of Object.entries({
    "no result_info": (r: any) => { delete r.result_info; },
    "an empty result_info": (r: any) => { r.result_info = null; },
    "a cut page": (r: any) => { r.result.pop(); },
    "a cut page with a matching count": (r: any) => { r.result.pop(); r.result_info.count -= 1; },
    "another count": (r: any) => { r.result_info.count += 1; },
    "no count": (r: any) => { delete r.result_info.count; },
    "no total": (r: any) => { delete r.result_info.total_count; },
    "a smaller total": (r: any) => { r.result_info.total_count -= 1; },
    "more pages than rows": (r: any) => { r.result_info.total_pages = 2; },
    "another page": (r: any) => { r.result_info.page = 2; },
    "a cursor": (r: any) => { r.result_info.cursor = "next"; },
  })) {
    const cut = inventory(undefined, [queue(writer), { ...queue(writer), queue_name: "other-jobs" }]);
    change(cut.reads.find((r) => r.url.includes(list))!.response);
    await refuses("journal_values_readback_incomplete", list + name, { inventory: cut });
  }

  // The writer and its queue: both absent, both present, or one left over.
  const before = [settings("pirate-unrelated", "OTHER")];
  await replaced(paths.inventory, inventory(before, []));
  const early = await run("custody", paths);
  assert.equal(early.code, 0, early.stderr);
  assert.equal(JSON.parse(early.stdout).phase, "before_deploy");
  await replaced(paths.inventory, inventory([], []));
  assert.equal((await custodyEvidence(paths)).phase, "before_deploy");
  await replaced(paths.inventory, inventory());
  assert.equal((await custodyEvidence(paths)).phase, "deployed");
  await refuses("journal_values_writer_worker_present_without_queue", "only the Worker", { inventory: inventory(mine, [{ ...queue(writer), queue_name: "other-jobs" }]) });
  await refuses("journal_values_writer_queue_present_without_worker", "only the queue", { inventory: inventory(before) });

  // After the deployment, its receipt sets the earliest time and rules out absence.
  const verifiedAt = Date.now();
  await replaced(receipt, { schema: "pirate.managed-web2-deployment-verified/1", profileHash: custody.profileHash, verifiedAt });
  const stale = inventory();
  stale.reads[0]!.capturedAtMs = verifiedAt - 1;
  await refuses("journal_values_readback_stale", "an inventory from before the deployment", { inventory: stale });
  await refuses("journal_values_writer_missing_after_deploy", "no writer after the deployment", { inventory: inventory(before, []) });
  await replaced(paths.inventory, inventory());
  await custodyEvidence(paths);
  await replaced(receipt, { schema: "pirate.managed-web2-deployment-verified/1", profileHash: hashText("other"), verifiedAt });
  await refuses("journal_values_deployment_changed", "the receipt of another package", {});
  await rm(receipt);

  await refuses("journal_values_profile_changed", "custody profileHash", { custody: { ...custody, profileHash: hashText("other") } });
  await refuses("journal_values_profile_changed", "config profileHash", { config: { ...config, profileHash: hashText("other") } });
  await replaced(paths.inventory, declared({ worker: other, projectId: "8", bucketId: "9" }));
  assert.equal((await custodyEvidence(paths)).otherCatalogs.length, 1);
  await replaced(paths.inventory, inventory());

  // The provider's own replies contradict the binding.
  for (const [name, code, change] of [
    ["bucket of another account", "journal_values_catalog_changed", (r: Read[]) => { r[1]!.response.data.uid = 8; }],
    ["index of another bucket", "journal_values_catalog_changed", (r: Read[]) => { r[2]!.response.data.File[0].buckets[0].id = 3; }],
    ["another access key", "journal_values_catalog_changed", (r: Read[]) => { r[0]!.response.data.accessKeySha256 = hashJson({ accessKey: "other" }); }],
    ["no access key", "journal_values_access_key_missing", (r: Read[]) => { delete r[0]!.response.data.accessKeySha256; }],
    ["an empty access key", "journal_values_access_key_missing", (r: Read[]) => { r[0]!.response.data.accessKeySha256 = ""; }],
    ["a reply with more pages", "journal_values_readback_incomplete", (r: Read[]) => { r[2]!.response.meta = { last_page: 2 }; }],
    ["songs in the bucket", "journal_values_nonempty_catalog", (r: Read[]) => { r[1]!.response.data.num = 1; }],
    ["a saved access key", "journal_values_readback_has_secret", (r: Read[]) => { r[0]!.response.data.access_key = accessKey; }],
    ["a saved secret", "journal_values_readback_has_secret", (r: Read[]) => { r[0]!.response.data.access_secret = "synthetic"; }],
    ["another file than the binding names", "journal_values_evidence_changed", (r: Read[]) => { r[0]!.response.data.name = "renamed"; }],
  ] as const) {
    const reads = catalogEvidence();
    change(reads);
    await refuses(code, name, { readback: readbackOf(reads) });
  }

  // The names that the first version let through.
  for (const identifyHost of [".", "..", "host.", ".host", "a..b", "localhost"]) {
    await assert.rejects(associationEvidence({ ...draft, identifyHost }, readback), { message: "journal_values_host_invalid" }, identifyHost);
    await refuses("journal_values_host_invalid", identifyHost, { custody: { ...custody, binding: { ...binding, identifyHost } } });
  }
  await refuses("journal_values_prefix_invalid", "a trailing hyphen", { custody: { ...custody, writer: "pirate-synthetic--recognition" } });

  // Each referenced file has to be there, with content, and not be a link.
  for (const key of ["custody", "readback", "inventory"] as const) {
    const kept = files.path("kept-" + key);
    await rename(paths[key], kept);
    await assert.rejects(custodyEvidence(paths), { code: "ENOENT" }, key);
    await symlink(kept, paths[key]);
    await assert.rejects(custodyEvidence(paths), refusal("backend_file_not_canonical"), key);
    await rm(paths[key]);
    await writeFile(paths[key], "", { mode: 0o600 });
    await assert.rejects(custodyEvidence(paths), refusal("journal_values_file_empty"), key);
    await rm(paths[key]);
    await rename(kept, paths[key]);
  }
  await custodyEvidence(paths); // Every change above was undone.
  const absent = files.path("absent.json"), linked = files.path("linked.json");
  await symlink(paths.inventory, linked);
  assert.deepEqual(await Promise.all([run("custody", { ...paths, inventory: absent }), run("custody", { ...paths, inventory: linked }),
    run("other", paths)]), ["launch_file_missing", "backend_file_not_canonical", "launch_arguments_invalid"].map(refused));
});

test("init-epoch makes both random epochs and their anchors in one new private file", async (t) => {
  const files = await privateFiles(t), output = files.path("journal.json");
  const result = await runLaunch(SCRIPT, ["init-epoch", "--output", output]);
  assert.equal(result.code, 0, result.stderr);
  const text = await readFile(output, "utf8"), made = JSON.parse(text);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, output, sha256: sha(text).slice(2) });
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(made), ["schema", "publishing", "recognition"]);
  for (const service of ["publishing", "recognition"] as const) {
    assert.match(made[service].epoch, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(made[service], { epoch: made[service].epoch, restoreAnchorSha256: emptyStartAnchor(service, made[service].epoch) });
  }
  await initEpoch(files.path("second.json"));
  const again = JSON.parse(await readFile(files.path("second.json"), "utf8"));
  assert.equal(new Set([made, again].flatMap((x) => [x.publishing.epoch, x.recognition.epoch])).size, 4);

  // An existing file or link is never replaced or followed.
  assert.deepEqual(await runLaunch(SCRIPT, ["init-epoch", "--output", output]), refused("launch_output_exists"));
  assert.equal(await readFile(output, "utf8"), text);
  await symlink(files.path("target.json"), files.path("link.json"));
  await assert.rejects(initEpoch(files.path("link.json")), { message: "launch_output_exists" });
  await assert.rejects(stat(files.path("target.json")), { code: "ENOENT" });
});
