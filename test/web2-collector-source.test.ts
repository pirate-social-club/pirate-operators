// The installed source: setup ends and collection follows in the same service
// run, anything missing or changed keeps it closed, and every change ends the
// open session. The released configuration never reads any of it.
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import test from "node:test";
import { CollectorClosed } from "../deploy/linux/web2-collector-installation.ts";
import { collectorHost } from "./fixtures/web2-collector-host.ts";

async function until(what: string, done: () => boolean, reasons: string[] = []) {
  const end = Date.now() + 10_000;
  while (!done()) {
    assert(Date.now() < end, "never: " + what + " " + JSON.stringify(reasons));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("the released switch reads nothing and never collects", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const { collector, revocation } = site.collect(false);
  collector.start();
  assert.equal(await collector.run(), "disabled");
  assert.equal(await revocation.before("storage_changed", async () => 7), 7);
  assert.deepEqual([site.evidence.reads, site.evidence.inspections, app.sessions, site.readbacks, site.reasons], [0, 0, 0, [], []]);
  assert(!existsSync(site.socket));
});

test("the last setup step opens collection without a restart", { timeout: 60_000 }, async t => {
  const site = await collectorHost(t), app = await site.boot();
  const practice = ["admission/web2-private-practice-activation.json", "plans/web2-private-practice-activation-applied.json"];
  for (const path of practice) await rm(site.at(path));
  const { collector, close } = site.collect(true);
  collector.start();
  assert.equal(await collector.run(), "disabled");
  assert.deepEqual(site.reasons, ["practice_not_activated"]);
  await collector.change(async () => { for (const path of practice) await site.save(path, site.files[path]); });
  await until("a session", () => app.entries > 2, site.reasons);
  assert(existsSync(site.socket));
  const running = collector.run();
  await close();
  assert.equal(await running, "drained");
  assert(!app.open && !existsSync(site.socket));
  assert.deepEqual(site.reasons, ["practice_not_activated"]);
});
