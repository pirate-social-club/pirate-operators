import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import { CommunityError } from "../../../packages/community/common.ts";
import { planDocument } from "../../../packages/community/hosted-enrollment.ts";
import { prepareWeb2Registration } from "../../../packages/community/web2-registration-chain.ts";
import { web2DirectoryFixture } from "../../../test/fixtures/web2-directory.ts";
import {
  assertWeb2InstallActionAllowed,
  assertWeb2RegistrationActionAllowed,
  canRedisplaySavedInstallPlan,
  deriveWeb2RecoveryState,
  isRenewableApprovalFailure,
  resolveInstallObservationTransition,
  resolveRegistrationStatusTransition,
} from "../server/web2-recovery-machine.ts";
import type { Journal } from "../server/web2-journal.ts";

function emptyJournal(overrides: Partial<Journal> = {}): Journal {
  return {
    schema: "pirate.web2-wizard-original/1",
    revision: 1,
    phase: "empty",
    pending: null,
    selection: null,
    identity: null,
    request: null,
    prepared: null,
    controllerSignature: null,
    rejectedAuthorizations: [],
    enrollment: null,
    installDraft: null,
    installPlan: null,
    observation: null,
    installationReselection: null,
    hostedOrigin: null,
    ...overrides,
  } as Journal;
}

const dirFixture = await web2DirectoryFixture(1);
const realPlanDoc = planDocument(
  prepareWeb2Registration(
    dirFixture.profile,
    dirFixture.config,
    dirFixture.records[0]!.pin.uri,
    "0x4444444444444444444444444444444444444444" as Hex,
    1n,
  ),
);

function preparedStub(expiresAt: number, inviteId: Hex | null = null): NonNullable<Journal["prepared"]> {
  return {
    enrollmentId: `0x${"77".repeat(32)}`,
    expiresAt,
    enrollment: {
      schema: "pirate.hosted-enrollment/1",
      id: `0x${"77".repeat(32)}`,
      inviteId,
      allowanceId: null,
      expiresAt,
      policyHash: `0x${"88".repeat(32)}`,
      noticeSha256: `0x${"99".repeat(32)}`,
      plan: realPlanDoc,
    },
  } as unknown as NonNullable<Journal["prepared"]>;
}

test("web2 recovery machine derives states and enforces fail-closed fences", () => {
  const unconfirmedInstall = emptyJournal({
    pending: "install",
    phase: "unknown",
    installPlan: { planId: "web2-test" } as Journal["installPlan"],
  });
  const installState = deriveWeb2RecoveryState(unconfirmedInstall, 1000, false);
  assert.equal(installState.state, "install_uncertain");
  assert.equal(installState.recoveryMode, "reconcile_install");
  assert.equal(installState.allowedRecoveryActions.includes("installation-prepare"), true);
  assert.equal(canRedisplaySavedInstallPlan(unconfirmedInstall, "installation-prepare"), true);
  assert.doesNotThrow(() => assertWeb2InstallActionAllowed(unconfirmedInstall, "installation-observe"));
  assert.doesNotThrow(() => assertWeb2InstallActionAllowed(unconfirmedInstall, "installation-status"));
  assert.throws(
    () => assertWeb2InstallActionAllowed(unconfirmedInstall, "redeem"),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_installation_status_required",
  );

  const ambiguousReg = emptyJournal({
    pending: "redeem",
    phase: "unknown",
    controllerSignature: "0x01",
    prepared: preparedStub(5000),
    observation: { state: "running" } as Journal["observation"],
  });
  const regState = deriveWeb2RecoveryState(ambiguousReg, 1000, false);
  assert.equal(regState.state, "registration_ambiguous");
  assert.equal(regState.recoveryMode, "reconcile_registration");
  assert.doesNotThrow(() => assertWeb2RegistrationActionAllowed(ambiguousReg, "redeem"));
  assert.doesNotThrow(() => assertWeb2RegistrationActionAllowed(ambiguousReg, "registration-status"));
  assert.throws(
    () => assertWeb2RegistrationActionAllowed(ambiguousReg, "installation-prepare"),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_registration_retry_required",
  );

  const revertedReg = emptyJournal({
    enrollment: { operations: [{ kind: "registration", state: "reverted" }] } as Journal["enrollment"],
    observation: { state: "running" } as Journal["observation"],
  });
  assert.equal(deriveWeb2RecoveryState(revertedReg, 1000, false).state, "registration_reverted");

  const dispatchedReg = emptyJournal({
    enrollment: { operations: [{ kind: "registration", state: "dispatched" }] } as Journal["enrollment"],
    observation: { state: "starting" } as Journal["observation"],
  });
  assert.equal(deriveWeb2RecoveryState(dispatchedReg, 1000, false).state, "registration_dispatched");

  const postPlanExpired = emptyJournal({
    prepared: preparedStub(1000),
    controllerSignature: "0x01",
    installPlan: { planId: "web2-test" } as Journal["installPlan"],
  });
  const expiredState = deriveWeb2RecoveryState(postPlanExpired, 1005, false);
  assert.equal(expiredState.state, "approval_expired");
  assert.equal(expiredState.allowedRecoveryActions.includes("authorize"), false);
  assert.equal(expiredState.allowedRecoveryActions.includes("redeem"), true);
});

