// One installed first site on a primary Handshake name, as its service sees it.
// Records, files, TLS readback, listener and both application peers are real.
// The container and the application's own work are simulated.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { keccak256, stringToHex } from "viem";
import { recordedLifetime } from "../../deploy/linux/container-lifetime.ts";
import { canonicalDigest, verifyRecord } from "../../deploy/linux/installed-records.ts";
import { collectorInstallationBytes, readCollectorInstallation } from "../../deploy/linux/web2-collector-installation.ts";
import type { CollectorEvidencePorts } from "../../deploy/linux/web2-collector-source.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { authenticateWeb2InstallationAuthorization, type Web2HostAdmission, type Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingInputs } from "../../deploy/linux/web2-runtime-binding.ts";
import { installedCollection } from "../../deploy/linux/web2-service.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { bytes32, canonical } from "../../packages/community/common.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ApplicationReleaseBody, web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBodyFor } from "../../packages/community/web2-publishing-activation.ts";
import type { LinuxCommunityEnv } from "../../services/linux-community.ts";
import { siteCollectorSelection } from "../../services/linux-recognition-confirmation.ts";
import { collectorPeer } from "./web2-collector-peer.ts";
import { collectorPlace } from "./web2-collector-place.ts";
import { h } from "./web2-directory.ts";
import { renewalInstallation } from "./web2-renewal-installation.ts";
import { renewalPractice } from "./web2-renewal-practice.ts";

