/** Signed polls on a site after finished updates, with the updater itself.
 * Written down first:
 * 1. The reading accepts the records, and the session still never opens.
 * 2. A session stays open after a record of the update has gone or changed.
 * 3. They change between the two readings of one lookup, and it opens.
 * 4. The policy of the version before still opens one. */
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { nativeCanonical } from "../packages/community/native-business-binding.ts";
import { web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import { linuxCollectorChoice } from "../services/linux-collector-choice.ts";
import { collectorUpdated } from "./fixtures/web2-collector-updated.ts";
import { collectorUpdater } from "./fixtures/web2-collector-updater.ts";

async function until(what: string, done: () => boolean, reasons: string[]) {
  const end = Date.now() + 30_000;
  while (!done()) {
    assert(Date.now() < end, "never: " + what + " " + JSON.stringify(reasons));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

for (const hops of [1, 2]) test("signed polls after update " + hops + " of a site on a Handshake name", { timeout: 240_000 }, async t => {
  const u = await collectorUpdater(t, { primary: true });
  await u.upgrade();
  if (hops === 2) await u.upgrade(undefined, await u.third());
  const { reading } = await u.answers(), { record, upgrade } = reading, plan = upgrade!.active.upgrade.record.body;
  assert.equal(plan.generation, hops + 1);
  // As the launcher writes both texts for the application.
  const json = async (name: string) => JSON.parse(await readFile(u.at(name), "utf8"));
  const upgradeRaw = nativeCanonical(await json("web2-upgrade.json"));
  const { original } = await web2NativeUpgrade(upgradeRaw, nativeCanonical(await json("web2-original-native.json")));
  assert.deepEqual([upgrade!.original, upgrade!.text], [JSON.stringify(original) + "\n", upgradeRaw + "\n"]);
  const site = await collectorUpdated(t, u), app = await site.boot(), { collector, close } = site.collect();
  // The service hands its installation the updater's own check of this update.
  const host = await site.hostInputs(), checked = await host?.completedUpgrade?.();
  assert.equal(checked?.completed.generation, hops + 1);
  assert.equal(checked?.upgradeDigest, host?.activeUpgrade?.upgradeDigest);
  const running = collector.run();
  void running.catch(() => {});
  await until("polls", () => site.polls.length > 3, site.reasons);
  await t.test("the application admits the updater's own records", async () => {
    const { pins, env } = app;
    assert(pins?.choice);
    assert.notEqual(plan.targetDigest, record.body.targetDigest);
    const { target } = await linuxCollectorChoice({ env, ...pins });
    assert.equal(target.configurationRevision, 2);
    for (const other of [{ choice: { ...pins.choice, targetDigest: record.body.targetDigest } }, { planDigest: "7".repeat(64) }])
      await assert.rejects(linuxCollectorChoice({ env, ...pins, ...other }), { code: "collector_target_changed" });
  });
  await close();
  assert.equal(await running, "drained");
  assert.equal(app.open, false);
});

const unfinished = "operation_unfinished_or_unsupported", unverified = "upgrade_not_verified", opened = "new_version_may_have_opened";

test("each change of an update's records ends the polls or keeps them from opening", { timeout: 300_000 }, async t => {
  const u = await collectorUpdater(t, { primary: true });
  await u.upgrade();
  const site = await collectorUpdated(t, u), app = await site.boot(), { reasons } = site;
  const before = site.collect(u.service[0]!);
  assert.equal(await before.collector.run(), "disabled");
  assert.equal(app.sessions, 0);
  assert.notEqual(reasons.at(-1), undefined);
  await before.close();

  const { collector, close } = site.collect(), markers = join(u.f.dirs.maintenance, "backups/upgrade-opened");
  const [marker] = await readdir(markers), another = join(markers, "web2-upgrade-opened-" + "7".repeat(64) + ".json");
  const changes: Array<[reason: string, path: string, value?: string]> = [
    [unfinished, u.at("web2-upgrade-completed.json")], [unverified, u.at("web2-upgrade-completed.json"), "{"],
    [unfinished, u.at("web2-upgrade.json")], [unfinished, u.at("web2-original-native.json")],
    [unverified, join(markers, marker!)], [opened, another, "{}"], [unfinished, u.at("web2-upgrade-journal.json"), "{}"]];
  for (const [i, [reason, path, value]] of changes.entries()) {
    const text = existsSync(path) ? await readFile(path, "utf8") : undefined, what = "change " + i;
    const change = () => value === undefined ? rm(path) : u.save(path, value);
    const undo = () => text === undefined ? rm(path) : u.save(path, text);
    const { sessions } = app, polls = site.polls.length, running = collector.run();
    void running.catch(() => {});
    await until("polls before " + what, () => app.sessions === sessions + 1 && site.polls.length > polls + 2, reasons);
    await change();
    assert.equal(await running, "drained", what);
    assert(!app.open && !existsSync(site.socket), what);
    assert.equal(reasons.at(-1), reason, what);
    await undo();

    // The same change between the two readings of a lookup. The chain is asked there.
    const silence = Promise.withResolvers<void>(), { verified } = site.evidence;
    site.evidence.silence = silence.promise;
    const opening = collector.run();
    await until("the first reading before " + what, () => site.evidence.pending > 0, reasons);
    assert(site.evidence.verified > verified, what);
    await change();
    site.evidence.silence = undefined;
    silence.resolve();
    assert.equal(await opening, "disabled", what);
    assert.equal(reasons.at(-1), reason, what);
    assert.equal(app.sessions, sessions + 1, what);
    await undo();
  }
  const { sessions } = app;
  void collector.run().catch(() => {});
  await until("polls after all changes", () => app.sessions === sessions + 1 && app.entries > 2, reasons);
  await close();
});
