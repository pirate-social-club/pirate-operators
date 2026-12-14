import { CommunityError, insist } from "../../../packages/community/common.ts";
import type { LinuxWeb2Observation } from "../../../packages/community-setup/linux-web2-profile.ts";
import {
  approvalRenewable,
  registrationOf,
  registrationUnconfirmed,
} from "./web2-enrollment.ts";
import type { Journal, Phase } from "./web2-journal.ts";

/**
 * Plain-typed onboarding recovery transitions over the existing durable
 * `Journal`. Keeps durability in `web2-journal.ts` while centralizing recovery
 * state derivation, fail-closed fences, and post-observation transitions for
 * installation, expired approvals, registration, and lost replies.
 */
export type Web2RecoveryState =
  | "empty"
  | "prepare_uncertain"
  | "approval_required"
  | "approval_expired"
  | "install_prepare_uncertain"
  | "install_ready"
  | "install_uncertain"
  | "registration_ambiguous"
  | "registration_dispatched"
  | "registration_reverted"
  | "registration_pending"
  | "registered_running"
  | "registered_stopped";

export type Web2RecoveryMode =
  | "normal"
  | "reconcile_install"
  | "reconcile_registration"
  | "renew_approval";

export interface Web2RecoverySnapshot {
  readonly state: Web2RecoveryState;
  readonly recoveryMode: Web2RecoveryMode;
  readonly allowedRecoveryActions: readonly string[];
}

export const INSTALL_UNCERTAIN_ACTIONS = [
  "install",
  "installation-status",
  "installation-observe",
] as const;

export const REGISTRATION_AMBIGUOUS_ACTIONS = [
  "registration-status",
  "reconcile",
  "installation-status",
  "installation-observe",
  "redeem",
] as const;

export function canRedisplaySavedInstallPlan(
  journal: Readonly<Journal>,
  action: string,
): boolean {
  return (
    action === "installation-prepare" &&
    journal.installPlan !== null &&
    journal.pending !== "installation-prepare"
  );
}

export function deriveWeb2RecoveryState(
  journal: Readonly<Journal>,
  nowSeconds: number,
  approvalExpiredFlag: boolean,
): Web2RecoverySnapshot {
  const reg = registrationOf(journal);
  if (journal.pending === "install") {
    return {
      state: "install_uncertain",
      recoveryMode: "reconcile_install",
      allowedRecoveryActions: journal.installPlan
        ? [...INSTALL_UNCERTAIN_ACTIONS, "installation-prepare"]
        : INSTALL_UNCERTAIN_ACTIONS,
    };
  }
  if (registrationUnconfirmed(journal)) {
    return {
      state: "registration_ambiguous",
      recoveryMode: "reconcile_registration",
      allowedRecoveryActions: REGISTRATION_AMBIGUOUS_ACTIONS,
    };
  }
  if (reg?.state === "consumed") {
    return {
      state:
        journal.observation?.state === "running"
          ? "registered_running"
          : "registered_stopped",
      recoveryMode: "normal",
      allowedRecoveryActions: [],
    };
  }
  if (reg?.state === "reverted") {
    return {
      state: "registration_reverted",
      recoveryMode: "normal",
      allowedRecoveryActions: [],
    };
  }
  if (reg?.state === "dispatched") {
    return {
      state: "registration_dispatched",
      recoveryMode: "reconcile_registration",
      allowedRecoveryActions: [
        "registration-status",
        "reconcile",
        "installation-status",
        "installation-observe",
      ],
    };
  }
  if (!journal.prepared) {
    return {
      state: journal.pending === "prepare" ? "prepare_uncertain" : "empty",
      recoveryMode: "normal",
      allowedRecoveryActions:
        journal.pending === "prepare"
          ? ["resume-prepare", "prepare"]
          : ["prepare"],
    };
  }
  if (!journal.controllerSignature) {
    return {
      state: "approval_required",
      recoveryMode: approvalExpiredFlag ? "renew_approval" : "normal",
      allowedRecoveryActions: ["authorize"],
    };
  }
  if (approvalRenewable(journal) && journal.prepared.expiresAt <= nowSeconds) {
    return {
      state: "approval_expired",
      recoveryMode: "renew_approval",
      allowedRecoveryActions: journal.installPlan
        ? ["redeem", "reconcile", "registration-status"]
        : ["installation-prepare", "reconcile", "registration-status"],
    };
  }
  if (journal.pending === "installation-prepare" && !journal.installPlan) {
    return {
      state: "install_prepare_uncertain",
      recoveryMode: "reconcile_install",
      allowedRecoveryActions: ["installation-prepare"],
    };
  }
  if (journal.observation?.state === "running") {
    return {
      state: "registration_pending",
      recoveryMode: "reconcile_registration",
      allowedRecoveryActions: ["reconcile", "redeem", "registration-status"],
    };
  }
  return {
    state: "install_ready",
    recoveryMode: "normal",
    allowedRecoveryActions: journal.installPlan
      ? ["install", "installation-status", "installation-observe"]
      : ["installation-prepare"],
  };
}

