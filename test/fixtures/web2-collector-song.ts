// The first song's community as its own server installed it. The collector's
// source reads the real files, approval, managed record, storage journal and
// chain. Load this only after primary-service-key.ts has set the registrar.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Miniflare } from "miniflare";
import { openCommunityMediaVault } from "../../deploy/linux/community-media-bootstrap.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import { acceptPrimaryApproval, primaryAdmission, primaryAdmissionBytes } from "../../deploy/linux/primary-admission.ts";
import { readFileNow } from "../../deploy/linux/private-files-now.ts";
import { startTicks } from "../../deploy/linux/web2-app-watch.ts";
import { collectorInstallationBytes, readCollectorInstallation } from "../../deploy/linux/web2-collector-installation.ts";
import type { CollectorEvidencePorts } from "../../deploy/linux/web2-collector-source.ts";
import { openWeb2ConfigurationPins, type Web2ConfigurationPins } from "../../deploy/linux/web2-configuration-pins.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { collectorPins, readCollectorManaged } from "../../deploy/linux/web2-production-bootstrap.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingInputs } from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { megaethReadClient } from "../../packages/community/chain.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { parsePlan, parsePolicyDocument, planDocument } from "../../packages/community/hosted-enrollment.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import type { LinuxCommunityEnv } from "../../services/linux-community.ts";
import { siteCollectorSelection } from "../../services/linux-recognition-confirmation.ts";
import { communityStorageHost } from "./community-storage-host.ts";
import { filebaseBuckets } from "./filebase-buckets.ts";
import { keptD1Handles } from "./kept-d1-handles.ts";
import { issue } from "./primary-service-key.ts";
import { postMailbox } from "./service-post-mailbox.ts";
import { collectorPlace } from "./web2-collector-place.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { renewalPractice } from "./web2-renewal-practice.ts";

/** Calls, total and longest time of each part, without changing its answer. */
function costs() {
  const parts: Record<string, { calls: number; ms: number; maxMs: number }> = {};
  function part(name: string) {
    const own = parts[name] = { calls: 0, ms: 0, maxMs: 0 };
    return () => {
      const started = performance.now();
      return () => {
        const ms = performance.now() - started;
        own.calls++;
        own.ms += ms;
        own.maxMs = Math.max(own.maxMs, ms);
      };
    };
  }
  return {
    timed<A extends unknown[], R>(name: string, work: (...args: A) => Promise<R>) {
      const start = part(name);
      return async (...args: A) => {
        const end = start();
        try { return await work(...args); } finally { end(); }
      };
    },
    now<A extends unknown[], R>(name: string, work: (...args: A) => R) {
      const start = part(name);
      return (...args: A) => {
        const end = start();
        try { return work(...args); } finally { end(); }
      };
    },
    snapshot: () => Object.fromEntries(Object.entries(parts).map(([name, { calls, ms, maxMs }]) =>
      [name, [calls, Math.round(ms), Math.round(maxMs * 10) / 10]])),
  };
}

