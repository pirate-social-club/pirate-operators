/** One installation with its posting records, and the real updater on it. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { canonicalDigest, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import {
  CollectorClosed, collectorInstallationBytes, readCollectorInstallation, type CollectorInstallationFiles,
} from "../../deploy/linux/web2-collector-installation.ts";
import { compareSettledCollectorReceipts } from "../../deploy/linux/web2-collector-receipts.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import {
  executeWeb2StatePreservingUpgrade, restoreWeb2PreMigrationBackup, rollbackStoppedWeb2Upgrade, type Web2UpgradePhase,
} from "../../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2PublishingActivation } from "../../packages/community/web2-publishing-activation.ts";
import { FIXTURE_RENDERER_TRANSPORT, setupDualActivePostG4Gen1 } from "./web2-post-g4-activation.ts";
import { createDisposableInstallationFixture } from "./web2-upgrade-installation.ts";
import { openFixtureUpgradeSigner } from "./web2-upgrade-signer.ts";

export async function collectorUpdater(t: TestContext) {
  const f = await createDisposableInstallationFixture(t, { fixtureTransport: FIXTURE_RENDERER_TRANSPORT });
  const site = await setupDualActivePostG4Gen1(f), { priorPolicy, successorPolicy, containerKey } = site;
  const plan = f.gen1OriginalPlanBody, at = (name: string) => join(f.dirs.plan, name);
  const save = (path: string, value: unknown) => writeFile(path,
    typeof value === "string" ? value : JSON.stringify(value) + "\n", { mode: 0o600 });
  // The service writes this one. The updater's fixture starts the container itself.
  await save(at("web2-start-intent.json"), { planId: plan.planId, planDigest: canonicalDigest(plan),
    targetDigest: plan.targetDigest, installationId: plan.installationId });
  const files: CollectorInstallationFiles = { planDirectory: f.dirs.plan, wizardDirectory: site.wizardDir,
    maintenanceDirectory: f.dirs.maintenance, currentAdmissionFile: priorPolicy.body.currentAdmissionFile, trust: f.trust };
  const held = async <T>(run: (lease: Awaited<ReturnType<typeof acquireWeb2ServiceControl>>["lease"]) => Promise<T>) => {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try { return await run(control.lease); } finally { await control.closeControl(); }
  };
  const upgrade = (onPhasePersisted?: (phase: Web2UpgradePhase) => Promise<void>) => held(async lease => {
    const approval = { successorBootstrap: site.gen2Bootstrap, controllerApproval: site.gen2Approval };
    const signer = await openFixtureUpgradeSigner(f, { lease, priorPolicy, successorPolicy, ...approval }, []);
    try {
      return await executeWeb2StatePreservingUpgrade({
        lease, trust: f.trust, chain: f.chain, now: Date.now, priorPolicy, successorPolicy, ...approval,
        allowHeadlessWithoutServiceBoot: true, wizardDirectory: site.wizardDir,
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 }, ...signer.callbacks, onPhasePersisted,
      });
    } finally { await signer.close(); }
  });
  const restore = (successorNeverOpened: boolean) => held(lease => restoreWeb2PreMigrationBackup({
    lease, trust: f.trust, priorPolicy, successorPolicy, now: Date.now, ...(successorNeverOpened ? { successorNeverOpened } : {}) }));
  const rollback = () => held(lease => rollbackStoppedWeb2Upgrade({ lease, trust: f.trust, priorPolicy, successorPolicy, now: Date.now }));
  const closed = async (reason: string, what: string) => assert.rejects(readCollectorInstallation(files), (error: unknown) => {
    assert(error instanceof CollectorClosed, what + ": " + error);
    assert.equal(error.message, reason, what);
    return true;
  }, what);
  /** What the holder itself compares next: both receipts name what runs now. */
  async function answers() {
    const reading = await readCollectorInstallation(files);
    const row = (await f.docker.readState()).containers[0]!;
    compareSettledCollectorReceipts({ originalPlan: plan, running: [{ key: containerKey, id: row.Id, startedAt: row.State.StartedAt }],
      publishing: { verified: (JSON.parse(reading.activation) as SignedRecord<Web2PublishingActivation>).body, applied: reading.applied },
      practice: { verified: site.ppBody, applied: reading.practice.applied } });
    return { reading, container: row.Id };
  }
  /** What an open session compares at every check. Nothing if it fails. */
  const present = () => { try { return JSON.stringify(collectorInstallationBytes(files).map(b => b.toString("hex"))); } catch { return; } };
  return { f, files, at, save, upgrade, restore, rollback, closed, answers, present };
}
