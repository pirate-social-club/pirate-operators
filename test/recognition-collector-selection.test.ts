import assert from "node:assert/strict";
import test from "node:test";
import { zeroAddress } from "viem";
import { hashJson } from "../packages/community/common.ts";
import { checkCollector, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import { managedPrivatePracticeTarget, managedPublishingConfiguration } from "../packages/release/managed-publishing-admission.ts";
import { collectorSelections } from "../services/shared-recognition-collector.ts";
import { readPinnedManagedCommunity } from "../services/shared-recognition-configuration.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";

test("one managed community changes collector only at its reviewed practice revision", async t => {
  const f = await managedServicesFixture({ typedOwnerAuthorization: true });
  t.after(f.close);
  const { trust, provisionSigner: sign, record } = await f.linuxInputs();
  const { registration } = record.body;
  const { scope } = registration.body;
  const target = await f.chain.deployLearningResultsV5();
  const { publishing, recognition } = f.packageInputs();
  const reviewed = managedPublishingConfiguration({
    ...publishing, privatePracticeTargets: { [scope.communityId]: target },
  }, trust);
  const expectedLearningRecords = managedPrivatePracticeTarget(reviewed, scope.communityId);
  const current = () => readPinnedManagedCommunity(f.registration, { expectedLearningRecords });
  const first = await current();
  const original = sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: scope.communityId,
    installationId: scope.installationId, publisher: scope.publisher, siteOrigin: scope.origin,
    configurationSha256: registration.body.configurationSha256,
    serviceOrigin: recognition.body.profile.origin, signer: recognition.body.profile.signer,
  });
  const successor = { ...first, configurationRevision: 2, learningRecords: target };
  const practice = sign({ ...original.body, configurationSha256: hashJson(successor) });
  const collector = { original, practice };
  const base = { selected: true, registration, trust };
  const inputs = { ...base, expectedLearningRecords, collector };
  const collectorFor = collectorSelector(inputs);
  const originalOnly = collectorSelector({ ...base, collector: { original } });

  assert.equal(collectorSelector({ ...base, selected: false })(first), undefined);
  assert.throws(() => collectorSelector(base), /collector_selection_required/);
  assert.throws(() => collectorSelector({ ...inputs, selected: false }), /collector_selection_unexpected/);
  assert.deepEqual(originalOnly(first), original);
  const before = collectorFor(first);
  assert.ok(before);
  assert.deepEqual(collectorSelections([before], trust).get(scope.communityId), original.body);

  // Reject even an unusable future slot while the original still matches.
  assert.throws(() => collectorSelector({ ...base, collector }), /invalid_fields/);
  assert.throws(() => collectorSelector({ ...inputs, collector: { original } }), /invalid_fields/);
  assert.throws(() => collectorSelector({ ...inputs, expectedLearningRecords: zeroAddress }), /zero_address/);
  assert.throws(() => collectorSelector({ ...inputs, expectedLearningRecords: first.postsContract }), /collector_installation_changed/);
  assert.throws(() => collectorSelector({ ...inputs, collector: {
    original, practice: { ...practice, signature: original.signature },
  } }), /record_signature_invalid/);
  assert.throws(() => collectorSelector({ ...inputs, collector: {
    original: { ...original, keyId: "other-issuer" }, practice,
  } }), /record_issuer_mismatch/);
  assert.throws(() => collectorSelector({ ...inputs, collector: {
    original, practice: sign({ ...practice.body, extra: true }),
  } }), /invalid_fields/);
  for (const invalid of [
    { original, practice: original },
    { original: practice, practice: original },
    { original, practice: sign({ ...practice.body, communityId: hashJson("other community") }) },
    { original: sign({ ...original.body, installationId: hashJson("other installation") }), practice },
    { original, practice: sign({ ...practice.body, serviceOrigin: f.registration.serviceOrigin }) },
    { original, practice: sign({ ...practice.body, configurationSha256: hashJson({
      ...successor, app: { ...successor.app, label: "Changed" },
    }) }) },
  ]) assert.throws(() => collectorSelector({ ...inputs, collector: invalid }), /collector_installation_changed/);

  await f.chain.publishPrivatePracticeRevision(target);
  const second = await current();
  assert.deepEqual(second, successor);
  const after = collectorFor(second);
  assert.ok(after);
  assert.deepEqual(collectorSelections([after], trust).get(scope.communityId), practice.body);
  assert.throws(() => checkCollector(before.body, second), /collector_installation_changed/);
  assert.throws(() => originalOnly(second), /collector_selection_stale/);
  assert.throws(() => collectorFor({ ...second, configurationRevision: 3 }), /collector_selection_stale/);
  t.diagnostic(JSON.stringify({ original: before.body.configurationSha256, practice: after.body.configurationSha256 }));
});
