/** Strictly read-only, fail-closed verifier that derives current setup
 * authority and confirmed activation proof from independently verified
 * installed records and the durable attended read-attended receipt. */
import { dirname, join } from "node:path";
import type { Hex } from "viem";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { web2ActivationProposal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { canonical, CommunityError, exact, hashJson, insist, object } from "../../packages/community/common.ts";
import { policyHash } from "../../packages/community/hosted-enrollment.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import { attendedCommand } from "./web2-attended-import.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "./web2-grant-contract.ts";
import {
  loadPinnedDelivery,
  loadSavedConsent,
  loadSavedOffer,
  loadSavedReceipt,
  statePaths,
  verifyInstalledReceiptAndActivation,
  verifyPinnedGrantContext,
  type DeliveryReceipt,
} from "./web2-grant-client-state.ts";
import {
  authenticateInstalledWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs,
} from "./web2-managed-service-inputs.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { publishingAttachment } from "./web2-publishing-attachment.ts";
import { checkInstalledRegistration } from "./web2-renewal-installed.ts";
import {
  BYTES32_RE,
  fileExists,
  HEX64_RE,
  inspectWizardRegistration,
  loadVerifiedBootstrap,
  readOptionalActivationSlotRaw,
  RECORD_BOUND,
  validateAppliedContainers,
  validateExpectedIdentity,
  verifyPlanAgainstWizardAndPolicy,
  verifySigningFilesPrivate,
  type ExpectedSetupIdentity,
  type VerifiedBootstrap,
} from "./web2-setup-activation-records.ts";

export type { ExpectedSetupIdentity } from "./web2-setup-activation-records.ts";

export interface VerifiedSetupAuthority {
  pending: boolean;
  communityId: string;
  installationId: string;
  controller: string;
  publisher: string;
  planDigest: string | null;
  custodyBindingDigest: string;
  registrationDigest: string | null;
}

export interface VerifiedSetupActivationProof {
  installationId: string;
  origin: string;
  communityId: string;
  releaseSourceHead: string;
  releaseArtifactDigest: string;
  publisher: string;
  controller: string;
  commitment: string;
  chainId: 6343;
  revision: 1 | 2;
  planDigest: string;
  activationDigest: string;
  practiceDigest: string | null;
  grant: { validFrom: number; expiresAt: number };
  delivery: DeliveryReceipt;
  attached: { activationDigest: string; handbackDigest: Hex; sealDigest: Hex };
  healthy: { activationDigest: string; handbackDigest: Hex; sealDigest: Hex };
  authority: VerifiedSetupAuthority;
}

export type SetupActivationResult =
  | {
      schema: "pirate.web2-setup-activation/1";
      status: "confirmation_required" | "activation_pending";
      proof: null;
      paths: null;
    }
  | {
      schema: "pirate.web2-setup-activation/1";
      status: "confirmed";
      proof: VerifiedSetupActivationProof;
      paths: [string, string];
    };

async function verifyRestartIntentIfPresent(
  path: string,
  expectedSchema: "pirate.web2-publishing-activation-restart/1" | "pirate.web2-private-practice-activation-restart/1",
  plan: Web2InstallPlan,
  planDigest: string,
  activationDigest: string,
  boot: VerifiedBootstrap,
  companionField?: { key: "privatePracticeActivationDigest" | "publishingActivationDigest"; value: string | undefined },
): Promise<boolean> {
  if (!(await fileExists(path))) return false;
  const raw = await readPrivateText(path, RECORD_BOUND);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CommunityError("activation_restart_invalid", 409);
  }
  const row = object(parsed);
  const optionalCompanion =
    companionField && Object.hasOwn(row, companionField.key) ? [companionField.key] : [];
  exact(row, ["schema", "planId", "planDigest", "activationDigest", "containers", ...optionalCompanion]);
  insist(
    row.schema === expectedSchema &&
      row.planId === plan.planId &&
      row.planDigest === planDigest &&
      row.activationDigest === activationDigest &&
      (!companionField ||
        row[companionField.key] === undefined ||
        row[companionField.key] === companionField.value) &&
      Array.isArray(row.containers) &&
      row.containers.length === boot.policy.target.containers.length &&
      row.containers.every((entry, idx) => {
        const c = object(entry);
        exact(c, ["id", "key", "running", "startedAt"]);
        return (
          c.key === boot.policy.target.containers[idx]!.key &&
          typeof c.id === "string" &&
          HEX64_RE.test(c.id) &&
          typeof c.running === "boolean" &&
          typeof c.startedAt === "string"
        );
      }),
    "activation_restart_mismatch",
    409,
  );
  return true;
}

