import { CommunityError, bytes32, exact, insist, object } from "../packages/community/common.ts";
import { nativeCanonical, nativeDigest, verifyNativeRecord } from "../packages/community/native-business-binding.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeOriginal,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBody } from "../packages/community/web2-publishing-activation.ts";
import { rewardProgramScope, web2RewardProfile } from "../packages/rewards/validation.ts";
import type { SignedRecord, TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { songEngagementScope } from "./song-verification.ts";
import { RETURN_HOLD } from "./return-hold-file.ts";

export const discussionReturnFiles = [
  RETURN_HOLD, "web2-return.json",
] as const;

export const RESTORE_JOURNAL = "web2-restore-journal.json";
export const RESTORE_COMPLETED = "web2-restore-completed.json";

export const discussionBlockingRecovery = [
  ...discussionReturnFiles, RESTORE_JOURNAL,
] as const;

export const discussionRecovery = [
  ...discussionBlockingRecovery, RESTORE_COMPLETED,
] as const;

export const discussionUpgradeStaging = [
  "web2-upgrade-prior-ingress.caddyfile",
  "web2-upgrade-prior-admission.json", "web2-upgrade-prior-launch.json",
  "web2-upgrade-staged.json", "web2-upgrade-bound-runtime.json", "web2-upgrade-admission.json",
] as const;

export const discussionRenewalFiles = [
  "web2-renewal-cutover.json", "web2-renewal-promotion.json",
  "web2-publishing-activation-restart.json", "web2-private-practice-activation-restart.json",
] as const;

const preStopUpgradePhases = new Set(["starting_predecessor", "prepared", "staged", "stopping"]);
const postStopRollbackPhases = new Set([
  "stopped", "backing_up", "backed_up", "retiring_prior", "retired_prior", "committed", "creating", "created",
]);
const hex64 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// The signed request and the effective prize binding may become eligible at
// different boots. Neither supplies a transport or store authority.
export function discussionPolicy(profile: string, rewards?: string) {
  const row = object(JSON.parse(profile));
  exact(row, ["schema", "requested", "purpose", "communityId", "appId", "scope", "rewardsAppId", "rewardsScope"]);
  const communityId = bytes32(row.communityId), scope = songEngagementScope(communityId);
  const prize = rewards === undefined ? undefined : web2RewardProfile(rewards);
  insist(prize?.mode !== "simulated", "discussion_official_transport_required", 503);
  const separate = prize ? rewardProgramScope(prize.programId).externalNullifier : null;
  insist(row.schema === "pirate.song-engagement/1" && row.requested === true && row.purpose === "song-engagement" &&
    row.communityId === communityId && typeof row.appId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(row.appId) &&
    row.scope === scope && scope !== "0" && row.rewardsAppId === (prize?.veryAppId ?? null) &&
    row.rewardsScope === separate && separate !== scope, "discussion_policy_changed", 503);
  return { communityId, scope, appId: row.appId, purpose: "song-engagement" as const };
}

export function renewalCutoverPinFromBytes(raw: string): string {
  const row = object(JSON.parse(raw));
  const pin = row.archiveDigest;
  insist(hex64(pin), "verification_unavailable", 503);
  insist(raw === JSON.stringify({
    schema: "pirate.web2-renewal-cutover/1", archiveDigest: pin,
  }) + "\n", "verification_unavailable", 503);
  return pin;
}

export interface VerifiedRenewalPromotion {
  previousActivationDigest: string;
  activationDigest: string;
  privatePracticeActivationDigest?: string;
}

export interface RenewalExpectation {
  pin?: string;
  activationDigest: string;
  privatePracticeActivationDigest?: string;
  preRestart?: boolean;
}

export function mergeRenewalExpectation(
  prior: RenewalExpectation | undefined,
  next: RenewalExpectation,
): RenewalExpectation {
  insist(!prior || (prior.activationDigest === next.activationDigest &&
    prior.privatePracticeActivationDigest === next.privatePracticeActivationDigest &&
    (!prior.pin || !next.pin || prior.pin === next.pin)), "verification_unavailable", 503);
  const pin = next.pin ?? prior?.pin;
  return {
    activationDigest: next.activationDigest,
    ...(next.privatePracticeActivationDigest !== undefined
      ? { privatePracticeActivationDigest: next.privatePracticeActivationDigest }
      : {}),
    ...(pin ? { pin } : {}),
    ...(next.preRestart && !pin ? { preRestart: true } : {}),
  };
}

export async function verifyRenewalPromotion(
  raw: string,
  plan: Web2InstallPlan,
  trust: TrustAnchor,
): Promise<VerifiedRenewalPromotion> {
  insist(plan.enrollment.schema === "pirate.linux-web2-installation-authorization/1" &&
    !Object.hasOwn(plan, "publishingAttachmentDigest"), "verification_unavailable", 503);
  const record = object(JSON.parse(raw));
  exact(record, ["schema", "proposal", "previous", "successor"]);
  insist(record.schema === "pirate.web2-renewal-promotion/1", "verification_unavailable", 503);
  const previous = record.previous as SignedRecord<unknown>;
  const successor = record.successor as SignedRecord<unknown>;
  await verifyNativeRecord(previous, trust, 503);
  await verifyNativeRecord(successor, trust, 503);
  const prevBody = web2PublishingActivationBody(previous.body, plan);
  const nextBody = web2PublishingActivationBody(successor.body, plan);
  const proposal = object(record.proposal);
  const previousActivationDigest = nativeDigest(prevBody);
  const activationDigest = nativeDigest(nextBody);
  const practice = proposal.privatePracticeActivationDigest;
  insist(practice === undefined || hex64(practice), "verification_unavailable", 503);
  insist(proposal.planDigest === nativeDigest(plan) &&
    proposal.previousActivationDigest === previousActivationDigest &&
    nativeDigest(proposal.body) === activationDigest &&
    prevBody.attachmentDigest !== nextBody.attachmentDigest, "verification_unavailable", 503);
  return {
    previousActivationDigest,
    activationDigest,
    ...(practice !== undefined ? { privatePracticeActivationDigest: practice } : {}),
  };
}

export function verifyPublishingActivationApplied(
  raw: string,
  plan: Web2InstallPlan,
  expected: { activationDigest: string; privatePracticeActivationDigest?: string },
) {
  const row = object(JSON.parse(raw));
  insist(row.schema === "pirate.web2-publishing-activation-applied/1" &&
    row.planId === plan.planId &&
    row.planDigest === nativeDigest(plan) &&
    row.activationDigest === expected.activationDigest &&
    Array.isArray(row.containers) && row.containers.length > 0 &&
    (expected.privatePracticeActivationDigest === undefined
      ? !Object.hasOwn(row, "privatePracticeActivationDigest")
      : row.privatePracticeActivationDigest === expected.privatePracticeActivationDigest),
    "verification_unavailable", 503);
}

export function verifyPublishingRestartIntent(raw: string, plan: Web2InstallPlan) {
  const row = object(JSON.parse(raw));
  const activationDigest = row.activationDigest;
  const practice = row.privatePracticeActivationDigest;
  insist(hex64(activationDigest), "verification_unavailable", 503);
  insist(practice === undefined || hex64(practice), "verification_unavailable", 503);
  insist(plan.enrollment.schema === "pirate.linux-web2-installation-authorization/1" &&
    !Object.hasOwn(plan, "publishingAttachmentDigest") &&
    row.schema === "pirate.web2-publishing-activation-restart/1" &&
    row.planId === plan.planId &&
    row.planDigest === nativeDigest(plan) &&
    Array.isArray(row.containers) && row.containers.length > 0,
    "verification_unavailable", 503);
  return {
    activationDigest,
    ...(practice !== undefined ? { privatePracticeActivationDigest: practice } : {}),
  };
}

export function verifyBootActivationDigest(activationRaw: string, allowedDigests: string[]) {
  insist(activationRaw.length > 0, "verification_unavailable", 503);
  const signed = object(JSON.parse(activationRaw));
  exact(signed, ["schema", "keyId", "body", "signature"]);
  insist(allowedDigests.includes(nativeDigest(signed.body)), "verification_unavailable", 503);
}

export type UpgradeJournalKind = "startup" | "pre_stop" | "rollback_startup" | "invalid";

export function classifyUpgradeJournal(
  pending: Record<string, unknown>,
  scope: {
    installationId: string;
    durableScope: string;
    originalPlanDigest: string;
    originalNativeDigest: string;
    generation: number;
    upgradeDigest?: string;
    releaseSha256?: string;
  },
): UpgradeJournalKind {
  if (pending.schema !== "pirate.web2-state-preserving-upgrade-journal/1" ||
      pending.installationId !== scope.installationId ||
      pending.durableScope !== scope.durableScope ||
      pending.originalPlanDigest !== scope.originalPlanDigest ||
      pending.originalNativeDigest !== scope.originalNativeDigest) {
    return "invalid";
  }
  const phase = pending.phase;
  if (scope.generation > 1 &&
      (phase === "starting" || phase === "completed") &&
      pending.previousGeneration === scope.generation - 1 &&
      pending.targetGeneration === scope.generation &&
      typeof scope.upgradeDigest === "string" &&
      pending.upgradeDigest === scope.upgradeDigest &&
      (scope.releaseSha256 === undefined || pending.targetReleaseSha256 === scope.releaseSha256) &&
      !Object.hasOwn(pending, "rollbackFromPhase") &&
      !Object.hasOwn(pending, "rollbackEffectsApplied") &&
      !Object.hasOwn(pending, "rollbackContainers")) {
    return "startup";
  }
  if (pending.previousGeneration !== scope.generation ||
      pending.targetGeneration !== scope.generation + 1 ||
      (scope.releaseSha256 !== undefined && pending.previousReleaseSha256 !== scope.releaseSha256)) {
    return "invalid";
  }
  const noPostStopFields = !Object.hasOwn(pending, "backupManifestPath") &&
    !Object.hasOwn(pending, "backupManifestSha256") &&
    !Object.hasOwn(pending, "rollbackContainers");
  if (typeof phase === "string" && preStopUpgradePhases.has(phase) &&
      noPostStopFields &&
      !Object.hasOwn(pending, "rollbackFromPhase") &&
      !Object.hasOwn(pending, "rollbackEffectsApplied")) {
    return "pre_stop";
  }
  if (phase === "rolling_back" && typeof pending.rollbackFromPhase === "string") {
    if (preStopUpgradePhases.has(pending.rollbackFromPhase) &&
        typeof pending.rollbackEffectsApplied === "boolean" &&
        noPostStopFields) {
      return "pre_stop";
    }
    if (postStopRollbackPhases.has(pending.rollbackFromPhase) &&
        pending.rollbackEffectsApplied === true) {
      return "rollback_startup";
    }
  }
  return "invalid";
}

export function verifyPrivatePracticeRestartIntent(raw: string, plan: Web2InstallPlan) {
  const row = object(JSON.parse(raw));
  const activationDigest = row.activationDigest;
  const publishing = row.publishingActivationDigest;
  insist(hex64(activationDigest), "verification_unavailable", 503);
  insist(publishing === undefined || hex64(publishing), "verification_unavailable", 503);
  insist(
    row.schema === "pirate.web2-private-practice-activation-restart/1" &&
      row.planId === plan.planId &&
      row.planDigest === nativeDigest(plan) &&
      Array.isArray(row.containers) &&
      row.containers.length > 0 &&
      row.containers.every((item: unknown) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
        const entry = item as Record<string, unknown>;
        return typeof entry.key === "string" && entry.key.length > 0 &&
          typeof entry.id === "string" && entry.id.length > 0 &&
          typeof entry.running === "boolean" &&
          typeof entry.startedAt === "string";
      }),
    "verification_unavailable",
    503,
  );
  return {
    activationDigest,
    ...(publishing !== undefined ? { publishingActivationDigest: publishing } : {}),
  };
}

