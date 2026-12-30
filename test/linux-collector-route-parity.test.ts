import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, stringToHex, zeroAddress } from "viem";
import { verifyRecord } from "../deploy/linux/installed-records.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { authenticateWeb2InstallEnrollment, authenticateWeb2InstallationAuthorization,
  type Web2InstallEnrollment, type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { applyWeb2PolicyFeatures, requireWeb2CollectorGraph, web2TargetDigest,
  type Web2CollectorGraph, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { collectorBodies, reviewedCollector } from "../harness/launch-break-rules.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { web2ApplicationReleaseBody, web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody, web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import { checkCollector, collectorUrl, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { web2PublishingActivationEnvironment, type CommunityEnv } from "../services/community-application.ts";
import { communityPrivatePractice } from "../services/community-private-practice.ts";
import { collectorRevisionSend, recognitionRevisionRoute } from "../services/recognition-revision-route.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import { renewalInstallation } from "./fixtures/web2-renewal-installation.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";

// Both signed slots can be valid while only one is installed. An included
// registration, a different profile or a stale practice choice must never
// let the application follow whichever revision happens to be readable.
test("the activated primary reconstructs the independently issued collector slot", async t => {
  for (const practice of [false, true]) {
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
    const graph = applyWeb2PolicyFeatures({ ...policy.graph, directoryRuntimeBinding: canonical(deployment) }, policy, draft);
    const release = verifyRecord(host.sign({ schema: "pirate.complete-linux-web2-release/1" as const,
      artifactDigest: policy.bootstrapArtifactDigest, sourceDigest: policy.bootstrapSourceDigest, graph }), host.trust);
    const record = host.sign<Web2InstallPlan>({
      schema: "pirate.linux-web2-install-plan/1", generation: 1, installationId, durableScope,
      planId: "web2-" + enrollmentId.slice(2), draft, hostFingerprint,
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
    const env = {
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
    const input = { choice, env, safe, managedProfileHash: installed.managedProfileHash,
      active: active && produced && { learningRecords: active.learningRecords, digest: active.privatePracticeDigest,
        configurationSha256: active.configurationSha256, profileHash: hashJson(produced.profile) } };
    const actual = await derive(input);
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
    await assert.rejects(derive({ ...input, safe: plan.enrollment }), /unsettled/);
    await assert.rejects(derive({ ...input, safe: included }), /unsettled/);
    await assert.rejects(derive({ ...input, safe: { ...safe, configurationSha256: h("f").slice(2) } }), /stale/);
    await assert.rejects(derive({ ...input, safe: { ...safe, configurationRevision: 3 } }), /stale/);
    await assert.rejects(derive({ ...input, choice: { ...choice, targetDigest: "a".repeat(64) } }), /target/);
    await assert.rejects(derive({ ...input, managedProfileHash: undefined }), /profile/);
    await assert.rejects(derive({ ...input, managedProfileHash: h("8") }), /profile/);
    const { sha256: _prior, ...other } = { ...recognitionProfile(config.policies.recognition), origin: "https://other.example" };
    const activation = JSON.parse(env.WEB2_PUBLISHING_ACTIVATION_JSON!);
    activation.body.managedProfileHash = h("a");
    await assert.rejects(derive({ ...input, env: { ...env, WEB2_PUBLISHING_ACTIVATION_JSON: canonical(activation) } }),
      /native_original_signature/);
    for (const change of [{ RECOGNITION_PROFILE_JSON: undefined }, { WEB2_PUBLISHING_ACTIVATION_JSON: undefined },
      { RECOGNITION_PROFILE_JSON: canonical({ ...other, sha256: hashJson(other) }) }])
      await assert.rejects(derive({ ...input, env: { ...env, ...change } }));
    if (active) {
      await assert.rejects(derive({ ...input, safe: first }), /stale/);
      assert.throws(() => recognitionRevisionRoute({ ...slots, collector: { ...collector, practice: collector.original } }),
        /collector_installation_changed/);
      await assert.rejects(derive({ ...input, active: undefined }), /practice/);
      await assert.rejects(derive({ ...input, choice: { ...choice, expectedLearningRecords: a("8") } }), /practice/);
      await assert.rejects(derive({ ...input, choice: { ...choice, privatePracticeDigest: h("9") } }), /practice/);
      await assert.rejects(derive({ ...input, env: { ...env, COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: undefined } }));
    }
    assert.equal(site.providerCalls, 0);
    t.diagnostic(canonical({ revision: safe.configurationRevision, selection: hashJson(actual.selection) }));
  }
});

// Offline proof only. The host has verified the graph, practice activation and
// enrollment above. No service record, request or slot hint enters this side.
async function derive({ choice, env, safe, active, managedProfileHash }: {
  choice: Web2CollectorGraph["recognitionCollector"];
  env: CommunityEnv;
  safe: Web2InstallEnrollment;
  managedProfileHash?: string;
  active?: { learningRecords: string; digest: string; configurationSha256: string; profileHash: string };
}) {
  assert(choice, "unselected");
  const original = await web2NativeOriginal(env.NATIVE_APPLICATION_ORIGINAL_JSON!);
  const { draft, generation, targetDigest } = original.record.body;
  assert(choice.generation === generation && choice.targetDigest === targetDigest, "target changed");
  assert(env.WEB2_PUBLISHING_ACTIVATION_JSON, "activation required");
  // An old static profile must not stand in for a signed activation pin.
  const loaded = await web2PublishingActivationEnvironment({ ...env, MANAGED_PROFILE_HASH: "" }, original);
  assert(managedProfileHash && loaded.MANAGED_PROFILE_HASH === managedProfileHash &&
    loaded.RECOGNITION_PROFILE_JSON, "profile missing or changed");
  const profile = recognitionProfile(JSON.parse(loaded.RECOGNITION_PROFILE_JSON));
  const first = draft.configuration;
  assert.deepEqual(profile, first.policies.recognition);
  assert(first.configurationRevision === 1 && first.learningRecords === zeroAddress);
  const learningRecords = choice.expectedLearningRecords;
  const practice = communityPrivatePractice(loaded, draft.deployment);
  assert(active ? learningRecords === active.learningRecords && choice.privatePracticeDigest === active.digest &&
    practice && hashJson(practice) === active.profileHash :
    !learningRecords && !choice.privatePracticeDigest && !practice, "practice changed");
  const target = learningRecords ? { ...first, configurationRevision: 2, learningRecords } : first;
  const configurationSha256 = hashJson(target);
  assert(!active || active.configurationSha256 === configurationSha256, "practice target changed");
  assert(safe.schema === "pirate.linux-web2-enrollment-evidence/1" && "safeBlock" in safe, "unsettled");
  assert(safe.configurationRevision === target.configurationRevision &&
    "0x" + safe.configurationSha256 === configurationSha256, "stale");
  const selection: CollectorSelection = {
    schema: "pirate.recognition-collector/1", communityId: target.communityId, installationId: target.installationId,
    configurationSha256, publisher: target.publisher, siteOrigin: target.app.origin,
    serviceOrigin: profile.origin, signer: profile.signer,
  };
  checkCollector(selection, target);
  return { selection, target };
}