export async function collectorHost(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "collector-host-")));
  const cleanup: Array<() => unknown> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const step of cleanup) await step(); });
  const site = await renewalInstallation(true, 3600), { draft, authority, f: { host, service, scope } } = site;
  const { deployment, configuration, origin } = draft, { trust } = host;
  const installationId = scope.hostInstallationId, durableScope = "2".repeat(64), now = Date.now();
  let answering: { env: LinuxCommunityEnv; bootId: string } | undefined;
  const place = await collectorPlace(root, { origin, installationId, durableScope, answering: () => answering! });
  cleanup.unshift(place.close);
  const { at, save, hostFingerprint, targetDigest, readbacks, currentAdmissionFile } = place;
  const template = renewalPractice(draft, root, false), artifactDigest = h("4"), sourceDigest = h("5");
  const installed = place.release(host, draft, { template, artifactDigest, sourceDigest,
    deployment: canonical(deployment), recognition: canonical(configuration.policies.recognition) }), { policy, release } = installed;
  const applicationRelease = host.sign(web2ApplicationReleaseBody(release.body));
  // The plan is signed before the registration, as the Wizard does it.
  const plan: Web2InstallPlan = { schema: "pirate.linux-web2-install-plan/1", generation: 1, installationId, durableScope,
    hostFingerprint, draft: structuredClone(draft), planId: "web2-" + scope.enrollmentId.slice(2), targetDigest,
    releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
    enrollment: await authenticateWeb2InstallationAuthorization(authority, draft),
    registrationAuthority: { registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
      maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds) } };
  const record = host.sign(plan), planDigest = canonicalDigest(plan);
  site.register();
  const { directoryState } = site.f;
  const pin = await site.revisionTwo(template.learning!.contract), second = site.f.directoryRecords[1]!.c;

  const managedBody = verifyRecord(site.f.installed(site.A), trust);
  const slots = { original: service.sign(siteCollectorSelection(configuration)), practice: service.sign(siteCollectorSelection(second)) };
  const managed = { managedTrust: service.trust, managedProfileHash: bytes32(managedBody.managedProfileHash),
    managedProfileGeneration: managedBody.managedProfileGeneration!, registration: managedBody.registration, slots };
  const activation = host.sign(web2PublishingActivationBodyFor({ plan, attachment: site.first,
    managedProfileHash: managed.managedProfileHash, managedProfileGeneration: managed.managedProfileGeneration }));
  const practice = host.sign(web2PrivatePracticeActivationBodyFor({ plan, privatePractice: template, configurationRevision: 2,
    configurationUri: pin.uri, configurationSha256: pin.sha256, activationTransactionHash: keccak256(stringToHex("v3-config-1")) }));
  const admission: Web2HostAdmission = { schema: "pirate.linux-web2-host-admission/1", generation: 1, installationId,
    directoryInstallationId: scope.installationId, communityId: scope.communityId, hostFingerprint, issuedAt: now - 1000,
    expiresAt: now + 3600_000, targetDigest, draftDigest: canonicalDigest(draft), releaseArtifactDigest: artifactDigest, revokedPlanIds: [] };
  const container = { key: "application", id: "1".repeat(64), startedAt: new Date(now - 60_000).toISOString() };
  const activationText = canonical(activation) + "\n", practiceText = canonical(practice) + "\n";
  const files: Record<string, unknown> = {
    "plans/web2-original.json": record,
    "plans/web2-launch.json": installed.launch(applicationRelease),
    "plans/web2-start-intent.json": { planId: plan.planId, planDigest, targetDigest, installationId },
    "admission/web2-host-admission.json": host.sign(admission),
    "admission/web2-publishing-activation.json": activationText,
    "admission/web2-private-practice-activation.json": practiceText,
    "plans/web2-publishing-activation-applied.json": { schema: "pirate.web2-publishing-activation-applied/1", planId: plan.planId,
      planDigest, activationDigest: canonicalDigest(activation.body),
      // Practice was applied by a later start of the same container.
      containers: [{ ...container, startedAt: new Date(now - 120_000).toISOString() }] },
    "plans/web2-private-practice-activation-applied.json": { schema: "pirate.web2-private-practice-activation-applied/1",
      planId: plan.planId, planDigest, activationDigest: canonicalDigest(practice.body), containers: [container],
      configurationRevision: 2, activationTransactionHash: practice.body.activationTransactionHash,
      learningRecords: practice.body.learningRecords, restartElapsedMs: 1000, publishingActivationDigest: canonicalDigest(activation.body) },
  };
  for (const [path, value] of Object.entries(files)) await save(path, value);

  // As the launcher builds it: from the files, in the order they were written.
  const saved = async (path: string) => JSON.parse(await readFile(at(path), "utf8"));
  const launch = await saved("plans/web2-launch.json");
  const original = JSON.stringify({ schema: "pirate.web2-native-application-original/1",
    record: await saved("plans/web2-original.json"), release: launch.applicationRelease, trust: launch.trust, durableScope }) + "\n";
  const profile = buildWeb2PrivatePracticeFromPolicy(deployment, durableScope, template)
    .applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  // The application compares its original with the one row its setup stored.
  const stored = await web2NativeOriginal(original);
  const row = { original_digest: nativeDigest(stored), original_json: nativeCanonical(stored) };
  const DB = { withSession: () => ({ prepare: (sql: string) => sql,
    batch: async (reads: string[]) => reads.map(sql => ({ results: sql.includes("sqlite_schema") ? [] : [row] })) }) };
  const environment = (bootId: string) => ({ DB, NATIVE_APPLICATION_ORIGINAL_JSON: original,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: canonical(deployment), WEB2_PUBLISHING_ACTIVATION_JSON: activationText,
    RECOGNITION_PROFILE_JSON: canonical(configuration.policies.recognition), COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: profile,
    NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest: canonicalDigest(practice.body) }),
  }) as unknown as LinuxCommunityEnv;

  const { boot, polls } = collectorPeer({ runtime: at("run"), authority: at("inputs/collector.sock"), selection: slots.practice.body,
    original, environment, cleanup, answers(state) { answering = state; } });

  const held = await acquireWeb2ServiceControl(at("control"), installationId, { ownerKind: "web2-service" });
  cleanup.unshift(held.closeControl);
  const evidence = { reads: 0, verified: 0, inspections: 0, alive: true, stopped: false, unreadable: false, containers: [container], managed, pins: new Set<string>([pin.sha256,
    managed.registration.body.configurationSha256]), refusal: undefined as Error | undefined,
    pending: 0, silence: undefined as Promise<void> | undefined };
  const ownFiles = { planDirectory: at("plans"), wizardDirectory: at("plans/wizard"),
    maintenanceDirectory: at("maintenance"), currentAdmissionFile, trust };
  const installation: CollectorEvidencePorts["installation"] = {
    async live() {
      evidence.reads++;
      evidence.pending++;
      await evidence.silence;
      evidence.pending--;
      if (evidence.refusal) throw evidence.refusal;
    },
    bytes: () => collectorInstallationBytes(ownFiles),
    async read() {
      evidence.verified++;
      return readCollectorInstallation(ownFiles);
    },
    async inspect() {
      evidence.inspections++;
      return { running: structuredClone(evidence.containers), alive: () => evidence.alive };
    },
    async ended(application) {
      if (evidence.unreadable) throw Error("inspection_failed");
      const row = evidence.containers.find(({ id }) => id === application.id);
      return Boolean(row) && (evidence.stopped || recordedLifetime([application], [row!]) === "earlier");
    },
  };
  // Every chain call waits here while the chain is told not to answer.
  const chain = { pending: 0, silence: undefined as Promise<void> | undefined };
  const client = new Proxy(authority.client, { get(target, name) {
    const call = Reflect.get(target, name) as unknown;
    return typeof call !== "function" ? call : async (...input: unknown[]) => {
      chain.pending++;
      try {
        await chain.silence;
        return await call.apply(target, input);
      } finally { chain.pending--; }
    };
  } });
  const binding = { policy, bootstrap: host.sign({ artifactDigest, sourceDigest }), trust, lease: held.lease,
    chain: { ...authority, client, initialSetup: true } } as unknown as Web2RuntimeBindingInputs;
  const reasons: string[] = [];
  /** The service's own wiring, as the launch calls it. */
  function collect(connected: boolean, times: { firstRetryMs?: number; retryMs?: number; reasonMs?: number; watchMs?: number; chainMs?: number; viewMs?: number } = {}) {
    const collection = installedCollection({ binding, collector: {
      managed: { bytes: () => Buffer.from(JSON.stringify(evidence.managed)), read: async () => structuredClone(evidence.managed) },
      confirmedPins: expected => expected.map(e => e.sha256).filter(sha256 => evidence.pins.has(sha256)),
    } }, t.signal, connected, { retryMs: 3600_000, watchMs: 25, chainMs: 250, report: reason => { reasons.push(reason); }, ...times });
    collection.attach(installation);
    cleanup.unshift(() => collection.close().catch(() => {}));
    return collection;
  }
  return { at, save, files, boot, collect, evidence, reasons, readbacks, polls, chain, host, service, site, slots, admission, container,
    activation, launch, managedB: verifyRecord(site.f.installed(site.B), trust), directoryState, socket: at("inputs/collector.sock") };
}
