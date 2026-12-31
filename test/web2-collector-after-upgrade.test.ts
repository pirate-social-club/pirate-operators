/** Posting after a finished update, with the updater itself. Written down first:
 * 1. The records of a finished update keep the site closed for good.
 * 2. One failed attempt leaves a record that closes it after the next update.
 * 3. A record is missing, foreign or changed, and it answers all the same.
 * 4. A version was open and was given up, and a later update hides that.
 * 5. The receipts of the update name another container than the applied ones. */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { CollectorClosed, readCollectorInstallation } from "../deploy/linux/web2-collector-installation.ts";
import type { CompletedWeb2UpgradeReceipt, UpgradePredecessor } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import { collectorUpdater } from "./fixtures/web2-collector-updater.ts";

type Site = Awaited<ReturnType<typeof collectorUpdater>>;
const unfinished = "operation_unfinished_or_unsupported", unverified = "upgrade_not_verified", opened = "new_version_may_have_opened";
const timeout = 400_000, digest = "7".repeat(64);
const json = async <T>(path: string) => JSON.parse(await readFile(path, "utf8")) as T;
const refuse = async ({ f }: Site, step: "create" | "start") => f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: step });
const predecessors = async ({ f }: Site) => (await readdir(f.dirs.plan)).filter(name => name.startsWith("web2-upgrade-predecessor-"));

/** The reading must be of the update that runs now. */
async function updated(site: Site, generation: number) {
  const { reading, container } = await site.answers(), { upgrade, launch, record } = reading;
  assert(upgrade);
  const verified = await web2NativeUpgrade(upgrade.text, upgrade.original);
  assert.equal(verified.upgrade.record.body.generation, generation);
  assert.equal(verified.upgradeDigest, launch.upgradeDigest);
  assert.equal(upgrade.active.upgradeDigest, launch.upgradeDigest);
  assert.equal(upgrade.active.originalNativeDigest, nativeDigest(verified.original));
  assert.equal(record.body.generation, 1);
  assert(site.present());
  return { reading, container };
}

/** Each change closes the site and shows in the next pass, and its end opens it again. */
async function refusals(site: Site, changes: Array<[what: string, reason: string, path: string, value: unknown]>) {
  const seen = site.present(), { bytes } = await readCollectorInstallation(site.files);
  assert(seen);
  for (const [what, reason, path, value] of changes) {
    const before = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { assert.equal(error.code, "ENOENT"); });
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (value === undefined) await rm(path); else await site.save(path, value);
    assert.notEqual(site.present(), seen, what);
    await site.closed(reason, what);
    if (before === undefined) await rm(path); else await site.save(path, before);
    assert.equal(site.present(), seen, what);
    assert.equal((await readCollectorInstallation(site.files)).bytes, bytes, what);
  }
}

