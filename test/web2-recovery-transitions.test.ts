import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";
import {
  assertWeb2InstallActionAllowed,
  deriveWeb2RecoveryState,
} from "../apps/community-wizard/server/web2-recovery-machine.ts";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";

async function readJournal(path: string): Promise<Journal> {
  return JSON.parse(await readFile(path, "utf8")) as Journal;
}

async function earlier<T>(work: () => Promise<T>, seconds = 1860): Promise<T> {
  const now = Date.now;
  Date.now = () => now() - seconds * 1000;
  try {
    return await work();
  } finally {
    Date.now = now;
  }
}

test("lost install reply recovers via read-only observe after restart with zero duplicate apply or broadcast effects", async () => {
  const f = await hostedWizardFixture({
    scriptedInstallation: true,
  });
  try {
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    assert.ok(plan);

    // Read-only installation-observe with pending === null must preserve journal.phase.
    const preparedBeforeObserve = await readJournal(f.journal);
    assert.equal(preparedBeforeObserve.pending, null);
    await f.send("installation-observe", {});
    const preparedAfterObserve = await readJournal(f.journal);
    assert.equal(preparedAfterObserve.phase, preparedBeforeObserve.phase);
    assert.equal(preparedAfterObserve.pending, null);

    // Lose reply after apply actually succeeded on the host.
    f.loseNextApplyReply();
    const lostRes = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.ok(lostRes.status >= 500, `expected failure on lost reply, got ${lostRes.status}`);
    assert.equal(f.applies(), 1);
    assert.equal(f.broadcasts(), 0);

    // Restart the Wizard from disk to prove state recovery survives process restart.
    await f.restart();
    const afterRestartJournal = await readJournal(f.journal);
    const derived = deriveWeb2RecoveryState(afterRestartJournal, Math.floor(Date.now() / 1000), false);
    assert.equal(derived.state, "install_uncertain");
    assert.equal(derived.recoveryMode, "reconcile_install");

    // Non-observation/non-install actions MUST fail closed with 409 web2_installation_status_required,
    // while read-only installation-prepare re-display of the already-saved plan remains allowed.
    assert.throws(
      () => assertWeb2InstallActionAllowed(afterRestartJournal, "redeem"),
      (err: unknown) =>
        err instanceof Error && "code" in err && err.code === "web2_installation_status_required",
    );
    const redisplayed = await f.send("installation-prepare", {});
    assert.equal(redisplayed.installPlan?.planDigest, plan.planDigest);
    assert.equal(f.applies(), 1);
    const refusedRedeem = await f.post("redeem", {});
    assert.equal(refusedRedeem.status, 409);
    assert.equal((refusedRedeem.body as { code?: string }).code, "web2_installation_status_required");
    assert.equal(f.applies(), 1);
    assert.equal(f.broadcasts(), 0);

    // Read-only installation-observe settles directly to running without repeating apply or redeem.
    const observed = await f.send("installation-observe", {});
    assert.equal(observed.observation?.state, "running");
    assert.equal(observed.installationUnconfirmed, false);
    assert.equal(f.applies(), 1);
    assert.equal(f.broadcasts(), 0);

    // Explicit reconcile then performs the single registration once.
    const registered = await f.send("reconcile", {});
    assert.equal(f.applies(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(f.redeemDeliveries(), 1);
    await f.mine();
    const settled = await f.send("registration-status", {});
    assert.equal(
      settled.enrollment?.operations.some((op) => op.kind === "registration" && op.state === "consumed"),
      true,
    );
    const finalJournal = await readJournal(f.journal);
    assert.equal(
      deriveWeb2RecoveryState(finalJournal, Math.floor(Date.now() / 1000), false).state,
      "registered_running",
    );
    // Read-only installation-observe on a registered running installation preserves phase.
    const phaseBeforeObserve = finalJournal.phase;
    await f.send("installation-observe", {});
    const afterObserveJournal = await readJournal(f.journal);
    assert.equal(afterObserveJournal.phase, phaseBeforeObserve);
    assert.equal(afterObserveJournal.pending, null);
    assert.equal(f.applies(), 1);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("dropped registration request before delivery stays ambiguous across restart and status reads until explicit settle, with zero duplicate registrations", async () => {
  const f = await hostedWizardFixture({
    scriptedInstallation: true,
  });
  try {
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;

    // Lose the first redeem before it even reaches the hosted service so registration is absent.
    f.loseRedeemBeforeDelivery(1);
    const installRes = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.equal(installRes.status, 200);
    assert.equal(f.applies(), 1);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);

    await f.restart();
    const ambiguousJournal = await readJournal(f.journal);
    const derived = deriveWeb2RecoveryState(ambiguousJournal, Math.floor(Date.now() / 1000), false);
    assert.equal(derived.state, "registration_ambiguous");
    assert.equal(derived.recoveryMode, "reconcile_registration");

    // Disallowed action during ambiguous registration fails closed with 409 web2_registration_retry_required.
    const refusedPrepare = await f.post("installation-prepare", {});
    assert.equal(refusedPrepare.status, 409);
    assert.equal((refusedPrepare.body as { code?: string }).code, "web2_registration_retry_required");

    // Read-only registration-status returning absent MUST preserve ambiguity and NOT auto-redeem.
    const statusRead = await f.send("registration-status", {});
    assert.equal(statusRead.registrationRetryRequired, true);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);
    assert.equal(f.applies(), 1);

    // Reconcile while ambiguous MUST only check status, never silently redeem.
    const reconcileRead = await f.send("reconcile", {});
    assert.equal(reconcileRead.registrationRetryRequired, true);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);

    // Explicit redeem now executes the single registration once.
    const redeemed = await f.send("redeem", {});
    assert.equal(redeemed.registrationRetryRequired, false);
    assert.equal(f.applies(), 1);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);

    // Drop reply on a second scenario? No: verify subsequent registration-status settles cleanly.
    await f.mine();
    const confirmed = await f.send("registration-status", {});
    assert.equal(
      confirmed.enrollment?.operations.some((op) => op.kind === "registration" && op.state === "consumed"),
      true,
    );
    assert.equal(f.broadcasts(), 1);
    assert.equal(f.applies(), 1);
  } finally {
    await f.close();
  }
});

test("expired approval during installation-prepare renews cleanly and completes without duplicate installation or registration", async () => {
  const f = await hostedWizardFixture({
    scriptedInstallation: true,
    scriptedApprovalExpiry: true,
  });
  try {
    let view = await earlier(async () => {
      const prepared = await f.prepare();
      return f.send("authorize", { signature: await f.sign(prepared.challenge) });
    });
    const initialExpiry = (await readJournal(f.journal)).prepared!.expiresAt;

    // Now at real wall time (past initialExpiry), installation-prepare renews the expired approval.
    const renewed = await f.send("installation-prepare", {});
    assert.equal(renewed.approvalExpired, true);
    assert.equal(renewed.controllerAuthorized, false);
    assert.equal(f.applies(), 0);
    assert.equal(f.broadcasts(), 0);

    const renewedJournal = await readJournal(f.journal);
    assert.ok(renewedJournal.prepared!.expiresAt > initialExpiry);
    const derived = deriveWeb2RecoveryState(renewedJournal, Math.floor(Date.now() / 1000), true);
    assert.equal(derived.state, "approval_required");
    assert.equal(derived.recoveryMode, "renew_approval");

    // Restart after approval renewal to verify the renewed approval persists cleanly on disk.
    await f.restart();
    const afterRestartView = await f.state();
    assert.equal(afterRestartView.controllerAuthorized, false);

    // Re-authorize with the renewed challenge, then prepare + install + register once.
    view = await f.send("authorize", { signature: await f.sign(afterRestartView.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    assert.ok(plan);

    // Read-only installation-observe with pending === null must preserve journal.phase.
    const preparedBeforeObserve = await readJournal(f.journal);
    assert.equal(preparedBeforeObserve.pending, null);
    await f.send("installation-observe", {});
    const preparedAfterObserve = await readJournal(f.journal);
    assert.equal(preparedAfterObserve.phase, preparedBeforeObserve.phase);
    assert.equal(preparedAfterObserve.pending, null);
    view = await f.send("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.equal(view.observation?.state, "running");
    assert.equal(f.applies(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(await f.preparationCount(), 1);
  } finally {
    await f.close();
  }
});