export interface VerifiedUnopenedRestoreReceipt {
  restoreId: string;
  installationId: string;
  durableScope: string;
  originalDigest: string;
  restoredGeneration: number;
  targetGeneration: number;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  upgradeDigest: string;
  restoredLaunchDigest: string;
  backupManifestPath: string;
  backupManifestSha256: string;
  preservedSuccessorDir: string;
  preservedSuccessorManifestSha256: string;
  preUpgradeObjectsVerified: number;
  postUpgradeAddedObjects: unknown[];
  failedUpgrade: Web2NativeUpgrade;
  predecessorDigest?: string;
  restoredReceiptDigest?: string;
}

export interface VerifiedUnopenedRestoreJournal {
  restoreId: string;
  phase: "starting_predecessor" | "verifying_predecessor" | "completed";
  installationId: string;
  durableScope: string;
  originalDigest: string;
  restoredGeneration: number;
  targetGeneration: number;
  priorPolicyDigest: string;
  successorPolicyDigest: string;
  upgradeDigest: string;
  backupManifestPath: string;
  backupManifestSha256: string;
  preservedSuccessorDir: string;
  preservedSuccessorManifestSha256: string;
  predecessorDigest?: string;
}

export interface UnopenedRestoreReceiptExpectation {
  installationId: string;
  durableScope: string;
  original?: Web2NativeOriginal;
  originalDigest: string;
  originalPlanDigest: string;
  generation: number;
  launchDigest: string;
  currentReceipt?: Record<string, unknown>;
  currentUpgradeDigest?: string;
  rollbackPredecessorDigest?: string;
  loadPredecessor?: (digest: string) => Promise<string | null>;
  code?: string;
  status?: number;
}