test("a site can post after a finished update, and only with all of its records", { timeout }, async t => {
  const site = await collectorUpdater(t), { f, files, at, upgrade, closed, answers, present } = site, first = await answers();
  assert.equal(first.reading.upgrade, undefined);
  await assert.rejects(upgrade(async phase => {
    // Every point at which it could be cut off, up to the last one.
    await closed(unfinished, phase);
    if (phase === "completed") throw Error("cut off");
  }), /cut off/);
  await closed(unfinished, "cut off at the end");
  assert.equal((await upgrade()).generation, 2);
  const { container } = await updated(site, 2);
  assert.notEqual(container, first.container);

  // A service that was not told about updates keeps every such site closed.
  await assert.rejects(readCollectorInstallation({ ...files, completedUpgrade: undefined }), { message: unfinished });

  const receipt = await json<CompletedWeb2UpgradeReceipt>(at("web2-upgrade-completed.json"));
  const launch = await json<object>(at("web2-launch.json")), record = await json<object>(at("web2-upgrade.json"));
  const applied = at("web2-publishing-activation-applied.json"), appliedNow = await json<{ containers: object[] }>(applied);
  const backups = join(f.dirs.maintenance, "backups"), marker = join(backups, "upgrade-opened/web2-upgrade-opened-" + receipt.upgradeDigest + ".json");
  const opening = await json<object>(marker), pin = join(backups, "restore-pin/web2-restore-current.json");
  const { installationId, durableScope, originalDigest, upgradeDigest } = receipt;
  const cleared = { schema: "pirate.web2-restore-pin/1", state: "cleared", installationId, durableScope, originalDigest,
    clearedAtGeneration: 2, clearedByUpgradeDigest: upgradeDigest };
  const pinned = { ...receipt.activationPin!, successorContainers: receipt.activationPin!.successorContainers!.map(row => ({ ...row, id: digest })) };
  await refusals(site, [
    ["no receipt", unfinished, at("web2-upgrade-completed.json"), undefined],
    ["no update", unfinished, at("web2-upgrade.json"), undefined],
    ["no original", unfinished, at("web2-original-native.json"), undefined],
    ["half a receipt", unverified, at("web2-upgrade-completed.json"), "{"],
    ["another update", unverified, at("web2-upgrade.json"), { ...record, previousReleaseSha256: digest }],
    ["another original", unverified, at("web2-original-native.json"), { ...f.gen1OriginalNative, durableScope: digest }],
    ["a receipt of another generation", unverified, at("web2-upgrade-completed.json"), { ...receipt, generation: 3 }],
    ["a receipt of another policy", unverified, at("web2-upgrade-completed.json"), { ...receipt, successorPolicyDigest: digest }],
    ["a receipt of another container", unverified, at("web2-upgrade-completed.json"), { ...receipt, activationPin: pinned }],
    ["an applied receipt of another container", unverified, applied, { ...appliedNow, containers: appliedNow.containers.map(row => ({ ...row, id: digest })) }],
    ["a launch file of another generation", unverified, at("web2-launch.json"), { ...launch, minimumGeneration: 1 }],
    ["a launch file without the update", unverified, at("web2-launch.json"), { ...launch, upgradeDigest: undefined }],
    ["no opened marker", unverified, marker, undefined],
    ["an opened marker of another policy", unverified, marker, { ...opening, priorPolicyDigest: digest }],
    ["an opened marker without its time", unverified, marker, { ...opening, openedAt: undefined }],
    ["an opened marker of another version", opened, join(dirname(marker), "web2-upgrade-opened-" + digest + ".json"), opening],
    ["the pin of a restore", unverified, pin, { ...cleared, state: "active" }],
    ["a pin that another update cleared", unverified, pin, { ...cleared, clearedByUpgradeDigest: digest }],
    ["a foreign predecessor", unverified, at("web2-upgrade-predecessor-" + digest + ".json"), { upgrade: record, receipt }],
    ...["web2-upgrade-journal.json", "web2-upgrade-staged.json", "web2-upgrade-prior-launch.json", "web2-restore-journal.json",
      "web2-restore-completed.json", "web2-upgrade-predecessor-1.json", "web2-renewal-cutover.json", "web2-publishing-activation-restart.json",
      "web2-private-practice-activation-restart.json", "web2-return.json", ".web2-upgrade.json.tmp"]
      .map((name): [string, string, string, unknown] => [name, unfinished, at(name), ""]),
    ["a maintenance guard", unfinished, join(f.dirs.maintenance, "maintenance-guard.json"), ""],
    ["a return", unfinished, join(dirname(f.dirs.maintenance), "returned"), ""],
  ]);

  // Another version opens while the updater's own check runs.
  const late = join(dirname(marker), "web2-upgrade-opened-" + digest + ".json");
  await assert.rejects(readCollectorInstallation({ ...files, async completedUpgrade() {
    const verified = await files.completedUpgrade!();
    await site.save(late, opening);
    return verified;
  } }), { message: unverified });
  await rm(late);

  // A change at each point where the reader asks for a folder. If it comes too
  // late for this reading, the next pass must see it.
  const seen = present(), { bytes } = await readCollectorInstallation(files), text = await readFile(marker, "utf8");
  const changes: Array<[what: string, change: () => void, undo: () => void]> = [
    ["the marker", () => rmSync(marker), () => writeFileSync(marker, text, { mode: 0o600 })],
    ["a pin", () => { mkdirSync(dirname(pin), { mode: 0o700, recursive: true }); writeFileSync(pin, "{}", { mode: 0o600 }); }, () => rmSync(pin)],
    ["a journal", () => writeFileSync(at("web2-upgrade-journal.json"), "", { mode: 0o600 }), () => rmSync(at("web2-upgrade-journal.json"))],
  ];
  for (const [what, change, undo] of changes) {
    let refused = 0;
    for (let when = 1, reached = true; reached; when++) {
      let asked = 0;
      reached = false;
      const now = () => { if (++asked === when) { reached = true; change(); } };
      const watched = { ...files, get planDirectory() { now(); return files.planDirectory; },
        get maintenanceDirectory() { now(); return files.maintenanceDirectory; } };
      const read = await readCollectorInstallation(watched).then(reading => reading.bytes, (error: unknown) => {
        assert(error instanceof CollectorClosed, String(error));
        return "closed";
      });
      if (read === "closed") refused++;
      else assert.equal(read, bytes, what + " at " + when);
      if (!reached) break;
      assert.notEqual(present(), seen, what + " at " + when);
      undo();
    }
    assert(refused > 0, what);
  }
  assert.equal(present(), seen);
});

