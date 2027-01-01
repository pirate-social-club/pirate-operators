/** Strictly read-only, fail-closed installation record loaders and validators
 * shared by web2-setup-activation.ts. Never mutates files, acquires leases, or
 * uses network transport. */
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { verifyTypedData, type Hex } from "viem";
import {
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  object,
} from "../../packages/community/common.ts";
import {
  assertDeployment,
  enrollmentTypedData,
  parseEnrollment,
  parsePlan,
  parsePolicyDocument,
  policyHash,
  signature,
  wei,
  type HostedPolicy,
} from "../../packages/community/hosted-enrollment.ts";
import { address, httpsOrigin } from "../../packages/community/manifest-core.ts";
import { directoryInstanceId, sharedBytes32 } from "../../packages/community/shared-identity.ts";
import { parseInstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import {
  hostedEnrollmentStatusFrom,
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../../packages/community-setup/linux-web2-profile.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import { privateDirectory, privateFile } from "./backend-state.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { installedExecutionPaths, type Web2BootstrapRelease } from "./installed-release.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "./web2-grant-contract.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import type { Web2LocalInstallationConfiguration } from "./web2-service.ts";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";

export const HEX64_RE = /^[0-9a-f]{64}$/;
export const BYTES32_RE = /^0x[0-9a-f]{64}$/;
export const HEX40_RE = /^[0-9a-f]{40}$/;
export const ADDRESS_RE = /^0x(?!0{40}$)[0-9a-f]{40}$/;
export const RECORD_BOUND = 16 * 1024 ** 2;

export interface ExpectedSetupIdentity {
  installationId: string;
  origin: string;
  communityId: string;
  controller: string;
  publisher: string;
  releaseSourceHead: string;
  releaseArtifactDigest: string;
  commitment: string;
  revision: 1 | 2;
  nowSeconds: number;
  issuerDigest?: string;
  provisionDir?: string;
  unitSha256?: string;
}

export interface BackendFirstGrantConfig {
  stateDirectory: string;
  serviceOrigin: string;
  managedOrigin: string;
  credentialSha256: Hex;
  publishingWindow: { validFrom: number; expiresAt: number };
}

export interface LoadedBackendConfig {
  schema: "pirate.production-web2-bootstrap/1";
  installationId: string;
  controlDirectory: string;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  trust: TrustAnchor;
  bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  managedInputsFile: string;
  managedInputsTrust: TrustAnchor;
  wizardDirectory: string;
  firstGrant?: BackendFirstGrantConfig;
  wizard?: { policy?: unknown; controller?: string };
}

export interface VerifiedBootstrap {
  configurationFile: string;
  trust: TrustAnchor;
  issuerDigest: string;
  release: Web2BootstrapRelease;
  releaseRecord: SignedRecord<Web2BootstrapRelease>;
  runtime: ReturnType<typeof linuxCreateRuntimeProfileFrom>;
  backend: LoadedBackendConfig;
  policy: Web2RuntimeBindingPolicy;
  policyRecord: SignedRecord<Web2RuntimeBindingPolicy>;
  hostedPolicy: HostedPolicy;
  admission: Record<string, unknown> | null;
  custodyBase: {
    keyReference: "publisher";
    generation: 1;
    installationId: string;
    publisher: `0x${string}`;
  };
  custodyBindingDigest0x: Hex;
  custodyBindingDigest64: string;
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new CommunityError("activation_file_unreadable", 409);
  }
}

export function assertCanonicalAbsPath(path: unknown, code: string): string {
  insist(
    typeof path === "string" &&
      path.length > 0 &&
      path.length <= 2048 &&
      !/[\x00-\x1f\x7f]/.test(path) &&
      isAbsolute(path) &&
      normalize(path) === path &&
      path !== "/",
    code,
    409,
  );
  return path;
}

export async function readOptionalActivationSlotRaw(path: string, code: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readPrivateText(path, RECORD_BOUND);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CommunityError(code, 409);
  }
  return raw.length === 0 ? null : raw;
}

