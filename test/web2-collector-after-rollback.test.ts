/** Posting after an update that ended before its new version was started, with
 * the updater itself. Written down first:
 * 1. The rollback leaves the original record, and the site never posts again.
 * 2. An update that was cut off just after it wrote that record looks the same.
 * 3. A restore whose receipt is gone looks the same, although somebody could
 *    have opened the new version.
 * 4. The applied receipts still name the container that is gone.
 * 5. The record is there and the next update no longer works. */
import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { CollectorClosed, readCollectorInstallation } from "../deploy/linux/web2-collector-installation.ts";
import type { Web2UpgradeJournal } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { collectorUpdater } from "./fixtures/web2-collector-updater.ts";

const unfinished = "operation_unfinished_or_unsupported", unverified = "restore_not_verified", record = "web2-original-native.json";
const phaseOf = async (path: string) => (await readPrivateJSON<Web2UpgradeJournal>(path)).phase;

test("a site can post after an update that was rolled back, and only then", { timeout: 300_000 }, async t => {
  const { f, files, at, save, upgrade, rollback, closed, answers, present } = await collectorUpdater(t);
  const applied = ["web2-publishing-activation-applied.json", "web2-private-practice-activation-applied.json"].map(at);
  const before = await readdir(f.dirs.plan), first = await answers();
  const oldApplied = await Promise.all(applied.map(path => readFile(path, "utf8")));
  const added = async () => (await readdir(f.dirs.plan)).filter(name => !before.includes(name));

  await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "create" });
  await assert.rejects(upgrade());
  assert.equal(await phaseOf(at("web2-upgrade-journal.json")), "creating");
  await closed(unfinished, "before the rollback");
  await rollback();
  assert.deepEqual(await added(), [record]);
  const after = await answers();
  assert.notEqual(after.container, first.container);

  const native = at(record), launch = at("web2-launch.json"), backups = join(f.dirs.maintenance, "backups");
  const pin = join(backups, "restore-pin/web2-restore-current.json"), marker = join(backups, "upgrade-opened/web2-upgrade-opened-" + "7".repeat(64) + ".json");
  const nativeText = await readFile(native, "utf8"), launchText = await readFile(launch, "utf8"), launched = JSON.parse(launchText) as object;
  const add = (path: string, value: unknown = "") => async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await save(path, value);
  };
  const refusals: Array<[what: string, reason: string, change: () => Promise<unknown>, added?: string]> = [
    ["another original record", unverified, () => save(native, { ...f.gen1OriginalNative, durableScope: "9".repeat(64) })],
    ["half an original record", unverified, () => save(native, nativeText.slice(0, 900))],
    ["an empty original record", unverified, () => save(native, "")],
    ["an original record others can read", unverified, () => chmod(native, 0o644)],
    ["a launch file of a later generation", unverified, () => save(launch, { ...launched, minimumGeneration: 2 })],
    ["a launch file with an update", unverified, () => save(launch, { ...launched, upgradeDigest: "7".repeat(64) })],
    ["a receipt", unverified, add(at("web2-restore-completed.json")), at("web2-restore-completed.json")],
    ["a pin of a restore", unverified, add(pin, { state: "active" }), dirname(pin)],
    ["a pin that was cleared", unverified, add(pin, { state: "cleared" }), dirname(pin)],
    ["a marker that a version was opened", unverified, add(marker), dirname(marker)],
    ...["web2-upgrade-journal.json", "web2-upgrade-staged.json", "web2-upgrade.json", "web2-upgrade-completed.json",
      "web2-upgrade-prior-launch.json", "web2-upgrade-predecessor-" + "7".repeat(64) + ".json", "web2-restore-journal.json",
      record + ".tmp-a1", ".web2-original-native.json.tmp"]
      .map((name): [string, string, () => Promise<unknown>, string] => [name, unfinished, add(at(name)), at(name)]),
    ["a maintenance guard", unfinished, add(join(f.dirs.maintenance, "maintenance-guard.json")), join(f.dirs.maintenance, "maintenance-guard.json")],
  ];
  const seen = present();
  assert(seen);
  for (const [what, reason, change, extra] of refusals) {
    await change();
    // An open session looks again only when this differs or fails.
    assert.notEqual(present(), seen, what);
    await closed(reason, what);
    if (extra) await rm(extra, { recursive: true });
    await chmod(native, 0o600);
    await save(native, nativeText);
    await save(launch, launchText);
    assert.equal(present(), seen, what);
    assert.equal((await readCollectorInstallation(files)).bytes, after.reading.bytes, what);
  }

  // The updater reports it and goes on if it cannot follow the receipts.
  const newApplied = await Promise.all(applied.map(path => readFile(path, "utf8")));
  for (const [i, path] of applied.entries()) {
    await save(path, oldApplied[i]);
    assert.notEqual(present(), seen);
    await assert.rejects(answers(), /web2_collector_receipt_mismatch/);
    await save(path, newApplied[i]);
  }

  // A change at each point where the reader asks for a folder. If it comes too
  // late for this reading, the next pass must see it.
  const changes: Array<[what: string, change: () => void, undo: () => void]> = [
    ["the record", () => writeFileSync(native, "{}"), () => writeFileSync(native, nativeText)],
    ["a pin", () => { mkdirSync(dirname(pin), { mode: 0o700 }); writeFileSync(pin, "{}", { mode: 0o600 }); }, () => rmSync(dirname(pin), { recursive: true })],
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
      const bytes = await readCollectorInstallation(watched).then(reading => reading.bytes, (error: unknown) => {
        assert(error instanceof CollectorClosed, String(error));
        return "closed";
      });
      if (bytes === "closed") refused++;
      else assert.equal(bytes, after.reading.bytes, what + " at " + when);
      if (!reached) break;
      assert.notEqual(present(), seen, what + " at " + when);
      undo();
    }
    assert(refused > 0, what);
  }
  assert.equal(present(), seen);

  // Cut off just after the updater wrote the record: a folder is in the way of
  // its next write. The journal has been there since long before.
  await rm(native);
  await assert.rejects(upgrade(async phase => { if (phase === "retired_prior") await mkdir(at("web2-upgrade.json")); }));
  await rm(at("web2-upgrade.json"), { recursive: true });
  assert.equal(await readFile(native, "utf8"), nativeText);
  assert.equal(await phaseOf(at("web2-upgrade-journal.json")), "retired_prior");
  await closed(unfinished, "cut off after the record");
  await rollback();
  assert.deepEqual(await added(), [record]);
  assert.notEqual((await answers()).container, after.container);

  assert.equal((await upgrade()).generation, 2);
  assert((await answers()).reading.upgrade, "a finished update");
});

test("a site can post after a fallback and then a rollback", { timeout: 300_000 }, async t => {
  const { f, at, upgrade, restore, rollback, closed, answers } = await collectorUpdater(t);
  await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "start" });
  await assert.rejects(upgrade());
  await restore(true);
  const first = await answers();
  await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "create" });
  await assert.rejects(upgrade());
  await rollback();
  assert.notEqual((await answers()).container, first.container);
  // Not taken for a rollback, because the pin of the restore is still there.
  await rm(at("web2-restore-completed.json"));
  await closed(unverified, "a receipt that is gone");
});
