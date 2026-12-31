// A valid service signature can cover another practice target. Reopening can
// also lose the original scope or replace the approved slots during renewal.
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { canonical, hashJson } from "../packages/community/common.ts";
import { parsePolicyDocument } from "../packages/community/hosted-enrollment.ts";
import { selectionFor } from "../packages/release/managed-publishing-admission.ts";
import type { CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { readPrivateJSON, verifyRecord } from "../deploy/linux/installed-records.ts";
import { acceptImport, firstImport, verifyAttendedRole } from "../deploy/linux/web2-attended-import.ts";
import { authenticateHostManagedInputs, readCollectorManaged } from "../deploy/linux/web2-production-bootstrap.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { ipv4 } from "./fixtures/member-install.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";
import { privateFiles } from "./fixtures/synthetic-launch-signing.ts";
import { a } from "./fixtures/web2-directory.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

test("attended import and reopen require the host's exact original and practice selections", async t => {
  const files = await privateFiles(t), installationId = "offline-host", token = "c".repeat(43);
  const f = await renewalFixture(token, { publisher: a("5"), attendedInstallationId: installationId });
  const { draft, transactionHash, service, host } = f, config = draft.configuration;
  const { body } = f.installed(f.config("trial", f.clock.now - 30, f.clock.now + 3600));
  const registration = body.registration.body, recognition = config.policies.recognition!;
  const original = service.sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId: config.communityId, installationId: config.installationId,
    publisher: config.publisher, siteOrigin: draft.origin, configurationSha256: hashJson(config),
    serviceOrigin: recognition.origin, signer: recognition.signer,
  });
  const practice = (learningRecords: typeof config.learningRecords) => service.sign({ ...original.body,
    configurationSha256: hashJson({ ...config, configurationRevision: 2, learningRecords }) });
  const collector = { original, practice: practice(a("4")) };
  const record = host.sign({ ...body, collector });
  const other = host.sign({ ...body, collector: { original, practice: practice(a("9")) } });
  const issuer = signer("binding"), hostFingerprint = "1".repeat(64);
  function policy(primary: boolean, withPractice = true) {
    const ingress = registrationIngress(draft.origin, primary);
    const placement = { ipv4, ipv6: null, hostFingerprint };
    const signed = issuer.sign({
      schema: "pirate.web2-runtime-binding-policy/1", generation: 1, installationId, origin: draft.origin,
      ingress: primary ? { ...ingress, tls: { ...ingress.tls, placement } } : ingress,
      hostFingerprint, graph: { installationId }, target: { installationId }, nativeRuntimeDirectory: "/runtime",
      publisherCustody: { keyReference: registration.custody.keyReference, generation: 1, publisher: config.publisher }, preassignedCommunityKey: config.communityKey,
      ...(withPractice ? { privatePracticeTemplate: { schema: "pirate.web2-private-practice-policy/1",
        learning: { contract: a("4"), study: true, karaoke: false } } } : {}),
    } as unknown as Web2RuntimeBindingPolicy);
    return { bindingPolicy: verifyRecord(signed, issuer.trust), managedInputsTrust: host.trust,
      policy: parsePolicyDocument(body.publisherPolicy) };
  }
  const primary = policy(true), consumed = { draft, transactionHash };
  const attachment = { selection: selectionFor(registration), custodyBindingDigest: f.custodyBindingDigest };
  const plain = host.sign(body), single = host.sign({ ...body, collector: { original } });
  assert.throws(() => authenticateHostManagedInputs(other, primary).requireOriginal(consumed), /collector_installation_changed/);
  assert.throws(() => authenticateHostManagedInputs(single, primary).requireOriginal(consumed), /invalid_fields/);
  assert.throws(() => authenticateHostManagedInputs(plain, primary).requireOriginal(consumed), /collector_selection_required/);
  assert.throws(() => authenticateHostManagedInputs(record, policy(false)).requireOriginal(consumed), /collector_selection_unexpected/);
  authenticateHostManagedInputs(plain, policy(false)).requireOriginal(consumed);
  authenticateHostManagedInputs(single, policy(true, false)).requireOriginal(consumed);

  // The collector's own view of the file, read again on each call.
  const managed = files.path("collector-managed"), collected = () => readCollectorManaged(() => readPrivateJSON(managed), primary);
  await assert.rejects(collected(), { message: "managed_registration_missing" });
  await files.save("collector-managed", record);
  assert.deepEqual(await collected(), { managedTrust: service.trust, managedProfileHash: body.managedProfileHash,
    managedProfileGeneration: 1, registration: body.registration, slots: collector });
  const { managedProfileHash: _, managedProfileGeneration: __, ...unnamed } = body;
  const changed: [string, unknown, RegExp][] = [
    ["another practice", other, /collector_installation_changed/], ["no slots", plain, /collector_selection_required/],
    ["another signer", service.sign(record.body), /record_issuer_mismatch/],
    ["an edited body", { ...record, body: { ...record.body, managedProfileGeneration: 2 } }, /record/],
    ["no profile", host.sign({ ...unnamed, collector }), /managed_installed_binding_changed/],
  ];
  for (const [name, value, reason] of changed) {
    await writeFile(managed, JSON.stringify(value));
    await assert.rejects(collected(), reason, name);
  }
  await writeFile(managed, JSON.stringify(record));
  assert.deepEqual((await collected()).slots, collector);

  const gate = { managedInputsFile: files.path("inputs"), inputsTrust: host.trust };
  const packet = { commitment: hashJson("install"), initialized: hashJson("initialized"), record };
  const receiver = { ...gate, schema: "pirate.attended-managed-import/1", installationId,
    planDigest: "a".repeat(64), registrationHash: transactionHash, credential: registration.credential, sealDigest: hashJson(packet) };
  await files.save("inputs.attended-request", { receiver, packet, approval: hashJson(receiver) });
  const staged = await firstImport(gate, installationId);
  assert(staged);
  authenticateHostManagedInputs(staged.request.packet.record, primary).requireOriginal(consumed);
  const role = (approval?: typeof transactionHash) => verifyAttendedRole(gate, installationId, Buffer.from(token), approval);
  await acceptImport(staged, { async assertHeld() {} }, async approval => (await role(approval))!);
  await role();
  const reopened = authenticateHostManagedInputs(record, primary);
  const reopen = (current = consumed) => reopened.requireOriginal(current, attachment);
  reopen();
  assert.deepEqual(reopened.body.collector, collector);
  assert.throws(() => reopen({ ...consumed, transactionHash: hashJson("different") }), /original_transaction_changed/);
  assert.throws(() => reopen({ ...consumed, draft: { ...draft, enrollment: { ...draft.enrollment,
    enrollmentId: hashJson("other") } } }), /original_installation_changed/);
  assert.throws(() => reopened.requireOriginal(consumed, {
    ...attachment, custodyBindingDigest: hashJson("other"),
  }), /collector_attachment_changed/);
  assert.throws(() => reopened.requireOriginal(consumed, {
    ...attachment, selection: { ...attachment.selection, admissionReference: "other" },
  }), /collector_attachment_changed/);
  const replace = (value: typeof plain) => writeFile(gate.managedInputsFile, canonical(value) + "\n");
  await replace(host.sign({ ...record.body, managedProfileGeneration: 2, managedProfileHash: hashJson("next") }));
  await role();
  for (const changed of [other, single, plain]) {
    await replace(changed);
    await assert.rejects(role(), /install_role_changed/);
  }
  t.diagnostic(JSON.stringify({ original: original.body.configurationSha256, practice: collector.practice.body.configurationSha256 }));
});
