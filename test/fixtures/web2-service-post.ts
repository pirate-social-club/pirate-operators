// Disposable single-process service and application boundary. The service
// controls the port. The peer owns the in-flight group even on a broken POST.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { canonicalDigest, verifyRecord } from "../../deploy/linux/installed-records.ts";
import { compareSettledCollectorReceipts } from "../../deploy/linux/web2-collector-receipts.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { verifyWeb2HostAdmission, type Web2HostAdmission, type Web2EnrollmentEvidence } from "../../deploy/linux/web2-profile-authority.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { planDocument } from "../../packages/community/hosted-enrollment.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody, web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { collectorSelector } from "../../packages/recognition/collector-selection.ts";
import { selectionFor, type ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { linuxCollectorChoice, type SiteInstallation } from "../../services/linux-collector-choice.ts";
import { linuxSiteCollectorSession } from "../../services/linux-collector-session.ts";
import { siteCollectorSelection } from "../../services/linux-recognition-confirmation.ts";
import { servicePort } from "./collector-service-port.ts";
import { postMailbox } from "./service-post-mailbox.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { renewalPractice } from "./web2-renewal-practice.ts";

export async function servicePost(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "service-post-")));
  const control = join(root, "control");
  await mkdir(control, { mode: 0o700 });
  const bootId = randomBytes(32).toString("hex");
  const peer = await servicePort(t, root, bootId);
  let mailbox!: Awaited<ReturnType<typeof postMailbox>>;
  const site = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true,
    authorizationVersion: 2, evidenceDirectory: join(root, "evidence"),
    offlineCollector: { targetDigest: peer.plan.targetDigest, transport: request => mailbox.question(request) } });
  const owners: Array<{ close(): Promise<void> }> = [];
  t.after(async () => {
    mailbox?.release.resolve();
    for (const owner of owners) await owner.close();
    try { await site.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const { application, chain } = site, { env, deployment, grant } = application;
  const text = env.NATIVE_APPLICATION_ORIGINAL_JSON!, activation = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
  const native = await web2NativeOriginal(text), plan = native.record.body;
  const { draft, installationId, generation, targetDigest, hostFingerprint, releaseArtifactDigest, planId } = plan;
  assert.deepEqual({ installationId, generation, targetDigest }, peer.plan);
  const publishing = web2PublishingActivationBody(verifyRecord(JSON.parse(activation), native.trust), plan);
  const { scope, admissionReference } = publishing.attachment.selection;
  assert.deepEqual(publishing.attachment.selection.grant, grant);
  assert.equal(draft.origin, deployment.origin);
  const { host, service } = await renewalFixture();
  const { trust, sign } = service;
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: scope.publisher };
  const first = application.configuration();
  const registration = sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: trust.keyId,
    scope, grant, serviceOrigin: deployment.managedOrigin, admissionReference, deployment,
    configurationSha256: hashJson(first), registrationOriginal: { plan: planDocument(chain.original.plan),
      transactionHash: chain.original.transactionHash, rawTransaction: chain.original.rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });
  const learning = await chain.deployLearningResultsV5();
  const before = await chain.holdSafe();
  const second = await chain.publishPrivatePracticeRevision(learning);
  assert.equal((await application.liveConfiguration()).configurationRevision, 1);
  chain.releaseSafe();
  const approved = await application.directorySnapshot();
  assert.deepEqual(approved.config, second);
  const { log } = approved.configurationEvidence;
  const template = renewalPractice(draft, root, false);
  template.learning!.contract = second.learningRecords;
  const signed = host.sign(web2PrivatePracticeActivationBodyFor({ plan, privatePractice: template,
    configurationRevision: 2, configurationUri: log.args.uri, configurationSha256: hashJson(second),
    activationTransactionHash: log.transactionHash }));
  const practice = web2PrivatePracticeActivationBody(verifyRecord(signed, host.trust), plan, template);
  const profile = buildWeb2PrivatePracticeFromPolicy(draft.deployment, native.durableScope, template);
  const practiceText = profile.applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  const practiceActivationDigest = canonicalDigest(practice);
  const original = sign(siteCollectorSelection(first)), successor = sign(siteCollectorSelection(second));
  const slots = { registration, trust, selected: true as const, expectedLearningRecords: second.learningRecords,
    collector: { original, practice: successor } };
  assert.deepEqual(collectorSelector(slots)(first), original);
  mailbox = await postMailbox(t, site, slots);
  await chain.holdSafe(before);

  // Retain the exact fixture inputs before the child starts. Neither this
  // expectation nor its boot identifier is learned from the readback.
  const deploymentText = env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!, recognition = env.RECOGNITION_PROFILE_JSON!;
  const digest = createHash("sha256").update(JSON.stringify(["pirate.linux-collector-loaded/1",
    bootId, generation, text, null, deploymentText, activation, recognition, practiceText, null, practiceActivationDigest])).digest("hex");
  const expectedLoaded = JSON.stringify({ bootId, digest });
  const child = { ...env, COMMUNITY_DEPLOYMENT_PROFILE_JSON: deploymentText,
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: practiceText,
    NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest }) };
  peer.boot(child, expectedLoaded);
  const now = Date.now();
  const admission: Web2HostAdmission = { schema: "pirate.linux-web2-host-admission/1", installationId,
    directoryInstallationId: scope.installationId, communityId: scope.communityId, generation, hostFingerprint,
    releaseArtifactDigest, targetDigest, draftDigest: canonicalDigest(draft), revokedPlanIds: [],
    issuedAt: now - 1000, expiresAt: now + 180_000 };
  const expired = host.sign({ ...admission, expiresAt: now });
  const next = host.sign({ ...admission, generation: generation + 1 });
  const running = { key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" };
  const applied = canonical({ schema: "pirate.web2-private-practice-activation-applied/1",
    planId, planDigest: canonicalDigest(plan), activationDigest: practiceActivationDigest,
    containers: [running], configurationRevision: 2, activationTransactionHash: log.transactionHash,
    learningRecords: practice.learningRecords, restartElapsedMs: 1000, publishingActivationDigest: canonicalDigest(publishing) }) + "\n";
  const state = { bootId, expectedLoaded, generation, instance: running.id, admission: host.sign(admission),
    held: false, retired: true, storage: true, gate: true, slot: successor,
    applied: application.discussionRenewal!.applied, practice: applied };
  const settled = canonical(state);

  async function acquire() {
    const holder = await acquireWeb2ServiceControl(control, installationId, { ownerKind: "web2-service" });
    const lifetime = new AbortController();
    const lost = AbortSignal.any([lifetime.signal, t.signal]);
    let active: Awaited<ReturnType<typeof peer.open>> | undefined;
    function check() {
      lost.throwIfAborted();
      assert.equal(canonical(state) === settled, true, "installation changed");
    }
    async function inspect() {
      lost.throwIfAborted();
      await holder.lease.assertHeld();
      if (!state.gate) throw Error("gate_closed");
      if (!state.storage) throw Error("storage_unavailable");
      if (!state.retired) throw Error("prior_writer_active");
      if (state.held) throw Error("transition_held");
      if (state.bootId !== bootId) throw Error("boot_changed");
      const current = verifyWeb2HostAdmission({ trust: host.trust, now: Date.now, installationId, draft,
        releaseArtifactDigest, targetDigest, hostFingerprint, minimumGeneration: generation, planId }, state.admission);
      if (current.generation !== generation) throw Error("admission_generation_changed");
      if (state.generation !== generation) throw Error("generation_changed");
      compareSettledCollectorReceipts({ originalPlan: plan, running: [{ ...running, id: state.instance }],
        publishing: { verified: publishing, applied: state.applied }, practice: { verified: practice, applied: state.practice } });
      const view = await application.directorySnapshot();
      assert.equal(view.eligibility.status, "available");
      if (view.config.configurationRevision === 1) throw Error("approval_pending");
      assert.equal(view.configurationEvidence.log.transactionHash, practice.activationTransactionHash);
      assert.deepEqual(collectorSelector({ ...slots, collector: { original, practice: state.slot } })(view.config), successor);
      const receipt = chain.enrolled.receipt;
      assert.equal(receipt.transactionHash, registration.body.registrationOriginal.transactionHash);
      assert(receipt.blockNumber <= view.blockNumber);
      assert.equal((await chain.client.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash);
      const safe: Web2EnrollmentEvidence = { schema: "pirate.linux-web2-enrollment-evidence/1",
        registrationBlock: String(receipt.blockNumber), registrationBlockHash: receipt.blockHash,
        transactionHash: chain.original.transactionHash, observedAt: String(Math.floor(Date.now() / 1000)),
        safeBlock: String(view.blockNumber), safeBlockHash: view.blockHash,
        configurationRevision: 2, configurationSha256: hashJson(view.config).slice(2) };
      const input: SiteInstallation = { env: child, safe, installationId, planDigest: canonicalDigest(plan),
        choice: { generation, targetDigest, expectedLearningRecords: practice.learningRecords,
          privatePracticeDigest: practice.privatePracticeDigest },
        originalSha256: registration.body.configurationSha256, registrationTransaction: registration.body.registrationOriginal.transactionHash,
        managedProfileHash: hashText("actual Web2 fixture managed"), managedProfileGeneration: 2,
        custodyBindingDigest: registration.body.custody.custodyBindingDigest, attachmentDigest: publishing.attachmentDigest,
        selectionDigest: selectionFor(registration.body).selectionDigest,
        active: { configurationRevision: 2, learningRecords: practice.learningRecords, digest: practice.privatePracticeDigest,
          configurationSha256: practice.configurationSha256, profileHash: hashJson(profile.profile) } };
      assert.deepEqual((await linuxCollectorChoice(input)).selection, successor.body);
      await peer.observe(state.expectedLoaded);
      await holder.lease.assertHeld();
      check();
      const expiresAt = Math.min(current.expiresAt, grant.expiresAt * 1000);
      assert(grant.validFrom * 1000 <= Date.now() && Date.now() < expiresAt);
      return { input, expiresAt };
    }
    async function close() {
      lifetime.abort();
      active?.cut();
      await holder.closeControl();
    }
    async function open() {
      lost.throwIfAborted();
      assert(!active);
      await inspect();
      const poll = Promise.withResolvers<void>();
      const wire = await peer.open(async (id, signal) => {
        const { input, expiresAt } = await inspect();
        signal.throwIfAborted();
        return { bootId: id, lost, check, expiresAt, run: linuxSiteCollectorSession({ ...input,
          async pinnedSend(request) {
            await holder.lease.assertHeld();
            check();
            if (request.url.endsWith("/collect") && !request.url.includes("/challenge/")) poll.resolve();
            const response = await mailbox.collect(request);
            try {
              await holder.lease.assertHeld();
              check();
              return response;
            } catch (error) {
              void response.body?.cancel().catch(() => {});
              throw error;
            } finally {
              if (mailbox.isHeld(request)) peer.events.push("send-exit");
            }
          } }) };
      });
      active = wire;
      return { ...wire, lose: close, poll: Promise.race([poll.promise,
        wire.drained.then(() => assert.fail("session ended before first signed poll"))]),
        async stop() { lifetime.abort(); await wire.stop(); await holder.closeControl(); } };
    }
    const owner = { open, close, lost };
    owners.push(owner);
    return owner;
  }
  return { acquire, mailbox, peer, site, state, expired, next, original };
}