test("a site can post after a second update, and a failed attempt before it changes nothing", { timeout }, async t => {
  const site = await collectorUpdater(t), { at, upgrade, rollback, third } = site;
  await upgrade();
  const first = await updated(site, 2), hop = await third();
  await refuse(site, "create");
  await assert.rejects(upgrade(undefined, hop));
  await site.closed(unfinished, "a second update that failed");
  await rollback(hop);
  const back = await updated(site, 2), [left] = await predecessors(site);
  assert.notEqual(back.container, first.container);
  assert(left);
  assert.equal((await upgrade(undefined, hop)).generation, 3);
  await updated(site, 3);

  const names = await predecessors(site), receipt = await json<CompletedWeb2UpgradeReceipt>(at("web2-upgrade-completed.json"));
  const linked = "web2-upgrade-predecessor-" + receipt.predecessorDigest + ".json";
  assert.deepEqual(names, [left, linked].sort());
  const saved = await json<UpgradePredecessor>(at(linked)), other = { ...saved, receipt: { ...saved.receipt, targetDigest: digest } };
  await refusals(site, [
    ["no predecessor", unverified, at(linked), undefined],
    ["another predecessor", unverified, at(linked), { ...saved, launchDigest: digest }],
    ["another record of a failed attempt", unverified, at(left), { ...saved, launchDigest: digest }],
    ["a record that names itself and not this site", unverified, at("web2-upgrade-predecessor-" + canonicalDigest(other) + ".json"), other],
  ]);
  // The record of the failed attempt alone is of no use to anybody.
  await rename(at(left), join(site.f.root, left));
  await updated(site, 3);
});

test("a site can post after an update that follows a fallback", { timeout }, async t => {
  const site = await collectorUpdater(t), { f, upgrade, restore, answers } = site;
  await refuse(site, "start");
  await assert.rejects(upgrade());
  await restore(true);
  assert.equal((await answers()).reading.upgrade, undefined);
  await upgrade();
  await updated(site, 2);
  const pin = join(f.dirs.maintenance, "backups/restore-pin/web2-restore-current.json"), cleared = await json<{ state: string }>(pin);
  assert.equal(cleared.state, "cleared");
  await refusals(site, [["a pin of another site", unverified, pin, { ...cleared, installationId: "another" }],
    ["a pin of another generation", unverified, pin, { ...cleared, clearedAtGeneration: 3 }]]);
});

test("a second update that fell back leaves the site closed until the next one", { timeout }, async t => {
  const site = await collectorUpdater(t), { upgrade, restore, closed, third } = site;
  await upgrade();
  const hop = await third();
  await refuse(site, "start");
  await assert.rejects(upgrade(undefined, hop));
  await restore(true, hop);
  await closed(unfinished, "a second update that fell back");
  await upgrade(undefined, hop);
  await updated(site, 3);
});

test("a site stays closed after a version that was open and was given up", { timeout }, async t => {
  const site = await collectorUpdater(t), { upgrade, restore, closed } = site;
  await upgrade();
  await updated(site, 2);
  await restore(false);
  await closed(opened, "restored by hand");
  await upgrade();
  await closed(opened, "updated again");
});

test("a version that was open and was put back by hand keeps the site closed after the next update too", { timeout }, async t => {
  const site = await collectorUpdater(t), { f, upgrade, restore, closed, third } = site;
  await upgrade();
  const hop = await third();
  await upgrade(undefined, hop);
  await updated(site, 3);
  await restore(false, hop);
  await closed(unfinished, "put back to an earlier update");
  // A return from a copy outlasts an update as well, and has its own reason.
  const returned = join(dirname(f.dirs.maintenance), "returned");
  await site.save(returned, "");
  await upgrade(undefined, hop);
  await closed(unfinished, "returned from a copy");
  await rm(returned);
  await closed(opened, "updated again");
});
