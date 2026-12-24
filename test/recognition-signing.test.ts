// Lab only. Every key is created here, used once and deleted with the work
// directory. Names, addresses, limits and IDs are fixture values.
//
// Ways this route could fail, written before the test:
// 1. The registration command signs a body that its own verifier, or the
//    recognition signer, reads differently.
// 2. The signer accepts another issuer, registration, community, body, binding
//    or catalogue than the one pinned, or more than one community.
// 3. The signer writes a file after a refusal, or replaces an existing one.
// 4. The stock reader rejects the signed envelope, or reads a changed body.
// 5. The installed inputs accept a service issuer that did not sign the
//    registration, or verify under the service issuer instead of their own.
// 6. A command opens a network connection, or prints a path or key.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { assertIndependentTrustAnchors, canonicalDigest, canonicalPublicKeyIdentity, readPrivateJSON,
  type SignedRecord } from "../deploy/linux/installed-records.ts";
import { authenticateInstalledWeb2ManagedServiceInputs, provisionWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { parsePlan, planDocument } from "../packages/community/hosted-enrollment.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { bindWeb2RegistrationTransaction, prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { authenticatedManagedRegistration, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { requireOwnerGrantTime } from "../packages/release/owner-grant.ts";
import { trustedRecognitionConfiguration, type SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";
import { a, web2DirectoryFixture } from "../test/fixtures/web2-directory.ts";

const root = join(import.meta.dirname, "..");
const registrationCli = join(root, "harness/managed-registration-cli.ts");
const recognitionCli = join(root, "harness/managed-recognition-signer-cli.ts");

// Loaded before each command. Any TCP or TLS connection ends the process.
const blocked = 97;
const noNetwork = "data:text/javascript," + encodeURIComponent(
  `import net from "node:net"; net.Socket.prototype.connect = () => process.exit(${blocked});`);

async function node(args: string[]) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--import", noNetwork, ...args],
      { cwd: root, env: { TMPDIR: tmpdir() }, timeout: 60_000 });
    return { code: 0 as unknown, stdout, stderr };
  } catch (error) {
    const e = error as { code?: unknown; stdout?: string; stderr?: string };
    return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

function issuer(keyId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    trust: { keyId, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    pkcs8: () => privateKey.export({ type: "pkcs8", format: "der" }),
  };
}

/** One community, with a real plan and a really signed registration transaction. */
async function syntheticCommunity() {
  const admission = { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH };
  const namespace = hashText("synthetic recognition namespace");
  // The schema accepts only the two provider addresses. Nothing here contacts them.
  const binding: SharedRecognitionConfiguration["binding"] = {
    schema: "pirate.managed-recognition-binding/1", namespace, catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "2", projectId: "1", identifyHost: "identify.synthetic.invalid",
    accessKeySha256: hashText("synthetic access key"), associationEvidenceSha256: hashText("synthetic association"),
  };
  const unhashed = { schema: "pirate.recognition-profile/1" as const, namespace,
    origin: "https://recognition.synthetic.invalid", signer: a("7"), providerBindingSha256: hashJson(binding) };
  const profile = { ...unhashed, sha256: hashJson(unhashed) };

  const f = await web2DirectoryFixture(1, "", { admission, moderationSigner: a("6"), recognition: profile },
    { chainId: 6343, controller: a("4") });
  const registrar = privateKeyToAccount(generatePrivateKey()), registrarAddress = registrar.address.toLowerCase() as Hex;
  const plan = prepareWeb2Registration(f.profile, f.config, f.records[0]!.pin.uri, registrarAddress, 1n);
  const limits = { nonce: 0, gas: 3_000_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n };
  const rawTransaction = await registrar.signTransaction({
    type: "eip1559", chainId: 6343, to: f.profile.directory, data: plan.data, value: 0n, ...limits });
  const original = await bindWeb2RegistrationTransaction(plan, rawTransaction, limits);

  const hostInstallationId = "synthetic-host", directoryProfile = web2ProfileDocument(f.profile);
  const registrationInput = {
    schema: "pirate.managed-registration-input/1",
    admissionReference: "synthetic:admission/1",
    deployment: {
      schema: "pirate.community-deployment/2", origin: f.config.app.origin, name: f.config.app.label,
      planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.synthetic.invalid",
      ipfsGateways: ["https://ipfs.synthetic.invalid"], managedOrigin: "https://publish.synthetic.invalid",
      directoryProfile,
      posts: { address: f.config.postsContract, runtimeCodeHash: hashText("synthetic posts code"), deploymentBlock: "50" },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    },
    scope: { enrollmentId: hashText("synthetic enrollment"), hostInstallationId, controller: f.config.controller,
      ownerWallet: a("8"), policy: admission, publisher: f.config.publisher },
    grant: { validFrom: Math.floor(Date.now() / 1000) - 300,
      limits: { songs: 2, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" } },
    configurationSha256: hashJson(plan.config),
    registrationOriginal: { plan: planDocument(plan), rawTransaction, transactionHash: original.transactionHash },
    custody: { keyReference: "synthetic-publisher", generation: 1 },
    credential: { keyReference: "synthetic-credential", generation: 1, sha256: hashText("synthetic credential") },
    moderation: { budgetPeriod: "synthetic", requestCap: 8 },
  };
  const publisherPolicy = {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "synthetic", serviceOrigin: "https://enroll.synthetic.invalid",
    deployment: { schema: directoryProfile.schema, chainId: directoryProfile.chainId, directory: directoryProfile.directory,
      directoryCodeHash: directoryProfile.directoryCodeHash, directoryAbiSha256: directoryProfile.directoryAbiSha256,
      sourceCommit: directoryProfile.sourceCommit, deploymentBlock: directoryProfile.deploymentBlock },
    registrar: registrarAddress, funder: registrarAddress, registrarRevision: "1", noticeSha256: hashText("synthetic notice"),
    inviteMaxSeconds: 30, challengeSeconds: 10, maxSafeBlockAgeSeconds: 300, broadcastRetrySeconds: 1, maxBroadcastAttempts: 1,
    registrationGas: "3000000", topupGas: "50000", maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000",
    extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1", communityCeiling: "1", recipientCeiling: "1",
    controllerInitialWei: "0", publisherInitialWei: "0",
  };
  return { binding, profile, limits, registrationInput, publisherPolicy, hostInstallationId, communityId: f.config.communityId };
}

test("synthetic registration, recognition and installed inputs verify through the stock readers", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "synthetic-recognition-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = (name: string) => join(dir, name);
  const save = async (name: string, value: unknown) => {
    await writeFile(file(name), value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600, flag: "wx" });
    return file(name);
  };
  const absent = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });

  // The guard must work, or the remaining commands prove nothing about network use.
  const probe = await node(["--input-type=module", "--eval", `await fetch("http://127.0.0.1:19090").catch(() => {});`]);
  assert.equal(probe.code, blocked);

  const service = issuer("synthetic-service"), inputs = issuer("synthetic-inputs");
  assertIndependentTrustAnchors(service.trust, inputs.trust);
  const serviceKeyBytes = service.pkcs8(), inputsKeyBytes = inputs.pkcs8();
  async function run(args: string[]) {
    const result = await node(args);
    for (const hidden of [dir, serviceKeyBytes.toString("base64"), inputsKeyBytes.toString("base64")])
      assert(!(result.stdout + result.stderr).includes(hidden), "a command printed a path or key");
    return result;
  }

  const c = await syntheticCommunity();
  const trustFile = await save("service-trust.json", service.trust);
  const serviceKey = await save("service-key.der", serviceKeyBytes), inputsKey = await save("inputs-key.der", inputsKeyBytes);

  // 1. Stock registration command: generate, then verify.
  const registrationFile = file("signed-registration.json");
  const generated = await run([registrationCli, "generate", "--input", await save("registration-input.json", c.registrationInput),
    "--trust", trustFile, "--key", serviceKey, "--output", registrationFile]);
  assert.equal(generated.code, 0, generated.stderr);
  assert.equal(generated.stderr, "");
  const registrationSummary = JSON.parse(generated.stdout);
  const verified = await run([registrationCli, "verify", "--record", registrationFile, "--trust", trustFile]);
  assert.equal(verified.code, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), { ...registrationSummary, command: "verify" });

  const signed = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(registrationFile);
  const registration = authenticatedManagedRegistration(signed, service.trust);
  assert.equal(registrationSummary.recordDigest, hashJson(signed));
  assert.equal(registration.scope.communityId, c.communityId);
  requireOwnerGrantTime(registration.grant);
  // The signed record still carries a transaction that matches its own plan.
  const saved = registration.registrationOriginal;
  assert.equal((await bindWeb2RegistrationTransaction(parsePlan(saved.plan), saved.rawTransaction, c.limits)).transactionHash,
    saved.transactionHash);

  // 2. The r1 recognition command, with each value pinned.
  const body: SharedRecognitionConfiguration = {
    schema: "pirate.shared-recognition-service/1", profile: c.profile, binding: c.binding,
    journal: { epoch: hashText("synthetic epoch"), restoreAnchorSha256: hashText("synthetic restore anchor") },
    quotas: { service: 16, community: 8 }, dailySongs: 500, communities: [signed],
  };
  const recognitionFile = file("signed-recognition.json");
  const pins: Record<string, string> = {
    trust: trustFile, "trust-digest": hashJson(service.trust),
    registration: registrationFile, "registration-digest": registrationSummary.recordDigest,
    body: await save("body.json", body), "body-digest": canonicalDigest(body),
    "binding-digest": hashJson(c.binding), community: c.communityId, "project-id": "1", "bucket-id": "2",
    key: serviceKey, output: recognitionFile,
  };
  const sign = (change: Record<string, string> = {}) =>
    run([recognitionCli, ...Object.entries({ ...pins, ...change }).flatMap(([name, value]) => ["--" + name, value])]);

  const twice = { ...body, communities: [signed, signed] };
  const none = { ...body, dailySongs: 0 };
  const altered = structuredClone(signed);
  altered.body.moderation.requestCap = 9;
  const other = hashText("not the reviewed value");
  const refusals: [string, Record<string, string>, string][] = [
    ["another trust digest", { "trust-digest": other }, "trust"],
    ["another issuer", { trust: await save("inputs-trust.json", inputs.trust), "trust-digest": hashJson(inputs.trust) }, "registration"],
    ["another registration digest", { "registration-digest": other }, "registration"],
    ["an altered registration", { registration: await save("altered.json", altered), "registration-digest": hashJson(altered) }, "registration"],
    ["another community", { community: other }, "registration"],
    ["another body digest", { "body-digest": other.slice(2) }, "body"],
    ["two communities", { body: await save("twice.json", twice), "body-digest": canonicalDigest(twice) }, "body"],
    ["no songs a day", { body: await save("none.json", none), "body-digest": canonicalDigest(none) }, "body"],
    ["another binding digest", { "binding-digest": other }, "binding"],
    ["another project", { "project-id": "3" }, "binding"],
    ["another bucket", { "bucket-id": "3" }, "binding"],
    ["another key", { key: inputsKey }, "key"],
  ];
  for (const [name, change, stage] of refusals) {
    const refused = await sign(change);
    assert.deepEqual(refused, { code: 1, stdout: "", stderr: JSON.stringify({ error: `recognition_sign_${stage}_refused` }) + "\n" }, name);
    await absent(recognitionFile);
  }

  const accepted = await sign();
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(accepted.stderr, "");
  const bytes = await readFile(recognitionFile);
  assert.equal((await lstat(recognitionFile)).mode & 0o777, 0o600);
  const repeated = await sign();
  assert.equal(repeated.stderr, JSON.stringify({ error: "recognition_sign_output_refused" }) + "\n");
  assert((await readFile(recognitionFile)).equals(bytes), "an existing record was replaced");

  // 3. Stock recognition reader.
  const recognition = await readPrivateJSON<SignedRecord<SharedRecognitionConfiguration>>(recognitionFile);
  assert.deepEqual(trustedRecognitionConfiguration(recognition, service.trust), body);
  assert.throws(() => trustedRecognitionConfiguration(recognition, inputs.trust), /record_issuer_mismatch/);
  assert.deepEqual(JSON.parse(accepted.stdout), {
    ok: true, communityId: c.communityId, issuerDigest: canonicalPublicKeyIdentity(service.trust),
    registrationDigest: hashJson(signed), bindingDigest: hashJson(c.binding), bodyDigest: canonicalDigest(body),
    recordDigest: hashJson(recognition),
  });

  // 4. Stock installed inputs, signed by the separate inputs issuer. The
  // callback reads a private key file and clears it, as stock seal does.
  const installedBody: InstalledWeb2ManagedServiceInputs = {
    schema: "pirate.linux-web2-managed-service-inputs/1", installationId: c.hostInstallationId,
    serviceTrust: service.trust, registration: trustedRecognitionConfiguration(recognition, service.trust).communities[0]!,
    publisherPolicy: c.publisherPolicy, managedProfileHash: hashText("synthetic managed profile"), managedProfileGeneration: 1,
  };
  const provision = (value: InstalledWeb2ManagedServiceInputs, key = inputsKey) => provisionWeb2ManagedServiceInputs({
    body: value, trust: inputs.trust, keyReference: inputs.trust.keyId, generation: 1,
    signing: { async withSecret(reference, generation, action) {
      assert.deepEqual([reference, generation], [inputs.trust.keyId, 1]);
      const pkcs8 = await readFile(key);
      try { return await action(pkcs8); } finally { pkcs8.fill(0); }
    } },
  });
  await assert.rejects(provision(installedBody, serviceKey), /record_signature_invalid/);
  await assert.rejects(provision({ ...installedBody, serviceTrust: inputs.trust }), /record_issuer_mismatch/);

  const installedFile = await save("installed-inputs.json", await provision(installedBody));
  const installed = await readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(installedFile);
  const opened = authenticateInstalledWeb2ManagedServiceInputs(installed, inputs.trust, c.hostInstallationId);
  assert.deepEqual(opened.body, installedBody);
  assert.deepEqual(opened.r, registration);
  const open = (record: typeof installed, trust = inputs.trust, installation = c.hostInstallationId) => () =>
    authenticateInstalledWeb2ManagedServiceInputs(record, trust, installation);
  assert.throws(open(installed, service.trust), /record_issuer_mismatch/);
  assert.throws(open(installed, { ...service.trust, keyId: inputs.trust.keyId }), /record_signature_invalid/);
  assert.throws(open(installed, inputs.trust, "another-host"), /managed_installed_binding_changed/);
  assert.throws(open({ ...installed, body: { ...installed.body, managedProfileHash: other } }), /record_signature_invalid/);

  // Public digests only. Keys differ on each run, so these digests do too.
  t.diagnostic(JSON.stringify({ schema: "pirate.synthetic-recognition-proof/1", communities: 1, refusals: refusals.length + 1,
    registrationDigest: hashJson(signed), recognitionDigest: hashJson(recognition), installedDigest: hashJson(installed) }));
});
