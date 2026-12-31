// Owners outside the installation's own changes must end the admitted session
// before they act, and a refused change must not close collection for good.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { collectorRevocation } from "../deploy/linux/web2-collector-revocation.ts";
import { serviceCollector } from "../deploy/linux/web2-service.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";

async function service(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "revocation-")));
  const control = join(root, "control");
  await mkdir(control, { mode: 0o700 });
  const held = await acquireWeb2ServiceControl(control, "revocation-fixture", { ownerKind: "web2-service" });
  // Teardown hooks run in order, and closing the lease still reads its files.
  t.after(async () => {
    await held.closeControl();
    await rm(root, { recursive: true, force: true });
  });
  const signals: AbortSignal[] = [];
  let pending: PromiseWithResolvers<void> | undefined;
  const holder = serviceCollector(held.lease, t.signal, async () => {
    signals.push(revocation.current());
    await pending?.promise;
    return undefined;
  });
  const revocation = collectorRevocation(() => holder);
  return { holder, revocation, signals, hold() { return pending = Promise.withResolvers<void>(); } };
}

test("a change ends the lifetime first, waits for the lookup and then looks again", { timeout: 15_000 }, async t => {
  const { holder, revocation, signals, hold } = await service(t);
  const reading = hold();
  holder.start();
  await turn();
  assert.equal(signals.length, 1);
  const [first] = signals;
  assert.equal(first!.aborted, false);
  let changed = false;
  const saving = revocation.before("storage_changed", async () => { changed = true; return 7; });
  assert.equal(first!.aborted, true);
  assert.equal((first!.reason as Error).message, "storage_changed");
  await turn();
  assert.equal(changed, false);
  reading.resolve();
  assert.equal(await saving, 7);
  await turn();
  assert.equal(signals.length, 2);
  assert.equal(signals[1]!.aborted, false);
  await holder.close();
});

test("a refused change reaches its caller and collection can still resume", { timeout: 15_000 }, async t => {
  const { holder, revocation, signals } = await service(t);
  holder.start();
  await turn();
  await assert.rejects(revocation.before("approval_changed", async () => { throw Error("approval refused"); }), /approval refused/);
  await turn();
  assert.equal(signals.length, 2);
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);
  await holder.close();
});

test("an owner that cannot wait revokes at once, and a site without a collector still changes", async () => {
  const revocation = collectorRevocation(() => undefined);
  const before = revocation.current();
  revocation.revoke("application_ended");
  assert.equal(before.aborted, true);
  const next = revocation.current();
  assert.equal(next.aborted, false);
  assert.equal(await revocation.before("storage_changed", async () => next.aborted), true);
});
