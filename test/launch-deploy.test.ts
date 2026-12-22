// Lab only. Every key, token and ID is synthetic. The clock, secret reader,
// token check and child process are fakes. The launcher, package, signatures,
// stock intent and claim files are real.
//
// Ways the launcher could fail, written before the test:
// 1. It starts the stock deploy twice for one approval, in sequence or at once.
// 2. It reads a secret from the wrong project, or accepts one project for both.
// 3. It opens the secret store, or spends the claim, after the plan expired.
// 4. It spends the claim with a signer key that the package does not name.
// 5. It spends the claim with a token that is wrong, inactive or too short lived.
// 6. It reports success, or allows another start, after a lost child reply.
// 7. It writes a secret into the state directory.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonicalDigest, readPrivateJSON, signRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { launchBootstrapDeploy, type BootstrapPlan, type BootstrapPorts, type SecretLocator, type SecretRole } from "../harness/launch-deploy.ts";
import { runInstallation, type InstallConfig } from "../harness/managed-install.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../harness/managed-package.ts";
import { runCli } from "../harness/managed-registration-cli.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { bindWeb2RegistrationTransaction, prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import type { SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";
import { ownedManagedPackageDependencies } from "../test/fixtures/managed-package-dependencies.ts";
import { a, web2DirectoryFixture } from "../test/fixtures/web2-directory.ts";

const MINUTE = 60_000;
const prefix = "pirate-bootstrap-test";
const accountId = "a".repeat(32), bootstrapTokenId = "b".repeat(32), cloudTokenId = "c".repeat(32);
const primary = "11111111-1111-4111-8111-111111111111", automation = "22222222-2222-4222-8222-222222222222";
const folder = `/services/${prefix}/automation`;

const address = (key: Hex) => privateKeyToAccount(key).address.toLowerCase() as Hex;
const save = async (path: string, value: unknown) => {
  await writeFile(path, value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600, flag: "wx" });
  return path;
};

function issuer(keyId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    trust: { keyId, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    pkcs8: privateKey.export({ type: "pkcs8", format: "der" }),
  };
}