async function loadCoreAuthority(configurationFile: string, expectedInput: ExpectedSetupIdentity) {
  const expected = validateExpectedIdentity(expectedInput);
  const boot = await loadVerifiedBootstrap(configurationFile, expected);
  const wiz = await inspectWizardRegistration(boot.runtime.wizardDirectory, expected, boot.hostedPolicy);

  const pendingAuthority = (planDigest: string | null, registrationDigest: string | null): VerifiedSetupAuthority => ({
    pending: true,
    communityId: expected.communityId,
    installationId: boot.policy.installationId,
    controller: expected.controller,
    publisher: boot.custodyBase.publisher,
    planDigest,
    custodyBindingDigest: boot.custodyBindingDigest64,
    registrationDigest,
  });

  if (wiz.status === "unconfirmed") {
    return { stage: "unconfirmed" as const, boot, expected, authority: pendingAuthority(null, null) };
  }

  const reg = wiz.registration;
  const origPath = join(boot.policy.bindingDirectory, "web2-original.json");
  const hasOriginal = await fileExists(origPath);
  if (!hasOriginal) {
    return { stage: "pending_install" as const, boot, expected, reg, authority: pendingAuthority(null, null) };
  }

  const originalSigned = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(origPath, RECORD_BOUND);
  const plan = verifyRecord(originalSigned, boot.trust);
  insist(
    plan.schema === "pirate.linux-web2-install-plan/1" &&
      plan.installationId === expected.installationId &&
      plan.generation === 1 &&
      plan.hostFingerprint === boot.policy.hostFingerprint &&
      plan.durableScope === boot.policy.graph.durableScope,
    "activation_plan_mismatch",
    409,
  );
  const planDigest = canonicalDigest(plan);
  if (reg.journal.phase !== "running" || !reg.journal.installPlan || !reg.journal.observation) {
    return { stage: "pending_install" as const, boot, expected, reg, authority: pendingAuthority(planDigest, null) };
  }

  const { registrationDigest, draft, pending } = await verifyPlanAgainstWizardAndPolicy(plan, boot, expected, reg);
  if (pending) {
    return { stage: "unconfirmed" as const, boot, expected, authority: pendingAuthority(planDigest, registrationDigest) };
  }

  const hasManaged = await fileExists(boot.backend.managedInputsFile);
  if (!hasManaged) {
    return {
      stage: "pending_grant" as const,
      boot,
      expected,
      reg,
      plan,
      planDigest,
      registrationDigest,
      draft,
      authority: pendingAuthority(planDigest, registrationDigest),
    };
  }

  const managedSigned = await readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(
    boot.backend.managedInputsFile,
    RECORD_BOUND,
  );
  const { body: managedBody, r: managed, policy: managedPolicy } = authenticateInstalledWeb2ManagedServiceInputs(
    managedSigned,
    boot.backend.managedInputsTrust,
    boot.policy.installationId,
  );
  const same = (a: unknown, b: unknown) => canonicalDigest(a) === canonicalDigest(b);
  const c = draft.configuration;
  insist(
    policyHash(managedPolicy) === policyHash(boot.hostedPolicy) &&
      managedBody.managedProfileGeneration === 1 &&
      typeof managedBody.managedProfileHash === "string" &&
      BYTES32_RE.test(managedBody.managedProfileHash) &&
      canonical(managedBody.serviceTrust) === canonical(boot.backend.managedInputsTrust) &&
      same(managed.registrationOriginal.plan, reg.journal.plan) &&
      managed.registrationOriginal.transactionHash.toLowerCase() === reg.transactionHash &&
      same(managed.deployment, draft.deployment) &&
      managed.configurationSha256 === hashJson(c) &&
      managed.scope.enrollmentId === draft.enrollment.enrollmentId &&
      managed.scope.communityId.toLowerCase() === expected.communityId &&
      managed.scope.controller.toLowerCase() === expected.controller &&
      managed.scope.ownerWallet.toLowerCase() === expected.controller &&
      managed.scope.publisher.toLowerCase() === expected.publisher &&
      same(managed.scope.policy, c.policies.admission) &&
      same(managed.custody, { ...boot.custodyBase, custodyBindingDigest: boot.custodyBindingDigest0x }),
    "activation_managed_inputs_mismatch",
    409,
  );
  await checkInstalledRegistration(managed.registrationOriginal);

  const signingComplete = await verifySigningFilesPrivate(boot.runtime.wizardDirectory);
  const signingJournal = await createWeb2SigningJournal(boot.runtime.wizardDirectory);
  insist((await signingJournal.renewal()) === null, "activation_renewal_in_progress", 409);
  const currentSigning = signingJournal.value;
  if (!signingComplete || !currentSigning?.accepted || !currentSigning.attachment || currentSigning.attachmentPending) {
    return {
      stage: "pending_attachment" as const,
      boot,
      expected,
      reg,
      plan,
      planDigest,
      registrationDigest,
      draft,
      managedSigned,
      managedBody,
      managed,
      authority: pendingAuthority(planDigest, registrationDigest),
    };
  }

  const sidecar = await signingJournal.settled();
  const attachment = publishingAttachment(sidecar.attachment!);
  insist(
    sidecar.custodyBindingDigest === boot.custodyBindingDigest0x &&
      attachment.custodyBindingDigest === boot.custodyBindingDigest0x &&
      same(attachment.selection, selectionFor(managed)) &&
      same(attachment.selection, sidecar.selection) &&
      same(attachment.authorization, sidecar.accepted) &&
      same(attachment.authorization.authorization, sidecar.authorization) &&
      (plan.publishingAttachmentDigest === undefined || attachment.digest === plan.publishingAttachmentDigest),
    "activation_attachment_mismatch",
    409,
  );

  const pubRestartPresent = await fileExists(join(boot.policy.bindingDirectory, "web2-publishing-activation-restart.json"));
  const ppRestartPresent = await fileExists(join(boot.policy.bindingDirectory, "web2-private-practice-activation-restart.json"));
  const authority: VerifiedSetupAuthority = {
    pending: pubRestartPresent || ppRestartPresent,
    communityId: expected.communityId,
    installationId: boot.policy.installationId,
    controller: expected.controller,
    publisher: boot.custodyBase.publisher,
    planDigest,
    custodyBindingDigest: boot.custodyBindingDigest64,
    registrationDigest,
  };

  return {
    stage: "settled_authority" as const,
    boot,
    expected,
    reg,
    plan,
    planDigest,
    registrationDigest,
    draft,
    managedSigned,
    managedBody,
    managed,
    sidecar,
    attachment,
    authority,
  };
}