export function validateExpectedIdentity(input: ExpectedSetupIdentity): ExpectedSetupIdentity {
  insist(
    typeof input.installationId === "string" &&
      input.installationId.length > 0 &&
      input.installationId.length <= 200 &&
      httpsOrigin(input.origin) === input.origin &&
      BYTES32_RE.test(input.communityId) &&
      ADDRESS_RE.test(input.controller) &&
      ADDRESS_RE.test(input.publisher) &&
      input.controller !== input.publisher &&
      HEX40_RE.test(input.releaseSourceHead) &&
      BYTES32_RE.test(input.releaseArtifactDigest) &&
      HEX64_RE.test(input.commitment) &&
      (input.revision === 1 || input.revision === 2) &&
      Number.isSafeInteger(input.nowSeconds) &&
      input.nowSeconds > 0,
    "activation_expected_invalid",
    409,
  );
  if (input.issuerDigest !== undefined) {
    insist(HEX64_RE.test(input.issuerDigest), "activation_expected_invalid", 409);
  }
  if (input.provisionDir !== undefined) {
    assertCanonicalAbsPath(input.provisionDir, "activation_expected_invalid");
  }
  if (input.unitSha256 !== undefined) {
    insist(HEX64_RE.test(input.unitSha256), "activation_expected_invalid", 409);
  }
  return input;
}

function parseFirstGrantConfig(raw: unknown, policy: Web2RuntimeBindingPolicy): BackendFirstGrantConfig {
  const fg = object(raw);
  exact(fg, ["stateDirectory", "serviceOrigin", "managedOrigin", "credentialSha256", "publishingWindow"]);
  const stateDirectory = assertCanonicalAbsPath(fg.stateDirectory, "first_grant_config_invalid");
  const serviceOrigin = httpsOrigin(String(fg.serviceOrigin));
  const managedOrigin = httpsOrigin(String(fg.managedOrigin));
  const credentialSha256 = String(fg.credentialSha256);
  const win = object(fg.publishingWindow);
  exact(win, ["validFrom", "expiresAt"]);
  insist(
    serviceOrigin === fg.serviceOrigin &&
      managedOrigin === fg.managedOrigin &&
      policy.graph.allowedOrigins.includes(serviceOrigin) &&
      policy.graph.allowedOrigins.includes(managedOrigin) &&
      BYTES32_RE.test(credentialSha256) &&
      typeof win.validFrom === "number" &&
      Number.isSafeInteger(win.validFrom) &&
      win.validFrom > 0 &&
      typeof win.expiresAt === "number" &&
      Number.isSafeInteger(win.expiresAt) &&
      win.expiresAt - win.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS,
    "first_grant_config_invalid",
    409,
  );
  return {
    stateDirectory,
    serviceOrigin,
    managedOrigin,
    credentialSha256: credentialSha256 as Hex,
    publishingWindow: { validFrom: win.validFrom, expiresAt: win.expiresAt },
  };
}

