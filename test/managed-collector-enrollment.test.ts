import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { buildRegistrationFromInput } from "../harness/managed-registration-cli.ts";
import { collectorBodies, reviewedCollector } from "../harness/launch-break-rules.ts";
import { journalCollector, withBreakJournal } from "../harness/launch-break-journal.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";
import { privateFiles, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";
import { a } from "./fixtures/web2-directory.ts";

test("one reviewed primary enrollment survives loss of the issuer reply and seals both revisions", async t => {
  const files = await privateFiles(t), fixture = await syntheticCommunity();
  const service = signer("service"), host = signer("host"), inputs = signer("inputs");
  const registration = service.sign(buildRegistrationFromInput(fixture.registrationInput, service.trust));
  const { scope, registrationOriginal } = registration.body;
  const { config, uri, registrar } = parsePlan(registrationOriginal.plan);
  const { hostInstallationId: site, origin } = scope;
  const services = { recognition: config.policies.recognition, learning: { contract: a("9") } };
  function review(primary: boolean, practice = true) {
    const hostPolicy = host.sign({ schema: "pirate.web2-runtime-binding-policy/1", installationId: site,
      graph: { installationId: site }, target: { installationId: site }, origin, ingress: registrationIngress(origin, primary),
      issuedAt: Date.now() - 1000, expiresAt: Date.now() + 3600000, preassignedCommunityKey: config.communityKey,
      ...(practice ? { privatePracticeTemplate: { schema: "pirate.web2-private-practice-policy/1",
        learning: { study: true, karaoke: false, contract: a("9") } } } : {}) });
    const selection = { trust: host.trust, hostPolicy, hostInstallationId: site, preparation: { config, uri } };
    const binding = { hostInstallationId: site, hostPolicyHash: hashJson(hostPolicy), issuerHash: hashJson(host.trust),
      origin, enrollmentId: scope.enrollmentId, communityId: scope.communityId, communityKey: config.communityKey,
      directoryInstallationId: scope.installationId, publisher: scope.publisher, controller: scope.controller,
      configUri: uri, configurationSha256: hashJson(config) };
    return { binding, selection };
  }
  const { binding, selection } = review(true), ordinary = review(false);
  const route = reviewedCollector(site, binding, selection, services);
  assert.equal(route.selected, true);
  assert.equal(reviewedCollector(site, ordinary.binding, ordinary.selection, services).selected, false);
  for (const change of [{ directoryInstallationId: site }, { issuerHash: hashJson(inputs.trust) },
    { hostPolicyHash: ordinary.binding.hostPolicyHash }, { configurationSha256: hashJson("other") }])
    assert.throws(() => reviewedCollector(site, { ...binding, ...change }, selection, services));
  const forged = { ...selection.hostPolicy, signature: ordinary.selection.hostPolicy.signature };
  assert.throws(() => reviewedCollector(site, { ...binding, hostPolicyHash: hashJson(forged) },
    { ...selection, hostPolicy: forged }, services), /record_signature_invalid/);
  const proof = { registration, trust: service.trust };
  const bodies = collectorBodies(route, registration, service.trust);
  assert.ok(bodies.practice);
  assert.equal(bodies.original.serviceOrigin, services.recognition!.origin);
  assert.equal(bodies.original.installationId, scope.installationId);
  assert.equal(bodies.practice.configurationSha256, hashJson({ ...config, configurationRevision: 2, learningRecords: a("9") }));
  const plain = review(true, false);
  assert.throws(() => reviewedCollector(site, plain.binding, plain.selection, services));
  assert.throws(() => reviewedCollector(site, binding, selection, { recognition: services.recognition }));
  const songs = reviewedCollector(site, plain.binding, plain.selection, { recognition: services.recognition });
  assert.equal(collectorBodies(songs, registration, service.trust).practice, undefined);

  const collector = { original: service.sign(bodies.original), practice: service.sign(bodies.practice) };
  const path = files.path("signed-collector.json");
  let calls = 0;
  const resume = () => withBreakJournal(files.directory, hashJson(binding).slice(2), async step => {
    const saved = await journalCollector(step, path, { ...proof, ...route }, config, async () => {
      calls++;
      await files.save("signed-collector.json", collector);
      throw Error("lost reply");
    });
    assert.deepEqual(saved, collector);
  });
  await assert.rejects(resume(), /lost reply/);
  await resume();
  await resume();
  await writeFile(path, JSON.stringify({ original: collector.original }));
  await assert.rejects(resume());
  assert.equal(calls, 1);

  // Same synthetic policy shape as fixtures/launch-installation.ts.
  const { communityId, installationId, communityKey, ...deployment } = fixture.registrationInput.deployment.directoryProfile;
  const publisherPolicy = { schema: "pirate.hosted-enrollment-policy/1", pilotId: "synthetic", serviceOrigin: origin,
    deployment, registrar, funder: registrar, registrarRevision: "1", noticeSha256: hashJson("notice"),
    inviteMaxSeconds: 30, challengeSeconds: 10, maxSafeBlockAgeSeconds: 300, broadcastRetrySeconds: 1,
    maxBroadcastAttempts: 1, registrationGas: "3000000", topupGas: "50000", maxFeePerGas: "2000000000",
    maxPriorityFeePerGas: "1000000", extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1",
    communityCeiling: "1", recipientCeiling: "1", controllerInitialWei: "0", publisherInitialWei: "0" };
  const body = { schema: "pirate.linux-web2-managed-service-inputs/1" as const, installationId: site,
    serviceTrust: service.trust, registration, publisherPolicy, managedProfileHash: hashJson("package"), managedProfileGeneration: 1 };
  const packet = inputs.sign({ ...body, collector });
  const authenticate = authenticateInstalledWeb2ManagedServiceInputs;
  const installed = authenticate(packet, inputs.trust, site, route).body;
  const lookup = collectorSelector({ ...route, registration: installed.registration, trust: installed.serviceTrust,
    collector: installed.collector });
  assert.deepEqual(lookup(config), collector.original);
  assert.deepEqual(lookup({ ...config, configurationRevision: 2, learningRecords: a("9") }), collector.practice);
  assert.throws(() => authenticate(packet, inputs.trust, site, { selected: false }), /collector_selection_unexpected/);
  assert.throws(() => authenticate(inputs.sign(body), inputs.trust, site, route), /collector_selection_required/);
  assert.throws(() => authenticate(packet, inputs.trust, site, songs));
  assert.throws(() => authenticate(packet, inputs.trust, site, { ...route, expectedLearningRecords: a("8") }));
  assert.throws(() => authenticate(inputs.sign({ ...body, collector: { ...collector, practice: inputs.sign(bodies.practice!) } }),
    inputs.trust, site), /record_issuer_mismatch/);
  assert.throws(() => authenticate(packet, inputs.trust, scope.installationId, route));
  t.diagnostic(JSON.stringify({ collector: hashJson(collector), installed: hashJson(packet), calls }));
});

test("the signed practice template and pinned services select the same revision before issuance", async t => {
  const fixture = await renewalFixture(), { scope, draft, host } = fixture;
  const { hostInstallationId: site, origin } = scope, config = draft.configuration;
  const { schema, learning, dance } = renewalPractice(draft, "/fixture");
  assert(learning && dance);
  const recognition = config.policies.recognition, source = dance.source;
  const registration = fixture.config("trial", fixture.clock.now - 1, fixture.clock.now + 3600).registrations[0]!;
  const uri = parsePlan(registration.body.registrationOriginal.plan).uri;
  function choose(template: object, pins: object, primary = true) {
    const hostPolicy = host.sign({ schema: "pirate.web2-runtime-binding-policy/1", installationId: site,
      graph: { installationId: site }, target: { installationId: site }, origin, ingress: registrationIngress(origin, primary),
      issuedAt: Date.now() - 1000, expiresAt: Date.now() + 3600000, preassignedCommunityKey: config.communityKey,
      privatePracticeTemplate: { schema, ...template } });
    const binding = { hostInstallationId: site, hostPolicyHash: hashJson(hostPolicy), issuerHash: hashJson(host.trust),
      origin, enrollmentId: scope.enrollmentId, communityId: config.communityId, communityKey: config.communityKey,
      directoryInstallationId: config.installationId, publisher: config.publisher, controller: config.controller,
      configUri: uri, configurationSha256: hashJson(config) };
    return reviewedCollector(site, binding, { hostInstallationId: site, trust: host.trust, hostPolicy,
      preparation: { config, uri } }, { recognition, communityId: config.communityId, ...pins });
  }
  const study = { learning: { ...learning, karaoke: false } }, karaoke = { learning: { ...learning, study: false } };
  const lessons = { learning: { contract: a("4") } }, motion = { dance: { source } };
  const successor = hashJson({ ...config, configurationRevision: 2, learningRecords: a("4") });
  for (const route of [choose(study, lessons), choose(karaoke, lessons), choose({ dance }, motion),
    choose({ learning, dance }, { ...lessons, ...motion })]) {
    assert.equal(route.expectedLearningRecords, a("4"));
    assert.equal(collectorBodies(route, registration, fixture.service.trust).practice?.configurationSha256, successor);
  }
  assert.equal(choose({ dance }, motion, false).selected, false);
  for (const primary of [true, false]) {
    assert.throws(() => choose(study, { learning: { contract: a("8") } }, primary));
    assert.throws(() => choose({ dance }, lessons, primary));
    assert.throws(() => choose(study, { ...lessons, ...motion }, primary));
    assert.throws(() => choose({ learning, dance }, motion, primary));
    assert.throws(() => choose({ dance }, { dance: { source: { ...source, pin: { ...source.pin, learningRecords: a("8") } } } }, primary));
    assert.throws(() => choose({ dance, learning: { ...learning, contract: a("8") } },
      { ...motion, learning: { contract: a("8") } }, primary));
    assert.throws(() => choose({ dance: { ...dance, policy: { ...dance.policy, configurationRevision: 3 } } }, motion, primary));
    assert.throws(() => choose({ learning: { ...learning, study: false, karaoke: false } }, lessons, primary));
  }
  t.diagnostic(JSON.stringify({ original: hashJson(config), successor }));
});