export interface StartupPriorRestoreExpectation {
  installationId: string;
  durableScope: string;
  original?: Web2NativeOriginal;
  originalDigest: string;
  originalPlanDigest: string;
  originalReleaseDigest: string;
  trust: TrustAnchor;
  generation: number;
  activeJournalSuccessorPolicyDigest?: string;
  previousUpgradeDigest?: string;
  activePredecessorDigest?: unknown;
  loadPredecessor?: (digest: string) => Promise<string | null>;
  code?: string;
  status?: number;
}

const restoreStartupPhases = new Set(["starting_predecessor", "verifying_predecessor", "completed"]);

function parsePlainJsonObject(raw: string, code: string, status: number): Record<string, unknown> {
  try {
    return object(JSON.parse(raw));
  } catch {
    throw new CommunityError(code, status);
  }
}

function requirePlainObject(value: unknown, code: string, status: number): Record<string, unknown> {
  try {
    return object(value);
  } catch {
    throw new CommunityError(code, status);
  }
}

function stripActivationPin(receipt: Record<string, unknown>): Record<string, unknown> {
  const { activationPin: _pin, ...rest } = receipt;
  return rest;
}

function stripSuccessorContainers(pin: Record<string, unknown>): Record<string, unknown> {
  const { successorContainers: _containers, ...rest } = pin;
  return rest;
}

function validNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validContainerInstances(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    const keys = Object.keys(entry).sort();
    if (keys.length !== 3 || keys[0] !== "id" || keys[1] !== "key" || keys[2] !== "startedAt") return false;
    const row = entry as Record<string, unknown>;
    return typeof row.key === "string" && row.key.length > 0 &&
      typeof row.id === "string" && row.id.length > 0 &&
      typeof row.startedAt === "string" && row.startedAt.length > 0;
  });
}

