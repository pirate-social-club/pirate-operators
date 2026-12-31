import assert from "node:assert/strict";
import test from "node:test";
import { verifyMailboxStack } from "../harness/managed-install-stack.ts";
import { verifyMailboxVersion } from "../harness/managed-install-cloud.ts";
import { requireSameDeployment, verifyManagedWeb2DeploymentReadback, type DeploymentVerifiedReceipt,
  type LoadedManagedWeb2Package } from "../harness/managed-web2-operations.ts";
import { hashText } from "../packages/community/common.ts";
import { recognitionWorkerVersion } from "./fixtures/recognition-worker-version.ts";

const name = "RECOGNITION_MAILBOX", type = "durable_object_namespace";
const declared = { name, type, className: "Mailbox", storage: "sqlite" };
const rows = (...bindings: unknown[]) => bindings.map(binding => ({ action: "create", data: { bindings: [binding] } }));
const saved = (...bindings: unknown[]) => rows(...bindings).map(({ data }) => ({ data }));
const persisted = { bindings: saved(declared) };
const namespaceId = "fixture-namespace", scriptName = "fixture-recognition";
const binding = { name, type, class_name: "Mailbox", namespace_id: namespaceId };
const live = { type: "durable-object", storage: "sqlite" };
// The real answer has no migration tag. `tagged` is what an older or later Worker might have.
const answer = recognitionWorkerVersion(scriptName, namespaceId);
const version = { ...answer, bindings: [binding] }, tagged = { ...version, migration_tag: "fixture-tag" };

const summary = { created: [], updated: [], deleted: [], renamed: [], transferred: [], transfer_pending: [],
  removable_entries: [], info: [], warnings: [] };

test("only the selected recognition plan can create a local SQLite mailbox", () => {
  const plan = (...items: unknown[]) => verifyMailboxStack(true, { plan: rows(...items) });
  plan({ name: "DB", type: "d1" }, declared);
  plan({ ...declared, scriptName: undefined, transferredFrom: undefined });
  for (const change of [{ name: "OTHER" }, { type: "plain_text" }, { className: "Other" },
    { scriptName: "other" }, { transferredFrom: ["other"] }, { storage: "legacy-kv" }])
    assert.throws(() => plan({ ...declared, ...change }), /install_mailbox/);
  assert.throws(() => plan(), /install_mailbox/);
  assert.throws(() => plan(declared, declared), /install_mailbox/);
  assert.throws(() => verifyMailboxStack(true, { plan: [{ ...rows(declared)[0], action: "update" }] }), /install_mailbox/);
});

test("a container cannot be attached through another row or through the version", () => {
  const containers = [{ className: "Mailbox" }];
  const extra = { action: "create", data: { containers } };
  const attached = { action: "create", data: { bindings: [declared], containers } };
  for (const plan of [[attached], [...rows(declared), extra], [extra, ...rows(declared)]])
    assert.throws(() => verifyMailboxStack(true, { plan }), /install_mailbox/);
  assert.throws(() => verifyMailboxStack(false, { plan: [extra] }), /install_mailbox/);
  assert.throws(() => read(namespaceId, { ...version, containers: [{ class_name: "Mailbox" }] }), /install_mailbox/);
});

test("recovery verifies resolved bindings even with the expected namespace map", () => {
  const namespaces = { Mailbox: namespaceId };
  for (const bindings of [[], saved({ ...declared, scriptName: "other" }), saved(declared, declared),
    [...saved(declared), { data: { containers: [{ className: "Other" }] } }]])
    assert.throws(() => verifyMailboxStack(true, { bindings, namespaces }), /install_mailbox/);
  assert.throws(() => verifyMailboxStack(false, { ...persisted, namespaces: {} }), /install_mailbox/);
});

test("publishing and ordinary recognition retain no mailbox field or Durable Object", () => {
  const ordinary = { name: "DB", type: "d1" };
  verifyMailboxStack(false, { plan: rows(ordinary) });
  assert.deepEqual(verifyMailboxStack(false, { bindings: saved(ordinary), namespaces: {} }), {});
  assert.deepEqual(verifyMailboxVersion(false, { name: scriptName }, { bindings: [ordinary] }), {});
  assert.throws(() => verifyMailboxStack(false, { plan: rows(declared) }), /install_mailbox/);
  assert.throws(() => verifyMailboxStack(false, { bindings: saved(ordinary), namespaces: { Mailbox: namespaceId } }), /install_mailbox/);
  for (const data of [version, { bindings: [], exports: version.exports }, { bindings: [{ name, type: "plain_text" }] },
    { bindings: [{ ...binding, name: "OTHER" }] }])
    assert.throws(() => verifyMailboxVersion(false, { name: scriptName }, data), /install_mailbox/);
});

