// A pre-enrollment custody exception could hide lost delivery. A signed but
// unrelated packet could replace the attachment, or a return could start a
// second writer while the old installation still answers outbound questions.
import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { trust as registrarTrust } from "./fixtures/primary-service-key.ts";
import type { CollectorSelection } from "../packages/recognition/collector-channel.ts";

// Link the host and its fixtures only after the disposable registrar hook is installed.
const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { requireRegistrarPins } = await import("../deploy/linux/primary-admission.ts");
const { permitHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { placeCommunityReturn } = await import("../deploy/linux/community-return-files.ts");
const { RETURN_GUARD } = await import("../deploy/linux/maintenance-guard.ts");
const { nativeCanonical, nativeDigest } = await import("../packages/community/native-business-binding.ts");
const { hashJson, hashText } = await import("../packages/community/common.ts");
const { authenticateInstalledWeb2ManagedServiceInputs } = await import("../deploy/linux/web2-managed-service-inputs.ts");
const { preservedCollector } = await import("../deploy/linux/web2-state-preserving-upgrade.ts");
const { managedServicesFixture } = await import("./fixtures/managed-first-song-services.ts");

test("upgrade and copy require the installed route, attached custody and matching registration revision", async t => {
  const f = await managedServicesFixture({ typedOwnerAuthorization: true });
  t.after(f.close);
  const { record, trust, installationId, provisionSigner: sign } = await f.linuxInputs();
  const { scope, registrationOriginal, custody, configurationSha256 } = f.registration;
  const { profile } = f.packageInputs().recognition.body;
  const original = sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
    publisher: scope.publisher, siteOrigin: scope.origin, configurationSha256,
    serviceOrigin: profile.origin, signer: profile.signer,
  });
  const configuration = f.chain.current();
  const target = await f.chain.deployLearningResultsV5();
  const revision = { ...configuration, configurationRevision: 2, learningRecords: target };
  const practice = sign({ ...original.body, configurationSha256: hashJson(revision) });
  const packet = sign({ ...record.body, managedProfileGeneration: 1, collector: { original, practice } });
  const installed = authenticateInstalledWeb2ManagedServiceInputs(packet, trust, installationId);
  const ordinary = authenticateInstalledWeb2ManagedServiceInputs(record, trust, installationId);
  const activation = { managedProfileHash: record.body.managedProfileHash, managedProfileGeneration: 1,
    attachment: { selection: f.selection, custodyBindingDigest: custody.custodyBindingDigest } };
  const policy = { installationId, origin: scope.origin, publisherCustody: custody, ingress: { tls: { kind: "hns-primary" as const } } };
  const plain = { ...policy, ingress: { tls: { kind: "public-acme" as const } } };
  assert.equal(preservedCollector(configuration, plain, undefined, undefined), undefined);
  assert.equal(preservedCollector(configuration, plain, ordinary, activation), undefined);
  assert.throws(() => preservedCollector(configuration, plain, installed, activation), /collector_selection_unexpected/);
  assert.throws(() => preservedCollector(configuration, policy, undefined, activation), /managed_inputs_unavailable/);
  assert.throws(() => preservedCollector(configuration, policy, ordinary, activation), /collector_selection_required/);
  assert.throws(() => preservedCollector(configuration, policy, installed, activation), /invalid_fields/);
  assert.throws(() => preservedCollector(configuration, policy, installed, undefined, target), /collector_attachment_changed/);
  for (const change of [{ managedProfileGeneration: 2 }, { managedProfileHash: hashText("other profile") },
    { attachment: { ...activation.attachment, custodyBindingDigest: hashText("other publisher") } },
    { attachment: { ...activation.attachment, selection: { ...f.selection, admissionReference: "different" } } }])
    assert.throws(() => preservedCollector(configuration, policy, installed, { ...activation, ...change }, target), /collector_attachment_changed/);
  assert.throws(() => preservedCollector(configuration, { ...policy, publisherCustody: { ...custody, generation: 2 } },
    installed, activation, target), /collector_attachment_changed/);
  const verify = preservedCollector(configuration, policy, installed, activation, target);
  assert(verify);
  const first = { transactionHash: registrationOriginal.transactionHash, configurationRevision: 1,
    configurationSha256: configurationSha256.slice(2) };
  verify(first);
  verify({ ...first, configurationRevision: 2, configurationSha256: hashJson(revision).slice(2) });
  for (const change of [{ transactionHash: hashText("other registration") }, { configurationRevision: 2 },
    { configurationRevision: 3 }, { configurationSha256: "0".repeat(64) }])
    assert.throws(() => verify({ ...first, ...change }), /collector_registration_changed/);
  assert.equal(f.attachCalls(), 0);
  t.diagnostic(JSON.stringify({ original: configurationSha256, practice: practice.body.configurationSha256 }));
});

