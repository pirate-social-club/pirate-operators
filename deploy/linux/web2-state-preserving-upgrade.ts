/** Offline same-installation Linux Web2 state-preserving upgrade (generation N -> N+1).
 * Preserves immutable web2-original.json, native_application_original(singleton=1),
 * durable data roots, publishing activation, account/session, profile, post and media
 * across interrupted upgrades, lost Docker replies, retries, and clean restarts. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Hex } from "viem";
import { canonical, CommunityError, insist } from "../../packages/community/common.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import type { Web2InstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import type { LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import { hash, privateDirectory, syncDirectory, type OperationLease } from "./backend-state.ts";
import { pinOriginalFence } from "./final-fence-unlink.ts";
import type { NativeGraph } from "./full-native-config.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  verifyInstalledRelease,
  verifyWeb2BootstrapRelease,
  type FullRelease,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
import {
  CONTAINER_START_BUDGET_MS,
  CONTAINER_STOP_BUDGET_MS,
  createLocalController,
} from "./local-target-controller.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import type { Web2SchemaPlan } from "./web2-initialization.ts";
import { checkRegisteredInstallApproval } from "./web2-installation-reselection.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import {
  authenticateWeb2Enrollment,
  ownWeb2ChainAuthority,
  type Web2ChainAuthority,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import {
  optionalWeb2Record,
  retainWeb2Record,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";

export type Web2UpgradePhase =
  | "prepared"
  | "staged"
  | "stopping"
  | "stopped"
  | "retiring_prior"
  | "retired_prior"
  | "committed"
  | "creating"
  | "created"
  | "starting"
  | "completed";

export interface Web2UpgradeJournal {
  schema: "pirate.web2-state-preserving-upgrade-journal/1";
  phase: Web2UpgradePhase;
  installationId: string;
  durableScope: string;
  originalPlanDigest: string;
  originalNativeDigest: string;
  previousGeneration: number;
  targetGeneration: number;
  previousReleaseSha256: string;
  targetReleaseSha256: string;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  successorBootstrapDigest: string;
  controllerApprovalDigest: string;
  targetDigest: string;
  upgradeDigest?: string;
}

interface StagedWeb2UpgradeArtifacts {
  schema: "pirate.web2-staged-upgrade-artifacts/1";
  originalNative: Web2NativeOriginal;
  upgrade: Web2NativeUpgrade;
  release: SignedRecord<FullRelease>;
  applicationRelease: Web2NativeOriginal["release"];
  admission: SignedRecord<Web2HostAdmission>;
  plan: SignedRecord<Web2InstallPlan>;
}

interface MigrationPlanFile {
  schema: "pirate.linux-migration-plan/1";
  qualificationOnly: true;
  releaseSha256: string;
  migrations: Array<{ name: string; sha256: string }>;
  web2Schema: Web2SchemaPlan;
}

export interface Web2StatePreservingUpgradeInputs {
  lease: OperationLease;
  trust: TrustAnchor;
  chain: Web2ChainAuthority;
  now: () => number;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  successorBootstrap: SignedRecord<Web2BootstrapRelease>;
  successorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  controllerApproval: Web2InstallationPlanCommitment;
  signRelease(body: FullRelease): Promise<SignedRecord<FullRelease>>;
  signApplicationRelease(
    body: Web2NativeOriginal["release"]["body"],
  ): Promise<Web2NativeOriginal["release"]>;
  signAdmission(
    body: Web2HostAdmission,
  ): Promise<SignedRecord<Web2HostAdmission>>;
  signProfile(
    body: Web2InstallPlan,
    generation: number,
    registrationWitness?: Hex,
  ): Promise<SignedRecord<Web2InstallPlan>>;
  /** Optional read-only populated-state lineage check executed before any writer stop. */
  verifyPopulatedStateBeforeStop?(context: {
    originalPlan: Web2InstallPlan;
    previousGeneration: number;
    targetGeneration: number;
  }): Promise<void>;
  /** Optional post-start verification (e.g. cold initialize + application readback). */
  verifyAfterStart?(context: {
    original: Web2NativeOriginal;
    upgrade: Web2NativeUpgrade;
    release: SignedRecord<FullRelease>;
    admission: SignedRecord<Web2HostAdmission>;
  }): Promise<void>;
}