test("ordinary Workers allow empty metadata and Worker exports but no independent Durable Object evidence", () => {
  const bindings = [{ name: "DB", type: "d1" }];
  verifyMailboxStack(false, { plan: [{ action: "create", data: { bindings, containers: [] } }] });
  for (const name of ["fixture", scriptName]) {
    const inspect = (fields: object) => verifyMailboxVersion(false, { name }, { bindings, ...fields });
    assert.deepEqual(inspect({ exports: null, migration_tag: null, migrations: null, containers: null }), {});
    assert.deepEqual(inspect({ exports: { default: { type: "worker" } }, containers: [] }), {});
    assert.deepEqual(inspect({ exports: {}, migrations: { steps: [] }, exports_reconciliation: summary }), {});
    for (const fields of [{ migration_tag: "unexpected" }, { containers: [{ class_name: "Other" }] },
      { migrations: { new_sqlite_classes: ["Other"] } }, { exports_reconciliation: { ...summary, created: ["Other"] } }])
      assert.throws(() => inspect(fields), /install_mailbox/);
  }
});

function read(id: string, data: unknown) {
  const worker = { name: scriptName, ...verifyMailboxStack(true, { ...persisted, namespaces: { Mailbox: id } }) };
  return verifyMailboxVersion(true, worker, data);
}

test("clean reconciliation preserves ordinary, newly created and updated mailbox readback", () => {
  for (const exports_reconciliation of [null, summary])
    assert.deepEqual(verifyMailboxVersion(false, { name: scriptName }, { bindings: [], exports_reconciliation }), {});
  for (const exports_reconciliation of [null, summary, { ...summary, created: ["Mailbox"] }, { ...summary, updated: ["Mailbox"] }])
    assert.deepEqual(read(namespaceId, { ...version, exports_reconciliation }), {
      mailbox: { scriptName, className: "Mailbox", storage: "sqlite", namespaceId },
    });
});

test("ordinary and selected readback require empty warnings and info when reconciliation is reported", () => {
  const warning = (scenario: string) => ({ class: "Mailbox", namespace_id: namespaceId, scenario, message: "Conflict" });
  const { warnings, info, ...changes } = summary;
  for (const exports_reconciliation of [
    { ...summary, warnings: [warning("storage_type_mismatch")] },
    { ...summary, warnings: [warning("container_wiring_inconsistent")] },
    { ...summary, info: [{ class: "Mailbox", message: "Unverified", scenario: "unknown" }] },
    { ...changes, info }, { ...changes, warnings },
    { ...summary, warnings: null }, { ...summary, info: null },
    { ...summary, warnings: { length: 0 } }, { ...summary, info: "" },
  ]) {
    assert.throws(() => verifyMailboxVersion(false, { name: scriptName }, { bindings: [], exports_reconciliation }),
      /install_mailbox_version_changed/);
    assert.throws(() => read(namespaceId, { ...version, exports_reconciliation }), /install_mailbox_version_changed/);
  }
});

// Cloudflare gives no tag for a declarative export. Demanding one stopped an
// installation after everything was created. The other proofs must all remain.
test("the real answer without a migration tag proves the mailbox, and a reported tag must be text", () => {
  const proof = { scriptName, className: "Mailbox", storage: "sqlite", namespaceId };
  assert(!Object.hasOwn(answer, "migration_tag"));
  assert.deepEqual(read(namespaceId, answer), { mailbox: proof });
  assert.deepEqual(read(namespaceId, tagged), { mailbox: { ...proof, migrationTag: "fixture-tag" } });
  for (const migration_tag of ["", " ", " fixture-tag", null, 0, 1, false, [], {}])
    assert.throws(() => read(namespaceId, { ...answer, migration_tag }), /install_mailbox_version_changed/);
  const others = answer.bindings.filter(b => b.name !== name);
  for (const data of [{ ...answer, exports: undefined }, { ...answer, exports: {} }, { ...answer, bindings: others },
    { ...answer, exports: { Mailbox: { type: "durable-object" } } }, { ...answer, exports: { Mailbox: { storage: "sqlite" } } },
    { ...answer, bindings: [...others, { ...binding, namespace_id: undefined }] }])
    assert.throws(() => read(namespaceId, data), /install_mailbox_version_changed/);
  assert.throws(() => read("other", answer), /install_mailbox_version_changed/);
});