test("resolveInstallObservationTransition preserves phase when installation-observe runs with pending null and settles non-observe paths", () => {
  for (const state of ["prepared", "starting", "unavailable", "running"] as const) {
    const res = resolveInstallObservationTransition({
      action: "installation-observe",
      pending: null,
      observationState: state,
      ambiguousBefore: false,
      hasRegistration: true,
    });
    assert.deepEqual(res, {
      observeOnly: true,
      uncertainInstall: false,
      nextPending: null,
      nextPhase: null,
      eligibleForInlineRedeem: false,
    });
  }

  const observeRunningSettlingInstall = resolveInstallObservationTransition({
    action: "installation-observe",
    pending: "install",
    observationState: "running",
    ambiguousBefore: false,
    hasRegistration: false,
  });
  assert.deepEqual(observeRunningSettlingInstall, {
    observeOnly: true,
    uncertainInstall: false,
    nextPending: null,
    nextPhase: "running",
    eligibleForInlineRedeem: false,
  });

  const observePreparedWhileInstallPending = resolveInstallObservationTransition({
    action: "installation-observe",
    pending: "install",
    observationState: "prepared",
    ambiguousBefore: false,
    hasRegistration: false,
  });
  assert.deepEqual(observePreparedWhileInstallPending, {
    observeOnly: true,
    uncertainInstall: false,
    nextPending: "install",
    nextPhase: "unknown",
    eligibleForInlineRedeem: false,
  });

  const installSucceeded = resolveInstallObservationTransition({
    action: "install",
    pending: "install",
    observationState: "running",
    ambiguousBefore: false,
    hasRegistration: false,
  });
  assert.deepEqual(installSucceeded, {
    observeOnly: false,
    uncertainInstall: false,
    nextPending: null,
    nextPhase: "running",
    eligibleForInlineRedeem: true,
  });

  const statusStillUncertain = resolveInstallObservationTransition({
    action: "installation-status",
    pending: "install",
    observationState: "starting",
    ambiguousBefore: false,
    hasRegistration: false,
  });
  assert.deepEqual(statusStillUncertain, {
    observeOnly: false,
    uncertainInstall: true,
    nextPending: "install",
    nextPhase: "unknown",
    eligibleForInlineRedeem: false,
  });

  const statusWithAmbiguousRedeem = resolveInstallObservationTransition({
    action: "installation-status",
    pending: "redeem",
    observationState: "running",
    ambiguousBefore: true,
    hasRegistration: false,
  });
  assert.deepEqual(statusWithAmbiguousRedeem, {
    observeOnly: false,
    uncertainInstall: false,
    nextPending: "redeem",
    nextPhase: "running",
    eligibleForInlineRedeem: false,
  });
});

test("resolveRegistrationStatusTransition and isRenewableApprovalFailure cover all positive and boundary cases", () => {
  assert.deepEqual(
    resolveRegistrationStatusTransition({
      ambiguousBefore: true,
      hasRegistration: false,
      hasConsumedRegistration: false,
      observationState: "running",
    }),
    { keepPending: true, nextPhase: null },
  );
  assert.deepEqual(
    resolveRegistrationStatusTransition({
      ambiguousBefore: true,
      hasRegistration: true,
      hasConsumedRegistration: true,
      observationState: "running",
    }),
    { keepPending: false, nextPhase: "running" },
  );

  const renewableJournal = emptyJournal({
    pending: "redeem",
    prepared: preparedStub(1000),
    controllerSignature: "0x01",
  });

  assert.deepEqual(
    isRenewableApprovalFailure(new CommunityError("hosted_authorization_refused", 409), renewableJournal, "redeem", 900),
    { renewable: true, replaced: true, expired: false },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(new CommunityError("enrollment_inactive", 409), renewableJournal, "redeem", 900),
    { renewable: true, replaced: false, expired: true },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(
      new CommunityError("install_enrollment_authorization_expired", 503),
      renewableJournal,
      "installation-prepare",
      900,
    ),
    { renewable: true, replaced: false, expired: true },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(
      new CommunityError("install_enrollment_authorization_expired", 503),
      renewableJournal,
      "redeem",
      900,
    ),
    { renewable: false, replaced: false, expired: false },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(new CommunityError("hosted_request_refused", 409), renewableJournal, "redeem", 1000),
    { renewable: true, replaced: false, expired: true },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(new CommunityError("hosted_request_refused", 409), renewableJournal, "redeem", 999),
    { renewable: false, replaced: false, expired: false },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(new Error("network_down"), renewableJournal, "redeem", 1005),
    { renewable: false, replaced: false, expired: false },
  );
  assert.deepEqual(
    isRenewableApprovalFailure(new CommunityError("enrollment_inactive", 409), emptyJournal(), "redeem", 1005),
    { renewable: false, replaced: false, expired: false },
  );
});
