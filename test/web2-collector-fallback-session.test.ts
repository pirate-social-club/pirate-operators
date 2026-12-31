/** Signed polls on a site that an update has left again. The updater's own runs are
 * in web2-collector-after-fallback.test.ts and web2-collector-after-rollback.test.ts. Its records are built by hand here,
 * because its fixture has no primary Handshake name. Written down first:
 * 1. The records are accepted, and the session still never opens.
 * 2. A session stays open after its receipt has gone or changed.
 * 3. They change between the two readings of one lookup, and it opens.
 * 4. A file that is only written again ends a session for nothing. */
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, type SignedRecord } from "../deploy/linux/installed-records.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import type { Web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import { collectorHost } from "./fixtures/web2-collector-host.ts";

async function until(what: string, done: () => boolean, reasons: string[]) {
  const end = Date.now() + 10_000;
  while (!done()) {
    assert(Date.now() < end, "never: " + what + " " + JSON.stringify(reasons));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function fallenBack(t: TestContext) {
  const site = await collectorHost(t), { at, host, launch } = site, digest = (letter: string) => letter.repeat(64);
  const record = site.files["plans/web2-original.json"] as SignedRecord<Web2InstallPlan>, plan = record.body;
  const { installationId, durableScope } = plan, { applicationRelease } = launch;
  const original = { schema: "pirate.web2-native-application-original/1", record, release: applicationRelease, trust: host.trust, durableScope };
  const originalDigest = nativeDigest(original);
  const failedUpgrade: Web2NativeUpgrade = { schema: "pirate.web2-native-application-upgrade/1", originalDigest,
    previousGeneration: 1, previousPlanDigest: canonicalDigest(plan), previousReleaseSha256: digest("6"), releaseSha256: digest("7"),
    record: host.sign({ ...plan, generation: 2, enrollment: { schema: "pirate.linux-web2-enrollment-evidence/1",
      transactionHash: "0x" + digest("8") } } as Web2InstallPlan), release: applicationRelease, trust: host.trust, durableScope };
  const upgradeDigest = nativeDigest(failedUpgrade), restoreId = "restore-1";
  for (const path of ["backups", "backups/restore-pin", "backups/gen1", "backups/gen1/control-files",
    "restore-preserved", "restore-preserved/restore-1", "restore-preserved/restore-1/control-files"])
    await mkdir(at("maintenance", path), { mode: 0o700 });
  /** Saves one file of the archive and gives its entry in the list. */
  const put = async (path: string, value: unknown) => {
    const text = JSON.stringify(value) + "\n";
    await site.save("maintenance/" + path, text);
    return { text, size: Buffer.byteLength(text), sha256: hash(text) };
  };
  const shared = { installationId, durableScope, originalDigest, targetGeneration: 2, upgradeDigest };
  const policies = { priorPolicyDigest: digest("a"), successorPolicyDigest: digest("b") };
  const { text: _, ...savedLaunch } = await put("backups/gen1/control-files/web2Launch.json", launch);
  const list = "backups/gen1/web2-pre-migration-backup.json";
  const backup = await put(list, { schema: "pirate.web2-pre-migration-backup/1", ...shared, ...policies, previousGeneration: 1,
    previousReleaseSha256: failedUpgrade.previousReleaseSha256, targetReleaseSha256: failedUpgrade.releaseSha256,
    preservedControlFiles: [{ key: "web2Launch", originalPath: at("plans/web2-launch.json"),
      backupRelPath: "control-files/web2Launch.json", ...savedLaunch }] });
  const backupManifest = { backupManifestPath: at("maintenance", list), backupManifestSha256: backup.sha256 };
  const { text: upgrade, ...savedUpgrade } = await put("restore-preserved/restore-1/control-files/web2-upgrade.json", failedUpgrade);
  const { text: _1, ...savedJournal } = await put("restore-preserved/restore-1/control-files/web2-upgrade-journal.json", {
    schema: "pirate.web2-state-preserving-upgrade-journal/1", phase: "starting", installationId, durableScope, upgradeDigest,
    originalNativeDigest: originalDigest, previousGeneration: 1, targetGeneration: 2, ...policies, ...backupManifest });
  const preserved = await put("restore-preserved/restore-1/web2-preserved-successor.json", {
    schema: "pirate.web2-restore-preserved-successor/1", restoreId, installationId, backupManifestSha256: backup.sha256,
    objectStorageAccounting: { preUpgradeObjectsVerified: 4, postUpgradeAddedObjects: [], postUpgradeObjectsRetainedOnDisk: true },
    controlFiles: [{ label: "web2-upgrade", backupRelPath: "control-files/web2-upgrade.json", ...savedUpgrade },
      { label: "web2-upgrade-journal", backupRelPath: "control-files/web2-upgrade-journal.json", ...savedJournal }] });
  const claim = { ...shared, ...backupManifest, restoreId, restoredGeneration: 1, successorNeverOpened: true,
    preservedSuccessorDir: at("maintenance/restore-preserved/restore-1"), preservedSuccessorManifestSha256: preserved.sha256,
    restoredLaunchDigest: canonicalDigest(launch) };
  const receipt = "plans/web2-restore-completed.json", pin = "maintenance/backups/restore-pin/web2-restore-current.json";
  /** The two records and the pin, as the updater writes them last. */
  async function restore(restoredAt = "2026-12-31T00:00:00.000Z") {
    const text = JSON.stringify({ schema: "pirate.web2-pre-migration-restore-completed/1", restoredAt, ...claim, ...policies, failedUpgrade,
      preUpgradeObjectsVerified: 4, postUpgradeAddedObjects: [], postUpgradeObjectsRetainedOnDisk: true,
      queueState: { sqliteFilesChecked: 1, pendingMessages: 0, deadMessages: 0, pendingAlarms: 0 }, rewoundDatabaseNote: "rewound" }) + "\n";
    await site.save("plans/web2-original-native.json", JSON.stringify(original) + "\n");
    await site.save(receipt, text);
    await site.save(pin, JSON.stringify({ schema: "pirate.web2-restore-pin/1", state: "active", ...claim, receiptSha256: hash(text) }) + "\n");
  }
  await restore();
  return { site, restore, receipt, pin, list, backup: backup.text, upgrade, upgradeDigest, marker: "maintenance/backups/upgrade-opened" };
}
const unfinished = "operation_unfinished_or_unsupported", unverified = "restore_not_verified", opened = "new_version_may_have_opened";

test("signed polls follow a fallback, and each change of its records ends them", { timeout: 60_000 }, async t => {
  const { site, restore, receipt, pin, list, backup, upgrade, upgradeDigest, marker } = await fallenBack(t), app = await site.boot();
  const { collector, close } = site.collect(true);
  const changes: Array<[reason: string, change: () => Promise<unknown>]> = [
    [unverified, () => rm(site.at(receipt))],
    [unverified, () => site.save(receipt, "{")],
    [unverified, () => rm(site.at(pin))],
    [unverified, () => site.save("maintenance/" + list, backup + " ")],
    [unverified, () => rm(site.at("maintenance/restore-preserved/restore-1/control-files/web2-upgrade.json"))],
  ];
  changes.push([unverified, async () => {
    await mkdir(site.at(marker), { mode: 0o700 });
    await site.save(join(marker, "web2-upgrade-opened-" + upgradeDigest + ".json"), "{}");
  }]);
  // Another receipt that holds as well ends the session too, and then counts.
  changes.push(["installation_changed", () => restore("2026-12-31T01:00:00.000Z")]);
  for (const [i, [reason, change]] of changes.entries()) {
    const { sessions, entries } = app, polls = site.polls.length, running = collector.run();
    void running.catch(() => {});
    await until("polls before change " + i, () => app.sessions === sessions + 1 && app.entries > entries + 2 && site.polls.length > polls + 2, site.reasons);
    await change();
    assert.equal(await running, "drained", "change " + i);
    assert(!app.open && !existsSync(site.socket), "change " + i);
    assert.equal(site.reasons.at(-1), reason, "change " + i);
    if (reason === "installation_changed") continue;
    assert.equal(await collector.run(), "disabled", "change " + i);
    assert.equal(app.sessions, sessions + 1, "change " + i);
    await rm(site.at(marker), { recursive: true, force: true });
    await site.save("maintenance/" + list, backup);
    await site.save("maintenance/restore-preserved/restore-1/control-files/web2-upgrade.json", upgrade);
    await restore();
  }
  // Written again with the same text: verified once more, and nothing ends.
  const running = collector.run(), { sessions } = app;
  await until("the last session", () => app.sessions === sessions + 1 && app.open, site.reasons);
  const { verified } = site.evidence;
  await site.save("maintenance/" + list, backup);
  await until("another verification", () => site.evidence.verified > verified, site.reasons);
  const { entries } = app;
  await until("more polls", () => app.entries > entries + 2, site.reasons);
  assert.equal(app.sessions, sessions + 1);
  await close();
  assert.equal(await running, "drained");
});

test("a receipt that goes or changes between the two readings of a lookup opens nothing", { timeout: 60_000 }, async t => {
  const { site, restore, receipt } = await fallenBack(t), app = await site.boot(), { collector, close } = site.collect(true);
  for (const [reason, change] of [[unverified, () => rm(site.at(receipt))],
    ["changed_while_reading", () => restore("2026-12-31T01:00:00.000Z")]] as const) {
    // The chain is asked after the first reading and before the second.
    const silence = Promise.withResolvers<void>(), { verified } = site.evidence;
    site.chain.silence = silence.promise;
    const running = collector.run();
    await until("the first reading", () => site.chain.pending > 0, site.reasons);
    assert(site.evidence.verified > verified);
    await change();
    site.chain.silence = undefined;
    silence.resolve();
    assert.equal(await running, "disabled");
    assert.equal(site.reasons.at(-1), reason);
    assert.equal(app.sessions, 0, reason);
    await restore();
  }
  void collector.run().catch(() => {});
  await until("a session with both readings equal", () => app.entries > 2, site.reasons);
  await close();
});

test("signed polls follow a rollback, and later evidence ends them or keeps them from opening", { timeout: 60_000 }, async t => {
  const { site, receipt, pin, marker } = await fallenBack(t), native = "plans/web2-original-native.json";
  // A rollback leaves the original alone, and neither a receipt nor its pin.
  await rm(site.at(receipt));
  await rm(site.at("maintenance/backups/restore-pin"), { recursive: true });
  const text = await readFile(site.at(native), "utf8"), app = await site.boot(), { collector, close } = site.collect(true);
  const add = async (path: string) => {
    await mkdir(dirname(site.at(path)), { mode: 0o700, recursive: true });
    await site.save(path, "{}");
  };
  const changes: Array<[reason: string, path: string]> = [[unverified, native], [opened, receipt], [unverified, pin],
    [unverified, join(marker, "web2-upgrade-opened-" + "7".repeat(64) + ".json")], [unfinished, "plans/web2-upgrade-journal.json"]];
  async function undo(path: string) {
    if (path === native) return site.save(native, text);
    await rm(site.at(path.startsWith("plans/") ? path : dirname(path)), { recursive: true });
  }
  for (const [reason, path] of changes) {
    const { sessions, entries } = app, polls = site.polls.length, running = collector.run();
    void running.catch(() => {});
    await until("polls before " + path, () => app.sessions === sessions + 1 && app.entries > entries + 2 && site.polls.length > polls + 2, site.reasons);
    await add(path);
    assert.equal(await running, "drained", path);
    assert(!app.open && !existsSync(site.socket), path);
    assert.equal(site.reasons.at(-1), reason, path);
    await undo(path);

    // The same change between the two readings of a lookup.
    const silence = Promise.withResolvers<void>(), { verified } = site.evidence;
    site.chain.silence = silence.promise;
    const opening = collector.run();
    await until("the first reading before " + path, () => site.chain.pending > 0, site.reasons);
    assert(site.evidence.verified > verified, path);
    await add(path);
    site.chain.silence = undefined;
    silence.resolve();
    assert.equal(await opening, "disabled", path);
    assert.equal(site.reasons.at(-1), reason, path);
    assert.equal(app.sessions, sessions + 1, path);
    await undo(path);
  }
  await close();
});