export async function loadVerifiedBootstrap(
  configurationFile: string,
  expected: ExpectedSetupIdentity,
): Promise<VerifiedBootstrap> {
  const cfgPath = assertCanonicalAbsPath(configurationFile, "activation_config_path_invalid");
  await privateDirectory(dirname(cfgPath));
  const config = await readPrivateJSON<Web2LocalInstallationConfiguration>(cfgPath, RECORD_BOUND);
  exact(object(config), ["release", "runtimeProfileFile", "schema", "trust"]);
  insist(config.schema === "pirate.web2-local-installation/1", "activation_config_invalid", 409);
  exact(object(config.trust), ["keyId", "spki"]);
  const issuerDigest = canonicalPublicKeyIdentity(config.trust);
  if (expected.issuerDigest !== undefined) {
    insist(issuerDigest === expected.issuerDigest, "activation_issuer_mismatch", 409);
  }
  const release = verifyRecord(config.release, config.trust);
  const execution = installedExecutionPaths(release);
  insist(
    release.sourceHead === expected.releaseSourceHead &&
      release.artifactDigest === expected.releaseArtifactDigest,
    "activation_release_mismatch",
    409,
  );

  const runtimePath = assertCanonicalAbsPath(config.runtimeProfileFile, "activation_runtime_invalid");
  await privateDirectory(dirname(runtimePath));
  const rawRuntime = await readPrivateJSON<Record<string, unknown>>(runtimePath, RECORD_BOUND);
  insist(rawRuntime.schema === "pirate.linux-web2-runtime/1", "activation_runtime_invalid", 409);
  const runtime = linuxCreateRuntimeProfileFrom({ ...rawRuntime, schema: "pirate.linux-create-runtime/1" });
  insist(
    runtime.installationId === expected.installationId &&
      runtime.backendConfigurationFile === execution.backend,
    "activation_runtime_mismatch",
    409,
  );
  for (const mutableDir of [runtime.wizardDirectory, runtime.pairingNonceDirectory]) {
    const rel = relative(release.root, mutableDir);
    insist(rel === ".." || rel.startsWith("../") || isAbsolute(rel), "activation_directory_unsafe", 409);
    await privateDirectory(mutableDir);
  }

  const backendFile = join(dirname(cfgPath), "service-secrets", "backend.json");
  await privateDirectory(dirname(backendFile));
  const rawBackend = await readPrivateJSON<Record<string, unknown>>(backendFile, RECORD_BOUND);
  insist(
    rawBackend.schema === "pirate.production-web2-bootstrap/1" &&
      rawBackend.installationId === expected.installationId &&
      rawBackend.wizardDirectory === runtime.wizardDirectory &&
      typeof rawBackend.controlDirectory === "string" &&
      typeof rawBackend.managedInputsFile === "string" &&
      rawBackend.managedInputsTrust !== null &&
      typeof rawBackend.managedInputsTrust === "object" &&
      rawBackend.bootstrap !== null &&
      typeof rawBackend.bootstrap === "object" &&
      rawBackend.trust !== null &&
      typeof rawBackend.trust === "object" &&
      rawBackend.bindingPolicy !== null &&
      typeof rawBackend.bindingPolicy === "object",
    "activation_backend_invalid",
    409,
  );
  const backend = rawBackend as unknown as LoadedBackendConfig;
  insist(
    canonicalDigest(backend.bootstrap) === canonicalDigest(config.release) &&
      canonicalDigest(backend.trust) === canonicalDigest(config.trust),
    "activation_backend_mismatch",
    409,
  );
  const policy = verifyRecord(backend.bindingPolicy, config.trust);
  const nowMs = expected.nowSeconds * 1000;
  insist(
    policy.schema === "pirate.web2-runtime-binding-policy/1" &&
      policy.generation === 1 &&
      policy.installationId === expected.installationId &&
      policy.origin === expected.origin &&
      policy.bootstrapArtifactDigest === release.artifactDigest &&
      policy.bootstrapSourceDigest === release.sourceDigest &&
      policy.target.installationId === expected.installationId &&
      policy.graph.installationId === expected.installationId &&
      policy.graph.releaseRoot === release.root &&
      policy.graph.stateRoots.configuration === policy.bindingDirectory &&
      policy.retiredBindingPolicyFile === undefined &&
      policy.retiredBindingPolicyDigest === undefined &&
      Boolean(policy.privatePracticeTemplate) === (expected.revision === 2),
    "activation_policy_mismatch",
    409,
  );
  insist(
    Number.isSafeInteger(policy.issuedAt) &&
      Number.isSafeInteger(policy.expiresAt) &&
      nowMs >= policy.issuedAt &&
      nowMs < policy.expiresAt,
    "activation_policy_inactive",
    409,
  );
  const custody = policy.publisherCustody;
  insist(
    custody !== undefined &&
      custody.keyReference === "publisher" &&
      custody.generation === 1 &&
      address(custody.publisher) === expected.publisher &&
      address(custody.publisher) !== expected.controller,
    "activation_custody_mismatch",
    409,
  );
  await privateDirectory(assertCanonicalAbsPath(backend.controlDirectory, "activation_directory_unsafe"));
  await privateDirectory(assertCanonicalAbsPath(policy.bindingDirectory, "activation_directory_unsafe"));
  await privateDirectory(assertCanonicalAbsPath(policy.target.maintenanceDirectory, "activation_directory_unsafe"));
  await privateDirectory(dirname(assertCanonicalAbsPath(policy.currentAdmissionFile, "activation_directory_unsafe")));
  assertCanonicalAbsPath(backend.managedInputsFile, "activation_managed_inputs_path_invalid");
  await privateDirectory(dirname(backend.managedInputsFile));
  exact(object(backend.managedInputsTrust), ["keyId", "spki"]);
  canonicalPublicKeyIdentity(backend.managedInputsTrust);

  if (
    (await fileExists(join(policy.bindingDirectory, "web2-upgrade-journal.json"))) ||
    (await fileExists(join(policy.bindingDirectory, "web2-restore-journal.json"))) ||
    (await fileExists(join(policy.target.maintenanceDirectory, "maintenance-guard.json")))
  ) {
    throw new CommunityError("maintenance_in_progress", 409);
  }

  const wizardObj = object(backend.wizard);
  const hostedPolicy = parsePolicyDocument(wizardObj.policy);
  insist(hostedPolicy.deployment.chainId === 6343, "activation_chain_mismatch", 409);
  if (policy.preassignedCommunityKey !== undefined) {
    const derivedCommunityId = directoryInstanceId(
      hostedPolicy.deployment.chainId,
      sharedBytes32(policy.preassignedCommunityKey),
    ).toLowerCase();
    insist(derivedCommunityId === expected.communityId, "activation_community_mismatch", 409);
  }
  if (wizardObj.controller !== undefined) {
    insist(address(wizardObj.controller) === expected.controller, "activation_controller_mismatch", 409);
  }

  let admission: Record<string, unknown> | null = null;
  if (await fileExists(policy.currentAdmissionFile)) {
    const admissionSigned = await readPrivateJSON<SignedRecord<Record<string, unknown>>>(
      policy.currentAdmissionFile,
      RECORD_BOUND,
    );
    admission = verifyRecord(admissionSigned, config.trust);
    insist(
      admission.schema === "pirate.linux-web2-host-admission/1" &&
        admission.installationId === expected.installationId &&
        admission.generation === 1 &&
        (admission.communityId === undefined ||
          (typeof admission.communityId === "string" &&
            admission.communityId.toLowerCase() === expected.communityId)) &&
        typeof admission.issuedAt === "number" &&
        typeof admission.expiresAt === "number" &&
        nowMs >= admission.issuedAt &&
        nowMs < admission.expiresAt,
      "activation_admission_inactive",
      409,
    );
  }

  if (expected.provisionDir !== undefined) {
    await privateDirectory(expected.provisionDir);
    const receiptPath = join(expected.provisionDir, `provision-receipt-${expected.commitment}.json`);
    const prov = await readPrivateJSON<Record<string, unknown>>(receiptPath, 256 * 1024);
    insist(
      prov.schema === "pirate.web2-host-provision-receipt/1" &&
        prov.installationId === expected.installationId &&
        prov.issuerDigest === issuerDigest &&
        prov.commitmentDigest === expected.commitment &&
        prov.bootstrapRecordDigest === canonicalDigest(config.release) &&
        prov.bindingPolicyRecordDigest === canonicalDigest(backend.bindingPolicy) &&
        prov.bootArtifactDigest === release.artifactDigest &&
        (expected.unitSha256 === undefined || prov.systemdUnitSha256 === expected.unitSha256),
      "activation_provision_mismatch",
      409,
    );
  }

  const parsedFirstGrant =
    backend.firstGrant !== undefined ? parseFirstGrantConfig(backend.firstGrant, policy) : undefined;
  const custodyBase = {
    keyReference: "publisher" as const,
    generation: 1 as const,
    installationId: policy.installationId,
    publisher: address(custody.publisher) as `0x${string}`,
  };
  const custodyBindingDigest0x = hashJson(custodyBase);
  return {
    configurationFile: cfgPath,
    trust: config.trust,
    issuerDigest,
    release,
    releaseRecord: config.release,
    runtime,
    backend: { ...backend, ...(parsedFirstGrant ? { firstGrant: parsedFirstGrant } : {}) },
    policy,
    policyRecord: backend.bindingPolicy,
    hostedPolicy,
    admission,
    custodyBase,
    custodyBindingDigest0x,
    custodyBindingDigest64: custodyBindingDigest0x.slice(2),
  };
}

