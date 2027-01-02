/** Offline integration proof for deploy/linux/web2-setup-activation*.ts.
 * Uses real product producers (Anvil 6343 hostedFixture, composeHost,
 * initWeb2HostIssuer, signWeb2HostProvisionAttempt, runWeb2HostProvision,
 * startWeb2HostAgent, createWeb2GrantClient, web2-managed-delivery-cli.ts,
 * createWeb2SigningJournal, web2PublishingActivationBodyFor, inspectWeb2Host).
 * Zero synthetic activation-proof/authority JSON files are ever written. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { keccak256, stringToHex, type Address, type Hex } from "viem";
import { web2ActivationProposal } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { digest } from "../packages/protocol/index.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { inspectWeb2Host } from "../deploy/linux/web2-host-inspect.ts";
import type { Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import {
  verifyWeb2SetupActivation,
  verifyWeb2SetupAuthority,
} from "../deploy/linux/web2-setup-activation.ts";
import { parseSetupActivationCliArgs } from "../deploy/linux/web2-setup-activation-cli.ts";
import { stop as stopEsbuild } from "esbuild";
import { importedInputs } from "../harness/linux-full-target/build-local-installation.ts";
import { assertVpsInput } from "../harness/linux-full-target/vps-inputs.ts";
import {
  createActivationFixture,
  createProvisionRuntimeDir,
  makeEd25519Issuer,
  thawDirTree,
} from "./web2-setup-activation-fixture.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(import.meta.dirname, "..");
const ACTIVATION_CLI = join(REPO_ROOT, "deploy/linux/web2-setup-activation-cli.ts");
const DELIVERY_CLI = join(REPO_ROOT, "deploy/linux/web2-managed-delivery-cli.ts");

function cliArgs(
  action: "authority" | "activation",
  installationFile: string,
  expected: Awaited<ReturnType<typeof createActivationFixture>>["expected"],
): string[] {
  return [
    ACTIVATION_CLI,
    "--action",
    action,
    "--installation",
    installationFile,
    "--installation-id",
    expected.installationId,
    "--origin",
    expected.origin,
    "--community-id",
    expected.communityId,
    "--controller",
    expected.controller,
    "--publisher",
    expected.publisher,
    "--release-source-head",
    expected.releaseSourceHead,
    "--release-artifact-digest",
    expected.releaseArtifactDigest,
    "--commitment",
    expected.commitment,
    "--revision",
    String(expected.revision),
    "--now",
    String(expected.nowSeconds),
    ...(expected.issuerDigest ? ["--issuer-digest", expected.issuerDigest] : []),
    ...(expected.provisionDir ? ["--provision-dir", expected.provisionDir] : []),
  ];
}

test("ordinary-domain songs-only lifecycle derives verified authority and activation across pending, restart, confirmation, tampered records, stale applied, absent receipt, and timing", async (t) => {
  const root = await createProvisionRuntimeDir();
  const fixture = await createActivationFixture({ root });
  t.after(async () => {
    await fixture.close();
    await thawDirTree(fixture.releaseRoot);
    await rm(root, { recursive: true, force: true });
  });

  const { installationFile, expected, stateDir, firstGrantDir, managedInputsFile, provisionDir } = fixture;

  // 1. Pre-registration -> confirmation_required and pending authority.
  const preAuth = await verifyWeb2SetupAuthority(installationFile, expected);
  assert.equal(preAuth.pending, true);
  assert.equal(preAuth.planDigest, null);
  assert.equal(preAuth.registrationDigest, null);
  assert.match(preAuth.custodyBindingDigest, /^[0-9a-f]{64}$/);
  const preAct = await verifyWeb2SetupActivation(installationFile, expected);
  assert.deepEqual(preAct, {
    schema: "pirate.web2-setup-activation/1",
    status: "confirmation_required",
    proof: null,
    paths: null,
  });

  // 2. Registration consumed (phase="registered", no web2-original.json yet) -> activation_pending.
  await fixture.writeRegistrationConsumed();
  assert.equal((await verifyWeb2SetupAuthority(installationFile, expected)).pending, true);
  assert.equal((await verifyWeb2SetupActivation(installationFile, expected)).status, "activation_pending");

  // 3. Installed plan + host admission + empty 0-byte activation slot (no first grant yet) -> activation_pending.
  await fixture.writeInstalledPlanAndAdmission();
  const instAuth = await verifyWeb2SetupAuthority(installationFile, expected);
  assert.equal(instAuth.pending, true);
  assert.equal(instAuth.planDigest, fixture.planDigest);
  assert.match(instAuth.registrationDigest!, /^[0-9a-f]{64}$/);
  assert.equal((await verifyWeb2SetupActivation(installationFile, expected)).status, "activation_pending");

  // 4. First-grant offer/consent/deliver/stage/import via real web2-managed-delivery-cli.ts -> still activation_pending before publishing activation.
  await fixture.runFirstGrantImport();
  assert.equal((await verifyWeb2SetupAuthority(installationFile, expected)).pending, true);
  assert.equal((await verifyWeb2SetupActivation(installationFile, expected)).status, "activation_pending");

  // 5. Publishing activation signed + restart intent in progress + attachmentPending=true -> activation_pending.
  await fixture.writePublishingActivationRestarting();
  assert.equal((await verifyWeb2SetupAuthority(installationFile, expected)).pending, true);
  assert.equal((await verifyWeb2SetupActivation(installationFile, expected)).status, "activation_pending");

  // 6. Restart finished, applied receipt written, restart intent cleared, signing journal settled -> CONFIRMED!
  await fixture.writePublishingActivationApplied();
  const auth = await verifyWeb2SetupAuthority(installationFile, expected);
  assert.equal(auth.pending, false);
  assert.equal(auth.communityId, expected.communityId);
  assert.equal(auth.installationId, expected.installationId);
  assert.equal(auth.controller, expected.controller);
  assert.equal(auth.publisher, expected.publisher);
  assert.equal(auth.planDigest, fixture.planDigest);
  assert.match(auth.custodyBindingDigest, /^[0-9a-f]{64}$/);
  assert.match(auth.registrationDigest!, /^[0-9a-f]{64}$/);

  const act = await verifyWeb2SetupActivation(installationFile, expected);
  assert.equal(act.status, "confirmed");
  assert.deepEqual(act.proof.authority, auth);
  assert.equal(act.proof.chainId, 6343);
  assert.equal(act.proof.revision, 1);
  assert.equal(act.proof.planDigest, fixture.planDigest);
  assert.equal(act.proof.activationDigest, fixture.activationDigest);
  assert.equal(act.proof.practiceDigest, null);
  assert.deepEqual(act.proof.attached, act.proof.healthy);
  assert.deepEqual(act.proof.attached, {
    activationDigest: fixture.activationDigest,
    handbackDigest: act.proof.delivery.handbackDigest,
    sealDigest: act.proof.delivery.sealDigest,
  });
  assert.deepEqual(act.paths, [
    join(firstGrantDir, "delivery-receiver.json"),
    join(firstGrantDir, "delivery-packet.json"),
  ]);

  // Verify live CLI subprocess output matches in-process verification AND real web2-managed-delivery-cli.ts read-attended AND inspectWeb2Host.
  const { stdout: cliAuthOut } = await execFileAsync(process.execPath, cliArgs("authority", installationFile, expected));
  assert.deepEqual(JSON.parse(cliAuthOut), auth);
  const { stdout: cliActOut } = await execFileAsync(process.execPath, cliArgs("activation", installationFile, expected));
  assert.deepEqual(JSON.parse(cliActOut), act);

  const { stdout: readAttendedOut } = await execFileAsync(process.execPath, [
    DELIVERY_CLI,
    "--action",
    "read-attended",
    "--config",
    act.paths[0],
    "--packet",
    act.paths[1],
    "--commitment",
    act.proof.delivery.handbackDigest,
    "--seal-digest",
    act.proof.delivery.sealDigest,
  ]);
  assert.deepEqual(JSON.parse(readAttendedOut), act.proof.delivery);

  const inspectReport = await inspectWeb2Host({
    configurationFile: installationFile,
    now: () => expected.nowSeconds * 1000,
  });
  assert.equal(inspectReport.installation.communityId, act.proof.communityId);
  assert.equal(inspectReport.installation.configurationRevision.activeRevision, 1);
  assert.equal(inspectReport.installation.configurationRevision.source, "web2-original.json");
  assert.equal(inspectReport.policy.activeAtInspection, true);
  assert.equal(inspectReport.policy.admission.activeAtInspection, true);
  assert.equal(inspectReport.ownerWindow.activationGrant.status, "active");
  assert.equal(inspectReport.ownerWindow.activationGrant.validFrom, act.proof.grant.validFrom);
  assert.equal(inspectReport.ownerWindow.activationGrant.expiresAt, act.proof.grant.expiresAt);
  assert.equal(inspectReport.publisher.address, act.proof.publisher);
  assert.equal(inspectReport.journals.wizardOriginal.registrationState, "consumed");

  // 7. Timing refusals: not-yet-valid grant (inside policy window), expired grant, expired policy/admission.
  await assert.rejects(
    verifyWeb2SetupActivation(installationFile, { ...expected, nowSeconds: act.proof.grant.validFrom - 1 }),
    /owner_grant_outside_window|grant_inactive/,
  );
  await assert.rejects(
    verifyWeb2SetupActivation(installationFile, { ...expected, nowSeconds: act.proof.grant.expiresAt }),
    /activation_policy_inactive|activation_admission_inactive|owner_grant_outside_window|grant_inactive/,
  );
  await assert.rejects(
    verifyWeb2SetupActivation(installationFile, {
      ...expected,
      nowSeconds: Math.floor(fixture.bindingPolicy.expiresAt / 1000),
    }),
    /activation_policy_inactive/,
  );
  // Mismatched revision claim (claiming rev 2 on a songs-only policy) fails closed.
  await assert.rejects(
    verifyWeb2SetupActivation(installationFile, { ...expected, revision: 2 }),
    /activation_policy_mismatch/,
  );

  // 8. Substituted issuer digest refused.
  await assert.rejects(
    verifyWeb2SetupActivation(installationFile, { ...expected, issuerDigest: "0".repeat(64) }),
    /activation_issuer_mismatch/,
  );

  // 9. Stale applied receipt (mismatched activationDigest, wrong container key) fails closed.
  const appliedPath = join(stateDir, "plans", "web2-publishing-activation-applied.json");
  const goodApplied = await readFile(appliedPath, "utf8");
  try {
    await writeFile(
      appliedPath,
      canonical({ ...JSON.parse(goodApplied), activationDigest: "f".repeat(64) }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(verifyWeb2SetupActivation(installationFile, expected), /activation_applied_stale/);

    await writeFile(
      appliedPath,
      canonical({
        ...JSON.parse(goodApplied),
        containers: [{ key: "wrong-container", id: "1".repeat(64), startedAt: new Date().toISOString() }],
      }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(verifyWeb2SetupActivation(installationFile, expected), /activation_applied_stale/);
  } finally {
    await writeFile(appliedPath, goodApplied, { mode: 0o600 });
  }

  // 10. Absent receipt.json and absent .attended-proof after activation fail closed.
  const receiptPath = join(firstGrantDir, "receipt.json");
  const goodReceipt = await readFile(receiptPath, "utf8");
  try {
    await rm(receiptPath);
    await assert.rejects(verifyWeb2SetupActivation(installationFile, expected), /grant_receipt_missing/);
  } finally {
    await writeFile(receiptPath, goodReceipt, { mode: 0o600 });
  }

  const proofPath = managedInputsFile + ".attended-proof";
  const goodProof = await readFile(proofPath, "utf8");
  try {
    await rm(proofPath);
    await assert.rejects(verifyWeb2SetupActivation(installationFile, expected), /install_receipt_unavailable/);
  } finally {
    await writeFile(proofPath, goodProof, { mode: 0o600 });
  }

  // 11. Substituted signed records fail closed (rogue issuer on web2-original.json, tampered provision receipt, tampered managed-inputs).
  const origPlanPath = join(stateDir, "plans", "web2-original.json");
  const goodOrigPlan = await readFile(origPlanPath, "utf8");
  const rogue = makeEd25519Issuer("rogue-issuer");
  try {
    await writeFile(
      origPlanPath,
      canonical(signRecord(fixture.plan, rogue.trust, rogue.pkcs8)) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(verifyWeb2SetupActivation(installationFile, expected));
    await assert.rejects(verifyWeb2SetupAuthority(installationFile, expected));
  } finally {
    await writeFile(origPlanPath, goodOrigPlan, { mode: 0o600 });
  }

  const provReceiptPath = join(provisionDir, `provision-receipt-${expected.commitment}.json`);
  const goodProvReceipt = await readFile(provReceiptPath, "utf8");
  try {
    await writeFile(
      provReceiptPath,
      canonical({ ...JSON.parse(goodProvReceipt), bindingPolicyRecordDigest: "0".repeat(64) }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(verifyWeb2SetupActivation(installationFile, expected), /activation_provision_mismatch/);
  } finally {
    await writeFile(provReceiptPath, goodProvReceipt, { mode: 0o600 });
  }

  // 12. Confirm recovery back to identical deterministic proof once valid records are restored.
  const recovered = await verifyWeb2SetupActivation(installationFile, expected);
  assert.deepEqual(recovered, act);
});

for (const publisherTopup of ["reverted", "consumed"] as const) {
  test(`publisher top-up resumes attended setup after a lost reply, then permits ${publisherTopup === "reverted" ? "manual recovery" : "funded activation"}`, async (t) => {
    const root = await createProvisionRuntimeDir();
    const fixture = await createActivationFixture({
      root, publisherTopup, installBeforeRegistration: publisherTopup === "reverted",
    });
    t.after(async () => {
      await fixture.close();
      await thawDirTree(fixture.releaseRoot);
      await rm(root, { recursive: true, force: true });
    });
    const { installationFile, expected } = fixture;
    const authority = () => verifyWeb2SetupAuthority(installationFile, expected);
    const activation = () => verifyWeb2SetupActivation(installationFile, expected);
    await fixture.writeInstalledPlanAndAdmission();
    const original = await authority();
    const path = join(fixture.stateDir, "wizard", "web2-wizard-original.json");
    const checkWizard = async () => {
      const before = await readFile(path, "utf8");
      const { stdout } = await execFileAsync(process.execPath, cliArgs("activation", installationFile, expected));
      assert.deepEqual(JSON.parse(stdout), {
        schema: "pirate.web2-setup-activation/1", status: "confirmation_required", proof: null, paths: null,
      });
      assert.equal((await authority()).pending, true);
      assert.equal(await readFile(path, "utf8"), before);
    };
    // A settled registration can still need its first publisher transfer.
    await checkWizard();
    await fixture.exercisePublisherTopup(checkWizard);
    assert.deepEqual(await authority(), original);
    await checkWizard();
    await fixture.runFirstGrantImport();
    assert.equal((await activation()).status, "activation_pending");
    await fixture.writePublishingActivationRestarting();
    assert.equal((await activation()).status, "activation_pending");
    await fixture.writePublishingActivationApplied();
    const result = await activation();
    assert.equal(result.status, "confirmed");
    assert.equal(result.proof.authority.registrationDigest, original.registrationDigest);

    const saved = await readFile(path, "utf8");
    const journal = JSON.parse(saved);
    const operations = journal.enrollment.operations;
    const registration = operations.find((op: { kind: string }) => op.kind === "registration");
    const topup = operations.find((op: { kind: string }) => op.kind === "topup");
    const rewrite = async (changes: object) => {
      await writeFile(path, canonical({ ...journal, ...changes }) + "\n");
    };
    const replaceOperations = (ops: unknown[]) => rewrite({ enrollment: { ...journal.enrollment, operations: ops } });
    for (const pending of ["topup", "reconcile"]) {
      await rewrite({ pending, phase: "unknown" });
      assert.equal((await activation()).status, "confirmation_required");
    }
    for (const state of ["planned", "signed", "dispatched"]) {
      await replaceOperations([registration, {
        ...topup, state, transactionHash: state === "planned" ? null : topup.transactionHash, receipt: null,
      }]);
      assert.equal((await activation()).status, "confirmation_required");
      assert.equal((await authority()).pending, true);
    }
    await replaceOperations([{ ...registration, receipt: { ...registration.receipt, settlementPending: true } }]);
    assert.equal((await activation()).status, "confirmation_required");
    await replaceOperations([{ ...registration, state: "reverted" }, topup]);
    assert.equal((await activation()).status, "confirmation_required");
    assert.equal((await authority()).pending, true);
    for (const receipt of [
      null,
      { transactionHash: topup.transactionHash },
      { ...topup.receipt, transactionHash: registration.transactionHash },
      { ...topup.receipt, blockHash: "0x" + "0".repeat(64) },
      { ...topup.receipt, cost: "0" },
      { ...topup.receipt, principal: "1" },
      { ...topup.receipt, settlementPending: true },
    ]) {
      await replaceOperations([registration, { ...topup, receipt }]);
      await assert.rejects(activation());
    }
    await replaceOperations([{ ...registration, receipt: { ...registration.receipt, transactionHash: topup.transactionHash } }, topup]);
    await assert.rejects(activation(), /activation_registration_invalid/);
    await replaceOperations([registration, { ...topup, transactionHash: registration.transactionHash,
      receipt: { ...topup.receipt, transactionHash: registration.transactionHash } }]);
    await assert.rejects(activation(), /activation_enrollment_mismatch/);
    await replaceOperations([registration, topup, topup]);
    await assert.rejects(activation());
    await replaceOperations([registration, registration, topup]);
    await assert.rejects(activation(), /ambiguous_registration/);
    if (publisherTopup === "consumed") {
      await replaceOperations([{ ...registration, receipt: { ...registration.receipt, blockHash: hashText("other") } }, topup]);
    } else {
      await rewrite({ recipientProofs: [{ recipient: expected.publisher, signature: journal.controllerSignature }] });
    }
    await assert.rejects(activation());
    await rewrite({ enrollment: { ...journal.enrollment, installationId: hashText("other") } });
    await assert.rejects(activation());
    await writeFile(path, saved);
    assert.deepEqual(await activation(), result);
  });
}

test("legacy installation without firstGrant stays safely pending and refuses tampered signed activation", async (t) => {
  const root = await createProvisionRuntimeDir();
  const fixture = await createActivationFixture({ root, legacy: true, hostname: "legacy.community.example" });
  t.after(async () => {
    await fixture.close();
    await thawDirTree(fixture.releaseRoot);
    await rm(root, { recursive: true, force: true });
  });

  await fixture.writeInstalledPlanAndAdmission();
  await fixture.runFirstGrantImport();
  await fixture.writePublishingActivationApplied();

  const auth = await verifyWeb2SetupAuthority(fixture.installationFile, fixture.expected);
  assert.equal(auth.pending, false);

  // Without firstGrant, Host.activation must stay pending and never fabricate delivery paths.
  const act = await verifyWeb2SetupActivation(fixture.installationFile, fixture.expected);
  assert.deepEqual(act, {
    schema: "pirate.web2-setup-activation/1",
    status: "activation_pending",
    proof: null,
    paths: null,
  });

  // Tampering with signed web2-publishing-activation.json still fails closed on legacy hosts.
  const pubActPath = join(fixture.stateDir, "admission", "web2-publishing-activation.json");
  const rogue = makeEd25519Issuer("rogue-legacy");
  await writeFile(
    pubActPath,
    canonical(signRecord({ schema: "pirate.web2-publishing-activation/1" }, rogue.trust, rogue.pkcs8)) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(verifyWeb2SetupActivation(fixture.installationFile, fixture.expected));
});

test("unconfirmed Dance rev-2 activity stays activation_pending and refuses downgrade or orphaned applied receipt", async (t) => {
  const root = await createProvisionRuntimeDir();
  const fixture = await createActivationFixture({ root, hostname: "dance.community.example" });
  t.after(async () => {
    await fixture.close();
    await thawDirTree(fixture.releaseRoot);
    await rm(root, { recursive: true, force: true });
  });

  await fixture.writeInstalledPlanAndAdmission();
  await fixture.runFirstGrantImport();
  await fixture.writePublishingActivationApplied();

  // Re-sign bindingPolicy with privatePracticeTemplate present and update provision-receipt
  // to simulate a Dance-enabled host whose rev-1 publishing finished while rev-2 Dance is unconfirmed.
  const backendRaw = JSON.parse(await readFile(fixture.backendFile, "utf8")) as Record<string, unknown>;
  const policyWithDance = {
    ...fixture.bindingPolicy,
    privatePracticeTemplate: {
      schema: "pirate.web2-private-practice-policy/1",
      dance: { enabled: true },
    },
  };
  const signedPolicyWithDance = signRecord(policyWithDance, fixture.hostIssuerTrust, fixture.hostIssuerPkcs8);
  backendRaw.bindingPolicy = signedPolicyWithDance;
  await writeFile(fixture.backendFile, canonical(backendRaw) + "\n", { mode: 0o600 });

  const provReceiptPath = join(fixture.provisionDir, `provision-receipt-${fixture.expected.commitment}.json`);
  const provReceipt = JSON.parse(await readFile(provReceiptPath, "utf8")) as Record<string, unknown>;
  provReceipt.bindingPolicyRecordDigest = canonicalDigest(signedPolicyWithDance);
  await writeFile(provReceiptPath, canonical(provReceipt) + "\n", { mode: 0o600 });

  // Pre-allocate empty 0-byte private-practice activation slot.
  await writeFile(join(fixture.stateDir, "admission", "web2-private-practice-activation.json"), "", { mode: 0o600 });

  // 1. Rev 2 with unconfirmed Dance activity stays safely activation_pending.
  const pendingRev2 = await verifyWeb2SetupActivation(fixture.installationFile, {
    ...fixture.expected,
    revision: 2,
  });
  assert.deepEqual(pendingRev2, {
    schema: "pirate.web2-setup-activation/1",
    status: "activation_pending",
    proof: null,
    paths: null,
  });

  // 2. Claiming rev 1 on a Dance-enabled policy fails closed.
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, { ...fixture.expected, revision: 1 }),
    /activation_policy_mismatch/,
  );

  // 3. Orphaned private-practice applied receipt without signed activation fails closed.
  await writeFile(
    join(fixture.stateDir, "plans", "web2-private-practice-activation-applied.json"),
    canonical({ schema: "pirate.web2-private-practice-activation-applied/1" }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, { ...fixture.expected, revision: 2 }),
    /activation_practice_slot_missing/,
  );
});

test("Dance rev-2 distinguishes legitimate pending sidecar from malformed or tampered sidecars and settles cleanly", async (t) => {
  const root = await createProvisionRuntimeDir();
  const fixture = await createActivationFixture({ root, hostname: "dance-settle.community.example" });
  t.after(async () => {
    await fixture.close();
    await thawDirTree(fixture.releaseRoot);
    await rm(root, { recursive: true, force: true });
  });

  await fixture.writeInstalledPlanAndAdmission();
  await fixture.runFirstGrantImport();
  await fixture.writePublishingActivationApplied();

  const learningAddr = "0x4444444444444444444444444444444444444444" as Address;
  const danceAddr = "0x5555555555555555555555555555555555555555" as Address;
  const captureAddr = "0x6666666666666666666666666666666666666666" as Address;
  const cfg = fixture.plan.draft.configuration;
  const danceDomain = {
    chainId: 6343n,
    verifier: danceAddr,
    communityId: cfg.communityId as Hex,
  };
  const dancePin = {
    directory: cfg.directory as Address,
    directoryRuntimeHash: hashText("dir-runtime") as Hex,
    learningRecords: learningAddr,
    learningRecordsRuntimeHash: hashText("lr-runtime") as Hex,
    posts: cfg.postsContract as Address,
    postsRuntimeHash: hashText("posts-runtime") as Hex,
    executionRule: keccak256(stringToHex("directory-current-publisher/1")),
    deploymentBlock: 10n,
    runtimeCodeHash: hashText("dv-runtime") as Hex,
  };
  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: digest({ release: "dance-settle-test" }),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: join(fixture.stateDir, "operator"),
        address: fixture.expected.controller as Address,
        issuerAddress: fixture.expected.publisher as Address,
        communityAddress: fixture.expected.controller as Address,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example.test",
        signerKeyFile: join(fixture.keysDir, "roles", "karaoke.key"),
        operatorKeyFile: join(fixture.keysDir, "roles", "operator.key"),
        quoteValidFrom: fixture.expected.nowSeconds - 3600,
        quoteValidUntil: fixture.expected.nowSeconds + 3600,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice and review terms."),
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice and review terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm for the 7-second interval.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: {
        schema: "pirate.dance-canonical-source/2",
        domain: { chainId: "6343", verifier: danceAddr, communityId: cfg.communityId as Hex },
        pin: { ...dancePin, deploymentBlock: "10" },
        sourceHash: danceSourceHash(danceDomain, dancePin),
        capturePolicy: captureAddr,
        capturePolicyRuntimeHash: hashText("cp-runtime") as Hex,
      },
      rendererService: "dance-renderer",
      rendererStateRoot: join(fixture.stateDir, "dance-renderer"),
      publisherKeyFile: join(fixture.keysDir, "roles", "dance-pub.key"),
    },
  };

  // Re-sign bindingPolicy with the Dance privatePracticeTemplate and update provision-receipt.
  const backendRaw = JSON.parse(await readFile(fixture.backendFile, "utf8")) as Record<string, unknown>;
  const signedPolicyWithDance = signRecord(
    { ...fixture.bindingPolicy, privatePracticeTemplate: template },
    fixture.hostIssuerTrust,
    fixture.hostIssuerPkcs8,
  );
  backendRaw.bindingPolicy = signedPolicyWithDance;
  await writeFile(fixture.backendFile, canonical(backendRaw) + "\n", { mode: 0o600 });

  const provReceiptPath = join(fixture.provisionDir, `provision-receipt-${fixture.expected.commitment}.json`);
  const provReceipt = JSON.parse(await readFile(provReceiptPath, "utf8")) as Record<string, unknown>;
  provReceipt.bindingPolicyRecordDigest = canonicalDigest(signedPolicyWithDance);
  await writeFile(provReceiptPath, canonical(provReceipt) + "\n", { mode: 0o600 });

  // Build genuine rev-2 activation proposal, signed private-practice activation, and applied receipts.
  const validFromSeconds = fixture.expected.nowSeconds - 60;
  const txHash = ("0x" + "7".repeat(64)) as Hex;
  const { sidecar } = await web2ActivationProposal(
    fixture.plan.draft,
    {
      directoryAddress: cfg.directory as Address,
      communityId: cfg.communityId as Hex,
      learningRecords: learningAddr,
      danceVerdicts: danceAddr,
    },
    validFromSeconds,
  );
  const ppActBody = web2PrivatePracticeActivationBodyFor({
    plan: fixture.plan,
    configurationRevision: 2,
    configurationUri: sidecar.configurationUri,
    configurationSha256: sidecar.configurationSha256,
    activationTransactionHash: txHash,
    danceOwnerContextExpiresAtSeconds: sidecar.expiresAtSeconds,
    privatePractice: template,
  });
  const practiceDigest = canonicalDigest(ppActBody);
  await writeFile(
    join(fixture.stateDir, "admission", "web2-private-practice-activation.json"),
    canonical(signRecord(ppActBody, fixture.hostIssuerTrust, fixture.hostIssuerPkcs8)) + "\n",
    { mode: 0o600 },
  );

  // Update publishing applied receipt to carry privatePracticeActivationDigest as web2-local-installation.ts does.
  const pubAppliedPath = join(fixture.stateDir, "plans", "web2-publishing-activation-applied.json");
  const pubAppliedDoc = JSON.parse(await readFile(pubAppliedPath, "utf8")) as Record<string, unknown>;
  await writeFile(
    pubAppliedPath,
    canonical({ ...pubAppliedDoc, privatePracticeActivationDigest: practiceDigest }) + "\n",
    { mode: 0o600 },
  );

  const ppAppliedPath = join(fixture.stateDir, "plans", "web2-private-practice-activation-applied.json");
  const restartElapsedMs = 420;
  const ppAppliedDoc = {
    schema: "pirate.web2-private-practice-activation-applied/1",
    planId: fixture.plan.planId,
    planDigest: fixture.planDigest,
    activationDigest: practiceDigest,
    configurationRevision: 2,
    activationTransactionHash: txHash,
    learningRecords: learningAddr,
    danceVerdicts: danceAddr,
    danceOwnerContextExpiresAtSeconds: sidecar.expiresAtSeconds,
    restartElapsedMs,
    publishingActivationDigest: fixture.activationDigest,
    containers: fixture.containers,
  };
  const goodPpApplied = canonical(ppAppliedDoc) + "\n";
  await writeFile(ppAppliedPath, goodPpApplied, { mode: 0o600 });

  const sidecarPath = join(fixture.stateDir, "wizard", "web2-activation-sidecar.json");
  const expectedRev2 = { ...fixture.expected, revision: 2 as const };

  // 1. Write 1 (web2-activation-setup.ts:1375): legitimate pending sidecar across the post-apply window -> activation_pending.
  const pendingSidecarDoc = {
    ...sidecar,
    transactionHash: txHash,
    confirmedOnChain: true,
    activationPending: true,
    live: false,
    restartElapsedMs: null,
  };
  await writeFile(sidecarPath, canonical(pendingSidecarDoc) + "\n", { mode: 0o600 });
  const pendingResult = await verifyWeb2SetupActivation(fixture.installationFile, expectedRev2);
  assert.deepEqual(pendingResult, {
    schema: "pirate.web2-setup-activation/1",
    status: "activation_pending",
    proof: null,
    paths: null,
  });
  const authRev2 = await verifyWeb2SetupAuthority(fixture.installationFile, expectedRev2);
  assert.equal(authRev2.pending, false);

  // 2. Malformed and tampered pending sidecars fail closed (never masquerade as pending).
  await writeFile(
    sidecarPath,
    canonical({ ...pendingSidecarDoc, confirmedOnChain: false }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_sidecar_mismatch/,
  );

  await writeFile(
    sidecarPath,
    canonical({ ...pendingSidecarDoc, transactionHash: "0x" + "8".repeat(64) }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_sidecar_mismatch/,
  );

  await writeFile(
    sidecarPath,
    canonical({ ...pendingSidecarDoc, extraTamper: true }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_sidecar_mismatch/,
  );

  await writeFile(
    sidecarPath,
    canonical({ ...pendingSidecarDoc, live: true, restartElapsedMs }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_sidecar_mismatch/,
  );

  await writeFile(
    sidecarPath,
    canonical({ ...pendingSidecarDoc, activationPending: false, live: true, restartElapsedMs: null }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_applied_invalid/,
  );

  // Corrupted ppApplied fails closed even when sidecar is legitimately pending.
  await writeFile(sidecarPath, canonical(pendingSidecarDoc) + "\n", { mode: 0o600 });
  try {
    await writeFile(
      ppAppliedPath,
      canonical({ ...ppAppliedDoc, activationDigest: "f".repeat(64) }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(
      verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
      /activation_practice_applied_invalid/,
    );
  } finally {
    await writeFile(ppAppliedPath, goodPpApplied, { mode: 0o600 });
  }

  // 3. Write 2 (web2-activation-setup.ts:1393): sidecar settles -> confirmed rev-2 proof!
  const settledSidecarDoc = {
    ...sidecar,
    transactionHash: txHash,
    confirmedOnChain: true,
    activationPending: false,
    live: true,
    restartElapsedMs,
  };
  await writeFile(sidecarPath, canonical(settledSidecarDoc) + "\n", { mode: 0o600 });
  const confirmedRev2 = await verifyWeb2SetupActivation(fixture.installationFile, expectedRev2);
  assert.equal(confirmedRev2.status, "confirmed");
  assert.equal(confirmedRev2.proof.revision, 2);
  assert.equal(confirmedRev2.proof.practiceDigest, practiceDigest);
  assert.deepEqual(confirmedRev2.proof.authority, authRev2);

  // 4. Tampered settled sidecars (mismatched restartElapsedMs or altered commandId) fail closed.
  await writeFile(
    sidecarPath,
    canonical({ ...settledSidecarDoc, restartElapsedMs: restartElapsedMs + 1 }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_applied_invalid/,
  );

  await writeFile(
    sidecarPath,
    canonical({ ...settledSidecarDoc, commandId: "0x" + "9".repeat(64) }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyWeb2SetupActivation(fixture.installationFile, expectedRev2),
    /activation_practice_sidecar_mismatch/,
  );
});

test("CLI refuses ambient loader overrides, preserves umask on import, and stays within VPS input boundary", async (t) => {
  const originalUmask = process.umask(0o027);
  try {
    await import("../deploy/linux/web2-setup-activation-cli.ts");
    assert.equal(process.umask(), 0o027);
  } finally {
    process.umask(originalUmask);
  }

  const savedNodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--no-warnings";
  try {
    assert.throws(() => parseSetupActivationCliArgs([]), /ambient_node_loader_refused/);
  } finally {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
  }

  const analysisDir = await mkdtemp(join(tmpdir(), "setup-activation-vps-"));
  t.after(async () => {
    await stopEsbuild();
    await rm(analysisDir, { recursive: true, force: true });
  });
  const graph = await importedInputs(
    REPO_ROOT,
    [{ source: "deploy/linux/web2-setup-activation-cli.ts" }],
    "export {};\n",
    analysisDir,
  );
  assert(graph.files.includes("deploy/linux/web2-setup-activation-cli.ts"));
  assert(graph.files.includes("deploy/linux/web2-setup-activation.ts"));
  assert(graph.files.includes("deploy/linux/web2-setup-activation-records.ts"));
  for (const file of graph.files) {
    assertVpsInput(file);
  }
});
