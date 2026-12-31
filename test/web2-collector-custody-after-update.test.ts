// The updater removes the application's container and makes another one. An
// exchange whose end was never confirmed then names a container that is gone.
// Written down first:
// 1. The record keeps posting closed for ever on a site that fell back.
// 2. A second exchange opens while the old container still exists, under
//    whatever name, or while nobody knows whether it does.
import "./fixtures/service-user.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ContainerInstance } from "../deploy/linux/container-lifetime.ts";
import { createLocalController } from "../deploy/linux/local-target-controller.ts";
import { collectorCustody, type CollectorCustody } from "../deploy/linux/web2-collector-custody.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { collectorUpdater } from "./fixtures/web2-collector-updater.ts";

test("an open exchange ends with the container that the updater removed", { timeout: 300_000 }, async t => {
  const { f, upgrade, restore } = await collectorUpdater(t), { target } = f.priorPolicy.body;
  const file = join(f.dirs.control, "collector-exchange.json");
  /** Each call is a service of its own, as after a restart. */
  async function service(run: (custody: CollectorCustody, ended: (row: ContainerInstance) => Promise<boolean>) => Promise<void>) {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      const own = await createLocalController(target, control.lease);
      const ended = (row: ContainerInstance, stop = t.signal) => own.startEnded(row, stop);
      try { await run(collectorCustody(control.lease, ended), ended); } finally { await own.dispose(); }
    } finally { await control.closeControl(); }
  }
  const unproven = (what: string) => service(async custody => {
    await assert.rejects(custody.settle(t.signal), /previous_exchange_unproven/, what);
    assert(existsSync(file), what);
  });
  const change = async (next: object) => f.docker.writeState({ ...await f.docker.readState(), ...next });

  const old = structuredClone((await f.docker.readState()).containers[0]!);
  const application = { key: target.containers[0]!.key, id: old.Id, startedAt: old.State.StartedAt };
  await service(async custody => {
    await custody.settle(t.signal);
    // Nobody listens here, so the application itself can prove nothing.
    await custody.open({ socketPath: join(f.dirs.control, "boot-abcdef/serve.sock"), bootId: "a".repeat(64), running: [application] });
  });
  await unproven("the old container runs");

  await change({ injectRefusalNoEffect: "start" });
  await assert.rejects(upgrade(), /backend_command_failed/);
  await restore(true);
  const { containers } = await f.docker.readState();
  assert.deepEqual(containers.map(row => row.Name), [old.Name]);
  assert.notEqual(containers[0]!.Id, old.Id);
  assert(existsSync(file));

  await change({ injectDaemonDown: true });
  await unproven("Docker does not answer");
  await change({ injectDaemonDown: false, daemonId: "another-docker" });
  await unproven("another Docker answers");
  await change({ daemonId: target.daemonId, containers: [...containers, { ...old, Name: "/kept-by-hand" }] });
  await unproven("the old container has another name");
  await change({ containers });
  await service(async (custody, ended) => {
    for (const id of ["", old.Id.slice(0, 12), old.Id.toUpperCase() + "0"])
      await assert.rejects(ended({ ...application, id }), /container_id_invalid/);
    await custody.settle(t.signal);
    assert(!existsSync(file));
  });
});