export interface VerifiedWizardRegistration {
  journal: Journal;
  transactionHash: Hex;
  blockNumber: string;
  blockHash: Hex;
}

export async function inspectWizardRegistration(
  wizardDirectory: string,
  expected: ExpectedSetupIdentity,
  hostedPolicy: HostedPolicy,
): Promise<{ status: "unconfirmed" } | { status: "pending" } | { status: "consumed"; registration: VerifiedWizardRegistration }> {
  const origPath = join(wizardDirectory, "web2-wizard-original.json");
  const markerPath = join(wizardDirectory, "web2-wizard-initialized.json");
  const [hasOrig, hasMarker] = await Promise.all([fileExists(origPath), fileExists(markerPath)]);
  if (!hasOrig && !hasMarker) return { status: "unconfirmed" };
  insist(hasOrig && hasMarker, "activation_wizard_journal_inconsistent", 409);

  const w = await readPrivateJSON<Journal>(origPath, RECORD_BOUND);
  const marker = await readPrivateText(markerPath, 4096);
  insist(
    w !== null &&
      typeof w === "object" &&
      !Array.isArray(w) &&
      w.schema === "pirate.web2-wizard-original/1" &&
      typeof w.policyHash === "string" &&
      w.policyHash === policyHash(hostedPolicy) &&
      marker === JSON.stringify({ schema: "pirate.web2-wizard-initialized/1", policyHash: w.policyHash }) + "\n" &&
      w.installationReselection === null,
    "activation_wizard_journal_invalid",
    409,
  );
  const ops = w.enrollment && hostedEnrollmentStatusFrom(w.enrollment).operations;
  const regOp = ops?.find((op) => op.kind === "registration");
  if (w.pending !== null) {
    return { status: regOp?.state === "consumed" && (w.pending === "topup" || w.pending === "reconcile")
      ? "pending" : "unconfirmed" };
  }
  if (!regOp || regOp.state !== "consumed" || !["registered", "funded", "running"].includes(w.phase)) {
    return { status: "unconfirmed" };
  }
  const receipt = object(regOp.receipt);
  insist(
    typeof regOp.transactionHash === "string" &&
      BYTES32_RE.test(regOp.transactionHash.toLowerCase()) &&
      receipt.transactionHash === regOp.transactionHash &&
      typeof receipt.blockNumber === "string" &&
      /^\d+$/.test(receipt.blockNumber) &&
      typeof receipt.blockHash === "string" &&
      BYTES32_RE.test(receipt.blockHash.toLowerCase()) &&
      Boolean(w.controllerSignature && w.prepared && w.plan && w.enrollment) &&
      w.prepared!.enrollmentId === w.enrollment!.enrollmentId &&
      w.request?.origin === expected.origin &&
      w.request?.controller?.toLowerCase() === expected.controller &&
      w.request?.publisher?.toLowerCase() === expected.publisher,
    "activation_registration_invalid",
    409,
  );
  if (Object.hasOwn(receipt, "settlementPending")) {
    insist(receipt.settlementPending === true && ops?.length === 1, "activation_registration_invalid", 409);
    return { status: "pending" };
  }
  return {
    status: "consumed",
    registration: {
      journal: w,
      transactionHash: regOp.transactionHash.toLowerCase() as Hex,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash.toLowerCase() as Hex,
    },
  };
}