export async function verifyWeb2SetupAuthority(
  configurationFile: string,
  expected: ExpectedSetupIdentity,
): Promise<VerifiedSetupAuthority> {
  const core = await loadCoreAuthority(configurationFile, expected);
  return core.authority;
}

export async function verifyWeb2SetupActivation(
  configurationFile: string,
  expectedInput: ExpectedSetupIdentity,
): Promise<SetupActivationResult> {
  const core = await loadCoreAuthority(configurationFile, expectedInput);
  const { boot, expected } = core;
  const pending = (status: "activation_pending" | "confirmation_required" = "activation_pending"): SetupActivationResult => ({
    schema: "pirate.web2-setup-activation/1",
    status,
    proof: null,
    paths: null,
  });

  if (core.stage === "unconfirmed") {
    return pending("confirmation_required");
  }
  if (core.stage === "pending_install") {
    return pending();
  }

  const { reg, plan, planDigest, draft } = core;
  const admissionDir = dirname(boot.policy.currentAdmissionFile);
  const pubActFile = join(admissionDir, "web2-publishing-activation.json");
  const ppActFile = join(admissionDir, "web2-private-practice-activation.json");
  const pubRestartFile = join(boot.policy.bindingDirectory, "web2-publishing-activation-restart.json");
  const pubAppliedFile = join(boot.policy.bindingDirectory, "web2-publishing-activation-applied.json");
  const ppRestartFile = join(boot.policy.bindingDirectory, "web2-private-practice-activation-restart.json");
  const ppAppliedFile = join(boot.policy.bindingDirectory, "web2-private-practice-activation-applied.json");

  const pubActRaw = await readOptionalActivationSlotRaw(pubActFile, "activation_record_unreadable");
  const ppActRaw = await readOptionalActivationSlotRaw(ppActFile, "activation_record_unreadable");

  // Legacy installations without firstGrant stay safe: validate any present signed activation
  // records so tampered records fail closed, and never fabricate or trust writable receipt paths.
  if (!boot.backend.firstGrant) {
    if (pubActRaw !== null) {
      const env = JSON.parse(pubActRaw) as SignedRecord<unknown>;
      exact(object(env), ["schema", "keyId", "body", "signature"]);
      insist(pubActRaw === canonical(env) + "\n", "activation_record_invalid", 409);
      web2PublishingActivationBody(verifyRecord(env, boot.trust), plan);
    }
    if (ppActRaw !== null) {
      insist(expected.revision === 2 && boot.policy.privatePracticeTemplate, "activation_unexpected_practice", 409);
      const env = JSON.parse(ppActRaw) as SignedRecord<unknown>;
      exact(object(env), ["schema", "keyId", "body", "signature"]);
      insist(ppActRaw === canonical(env) + "\n", "activation_record_invalid", 409);
      web2PrivatePracticeActivationBody(verifyRecord(env, boot.trust), plan, boot.policy.privatePracticeTemplate);
    }
    return pending();
  }

  const fg = boot.backend.firstGrant;
  const ctx = await verifyPinnedGrantContext({
    stateDirectory: fg.stateDirectory,
    managedInputsFile: boot.backend.managedInputsFile,
    pinnedOrigin: fg.managedOrigin,
    credentialSha256: fg.credentialSha256,
    reviewedWindow: fg.publishingWindow,
    host: {
      bindingPolicy: boot.policy,
      managedInputsTrust: boot.backend.managedInputsTrust,
      policy: boot.hostedPolicy,
    },
    installation: { draft, transactionHash: reg.transactionHash, planDigest },
    now: () => expected.nowSeconds,
  });

  if (pubActRaw === null) {
    // No publishing activation yet: verify any partial first-grant files for integrity,
    // refuse orphaned applied/restart receipts without a signed activation, and stay pending.
    insist(
      !(await fileExists(pubAppliedFile)) && !(await fileExists(pubRestartFile)),
      "activation_slot_missing",
      409,
    );
    const savedOffer = await loadSavedOffer(ctx, { requireActiveTime: expected.nowSeconds });
    const consent = savedOffer && await loadSavedConsent(ctx, savedOffer);
    if (savedOffer) {
      const pinnedDelivery = await loadPinnedDelivery(ctx, { requireActiveTime: expected.nowSeconds, offer: savedOffer });
      if (pinnedDelivery) await loadSavedReceipt(ctx, pinnedDelivery);
    }
    // Before the first grant, a settled registration alone cannot tell us
    // whether the publisher still needs a transfer or a manual balance check.
    // The supervisor only reopens the Wizard for confirmation_required.
    if (core.stage === "pending_grant" && boot.hostedPolicy.publisherInitialWei !== "0" && !consent) {
      return pending("confirmation_required");
    }
    return pending();
  }

  // Publishing activation is signed on disk: authenticate envelope, body, timing, managed inputs,
  // signing journal attachment, first-grant state, and live read-attended receipt.
  let pubActEnvelope: SignedRecord<unknown>;
  try {
    pubActEnvelope = JSON.parse(pubActRaw) as SignedRecord<unknown>;
  } catch {
    throw new CommunityError("activation_record_invalid", 409);
  }
  exact(object(pubActEnvelope), ["schema", "keyId", "body", "signature"]);
  insist(pubActRaw === canonical(pubActEnvelope) + "\n", "activation_record_invalid", 409);
  const pubActBody = web2PublishingActivationBody(verifyRecord(pubActEnvelope, boot.trust), plan);
  const activationDigest = canonicalDigest(pubActBody);
  const grant = pubActBody.attachment.selection.grant;
  insist(
    pubActBody.managedProfileGeneration === 1 &&
      typeof pubActBody.managedProfileHash === "string" &&
      BYTES32_RE.test(pubActBody.managedProfileHash) &&
      grant.validFrom === fg.publishingWindow.validFrom &&
      grant.expiresAt === fg.publishingWindow.expiresAt &&
      grant.expiresAt - grant.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS,
    "activation_grant_mismatch",
    409,
  );
  insist(expected.nowSeconds >= grant.validFrom && expected.nowSeconds < grant.expiresAt, "grant_inactive", 409);

  // Verify durable first-grant offer, consent, delivery pin/packet/receiver, receipt.json,
  // installed managed-inputs.json, and cross-binding to the signed publishing activation.
  const { pinned, receipt } = await verifyInstalledReceiptAndActivation(ctx, {
    activationRecord: pubActEnvelope,
    hostTrust: boot.trust,
    plan,
  });

  // Independently run the real attended read-attended verification against managed-inputs.json,
  // .attended-request, and .attended-proof.
  const paths = statePaths(fg.stateDirectory);
  const liveReceipt = await attendedCommand(
    "read-attended",
    pinned.receiver,
    pinned.pin.handbackDigest,
    paths.packet,
    pinned.pin.sealDigest,
  );
  insist(
    canonical(liveReceipt) === canonical(receipt) &&
      BYTES32_RE.test(receipt.commitment) &&
      BYTES32_RE.test(receipt.handbackDigest) &&
      BYTES32_RE.test(receipt.sealDigest) &&
      BYTES32_RE.test(receipt.recordDigest) &&
      BYTES32_RE.test(receipt.credentialDigest),
    "activation_delivery_mismatch",
    409,
  );

  // Verify signing journal settlement matches this activation. If attachmentPending is still
  // true while the restart is in progress, stay pending; if missing/corrupt, fail closed.
  if (core.stage === "pending_grant") {
    throw new CommunityError("grant_installed_inputs_missing", 409);
  }
  insist(pubActBody.managedProfileHash === core.managedBody.managedProfileHash, "activation_profile_mismatch", 409);

  // Check restart intent before requiring applied receipt (a restart may be mid-flight).
  let practiceDigest: string | null = null;
  let ppActBody: ReturnType<typeof web2PrivatePracticeActivationBody> | null = null;

  if (expected.revision === 1) {
    insist(
      ppActRaw === null && !(await fileExists(ppRestartFile)) && !(await fileExists(ppAppliedFile)),
      "activation_unexpected_practice",
      409,
    );
  } else {
    if (ppActRaw === null) {
      insist(!(await fileExists(ppAppliedFile)) && !(await fileExists(ppRestartFile)), "activation_practice_slot_missing", 409);
      return pending();
    }
    let ppActEnvelope: SignedRecord<unknown>;
    try {
      ppActEnvelope = JSON.parse(ppActRaw) as SignedRecord<unknown>;
    } catch {
      throw new CommunityError("activation_practice_invalid", 409);
    }
    exact(object(ppActEnvelope), ["schema", "keyId", "body", "signature"]);
    insist(ppActRaw === canonical(ppActEnvelope) + "\n", "activation_practice_invalid", 409);
    ppActBody = web2PrivatePracticeActivationBody(
      verifyRecord(ppActEnvelope, boot.trust),
      plan,
      boot.policy.privatePracticeTemplate!,
    );
    insist(
      ppActBody.configurationRevision === 2 &&
        typeof ppActBody.danceOwnerContextExpiresAtSeconds === "number" &&
        ppActBody.danceOwnerContextExpiresAtSeconds > expected.nowSeconds,
      "activation_practice_inactive",
      409,
    );
    practiceDigest = canonicalDigest(ppActBody);
  }

  const pubRestarting = await verifyRestartIntentIfPresent(
    pubRestartFile,
    "pirate.web2-publishing-activation-restart/1",
    plan,
    planDigest,
    activationDigest,
    boot,
    { key: "privatePracticeActivationDigest", value: practiceDigest ?? undefined },
  );
  const ppRestarting =
    expected.revision === 2 && practiceDigest !== null
      ? await verifyRestartIntentIfPresent(
          ppRestartFile,
          "pirate.web2-private-practice-activation-restart/1",
          plan,
          planDigest,
          practiceDigest,
          boot,
          { key: "publishingActivationDigest", value: activationDigest },
        )
      : false;
  if (pubRestarting || ppRestarting) {
    return pending();
  }

  if (core.stage === "pending_attachment") {
    return pending();
  }

  insist(
    core.authority.pending === false &&
      pubActBody.attachmentDigest === core.attachment.digest &&
      canonical(pubActBody.attachment) === canonical(core.attachment),
    "activation_attachment_mismatch",
    409,
  );

  // Applied and health-verified receipt (written only after restart, upstream readiness,
  // public ingress, and loopback HTTPS /api/capabilities verification).
  if (!(await fileExists(pubAppliedFile))) {
    return pending();
  }
  const pubAppliedRaw = await readPrivateText(pubAppliedFile, RECORD_BOUND);
  let pubAppliedParsed: unknown;
  try {
    pubAppliedParsed = JSON.parse(pubAppliedRaw);
  } catch {
    throw new CommunityError("activation_applied_stale", 409);
  }
  const pubApplied = object(pubAppliedParsed);
  exact(pubApplied, [
    "schema",
    "planId",
    "planDigest",
    "activationDigest",
    "containers",
    ...(expected.revision === 2 ? ["privatePracticeActivationDigest"] : []),
  ]);
  validateAppliedContainers(pubApplied.containers, boot.policy, "activation_applied_stale");
  insist(
    pubAppliedRaw === canonical(pubApplied) + "\n" &&
      pubApplied.schema === "pirate.web2-publishing-activation-applied/1" &&
      pubApplied.planId === plan.planId &&
      pubApplied.planDigest === planDigest &&
      pubApplied.activationDigest === activationDigest &&
      (expected.revision === 1 || pubApplied.privatePracticeActivationDigest === practiceDigest),
    "activation_applied_stale",
    409,
  );

  if (expected.revision === 2) {
    const sidecarPath = join(boot.runtime.wizardDirectory, "web2-activation-sidecar.json");
    if (!(await fileExists(ppAppliedFile)) || !(await fileExists(sidecarPath))) {
      return pending();
    }
    const ppAppliedRaw = await readPrivateText(ppAppliedFile, RECORD_BOUND);
    const sidecarRaw = await readPrivateText(sidecarPath, RECORD_BOUND);
    let ppAppliedParsed: unknown;
    let sidecarParsed: unknown;
    try {
      ppAppliedParsed = JSON.parse(ppAppliedRaw);
      sidecarParsed = JSON.parse(sidecarRaw);
    } catch {
      throw new CommunityError("activation_practice_applied_invalid", 409);
    }
    const ppApplied = object(ppAppliedParsed);
    const sidecarRow = object(sidecarParsed);
    const { validFromSeconds, restartElapsedMs } = sidecarRow;
    const isPendingSidecar =
      sidecarRow.activationPending === true &&
      sidecarRow.live === false &&
      restartElapsedMs === null;
    insist(
      ppActBody !== null &&
        typeof validFromSeconds === "number" &&
        Number.isSafeInteger(validFromSeconds) &&
        validFromSeconds > 0 &&
        Boolean(ppActBody.danceVerdicts) &&
        (isPendingSidecar ||
          (typeof restartElapsedMs === "number" &&
            Number.isSafeInteger(restartElapsedMs) &&
            restartElapsedMs >= 0)),
      "activation_practice_applied_invalid",
      409,
    );
    const { sidecar } = await web2ActivationProposal(
      draft,
      {
        directoryAddress: draft.configuration.directory,
        communityId: ppActBody!.communityId,
        learningRecords: ppActBody!.learningRecords,
        danceVerdicts: ppActBody!.danceVerdicts!,
      },
      validFromSeconds as number,
    );
    insist(
      sidecar.configurationSha256 === ppActBody!.configurationSha256 &&
        sidecar.configurationUri === ppActBody!.configurationUri &&
        sidecar.expiresAtSeconds === ppActBody!.danceOwnerContextExpiresAtSeconds,
      "activation_practice_sidecar_mismatch",
      409,
    );
    exact(ppApplied, [
      "schema",
      "planId",
      "planDigest",
      "activationDigest",
      "configurationRevision",
      "activationTransactionHash",
      "learningRecords",
      "danceVerdicts",
      "danceOwnerContextExpiresAtSeconds",
      "restartElapsedMs",
      "publishingActivationDigest",
      "containers",
    ]);
    validateAppliedContainers(ppApplied.containers, boot.policy, "activation_practice_applied_invalid");
    insist(
      ppAppliedRaw === canonical(ppApplied) + "\n" &&
        ppApplied.schema === "pirate.web2-private-practice-activation-applied/1" &&
        ppApplied.planId === plan.planId &&
        ppApplied.planDigest === planDigest &&
        ppApplied.activationDigest === practiceDigest &&
        ppApplied.publishingActivationDigest === activationDigest &&
        ppApplied.configurationRevision === 2 &&
        ppApplied.activationTransactionHash === ppActBody!.activationTransactionHash &&
        ppApplied.learningRecords === ppActBody!.learningRecords &&
        ppApplied.danceVerdicts === ppActBody!.danceVerdicts &&
        ppApplied.danceOwnerContextExpiresAtSeconds === ppActBody!.danceOwnerContextExpiresAtSeconds &&
        typeof ppApplied.restartElapsedMs === "number" &&
        Number.isSafeInteger(ppApplied.restartElapsedMs) &&
        ppApplied.restartElapsedMs >= 0,
      "activation_practice_applied_invalid",
      409,
    );
    if (isPendingSidecar) {
      insist(
        sidecarRaw ===
          canonical({
            ...sidecar,
            transactionHash: ppActBody!.activationTransactionHash,
            confirmedOnChain: true,
            activationPending: true,
            live: false,
            restartElapsedMs: null,
          }) +
            "\n",
        "activation_practice_sidecar_mismatch",
        409,
      );
      return pending();
    }
    insist(
      sidecarRaw ===
        canonical({
          ...sidecar,
          transactionHash: ppActBody!.activationTransactionHash,
          confirmedOnChain: true,
          activationPending: false,
          live: true,
          restartElapsedMs,
        }) +
          "\n",
      "activation_practice_sidecar_mismatch",
      409,
    );
    insist(
      ppApplied.restartElapsedMs === restartElapsedMs,
      "activation_practice_applied_invalid",
      409,
    );
  }

  const attached = {
    activationDigest,
    handbackDigest: receipt.handbackDigest,
    sealDigest: receipt.sealDigest,
  };
  const proof: VerifiedSetupActivationProof = {
    installationId: boot.policy.installationId,
    origin: boot.policy.origin,
    communityId: expected.communityId,
    releaseSourceHead: boot.release.sourceHead,
    releaseArtifactDigest: boot.release.artifactDigest,
    publisher: boot.custodyBase.publisher,
    controller: expected.controller,
    commitment: expected.commitment,
    chainId: 6343,
    revision: expected.revision,
    planDigest,
    activationDigest,
    practiceDigest,
    grant: { validFrom: grant.validFrom, expiresAt: grant.expiresAt },
    delivery: {
      commitment: receipt.commitment,
      handbackDigest: receipt.handbackDigest,
      sealDigest: receipt.sealDigest,
      recordDigest: receipt.recordDigest,
      credentialDigest: receipt.credentialDigest,
    },
    attached,
    healthy: { ...attached },
    authority: core.authority,
  };
  return {
    schema: "pirate.web2-setup-activation/1",
    status: "confirmed",
    proof,
    paths: [paths.receiver, paths.packet],
  };
}