/** One signed community in a real package that names the two given signers. */
async function syntheticPackage(root: string, moderationSigner: Hex, recognitionSigner: Hex) {
  const service = issuer("synthetic-service");
  const admission = { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH };
  const namespace = hashText("synthetic recognition namespace");
  // The schema accepts only the two provider addresses. Nothing here contacts them.
  const binding: SharedRecognitionConfiguration["binding"] = {
    schema: "pirate.managed-recognition-binding/1", namespace, catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "2", projectId: "1", identifyHost: "identify.synthetic.invalid",
    accessKeySha256: hashText("synthetic access key"), associationEvidenceSha256: hashText("synthetic association"),
  };
  const unhashed = { schema: "pirate.recognition-profile/1" as const, namespace,
    origin: "https://recognition.synthetic.invalid", signer: recognitionSigner, providerBindingSha256: hashJson(binding) };
  const profile = { ...unhashed, sha256: hashJson(unhashed) };

  const f = await web2DirectoryFixture(1, "", { admission, moderationSigner, recognition: profile },
    { chainId: 6343, controller: a("4") });
  const registrar = privateKeyToAccount(generatePrivateKey()), registrarAddress = registrar.address.toLowerCase() as Hex;
  const plan = prepareWeb2Registration(f.profile, f.config, f.records[0]!.pin.uri, registrarAddress, 1n);
  const limits = { nonce: 0, gas: 3_000_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n };
  const rawTransaction = await registrar.signTransaction({
    type: "eip1559", chainId: 6343, to: f.profile.directory, data: plan.data, value: 0n, ...limits });
  const { transactionHash } = await bindWeb2RegistrationTransaction(plan, rawTransaction, limits);

  const installationId = "synthetic-host", directoryProfile = web2ProfileDocument(f.profile);
  const registrationFile = join(root, "registration.json");
  await runCli(["generate", "--output", registrationFile,
    "--trust", await save(join(root, "service-trust.json"), service.trust),
    "--key", await save(join(root, "service-key.der"), service.pkcs8),
    "--input", await save(join(root, "registration-input.json"), {
      schema: "pirate.managed-registration-input/1", admissionReference: "synthetic:admission/1",
      deployment: {
        schema: "pirate.community-deployment/2", origin: f.config.app.origin, name: f.config.app.label,
        planId: "a".repeat(64), postingPeriod: "synthetic", rpcUrl: "https://rpc.synthetic.invalid",
        ipfsGateways: ["https://ipfs.synthetic.invalid"], managedOrigin: "https://publish.synthetic.invalid",
        directoryProfile,
        posts: { address: f.config.postsContract, runtimeCodeHash: hashText("synthetic posts code"), deploymentBlock: "50" },
        freshness: { maxSafeBlockAgeSeconds: "300" },
      },
      scope: { enrollmentId: hashText("synthetic enrollment"), hostInstallationId: installationId, controller: f.config.controller,
        ownerWallet: a("8"), policy: admission, publisher: f.config.publisher },
      grant: { validFrom: Math.floor(Date.now() / 1000) - 300,
        limits: { songs: 2, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" } },
      configurationSha256: hashJson(plan.config),
      registrationOriginal: { plan: planDocument(plan), rawTransaction, transactionHash },
      custody: { keyReference: "synthetic-publisher", generation: 1 },
      credential: { keyReference: "synthetic-credential", generation: 1, sha256: hashText("synthetic credential") },
      moderation: { budgetPeriod: "synthetic", requestCap: 8 },
    })]);
  const registration = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(registrationFile);

  const journal = { epoch: hashText("synthetic epoch"), restoreAnchorSha256: hashText("synthetic restore anchor") };
  const recognition: SharedRecognitionConfiguration = { schema: "pirate.shared-recognition-service/1",
    profile, binding, journal, quotas: { service: 16, community: 8 }, communities: [registration] };
  const pkg = await managedWeb2ServicesPackage({
    prefix, planId: hashText("synthetic bootstrap"), trust: service.trust,
    publishing: { schema: "pirate.managed-publishing-service/1", origin: registration.body.serviceOrigin, journal,
      registrations: [registration], disabledAdmissionReferences: [] },
    recognition: signRecord(recognition, service.trust, service.pkcs8),
    admissionMigrationName: "0005_managed_publishing_admission.sql",
    admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
    recognitionMigrationName: "0001_shared_recognition.sql",
  }, await ownedManagedPackageDependencies());
  const packageDir = await writeManagedWeb2ServicesPackage(join(root, "pkg"), pkg);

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

  /** A fresh state directory holding only custody evidence and the stock intent. */
  return async function install(name: string) {
    const stateDir = join(root, name), profileHash = pkg.profileHash, bindingDigest = hashJson(binding);
    await mkdir(stateDir, { mode: 0o700 });
    const inventory = {
      schema: "pirate.managed-catalog-custody/1", accountId, installationId, profileHash, binding,
      writer: prefix + "-recognition", httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [],
      evidenceDigest: hashText("synthetic custody evidence"),
    };
    await save(join(stateDir, "catalog-custody.json"), inventory);
    const config: InstallConfig = {
      packageDir, stateDir, profileHash, accountId, cloudTokenId, bootstrapTokenId, installationId,
      registrationDigest: hashJson(registration), serviceTrust: service.trust, hostTrust: service.trust,
      inputsTrust: issuer("synthetic-inputs").trust, publisherPolicy,
      planId: "synthetic", planDigest: canonicalDigest({ plan: "synthetic" }), draftDigest: hashText("synthetic draft"),
      custody: { bindingDigest, writers: [prefix + "-recognition"], inventoryDigest: hashJson(inventory) },
    };
    const unused = async (): Promise<never> => { throw Error("intent must not reach a provider"); };
    const { commitment, planDigest } = await runInstallation("intent", config, undefined, { deploy: unused, inspect: unused });
    assert(planDigest);
    const configFile = await save(join(root, name + "-config.json"), config);

    let plans = 0;
    /** Save a plan and approve exactly what was saved. */
    async function approve(validUntilMs: number, secrets: Record<string, unknown> = {}) {
      const at = (secretPath: string, secretName: string) => ({ secretPath, secretName });
      const value: BootstrapPlan = {
        schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: configFile, commitment, planDigest: planDigest!,
        target: { accountId, bootstrapTokenId, prefix, profileHash, packageDir, stateDir, bindingDigest }, validUntilMs,
        secrets: {
          siteUrl: "https://app.infisical.com", projectId: primary, automationProjectId: automation, environment: "staging",
          locations: {
            CLOUDFLARE_API_TOKEN: at("/synthetic/bootstrap", "CREATE_TOKEN"),
            PIRATE_WIZARD_STATE_PASSWORD: at(folder, "PIRATE_WIZARD_STATE_PASSWORD"),
            MODERATION_SIGNER_PRIVATE_KEY: at("/synthetic/signers", "MODERATION"),
            RECOGNITION_SIGNER_PRIVATE_KEY: at("/synthetic/signers", "RECOGNITION"),
            ACRCLOUD_ACCESS_KEY: at("/synthetic/recognition", "ACCESS_KEY"),
            ACRCLOUD_ACCESS_SECRET: at("/synthetic/recognition", "ACCESS_SECRET"),
            ACRCLOUD_CATALOG_TOKEN: at(folder, "ACRCLOUD_CATALOG_TOKEN"),
          },
        },
      };
      const document = { ...value, secrets: { ...value.secrets, ...secrets } };
      const plan = await save(join(root, `${name}-plan-${++plans}.json`), document);
      // JSON drops undefined fields, so approve the saved form.
      return { plan, approval: hashJson(await readPrivateJSON(plan)), commitment };
    }
    return { approve, stateDir, configFile, commitment, planDigest };
  };
}

type Installation = Awaited<ReturnType<Awaited<ReturnType<typeof syntheticPackage>>>>;

/** Where each synthetic secret is held, written out separately from the plan. */
const held: [SecretRole, SecretLocator][] = ([
  ["CLOUDFLARE_API_TOKEN", primary, "/synthetic/bootstrap", "CREATE_TOKEN"],
  ["PIRATE_WIZARD_STATE_PASSWORD", automation, folder, "PIRATE_WIZARD_STATE_PASSWORD"],
  ["MODERATION_SIGNER_PRIVATE_KEY", primary, "/synthetic/signers", "MODERATION"],
  ["RECOGNITION_SIGNER_PRIVATE_KEY", primary, "/synthetic/signers", "RECOGNITION"],
  ["ACRCLOUD_ACCESS_KEY", primary, "/synthetic/recognition", "ACCESS_KEY"],
  ["ACRCLOUD_ACCESS_SECRET", primary, "/synthetic/recognition", "ACCESS_SECRET"],
  ["ACRCLOUD_CATALOG_TOKEN", automation, folder, "ACRCLOUD_CATALOG_TOKEN"],
] as const).map(([role, projectId, secretPath, secretName]) =>
  [role, { projectId, environment: "staging", secretPath, secretName }]);

/** Fake ports that record each call. A secret asked for anywhere else is missing. */
function fakes(values: Record<SecretRole, string>, start: number, token: Record<string, unknown> = {}, status = 200, environment = "staging") {
  const key = (at: SecretLocator) => [at.projectId, at.environment, at.secretPath, at.secretName].join("|");
  const store = new Map(held.map(([role, at]) => [key({ ...at, environment }), values[role]]));
  const seen = {
    now: start, opened: [] as string[], reads: [] as SecretLocator[], verified: [] as [string, RequestInit][],
    dispatched: [] as Parameters<BootstrapPorts["dispatch"]>[],
  };
  const ports: BootstrapPorts = {
    now: () => seen.now,
    async open(siteUrl) {
      seen.opened.push(siteUrl);
      return async (at) => {
        seen.reads.push(at);
        const value = store.get(key(at));
        if (value === undefined) throw Error("synthetic secret not found");
        return value;
      };
    },
    async verify(url, options) {
      seen.verified.push([url, options]);
      return Response.json({ success: status === 200, errors: [], result: {
        id: bootstrapTokenId, status: "active", expires_on: new Date(start + 60 * MINUTE).toISOString(), ...token,
      } }, { status });
    },
    async dispatch(...args) {
      seen.dispatched.push(args);
      return { ok: true, exited: true, stdout: JSON.stringify({ action: "deploy", commitment: args[1] }) + "\n", stderr: "" };
    },
  };
  return { ports, seen };
}

const fresh = ["catalog-custody.json", "installation.json"];
const spent = ["bootstrap-dispatch.json", "bootstrap-outcome.json", ...fresh];
const files = async (i: Installation) => (await readdir(i.stateDir)).sort();
const record = (i: Installation, name: string) => readPrivateJSON<Record<string, unknown>>(join(i.stateDir, name + ".json"));

test("bootstrap launcher claims one approved deploy across two secret projects", async (t: TestContext) => {
  const connect = t.mock.method(net.Socket.prototype, "connect", () => { throw Error("network is not allowed"); });
  const root = await realpath(await mkdtemp(join(tmpdir(), "bootstrap-launcher-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const moderation = generatePrivateKey(), recognition = generatePrivateKey();
  const install = await syntheticPackage(root, address(moderation), address(recognition));
  const synthetic = () => "synthetic-" + randomBytes(24).toString("hex");
  const values: Record<SecretRole, string> = {
    CLOUDFLARE_API_TOKEN: synthetic(), PIRATE_WIZARD_STATE_PASSWORD: synthetic(),
    MODERATION_SIGNER_PRIVATE_KEY: moderation, RECOGNITION_SIGNER_PRIVATE_KEY: recognition,
    ACRCLOUD_ACCESS_KEY: synthetic(), ACRCLOUD_ACCESS_SECRET: synthetic(), ACRCLOUD_CATALOG_TOKEN: synthetic(),
  };
  const now = Date.now(), valid = now + 30 * MINUTE;

  const main = await install("main");
  /** Every refusal must leave the state directory unclaimed. */
  async function refused(request: Awaited<ReturnType<Installation["approve"]>>, f: ReturnType<typeof fakes>, code: string) {
    await assert.rejects(launchBootstrapDeploy(request, f.ports), { code });
    assert.equal(f.seen.dispatched.length, 0);
    assert.deepEqual(await files(main), fresh);
  }

  await t.test("one project for both custody groups is refused with no reads", async () => {
    const f = fakes(values, now);
    await refused(await main.approve(valid, { automationProjectId: primary }), f, "bootstrap_target_changed");
    assert.deepEqual([f.seen.opened, f.seen.reads, f.seen.verified], [[], [], []]);
  });

  await t.test("a plan without the automation project is refused with no reads", async () => {
    const f = fakes(values, now);
    await refused(await main.approve(valid, { automationProjectId: undefined }), f, "bootstrap_input_invalid");
    assert.deepEqual([f.seen.opened, f.seen.reads, f.seen.verified], [[], [], []]);
  });

  await t.test("a plan with an unsafe site or environment is refused with no reads", async () => {
    for (const change of [{ siteUrl: "http://eu.infisical.com" }, { siteUrl: "https://user:pass@eu.infisical.com" },
      { siteUrl: "https://eu.infisical.com/" }, { siteUrl: "https://eu.infisical.com?x=1" }, { siteUrl: undefined },
      { environment: "Production" }, { environment: "prod/other" }, { environment: undefined }]) {
      const f = fakes(values, now);
      await refused(await main.approve(valid, change), f, "bootstrap_input_invalid");
      assert.deepEqual([f.seen.opened, f.seen.reads, f.seen.verified], [[], [], []]);
    }
  });

  await t.test("an approved plan for another site and environment reads only there", async () => {
    // The token check refuses, so this leaves the claim for the cases below.
    const f = fakes(values, now, {}, 403, "production");
    await refused(await main.approve(valid, { siteUrl: "https://eu.infisical.com", environment: "production" }), f, "bootstrap_token_unverified");
    assert.deepEqual(f.seen.opened, ["https://eu.infisical.com"]);
    assert.deepEqual(f.seen.reads.map((at) => at.environment), Array(7).fill("production"));
  });

  await t.test("an expired plan is refused before any secret session", async () => {
    for (const end of [now - 1, now + 15 * MINUTE - 1]) {
      const f = fakes(values, now);
      await refused(await main.approve(end), f, "bootstrap_approval_expired");
      assert.deepEqual([f.seen.opened, f.seen.reads, f.seen.verified], [[], [], []]);
    }
  });

  await t.test("a plan that expires during the secret reads is refused before the token check", async () => {
    const f = fakes(values, now), { open } = f.ports;
    f.ports.open = async (siteUrl) => {
      const read = await open(siteUrl);
      return async (at) => { f.seen.now = now + 1; return read(at); };
    };
    await refused(await main.approve(now + 15 * MINUTE), f, "bootstrap_approval_expired");
    assert.equal(f.seen.reads.length, 7);
    assert.equal(f.seen.verified.length, 0);
  });

  await t.test("a wrong signer is refused after the reads and before the token check", async () => {
    const changes: Partial<Record<SecretRole, string>>[] = [
      { MODERATION_SIGNER_PRIVATE_KEY: generatePrivateKey() },
      { RECOGNITION_SIGNER_PRIVATE_KEY: generatePrivateKey() },
      { MODERATION_SIGNER_PRIVATE_KEY: recognition, RECOGNITION_SIGNER_PRIVATE_KEY: moderation },
    ];
    for (const change of changes) {
      const f = fakes({ ...values, ...change }, now);
      await refused(await main.approve(valid), f, "bootstrap_secret_unavailable");
      // All seven were supplied, so the refusal is not a missing secret.
      assert.equal(f.seen.reads.length, 7);
      assert.equal(f.seen.verified.length, 0);
    }
  });

  await t.test("a token that fails verification is refused before the claim", async () => {
    // The 15 minute window, 10 minutes of grace and 30 seconds must all fit.
    const tooShort = new Date(now + 25 * MINUTE + 30_000).toISOString();
    const failures: [Record<string, unknown>, number?][] = [
      [{ status: "disabled" }], [{ id: cloudTokenId }], [{ expires_on: tooShort }], [{ expires_on: undefined }],
      [{ not_before: new Date(now + MINUTE).toISOString() }], [{}, 403],
    ];
    for (const [token, status] of failures) {
      const f = fakes(values, now, token, status);
      await refused(await main.approve(valid), f, "bootstrap_token_unverified");
      assert.equal(f.seen.verified.length, 1);
    }
    const lost = fakes(values, now);
    lost.ports.verify = async () => { throw Error("synthetic lost reply"); };
    await refused(await main.approve(valid), lost, "bootstrap_token_unverified");
  });

  // Nothing above spent the claim, so the same installation can still start once.
  const request = await main.approve(valid);
  await t.test("an approved plan reads each project correctly and reaches a verified outcome", async () => {
    const f = fakes(values, now), { dispatch } = f.ports;
    const claim = { schema: "pirate.managed-bootstrap-dispatch/1", operation: "deploy", approval: request.approval,
      commitment: main.commitment, planDigest: main.planDigest, deadlineMs: now + 15 * MINUTE, claimedAt: now };
    f.ports.dispatch = async (...args) => {
      assert.deepEqual(await record(main, "bootstrap-dispatch"), claim, "the claim must be saved before the child starts");
      return dispatch(...args);
    };
    assert.deepEqual(await launchBootstrapDeploy(request, f.ports),
      { action: "deploy", commitment: main.commitment, planDigest: main.planDigest, approval: request.approval });

    assert.deepEqual(f.seen.opened, ["https://app.infisical.com"]);
    const names = (project: string) => f.seen.reads.filter((at) => at.projectId === project).map((at) => at.secretName).sort();
    assert.deepEqual(names(automation), ["ACRCLOUD_CATALOG_TOKEN", "PIRATE_WIZARD_STATE_PASSWORD"]);
    assert.deepEqual(names(primary), ["ACCESS_KEY", "ACCESS_SECRET", "CREATE_TOKEN", "MODERATION", "RECOGNITION"]);
    assert.equal(f.seen.reads.length, 7);

    assert.equal(f.seen.verified.length, 1);
    const [url, options] = f.seen.verified[0]!;
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/verify`);
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer " + values.CLOUDFLARE_API_TOKEN);

    assert.deepEqual(f.seen.dispatched, [[main.configFile, main.commitment, {
      ...values, CLOUDFLARE_ACCOUNT_ID: accountId, PIRATE_BOOTSTRAP_TOKEN_ID: bootstrapTokenId,
      PIRATE_BOOTSTRAP_PLAN_DIGEST: main.planDigest, PIRATE_BOOTSTRAP_COMMITMENT: main.commitment,
      PIRATE_BOOTSTRAP_DEADLINE_MS: String(now + 15 * MINUTE),
    }, 25 * MINUTE]]);
    assert.deepEqual(await record(main, "bootstrap-outcome"), { schema: "pirate.managed-bootstrap-outcome/1",
      approval: request.approval, commitment: main.commitment, state: "verified", childExited: true, stockCode: null,
      deployIntentPresent: false, recordedAt: now });
    assert.deepEqual(await files(main), spent);
  });

  await t.test("a second claim is refused, even under a new approval", async () => {
    const before = await readFile(join(main.stateDir, "bootstrap-dispatch.json"));
    for (const again of [request, await main.approve(valid + 1)]) {
      const f = fakes(values, now);
      await assert.rejects(launchBootstrapDeploy(again, f.ports), { code: "bootstrap_already_claimed" });
      assert.deepEqual([f.seen.opened, f.seen.reads, f.seen.verified, f.seen.dispatched], [[], [], [], []]);
    }
    assert((await readFile(join(main.stateDir, "bootstrap-dispatch.json"))).equals(before));
    assert.deepEqual(await files(main), spent);
  });

  const race = await install("race");
  await t.test("two launchers that both pass the token check start one child", async () => {
    const f = fakes(values, now), { verify } = f.ports, approved = await race.approve(valid);
    let release = () => {};
    const both = new Promise<void>((resolve) => { release = resolve; });
    f.ports.verify = async (...args) => {
      const response = await verify(...args);
      if (f.seen.verified.length === 2) release();
      await both;
      return response;
    };
    const results = await Promise.allSettled([launchBootstrapDeploy(approved, f.ports), launchBootstrapDeploy(approved, f.ports)]);
    const losers = results.filter((result) => result.status === "rejected");
    assert.equal(losers.length, 1);
    assert.equal(losers[0]!.reason.code, "bootstrap_already_claimed");
    assert.equal(f.seen.dispatched.length, 1);
  });

  const lost = await install("lost");
  await t.test("a lost child reply is recorded as unknown and cannot be started again", async () => {
    const approved = await lost.approve(valid), f = fakes(values, now), { dispatch } = f.ports;
    f.ports.dispatch = async (...args) => {
      await dispatch(...args);
      return { ok: false, exited: false, stdout: "", stderr: JSON.stringify({ error: "install_recover_by_readback" }) + "\n" };
    };
    await assert.rejects(launchBootstrapDeploy(approved, f.ports), { code: "bootstrap_outcome_unknown" });
    const outcome = await record(lost, "bootstrap-outcome");
    assert.deepEqual([outcome.state, outcome.childExited, outcome.stockCode, outcome.refusal],
      ["unknown", false, "install_recover_by_readback", "child_killed"]);
    await assert.rejects(launchBootstrapDeploy(approved, f.ports), { code: "bootstrap_already_claimed" });
    assert.equal(f.seen.dispatched.length, 1);
  });

  for (const installation of [main, race, lost])
    for (const name of await files(installation)) {
      const saved = await readFile(join(installation.stateDir, name), "utf8");
      assert(!Object.values(values).some((value) => saved.includes(value)), name + " contains a synthetic secret");
    }
  assert.equal(connect.mock.callCount(), 0);

  const launcher = await readFile(new URL("../harness/launch-deploy.ts", import.meta.url));
  t.diagnostic(JSON.stringify({ schema: "pirate.synthetic-bootstrap-proof/1",
    launcherSha256: createHash("sha256").update(launcher).digest("hex"),
    automationReads: 2, primaryReads: 5, dispatches: { main: 1, race: 1, lost: 1 }, network: 0 }));
});
