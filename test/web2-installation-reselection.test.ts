import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumeWithWeb2Journal } from "../deploy/linux/web2-service.ts";
import { checkSavedWeb2RecoverySelection } from "../deploy/linux/web2-recovery-journal.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

for (const refused of [false, true]) {
  test(`paired Wizard reselects the consumed registration after host retirement (refused reconcile: ${refused})`, async () => {
    const f = await hostedWizardFixture({ scriptedInstallation: true, publishing: true });
    try {
      let view = await f.prepare();
      await f.send("authorize", { signature: await f.sign(view.challenge) });
      await f.install();
      await f.mine();
      view = await f.send("reconcile", {});
      const plan = view.installPlan!;
      const selection = {planId: plan.planId, planDigest: plan.planDigest};
      const before = JSON.parse(await readFile(f.journal, "utf8"));
      assert.equal(before.enrollment.operations[0].state, "consumed");
      if (refused) {
        f.refuseHostedStatus();
        assert.equal((await f.post("reconcile", {})).status, 409);
        await f.restart();
        assert.equal((await f.state()).phase, "unknown");
      }
      const journal = await readFile(f.journal, "utf8");
      if (!refused) {
        const ambiguous = { ...before, pending: "install", phase: "unknown" };
        await writeFile(f.journal, JSON.stringify(ambiguous));
        await f.restart();
        assert.equal((await f.state()).installationReselectionAvailable, false);
        assert.equal((await f.post("installation-reselect", selection)).status, 409);
        await writeFile(f.journal, journal);
        await f.restart();
      }
      const advanced = refused ? null : await f.advanceChainClock(before.prepared.expiresAt + 1);
      const hostedCalls = f.hostedCalls();
      assert.equal((await f.post("installation-reselect", selection)).status, 409);
      assert.equal(await readFile(f.journal, "utf8"), journal);
      f.retireScriptedInstallation();
      const current = await f.state();
      const request = {...selection, revision:current.revision};
      const path = "/api/web2/installation-reselect";
      assert.equal((await f.raw("POST", path, request, {pair:false})).status, 401);
      assert.equal((await f.raw("POST", path, request, {csrf:"expired"})).status, 403);
      assert.equal((await f.raw("POST", path, request, {origin:"https://other.example"})).status, 403);
      assert.equal(await readFile(f.journal, "utf8"), journal);
      assert.equal((await f.post("installation-reselect", {...selection, planDigest:"0".repeat(64)})).status, 409);
      if (advanced) {
        const { safeTime, now } = advanced;
        assert.ok(safeTime > BigInt(before.prepared.expiresAt));
        assert.ok(safeTime <= now && now - safeTime <= 600n, `safe=${safeTime} now=${now}`);
        // The same consumed registration must survive both clock refusals unchanged.
        for (const time of [safeTime - 1n, safeTime + 601n]) {
          f.setInstallationTime(time);
          const denied = await f.post("installation-reselect", selection);
          assert.equal(denied.status, 503);
          assert.equal(denied.body.code, "install_directory_unavailable");
          assert.equal(await readFile(f.journal, "utf8"), journal);
        }
        f.setInstallationTime(undefined);
      }
      view = await f.send("installation-reselect", selection);
      assert.equal(view.phase, "registered");
      assert.equal(view.installPlan, null);
      assert.equal(view.observation, null);
      assert.equal(view.installationApproved, false);
      await f.restart();
      const after = JSON.parse(await readFile(f.journal, "utf8"));
      for (const key of ["request", "prepared", "enrollment", "controllerSignature", "recipientProofs", "deployment", "plan", "policyHash", "rejectedAuthorizations"])
        assert.deepEqual(after[key], before[key]);
      assert.equal(after.installationReselection.previousPlanDigest, selection.planDigest);
      assert.equal(after.installationReselection.binding.generation, plan.binding.generation + 1);
      assert.equal(after.installDraft, null);
      assert.equal(after.pending, null);
      assert.equal((await f.post("installation-reselect", selection)).status, 409);
      if (refused) {
        for (const drift of ["generation", "digest", "target"] as const) {
          f.changeScriptedSuccessor(drift);
          assert.equal((await f.post("installation-prepare", {})).status, 409);
          await f.restart();
          assert.equal((await f.state()).installPlan, null);
        }
        f.changeScriptedSuccessor(null);
      }
      view = await f.send("installation-prepare", {});
      assert.equal(view.installPlan?.summary.registrationTransaction, before.enrollment.operations[0].transactionHash);
      assert.notEqual(view.installPlan?.planDigest, plan.planDigest);
      assert.equal(view.installationApproved, false);
      const approval = { planId: view.installPlan!.planId, planDigest: view.installPlan!.planDigest, approved: true };
      // The previous valid signature cannot approve the higher host generation.
      assert.equal((await f.post("install", {...approval, installationSignature:before.installationCommitment.controllerSignature})).status, 403);
      assert.equal((await f.state()).installationApproved, false);
      view = await f.send("install", { ...approval, installationSignature: await f.sign(view.installationChallenge) });
      assert.equal(view.observation?.state, "running");
      await f.advanceChainClock(before.prepared.expiresAt + 120);
      await f.restart();
      view = await f.send("installation-status", {});
      assert.equal(view.observation?.state, "running");
      view = await f.send("install", approval);
      assert.equal(view.observation?.state, "running");
      assert.equal(f.hostedCalls(), hostedCalls);
      assert.equal(f.broadcasts(), 1);
    } finally {
      await f.close();
    }
  });
}