function verifyRecoveredReceiptEquivalence(
  saved: Record<string, unknown>,
  currentReceipt: Record<string, unknown>,
  code: string,
  status: number,
) {
  const savedReceipt = requirePlainObject(saved.receipt, code, status);
  if (nativeDigest(savedReceipt) === nativeDigest(currentReceipt)) return;
  insist(
    nativeDigest(stripActivationPin(savedReceipt)) === nativeDigest(stripActivationPin(currentReceipt)),
    code,
    status,
  );
  // Only independently pinned activation container recreation (matching recoveredActivationPin)
  // may alter activationPin between the archived predecessor receipt and the current receipt.
  const activePin = requirePlainObject(saved.activationPin, code, status);
  const currentPin = requirePlainObject(currentReceipt.activationPin, code, status);
  const priorPin = savedReceipt.activationPin !== undefined
    ? requirePlainObject(savedReceipt.activationPin, code, status)
    : undefined;
  const unchanged = priorPin !== undefined &&
    priorPin.publishingActivationDigest === activePin.publishingActivationDigest &&
    priorPin.privatePracticeActivationDigest === activePin.privatePracticeActivationDigest &&
    priorPin.restartElapsedMs === activePin.restartElapsedMs;
  const basePin = unchanged ? priorPin : activePin;
  insist(
    hex64(basePin.publishingActivationDigest) &&
      // restartElapsedMs belongs to private practice. A publishing-only pin never has it.
      (basePin.privatePracticeActivationDigest === undefined
        ? basePin.restartElapsedMs === undefined
        : hex64(basePin.privatePracticeActivationDigest) && validNonNegativeInt(basePin.restartElapsedMs)) &&
      validContainerInstances(basePin.priorContainers) &&
      validContainerInstances(currentPin.successorContainers) &&
      nativeDigest(stripSuccessorContainers(currentPin)) === nativeDigest(stripSuccessorContainers(basePin)),
    code,
    status,
  );
}

async function verifyNativeOriginalChecked(
  original: Web2NativeOriginal | undefined,
  expected: { installationId: string; durableScope: string; originalDigest: string; originalPlanDigest: string },
  code: string,
  status: number,
): Promise<Web2NativeOriginal> {
  insist(original !== undefined, code, status);
  let verified: Web2NativeOriginal;
  try {
    verified = await web2NativeOriginal(nativeCanonical(original));
  } catch {
    throw new CommunityError(code, status);
  }
  insist(
    nativeDigest(verified) === expected.originalDigest &&
      verified.record.body.installationId === expected.installationId &&
      verified.durableScope === expected.durableScope &&
      nativeDigest(verified.record.body) === expected.originalPlanDigest,
    code,
    status,
  );
  return verified;
}

async function verifyNativeUpgradeChecked(
  upgrade: unknown,
  verifiedOriginal: Web2NativeOriginal,
  code: string,
  status: number,
): Promise<{ original: Web2NativeOriginal; upgrade: Web2NativeUpgrade; originalDigest: string; upgradeDigest: string }> {
  try {
    return await web2NativeUpgrade(nativeCanonical(requirePlainObject(upgrade, code, status)), nativeCanonical(verifiedOriginal));
  } catch {
    throw new CommunityError(code, status);
  }
}

async function verifyPriorLaunchRecord(
  priorLaunchRaw: string,
  expectedGeneration: number,
  trust: TrustAnchor,
  installationId: string,
  durableScope: string,
  code: string,
  status: number,
): Promise<{ priorLaunch: Record<string, unknown>; priorLaunchDigest: string }> {
  const priorLaunch = parsePlainJsonObject(priorLaunchRaw, code, status);
  const expectedKeys = [
    "applicationRelease",
    "currentAdmissionFile",
    "maintenanceDirectory",
    "minimumGeneration",
    "privateRuntimeDirectory",
    "release",
    "schema",
    "trust",
    ...(expectedGeneration > 1 ? ["upgradeDigest"] : []),
  ];
  try {
    exact(priorLaunch, expectedKeys);
  } catch {
    throw new CommunityError(code, status);
  }
  insist(
    priorLaunch.schema === "pirate.linux-web2-launch/1" &&
      priorLaunch.minimumGeneration === expectedGeneration &&
      nativeDigest(priorLaunch.trust) === nativeDigest(trust) &&
      typeof priorLaunch.currentAdmissionFile === "string" && priorLaunch.currentAdmissionFile.startsWith("/") &&
      typeof priorLaunch.privateRuntimeDirectory === "string" && priorLaunch.privateRuntimeDirectory.startsWith("/") &&
      typeof priorLaunch.maintenanceDirectory === "string" && priorLaunch.maintenanceDirectory.startsWith("/"),
    code,
    status,
  );
  const signedRelease = requirePlainObject(priorLaunch.release, code, status) as unknown as SignedRecord<unknown>;
  const signedAppRelease = requirePlainObject(priorLaunch.applicationRelease, code, status) as unknown as SignedRecord<unknown>;
  try {
    await verifyNativeRecord(signedRelease, trust, status);
    await verifyNativeRecord(signedAppRelease, trust, status);
  } catch {
    throw new CommunityError(code, status);
  }
  const releaseBody = requirePlainObject(signedRelease.body, code, status);
  const releaseGraph = requirePlainObject(releaseBody.graph, code, status);
  insist(
    releaseBody.schema === "pirate.complete-linux-web2-release/1" &&
      releaseGraph.installationId === installationId &&
      releaseGraph.durableScope === durableScope &&
      Array.isArray(releaseGraph.applicationBindings),
    code,
    status,
  );
  let expectedAppBody: Web2NativeOriginal["release"]["body"];
  try {
    expectedAppBody = web2ApplicationReleaseBody(
      releaseBody as unknown as Pick<FullRelease, "schema" | "artifactDigest" | "sourceDigest" | "graph">,
    );
  } catch {
    throw new CommunityError(code, status);
  }
  insist(
    nativeDigest(expectedAppBody) === nativeDigest(requirePlainObject(signedAppRelease.body, code, status)),
    code,
    status,
  );
  return { priorLaunch, priorLaunchDigest: nativeDigest(priorLaunch) };
}

