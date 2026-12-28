import { bytes32, exact, insist, object } from "../packages/community/common.ts";
import { nativeDigest, verifyNativeRecord } from "../packages/community/native-business-binding.ts";
import { web2PublishingActivationBody } from "../packages/community/web2-publishing-activation.ts";
import { rewardProgramScope, web2RewardProfile } from "../packages/rewards/validation.ts";
import type { SignedRecord, TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { songEngagementScope } from "./song-verification.ts";
import { RETURN_HOLD } from "./return-hold-file.ts";

export const discussionReturnFiles = [
  RETURN_HOLD, "web2-return.json",
] as const;

export const discussionRecovery = [
  ...discussionReturnFiles, "web2-restore-journal.json", "web2-restore-completed.json",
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
