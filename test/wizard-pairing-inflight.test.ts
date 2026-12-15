import assert from "node:assert/strict";
import test from "node:test";
import { OPERATOR_SESSION_TTL_MS } from "../deploy/linux/paired-operator-session.ts";
import type { LinuxWeb2PlanSummary } from "../packages/community-setup/linux-web2-profile.ts";
import {
  assertClean403,
  CONTROLLER,
  createGate,
  createPairedWizardHarness,
  PUBLISHER,
} from "./fixtures/wizard-pairing.ts";

test("expiry during in-flight approval renewal, install apply, and inline redeem settles on disk and resumes after re-pairing with zero duplicate effects", async (t) => {
  const harness = await createPairedWizardHarness(t);

  let view = await harness.send(
    "prepare",
    {
      controller: CONTROLLER.address,
      publisher: PUBLISHER.address,
      noticeAccepted: true,
    },
    Number(harness.view.revision),
  );
  assert.equal(harness.counts.pins, 1);
  assert.equal(harness.counts.hostedPrepare, 1);

  // 1. Expiry while approval renewal (authorize -> renewApproval) is in flight.
  harness.advance(31 * 60_000);
  const expiredChallengeSig = await harness.signTyped(view.challenge);
  const approvalGate = createGate("approval-renewal");
  harness.setPrepareGate(approvalGate);
  const inflightApproval = harness.postRaw(
    "authorize",
    { signature: expiredChallengeSig },
    Number(view.revision),
  );
  await approvalGate.awaitEntered();

  harness.advance(OPERATOR_SESSION_TTL_MS - 31 * 60_000);
  approvalGate.release();

  const lateApproval = await inflightApproval;
  assertClean403(lateApproval.res, lateApproval.text);

  const reissue1 = await harness.paired.reissuePairing();
  view = await harness.pairWith(reissue1.pairingCode);
  assert.equal(harness.counts.hostedPrepare, 2, "renewal prepare ran once");
  assert.equal(harness.counts.pins, 1, "configuration pin was not repeated");

  const freshSig = await harness.signTyped(view.challenge);
  view = await harness.send("authorize", { signature: freshSig }, Number(view.revision));
  assert.equal(harness.counts.hostedPrepare, 2, "no duplicate approval renewal");

  view = await harness.send("installation-prepare", {}, Number(view.revision));
  assert.equal(harness.counts.installPrepare, 1);
  const plan = view.installPlan as LinuxWeb2PlanSummary;
  assert(plan);

  // 2. Single install with two gates (apply + inline redeem) and re-pairs across expiry.
  const installSig = await harness.signTyped(view.installationChallenge);
  const applyGate = createGate("install-apply");
  const redeemGate = createGate("inline-redeem");
  harness.setApplyGate(applyGate);
  harness.setRedeemGate(redeemGate);
  const inflightInstall = harness.postRaw(
    "install",
    {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: installSig,
    },
    Number(view.revision),
  );
  await applyGate.awaitEntered();

  // Expire Session 2 while installation.apply is in flight and re-pair Session 3.
  harness.advance(OPERATOR_SESSION_TTL_MS);
  const reissue2 = await harness.paired.reissuePairing();
  await harness.pairWith(reissue2.pairingCode);

  // Release apply; install completes and transitions inline to hosted /redeem.
  applyGate.release();
  await redeemGate.awaitEntered();
  assert.equal(harness.counts.installApply, 1, "install apply ran once");

  // Expire Session 3 while inline redeem is in flight, then release redeem.
  harness.advance(OPERATOR_SESSION_TTL_MS);
  redeemGate.release();

  const lateInstall = await inflightInstall;
  assertClean403(lateInstall.res, lateInstall.text);

  // Re-pair Session 4 without restarting; verify real Wizard journal persisted running + consumed registration.
  const reissue3 = await harness.paired.reissuePairing();
  view = await harness.pairWith(reissue3.pairingCode);
  const journal = await harness.readJournal();
  assert.equal(journal.observation?.state, "running");
  assert.equal(
    journal.enrollment?.operations.some(
      (op) => op.kind === "registration" && op.state === "consumed",
    ),
    true,
  );
  assert.equal(journal.pending, null);

  // Resuming with observe + status + reconcile must NOT send a second install, redeem, or approval.
  view = await harness.send("installation-observe", {}, Number(view.revision));
  view = await harness.send("registration-status", {}, Number(view.revision));
  view = await harness.send("reconcile", {}, Number(view.revision));
  assert.equal(harness.counts.installApply, 1, "zero duplicate installs after re-pair");
  assert.equal(harness.counts.hostedRedeem, 1, "zero duplicate redeems after re-pair");
  assert.equal(harness.counts.pins, 1, "zero duplicate pins after re-pair");
  assert.equal(harness.counts.hostedPrepare, 2, "zero duplicate approval preparations after re-pair");
});

test("expiry during explicit standalone POST /api/web2/redeem settles on disk and resumes after re-pairing with zero duplicate redeems", async (t) => {
  const harness = await createPairedWizardHarness(t, { applyReturnsStarting: true });

  let view = await harness.send(
    "prepare",
    {
      controller: CONTROLLER.address,
      publisher: PUBLISHER.address,
      noticeAccepted: true,
    },
    Number(harness.view.revision),
  );
  view = await harness.send(
    "authorize",
    { signature: await harness.signTyped(view.challenge) },
    Number(view.revision),
  );
  view = await harness.send("installation-prepare", {}, Number(view.revision));
  const plan = view.installPlan as LinuxWeb2PlanSummary;
  view = await harness.send(
    "install",
    {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await harness.signTyped(view.installationChallenge),
    },
    Number(view.revision),
  );
  assert.equal(harness.counts.installApply, 1);
  assert.equal(harness.counts.hostedRedeem, 0);

  // Settle install to running via read-only observe (no inline redeem).
  view = await harness.send("installation-observe", {}, Number(view.revision));
  assert.equal((view.observation as { state: string }).state, "running");
  assert.equal(harness.counts.hostedRedeem, 0);

  // Explicit POST /api/web2/redeem pauses while the session expires.
  const redeemGate = createGate("explicit-redeem");
  harness.setRedeemGate(redeemGate);
  const inflightRedeem = harness.postRaw("redeem", {}, Number(view.revision));
  await redeemGate.awaitEntered();

  harness.advance(OPERATOR_SESSION_TTL_MS);
  redeemGate.release();

  const lateRedeem = await inflightRedeem;
  assertClean403(lateRedeem.res, lateRedeem.text);

  // Re-pair without restarting and verify real journal + effect counts.
  const reissue = await harness.paired.reissuePairing();
  view = await harness.pairWith(reissue.pairingCode);
  const journal = await harness.readJournal();
  assert.equal(
    journal.enrollment?.operations.some(
      (op) => op.kind === "registration" && op.state === "consumed",
    ),
    true,
  );
  assert.equal(journal.pending, null);

  view = await harness.send("registration-status", {}, Number(view.revision));
  view = await harness.send("reconcile", {}, Number(view.revision));
  assert.equal(harness.counts.hostedRedeem, 1, "zero duplicate redeems after re-pair");
  assert.equal(harness.counts.installApply, 1, "zero duplicate installs after re-pair");
  assert.equal(harness.counts.pins, 1, "zero duplicate pins after re-pair");
  assert.equal(harness.counts.hostedPrepare, 1, "zero duplicate approval preparations after re-pair");
});
