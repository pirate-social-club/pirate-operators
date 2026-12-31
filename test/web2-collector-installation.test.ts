// Any missing record, unfinished journal or unsupported state must keep the
// collector closed with one plain reason, and reading must change nothing.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalDigest, readPrivateBytes, signRecord } from "../deploy/linux/installed-records.ts";
import { readFileNow } from "../deploy/linux/private-files-now.ts";
import {
  CollectorClosed, collectorHolds, collectorInstallationBytes, readCollectorInstallation, type CollectorInstallationFiles,
} from "../deploy/linux/web2-collector-installation.ts";

const plans = "plans", admission = "admission", wizard = "plans/wizard", maintenance = "state/maintenance";

async function installation(t: TestContext, generation = 1) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "collector-files-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of [plans, admission, wizard, "state", maintenance]) await mkdir(join(root, path), { mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "fixture", spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const sign = <T>(body: T) => signRecord(body, trust, privateKey.export({ type: "pkcs8", format: "der" }));
  const plan = { schema: "pirate.linux-web2-install-plan/1", planId: "plan", installationId: "fixture",
    targetDigest: "a".repeat(64), generation };
  const save = (path: string, value: unknown) => writeFile(join(root, path),
    typeof value === "string" ? value : JSON.stringify(value) + "\n", { mode: 0o600 });
  const { planId, installationId, targetDigest } = plan;
  await save("plans/web2-original.json", sign(plan));
  await save("plans/web2-start-intent.json", { planId, planDigest: canonicalDigest(plan), targetDigest, installationId });
  await save("plans/web2-launch.json", { schema: "pirate.linux-web2-launch/1" });
  await save("admission/web2-host-admission.json", sign({ installationId }));
  await save("admission/web2-publishing-activation.json", '{"kind":"publishing"}\n');
  await save("admission/web2-private-practice-activation.json", '{"kind":"practice"}\n');
  await save("plans/web2-publishing-activation-applied.json", '{"applied":"publishing"}\n');
  await save("plans/web2-private-practice-activation-applied.json", '{"applied":"practice"}\n');
  const files: CollectorInstallationFiles = { planDirectory: join(root, plans), wizardDirectory: join(root, wizard),
    maintenanceDirectory: join(root, maintenance), currentAdmissionFile: join(root, "admission/web2-host-admission.json"), trust };
  return { root, files, save };
}
const closed = (reason: string) => (error: unknown) => {
  assert(error instanceof CollectorClosed, String(error));
  assert.equal(error.message, reason);
  return true;
};

test("a finished first installation gives its exact bytes and stays untouched", async t => {
  const { root, files } = await installation(t);
  const list = () => readdir(root, { recursive: true });
  const before = (await list()).sort();
  const reading = await readCollectorInstallation(files);
  assert.equal(reading.activation, '{"kind":"publishing"}\n');
  assert.deepEqual(reading.practice, { text: '{"kind":"practice"}\n', applied: '{"applied":"practice"}\n' });
  assert.equal(reading.applied, '{"applied":"publishing"}\n');
  assert.deepEqual((await list()).sort(), before);
});

for (const [path, reason] of [
  ["plans/web2-original.json", "installation_not_prepared"],
  ["plans/web2-start-intent.json", "installation_not_started"],
  ["plans/web2-launch.json", "installation_not_launched"],
  ["admission/web2-host-admission.json", "admission_missing"],
  ["admission/web2-publishing-activation.json", "publishing_not_activated"],
  ["admission/web2-private-practice-activation.json", "practice_not_activated"],
  ["plans/web2-publishing-activation-applied.json", "publishing_not_applied"],
  ["plans/web2-private-practice-activation-applied.json", "practice_not_applied"],
] as const) test("without " + path + " it is closed as " + reason, async t => {
  const { root, files } = await installation(t);
  await rm(join(root, path));
  await assert.rejects(readCollectorInstallation(files), closed(reason));
});

for (const path of [
  "plans/web2-upgrade.json", "plans/web2-upgrade-journal.json", "plans/web2-upgrade-completed.json",
  "plans/web2-restore-completed.json", "plans/web2-restore-journal.json", "plans/web2-return.json",
  "plans/web2-renewal-cutover.json", "plans/web2-publishing-activation-restart.json",
  "plans/web2-private-practice-activation-restart.json", "plans/.web2-applied.tmp-1",
  "plans/wizard/web2-renewal-draft.json", "state/maintenance/maintenance-guard.json", "state/returned",
]) test("even an empty " + path + " keeps it closed", async t => {
  const { files, save } = await installation(t);
  await save(path, "");
  assert.equal((await collectorHolds(files)).length, 1);
  await assert.rejects(readCollectorInstallation(files), closed("operation_unfinished_or_unsupported"));
});

test("an empty original record keeps it closed, because what an update left is verified", async t => {
  const { files, save } = await installation(t);
  await save("plans/web2-original-native.json", "");
  await assert.rejects(readCollectorInstallation(files), closed("restore_not_verified"));
});

test("another generation, another start or an empty activation keeps it closed", async t => {
  await assert.rejects(readCollectorInstallation((await installation(t, 2)).files), closed("installation_not_first_generation"));
  const { files, save } = await installation(t);
  await save("admission/web2-private-practice-activation.json", "");
  await assert.rejects(readCollectorInstallation(files), closed("practice_not_activated"));
  await save("plans/web2-start-intent.json", { planId: "other" });
  await assert.rejects(readCollectorInstallation(files), closed("start_intent_changed"));
});

test("the pass on one thread sees every file and every unfinished operation", async t => {
  const { root, files, save } = await installation(t), before = collectorInstallationBytes(files);
  const same = () => canonicalDigest(collectorInstallationBytes(files).map(b => b.toString("hex"))) ===
    canonicalDigest(before.map(b => b.toString("hex")));
  assert(same());
  const paths = (await readdir(root, { recursive: true })).filter(path => path.endsWith(".json"));
  assert.equal(paths.length, 8);
  for (const path of paths) {
    const text = await readFile(join(root, path), "utf8");
    await save(path, text.trimEnd() + " ");
    assert(!same(), path);
    await rm(join(root, path));
    assert.throws(() => collectorInstallationBytes(files), { code: "ENOENT" }, path);
    await save(path, text);
    assert(same(), path);
  }
  for (const path of ["plans/web2-return.json", "plans/wizard/web2-renewal-1.json", "state/maintenance/maintenance-guard.json", "state/returned"]) {
    await save(path, "");
    assert(!same(), path);
    await rm(join(root, path));
  }
  assert(same());
});

test("the pass on one thread refuses what the shared reader refuses", async t => {
  const { root, save } = await installation(t), at = (name: string) => join(root, name);
  await save("good", "text");
  assert.deepEqual(readFileNow(at("good")), await readPrivateBytes(at("good")));
  await save("open", "text");
  await chmod(at("open"), 0o644);
  await save("twice", "text");
  await link(at("twice"), at("again"));
  await symlink(at("good"), at("link"));
  await save("large", "x".repeat(11));
  for (const [name, reason] of [["open", /backend_private_file_required/], ["twice", /backend_private_file_required/],
    ["link", /backend_file_not_canonical/], ["plans", /backend_private_file_required/], ["large", /backend_file_changed/],
    ["missing", /ENOENT/]] as const) {
    await assert.rejects(readPrivateBytes(at(name), 10), reason, name);
    assert.throws(() => readFileNow(at(name), 10), reason, name);
  }
  assert.equal(readFileNow(at("open"), 10, true).toString(), "text");
});