// Public hosted status carries no recipient on a transfer. A revert can be
// recovered only for the sole publisher, with its proof for this enrollment.
// A terminal receipt says nothing about the current balance.
async function topupPending(reg: VerifiedWizardRegistration, policy: HostedPolicy): Promise<boolean> {
  const w = reg.journal;
  const mismatch = "activation_enrollment_mismatch";
  const topups = w.enrollment!.operations.filter(op => op.kind === "topup");
  const amounts = [policy.controllerInitialWei, policy.publisherInitialWei].map(wei).filter(x => x > 0n);
  insist(topups.length <= amounts.length, mismatch, 409);
  const seen = new Set([reg.transactionHash]);
  let pending = false;
  for (const op of topups) {
    if (op.transactionHash !== null) {
      insist(!seen.has(op.transactionHash), mismatch, 409);
      seen.add(op.transactionHash);
    }
    if (op.state !== "consumed" && op.state !== "reverted") {
      insist(op.receipt === null && (op.state === "planned") === (op.transactionHash === null), mismatch, 409);
      pending = true;
      continue;
    }
    const r = object(op.receipt);
    exact(r, ["transactionHash", "blockNumber", "blockHash", "gasUsed", "effectiveGasPrice",
      "extraFee", "principal", "cost", "chargedBoundWei"]);
    const gas = wei(r.gasUsed), price = wei(r.effectiveGasPrice), extra = wei(r.extraFee);
    const principal = wei(r.principal), cost = wei(r.cost), bound = wei(r.chargedBoundWei);
    // The reservation includes the original principal even on a revert.
    const feeBound = wei(policy.topupGas) * wei(policy.maxFeePerGas) + wei(policy.extraFeeCeiling);
    const amount = bound - feeBound;
    const index = amounts.indexOf(amount);
    insist(
      op.transactionHash && r.transactionHash === op.transactionHash &&
        wei(r.blockNumber) > wei(reg.blockNumber) && sharedBytes32(r.blockHash) !== reg.blockHash &&
        gas > 0n && gas <= wei(policy.topupGas) && price <= wei(policy.maxFeePerGas) &&
        extra <= wei(policy.extraFeeCeiling) && cost === gas * price + extra + principal &&
        index >= 0 && principal === (op.state === "consumed" ? amount : 0n),
      mismatch, 409,
    );
    amounts.splice(index, 1);
    if (op.state === "reverted") {
      insist(policy.controllerInitialWei === "0" && Array.isArray(w.recipientProofs) &&
        w.recipientProofs.length === 1, mismatch, 409);
      const proof = w.recipientProofs[0]!;
      exact(object(proof), ["recipient", "signature"]);
      insist(proof.recipient === w.request!.publisher && await verifyTypedData({
        ...enrollmentTypedData(parseEnrollment(w.prepared!.enrollment)),
        address: proof.recipient,
        signature: signature(proof.signature),
      }), mismatch, 409);
    }
  }
  return pending;
}

