import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, stringToHex } from "viem";
import { verifyRecord } from "../deploy/linux/installed-records.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { authenticateWeb2InstallEnrollment, authenticateWeb2InstallationAuthorization,
  type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { applyWeb2PolicyFeatures, requireWeb2CollectorGraph, web2TargetDigest,
  type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { collectorBodies, reviewedCollector } from "../harness/launch-break-rules.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { initializeWeb2NativeOriginal, web2ApplicationReleaseBody, type Web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody, web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import { collectorUrl } from "../packages/recognition/collector-channel.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { selectionFor } from "../packages/release/managed-publishing-admission.ts";
import type { CommunityEnv } from "../services/community-application.ts";
import { linuxCollectorChoice as derive } from "../services/linux-collector-choice.ts";
import { linuxSiteCollectorSession } from "../services/linux-collector-session.ts";
import { collectorRevisionSend, recognitionRevisionRoute } from "../services/recognition-revision-route.ts";
import { applyNativeBusiness, communityRuntime } from "./community-runtime.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import { renewalInstallation } from "./fixtures/web2-renewal-installation.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";

// Both signed slots can be valid while only one is installed. An included
// registration, a different profile or a stale practice choice must never
// let the application follow whichever revision happens to be readable.
test("the activated primary reconstructs the independently issued collector slot", async t => {
  for (const { practice, fixed } of [
    { practice: false, fixed: false }, { practice: true, fixed: false }, { practice: false, fixed: true },
  ]) {
    const site = await renewalInstallation(true);
    const { authority, draft, f: { host, service, scope } } = site;
    const { origin, configuration, deployment } = draft;
    const { hostInstallationId: installationId, enrollmentId } = scope;
    const template = practice ? renewalPractice(draft, "/fixture", false) : undefined;
    const hostFingerprint = "1".repeat(64), durableScope = "2".repeat(64);
    const primary = registrationIngress(origin, true);
    const ingress = publicIngressFrom({ ...primary, tls: { ...primary.tls,
      placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint } } });
    const base = { installationId, durableScope, secretBindings: [], actors: [],
      applicationBindings: [{ name: "RECOGNITION_PROFILE_JSON", text: canonical(configuration.policies.recognition) }] };
    const hostPolicy = host.sign({
      schema: "pirate.web2-runtime-binding-policy/1", generation: 1, installationId, origin, hostFingerprint,
      ingress, nativeRuntimeDirectory: "/runtime", target: { installationId }, graph: base,
      bootstrapArtifactDigest: h("3"), bootstrapSourceDigest: h("4"),
      issuedAt: site.initialMs - 1000, expiresAt: site.initialMs + 3600000,
      ...(template && { privatePracticeTemplate: template, preassignedCommunityKey: configuration.communityKey }),
    } as unknown as Web2RuntimeBindingPolicy);
    const policy = verifyRecord(hostPolicy, host.trust);
    const boundGraph = (p: Web2RuntimeBindingPolicy) => applyWeb2PolicyFeatures({
      ...p.graph, directoryRuntimeBinding: canonical(deployment),
      applicationBindings: [...p.graph.applicationBindings,
        ...(fixed ? [{ name: "WEB2_PUBLISHING_ATTACHMENT_SHA256", text: site.first.digest }] : [])],
    }, p, draft);
    const graph = boundGraph(policy);
    const release = verifyRecord(host.sign({ schema: "pirate.complete-linux-web2-release/1" as const,
      artifactDigest: policy.bootstrapArtifactDigest, sourceDigest: policy.bootstrapSourceDigest, graph }), host.trust);
    const record = host.sign<Web2InstallPlan>({
      schema: "pirate.linux-web2-install-plan/1", generation: 1, installationId, durableScope,
      planId: "web2-" + enrollmentId.slice(2), draft, hostFingerprint,
      ...(fixed && { publishingAttachmentDigest: site.first.digest }),
      targetDigest: web2TargetDigest(policy.target, ingress, policy.nativeRuntimeDirectory),
      releaseArtifactDigest: release.artifactDigest, releaseSourceDigest: release.sourceDigest,
      enrollment: await authenticateWeb2InstallationAuthorization(authority, draft),
      registrationAuthority: { registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
        maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds) },
    });
    const plan = verifyRecord(record, host.trust);
    requireWeb2CollectorGraph(policy, release.graph, plan, release);
    const choice = release.graph.recognitionCollector;
    assert(choice);

    site.register();
    const packet = verifyRecord(site.f.installed(site.A), host.trust);
    const { registration, serviceTrust: trust } = packet;
    const { config, uri } = parsePlan(registration.body.registrationOriginal.plan);
    const route = reviewedCollector(installationId, {
      hostInstallationId: installationId, hostPolicyHash: hashJson(hostPolicy), issuerHash: hashJson(host.trust),
      origin, enrollmentId, communityId: scope.communityId, communityKey: config.communityKey,
      directoryInstallationId: scope.installationId, publisher: scope.publisher, controller: scope.controller,
      configUri: uri, configurationSha256: registration.body.configurationSha256,
    }, { hostInstallationId: installationId, hostPolicy, trust: host.trust, preparation: { config, uri } },
    { recognition: config.policies.recognition, ...(practice && { learning: { contract: a("4") } }) });
    assert(route.selected);
    const bodies = collectorBodies(route, registration, trust);
    const collector = { original: service.sign(bodies.original),
      ...(bodies.practice && { practice: service.sign(bodies.practice) }) };
    const selected = { selected: true as const, expectedLearningRecords: choice.expectedLearningRecords };
    const installed = authenticateInstalledWeb2ManagedServiceInputs(host.sign({ ...packet, collector }),
      host.trust, installationId, selected).body;
    const slots = { ...selected, registration, trust, collector };
    recognitionRevisionRoute(slots);
    const lookup = collectorSelector(slots);

    const state = site.f.directoryState, head = state.safe;
    state.safe = site.f.directoryRecords[0]!.block;
    const first = await authenticateWeb2InstallEnrollment(authority, plan.draft);
    state.safe = head;
    const pin = template && await site.revisionTwo(template.learning!.contract);
    // The synthetic Directory emits this transaction for its second event.
    const signed = template && pin && host.sign(web2PrivatePracticeActivationBodyFor({
      plan, privatePractice: template, configurationRevision: 2, configurationUri: pin.uri,
      configurationSha256: pin.sha256, activationTransactionHash: keccak256(stringToHex("v3-config-1")),
    }));
    const active = signed && web2PrivatePracticeActivationBody(verifyRecord(signed, host.trust), plan, template);
    const chain = { ...authority, ...(active && { activationTransaction: active.activationTransactionHash,
      privatePracticeRevision: { configurationRevision: 2, learningContract: active.learningRecords } }) };
    const included = await authenticateWeb2InstallEnrollment({ ...chain, initialSetup: true }, plan.draft);
    assert("includedBlock" in included);
    const safe = await authenticateWeb2InstallEnrollment(chain, plan.draft);
    assert(safe.schema === "pirate.linux-web2-enrollment-evidence/1" && "safeBlock" in safe);
    assert.equal(safe.transactionHash, installed.registration.body.registrationOriginal.transactionHash);
    const current = site.f.directoryRecords.at(-1)!.c;
    const expected = lookup(current)!.body;
    assert.deepEqual(expected, (practice ? collector.practice! : collector.original).body);

    const produced = active && buildWeb2PrivatePracticeFromPolicy(deployment, durableScope, active.privatePractice);
    const app = await communityRuntime();
    t.after(app.dispose);
    const DB = app.db;
    await applyNativeBusiness(DB);
    const env = {
      DB, COMMUNITY_DEPLOYMENT_PROFILE_JSON: canonical(deployment),
      ...(fixed && { WEB2_PUBLISHING_ATTACHMENT_SHA256: site.first.digest }),
      NATIVE_APPLICATION_ORIGINAL_JSON: canonical({ schema: "pirate.web2-native-application-original/1",
        record, release: host.sign(web2ApplicationReleaseBody(release)), trust: host.trust, durableScope }),
      WEB2_PUBLISHING_ACTIVATION_JSON: canonical(host.sign(web2PublishingActivationBodyFor({
        plan, attachment: site.first, managedProfileHash: h("b"), managedProfileGeneration: 1,
      }))),
      RECOGNITION_PROFILE_JSON: release.graph.applicationBindings.find(b => b.name === "RECOGNITION_PROFILE_JSON")!.text,
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: produced?.applicationBindings.find(
        b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")?.text,
    } as unknown as CommunityEnv;
    assert.equal(installed.registration.body.custody.custodyBindingDigest, site.first.custodyBindingDigest);
    assert.equal(installed.registration.body.configurationSha256, hashJson(plan.draft.configuration));
    assert.equal(installed.managedProfileGeneration, 1);
    const originalDigest = await initializeWeb2NativeOriginal(DB, env.NATIVE_APPLICATION_ORIGINAL_JSON!);
    const input = { choice, env, safe, installationId, planDigest: nativeDigest(plan),
      originalSha256: installed.registration.body.configurationSha256,
      registrationTransaction: installed.registration.body.registrationOriginal.transactionHash,
      managedProfileHash: installed.managedProfileHash!, managedProfileGeneration: installed.managedProfileGeneration!,
      attachmentDigest: site.first.digest, custodyBindingDigest: installed.registration.body.custody.custodyBindingDigest,
      selectionDigest: selectionFor(installed.registration.body).selectionDigest,
      active: active && produced && { configurationRevision: active.configurationRevision,
        learningRecords: active.learningRecords, digest: active.privatePracticeDigest,
        configurationSha256: active.configurationSha256, profileHash: hashJson(produced.profile) } };
    const actual = await derive(input);
    assert.equal(actual.activatedEnv.WEB2_PUBLISHING_ATTACHMENT_SHA256, site.first.digest);
    assert.deepEqual(actual.target, current);
    assert.deepEqual(actual.selection, expected);
    assert.equal(hashJson(actual.selection), hashJson(expected));
    const challenge = new Request(collectorUrl(actual.selection, "/challenge/collect"), { method: "POST" });
    const send = collectorRevisionSend(actual.selection, async request => {
      assert.equal(request.headers.get("x-pirate-collector-selection"), hashJson(expected));
      return new Response(null, { status: 204 });
    });
    await send(challenge);
    await assert.rejects(derive({ ...input, choice: undefined }), /unselected/);
    const mixed = { ...input, selection: { selected: true } };
    await assert.rejects(derive(mixed), /collector_selection_unexpected/);
    await assert.rejects(derive({ ...input, choice: { ...choice, generation: 2 } }), /target/);
    await assert.rejects(derive({ ...input, originalSha256: h("f") }), /original/);
    await assert.rejects(derive({ ...input, registrationTransaction: h("e") }), /stale/);
    await assert.rejects(derive({ ...input, managedProfileGeneration: 2 }), /profile/);
    for (const field of ["attachmentDigest", "custodyBindingDigest", "selectionDigest"])
      await assert.rejects(derive({ ...input, [field]: h("f") }), /attachment/);
    // A valid replacement grant still cannot stand in for the installed one.
    const replacement = host.sign(web2PublishingActivationBodyFor({
      plan, attachment: site.second, managedProfileHash: h("b"), managedProfileGeneration: 1,
    }));
    const changed = { ...input, env: { ...env, WEB2_PUBLISHING_ACTIVATION_JSON: canonical(replacement) } };
    const renewed = authenticateInstalledWeb2ManagedServiceInputs(site.f.installed(site.B), host.trust, installationId).body;
    const replacementPins = { attachmentDigest: site.second.digest,
      custodyBindingDigest: renewed.registration.body.custody.custodyBindingDigest,
      selectionDigest: selectionFor(renewed.registration.body).selectionDigest };
    const coherent = { ...changed, ...replacementPins };
    assert.notEqual(site.first.digest, site.second.digest);
    if (fixed) {
      await assert.rejects(derive(coherent), /collector_attachment_changed/);
    } else {
      const dynamic = await derive(coherent);
      assert.equal(dynamic.activatedEnv.WEB2_PUBLISHING_ATTACHMENT_SHA256, site.second.digest);
      assert.deepEqual(dynamic.selection, expected);
    }
    // Even with matching caller pins, B must stop before dispatch on a plan fixed to A.
    let sends = 0;
    const run = linuxSiteCollectorSession({ ...(fixed ? coherent : changed), pinnedSend: async () => {
      sends++;
      return new Response(null, { status: 403 });
    } });
    await assert.rejects(run({ signal: new AbortController().signal, check() {}, enter: work => work() }),
      /collector_attachment_changed/);
    assert.equal(sends, 0);
    await assert.rejects(derive({ ...input, safe: plan.enrollment }), /unsettled/);
    await assert.rejects(derive({ ...input, safe: included }), /unsettled/);
    await assert.rejects(derive({ ...input, safe: { ...safe, configurationSha256: h("f").slice(2) } }), /stale/);
    await assert.rejects(derive({ ...input, safe: { ...safe, configurationRevision: 3 } }), /stale/);
    await assert.rejects(derive({ ...input, choice: { ...choice, targetDigest: "a".repeat(64) } }), /target/);
    await assert.rejects(derive({ ...input, managedProfileHash: undefined }), /profile/);
    await assert.rejects(derive({ ...input, managedProfileHash: h("8") }), /profile/);
    const legacy = host.sign(web2PublishingActivationBodyFor({ plan, attachment: site.first }));
    await assert.rejects(derive({ ...input, env: { ...env, WEB2_PUBLISHING_ACTIVATION_JSON: canonical(legacy),
      MANAGED_PROFILE_HASH: input.managedProfileHash } }), /profile/);
    const { sha256: _prior, ...other } = { ...recognitionProfile(config.policies.recognition), origin: "https://other.example" };
    const activation = JSON.parse(env.WEB2_PUBLISHING_ACTIVATION_JSON!);
    activation.body.managedProfileHash = h("a");
    await assert.rejects(derive({ ...input, env: { ...env, WEB2_PUBLISHING_ACTIVATION_JSON: canonical(activation) } }),
      /native_original_signature/);
    for (const change of [{ RECOGNITION_PROFILE_JSON: undefined }, { WEB2_PUBLISHING_ACTIVATION_JSON: undefined },
      { RECOGNITION_PROFILE_JSON: canonical({ ...other, sha256: hashJson(other) }) }])
      await assert.rejects(derive({ ...input, env: { ...env, ...change } }));
    if (input.active) {
      await assert.rejects(derive({ ...input, active: { ...input.active, configurationRevision: 3 } }), /practice/);
      await assert.rejects(derive({ ...input, active: { ...input.active, configurationSha256: hashJson(configuration) } }),
        /practice/);
      await assert.rejects(derive({ ...input, active: { ...input.active, profileHash: h("f") } }), /practice/);
      await assert.rejects(derive({ ...input, safe: first }), /stale/);
      assert.throws(() => recognitionRevisionRoute({ ...slots, collector: { ...collector, practice: collector.original } }),
        /collector_installation_changed/);
      await assert.rejects(derive({ ...input, active: undefined }), /practice/);
      await assert.rejects(derive({ ...input, choice: { ...choice, expectedLearningRecords: a("8") } }), /practice/);
      await assert.rejects(derive({ ...input, choice: { ...choice, privatePracticeDigest: h("9") } }), /practice/);
      await assert.rejects(derive({ ...input, env: { ...env, COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: undefined } }));
    }
    // An upgraded plan has a new target. Publishing stays anchored to the
    // original plan. Neither the environment nor a stale D1 row can promote it.
    const nextPolicy = verifyRecord(host.sign({ ...policy, generation: 2, nativeRuntimeDirectory: "/runtime-2",
      bootstrapArtifactDigest: h("5"), bootstrapSourceDigest: h("6") }), host.trust);
    const nextGraph = boundGraph(nextPolicy);
    const nextRelease = { ...release, graph: nextGraph, artifactDigest: nextPolicy.bootstrapArtifactDigest,
      sourceDigest: nextPolicy.bootstrapSourceDigest };
    const nextPlan = { ...plan, generation: 2, enrollment: safe,
      targetDigest: web2TargetDigest(nextPolicy.target, ingress, nextPolicy.nativeRuntimeDirectory),
      releaseArtifactDigest: nextRelease.artifactDigest, releaseSourceDigest: nextRelease.sourceDigest };
    requireWeb2CollectorGraph(nextPolicy, nextGraph, nextPlan, nextRelease);
    const upgrade: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1", originalDigest, previousGeneration: 1,
      previousPlanDigest: nativeDigest(plan), previousReleaseSha256: nativeDigest(release),
      releaseSha256: nativeDigest(nextRelease), record: host.sign(nextPlan),
      release: host.sign(web2ApplicationReleaseBody(nextRelease)), trust: host.trust, durableScope,
    };
    const upgraded = { ...input, planDigest: nativeDigest(nextPlan), choice: nextGraph.recognitionCollector,
      env: { ...env, NATIVE_APPLICATION_UPGRADE_JSON: canonical(upgrade) } };
    await assert.rejects(derive(upgraded), /web2_native_upgrade_uninitialized/);
    await DB.prepare(`CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,
      original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)`).run();
    await DB.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
      .bind(originalDigest, 2, nativeDigest(upgrade), upgrade.releaseSha256, canonical(upgrade)).run();
    await assert.rejects(derive(input), /web2_native_upgrade_required/);
    await assert.rejects(derive({ ...upgraded, choice: { ...choice, generation: 2 } }), /target/);
    await assert.rejects(derive({ ...upgraded, planDigest: input.planDigest }), /target/);
    assert.deepEqual((await derive(upgraded)).selection, expected);
    if (fixed) await assert.rejects(derive({ ...upgraded, ...replacementPins,
      env: { ...upgraded.env, WEB2_PUBLISHING_ATTACHMENT_SHA256: site.second.digest,
        WEB2_PUBLISHING_ACTIVATION_JSON: canonical(replacement) } }), /collector_attachment_changed/);
    await DB.prepare("UPDATE _pirate_web2_active_release SET generation=1").run();
    await assert.rejects(derive(upgraded), /web2_native_upgrade_changed/);
    assert.equal(site.providerCalls, 0);
    t.diagnostic(canonical({ revision: safe.configurationRevision, selection: hashJson(actual.selection) }));
  }
});