for (const interruptedInstall of [false, true]) {
  test(`retired-host status preserves the original recovery decision across restart (lost Install: ${interruptedInstall})`, async () => {
    const f = await hostedWizardFixture({ scriptedInstallation: true, publishing: true });
    try {
      const prepared = await f.prepare();
      await f.send("authorize", { signature: await f.sign(prepared.challenge) });
      await f.install();
      await f.mine();
      const initial = await f.send("reconcile", {});
      const { planId, planDigest } = initial.installPlan!;
      const selection = { planId, planDigest };
      f.retireScriptedInstallation();
      f.refuseHostedStatus();
      if (interruptedInstall)
        assert.equal((await f.post("install", { ...selection, approved: true })).status, 502);
      const before = JSON.parse(await readFile(f.journal, "utf8"));
      const review = await f.send("installation-prepare", {});
      assert.deepEqual(review.installPlan, initial.installPlan);
      assert.deepEqual(JSON.parse(await readFile(f.journal, "utf8")), before);
      assert.equal((await f.post("installation-status", {})).status, 502);
      f.reportInstallationUnavailable(true);
      assert.equal((await f.post("installation-status", {})).status, interruptedInstall ? 200 : 503);
      await f.restart();
      const hostedCalls = f.hostedCalls();
      assert.equal((await f.post("reconcile", {})).status, 409);
      await f.restart();
      const after = JSON.parse(await readFile(f.journal, "utf8"));
      assert.deepEqual(after.installationCommitment, before.installationCommitment);
      assert.deepEqual(after.enrollment, before.enrollment);
      assert.equal(after.pending, interruptedInstall ? "install" : "reconcile");
      assert.equal((await f.state()).installationReselectionAvailable, !interruptedInstall);
      assert.equal((await f.post("installation-reselect", selection)).status, interruptedInstall ? 409 : 200);
      assert.equal(f.hostedCalls() - hostedCalls, interruptedInstall ? 0 : 1);
      assert.equal(f.broadcasts(), 1);
    } finally {
      await f.close();
    }
  });
}

test("retirement requires the consumed original at startup and the exact saved choice and draft at binding", async (t) => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, publishing: true });
  t.after(() => f.close());
  const bindingDirectory = await mkdtemp(join(tmpdir(), "web2-recovery-bind-"));
  t.after(() => rm(bindingDirectory, { recursive: true, force: true }));
  const policy = { bindingDirectory, retiredBindingPolicyFile: "/fixture/prior.json", retiredBindingPolicyDigest: "a".repeat(64) };
  let resumes = 0;
  const start = () => resumeWithWeb2Journal(f.directory, policy, async () => { resumes++; });
  const prepared = await f.prepare();
  await f.send("authorize", { signature: await f.sign(prepared.challenge) });
  await assert.rejects(start());
  await f.install();
  await f.mine();
  const view = await f.send("reconcile", {});
  const marker = join(f.directory, "web2-wizard-initialized.json");
  for (const path of [marker, f.journal]) {
    await rename(path, path + ".held");
    try { await assert.rejects(start(), { code: "ENOENT" }); }
    finally { await rename(path + ".held", path); }
  }
  await start(); // The original is available for reselection. No successor is bound.
  assert.equal(resumes, 0);
  const boundPath = join(bindingDirectory, "web2-bound-runtime.json");
  await writeFile(boundPath, "{}", { mode: 0o600 });
  await assert.rejects(start(), /web2_installation_reselection_required/);
  await rm(boundPath);
  const savedOriginal = await readFile(f.journal, "utf8");
  const before = JSON.parse(savedOriginal);
  const changed = structuredClone(before);
  changed.enrollment.operations[0].receipt.transactionHash = "0x" + "f".repeat(64);
  await writeFile(f.journal, JSON.stringify(changed));
  await assert.rejects(start(), /registration_not_confirmed/);
  await writeFile(f.journal, savedOriginal);
  f.retireScriptedInstallation();
  await f.send("installation-reselect", { planId: view.installPlan!.planId, planDigest: view.installPlan!.planDigest });
  await f.restart();
  const selected = JSON.parse(await readFile(f.journal, "utf8"));
  await assert.rejects(checkSavedWeb2RecoverySelection(f.directory, before.installDraft, selected.installationReselection),
    /web2_installation_context_changed/); // The successor draft has not been saved yet.
  await f.send("installation-prepare", {});
  const saved = JSON.parse(await readFile(f.journal, "utf8"));
  const check = () => checkSavedWeb2RecoverySelection(f.directory, saved.installDraft, saved.installationReselection);
  await check();
  await f.restart();
  await start();
  assert.equal(resumes, 1);
  await check();
  await assert.rejects(checkSavedWeb2RecoverySelection(f.directory, saved.installDraft, undefined), /web2_installation_reselection_required/);
  await assert.rejects(checkSavedWeb2RecoverySelection(f.directory, saved.installDraft,
    { ...saved.installationReselection, previousPlanDigest: "0".repeat(64) }), /web2_installation_context_changed/);
  await assert.rejects(checkSavedWeb2RecoverySelection(f.directory, { ...saved.installDraft, name: "Changed" },
    saved.installationReselection), /web2_installation_context_changed/);
  await writeFile(f.journal, JSON.stringify(before));
  await assert.rejects(check(), /web2_installation_context_changed/); // A caller's cached selection cannot replace disk.
});
