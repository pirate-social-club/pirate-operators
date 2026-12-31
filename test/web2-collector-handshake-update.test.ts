import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import test from "node:test";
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
  assert.equal((await u.answers()).reading.upgrade!.active.upgrade.record.body.generation, hops + 1);
  const site = await collectorUpdated(t, u), app = await site.boot(), { collector, close } = site.collect();
  const running = collector.run();
  void running.catch(() => {});
  await until("polls", () => site.polls.length > 3, site.reasons);
  await close();
  assert.equal(await running, "drained");
  assert.equal(app.open, false);
});