export interface Web2StatePreservingUpgradeOutcome {
  installationId: string;
  previousGeneration: number;
  generation: number;
  originalDigest: string;
  upgradeDigest: string;
  previousReleaseSha256: string;
  releaseSha256: string;
}

const PHASE_ORDER: Record<Web2UpgradePhase, number> = {
  prepared: 0,
  staged: 1,
  stopping: 2,
  stopped: 3,
  retiring_prior: 4,
  retired_prior: 5,
  committed: 6,
  creating: 7,
  created: 8,
  starting: 9,
  completed: 10,
};

async function writeAtomicPrivateJson(path: string, value: unknown) {
  await privateDirectory(dirname(path));
  const temporary = path + ".tmp-" + randomBytes(12).toString("hex");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}

function validateMirrorsBinding(graph: Omit<NativeGraph, "directoryRuntimeBinding">) {
  const mirrorBindings = graph.applicationBindings.filter(
    (b) => b.name === "COMMUNITY_MIRRORS_JSON",
  );
  if (!mirrorBindings.length) return;
  insist(mirrorBindings.length === 1 && typeof mirrorBindings[0]!.text === "string", "invalid_community_mirrors", 400);
  let parsed: unknown;
  try {
    parsed = JSON.parse(mirrorBindings[0]!.text);
  } catch {
    throw new CommunityError("invalid_community_mirrors", 400);
  }
  if (!Array.isArray(parsed) || parsed.length > 16)
    throw new CommunityError("invalid_community_mirrors", 400);
  const cids = parsed.map((entry) => {
    if (typeof entry !== "string" || !entry || entry.startsWith("ipfs://"))
      throw new CommunityError("invalid_community_mirrors", 400);
    try {
      return ipfsUri("ipfs://" + entry).slice(7);
    } catch {
      throw new CommunityError("invalid_community_mirrors", 400);
    }
  });
  if (new Set(cids).size !== cids.length)
    throw new CommunityError("invalid_community_mirrors", 400);
}

async function readVerifiedMigrationPlan(
  path: string,
  expectedSha256?: string,
): Promise<MigrationPlanFile> {
  assert((await realpath(path)) === path, "web2_upgrade_migration_plan_symlink_refused");
  const bytes = await readFile(path);
  assert(bytes.length <= 16 * 1024 ** 2, "web2_upgrade_migration_plan_too_large");
  if (expectedSha256 !== undefined)
    assert.equal(hash(bytes), expectedSha256, "web2_upgrade_migration_plan_digest_changed");
  const plan = JSON.parse(bytes.toString("utf8")) as MigrationPlanFile;
  insist(
    plan?.schema === "pirate.linux-migration-plan/1" &&
      plan.qualificationOnly === true &&
      typeof plan.releaseSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(plan.releaseSha256) &&
      Array.isArray(plan.migrations) &&
      plan.migrations.length > 0 &&
      plan.web2Schema?.schema === "pirate.linux-web2-schema/1",
    "web2_upgrade_migration_plan_invalid",
    409,
  );
  return plan;
}

async function releaseMaintenanceGuard(maintenanceDirectory: string, signal: AbortSignal) {
  const guardPath = join(maintenanceDirectory, "maintenance-guard.json");
  let fence: Awaited<ReturnType<typeof pinOriginalFence>>;
  try {
    fence = await pinOriginalFence(guardPath, 65536);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    await fence.issueUnlink(signal);
    await fence.syncParent();
  } finally {
    await fence.close();
  }
}