test("a version must prove the installed namespace, local class and storage", () => {
  for (const namespaces of [{}, { Other: namespaceId }, { Mailbox: namespaceId, Other: "extra" }, { Mailbox: "" }])
    assert.throws(() => verifyMailboxStack(true, { ...persisted, namespaces }), /install_mailbox/);
  const changed = (change: object) => ({ ...version, bindings: [{ ...binding, ...change }] });
  for (const data of [{ ...version, bindings: [] }, { ...version, bindings: [binding, binding] },
    { ...version, bindings: [binding, { ...binding, name: "ALIAS" }] },
    changed({ type: "plain_text" }), changed({ class_name: "Other" }), changed({ namespace_id: "other" }),
    changed({ namespace_id: null }), changed({ script_name: "other" }), changed({ environment: "other" }),
    changed({ dispatch_namespace: "other" }),
    { ...version, migrations: { steps: [{ new_classes: ["Other"] }] } },
    { ...version, exports_reconciliation: { ...summary, updated: ["Other"] } },
    { ...version, exports_reconciliation: { ...summary, transfer_pending: [{ class: "Mailbox", from: "other" }] } },
    { ...version, exports: undefined }, { ...version, exports: { Mailbox: live, Other: live } },
    ...[{ type: "worker" }, { storage: "legacy-kv" }, { state: "expecting-transfer" }, { container: "other" },
      { transfer_from: "other" }]
      .map(change => ({ ...version, exports: { Mailbox: { ...live, ...change } } }))])
    assert.throws(() => read(namespaceId, data), /install_mailbox/);
});

// The saved receipt is checked again on every later command, also after an update.
test("a saved readback needs the mailbox proof, and its tag only when one was reported", () => {
  const prefix = "fixture", bundles = [hashText("publishing"), hashText("recognition")], migrationsApplied = ["one", "two", "three", "four"];
  const loaded = { profile: { prefix, recognitionPolicy: {}, bundles: bundles.map(sha256 => ({ sha256 })), migrations: ["one"],
    admissionMigrationName: "two", admissionWindowRotationMigrationName: "three", recognitionMigrationName: "four" } } as unknown as LoadedManagedWeb2Package;
  const { mailbox } = read(namespaceId, answer);
  const check = (change: object) => verifyManagedWeb2DeploymentReadback(loaded, JSON.parse(JSON.stringify({
    publishingWorker: { name: prefix, versionId: "one", bundleSha256: bundles[0], bindings: ["DB", "MEDIA", "JOBS"] },
    recognitionWorker: { name: scriptName, versionId: "two", bundleSha256: bundles[1],
      bindings: answer.bindings.map(b => b.name), mailbox: { ...mailbox, ...change } },
    publishingDatabase: { id: "one", name: "fixture-db", migrationsApplied },
    recognitionDatabase: { id: "two", name: "fixture-recognition-db", migrationsApplied },
    mediaBucket: { name: "fixture-media", publicAccess: false },
  })));
  check({});
  check({ migrationTag: "fixture-tag" });
  for (const change of [{ migrationTag: "" }, { migrationTag: " " }, { migrationTag: null }, { migrationTag: 1 }, { migrationTag: {} },
    { namespaceId: undefined }, { namespaceId: " " }, { storage: "legacy-kv" }, { className: "Other" }, { scriptName: "other" }])
    assert.throws(() => check(change), /managed_mailbox_readback_required/);
});

test("even a consistent replacement of state and version must match the first deployment receipt", () => {
  const proof = read(namespaceId, version);
  assert.deepEqual(read(namespaceId, { ...version, containers: [], exports_reconciliation: { ...summary, created: ["Mailbox"] },
    bindings: [{ ...binding, script_name: scriptName }],
    exports: { default: { type: "worker" }, Mailbox: { ...live, container: null } } }), proof);
  const worker = { name: "fixture", bindings: ["DB"], versionId: "fixture-version", bundleSha256: hashText("bundle") };
  const receipt: DeploymentVerifiedReceipt = {
    schema: "pirate.managed-web2-deployment-verified/1", profileHash: hashText("profile"), planDigest: hashText("plan"),
    publishingWorker: worker, recognitionWorker: { ...worker, name: scriptName, bindings: [name], ...proof },
    publishingDatabase: { name: "fixture-db", id: "one", migrationsApplied: [] },
    recognitionDatabase: { name: "fixture-recognition-db", id: "two", migrationsApplied: [] },
    mediaBucket: { name: "fixture-media", publicAccess: false }, recoveredFromInterruptedDeploy: false, verifiedAt: 1,
  };
  const check = (next: ReturnType<typeof read>) => requireSameDeployment(receipt,
    { ...receipt, recognitionWorker: { ...receipt.recognitionWorker, ...next } });
  check(read(namespaceId, { ...version, exports: { Mailbox: { ...live, state: "created" } } }));
  assert.throws(() => check(read("other", { ...version, bindings: [{ ...binding, namespace_id: "other" }] })),
    /install_deployment_changed/);
  // Without a tag in the receipt a later one is a change, and the other way round.
  assert.throws(() => check(read(namespaceId, tagged)), /install_deployment_changed/);
  Object.assign(receipt.recognitionWorker, read(namespaceId, tagged));
  check(read(namespaceId, tagged));
  assert.throws(() => check(read(namespaceId, { ...version, migration_tag: "another" })), /install_deployment_changed/);
  const { mailbox } = read(namespaceId, version);
  assert.throws(() => check({ mailbox }), /install_deployment_changed/);
});
