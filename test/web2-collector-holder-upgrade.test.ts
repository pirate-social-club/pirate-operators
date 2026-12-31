// A successor can be rejected by an original-only holder, or the application
// can reject its opening against D1. A changed signed lineage, stale admission,
// older safe read, or activation receipt rebound to the successor must not open.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { foregroundCollector, type CollectorSource } from "../deploy/linux/web2-foreground-collector.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import type { Web2NativeOriginal, Web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { linuxCollectorChoice } from "../services/linux-collector-choice.ts";
import { collectorLoaded } from "../services/linux-community.ts";
import { siteCollectorSelection } from "../services/linux-recognition-confirmation.ts";
import "./fixtures/service-user.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

test("a primary opens against the active D1 release and retains the original publishing receipt",
  { timeout: 120_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "holder-")));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const dispose of cleanup) await dispose(); });
  const control = join(root, "control");
  await mkdir(control, { mode: 0o700 });
  const site = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true, discussionUpgrade: true,
    authorizationVersion: 2, evidenceDirectory: join(root, "evidence"),
    offlineCollector: { targetDigest: "d".repeat(64), transport: async () => assert.fail("no question") } });
  cleanup.unshift(site.close);
  const { application, chain } = site, { env, db, deployment, grant } = application;
  const { host, service } = await renewalFixture();
  const initial: Web2NativeOriginal = JSON.parse(env.NATIVE_APPLICATION_ORIGINAL_JSON!);
  const next: Web2NativeUpgrade = JSON.parse(application.nextNativeRelease!);
  const first = initial.record.body, { installationId, hostFingerprint } = first;
  const lock = await acquireWeb2ServiceControl(control, installationId, { ownerKind: "web2-service" });
  cleanup.unshift(lock.closeControl);

  // The offline fixture normally has separate native and admission issuers.
  // Use the same host for both as on a completed upgrade. Keep the plan and
  // activation bodies unchanged so the retained applied bytes still match.
  const native = { ...initial, trust: host.trust, record: host.sign(first), release: host.sign(initial.release.body) };
  const original = canonical(native) + "\n", originalNativeDigest = canonicalDigest(native);
  await db.prepare("UPDATE native_application_original SET original_digest=?,original_json=? WHERE singleton=1")
    .bind(originalNativeDigest, canonical(native)).run();
  const body = JSON.parse(env.WEB2_PUBLISHING_ACTIVATION_JSON!).body;
  const activation = canonical(host.sign(body)) + "\n", { scope, admissionReference } = body.attachment.selection;
  const { applied } = application.discussionRenewal!;
  const configuration = application.configuration(), originalSha256 = hashJson(configuration);
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: scope.publisher };
  const registration = service.sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: service.trust.keyId,
    scope, grant, admissionReference, deployment, serviceOrigin: deployment.managedOrigin,
    configurationSha256: originalSha256, registrationOriginal: { plan: planDocument(chain.original.plan),
      transactionHash: chain.original.transactionHash, rawTransaction: chain.original.rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });
  const selection = siteCollectorSelection(configuration), slots = { original: service.sign(selection) };
  const receipt = chain.enrolled.receipt, current = await application.directorySnapshot();
  const safe = { schema: "pirate.linux-web2-enrollment-evidence/1" as const,
    transactionHash: receipt.transactionHash, registrationBlock: String(receipt.blockNumber),
    registrationBlockHash: receipt.blockHash, safeBlock: String(current.blockNumber), safeBlockHash: current.blockHash,
    observedAt: String(Math.floor(Date.now() / 1000)), configurationRevision: 1, configurationSha256: originalSha256.slice(2) };
  const active = { ...next.record.body, targetDigest: "e".repeat(64), enrollment: safe,
    registrationAuthority: { ...first.registrationAuthority, maxSafeBlockAgeSeconds: "10" } };
  const upgrade = { ...next, trust: host.trust, originalDigest: originalNativeDigest,
    release: host.sign(next.release.body), record: host.sign(active) };
  const evidence = (record: Web2NativeUpgrade) => ({ upgrade: record, originalNativeDigest, upgradeDigest: canonicalDigest(record) });
  const activeUpgrade = evidence(upgrade);
  const issuedAt = Date.now() - 1000;
  const admit = (plan: Web2InstallPlan) => host.sign<Web2HostAdmission>({
    schema: "pirate.linux-web2-host-admission/1", installationId, directoryInstallationId: scope.installationId,
    communityId: scope.communityId, generation: plan.generation, hostFingerprint, targetDigest: plan.targetDigest,
    releaseArtifactDigest: plan.releaseArtifactDigest, draftDigest: canonicalDigest(plan.draft), revokedPlanIds: [],
    issuedAt, expiresAt: issuedAt + 180_000 });
  const running = [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" }];
  const socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
  const openings: string[] = [];
  for (const plan of [first, active]) {
    const upgraded = plan === active, bootId = (upgraded ? "b" : "a").repeat(64);
    if (upgraded) {
      await db.prepare("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)").run();
      await db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
        .bind(originalNativeDigest, active.generation, activeUpgrade.upgradeDigest, upgrade.releaseSha256, canonical(upgrade)).run();
    }
    const text = upgraded ? canonical(upgrade) + "\n" : null;
    const child = { ...env, NATIVE_APPLICATION_ORIGINAL_JSON: original, WEB2_PUBLISHING_ACTIVATION_JSON: activation,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!,
      NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest: null }),
      ...(text && { NATIVE_APPLICATION_UPGRADE_JSON: text }) };
    const expectedLoaded = JSON.stringify({ bootId, digest: canonicalDigest(["pirate.linux-collector-loaded/1",
      bootId, plan.generation, original, text, child.COMMUNITY_DEPLOYMENT_PROFILE_JSON, activation,
      child.RECOGNITION_PROFILE_JSON, null, null, null]) });
    const admission = admit(plan), policy = { generation: plan.generation, targetDigest: plan.targetDigest };
    const state = { bootId, running, admission, primary: true, retired: true, holds: [], storagePins: [originalSha256],
      activation, applied, registration, slots, configuration, transaction: safe.transactionHash, safe, lost: t.signal };
    const source: Omit<CollectorSource, "bind"> = {
      original, ...(upgraded && { activeUpgrade }), policy, running, socketPath, bootId, expectedLoaded,
      trust: host.trust, managedTrust: service.trust, managedProfileGeneration: 2,
      managedProfileHash: hashText("actual Web2 fixture managed"),
      async read() { return { ...state, safe: { ...safe, observedAt: String(Math.floor(Date.now() / 1000)) } }; },
      async observe() {
        const response = await collectorLoaded.fetch(new Request("http://private/loaded"), child);
        assert.equal(response.status, 200);
        return JSON.parse(await response.text());
      },
    };
    // Capture the real opening at publication and cancel before socket dispatch.
    async function run(change: Partial<typeof source> = {}, read: Partial<typeof state> = {}) {
      const holder = foregroundCollector(lock.lease, t.signal, async () => ({
        ...source, ...change, async read(signal: AbortSignal) { return { ...await source.read(signal), ...read }; },
        async listen() {
          return { publish(id: string, line: string) {
            assert.equal(id, bootId);
            openings.push(line);
            return { id: crypto.randomUUID(), signal: AbortSignal.abort(), async retire() {} };
          }, async close() {} };
        },
      }));
      try { return await holder.run(); } finally { await holder.close(); }
    }
    const before = openings.length;
    if (upgraded) {
      await assert.rejects(run({ activeUpgrade: undefined }), /collector_spawn_changed/);
      await assert.rejects(run({ activeUpgrade: { ...activeUpgrade, upgradeDigest: originalNativeDigest } }), /collector_upgrade_changed/);
      await assert.rejects(run({ activeUpgrade: { ...activeUpgrade, originalNativeDigest: activeUpgrade.upgradeDigest } }), /collector_upgrade_changed/);
      await assert.rejects(run({ activeUpgrade: evidence({ ...upgrade, previousPlanDigest: originalNativeDigest }) }),
        /web2_native_upgrade_lineage_invalid/);
      await assert.rejects(run({ activeUpgrade: evidence({ ...upgrade, release: native.release }) }),
        /web2_native_upgrade_binding_changed/);
      const changed = { ...active, publishingAttachmentDigest: hashText("another attachment") };
      await assert.rejects(run({ activeUpgrade: evidence({ ...upgrade, record: host.sign(changed),
        release: host.sign({ ...upgrade.release.body, publishingAttachmentDigest: changed.publishingAttachmentDigest }) }) }),
        /web2_native_upgrade_binding_changed/);
      await assert.rejects(run({ activeUpgrade: evidence({ ...upgrade, record: { ...upgrade.record, body: changed } }) }),
        /native_original_signature/);
      await assert.rejects(run({ trust: service.trust }, { admission: service.sign(admission.body) }), /collector_upgrade_changed/);
      for (const change of [{ transactionHash: hashText("different") }, { registrationBlockHash: hashText("different") },
        { configurationSha256: originalNativeDigest }])
        await assert.rejects(run({ activeUpgrade: evidence({ ...upgrade,
          record: host.sign({ ...active, enrollment: { ...safe, ...change } }) }) }), /collector_registration_changed/);
      await assert.rejects(run({ policy: { ...policy, targetDigest: first.targetDigest } }), /collector_spawn_changed/);
      await assert.rejects(run({ policy: { ...policy, generation: first.generation } }), /collector_spawn_changed/);
      for (const change of [{ releaseArtifactDigest: first.releaseArtifactDigest }, { targetDigest: first.targetDigest },
        { draftDigest: originalNativeDigest }, { generation: plan.generation + 1 }, { revokedPlanIds: [first.planId] }])
        await assert.rejects(run({}, { admission: host.sign({ ...admission.body, ...change }) }),
          /web2_host_admission_binding_changed|collector_generation_changed|web2_install_plan_revoked/);
      await assert.rejects(run({}, { safe: { ...safe, observedAt: String(Number(safe.observedAt) - 11) } }), /collector_unsettled/);
      await assert.rejects(run({}, { applied: canonical({ ...JSON.parse(applied), planDigest: canonicalDigest(active) }) + "\n" }),
        /web2_collector_receipt_mismatch/);
      await assert.rejects(run({}, { activation: canonical(host.sign({ ...body, generation: active.generation })) }),
        /web2_publishing_activation_changed/);
      await assert.rejects(run({}, { primary: false }), /collector_held/);
      await assert.rejects(run({ expectedLoaded: JSON.stringify({ bootId, digest: originalNativeDigest }) }), /collector_loaded_changed/);
    }
    assert.equal(openings.length, before);
    assert.equal(await run(), "cancelled");
    assert.equal(openings.length, before + 1);
    const { installation } = JSON.parse(openings.at(-1)!);
    assert.equal(installation.planDigest, canonicalDigest(plan));
    assert.equal(installation.originalSha256, originalSha256);
    assert.deepEqual(installation.choice, policy);
    const result = await linuxCollectorChoice({ ...installation, env: child });
    assert.deepEqual(result.selection, selection);
    if (upgraded) await assert.rejects(linuxCollectorChoice({ ...installation, env: child, planDigest: canonicalDigest(first) }),
      /collector_target_changed/);
    t.diagnostic(JSON.stringify({ generation: plan.generation, planDigest: installation.planDigest, originalSha256 }));
  }
});
