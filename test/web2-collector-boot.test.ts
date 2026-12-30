import assert from "node:assert/strict";
import test from "node:test";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { canonicalDigest, verifyRecord } from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { web2CollectorBoot } from "../deploy/linux/web2-collector-boot.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../deploy/linux/web2-private-practice-release.ts";
import { authenticateWeb2InstallEnrollment, authenticateWeb2InstallationAuthorization,
  type Web2HostAdmission, type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { applyWeb2PolicyFeatures, web2TargetDigest, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { bytes32, canonical, hashJson } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ApplicationReleaseBody, type Web2NativeOriginal, type Web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { h } from "./fixtures/web2-directory.ts";
import { renewalInstallation } from "./fixtures/web2-renewal-installation.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";

// A signed activation can be present but withheld from this child. A template
// can precede practice. The same original survives upgrade and return, while
// the launch, active plan, admission window and actual boot can all differ.
test("collector metadata belongs only to the loaded serve boot and never enters ordinary bindings", async t => {
  const site = await renewalInstallation(true);
  const { draft, authority, initialMs: now, f: { host, scope } } = site;
  const { deployment, configuration, origin } = draft;
  const installationId = scope.hostInstallationId, durableScope = "2".repeat(64), hostFingerprint = "1".repeat(64);
  const primary = registrationIngress(origin, true);
  const ingress = publicIngressFrom({ ...primary, tls: { ...primary.tls,
    placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint } } });
  const recognition = canonical(configuration.policies.recognition);
  const graph: NativeGraph = {
    installationId, durableScope, releaseRoot: "/release", schemaPath: "/release/workerd.capnp",
    stateRoots: { configuration: "/plans", database: "/db", objects: "/objects", jobs: "/jobs",
      scheduler: "/scheduler", readiness: "/ready" }, socket: "/run/site/control.sock",
    applicationBindings: [{ name: "RECOGNITION_PROFILE_JSON", text: recognition },
      { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: "/private/web2-publishing-activation.json" }],
    actors: [], secretBindings: [], requiredRoles: ["application"], queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope }, directoryRuntimeBinding: canonical(deployment), allowedOrigins: [],
    listenAddress: "localhost:8443", tls: { keyFile: "/tls", certificateFile: "/cert" },
    migrationPlanFile: "/release/migration-plan.json", probePlanFile: "/probe", readbackKeyFile: "/readback",
  };
  const template = renewalPractice(draft, "/fixture", false);
  const enrollment = await authenticateWeb2InstallationAuthorization(authority, draft);
  site.register();
  const settled = await authenticateWeb2InstallEnrollment(authority, draft);
  const managed = verifyRecord(site.f.installed(site.A), host.trust);
  assert(managed.managedProfileGeneration);
  const pins = { managedProfileHash: bytes32(managed.managedProfileHash), managedProfileGeneration: managed.managedProfileGeneration,
    custodyBindingDigest: managed.registration.body.custody.custodyBindingDigest };
  const currentAdmissionFile = "/private/admission";
  function installed(generation: number, practice: boolean, publishingAttachmentDigest?: typeof site.first.digest) {
    const artifactDigest = h(String(generation)), sourceDigest = h("4");
    const policy = host.sign({ schema: "pirate.web2-runtime-binding-policy/1", generation, installationId, origin,
      hostFingerprint, ingress, graph, target: { installationId }, nativeRuntimeDirectory: "/run/site", currentAdmissionFile,
      bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest, issuedAt: now - 1000, expiresAt: now + 60000,
      ...(practice && { privatePracticeTemplate: template, preassignedCommunityKey: configuration.communityKey }),
    } as unknown as Web2RuntimeBindingPolicy);
    const bound = publishingAttachmentDigest ? { ...graph, applicationBindings: [...graph.applicationBindings,
      { name: "WEB2_PUBLISHING_ATTACHMENT_SHA256", text: publishingAttachmentDigest }] } : graph;
    const selected = applyWeb2PolicyFeatures(bound, policy.body, draft);
    const release = host.sign({ schema: "pirate.complete-linux-web2-release/1", root: graph.releaseRoot,
      artifactDigest, sourceDigest, graph: selected } as FullRelease);
    const applicationRelease = host.sign(web2ApplicationReleaseBody(release.body));
    const targetDigest = web2TargetDigest(policy.body.target, ingress, policy.body.nativeRuntimeDirectory);
    const record = host.sign<Web2InstallPlan>({
      schema: "pirate.linux-web2-install-plan/1", generation, installationId, durableScope, hostFingerprint,
      draft, planId: "web2-" + scope.enrollmentId.slice(2), targetDigest, releaseArtifactDigest: artifactDigest,
      releaseSourceDigest: sourceDigest, enrollment: generation === 1 ? enrollment : settled,
      ...(publishingAttachmentDigest && { publishingAttachmentDigest }),
      registrationAuthority: { registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
        maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds) },
    });
    const admission = host.sign<Web2HostAdmission>({ schema: "pirate.linux-web2-host-admission/1", generation,
      installationId, directoryInstallationId: scope.installationId, communityId: scope.communityId, hostFingerprint,
      issuedAt: now, expiresAt: policy.body.expiresAt, targetDigest, draftDigest: canonicalDigest(draft),
      releaseArtifactDigest: artifactDigest, revokedPlanIds: [] });
    const launch = { schema: "pirate.linux-web2-launch/1" as const, trust: host.trust, minimumGeneration: generation,
      release, applicationRelease, currentAdmissionFile, privateRuntimeDirectory: "/run/site", maintenanceDirectory: "/maintenance" };
    return { launch, policy, admission, record, selected };
  }
  const first = installed(1, false), next = installed(2, false);
  const original: Web2NativeOriginal = { schema: "pirate.web2-native-application-original/1", record: first.record,
    release: first.launch.applicationRelease, trust: host.trust, durableScope };
  const originalDigest = nativeDigest(original);
  const activation = host.sign(web2PublishingActivationBodyFor({ plan: first.record.body, attachment: site.first,
    managedProfileHash: pins.managedProfileHash, managedProfileGeneration: pins.managedProfileGeneration }));
  const activationDigest = nativeDigest(activation.body);
  const bootId = "a".repeat(64);
  const input = { mode: "serve" as const, bootId, now, originalDigest, pins: { ...pins, activationDigest },
    launch: first.launch, policy: first.policy, admission: first.admission };
  const loaded = { bootId, original: canonical(original), upgrade: null, activation: canonical(activation),
    recognition, practiceProfile: null, practiceActivationDigest: null, danceExpiry: null };
  for (const mode of ["initialize", "cold-reconcile"] as const)
    assert.equal(await web2CollectorBoot({ ...input, mode }, loaded), undefined);
  assert.equal(await web2CollectorBoot(input), undefined);
  assert.equal(await web2CollectorBoot({ ...input, pins: undefined }, loaded), undefined);
  assert.equal(await web2CollectorBoot(input, { ...loaded, activation: null }), undefined);
  assert.equal(await web2CollectorBoot({ ...input, launch: { ...input.launch,
    release: host.sign({ ...first.launch.release.body, graph }) } }, loaded), undefined);
  const text = await web2CollectorBoot(input, loaded);
  assert(text);
  const expected = { schema: "pirate.linux-collector-serve/1", bootId, installationId, originalDigest,
    planDigest: nativeDigest(first.record.body), upgradeDigest: null, generation: 1, targetDigest: first.record.body.targetDigest,
    applicationReleaseDigest: nativeDigest(original.release), launchDigest: nativeDigest(first.launch),
    activationDigest, managedProfileHash: pins.managedProfileHash, managedProfileGeneration: pins.managedProfileGeneration,
    practice: null, expiresAt: site.first.selection.grant.expiresAt * 1000 };
  assert.equal(text, canonical(expected));
  const again = "b".repeat(64);
  for (const change of [{ bootId: again }, { recognition: "{}" }, { practiceProfile: "{}" },
    { activation: canonical({ ...activation, body: { ...activation.body, managedProfileHash: h("9") } }) },
    { extra: "not a boot field" }])
    await assert.rejects(web2CollectorBoot(input, { ...loaded, ...change }));
  const changed = { ...first.selected, recognitionCollector: { ...first.selected.recognitionCollector!, targetDigest: again } };
  await assert.rejects(web2CollectorBoot({ ...input, launch: { ...first.launch,
    release: host.sign({ ...first.launch.release.body, graph: changed }) } }, loaded), /web2_collector_selection_changed/);
  for (const change of [{ originalDigest: again }, { now: expected.expiresAt }, { admission: next.admission },
    { policy: next.policy }, { pins: { ...input.pins, managedProfileHash: h("8") } },
    { pins: { ...input.pins, activationDigest: again } },
    { launch: { ...first.launch, applicationRelease: next.launch.applicationRelease } }])
    await assert.rejects(web2CollectorBoot({ ...input, ...change }, loaded));

  const upgrade: Web2NativeUpgrade = { schema: "pirate.web2-native-application-upgrade/1", originalDigest,
    previousGeneration: 1, previousPlanDigest: expected.planDigest, previousReleaseSha256: "5".repeat(64),
    releaseSha256: "6".repeat(64), record: next.record, release: next.launch.applicationRelease, trust: host.trust, durableScope };
  const successor = { ...input, bootId: again, policy: next.policy, admission: next.admission,
    launch: { ...next.launch, upgradeDigest: nativeDigest(upgrade) } };
  const upgraded = { ...loaded, bootId: again, upgrade: canonical(upgrade) };
  assert.equal(await web2CollectorBoot(successor, upgraded), canonical({ ...expected, bootId: again, generation: 2,
    launchDigest: nativeDigest(successor.launch), upgradeDigest: nativeDigest(upgrade),
    planDigest: nativeDigest(next.record.body), applicationReleaseDigest: nativeDigest(upgrade.release) }));
  await assert.rejects(web2CollectorBoot(successor, { ...upgraded, upgrade: null }));
  await assert.rejects(web2CollectorBoot(input, { ...upgraded, bootId }));
  const returned = "c".repeat(64);
  assert.equal(await web2CollectorBoot({ ...input, bootId: returned }, { ...loaded, bootId: returned }),
    canonical({ ...expected, bootId: returned }));

  // A valid renewal with its own matching pins must not override a fixed
  // attachment, even on an upgrade or after returning to generation one.
  const renewal = verifyRecord(site.f.installed(site.B), host.trust);
  assert(renewal.managedProfileGeneration);
  const profileB = { managedProfileHash: bytes32(renewal.managedProfileHash),
    managedProfileGeneration: renewal.managedProfileGeneration };
  const activationB = host.sign(web2PublishingActivationBodyFor({ plan: first.record.body, attachment: site.second, ...profileB }));
  const pinsB = { ...profileB, activationDigest: nativeDigest(activationB.body),
    custodyBindingDigest: renewal.registration.body.custody.custodyBindingDigest };
  const startB = site.second.selection.grant.validFrom * 1000;
  assert.notEqual(site.first.digest, site.second.digest);
  assert.equal(startB, expected.expiresAt);
  assert(startB < first.admission.body.expiresAt && startB < next.admission.body.expiresAt);
  const currentB = { ...input, now: startB, pins: pinsB };
  const loadedB = { ...loaded, activation: canonical(activationB) };
  assert.equal(first.record.body.enrollment.schema, "pirate.linux-web2-installation-authorization/1");
  assert(!Object.hasOwn(first.record.body, "publishingAttachmentDigest") &&
    !Object.hasOwn(original.release.body, "publishingAttachmentDigest"));
  assert.equal(await web2CollectorBoot(currentB, loadedB), canonical({ ...expected, ...profileB,
    activationDigest: pinsB.activationDigest, expiresAt: first.admission.body.expiresAt }));
  await assert.rejects(web2CollectorBoot({ ...currentB, now: startB - 1 }, loadedB), /collector_boot_expired/);
  await assert.rejects(web2CollectorBoot({ ...currentB, pins: input.pins }, loadedB), /collector_activation_changed/);

  const fixed = installed(1, false, site.first.digest), fixedNext = installed(2, false, site.first.digest);
  const fixedOriginal = { ...original, record: fixed.record, release: fixed.launch.applicationRelease };
  const fixedDigest = nativeDigest(fixedOriginal);
  const fixedUpgrade = { ...upgrade, originalDigest: fixedDigest, previousPlanDigest: nativeDigest(fixed.record.body),
    record: fixedNext.record, release: fixedNext.launch.applicationRelease };
  for (const link of [fixedOriginal, fixedUpgrade]) {
    assert.equal(link.record.body.publishingAttachmentDigest, site.first.digest);
    assert.equal(link.release.body.publishingAttachmentDigest, site.first.digest);
  }
  const fixedHost = { ...input, originalDigest: fixedDigest, policy: fixed.policy, admission: fixed.admission, launch: fixed.launch };
  const fixedChild = { ...loaded, original: canonical(fixedOriginal) };
  const fixedSuccessor = { ...fixedHost, bootId: again, policy: fixedNext.policy, admission: fixedNext.admission,
    launch: { ...fixedNext.launch, upgradeDigest: nativeDigest(fixedUpgrade) } };
  const fixedUpgraded = { ...fixedChild, bootId: again, upgrade: canonical(fixedUpgrade) };
  assert.equal(await web2CollectorBoot(fixedSuccessor, fixedUpgraded), canonical({ ...expected, bootId: again, generation: 2,
    originalDigest: fixedDigest, launchDigest: nativeDigest(fixedSuccessor.launch), upgradeDigest: nativeDigest(fixedUpgrade),
    planDigest: nativeDigest(fixedNext.record.body), applicationReleaseDigest: nativeDigest(fixedUpgrade.release) }));
  for (const [candidate, child] of [[fixedHost, fixedChild], [fixedSuccessor, fixedUpgraded],
    [{ ...fixedHost, bootId: returned }, { ...fixedChild, bootId: returned }]] as const) {
    await assert.rejects(web2CollectorBoot({ ...candidate, now: startB, pins: pinsB },
      { ...child, activation: loadedB.activation }), /collector_attachment_changed/);
  }

  const learning = installed(1, true);
  const selected = { ...input, launch: learning.launch, policy: learning.policy };
  assert.equal(await web2CollectorBoot(selected, loaded), undefined);
  const pin = await site.revisionTwo(template.learning!.contract);
  const practice = host.sign(web2PrivatePracticeActivationBodyFor({ plan: first.record.body, privatePractice: template,
    configurationRevision: 2, configurationUri: pin.uri, configurationSha256: pin.sha256, activationTransactionHash: h("7") }));
  const produced = buildWeb2PrivatePracticeFromPolicy(deployment, durableScope, template);
  const practiceProfile = produced.applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  const pair = { ...selected, practice };
  const practiced = { ...loaded, practiceProfile, practiceActivationDigest: nativeDigest(practice.body) };
  assert.equal(await web2CollectorBoot(pair, loaded), undefined);
  await assert.rejects(web2CollectorBoot(pair, { ...practiced, practiceActivationDigest: again }));
  assert.equal(await web2CollectorBoot(pair, practiced), canonical({ ...expected,
    launchDigest: nativeDigest(pair.launch), practice: { activationDigest: nativeDigest(practice.body),
      learningRecords: template.learning!.contract, privatePracticeDigest: hashJson(template),
      configurationSha256: pin.sha256, profileHash: hashJson(produced.profile) } }));
  await assert.rejects(web2CollectorBoot(pair, { ...practiced, practiceProfile: "{}" }));
  await assert.rejects(web2CollectorBoot({ ...input, practice }, { ...loaded, practiceProfile }));

  const render = (g: NativeGraph) => renderFullNativeConfig(g, "serve", bootId, "/original");
  assert.equal(render(first.selected), render(graph));
  for (const name of ["NATIVE_COLLECTOR_JSON", "COLLECTOR_LAUNCH"]) {
    const actor = { service: "worker", module: "worker.mjs", role: "worker", namespaces: [], bindings: [{ name, text }] };
    for (const change of [{ applicationBindings: [{ name, text }] }, { secretBindings: [{ name, path: "/shadow" }] },
      { actors: [actor] }, { actors: [{ ...actor, service: "collector-launch", bindings: [] }] },
      { applicationBindings: [{ name: "OTHER", service: "collector-launch" }] },
      { applicationBindings: [{ name: "OTHER", durable: { service: "collector-launch", className: "Other" } }] }])
      assert.throws(() => render({ ...graph, ...change }), /reserved_collector_binding/);
  }
  t.diagnostic(canonical({ originalDigest, activationDigest, upgradeDigest: nativeDigest(upgrade) }));
});