test("placing a primary copy retains delivery and registration but cannot authorize a former writer's replacement", async t => {
  assert.deepEqual(requireRegistrarPins(), [registrarTrust], "host admission must use the disposable fixture registrar");
  const f = await closedCopy(t, false);
  const { opened, state, keys, setup, copySha256 } = f.request;
  const managed = "service/service-secrets/managed-inputs.json", wizard = "wizard/web2-wizard-original.json";
  const signing = "wizard/web2-signing-sidecar.json";
  const read = async (path: string) => JSON.parse(await readFile(join(state, path), "utf8"));
  const before = JSON.parse(await readFile(join(opened, "state", wizard), "utf8"));
  // The historical copy fixture predates catalog admission. Use the catalog
  // policy from its actual host setup for the signed installation in the copy.
  const original = JSON.parse(f.nativePlan(f.policy.hostFingerprint));
  const provisioned = JSON.parse(await readFile(f.savedProvision, "utf8"));
  original.record.body.draft.configuration.policies = provisioned.wizard.configuration.policies;
  original.record = f.sign(original.record.body);
  const db = new DatabaseSync(join(opened, "state/data/db/community.sqlite"));
  try {
    db.prepare("UPDATE native_application_original SET original_json=?,original_digest=? WHERE singleton=1")
      .run(nativeCanonical(original), nativeDigest(original));
  } finally { db.close(); }
  // Placement transports opaque bytes. A damaged packet must never turn this into an ordinary site.
  const delivery = [managed, managed + ".attended-request", managed + ".attended-proof", "admission/web2-publishing-activation.json"];
  for (const path of delivery) await f.put(join(opened, "state", path), "retained " + path);
  await f.put(join(opened, "state", signing), { schema: "pirate.web2-signing-sidecar/1",
    attachment: { digest: hashText("prior permission") }, attachmentPending: false });
  const place = () => placeCommunityReturn({ opened, state, keys, setup, copySha256 });
  await place();
  const journal = await read(wizard);
  assert.deepEqual(journal.enrollment, before.enrollment);
  assert.equal(journal.phase, "registered");
  assert.equal(journal.installPlan, null);
  assert.deepEqual(await read(signing), { schema: "pirate.web2-signing-sidecar/1",
    attachment: { digest: hashText("prior permission") }, attachmentPending: true });
  for (const path of delivery) {
    const target = path === delivery.at(-1) ? join(state, "returned/state", path) : join(state, path);
    assert.equal(await readFile(target, "utf8"), "retained " + path);
  }
  const plans = join(state, "plans"), provision = join(setup, "provision.json");
  await f.put(provision, { bindingPolicyBody: f.policy });
  const permit = () => permitHostReturn({ state, plans, issuerDir: join(keys, "issuer"), provision });
  await assert.rejects(permit(), { message: "community_return_collector_retirement_required" });
  await rm(join(state, managed));
  await f.put(provision, { bindingPolicyBody: { ...f.policy, ingress: { tls: { kind: "public-acme" } } } });
  await place();
  await assert.rejects(readFile(join(state, managed)), { code: "ENOENT" });
  await assert.rejects(permit(), { message: "community_return_collector_retirement_required" });
  assert.deepEqual(await read(wizard), journal);
  assert.deepEqual(await readdir(plans), []);
  assert.deepEqual(await read("maintenance/maintenance-guard.json"), { schema: RETURN_GUARD, copySha256 });
  t.diagnostic(JSON.stringify({ phase: journal.phase, registrationCount: journal.enrollment.operations.length, held: true }));
});