export async function verifyUnopenedRestoreReceipt(
  raw: string,
  expected: UnopenedRestoreReceiptExpectation,
): Promise<VerifiedUnopenedRestoreReceipt> {
  const code = expected.code ?? "verification_unavailable";
  const status = expected.status ?? 503;
  const verifiedOriginal = await verifyNativeOriginalChecked(expected.original, expected, code, status);
  const row = parsePlainJsonObject(raw, code, status);
  const queueState = requirePlainObject(row.queueState, code, status);

  const restoreId = row.restoreId;
  const priorPolicyDigest = row.priorPolicyDigest;
  const successorPolicyDigest = row.successorPolicyDigest;
  const upgradeDigest = row.upgradeDigest;
  const restoredLaunchDigest = row.restoredLaunchDigest;
  const backupManifestPath = row.backupManifestPath;
  const backupManifestSha256 = row.backupManifestSha256;
  const preservedSuccessorDir = row.preservedSuccessorDir;
  const preservedSuccessorManifestSha256 = row.preservedSuccessorManifestSha256;
  const preUpgradeObjectsVerified = row.preUpgradeObjectsVerified;
  const postUpgradeAddedObjects = row.postUpgradeAddedObjects;

  insist(typeof restoreId === "string" && restoreId.length > 0, code, status);
  insist(hex64(priorPolicyDigest), code, status);
  insist(hex64(successorPolicyDigest), code, status);
  insist(hex64(upgradeDigest), code, status);
  insist(hex64(restoredLaunchDigest), code, status);
  insist(typeof backupManifestPath === "string" && backupManifestPath.startsWith("/"), code, status);
  insist(hex64(backupManifestSha256), code, status);
  insist(typeof preservedSuccessorDir === "string" && preservedSuccessorDir.startsWith("/"), code, status);
  insist(hex64(preservedSuccessorManifestSha256), code, status);
  insist(validNonNegativeInt(preUpgradeObjectsVerified), code, status);
  insist(Array.isArray(postUpgradeAddedObjects), code, status);

  insist(
    row.schema === "pirate.web2-pre-migration-restore-completed/1" &&
      row.successorNeverOpened === true &&
      typeof row.restoredAt === "string" && row.restoredAt.length > 0 &&
      typeof row.rewoundDatabaseNote === "string" && row.rewoundDatabaseNote.length > 0 &&
      row.installationId === expected.installationId &&
      row.durableScope === expected.durableScope &&
      row.originalDigest === expected.originalDigest &&
      Number.isSafeInteger(expected.generation) && expected.generation >= 1 &&
      row.restoredGeneration === expected.generation &&
      row.targetGeneration === expected.generation + 1 &&
      hex64(expected.launchDigest) &&
      restoredLaunchDigest === expected.launchDigest &&
      row.postUpgradeObjectsRetainedOnDisk === true &&
      validNonNegativeInt(queueState.sqliteFilesChecked) &&
      validNonNegativeInt(queueState.pendingMessages) &&
      validNonNegativeInt(queueState.deadMessages) &&
      validNonNegativeInt(queueState.pendingAlarms),
    code,
    status,
  );

  const verifiedFailed = await verifyNativeUpgradeChecked(row.failedUpgrade, verifiedOriginal, code, status);
  insist(
    verifiedFailed.originalDigest === expected.originalDigest &&
      verifiedFailed.upgradeDigest === upgradeDigest &&
      verifiedFailed.upgrade.previousGeneration === expected.generation &&
      verifiedFailed.upgrade.record.body.generation === expected.generation + 1,
    code,
    status,
  );

  if (expected.generation === 1) {
    insist(
      !Object.hasOwn(row, "predecessorDigest") &&
        !Object.hasOwn(row, "restoredReceiptDigest") &&
        !Object.hasOwn(verifiedFailed.upgrade, "previousUpgradeDigest") &&
        verifiedFailed.upgrade.previousPlanDigest === expected.originalPlanDigest,
      code,
      status,
    );
    return {
      restoreId,
      installationId: expected.installationId,
      durableScope: expected.durableScope,
      originalDigest: expected.originalDigest,
      restoredGeneration: 1,
      targetGeneration: 2,
      priorPolicyDigest,
      successorPolicyDigest,
      upgradeDigest,
      restoredLaunchDigest,
      backupManifestPath,
      backupManifestSha256,
      preservedSuccessorDir,
      preservedSuccessorManifestSha256,
      preUpgradeObjectsVerified,
      postUpgradeAddedObjects,
      failedUpgrade: verifiedFailed.upgrade,
    };
  }

  const currentReceipt = expected.currentReceipt;
  const currentUpgradeDigest = expected.currentUpgradeDigest;
  const loadPredecessor = expected.loadPredecessor;
  const predecessorDigest = row.predecessorDigest;
  const restoredReceiptDigest = row.restoredReceiptDigest;

  insist(currentReceipt !== undefined, code, status);
  insist(hex64(currentUpgradeDigest), code, status);
  insist(typeof loadPredecessor === "function", code, status);
  insist(hex64(predecessorDigest), code, status);
  insist(hex64(restoredReceiptDigest), code, status);
  insist(
    upgradeDigest !== currentUpgradeDigest &&
      verifiedFailed.upgrade.previousUpgradeDigest === currentUpgradeDigest &&
      currentReceipt.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      currentReceipt.generation === expected.generation &&
      currentReceipt.previousGeneration === expected.generation - 1 &&
      currentReceipt.installationId === expected.installationId &&
      currentReceipt.durableScope === expected.durableScope &&
      currentReceipt.originalDigest === expected.originalDigest &&
      currentReceipt.originalPlanDigest === expected.originalPlanDigest &&
      currentReceipt.upgradeDigest === currentUpgradeDigest &&
      hex64(currentReceipt.successorPolicyDigest) &&
      priorPolicyDigest === currentReceipt.successorPolicyDigest,
    code,
    status,
  );

  const rawPredecessor = await loadPredecessor(predecessorDigest);
  insist(rawPredecessor !== null, code, status);
  const saved = parsePlainJsonObject(rawPredecessor, code, status);
  const savedReceipt = requirePlainObject(saved.receipt, code, status);
  const verifiedSaved = await verifyNativeUpgradeChecked(saved.upgrade, verifiedOriginal, code, status);
  insist(
    nativeDigest(saved) === predecessorDigest &&
      saved.launchDigest === expected.launchDigest &&
      saved.successorPolicyDigest === successorPolicyDigest &&
      savedReceipt.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
      savedReceipt.generation === expected.generation &&
      savedReceipt.previousGeneration === expected.generation - 1 &&
      savedReceipt.installationId === expected.installationId &&
      savedReceipt.durableScope === expected.durableScope &&
      savedReceipt.originalDigest === expected.originalDigest &&
      savedReceipt.originalPlanDigest === expected.originalPlanDigest &&
      savedReceipt.upgradeDigest === currentUpgradeDigest &&
      savedReceipt.successorPolicyDigest === priorPolicyDigest &&
      verifiedSaved.upgradeDigest === currentUpgradeDigest &&
      verifiedFailed.upgrade.previousPlanDigest === nativeDigest(verifiedSaved.upgrade.record.body) &&
      verifiedFailed.upgrade.previousReleaseSha256 === verifiedSaved.upgrade.releaseSha256,
    code,
    status,
  );
  verifyRecoveredReceiptEquivalence(saved, currentReceipt, code, status);

  if (restoredReceiptDigest !== nativeDigest(currentReceipt)) {
    const rollbackPredDigest = expected.rollbackPredecessorDigest;
    insist(hex64(rollbackPredDigest), code, status);
    const rawRollbackPred = await loadPredecessor(rollbackPredDigest);
    insist(rawRollbackPred !== null, code, status);
    const rollbackSaved = parsePlainJsonObject(rawRollbackPred, code, status);
    const rollbackSavedReceipt = requirePlainObject(rollbackSaved.receipt, code, status);
    insist(
      nativeDigest(rollbackSaved) === rollbackPredDigest &&
        rollbackSaved.launchDigest === expected.launchDigest &&
        restoredReceiptDigest === nativeDigest(rollbackSavedReceipt),
      code,
      status,
    );
    verifyRecoveredReceiptEquivalence(rollbackSaved, currentReceipt, code, status);
  }

  return {
    restoreId,
    installationId: expected.installationId,
    durableScope: expected.durableScope,
    originalDigest: expected.originalDigest,
    restoredGeneration: expected.generation,
    targetGeneration: expected.generation + 1,
    priorPolicyDigest,
    successorPolicyDigest,
    upgradeDigest,
    restoredLaunchDigest,
    backupManifestPath,
    backupManifestSha256,
    preservedSuccessorDir,
    preservedSuccessorManifestSha256,
    preUpgradeObjectsVerified,
    postUpgradeAddedObjects,
    failedUpgrade: verifiedFailed.upgrade,
    predecessorDigest,
    restoredReceiptDigest,
  };
}

