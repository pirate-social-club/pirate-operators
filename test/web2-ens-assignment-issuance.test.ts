import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent, type Web2SigningAdmission } from "../deploy/linux/managed-key-channel.ts";
import { issueWeb2EnsAssignment, web2EnsAssignmentBody, type Web2EnsAssignmentInput } from "../deploy/linux/web2-ens-assignment.ts";
import { verifySignedEnsAssignment, type EnsIpnsAssignment } from "../packages/community/ens-ipns.ts";
import { createWeb2EnsSetup } from "../apps/community-wizard/server/web2-ens-setup.ts";
import { hashJson } from "../packages/community/common.ts";

const ipnsName = "k2k4r8jlbiy8gw3it0ymb8l5s4ws7ddidx8hjgdgpoj3cji7m0knh7gn";
const otherIpnsName = "k2k4r8jm7tsuqhwi19ose56erp48l77uilosswcadlidi3i0qj1ohpfr";

async function keyFixture(admissions: readonly Web2SigningAdmission[] = []) {
  const root = await mkdtemp(join(tmpdir(), "ens-assignment-keys-"));
  for (const name of ["operation", "agent", "handoff", "ens-journal", "captured"]) await mkdir(join(root, name), { mode: 0o700 });
  const identity = await processIdentity(process.pid);
  assert(identity);
  const installationId = "ens-assignment-fixture-installation";
  const lease = await acquireOperation(join(root, "operation"), "ens-assignment-issuance", installationId, { purpose: "local-fixture" }, identity.pidNamespace);
  const pair = generateKeyPairSync("ed25519");
  const privateKey = Buffer.from(pair.privateKey.export({ format: "der", type: "pkcs8" }));
  const trust: TrustAnchor = {
    keyId: "ens-assignment-fixture-issuer",
    spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  await writeFile(join(root, "agent", "host-issuer"), privateKey, { mode: 0o600 });
  const authenticationKey = randomBytes(32);
  const socket = join(root, "agent", "agent.sock");
  const agent = await startManagedKeyAgent({
    socket,
    directory: join(root, "agent"),
    installationId,
    authenticationKey,
    lease,
    keys: [],
    signingKeyFile: join(root, "agent", "host-issuer"),
    trust,
    permittedProfileDigests: new Set(),
    web2Signing: { directory: join(root, "handoff"), admissions },
    capturedRoots: [join(root, "captured")],
  });
  const client = await createManagedKeyClient({
    socket,
    installationId,
    authenticationKey,
    lease,
    web2SigningDirectory: join(root, "handoff"),
  });
  authenticationKey.fill(0);
  let closed = false;
  return {
    root,
    installationId,
    trust,
    privateKey,
    client,
    async close() {
      if (closed) return;
      closed = true;
      client.dispose();
      await agent.close();
      privateKey.fill(0);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("managed host issuer signs one admitted ENS assignment and refuses every mutation", async (t) => {
  const artifactDirectory = await mkdtemp(join(tmpdir(), "ens-assignment-issuance-"));
  const generation = 1;
  const issuedAt = Math.floor(Date.now() / 1000);
  const baseInput: Web2EnsAssignmentInput = {
    installationId: "ens-assignment-fixture-installation",
    generation,
    origin: "https://pilot-origin",
    ipnsName,
    issuedAt,
  };

  const unadmitted = await keyFixture();
  try {
    await assert.rejects(
      issueWeb2EnsAssignment({ ...baseInput, channel: unadmitted.client, trust: unadmitted.trust }),
      /web2_record_signing_denied|key_channel_incomplete/,
    );
  } finally {
    await unadmitted.close();
  }

  const admitted = await keyFixture([{
    purpose: "ens-ipns-assignment",
    generation,
    origin: baseInput.origin,
    ipnsName,
    issuedAt,
  }]);
  try {
    assert.equal(admitted.installationId, baseInput.installationId);
    const body = web2EnsAssignmentBody(baseInput);
    const receipt = await issueWeb2EnsAssignment({ ...baseInput, channel: admitted.client, trust: admitted.trust });
    assert.deepEqual(verifyRecord(receipt, admitted.trust), body);

    const registrarChecked = await verifySignedEnsAssignment(receipt, admitted.trust);
    assert.deepEqual(registrarChecked.assignment, body);
    assert.equal(registrarChecked.digest, hashJson(receipt));
    const wizard = await createWeb2EnsSetup({
      directory: join(admitted.root, "ens-journal"),
      receipt,
      trust: admitted.trust,
      hostInstallationId: admitted.installationId,
      assignedOrigin: baseInput.origin,
    });
    const snapshot = wizard.snapshot();
    assert.equal(snapshot.state, "unselected");
    assert.equal(snapshot.assignmentDigest, registrarChecked.digest);
    assert.equal(snapshot.ipnsName, ipnsName);
    assert.equal(snapshot.assignedOrigin, baseInput.origin);

    const mutations: Array<{ label: string; input: Web2EnsAssignmentInput }> = [
      { label: "foreign installation", input: { ...baseInput, installationId: "foreign-installation" } },
      { label: "changed generation", input: { ...baseInput, generation: generation + 1 } },
      { label: "changed origin", input: { ...baseInput, origin: "https://other-origin" } },
      { label: "changed IPNS name", input: { ...baseInput, ipnsName: otherIpnsName } },
      { label: "changed timestamp", input: { ...baseInput, issuedAt: issuedAt + 1 } },
    ];
    for (const mutation of mutations)
      await assert.rejects(
        issueWeb2EnsAssignment({ ...mutation.input, channel: admitted.client, trust: admitted.trust }),
        /web2_record_signing_denied|key_channel_incomplete/,
        mutation.label,
      );
    await assert.rejects(
      admitted.client.signWeb2Record({
        purpose: "ens-ipns-assignment",
        body: { ...body, unexpected: true },
        generation,
      }),
      /web2_record_signing_denied|key_channel_incomplete/,
    );

    const files = await readdir(join(admitted.root, "handoff"));
    const signedFiles = files.filter((name) => name.startsWith("web2-signed-"));
    assert.equal(signedFiles.length, 1);
    const signedBytes = await readFile(join(admitted.root, "handoff", signedFiles[0]!), "utf8");
    const privateKeyBase64 = admitted.privateKey.toString("base64");
    const privateKeyMaterialInSignedOutput = signedBytes.includes(privateKeyBase64) || signedBytes.includes(admitted.privateKey.toString("base64url"));
    assert.equal(privateKeyMaterialInSignedOutput, false);

    const artifact = {
      scope: "one-shot managed-host-issuer ENS install assignment issuance",
      installationId: admitted.installationId,
      generation,
      assignmentDigest: registrarChecked.digest,
      ipnsName,
      origin: baseInput.origin,
      receiptSchema: (receipt as SignedRecord<EnsIpnsAssignment>).schema,
      registrarValidation: true,
      wizardBoundaryState: snapshot.state,
      absentAdmissionDenied: true,
      deniedMutations: [...mutations.map((mutation) => mutation.label), "unexpected field"],
      signedHandoffRecords: signedFiles.length,
      privateKeyMaterialInSignedOutput,
      liveKeysRead: false,
      actorBoundary: "the real Unix-socket managed key agent and canonical filesystem handoff ran locally with disposable generated fixture keys; no live key, IPNS secret, public chain read, deployment, or Web2 control checkout was used",
    };
    const file = join(artifactDirectory, "ens-assignment-issuance-proof.json");
    await writeFile(file, JSON.stringify(artifact, null, 2), { mode: 0o600 });
    t.diagnostic(file);
  } finally {
    await admitted.close();
  }
});