export async function verifyPlanAgainstWizardAndPolicy(
  plan: Web2InstallPlan,
  boot: VerifiedBootstrap,
  expected: ExpectedSetupIdentity,
  reg: VerifiedWizardRegistration,
): Promise<{ planDigest: string; registrationDigest: string; draft: LinuxWeb2Draft; pending: boolean }> {
  const { policy, hostedPolicy, release, admission } = boot;
  insist(
    admission !== null &&
      admission.hostFingerprint === plan.hostFingerprint &&
      admission.releaseArtifactDigest === plan.releaseArtifactDigest &&
      admission.targetDigest === plan.targetDigest &&
      admission.draftDigest === canonicalDigest(plan.draft) &&
      admission.directoryInstallationId === plan.draft.enrollment.installationId &&
      Array.isArray(admission.revokedPlanIds) &&
      !(admission.revokedPlanIds as unknown[]).includes(plan.planId),
    "activation_admission_mismatch",
    409,
  );
  const w = reg.journal;
  const draft = linuxWeb2DraftFrom(plan.draft);
  const c = draft.configuration;
  const planDigest = canonicalDigest(plan);
  const same = (a: unknown, b: unknown) => canonicalDigest(a) === canonicalDigest(b);

  insist(
    plan.schema === "pirate.linux-web2-install-plan/1" &&
      plan.installationId === expected.installationId &&
      plan.generation === 1 &&
      plan.hostFingerprint === policy.hostFingerprint &&
      plan.durableScope === policy.graph.durableScope &&
      plan.releaseArtifactDigest === release.artifactDigest &&
      plan.releaseSourceDigest === release.sourceDigest &&
      c.chainId === 6343 &&
      c.configurationRevision === 1 &&
      c.communityId.toLowerCase() === expected.communityId &&
      c.controller.toLowerCase() === expected.controller &&
      c.publisher.toLowerCase() === expected.publisher &&
      c.app.origin === expected.origin &&
      draft.origin === expected.origin &&
      same(plan.registrationAuthority, {
        registrar: hostedPolicy.registrar,
        registrarRevision: hostedPolicy.registrarRevision,
        maxSafeBlockAgeSeconds: String(hostedPolicy.maxSafeBlockAgeSeconds),
      }),
    "activation_plan_mismatch",
    409,
  );

  // Verify enrollment evidence on the signed plan against the consumed wizard registration.
  const enrollment = plan.enrollment;
  const { operations, ...identity } = w.enrollment!;
  const { operations: original, ...installedIdentity } = draft.enrollment;
  const block = wei(reg.blockNumber);
  const included = "includedBlock" in enrollment;
  const anchorFields = included ? ["includedBlock", "includedBlockHash"] : ["safeBlock", "safeBlockHash"];
  const checked = wei(included ? enrollment.includedBlock : enrollment.safeBlock);
  const anchorHash = included ? enrollment.includedBlockHash : enrollment.safeBlockHash;
  sharedBytes32(reg.blockHash);
  sharedBytes32(anchorHash);
  insist(
    enrollment.configurationRevision === 1 &&
      enrollment.configurationSha256 === canonicalDigest(c) &&
      wei(enrollment.observedAt) > 0n &&
      block >= BigInt(draft.enrollment.profile.deploymentBlock) &&
      same(identity, installedIdentity),
    "activation_enrollment_mismatch",
    409,
  );
  if (enrollment.schema === "pirate.linux-web2-enrollment-evidence/1") {
    exact(object(enrollment), [
      "schema",
      "transactionHash",
      "registrationBlock",
      "registrationBlockHash",
      ...anchorFields,
      "observedAt",
      "configurationRevision",
      "configurationSha256",
    ]);
    insist(
      enrollment.transactionHash.toLowerCase() === reg.transactionHash &&
        enrollment.registrationBlock === reg.blockNumber &&
        enrollment.registrationBlockHash.toLowerCase() === reg.blockHash &&
        block <= checked &&
        (block !== checked || anchorHash.toLowerCase() === reg.blockHash) &&
        // A later top-up may add to the status, never replace the signed registration.
        same(original, original.some(op => op.kind === "topup")
          ? operations : operations.filter(op => op.kind === "registration")),
      "activation_enrollment_mismatch",
      409,
    );
  } else {
    exact(object(enrollment), [
      "schema",
      "enrollmentId",
      "controller",
      "enrollmentSha256",
      "expiresAt",
      ...anchorFields,
      "observedAt",
      "configurationRevision",
      "configurationSha256",
    ]);
    insist(
      Boolean(draft.authorization) &&
        enrollment.schema === "pirate.linux-web2-installation-authorization/1" &&
        enrollment.enrollmentId === draft.enrollment.enrollmentId &&
        enrollment.controller.toLowerCase() === c.controller.toLowerCase() &&
        enrollment.enrollmentSha256 === canonicalDigest(draft.authorization!.enrollment) &&
        enrollment.expiresAt === String(object(draft.authorization!.enrollment).expiresAt) &&
        wei(enrollment.observedAt) < wei(enrollment.expiresAt) &&
        checked >= BigInt(draft.deployment.posts.deploymentBlock) &&
        checked < block &&
        original.every(op => op.kind === "registration" &&
          (op.transactionHash === null || op.transactionHash === reg.transactionHash)) &&
        w.enrollment!.communityId.toLowerCase() === c.communityId.toLowerCase(),
      "activation_enrollment_mismatch",
      409,
    );
  }

  // Cross-verify the wizard journal against the signed install plan and hosted policy.
  exact(object(w), [
    "schema",
    "revision",
    "policyHash",
    "phase",
    "pending",
    "rejectedAuthorizations",
    ...(Object.hasOwn(w, "identity") ? ["identity"] : []),
    ...(Object.hasOwn(w, "primaryDraft") ? ["primaryDraft"] : []),
    ...(w.hostedOrigin ? ["hostedOrigin"] : []),
    "request",
    "plan",
    "deployment",
    "prepared",
    "controllerSignature",
    "recipientProofs",
    "enrollment",
    "installDraft",
    "installPlan",
    "installationCommitment",
    "observation",
    "installationReselection",
  ]);
  const id = { planId: plan.planId, installationId: plan.installationId, planDigest };
  const binding = {
    planId: plan.planId,
    generation: plan.generation,
    durableScope: plan.durableScope,
    releaseArtifactDigest: plan.releaseArtifactDigest,
    releaseSourceDigest: plan.releaseSourceDigest,
    hostFingerprint: plan.hostFingerprint,
    targetDigest: plan.targetDigest,
  };
  insist(
    Number.isSafeInteger(w.revision) &&
      w.revision > 0 &&
      w.pending === null &&
      w.phase === "running" &&
      w.installationReselection === null &&
      same(w.installDraft, draft) &&
      same(w.deployment, draft.deployment) &&
      w.request?.name === draft.name &&
      w.request?.origin === draft.origin &&
      w.request?.publisher === c.publisher &&
      w.request?.controller === c.controller &&
      same(w.observation, { ...id, state: "running" }) &&
      same(w.installPlan, {
        ...id,
        binding,
        summary: {
          name: draft.name,
          origin: draft.origin,
          controller: c.controller,
          publisher: c.publisher,
          communityId: c.communityId,
          registrationTransaction:
            enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
              ? enrollment.transactionHash
              : null,
          verifiedListing: false,
          namesEnabled: false,
          learningEnabled: false,
          danceEnabled: false,
        },
      }),
    "activation_wizard_plan_mismatch",
    409,
  );
  if (draft.authorization) {
    insist(w.controllerSignature === draft.authorization.controllerSignature, "activation_wizard_plan_mismatch", 409);
  }
  const { schema: _s, controllerSignature: _sig, ...approved } = parseInstallationPlanCommitment(w.installationCommitment);
  insist(
    same(approved, {
      ...binding,
      enrollmentId: draft.enrollment.enrollmentId,
      communityId: c.communityId,
      installationId: c.installationId,
    }),
    "activation_commitment_mismatch",
    409,
  );
  const parsedRegPlan = parsePlan(w.plan!);
  assertDeployment(hostedPolicy, parsedRegPlan);
  insist(
    same(w.plan!.profile, draft.enrollment.profile) &&
      same(w.plan!.config, c) &&
      w.plan!.uri === draft.enrollment.configurationUri,
    "activation_wizard_plan_mismatch",
    409,
  );
  const { schema, enrollmentId, expiresAt, typedData } = w.prepared!;
  const prepared = checkedHostedPreparation(
    { schema, enrollmentId, expiresAt, typedData },
    parsedRegPlan,
    hostedPolicy,
    expiresAt - 1,
  );
  insist(
    same(w.prepared, prepared) &&
      (!draft.authorization || same(prepared.enrollment, draft.authorization.enrollment)),
    "activation_wizard_plan_mismatch",
    409,
  );

  const registrationDigest = canonicalDigest({
    schema: "pirate.web2-registration-authority/1",
    installationId: policy.installationId,
    communityId: c.communityId.toLowerCase(),
    controller: c.controller.toLowerCase(),
    publisher: c.publisher.toLowerCase(),
    enrollmentId: draft.enrollment.enrollmentId.toLowerCase(),
    transactionHash: reg.transactionHash,
    registrationBlock: reg.blockNumber,
    registrationBlockHash: reg.blockHash,
    configurationSha256: hashJson(c),
    policyHash: w.policyHash,
  });

  return { planDigest, registrationDigest, draft, pending: await topupPending(reg, hostedPolicy) };
}