export async function verifyStartupPriorRestoreReceipt(
  raw: string,
  priorLaunchRaw: string,
  expected: StartupPriorRestoreExpectation,
): Promise<VerifiedUnopenedRestoreReceipt> {
  const code = expected.code ?? "verification_unavailable";
  const status = expected.status ?? 503;
  insist(Number.isSafeInteger(expected.generation) && expected.generation > 1, code, status);
  const verifiedOriginal = await verifyNativeOriginalChecked(expected.original, expected, code, status);
  insist(nativeDigest(verifiedOriginal.trust) === nativeDigest(expected.trust), code, status);
  const { priorLaunch, priorLaunchDigest } = await verifyPriorLaunchRecord(
    priorLaunchRaw,
    expected.generation - 1,
    expected.trust,
    expected.installationId,
    expected.durableScope,
    code,
    status,
  );
  if (expected.generation === 2) {
    insist(
      !Object.hasOwn(priorLaunch, "upgradeDigest") &&
        hex64(expected.originalReleaseDigest) &&
        nativeDigest(verifiedOriginal.release) === expected.originalReleaseDigest &&
        nativeDigest(priorLaunch.applicationRelease) === expected.originalReleaseDigest,
      code,
      status,
    );
    return verifyUnopenedRestoreReceipt(raw, {
      installationId: expected.installationId,
      durableScope: expected.durableScope,
      original: verifiedOriginal,
      originalDigest: expected.originalDigest,
      originalPlanDigest: expected.originalPlanDigest,
      generation: 1,
      launchDigest: priorLaunchDigest,
      code,
      status,
    });
  }
  const activePredDigest = expected.activePredecessorDigest;
  const previousUpgradeDigest = expected.previousUpgradeDigest;
  const activeJournalSuccessorPolicyDigest = expected.activeJournalSuccessorPolicyDigest;
  const loadPredecessor = expected.loadPredecessor;
  insist(hex64(activePredDigest), code, status);
  insist(hex64(previousUpgradeDigest), code, status);
  insist(hex64(activeJournalSuccessorPolicyDigest), code, status);
  insist(typeof loadPredecessor === "function", code, status);
  const activePredRaw = await loadPredecessor(activePredDigest);
  insist(activePredRaw !== null, code, status);
  const activePred = parsePlainJsonObject(activePredRaw, code, status);
  const priorReceipt = requirePlainObject(activePred.receipt, code, status);
  const verifiedPrior = await verifyNativeUpgradeChecked(activePred.upgrade, verifiedOriginal, code, status);
  insist(
    nativeDigest(activePred) === activePredDigest &&
      activePred.launchDigest === priorLaunchDigest &&
      activePred.successorPolicyDigest === activeJournalSuccessorPolicyDigest &&
      verifiedPrior.upgradeDigest === previousUpgradeDigest &&
      priorReceipt.upgradeDigest === previousUpgradeDigest &&
      priorLaunch.upgradeDigest === previousUpgradeDigest &&
      nativeDigest(priorLaunch.applicationRelease) === nativeDigest(verifiedPrior.upgrade.release),
    code,
    status,
  );
  return verifyUnopenedRestoreReceipt(raw, {
    installationId: expected.installationId,
    durableScope: expected.durableScope,
    original: verifiedOriginal,
    originalDigest: expected.originalDigest,
    originalPlanDigest: expected.originalPlanDigest,
    generation: expected.generation - 1,
    launchDigest: priorLaunchDigest,
    currentReceipt: priorReceipt,
    currentUpgradeDigest: previousUpgradeDigest,
    loadPredecessor,
    code,
    status,
  });
}

