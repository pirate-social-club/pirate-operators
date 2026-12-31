/** One installation with its posting records, and the real updater on it. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Hex } from "viem";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalDigest, signRecord, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import {
  CollectorClosed, collectorInstallationBytes, readCollectorInstallation, type CollectorInstallationFiles,
} from "../../deploy/linux/web2-collector-installation.ts";
import { listenCommunityDanceRenderer } from "../../deploy/linux/community-dance-renderer-socket.ts";
import { createInstalledArtifactVerificationScope } from "../../deploy/linux/installed-release.ts";
import { compareSettledCollectorReceipts } from "../../deploy/linux/web2-collector-receipts.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import {
  executeWeb2StatePreservingUpgrade, readVerifiedCompletedWeb2Upgrade, restoreWeb2PreMigrationBackup, rollbackStoppedWeb2Upgrade, type Web2UpgradePhase,
} from "../../deploy/linux/web2-state-preserving-upgrade.ts";
import { web2TargetDigest } from "../../deploy/linux/web2-runtime-binding.ts";
import type { Web2PublishingActivation } from "../../packages/community/web2-publishing-activation.ts";
import { collectorManagedService } from "./web2-collector-managed.ts";
import { FIXTURE_RENDERER_TRANSPORT, setupDualActivePostG4Gen1 } from "./web2-post-g4-activation.ts";
import {
  createDisposableInstallationFixture, createImmutableReleaseTree, loadMigrationAndSchemaPlan, makeContainerSpec, restoreWritable,
} from "./web2-upgrade-installation.ts";
import { openFixtureUpgradeSigner } from "./web2-upgrade-signer.ts";

/** The updater takes a release without this file for one that knew no speech. */
const SPEECH_AWARE = { "source/deploy/linux/community-speech-bootstrap.ts": "// fixture speech\n" };

/** With `primary` the main address is a Handshake name. Such a site can only be
 * updated together with its service. */
export async function collectorUpdater(t: TestContext, { primary = false } = {}) {
  // Before the installation's own cleanup, which removes the whole folder.
  const beforeRemoval: Array<() => unknown> = [];
  t.after(async () => { for (const step of beforeRemoval) await step(); });
  const f = await createDisposableInstallationFixture(t, primary ? { primary, gen2ExtraFiles: SPEECH_AWARE } : { fixtureTransport: FIXTURE_RENDERER_TRANSPORT });
  if (primary) {
    const renderer = await listenCommunityDanceRenderer(f.priorPolicy.body.graph.readbackKeyFile,
      async () => Response.json({ ok: true, ffmpeg: { ffmpegVersion: "stand-in" } }));
    t.after(() => renderer.close());
  }
  const site = await setupDualActivePostG4Gen1(f), { priorPolicy, successorPolicy, containerKey } = site;
  const plan = f.gen1OriginalPlanBody, at = (name: string) => join(f.dirs.plan, name);
  const save = (path: string, value: unknown) => writeFile(path,
    typeof value === "string" ? value : JSON.stringify(value) + "\n", { mode: 0o600 });
  // The service writes this one. The updater's fixture starts the container itself.
  await save(at("web2-start-intent.json"), { planId: plan.planId, planDigest: canonicalDigest(plan),
    targetDigest: plan.targetDigest, installationId: plan.installationId });
  const managed = primary ? await collectorManagedService(f, site) : undefined;
  // The policy and release that the service on this server was started with.
  const service: Array<{ policy: typeof priorPolicy; bootstrap: typeof f.gen1Bootstrap }> = [{ policy: priorPolicy, bootstrap: f.gen1Bootstrap }];
  const verificationScope = createInstalledArtifactVerificationScope();
  const files: CollectorInstallationFiles = { planDirectory: f.dirs.plan, wizardDirectory: site.wizardDir,
    maintenanceDirectory: f.dirs.maintenance, currentAdmissionFile: priorPolicy.body.currentAdmissionFile, trust: f.trust,
    completedUpgrade: () => readVerifiedCompletedWeb2Upgrade({ ...service.at(-1)!, trust: f.trust, verificationScope }) };
  const held = async <T>(run: (lease: Awaited<ReturnType<typeof acquireWeb2ServiceControl>>["lease"]) => Promise<T>) => {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try { return await run(control.lease); } finally { await control.closeControl(); }
  };
  const first = { priorPolicy, successorPolicy, successorBootstrap: site.gen2Bootstrap, controllerApproval: site.gen2Approval };
  const upgrade = (onPhasePersisted?: (phase: Web2UpgradePhase) => Promise<void>, hop = first) => held(async lease => {
    const signer = await openFixtureUpgradeSigner(f, { lease, ...hop }, []);
    try {
      const outcome = await executeWeb2StatePreservingUpgrade({
        lease, trust: f.trust, chain: f.chain, now: Date.now, ...hop,
        ...(managed ? { serviceConfigurationFile: managed.serviceConfigurationFile, serviceSpeech: managed.serviceSpeech }
          : { allowHeadlessWithoutServiceBoot: true }), wizardDirectory: site.wizardDir,
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 }, ...signer.callbacks, onPhasePersisted,
      });
      service.push({ policy: hop.successorPolicy, bootstrap: hop.successorBootstrap });
      return outcome;
    } finally { await signer.close(); }
  });
  const policies = ({ priorPolicy, successorPolicy }: typeof first) => ({ trust: f.trust, priorPolicy, successorPolicy, now: Date.now });
  const restore = async (successorNeverOpened: boolean, hop = first) => {
    const outcome = await held(lease => restoreWeb2PreMigrationBackup({
      lease, ...policies(hop), ...(successorNeverOpened ? { successorNeverOpened } : {}) }));
    if (service.at(-1)!.policy === hop.successorPolicy) service.pop();
    return outcome;
  };
  const rollback = (hop = first) => held(lease => rollbackStoppedWeb2Upgrade({ lease, ...policies(hop) }));
  /** A third release, for the update after the first one. */
  async function third(): Promise<typeof first> {
    const root = join(f.root, "release-gen3"), image = "sha256:" + hash("image:gen3"), state = await f.docker.readState();
    beforeRemoval.push(() => restoreWritable(root));
    state.availableImages.push(image);
    await f.docker.writeState(state);
    const bootstrap = await createImmutableReleaseTree(root, "3".repeat(40), "4".repeat(40), image,
      await loadMigrationAndSchemaPlan(hash("release-tree:gen3")), "gen3", f.trust, f.signingKey, undefined,
      { "operator.mjs": "// fixture operator\n", "dance-renderer.mjs": "// fixture renderer\n" });
    const body = structuredClone(site.successorPolicyBody), { artifactDigest, sourceDigest } = bootstrap.body;
    Object.assign(body, { generation: 3, bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest });
    Object.assign(body.graph, { releaseRoot: root, schemaPath: join(root, "workerd.capnp"), migrationPlanFile: join(root, "migration-plan.json") });
    body.target.containers = [makeContainerSpec(f.installationId, root, image, f.dirs.plan, state.networkId,
      body.graph.stateRoots, f.dirs.runtime, "pirate-web2-gen3", f.upstreamPort, primary ? f.dirs.secrets : undefined)];
    return { priorPolicy: successorPolicy, successorPolicy: signRecord(body, f.trust, f.signingKey), successorBootstrap: bootstrap,
      controllerApproval: await f.signControllerApproval(3, artifactDigest as Hex, sourceDigest as Hex,
        web2TargetDigest(body.target, f.ingress, f.dirs.runtime)) };
  }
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
  return { f, site, managed, service, beforeRemoval, files, at, save, upgrade, restore, rollback, third, closed, answers, present };
}