/** With `runtime` the caller owns the community's database and files. */
export async function collectorSong(t: TestContext, { runtime }: { runtime?: Miniflare } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "post-")));
  // Last opened, first closed: the folder goes after all that lives in it.
  const cleanup: Array<() => unknown> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const step of cleanup) await step(); });
  const installationId = "web2-first-song-fixture-installation", durableScope = "a".repeat(64);
  const origin = "https://song.hns-test", { host, service, installed, config } = await renewalFixture();
  let child: LinuxCommunityEnv, mailbox!: Awaited<ReturnType<typeof postMailbox>>;
  const bootId = "b".repeat(64);
  const place = await collectorPlace(root, { origin, installationId, durableScope, answering: () => ({ env: child, bootId }) });
  cleanup.unshift(place.close);
  const { at, save, ingress, hostFingerprint, targetDigest } = place;
  const site = await web2FirstSongFixture({ runtime, nativeOriginal: true, discussionRenewal: true, authorizationVersion: 2, origin,
    evidenceDirectory: at("evidence"), offlineCollector: { targetDigest, transport: request => mailbox.question(request),
      host: { fingerprint: hostFingerprint, trust: host.trust, sign: host.sign } } });
  cleanup.unshift(site.close);
  const { application, chain } = site, { env, deployment, grant } = application;
  const activation = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
  const native = await web2NativeOriginal(env.NATIVE_APPLICATION_ORIGINAL_JSON!), plan = native.record.body as Web2InstallPlan;
  const { generation, draft, releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest } = plan;
  const planDigest = canonicalDigest(plan);
  const publishing = web2PublishingActivationBody(verifyRecord(JSON.parse(activation), host.trust), plan);
  const { scope, admissionReference } = publishing.attachment.selection, first = application.configuration();
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: scope.publisher };
  const registration = service.sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: service.trust.keyId,
    scope, grant, admissionReference, deployment, serviceOrigin: deployment.managedOrigin,
    configurationSha256: hashJson(first), registrationOriginal: { plan: planDocument(chain.original.plan),
      transactionHash: chain.original.transactionHash, rawTransaction: chain.original.rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });

  // The activation is on the chain. The safe head comes only later.
  const learning = await chain.deployLearningResultsV5(), prior = await chain.holdSafe();
  const second = await chain.publishPrivatePracticeRevision(learning);
  assert.deepEqual(await application.liveConfiguration(), first);
  chain.releaseSafe();
  const { log } = (await application.directorySnapshot()).configurationEvidence;
  await chain.holdSafe(prior);

  const template = renewalPractice(draft, root, false);
  template.learning!.contract = second.learningRecords;
  const { policy, release, launch } = place.release(host, draft, { template, artifactDigest, sourceDigest,
    deployment: env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!, recognition: env.RECOGNITION_PROFILE_JSON!, custody });
  const practice = host.sign(web2PrivatePracticeActivationBodyFor({ plan, privatePractice: template,
    configurationRevision: 2, configurationUri: log.args.uri, configurationSha256: hashJson(second),
    activationTransactionHash: log.transactionHash }));
  const running = [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" }];
  const issuedAt = Date.now() - 1000, practiceActivationDigest = canonicalDigest(practice.body);
  await save("plans/web2-original.json", native.record);
  await save("plans/web2-launch.json", launch(native.release));
  await save("plans/web2-start-intent.json", { planId: plan.planId, planDigest, targetDigest, installationId });
  await save("admission/web2-host-admission.json", host.sign<Web2HostAdmission>({
    schema: "pirate.linux-web2-host-admission/1", installationId, directoryInstallationId: scope.installationId,
    communityId: scope.communityId, generation, hostFingerprint, releaseArtifactDigest: artifactDigest, targetDigest,
    draftDigest: canonicalDigest(draft), revokedPlanIds: [], issuedAt, expiresAt: issuedAt + 180_000 }));
  await save("admission/web2-publishing-activation.json", activation);
  await save("plans/web2-publishing-activation-applied.json", application.discussionRenewal!.applied);
  await save("admission/web2-private-practice-activation.json", practice);
  await save("plans/web2-private-practice-activation-applied.json", {
    schema: "pirate.web2-private-practice-activation-applied/1", planId: plan.planId, planDigest,
    activationDigest: practiceActivationDigest, containers: running, configurationRevision: 2,
    activationTransactionHash: log.transactionHash, learningRecords: second.learningRecords, restartElapsedMs: 1000,
    publishingActivationDigest: canonicalDigest(publishing) });

  // As the launcher builds it: from the files, in the order they were written.
  const saved = async (path: string) => JSON.parse(await readFile(at(path), "utf8"));
  const started = await saved("plans/web2-launch.json");
  const original = JSON.stringify({ schema: "pirate.web2-native-application-original/1",
    record: await saved("plans/web2-original.json"), release: started.applicationRelease, trust: started.trust, durableScope }) + "\n";
  const profile = buildWeb2PrivatePracticeFromPolicy(draft.deployment, durableScope, template)
    .applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  const directory = await mkdtemp(at("run/boot-")), socketPath = directory + "/serve.sock";
  await save(directory.slice(root.length + 1) + "/web2-original.json", original);
  // Only what a server binds. The installed application adds the rest itself.
  const { CATALOG_ACCOUNT_FENCE: _fence, CATALOG_TRANSPORT: _transport, ...bindings } = env;
  const bound = { ...bindings, DB: keptD1Handles(env.DB), NATIVE_APPLICATION_ORIGINAL_JSON: original,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!, COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: profile,
    NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest }),
    UPGRADE_HOLD: { fetch: async () => new Response(null, { status: 404 }) } as unknown as NonNullable<typeof env.UPGRADE_HOLD> };
  child = bound;

  const identity = { communityId: scope.communityId, installationId: scope.installationId, enrollmentId: scope.enrollmentId };
  assert(ingress.tls.kind === "hns-primary" && ingress.tls.placement);
  await acceptPrimaryApproval(ingress, identity, issue({ schema: "pirate.hns-primary-approval/1", origin, ...identity,
    ...ingress.tls.placement, spkiSha256: place.entrance.allowedSpkiSha256[0], issuedAt: 1700000000, sequence: 1 }));

  const slots = { original: service.sign(siteCollectorSelection(first)), practice: service.sign(siteCollectorSelection(second)) };
  mailbox = await postMailbox(t, site, { selected: true, registration, trust: service.trust,
    expectedLearningRecords: second.learningRecords, collector: slots });
  const now = Math.floor(Date.now() / 1000), { publisherPolicy } = installed(config("policy", now, now + 60)).body;
  const { communityId: _, communityKey: __, installationId: ___, ...directoryDeployment } = deployment.directoryProfile;
  const { registrar, registrarRevision } = chain.original.plan;
  const managedPolicy = { ...publisherPolicy as object, deployment: directoryDeployment, registrar,
    registrarRevision: String(registrarRevision), maxSafeBlockAgeSeconds: 600 };
  await save("managed-inputs.json", host.sign<InstalledWeb2ManagedServiceInputs>({
    schema: "pirate.linux-web2-managed-service-inputs/1", installationId, serviceTrust: service.trust, registration,
    publisherPolicy: managedPolicy, collector: slots, managedProfileHash: hashText("actual Web2 fixture managed"), managedProfileGeneration: 2 }));

  const cost = costs(), keys = await communityStorageHost(installationId), storage = filebaseBuckets(), stateRoot = at("plans/wizard");
  cleanup.unshift(keys.close);
  const token = Buffer.from(crypto.randomUUID() + ":secret:community").toString("base64");
  storage.key(token);
  /** One service run: its lease, its storage and pins, and what it reads. */
  async function serve(fresh: boolean) {
    const lock = await acquireWeb2ServiceControl(at("control"), installationId, { ownerKind: "web2-service" });
    const steps: Array<() => unknown> = [lock.closeControl];
    const stop = async () => { for (const step of steps.splice(0)) await step(); };
    cleanup.unshift(stop);
    const lease = { ...lock.lease, assertHeld: cost.timed("lease", () => lock.lease.assertHeld()) };
    const vault = await openCommunityMediaVault({ stateRoot, lease, channel: keys.channel, keyRef: "community-media",
      keyGeneration: 1, installationId, send: storage.send });
    steps.unshift(() => vault.dispose());
    if (fresh) assert.equal((await vault.checkAndSave({ requestId: "11".repeat(16), token, baseGeneration: null })).state, "saved");
    let pins: Web2ConfigurationPins | undefined;
    const openPins = async () => {
      const own = await openWeb2ConfigurationPins({ stateRoot, vault, lease, installationId, send: storage.send });
      steps.unshift(() => own.close());
      return pins = own;
    };
    // Only setup opens this journal before the collector asks for it.
    if (fresh) for (const [operationId, uri, value] of [
      [parsePlan(registration.body.registrationOriginal.plan).commitment, chain.original.plan.uri, first],
      [hashJson({ schema: "pirate.web2-activation-rev2-pin/1", communityId: scope.communityId, sha256: hashJson(second) }), log.args.uri, second],
    ] as const) await (pins ?? await openPins()).pin({ operationId, uri: uri!, bytes: new TextEncoder().encode(canonical(value)), sha256: hashJson(value) });

    const managedHost = { bindingPolicy: policy.body, managedInputsTrust: host.trust, policy: parsePolicyDocument(managedPolicy) };
    const ownFiles = { planDirectory: at("plans"), wizardDirectory: stateRoot,
      maintenanceDirectory: at("maintenance"), currentAdmissionFile: place.currentAdmissionFile, trust: host.trust };
    const files = cost.timed("files", () => readCollectorInstallation(ownFiles));
    const approval = cost.timed("approval", () => primaryAdmission(ingress, identity, true));
    // The installation's own `load` verifies the plan again. Its gate needs Caddy.
    const load = cost.timed("load", async () => {
      const body = verifyRecord(await readPrivateJSON<SignedRecord<Web2InstallPlan>>(at("plans/web2-original.json")), host.trust);
      assert.equal(canonicalDigest(body), planDigest);
      assert.equal(canonicalDigest(linuxWeb2DraftFrom(body.draft)), canonicalDigest(body.draft));
    });
    const ticks = startTicks(process.pid);
    const ports: Omit<CollectorEvidencePorts, "policy" | "bootstrap" | "trust" | "chain"> = {
      installation: {
        live: () => lease.assertHeld(),
        bytes: cost.now("bytes", () => [...collectorInstallationBytes(ownFiles), ...primaryAdmissionBytes(ingress)]),
        async read() {
          await lease.assertHeld();
          const reading = await files();
          await load();
          assert.equal(await approval(), null);
          await lease.assertHeld();
          return reading;
        },
        inspect: cost.timed("inspect", async () => ({ running: structuredClone(running), alive: () => startTicks(process.pid) === ticks })),
        ended: async () => false,
      },
      managed: {
        bytes: cost.now("managedBytes", () => readFileNow(at("managed-inputs.json"), 16 * 1024 ** 2)),
        read: cost.timed("managed", () => readCollectorManaged(() =>
          readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(at("managed-inputs.json"), 16 * 1024 ** 2), managedHost)),
      },
      confirmedPins: cost.now("pins", collectorPins(stateRoot, () => pins, openPins, vault)),
    };
    const binding = { policy, bootstrap: host.sign({ artifactDigest, sourceDigest }), trust: host.trust, lease,
      chain: { client: megaethReadClient(undefined, deployment.rpcUrl), send: communityIpfsTransport(deployment), now: () => BigInt(Math.floor(Date.now() / 1000)),
        maxSafeBlockAgeSeconds: 600n, deployment: directoryDeployment, registrar, registrarRevision, initialSetup: true },
    } as unknown as Web2RuntimeBindingInputs;
    return { binding, ports, managedHost, stop };
  }
  const current = await serve(true);
  return { at, save, site, child, mailbox, selected: slots.practice.body, bootId, socketPath, authority: at("inputs/collector.sock"),
    ...current, cost, release, hostKey: host, readbacks: place.readbacks, practiceDigest: practiceActivationDigest,
    /** Stops the stand-in for the application's own entrance and frees its port. */
    entranceClosed: place.closed,
    /** The next service on this server, after `stop`. The application goes on. */
    again: () => serve(false) };
}