export function assertWeb2RegistrationActionAllowed(
  journal: Readonly<Journal>,
  action: string,
): void {
  insist(
    !registrationUnconfirmed(journal) ||
      (REGISTRATION_AMBIGUOUS_ACTIONS as readonly string[]).includes(action),
    "web2_registration_retry_required",
    409,
  );
}

export function assertWeb2InstallActionAllowed(
  journal: Readonly<Journal>,
  action: string,
): void {
  insist(
    journal.pending !== "install" ||
      (INSTALL_UNCERTAIN_ACTIONS as readonly string[]).includes(action),
    "web2_installation_status_required",
    409,
  );
}

export function resolveInstallObservationTransition(input: {
  action: "install" | "installation-status" | "installation-observe";
  pending: string | null;
  observationState: LinuxWeb2Observation["state"];
  ambiguousBefore: boolean;
  hasRegistration: boolean;
}): {
  observeOnly: boolean;
  uncertainInstall: boolean;
  nextPending: string | null;
  nextPhase: Phase | null;
  eligibleForInlineRedeem: boolean;
} {
  if (input.action === "installation-observe") {
    if (input.pending === "install" && input.observationState === "running") {
      return {
        observeOnly: true,
        uncertainInstall: false,
        nextPending: null,
        nextPhase: "running",
        eligibleForInlineRedeem: false,
      };
    }
    return {
      observeOnly: true,
      uncertainInstall: false,
      nextPending: input.pending,
      nextPhase: input.pending ? "unknown" : null,
      eligibleForInlineRedeem: false,
    };
  }
  const uncertainInstall =
    input.pending === "install" && input.observationState !== "running";
  const nextPending = uncertainInstall
    ? "install"
    : input.ambiguousBefore && !input.hasRegistration
      ? input.pending
      : null;
  return {
    observeOnly: false,
    uncertainInstall,
    nextPending,
    nextPhase: uncertainInstall
      ? "unknown"
      : input.observationState === "running"
        ? "running"
        : "pending",
    eligibleForInlineRedeem:
      input.observationState === "running" &&
      !input.ambiguousBefore &&
      !input.hasRegistration,
  };
}

export function resolveRegistrationStatusTransition(input: {
  ambiguousBefore: boolean;
  hasRegistration: boolean;
  hasConsumedRegistration: boolean;
  observationState: LinuxWeb2Observation["state"] | undefined;
}): { keepPending: boolean; nextPhase: Phase | null } {
  const keepPending = input.ambiguousBefore && !input.hasRegistration;
  if (keepPending) return { keepPending: true, nextPhase: null };
  return {
    keepPending: false,
    nextPhase:
      input.observationState === "running"
        ? "running"
        : input.hasConsumedRegistration
          ? "registered"
          : "pending",
  };
}

export function isRenewableApprovalFailure(
  error: unknown,
  journal: Readonly<Journal>,
  action: string,
  nowSeconds: number,
): { renewable: boolean; replaced: boolean; expired: boolean } {
  if (!(error instanceof CommunityError) || !approvalRenewable(journal)) {
    return { renewable: false, replaced: false, expired: false };
  }
  const replaced = error.code === "hosted_authorization_refused";
  const expired =
    error.code === "enrollment_inactive" ||
    (error.code === "install_enrollment_authorization_expired" &&
      action === "installation-prepare") ||
    (error.code === "hosted_request_refused" &&
      journal.pending === "redeem" &&
      journal.prepared!.expiresAt <= nowSeconds);
  return { renewable: replaced || expired, replaced, expired };
}
