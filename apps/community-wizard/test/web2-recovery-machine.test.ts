import assert from "node:assert/strict";
import test from "node:test";
import { CommunityError } from "../../../packages/community/common.ts";
import {
  assertWeb2InstallActionAllowed,
  assertWeb2RecoveryActionAllowed,
  assertWeb2RegistrationActionAllowed,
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

test("web2 recovery machine derives states and enforces fail-closed fences", () => {
  const unconfirmedInstall = emptyJournal({
    pending: "install",
    phase: "unknown",
  });
  const installState = deriveWeb2RecoveryState(unconfirmedInstall, 1000, false);
  assert.equal(installState.state, "install_uncertain");
  assert.equal(installState.recoveryMode, "reconcile_install");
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
    prepared: { expiresAt: 5000 } as Journal["prepared"],
    observation: { state: "running" } as Journal["observation"],
  });
  const regState = deriveWeb2RecoveryState(ambiguousReg, 1000, false);
  assert.equal(regState.state, "registration_ambiguous");
  assert.equal(regState.recoveryMode, "reconcile_registration");
  assert.doesNotThrow(() => assertWeb2RegistrationActionAllowed(ambiguousReg, "redeem"));
  assert.doesNotThrow(() => assertWeb2RegistrationActionAllowed(ambiguousReg, "registration-status"));
  assert.throws(
    () => assertWeb2RecoveryActionAllowed(ambiguousReg, "installation-prepare"),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_registration_retry_required",
  );
});

test("web2 recovery machine resolves observation, registration-status, and approval-expiry transitions", () => {
  const observeRunning = resolveInstallObservationTransition({
    action: "installation-observe",
    pending: "install",
    observationState: "running",
    ambiguousBefore: false,
    hasRegistration: false,
  });
  assert.deepEqual(observeRunning, {
    observeOnly: true,
    uncertainInstall: false,
    nextPending: null,
    nextPhase: "running",
    eligibleForInlineRedeem: false,
  });

  const observePrepared = resolveInstallObservationTransition({
    action: "installation-observe",
    pending: "install",
    observationState: "prepared",
    ambiguousBefore: false,
    hasRegistration: false,
  });
  assert.equal(observePrepared.nextPending, "install");
  assert.equal(observePrepared.nextPhase, "unknown");
  assert.equal(observePrepared.eligibleForInlineRedeem, false);

  const statusStillAmbiguous = resolveRegistrationStatusTransition({
    ambiguousBefore: true,
    hasRegistration: false,
    hasConsumedRegistration: false,
    observationState: "running",
  });
  assert.deepEqual(statusStillAmbiguous, { keepPending: true, nextPhase: null });

  const statusConfirmed = resolveRegistrationStatusTransition({
    ambiguousBefore: true,
    hasRegistration: true,
    hasConsumedRegistration: true,
    observationState: "running",
  });
  assert.deepEqual(statusConfirmed, { keepPending: false, nextPhase: "running" });

  const nonCommunity = isRenewableApprovalFailure(
    new Error("network_down"),
    emptyJournal(),
    "redeem",
    1005,
  );
  assert.deepEqual(nonCommunity, { renewable: false, replaced: false, expired: false });

  const noPrepared = isRenewableApprovalFailure(
    new CommunityError("enrollment_inactive", 409),
    emptyJournal(),
    "installation-prepare",
    1005,
  );
  assert.deepEqual(noPrepared, { renewable: false, replaced: false, expired: false });
});
