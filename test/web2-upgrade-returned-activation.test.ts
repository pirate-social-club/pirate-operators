/** How a site of generation 1 with applied activations could never be upgraded
 * again after one failed upgrade, written before the fix:
 * 1. The rollback creates the old container again with a new ID, and the applied
 *    receipts name the one that is gone. Every later upgrade then stops the site
 *    and returns.
 * 2. The same after a restore, where the receipts can already name the new version.
 * 3. A cut between the two receipts leaves one of each, and the repeat of the way
 *    back or the next upgrade refuses.
 * 4. The same after a restore by hand of an upgrade that was finished.
 * The new version also raises the day's speech units here. Written before that:
 * 5. The raise does not reach the speech ledger, or reaches another program.
 * 6. The old version, back after the raise, refuses to start or keeps it. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import { applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import {
  executeWeb2StatePreservingUpgrade, restoreWeb2PreMigrationBackup, rollbackStoppedWeb2Upgrade,
  type Web2UpgradeJournal,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { FIXTURE_RENDERER_TRANSPORT, setupDualActivePostG4Gen1, writeCanonicalPrivate } from "./fixtures/web2-post-g4-activation.ts";
import { createDisposableInstallationFixture } from "./fixtures/web2-upgrade-installation.ts";
import { openFixtureUpgradeSigner } from "./fixtures/web2-upgrade-signer.ts";

type Receipt = { containers: Array<{ key: string; id: string; startedAt: string }> } & Record<string, unknown>;

test("generation 1 can be upgraded after an upgrade that went back", async (t) => {
  const f = await createDisposableInstallationFixture(t, { fixtureTransport: FIXTURE_RENDERER_TRANSPORT });
  const site = await setupDualActivePostG4Gen1(f, { speechDailyUnits: 900 });
  const { priorPolicy, successorPolicy, containerKey, pubAppliedPath, ppAppliedPath } = site;
  const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const journal = () => readPrivateJSON<Web2UpgradeJournal>(journalPath);
  const held = async <T>(run: (lease: Awaited<ReturnType<typeof acquireWeb2ServiceControl>>["lease"]) => Promise<T>) => {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try { return await run(control.lease); } finally { await control.closeControl(); }
  };
  const upgrade = () => held(async (lease) => {
    const approval = { successorBootstrap: site.gen2Bootstrap, controllerApproval: site.gen2Approval };
    const signer = await openFixtureUpgradeSigner(f, { lease, priorPolicy, successorPolicy, ...approval }, []);
    try {
      return await executeWeb2StatePreservingUpgrade({
        lease, trust: f.trust, chain: f.chain, now: Date.now, priorPolicy, successorPolicy, ...approval,
        allowHeadlessWithoutServiceBoot: true, wizardDirectory: site.wizardDir,
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 }, ...signer.callbacks,
      });
    } finally { await signer.close(); }
  });
  const common = { trust: f.trust, priorPolicy, successorPolicy, now: Date.now };
  const restore = (cut?: string) => held((lease) => restoreWeb2PreMigrationBackup({
    ...common, lease, onRestorePhasePersisted: (phase) => { if (phase === cut) throw new Error("restore_cut"); },
  }));
  /** What the launcher gives each program of the installed version. */
  const speechUnits = async () => {
    const { graph } = (await readPrivateJSON<Web2LaunchConfiguration>(join(f.dirs.plan, "web2-launch.json"))).release.body;
    const practice = buildWeb2PrivatePracticeFromPolicy(
      JSON.parse(graph.directoryRuntimeBinding), graph.durableScope, priorPolicy.body.privatePracticeTemplate!);
    const rendered = renderFullNativeConfig(applyWeb2PrivatePracticeToGraph(graph, practice).graph, "initialize",
      undefined, undefined, graph.socket, true, true, true, true);
    const programs = rendered.split('(name="SPEECH_DAILY_UNITS",text=');
    assert(programs.length <= 2);
    if (programs[1]) assert.equal(programs[0]!.match(/.*\(name="([^"]+)",worker=/s)?.[1], "operator");
    // The signed amount stays what it was, beside any raise.
    const signed = practice.applicationBindings.find((row) => row.name === "SPEECH_ADMISSION_CONFIG")!.text!;
    assert(rendered.includes(`(name="SPEECH_ADMISSION_CONFIG",text=${JSON.stringify(signed)})`));
    return programs[1]?.match(/^"(\d+)"/)?.[1];
  };
  const container = async () => (await f.docker.readState()).containers[0]!;
  const follows = async (before: string) => {
    const row = await container();
    assert.notEqual(row.Id, before);
    for (const [path, original] of [[pubAppliedPath, { ...site.gen1PubApplied, privatePracticeActivationDigest: site.ppDigest }],
      [ppAppliedPath, site.gen1PpApplied]] as const) {
      assert.deepEqual(await readPrivateJSON<Receipt>(path),
        { ...original, containers: [{ key: containerKey, id: row.Id, startedAt: row.State.StartedAt }] });
    }
    return row.Id;
  };

  // The new container was created, and the reply was lost.
  await f.docker.writeState({ ...await f.docker.readState(), injectLostReply: "create" });
  await assert.rejects(upgrade());
  assert.equal((await journal()).phase, "creating");
  await held((lease) => rollbackStoppedWeb2Upgrade({ ...common, lease }));
  const returned = await follows(f.gen1ContainerId);

  // Cut in the new version's own way to its receipt, between the two writes.
  await f.docker.writeState({ ...await f.docker.readState(), injectRefusalNoEffect: "start" });
  await assert.rejects(upgrade());
  const failed = await journal();
  assert.equal(failed.phase, "starting");
  const successorContainers = [{ key: containerKey, id: (await container()).Id, startedAt: new Date().toISOString() }];
  await writeFile(journalPath, JSON.stringify({ ...failed, activationPin: { ...failed.activationPin, successorContainers } }), { mode: 0o600 });
  await writeCanonicalPrivate(pubAppliedPath, { ...await readPrivateJSON<Receipt>(pubAppliedPath), containers: successorContainers });

  // The way back is cut between its own two writes as well.
  const practice = await readFile(ppAppliedPath);
  await assert.rejects(restore("completed"), /restore_cut/);
  await writeFile(ppAppliedPath, practice, { mode: 0o600 });
  await restore();
  await follows(returned);
  assert.equal(await speechUnits(), undefined);

  assert.equal((await upgrade()).generation, 2);
  assert.equal(await speechUnits(), "900");

  // A person goes back after the upgrade was finished, and upgrades again.
  const finished = (await container()).Id;
  await restore();
  await follows(finished);
  assert.equal(await speechUnits(), undefined);
  assert.equal((await upgrade()).generation, 2);
});
