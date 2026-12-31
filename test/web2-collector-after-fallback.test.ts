/** Posting after a failed update, with the updater itself. Written down first:
 * 1. The updater restores the old version, its own two records stay, and the
 *    posting source calls them an unfinished operation for ever.
 * 2. The applied receipts still name the container that is gone.
 * 3. A receipt is accepted that is half written, belongs to another site, or
 *    comes from a version that somebody could already have opened.
 * 4. A receipt that disappears during a read is never checked at all.
 * 5. A second failed update leaves something that the first one did not. */
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { CollectorClosed, collectorInstallationBytes, readCollectorInstallation } from "../deploy/linux/web2-collector-installation.ts";
import type { Web2RestoreCompletedReceipt, Web2UpgradeJournal } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { collectorUpdater } from "./fixtures/web2-collector-updater.ts";

const unfinished = "operation_unfinished_or_unsupported", unverified = "restore_not_verified", opened = "new_version_may_have_opened";

test("a site can post after an update that nobody could open, and only then", { timeout: 300_000 }, async t => {
  const { f, files, at, save, upgrade, restore, closed, answers, present } = await collectorUpdater(t);
  async function failAndFallBack() {
    await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "start" });
    await assert.rejects(upgrade());
    assert.equal((await readPrivateJSON<Web2UpgradeJournal>(at("web2-upgrade-journal.json"))).phase, "starting");
    await closed(unfinished, "before the way back");
    await restore(true);
  }

  const before = await readdir(f.dirs.plan), first = await answers();
  await failAndFallBack();
  assert.deepEqual((await readdir(f.dirs.plan)).filter(name => !before.includes(name)).sort(),
    ["web2-original-native.json", "web2-restore-completed.json"]);
  const after = await answers();
  assert.notEqual(after.container, first.container);
  assert.notEqual(after.reading.bytes, first.reading.bytes);

  const receiptPath = at("web2-restore-completed.json"), nativePath = at("web2-original-native.json");
  const pinPath = join(f.dirs.maintenance, "backups/restore-pin/web2-restore-current.json");
  const receiptText = await readFile(receiptPath, "utf8"), receipt = JSON.parse(receiptText) as Web2RestoreCompletedReceipt;
  const pin = await readPrivateJSON<Record<string, unknown>>(pinPath), archive = receipt.preservedSuccessorDir;
  const other = "9".repeat(64), marker = join(f.dirs.maintenance, "backups/upgrade-opened");
  /** A receipt that its pin agrees with, so that the receipt itself must refuse. */
  const pinned = (change: object) => async () => {
    const text = JSON.stringify({ ...receipt, ...change }) + "\n";
    await save(receiptPath, text);
    await save(pinPath, { ...pin, ...Object.fromEntries(Object.entries(change).filter(([name]) => Object.hasOwn(pin, name))),
      receiptSha256: hash(text) });
  };
  const failed = receipt.failedUpgrade!;
  const refusals: Array<[what: string, reason: string, change: () => Promise<unknown>]> = [
    ["an empty receipt", unverified, () => save(receiptPath, "")],
    ["half a receipt", unverified, () => save(receiptPath, receiptText.slice(0, 900))],
    ["a receipt others can read", unverified, () => chmod(receiptPath, 0o644)],
    ["a receipt without its pin", unverified, () => rm(pinPath)],
    ["a receipt that was replaced", unverified, () => save(receiptPath, { ...receipt, restoredAt: new Date(0).toISOString() })],
    ["a receipt of another site", unverified, pinned({ installationId: "another-site" })],
    ["a receipt of another original", unverified, pinned({ originalDigest: other })],
    ["a receipt of another launch file", unverified, pinned({ restoredLaunchDigest: other })],
    ["a receipt of a later generation", unverified, pinned({ restoredGeneration: 2, targetGeneration: 3 })],
    ["a receipt with a changed update", unverified, pinned({ failedUpgrade: { ...failed, releaseSha256: other } })],
    ["a receipt without its update", unverified, pinned({ failedUpgrade: undefined })],
    ["a receipt that does not say it", opened, pinned({ successorNeverOpened: undefined })],
    ["a receipt that says otherwise", opened, pinned({ successorNeverOpened: false })],
    ["a pin that a later update cleared", unverified, () => save(pinPath, { ...pin, state: "cleared" })],
    ["another original record", unverified, () => save(nativePath, { ...f.gen1OriginalNative, durableScope: other })],
    ["half an original record", unverified, () => save(nativePath, "{")],
    ["a marker that it was opened", unverified, async () => {
      await mkdir(marker, { mode: 0o700, recursive: true });
      await save(join(marker, "web2-upgrade-opened-" + receipt.upgradeDigest + ".json"), {});
    }],
    ["a changed backup list", unverified, async () => save(receipt.backupManifestPath, await readFile(receipt.backupManifestPath, "utf8") + " ")],
    ["no archive of the new version", unverified, () => rm(join(archive, "web2-preserved-successor.json"))],
    ["a changed journal in that archive", unverified, () => save(join(archive, "control-files/web2-upgrade-journal.json"), {})],
    ["the receipt alone", unfinished, () => rm(nativePath)],
    ["a receipt that is gone, as after a rollback", unverified, () => rm(receiptPath)],
    ["a restore journal", unfinished, () => save(at("web2-restore-journal.json"), "")],
    ["an update journal", unfinished, () => save(at("web2-upgrade-journal.json"), "")],
    ["a staged update", unfinished, () => save(at("web2-upgrade-staged.json"), "")],
    ["an unfinished receipt beside it", unfinished, () => save(receiptPath + ".tmp-a1", "")],
    ["a maintenance guard", unfinished, () => save(join(f.dirs.maintenance, "maintenance-guard.json"), "")],
  ];
  const kept = [receiptPath, nativePath, pinPath, receipt.backupManifestPath, join(archive, "web2-preserved-successor.json"),
    join(archive, "control-files/web2-upgrade-journal.json")];
  const texts = await Promise.all(kept.map(path => readFile(path)));
  for (const [what, reason, change] of refusals) {
    const seen = present();
    assert(seen, what);
    await change();
    // An open session looks again only when this differs or fails.
    assert.notEqual(present(), seen, what);
    await closed(reason, what);
    for (const path of [marker, ...["web2-restore-journal.json", "web2-upgrade-journal.json", "web2-upgrade-staged.json",
      "web2-restore-completed.json.tmp-a1"].map(at), join(f.dirs.maintenance, "maintenance-guard.json"), receiptPath])
      await rm(path, { recursive: true, force: true });
    for (const [i, path] of kept.entries()) await writeFile(path, texts[i]!, { mode: 0o600 });
    assert.equal((await readCollectorInstallation(files)).bytes, after.reading.bytes, what);
  }

  // The receipt goes away at each point where the reader asks for its folder.
  let refused = 0;
  for (let gone = 1, reached = true; reached; gone++) {
    let asked = 0;
    reached = false;
    const watched = { ...files, get planDirectory() {
      if (++asked === gone) { reached = true; rmSync(receiptPath); }
      return files.planDirectory;
    } };
    const bytes = await readCollectorInstallation(watched).then(reading => reading.bytes, (error: unknown) => {
      assert(error instanceof CollectorClosed, String(error));
      return "closed";
    });
    if (bytes === "closed") refused++;
    else assert.equal(bytes, after.reading.bytes, "accepted without its receipt at " + gone);
    assert.equal(existsSync(receiptPath), !reached);
    await writeFile(receiptPath, receiptText, { mode: 0o600 });
  }
  assert(refused > 1, "refused " + refused);

  const started = performance.now();
  for (let i = 0; i < 200; i++) collectorInstallationBytes(files);
  t.diagnostic(JSON.stringify({ passMs: (performance.now() - started) / 200, receiptBytes: receiptText.length }));

  await failAndFallBack();
  assert.notEqual((await answers()).container, after.container);

  // The same way back after the new version was open to everybody.
  assert.equal((await upgrade()).generation, 2);
  assert((await answers()).reading.upgrade, "a finished update");
  await restore(false);
  await closed(opened, "a restore by hand");
});