export async function verifySigningFilesPrivate(wizardDirectory: string): Promise<boolean> {
  const names = [
    "web2-signing-selection.json",
    "web2-signing-initialized.json",
    "web2-signing-accepted.json",
    "web2-signing-sidecar.json",
  ];
  const present = await Promise.all(names.map((n) => fileExists(join(wizardDirectory, n))));
  if (present.every((p) => !p)) return false;
  for (let i = 0; i < names.length; i++) {
    if (!present[i]) continue;
    const handle = await privateFile(join(wizardDirectory, names[i]!), 262144);
    await handle.close();
  }
  return present.every(Boolean);
}

export function validateAppliedContainers(
  containers: unknown,
  policy: Web2RuntimeBindingPolicy,
  code: string,
): Array<{ key: string; id: string; startedAt: string }> {
  const expected = policy.target.containers;
  insist(
    Array.isArray(containers) && expected.length > 0 && containers.length === expected.length,
    code,
    409,
  );
  const seenIds = new Set<string>();
  return containers.map((entry, idx) => {
    const row = object(entry);
    exact(row, ["id", "key", "startedAt"]);
    insist(
      row.key === expected[idx]!.key &&
        typeof row.id === "string" &&
        HEX64_RE.test(row.id) &&
        !seenIds.has(row.id) &&
        typeof row.startedAt === "string" &&
        row.startedAt.length > 0 &&
        !Number.isNaN(Date.parse(row.startedAt)),
      code,
      409,
    );
    seenIds.add(row.id);
    return { key: row.key as string, id: row.id as string, startedAt: row.startedAt as string };
  });
}

export async function hasFileInDir(dir: string, name: string): Promise<boolean> {
  return (await readdir(dir)).includes(name);
}