export async function verifyUnopenedRestoreJournal(
  raw: string,
  upgradeJournalRaw: string | null,
  restoreCompletedRaw: string | null,
  expected: UnopenedRestoreReceiptExpectation,
): Promise<VerifiedUnopenedRestoreJournal> {
  const code = expected.code ?? "verification_unavailable";
  const status = expected.status ?? 503;
  const verifiedOriginal = await verifyNativeOriginalChecked(expected.original, expected, code, status);
  const row = parsePlainJsonObject(raw, code, status);

  const restoreId = row.restoreId;
  const phase = row.phase;
  const priorPolicyDigest = row.priorPolicyDigest;
  const successorPolicyDigest = row.successorPolicyDigest;
  const upgradeDigest = row.upgradeDigest;
  const backupManifestPath = row.backupManifestPath;
  const backupManifestSha256 = row.backupManifestSha256;
  const preservedSuccessorDir = row.preservedSuccessorDir;
  const preservedSuccessorManifestSha256 = row.preservedSuccessorManifestSha256;

  insist(typeof restoreId === "string" && restoreId.length > 0, code, status);
  insist(typeof phase === "string" && restoreStartupPhases.has(phase), code, status);
  insist(hex64(priorPolicyDigest), code, status);
  insist(hex64(successorPolicyDigest), code, status);
  insist(hex64(upgradeDigest), code, status);
  insist(typeof backupManifestPath === "string" && backupManifestPath.startsWith("/"), code, status);
  insist(hex64(backupManifestSha256), code, status);
  insist(typeof preservedSuccessorDir === "string" && preservedSuccessorDir.startsWith("/"), code, status);
  insist(hex64(preservedSuccessorManifestSha256), code, status);

  insist(
    row.schema === "pirate.web2-pre-migration-restore-journal/1" &&
      row.successorNeverOpened === true &&
      row.installationId === expected.installationId &&
      row.durableScope === expected.durableScope &&
      row.originalDigest === expected.originalDigest &&
      Number.isSafeInteger(expected.generation) && expected.generation >= 1 &&
      row.restoredGeneration === expected.generation &&
      row.targetGeneration === expected.generation + 1,
    code,
    status,
  );

  let predecessorDigest: string | undefined;
  if (expected.generation === 1) {
    insist(!Object.hasOwn(row, "predecessorDigest"), code, status);
  } else {
    const currentReceipt = expected.currentReceipt;
    const currentUpgradeDigest = expected.currentUpgradeDigest;
    const loadPredecessor = expected.loadPredecessor;
    const rowPredecessorDigest = row.predecessorDigest;
    insist(hex64(rowPredecessorDigest), code, status);
    insist(
      currentReceipt !== undefined &&
        hex64(currentUpgradeDigest) &&
        typeof loadPredecessor === "function" &&
        upgradeDigest !== currentUpgradeDigest &&
        currentReceipt.schema === "pirate.web2-state-preserving-upgrade-completed/1" &&
        currentReceipt.generation === expected.generation &&
        currentReceipt.previousGeneration === expected.generation - 1 &&
        currentReceipt.installationId === expected.installationId &&
        currentReceipt.durableScope === expected.durableScope &&
        currentReceipt.originalDigest === expected.originalDigest &&
        currentReceipt.originalPlanDigest === expected.originalPlanDigest &&
        currentReceipt.upgradeDigest === currentUpgradeDigest &&
        currentReceipt.successorPolicyDigest === priorPolicyDigest,
      code,
      status,
    );
    predecessorDigest = rowPredecessorDigest;
    const rawPredecessor = await loadPredecessor(predecessorDigest);
    insist(rawPredecessor !== null, code, status);
    const saved = parsePlainJsonObject(rawPredecessor, code, status);
    const savedReceipt = requirePlainObject(saved.receipt, code, status);
    const verifiedSaved = await verifyNativeUpgradeChecked(saved.upgrade, verifiedOriginal, code, status);
    insist(
      nativeDigest(saved) === predecessorDigest &&
        saved.launchDigest === expected.launchDigest &&
        saved.successorPolicyDigest === successorPolicyDigest &&
        savedReceipt.upgradeDigest === currentUpgradeDigest &&
        savedReceipt.successorPolicyDigest === priorPolicyDigest &&
        verifiedSaved.upgradeDigest === currentUpgradeDigest,
      code,
      status,
    );
    verifyRecoveredReceiptEquivalence(saved, currentReceipt, code, status);
  }

  if (upgradeJournalRaw !== null) {
    const uj = parsePlainJsonObject(upgradeJournalRaw, code, status);
    insist(
      uj.schema === "pirate.web2-state-preserving-upgrade-journal/1" &&
        (uj.phase === "starting" || uj.phase === "completed") &&
        uj.installationId === expected.installationId &&
        uj.durableScope === expected.durableScope &&
        uj.originalPlanDigest === expected.originalPlanDigest &&
        uj.originalNativeDigest === expected.originalDigest &&
        uj.previousGeneration === expected.generation &&
        uj.targetGeneration === expected.generation + 1 &&
        uj.priorPolicyDigest === priorPolicyDigest &&
        uj.successorPolicyDigest === successorPolicyDigest &&
        uj.upgradeDigest === upgradeDigest &&
        uj.backupManifestPath === backupManifestPath &&
        uj.backupManifestSha256 === backupManifestSha256 &&
        (expected.generation === 1
          ? !Object.hasOwn(uj, "predecessorDigest")
          : uj.predecessorDigest === predecessorDigest) &&
        !Object.hasOwn(uj, "rollbackFromPhase") &&
        !Object.hasOwn(uj, "rollbackEffectsApplied") &&
        !Object.hasOwn(uj, "rollbackContainers"),
      code,
      status,
    );
  } else {
    insist(phase === "completed" && restoreCompletedRaw !== null, code, status);
    const verifiedCompleted = await verifyUnopenedRestoreReceipt(restoreCompletedRaw, expected);
    insist(
      verifiedCompleted.restoreId === restoreId &&
        verifiedCompleted.priorPolicyDigest === priorPolicyDigest &&
        verifiedCompleted.successorPolicyDigest === successorPolicyDigest &&
        verifiedCompleted.upgradeDigest === upgradeDigest &&
        verifiedCompleted.backupManifestPath === backupManifestPath &&
        verifiedCompleted.backupManifestSha256 === backupManifestSha256 &&
        verifiedCompleted.preservedSuccessorDir === preservedSuccessorDir &&
        verifiedCompleted.preservedSuccessorManifestSha256 === preservedSuccessorManifestSha256 &&
        verifiedCompleted.predecessorDigest === predecessorDigest,
      code,
      status,
    );
  }

  return {
    restoreId,
    phase: phase as VerifiedUnopenedRestoreJournal["phase"],
    installationId: expected.installationId,
    durableScope: expected.durableScope,
    originalDigest: expected.originalDigest,
    restoredGeneration: expected.generation,
    targetGeneration: expected.generation + 1,
    priorPolicyDigest,
    successorPolicyDigest,
    upgradeDigest,
    backupManifestPath,
    backupManifestSha256,
    preservedSuccessorDir,
    preservedSuccessorManifestSha256,
    ...(predecessorDigest !== undefined ? { predecessorDigest } : {}),
  };
}