function validatePolicyContinuity(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
  bootstrap: Web2BootstrapRelease,
  installationId: string,
) {
  insist(
    prior.schema === "pirate.web2-runtime-binding-policy/1" &&
      successor.schema === "pirate.web2-runtime-binding-policy/1" &&
      prior.installationId === installationId &&
      successor.installationId === installationId &&
      successor.target.installationId === installationId &&
      successor.graph.installationId === installationId &&
      successor.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      successor.bootstrapSourceDigest === bootstrap.sourceDigest &&
      successor.graph.releaseRoot === bootstrap.root &&
      successor.graph.stateRoots.configuration === successor.bindingDirectory,
    "web2_upgrade_policy_invalid",
    409,
  );
  insist(
    Number.isSafeInteger(prior.generation) &&
      prior.generation > 0 &&
      Number.isSafeInteger(successor.generation) &&
      successor.generation > prior.generation,
    "web2_upgrade_generation_not_increasing",
    409,
  );
  insist(
    successor.origin === prior.origin &&
      successor.hostFingerprint === prior.hostFingerprint &&
      successor.graph.durableScope === prior.graph.durableScope &&
      successor.bindingDirectory === prior.bindingDirectory &&
      successor.currentAdmissionFile === prior.currentAdmissionFile &&
      successor.nativeRuntimeDirectory === prior.nativeRuntimeDirectory &&
      successor.target.daemonId === prior.target.daemonId &&
      successor.target.stateRoot === prior.target.stateRoot &&
      successor.target.maintenanceDirectory === prior.target.maintenanceDirectory &&
      successor.target.resourceDirectory === prior.target.resourceDirectory,
    "web2_upgrade_installation_identity_changed",
    409,
  );
  // All persistent state roots MUST remain identical (in-place state preservation).
  for (const role of ["configuration", "database", "objects", "jobs", "scheduler", "readiness"]) {
    insist(
      typeof prior.graph.stateRoots[role] === "string" &&
        successor.graph.stateRoots[role] === prior.graph.stateRoots[role],
      "web2_upgrade_state_root_changed",
      409,
    );
  }
  const ownerBindingNames = [
    "COMMUNITY_NAME",
    "PLAN_ID",
    "OWNER_GRANT_JSON",
    "OWNER_AUTHORIZATION_JSON",
    "WEB2_PUBLISHING_ATTACHMENT_SHA256",
    "WEB2_PUBLISHING_ATTACHMENT_JSON",
    "WEB2_PUBLISHING_SELECTION_SHA256",
    "OWNER_GRANT_ADMISSION_REFERENCE",
    "NATIVE_APPLICATION_ORIGINAL_JSON",
    "NATIVE_APPLICATION_UPGRADE_JSON",
    "NATIVE_READBACK_KEY",
  ];
  insist(
    !successor.graph.applicationBindings.some((b) => ownerBindingNames.includes(b.name)),
    "web2_upgrade_reserved_binding_refused",
    409,
  );
  validateMirrorsBinding(successor.graph);
}

function buildPlanSummary(plan: Web2InstallPlan): LinuxWeb2PlanSummary {
  return {
    planId: plan.planId,
    planDigest: canonicalDigest(plan),
    installationId: plan.installationId,
    binding: {
      generation: plan.generation,
      planId: plan.planId,
      durableScope: plan.durableScope,
      releaseArtifactDigest: plan.releaseArtifactDigest as Hex,
      releaseSourceDigest: plan.releaseSourceDigest as Hex,
      targetDigest: plan.targetDigest,
      hostFingerprint: plan.hostFingerprint,
    },
    summary: {
      name: plan.draft.name,
      origin: plan.draft.origin,
      communityId: plan.draft.enrollment.communityId,
      controller: plan.draft.configuration.controller,
      publisher: plan.draft.configuration.publisher,
      registrationTransaction:
        plan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
          ? plan.enrollment.transactionHash
          : null,
      verifiedListing: false,
      namesEnabled: false,
      learningEnabled: false,
      danceEnabled: false,
    },
  };
}

/** Execute a crash-safe, state-preserving same-installation Linux Web2 upgrade.
 * Refuses invalid authority, foreign trust, schema drift, or conflicting retries
 * before stopping any running writer. Reconciles lost stop, rm, and create replies
 * idempotently through web2-upgrade-journal.json. */
export async function executeWeb2StatePreservingUpgrade(
  inputs: Web2StatePreservingUpgradeInputs,
  signal?: AbortSignal,
): Promise<Web2StatePreservingUpgradeOutcome> {
  const { lease, now, signRelease, signApplicationRelease, signAdmission, signProfile } = inputs;
  const captured = structuredClone({
    trust: inputs.trust,
    priorPolicy: inputs.priorPolicy,
    successorBootstrap: inputs.successorBootstrap,
    successorPolicy: inputs.successorPolicy,
    controllerApproval: inputs.controllerApproval,
  });
  const chain = ownWeb2ChainAuthority(inputs.chain);

  const checkLive = async () => {
    assert(!signal?.aborted, "web2_upgrade_cancelled");
    await lease.assertHeld();
    const t = now();
    assert(
      Number.isSafeInteger(t) &&
        successorPolicy.issuedAt <= t &&
        t < successorPolicy.expiresAt,
      "web2_upgrade_policy_expired",
    );
  };

  // --- Stage 0: Read-only preflight, artifact & authority verification (ZERO stops!) ---
  await lease.assertHeld();
  const priorPolicy = verifyRecord(captured.priorPolicy, captured.trust);
  const successorPolicy = verifyRecord(captured.successorPolicy, captured.trust);
  const bootstrap = await verifyWeb2BootstrapRelease(
    captured.successorBootstrap,
    captured.trust,
  );
  validatePolicyContinuity(priorPolicy, successorPolicy, bootstrap, lease.installationId);
  await checkLive();

  const ingress = publicIngressFrom(successorPolicy.ingress);
  assert(ingress.origin === successorPolicy.origin, "web2_upgrade_origin_mismatch");
  const targetDigest = web2TargetDigest(
    successorPolicy.target,
    ingress,
    successorPolicy.nativeRuntimeDirectory,
  );

  const planDirectory = successorPolicy.bindingDirectory;
  const originalPath = join(planDirectory, "web2-original.json");
  const originalNativePath = join(planDirectory, "web2-original-native.json");
  const launchPath = join(planDirectory, "web2-launch.json");
  const upgradePath = join(planDirectory, "web2-upgrade.json");
  const stagedPath = join(planDirectory, "web2-upgrade-staged.json");
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const completedPath = join(planDirectory, "web2-upgrade-completed.json");
  const activationFile = join(
    dirname(successorPolicy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );

  // Read immutable GEN-1 original plan and verify against trust anchor.
  const signedOriginalPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
  const originalPlan = verifyRecord(signedOriginalPlan, captured.trust);
  insist(
    originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
      originalPlan.installationId === lease.installationId &&
      originalPlan.durableScope === successorPolicy.graph.durableScope &&
      originalPlan.hostFingerprint === successorPolicy.hostFingerprint &&
      originalPlan.draft.origin === successorPolicy.origin,
    "web2_upgrade_original_plan_changed",
    409,
  );

  // Verify existing publishing activation (if present) stays valid against immutable original.
  let hasPublishingActivation = false;
  try {
    const rawActivation = await readPrivateText(activationFile);
    if (rawActivation.length > 0) {
      web2PublishingActivationBody(
        verifyRecord(JSON.parse(rawActivation) as SignedRecord<unknown>, captured.trust),
        originalPlan,
      );
      hasPublishingActivation = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // Reconstruct or read the exact immutable GEN-1 Web2NativeOriginal (never altered!).
  let originalNative = await optionalWeb2Record<Web2NativeOriginal>(originalNativePath);
  const priorUpgrade = await optionalWeb2Record<Web2NativeUpgrade>(upgradePath);
  if (!originalNative) {
    const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(launchPath, 16 * 1024 ** 2);
    insist(
      existingLaunch.upgradeDigest === undefined,
      "web2_upgrade_original_native_missing",
      409,
    );
    originalNative = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: existingLaunch.applicationRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
  }
  await web2NativeOriginal(nativeCanonical(originalNative));
  const originalNativeDigest = nativeDigest(originalNative);

  // Verify previous generation continuity (either gen 1 original or an existing committed upgrade).
  let previousPlanDigest: string;
  let previousUpgradeDigest: string | undefined;
  if (priorPolicy.generation === originalPlan.generation) {
    previousPlanDigest = nativeDigest(originalPlan);
  } else {
    insist(priorUpgrade !== null, "web2_upgrade_prior_record_missing", 409);
    const verifiedPrior = await web2NativeUpgrade(
      nativeCanonical(priorUpgrade),
      nativeCanonical(originalNative),
    );
    insist(
      verifiedPrior.upgrade.record.body.generation === priorPolicy.generation,
      "web2_upgrade_prior_generation_mismatch",
      409,
    );
    previousPlanDigest = nativeDigest(verifiedPrior.upgrade.record.body);
    previousUpgradeDigest = verifiedPrior.upgradeDigest;
  }

  // Verify exact migration & Web2 schema overlay equality before stopping anything.
  const priorMigrationPlan = await readVerifiedMigrationPlan(priorPolicy.graph.migrationPlanFile);
  const successorMigrationPlan = await readVerifiedMigrationPlan(
    successorPolicy.graph.migrationPlanFile,
    bootstrap.files["migration-plan.json"],
  );
  insist(
    canonical(priorMigrationPlan.migrations.map(({ name, sha256 }) => ({ name, sha256 }))) ===
      canonical(successorMigrationPlan.migrations.map(({ name, sha256 }) => ({ name, sha256 }))) &&
      canonical(priorMigrationPlan.web2Schema) === canonical(successorMigrationPlan.web2Schema),
    "web2_upgrade_schema_drift_refused",
    409,
  );

  // Re-authenticate on-chain registration at fresh safe block and verify controller approval.
  const freshEvidence = await authenticateWeb2Enrollment(chain, originalPlan.draft);
  if (originalPlan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1") {
    insist(
      freshEvidence.transactionHash === originalPlan.enrollment.transactionHash &&
        freshEvidence.registrationBlock === originalPlan.enrollment.registrationBlock &&
        freshEvidence.registrationBlockHash === originalPlan.enrollment.registrationBlockHash &&
        freshEvidence.configurationRevision === originalPlan.enrollment.configurationRevision &&
        freshEvidence.configurationSha256 === originalPlan.enrollment.configurationSha256,
      "web2_upgrade_registration_lineage_changed",
      409,
    );
  }

  const successorPlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: originalPlan.planId,
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    generation: successorPolicy.generation,
    draft: originalPlan.draft,
    releaseArtifactDigest: bootstrap.artifactDigest,
    releaseSourceDigest: bootstrap.sourceDigest,
    ...(originalPlan.publishingAttachmentDigest
      ? { publishingAttachmentDigest: originalPlan.publishingAttachmentDigest }
      : {}),
    targetDigest,
    hostFingerprint: successorPolicy.hostFingerprint,
    enrollment: freshEvidence,
    registrationAuthority: originalPlan.registrationAuthority,
  };
  await checkRegisteredInstallApproval(
    chain,
    originalPlan.draft,
    buildPlanSummary(successorPlanBody),
    captured.controllerApproval,
    freshEvidence,
  );

  // Build expected journal identity and check against any existing in-progress journal.
  const baseJournal: Omit<Web2UpgradeJournal, "phase" | "upgradeDigest"> = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    installationId: lease.installationId,
    durableScope: successorPolicy.graph.durableScope,
    originalPlanDigest: canonicalDigest(originalPlan),
    originalNativeDigest,
    previousGeneration: priorPolicy.generation,
    targetGeneration: successorPolicy.generation,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    targetReleaseSha256: successorMigrationPlan.releaseSha256,
    priorPolicyDigest: canonicalDigest(captured.priorPolicy),
    successorPolicyDigest: canonicalDigest(captured.successorPolicy),
    successorBootstrapDigest: canonicalDigest(captured.successorBootstrap),
    controllerApprovalDigest: canonicalDigest(captured.controllerApproval),
    targetDigest,
  };

  let journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  if (journal) {
    const { phase: _p, upgradeDigest: _u, ...savedBase } = journal;
    insist(
      canonical(savedBase) === canonical(baseJournal) &&
        Object.hasOwn(PHASE_ORDER, journal.phase),
      "web2_upgrade_journal_conflict",
      409,
    );
  } else {
    // Run host fingerprint check and optional populated-state lineage gate before creating journal or stopping!
    const preflightController = await createLocalController(priorPolicy.target, lease);
    try {
      const host = await preflightController.inspectHost(
        signal ?? AbortSignal.timeout(45_000),
      );
      assert(
        host.supported && host.fingerprint === successorPolicy.hostFingerprint,
        "web2_upgrade_host_changed",
      );
    } finally {
      await preflightController.dispose();
    }
    await inputs.verifyPopulatedStateBeforeStop?.({
      originalPlan,
      previousGeneration: priorPolicy.generation,
      targetGeneration: successorPolicy.generation,
    });
    journal = { ...baseJournal, phase: "prepared" };
    await writeAtomicPrivateJson(journalPath, journal);
    await lease.record("web2-upgrade-prepared", journal);
  }

  const advance = async (phase: Web2UpgradePhase, upgradeDigest?: string) => {
    journal = {
      ...journal!,
      phase,
      ...(upgradeDigest ? { upgradeDigest } : {}),
    };
    await writeAtomicPrivateJson(journalPath, journal);
  };

  const buildGraph = (): NativeGraph => ({
    ...structuredClone(successorPolicy.graph),
    directoryRuntimeBinding: JSON.stringify(originalPlan.draft.deployment),
    applicationBindings: [
      ...structuredClone(successorPolicy.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: originalPlan.draft.name },
      { name: "PLAN_ID", text: originalPlan.draft.deployment.planId },
      ...(hasPublishingActivation
        ? [{ name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile }]
        : []),
    ],
  });

  // --- Stage 1: Sign & stage successor artifacts (before touching running container!) ---
  let staged = await optionalWeb2Record<StagedWeb2UpgradeArtifacts>(stagedPath);
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.staged || !staged) {
    await checkLive();
    const graph = buildGraph();
    const releaseBody: FullRelease = {
      ...structuredClone(bootstrap),
      schema: "pirate.complete-linux-web2-release/1",
      graph,
      requiredRoles: graph.requiredRoles,
    };
    const admissionBody: Web2HostAdmission = {
      schema: "pirate.linux-web2-host-admission/1",
      installationId: lease.installationId,
      directoryInstallationId: originalPlan.draft.enrollment.installationId,
      communityId: originalPlan.draft.enrollment.communityId,
      generation: successorPolicy.generation,
      issuedAt: now(),
      expiresAt: successorPolicy.expiresAt,
      hostFingerprint: successorPolicy.hostFingerprint,
      releaseArtifactDigest: bootstrap.artifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(originalPlan.draft),
      revokedPlanIds: [],
    };
    const [signedRelease, signedAppRelease, signedAdmission, signedPlan] =
      await Promise.all([
        signRelease(structuredClone(releaseBody)),
        signApplicationRelease(web2ApplicationReleaseBody(releaseBody)),
        signAdmission(structuredClone(admissionBody)),
        signProfile(structuredClone(successorPlanBody), successorPlanBody.generation),
      ]);
    assert(
      canonicalDigest(verifyRecord(signedRelease, captured.trust)) ===
        canonicalDigest(releaseBody) &&
        canonicalDigest(verifyRecord(signedAppRelease, captured.trust)) ===
          canonicalDigest(web2ApplicationReleaseBody(releaseBody)) &&
        canonicalDigest(verifyRecord(signedAdmission, captured.trust)) ===
          canonicalDigest(admissionBody) &&
        canonicalDigest(verifyRecord(signedPlan, captured.trust)) ===
          canonicalDigest(successorPlanBody),
      "web2_upgrade_signer_changed_body",
    );
    await verifyInstalledRelease(signedRelease, captured.trust);

    const upgradeRecord: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1",
      originalDigest: originalNativeDigest,
      previousGeneration: priorPolicy.generation,
      previousPlanDigest,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      ...(previousUpgradeDigest ? { previousUpgradeDigest } : {}),
      releaseSha256: successorMigrationPlan.releaseSha256,
      record: signedPlan,
      release: signedAppRelease,
      trust: captured.trust,
      durableScope: successorPolicy.graph.durableScope,
    };
    const verifiedUpgrade = await web2NativeUpgrade(
      nativeCanonical(upgradeRecord),
      nativeCanonical(originalNative),
    );
    staged = {
      schema: "pirate.web2-staged-upgrade-artifacts/1",
      originalNative,
      upgrade: upgradeRecord,
      release: signedRelease,
      applicationRelease: signedAppRelease,
      admission: signedAdmission,
      plan: signedPlan,
    };
    await writeAtomicPrivateJson(stagedPath, staged);
    await advance("staged", verifiedUpgrade.upgradeDigest);
    await lease.record("web2-upgrade-staged", {
      upgradeDigest: verifiedUpgrade.upgradeDigest,
      generation: successorPolicy.generation,
    });
  } else {
    // Re-verify staged artifacts before proceeding on retry.
    const verifiedStaged = await web2NativeUpgrade(
      nativeCanonical(staged.upgrade),
      nativeCanonical(staged.originalNative),
    );
    insist(
      verifiedStaged.originalDigest === originalNativeDigest &&
        (!journal.upgradeDigest || verifiedStaged.upgradeDigest === journal.upgradeDigest),
      "web2_upgrade_staged_artifacts_changed",
      409,
    );
    await verifyInstalledRelease(staged.release, captured.trust);
  }

  const upgradeDigest = nativeDigest(staged.upgrade);

  // --- Stage 2: Whole-writer stop barrier (maintenance guard + 2 consecutive clean scans) ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.stopped) {
    await checkLive();
    if (journal.phase !== "stopping") await advance("stopping", upgradeDigest);
    const priorController = await createLocalController(priorPolicy.target, lease);
    try {
      await priorController.stop(
        signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS * 2),
        checkLive,
      );
    } finally {
      await priorController.dispose();
    }
    await advance("stopped", upgradeDigest);
  }

  // --- Stage 3: Retire stopped prior container (durable state roots remain untouched!) ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.retired_prior) {
    await checkLive();
    if (journal.phase !== "retiring_prior")
      await advance("retiring_prior", upgradeDigest);
    const priorController = await createLocalController(priorPolicy.target, lease);
    try {
      await priorController.retireStopped(
        signal ?? AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
        checkLive,
      );
    } finally {
      await priorController.dispose();
    }
    await advance("retired_prior", upgradeDigest);
  }

  // --- Stage 4: Atomically commit gen N+1 host control files while maintenance guard is held ---
  if (PHASE_ORDER[journal.phase] < PHASE_ORDER.committed) {
    await checkLive();
    // Retain immutable GEN-1 Web2NativeOriginal (never overwrites with different bytes).
    await retainWeb2Record(planDirectory, "web2-original-native", staged.originalNative);
    // Verify immutable web2-original.json is still untouched.
    const recheckedOriginal = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath);
    assert(
      canonicalDigest(recheckedOriginal) === canonicalDigest(signedOriginalPlan),
      "original_install_record_changed",
    );
    // Re-verify publishing activation if present.
    if (hasPublishingActivation) {
      const rawActivation = await readPrivateText(activationFile);
      web2PublishingActivationBody(
        verifyRecord(JSON.parse(rawActivation) as SignedRecord<unknown>, captured.trust),
        originalPlan,
      );
    }
    await writeAtomicPrivateJson(upgradePath, staged.upgrade);
    await writeAtomicPrivateJson(successorPolicy.currentAdmissionFile, staged.admission);
    const launchConfig: Web2LaunchConfiguration = {
      schema: "pirate.linux-web2-launch/1",
      release: staged.release,
      applicationRelease: staged.applicationRelease,
      trust: captured.trust,
      currentAdmissionFile: successorPolicy.currentAdmissionFile,
      minimumGeneration: successorPolicy.generation,
      privateRuntimeDirectory: successorPolicy.nativeRuntimeDirectory,
      maintenanceDirectory: successorPolicy.target.maintenanceDirectory,
      upgradeDigest,
    };
    await writeAtomicPrivateJson(launchPath, launchConfig);
    await advance("committed", upgradeDigest);
    await lease.record("web2-upgrade-committed", {
      installationId: lease.installationId,
      generation: successorPolicy.generation,
      upgradeDigest,
    });
  }

  // --- Stage 5: Release maintenance guard, create (or reconcile) & start gen N+1 container ---
  const successorController = await createLocalController(successorPolicy.target, lease);
  try {
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.created) {
      await checkLive();
      await releaseMaintenanceGuard(
        successorPolicy.target.maintenanceDirectory,
        signal ?? AbortSignal.timeout(15_000),
      );
      if (journal.phase !== "creating") await advance("creating", upgradeDigest);
      await successorController.reconcileCreatedForUpgrade(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
      );
      await advance("created", upgradeDigest);
    }
    if (PHASE_ORDER[journal.phase] < PHASE_ORDER.completed) {
      await checkLive();
      await releaseMaintenanceGuard(
        successorPolicy.target.maintenanceDirectory,
        signal ?? AbortSignal.timeout(15_000),
      );
      if (journal.phase !== "starting") await advance("starting", upgradeDigest);
      await successorController.start(
        signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
        checkLive,
      );
      await inputs.verifyAfterStart?.({
        original: staged.originalNative,
        upgrade: staged.upgrade,
        release: staged.release,
        admission: staged.admission,
      });
      await advance("completed", upgradeDigest);
      const outcome: Web2StatePreservingUpgradeOutcome = {
        installationId: lease.installationId,
        previousGeneration: priorPolicy.generation,
        generation: successorPolicy.generation,
        originalDigest: originalNativeDigest,
        upgradeDigest,
        previousReleaseSha256: priorMigrationPlan.releaseSha256,
        releaseSha256: successorMigrationPlan.releaseSha256,
      };
      await writeAtomicPrivateJson(completedPath, {
        schema: "pirate.web2-state-preserving-upgrade-completed/1",
        ...outcome,
      });
      await rm(stagedPath, { force: true });
      await rm(journalPath, { force: true });
      await syncDirectory(planDirectory);
      await lease.record("web2-state-preserving-upgrade-completed", outcome);
      return outcome;
    }
  } finally {
    await successorController.dispose();
  }

  return {
    installationId: lease.installationId,
    previousGeneration: priorPolicy.generation,
    generation: successorPolicy.generation,
    originalDigest: originalNativeDigest,
    upgradeDigest,
    previousReleaseSha256: priorMigrationPlan.releaseSha256,
    releaseSha256: successorMigrationPlan.releaseSha256,
  };
}

/** Roll back an interrupted upgrade ONLY while the prior container and host
 * control files are completely intact (before prior container retirement). */
export async function rollbackStoppedWeb2Upgrade(
  inputs: Pick<
    Web2StatePreservingUpgradeInputs,
    "lease" | "trust" | "priorPolicy" | "now"
  >,
  signal?: AbortSignal,
) {
  const { lease, now } = inputs;
  await lease.assertHeld();
  const priorPolicy = verifyRecord(inputs.priorPolicy, inputs.trust);
  const planDirectory = priorPolicy.bindingDirectory;
  const journalPath = join(planDirectory, "web2-upgrade-journal.json");
  const stagedPath = join(planDirectory, "web2-upgrade-staged.json");
  const journal = await optionalWeb2Record<Web2UpgradeJournal>(journalPath);
  insist(journal !== null, "web2_upgrade_journal_missing", 409);
  insist(
    PHASE_ORDER[journal.phase] <= PHASE_ORDER.stopped,
    "web2_upgrade_rollback_past_point_of_no_return",
    409,
  );

  const checkCurrent = async () => {
    assert(!signal?.aborted, "web2_upgrade_rollback_cancelled");
    await lease.assertHeld();
    assert(Number.isSafeInteger(now()), "web2_upgrade_clock_invalid");
  };

  await releaseMaintenanceGuard(
    priorPolicy.target.maintenanceDirectory,
    signal ?? AbortSignal.timeout(15_000),
  );
  await rm(stagedPath, { force: true });
  await rm(journalPath, { force: true });
  await syncDirectory(planDirectory);

  const priorController = await createLocalController(priorPolicy.target, lease);
  try {
    await priorController.start(
      signal ?? AbortSignal.timeout(CONTAINER_START_BUDGET_MS * 2),
      checkCurrent,
    );
  } finally {
    await priorController.dispose();
  }
  await lease.record("web2-upgrade-rolled-back", {
    installationId: lease.installationId,
    restoredGeneration: priorPolicy.generation,
    abortedTargetGeneration: journal.targetGeneration,
  });
}
