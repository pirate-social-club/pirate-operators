import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { getAddress } from "viem";
import {
  readFile,
  lstat,
  writeFile,
  mkdir,
  rmdir,
  unlink,
} from "node:fs/promises";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";
import { enrollmentTypedData } from "../packages/community/hosted-enrollment.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

// Failure plan precedes production in the onboarding document. These exercise
// the actual paired HTTP server, hosted handlers, D1, signatures and local RPC.
test("a stalled safe head allows canonical setup, but no spending or replay after a lost acknowledgment", async (t) => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, settlementReadMs: 250 });
  t.after(() => f.close());
  const frozen = await f.holdSafe();
  let view = await f.prepare();
  view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
  f.dropRedeemReply();
  view = await f.install();
  assert.equal(view.phase, "unknown");
  await f.restart();
  await f.mine();
  view = await f.send("registration-status", {});
  const op = view.enrollment?.operations.find((o) => o.kind === "registration");
  assert.equal(op?.state, "consumed");
  assert.ok(op?.transactionHash && op.receipt);
  assert.ok(typeof op.receipt === "object" && "blockNumber" in op.receipt &&
    typeof op.receipt.blockNumber === "string" && BigInt(op.receipt.blockNumber) > frozen);
  assert.deepEqual(await f.registrationLedger(), { state: "dispatched", tx_hash: op.transactionHash });
  view = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
  view = await f.send("publishing-authorize", {
    signature: await f.sign(view.publishing!.typedData),
    requestDigest: view.publishing!.requestDigest,
    reviewed: true,
  });
  view = await f.send("publishing-attach", {});
  assert.equal(view.publishing?.live, true);
  assert.equal(f.broadcasts(), 1);
  f.releaseSafe();
  // No page asks again once publishing is live. The Wizard server settles it.
  for (let i = 0; i < 80 && (await f.registrationLedger())?.state !== "consumed"; i++) await wait(250);
  assert.deepEqual(await f.registrationLedger(), { state: "consumed", tx_hash: op.transactionHash });
  await f.send("registration-status", {});
  assert.deepEqual(await f.registrationLedger(), { state: "consumed", tx_hash: op.transactionHash });
  assert.equal(f.broadcasts(), 1);
  t.diagnostic(JSON.stringify({ registration: op.transactionHash, frozen: String(frozen), live: true, sends: 1 }));
});

test("publishing without first-install authority waits for the original safe receipt", async (t) => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, ordinaryPublishing: true });
  t.after(() => f.close());
  await f.holdSafe();
  const prepared = await f.prepare();
  await f.send("authorize", { signature: await f.sign(prepared.challenge!) });
  await f.install();
  await f.mine();
  const registered = await f.send("registration-status", {});
  assert.equal(registered.enrollment?.operations[0]?.state, "consumed");
  const options = { ownerWallet: f.prepareInput.controller, rolesReviewed: true };
  const pending = await f.post("publishing-prepare", options);
  assert.equal(pending.status, 503);
  assert.equal((await f.state()).publishing, null);
  f.releaseSafe();
  assert.equal((await f.post("publishing-prepare", options)).status, 200);
  assert.equal(f.broadcasts(), 1);
});

test("a fork removing the included registration blocks publishing without a replacement send", async (t) => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  t.after(() => f.close());
  await f.holdSafe();
  let view = await f.prepare();
  view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
  const rewind = await f.fork();
  await f.install();
  await f.mine();
  view = await f.send("registration-status", {});
  assert.equal(view.enrollment?.operations[0]?.state, "consumed");
  await rewind();
  await f.mine();
  await f.restart();
  const attempted = await f.post("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
  assert.ok(attempted.status >= 400);
  assert.equal((await f.state()).publishing, null);
  assert.equal(f.broadcasts(), 1);
  assert.equal((await f.registrationLedger())?.state, "dispatched");
});

test("paired Web2 Wizard retains one original across lost redeem reply and restart without Pirate-funded gas", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    const bad = await f.post("prepare", {
      ...f.prepareInput,
      controller: "0x1234",
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "web2_controller_address_invalid");
    assert.equal((await f.state()).selection, null);
    assert.equal(await f.preparationCount(), 0);
    assert.equal(f.broadcasts(), 0);
    let view = await f.send("prepare", {
      ...f.prepareInput,
      controller: getAddress(f.prepareInput.controller),
      publisher: getAddress(f.prepareInput.publisher),
    });
    assert.equal(
      view.selection?.controller,
      f.prepareInput.controller.toLowerCase(),
    );
    assert.equal(
      view.selection?.publisher,
      f.prepareInput.publisher.toLowerCase(),
    );
    assert(view.challenge);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.controllerAuthorized, true);
    f.dropRedeemReply();
    view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(f.broadcasts(), 1);
    const identity = view.selection;
    const legacy = JSON.parse(await readFile(f.journal, "utf8"));
    legacy.inviteToken = "ab".repeat(32);
    legacy.invitationRefused = false;
    await writeFile(f.journal, JSON.stringify(legacy) + "\n");
    await f.restart();
    await f.mine();
    view = await f.send("reconcile", {});
    assert.deepEqual(view.selection, identity);
    assert.equal(view.enrollment?.operations[0]?.state, "consumed");
    const sent = f.broadcasts();
    view = await f.send("redeem", { signature: await f.sign(view.challenge!) });
    assert.equal(f.broadcasts(), sent);
    assert.equal(view.enrollment?.operations.length, 1);
    assert(view.enrollment.operations.every((op) => op.state === "consumed"));
    const funded = f.broadcasts();
    const topup = await f.post("topup", {});
    assert.equal(topup.status, 409);
    assert.equal(topup.body.code, "hosted_request_refused");
    assert.equal(f.broadcasts(), funded);
    assert.deepEqual((await f.state()).selection, identity);
    assert.equal(f.broadcasts(), funded);
    const publicText = JSON.stringify(await f.state());
    assert(!publicText.includes("inviteToken"));
    assert.equal((await lstat(f.journal)).mode & 0o777, 0o600);
    const original = JSON.parse(await readFile(f.journal, "utf8"));
    assert.equal(Object.hasOwn(original, "inviteToken"), false);
    assert.equal(Object.hasOwn(original, "invitationRefused"), false);
    await f.artifact("recovery", view);
  } finally {
    await f.close();
  }
});


test("installation-observe only observes: an unknown apply stays distinct from a prepared host and running never redeems", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, failFirstApply: true });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    assert.equal(view.installationUnconfirmed, false);
    // The approved install's apply is interrupted: its outcome is unknown.
    const lost = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.notEqual(lost.status, 200);
    assert.equal(f.applies(), 1);
    view = await f.state();
    assert.equal(view.installationUnconfirmed, true);
    // The host shows the plan prepared; neither installation-observe nor the
    // legacy installation-status action settles the prior unknown apply.
    view = await f.send("installation-observe", {});
    assert.equal(view.observation?.state, "prepared");
    assert.equal(view.installationUnconfirmed, true);
    view = await f.send("installation-status", {});
    assert.equal(view.observation?.state, "prepared");
    assert.equal(view.phase, "unknown");
    assert.equal(view.installationUnconfirmed, true);
    assert.equal(f.applies(), 1);
    assert.equal(f.redeemDeliveries(), 0);
    await f.restart();
    assert.equal((await f.state()).installationUnconfirmed, true);
    const refused = await f.post("reconcile", {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "web2_installation_status_required");
    assert.equal(f.applies(), 1);
    // Only an explicit install sends it again; the host then starts slowly.
    f.startSlowly(2);
    view = await f.send("install", { planId: plan.planId, planDigest: plan.planDigest, approved: true });
    assert.equal(view.observation?.state, "starting");
    assert.equal(view.installationUnconfirmed, true);
    assert.equal(f.applies(), 2);
    for (const state of ["starting", "starting", "running"]) {
      view = await f.send("installation-observe", {});
      assert.equal(view.observation?.state, state);
      assert.equal(f.redeemDeliveries(), 0);
      assert.equal(f.broadcasts(), 0);
    }
    assert.equal(view.installationUnconfirmed, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollment, null);
    // The foreground registration then sends once, with its marker stored first.
    view = await f.send("reconcile", {});
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
    assert.equal(f.applies(), 2);
  } finally {
    await f.close();
  }
});

test("a lost apply reply is observed running with no second apply, and observing keeps a registration marker", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    f.loseNextApplyReply();
    const lost = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.notEqual(lost.status, 200);
    assert.equal((await f.state()).installationUnconfirmed, true);
    view = await f.send("installation-observe", {});
    assert.equal(view.observation?.state, "running");
    assert.equal(view.installationUnconfirmed, false);
    assert.equal(f.applies(), 1);
    assert.equal(f.redeemDeliveries(), 0);
    // The registration's own request is lost before delivery: observing
    // keeps the marker and sends nothing.
    f.loseRedeemBeforeDelivery(1);
    view = await f.send("reconcile", {});
    assert.equal(view.registrationRetryRequired, true);
    view = await f.send("installation-observe", {});
    assert.equal(view.registrationRetryRequired, true);
    await f.restart();
    view = await f.send("installation-observe", {});
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);
    assert.equal(f.applies(), 1);
  } finally {
    await f.close();
  }
});

test("an ambiguous first registration survives restart and observational actions until an explicit redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    // The install's inline redeem is lost before reaching the service.
    f.loseRedeemBeforeDelivery(1);
    view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    view = await f.send("registration-status", {});
    assert.equal(view.registrationRetryRequired, true);
    await f.restart();
    assert.equal((await f.state()).registrationRetryRequired, true);
    // Observational actions over the running installation keep the marker
    // and never redeem.
    view = await f.send("installation-status", {});
    assert.equal(view.registrationRetryRequired, true);
    view = await f.send("reconcile", {});
    assert.equal(view.registrationRetryRequired, true);
    // Competing effect actions are refused while the marker is outstanding.
    const refused = await f.post("installation-prepare", {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "web2_registration_retry_required");
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);
    // The explicit redeem (Try again) sends exactly one registration.
    view = await f.send("redeem", {});
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
  } finally {
    await f.close();
  }
});

test("a legacy pending reconcile from a redeeming reconcile stays a registration marker through host observations", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    f.loseRedeemBeforeDelivery(1);
    view = await f.install();
    assert.equal(view.registrationRetryRequired, true);
    // Rewrite the marker as a journal from before the stored marker would
    // hold it after a reconcile that redeemed over the running installation.
    const legacy = JSON.parse(await readFile(f.journal, "utf8"));
    assert.equal(legacy.pending, "redeem");
    assert.equal(legacy.observation.state, "running");
    legacy.pending = "reconcile";
    await writeFile(f.journal, JSON.stringify(legacy) + "\n");
    await f.restart();
    assert.equal((await f.state()).registrationRetryRequired, true);
    assert.equal(JSON.parse(await readFile(f.journal, "utf8")).pending, "redeem");
    // The host then reports unavailable: the classification stays, installing
    // stays refused, and the explicit redeem waits for a running host.
    f.reportInstallationUnavailable(true);
    view = await f.send("installation-status", {});
    assert.notEqual(view.observation?.state, "running");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal((await f.post("installation-prepare", {})).status, 409);
    assert.notEqual((await f.post("redeem", {})).status, 200);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);
    f.reportInstallationUnavailable(false);
    view = await f.send("installation-status", {});
    assert.equal(view.observation?.state, "running");
    assert.equal(view.registrationRetryRequired, true);
    view = await f.send("redeem", {});
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
  } finally {
    await f.close();
  }
});

test("a failed status-only reconcile before installation does not block installing after restart", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    // Before any installation, reconcile only reads status; its read fails.
    f.refuseHostedStatus();
    const failed = await f.post("reconcile", {});
    assert.notEqual(failed.status, 200);
    await f.restart();
    view = await f.state();
    assert.equal(view.registrationRetryRequired, false);
    view = await f.send("installation-prepare", {});
    assert(view.installPlan);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("the Wizard gates registration on a running installation and publishing on its receipt", async () => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.controllerAuthorized, true);
    assert.equal(view.publishing, null);
    const publishingEarly = await f.post("publishing-prepare", {
      ownerWallet: f.nominatedOwner,
      rolesReviewed: true,
    });
    assert.equal(publishingEarly.status, 409);
    assert.equal(publishingEarly.body.code, "safe_registration_required");
    const redeemEarly = await f.post("redeem", {});
    assert.equal(redeemEarly.status, 409);
    assert.equal(redeemEarly.body.code, "web2_installation_required");
    assert.equal(f.broadcasts(), 0);

    view = await f.send("installation-prepare", {});
    const plan = view.installPlan;
    assert(plan);
    assert.equal(plan.summary.registrationTransaction, null);
    view = await f.send("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.equal(view.observation?.state, "running");
    view = await f.send("redeem", {});
    assert.equal(f.broadcasts(), 1);
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(
      view.enrollment?.operations.some(
        (operation) =>
          operation.kind === "registration" && operation.state === "consumed",
      ),
      true,
    );
    assert.equal(view.installPlan?.installationId, plan.installationId);
    assert.equal(view.installPlan?.planDigest, plan.planDigest);
    view = await f.send("publishing-prepare", {
      ownerWallet: f.nominatedOwner,
      rolesReviewed: true,
    });
    assert(view.publishing);
  } finally {
    await f.close();
  }
});


test("an interrupted publishing activation reconciles the retained approval after restart", async () => {
  const activations: string[] = [];
  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    activation: async (attachment) => {
      activations.push(attachment.digest);
      if (activations.length === 1)
        throw Error("interrupted local publishing activation write");
    },
  });
  try {
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    await f.install();
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(
      view.enrollment?.operations.some(
        (operation) =>
          operation.kind === "registration" && operation.state === "consumed",
      ),
      true,
    );
    view = await f.send("publishing-prepare", {
      ownerWallet: f.nominatedOwner,
      rolesReviewed: true,
    });
    assert(view.publishing);
    view = await f.send("publishing-authorize", {
      signature: await f.sign(view.publishing.typedData),
      requestDigest: view.publishing.requestDigest,
      reviewed: true,
    });

    const failed = await f.post("publishing-attach", {});
    assert.equal(failed.status, 502);
    assert.equal(activations.length, 1);
    assert.equal(f.attachmentEffects(), 1);

    await f.restart();
    view = await f.send("reconcile", {});
    assert(view.publishing);
    const onReload = {
      attached: view.publishing.attached,
      pending: view.publishing.pending,
      calls: activations.length,
      effects: f.attachmentEffects(),
    };
    assert.deepEqual(onReload, { attached: false, pending: true, calls: 1, effects: 1 });

    view = await f.send("publishing-reconcile", {});
    assert(view.publishing);
    const afterReconcile = {
      attached: view.publishing.attached,
      pending: view.publishing.pending,
      calls: activations.length,
      effects: f.attachmentEffects(),
    };
    assert.deepEqual(afterReconcile, { attached: true, pending: false, calls: 2, effects: 1 });
    assert.equal(new Set(activations).size, 1);
    assert.equal(f.broadcasts(), 1);
    await f.artifact("publishing-activation-interruption", view, {
      firstWriteResponse: failed.status,
      onReload,
      afterReconcile,
      sameAttachment: true,
    });
  } finally {
    await f.close();
  }
});

test("an interrupted install restart reuses the retained installation approval for the same plan", async () => {
  const f = await hostedWizardFixture({
    scriptedInstallation: true,
    failFirstApply: true,
  });
  try {
    let view = await f.send("prepare", f.prepareInput);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan;
    assert(plan);
    const installationSignature = await f.sign(view.installationChallenge);
    const interrupted = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature,
    });
    assert.equal(interrupted.status, 502);
    await f.restart();
    const retained = JSON.parse(await readFile(f.journal, "utf8"));
    assert.equal(retained.pending, "install");
    assert.equal(
      retained.installationCommitment.controllerSignature,
      installationSignature,
    );
    assert.equal(retained.observation, null);
    view = await f.send("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
    });
    assert.equal(view.observation?.state, "running");
    assert.equal(f.broadcasts(), 1);
    const after = JSON.parse(await readFile(f.journal, "utf8"));
    assert.deepEqual(after.installationCommitment, retained.installationCommitment);
  } finally {
    await f.close();
  }
});

test("unknown preparation resumes after reconstruction using the retained original community", async () => {
  const f = await hostedWizardFixture();
  try {
    f.dropPrepareReply();
    let view = await f.prepare();
    assert.equal(view.phase, "unknown");
    const original = view.selection;
    await f.restart();
    view = await f.send("resume-prepare", {});
    assert.deepEqual(view.selection, original);
    assert(view.challenge);
    assert.equal(f.broadcasts(), 0);
    await f.artifact("preparation-recovery", view);
  } finally {
    await f.close();
  }
});

test("repeated real journal rename failures permit no hosted preparation until the original is durable", async () => {
  const f = await hostedWizardFixture();
  try {
    // A directory at the file destination makes atomic rename fail even as
    // root in CI. It does not depend on permission mocks or an injected store.
    await mkdir(f.journal);
    assert.equal((await f.post("prepare", f.prepareInput)).status, 502);
    const identity = (await f.state()).selection;
    assert.equal((await f.post("resume-prepare", {})).status, 502);
    assert.equal(await f.preparationCount(), 0);
    assert.equal(f.broadcasts(), 0);
    await rmdir(f.journal);
    const view = await f.send("resume-prepare", {});
    assert.deepEqual(view.selection, identity);
    assert.equal(await f.preparationCount(), 1);
  } finally {
    await f.close();
  }
});

test("unexpected invitation input is refused and a wrong signature can be corrected without replacing the community", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    const malformed = await f.post("prepare", {
      ...f.prepareInput,
      inviteToken: "x",
    });
    assert.equal(malformed.status, 400);
    assert.equal((await f.state()).selection, null);
    let view = await f.prepare();
    const wrong = await web2Other.signTypedData(
      view.challenge as ReturnType<typeof enrollmentTypedData>,
    );
    view = await f.send("authorize", { signature: wrong });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan;
    assert(plan);
    const denied = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, "hosted_authorization_refused");
    assert.equal((await f.state()).controllerAuthorized, false);
    assert.equal(f.broadcasts(), 0);
    view = await f.send("authorize", {
      signature: await f.sign(view.challenge),
    });
    view = await f.send("installation-status", {});
    assert.equal(f.broadcasts(), 1);
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollment?.operations[0]?.state, "consumed");
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("restored private state refuses a changed selection without overwriting its evidence", async () => {
  const f = await hostedWizardFixture();
  try {
    await f.prepare();
    const original = JSON.parse(await readFile(f.journal, "utf8"));
    original.request.origin = "https://changed.example";
    const changed = JSON.stringify(original);
    await writeFile(f.journal, changed);
    await assert.rejects(f.restart(), /web2_original_unreadable/);
    assert.equal(await readFile(f.journal, "utf8"), changed);
  } finally {
    await f.close();
  }
});

test("an invalid host deployment cannot freeze a partial selection or bypass its validation on resume", async () => {
  const f = await hostedWizardFixture({ invalidDeployment: true });
  try {
    assert.equal((await f.prepareResponse()).status, 400);
    assert.equal((await f.state()).selection, null);
    assert.equal((await f.post("resume-prepare", {})).status, 409);
    assert.equal(await f.preparationCount(), 0);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("losing an initialized original refuses reconstruction rather than allocating another community", async () => {
  const f = await hostedWizardFixture();
  try {
    await f.prepare();
    await unlink(f.journal);
    await assert.rejects(f.restart(), /web2_original_missing/);
    assert.equal(await f.preparationCount(), 1);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("a retained same-account original reconciles one initial allocation through the Wizard", async () => {
  const f = await hostedWizardFixture({ sameRecipient: true });
  try {
    let view = await f.prepare();
    view = await f.send("redeem", { signature: await f.sign(view.challenge) });
    await f.mine();
    view = await f.send("reconcile", {});
    const proofs = await f.recipientProofs(view);
    assert.equal(proofs.length, 1);
    view = await f.send("topup", {});
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollment?.operations.length, 2);
    assert(view.enrollment.operations.every((op) => op.state === "consumed"));
    assert.equal(f.broadcasts(), 2);
    await f.artifact("shared-recipient", view);
  } finally {
    await f.close();
  }
});

test("Web2 Wizard refuses changed hosted signing terms before exposing a wallet request", async () => {
  const f = await hostedWizardFixture();
  try {
    f.changePrepareReply();
    const r = await f.prepareResponse();
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "hosted_signing_request_changed");
    assert.equal((await f.state()).challenge, null);
    assert.equal(f.broadcasts(), 0);
    await f.artifact("changed-signing-terms", await f.state());
  } finally {
    await f.close();
  }
});

test("Web2 Wizard requires paired authorization, exact host, Origin and CSRF and retains originals after refusal", async () => {
  const f = await hostedWizardFixture();
  try {
    assert.equal(
      (await f.raw("GET", "/api/web2/state", undefined, { pair: false }))
        .status,
      401,
    );
    assert.equal(
      (
        await f.raw("GET", "/api/web2/state", undefined, {
          host: "evil.example",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await f.raw(
          "POST",
          "/api/web2/prepare",
          {},
          { origin: "https://evil.example" },
        )
      ).status,
      403,
    );
    assert.equal(
      (await f.raw("POST", "/api/web2/prepare", {}, { csrf: "0".repeat(64) }))
        .status,
      403,
    );
    const before = await f.state();
    const prepared = await f.prepare();
    const stale = await f.post("prepare", f.prepareInput, before.revision);
    assert.equal(stale.status, 409);
    assert.deepEqual((await f.state()).selection, prepared.selection);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("contract controller uses actual ERC1271 enrollment authorization without collecting a key", async () => {
  const f = await hostedWizardFixture({ contractController: true, scriptedInstallation: true });
  try {
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
    view = await f.install();
    view = await f.send("redeem", {});
    await f.mine();
    view = await f.send("reconcile", {});
    const proofs = await f.recipientProofs(view);
    // This existing ERC1271 fixture contract is deliberately nonpayable.
    // Its policy allocates no topup, rather than pretending it can receive one.
    assert.equal(proofs.length, 0);
    assert.equal(view.enrollment?.operations.length, 1);
    assert(view.enrollment.operations.every((op) => op.state === "consumed"));
    await f.artifact("contract-controller", view);
  } finally {
    await f.close();
  }
});

test("fresh Web2 setup refuses prepare without a verified active community speech key", async () => {
  const missingVault = await hostedWizardFixture({ speech: false });
  try {
    assert.equal((await missingVault.state()).speechCredential, null);
    const unavailable = await missingVault.post("prepare", missingVault.prepareInput);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.code, "speech_credential_unavailable");
    assert.equal(await missingVault.preparationCount(), 0);
  } finally {
    await missingVault.close();
  }

  const f = await hostedWizardFixture({ preVerifySpeech: false });
  try {
    assert.deepEqual((await f.state()).speechCredential, { state: "empty" });
    const empty = await f.post("prepare", f.prepareInput);
    assert.equal(empty.status, 409);
    assert.equal(empty.body.code, "web2_speech_credential_required");
    assert.equal(await f.preparationCount(), 0);

    const declined = await f.send("speech-save", {
      apiKey: "sk_declined_key",
      requestId: "a".repeat(32),
      baseGeneration: null,
    });
    assert.deepEqual(declined.speechCredential, { state: "empty" });
    const stillRefused = await f.post("prepare", f.prepareInput);
    assert.equal(stillRefused.status, 409);
    assert.equal(stillRefused.body.code, "web2_speech_credential_required");

    f.elevenlabs.accepted.add("sk_fixture_speech_live_1");
    const saved = await f.send("speech-save", {
      apiKey: "sk_fixture_speech_live_1",
      requestId: "b".repeat(32),
      baseGeneration: null,
    });
    assert.equal(saved.speechCredential?.state, "saved");
    assert.equal(saved.speechCredential?.generation, 1);

    // Revoking the saved key before prepare re-blocks preparation.
    f.elevenlabs.accepted.delete("sk_fixture_speech_live_1");
    const rechecked = await f.send("speech-check", {});
    assert.equal(rechecked.speechCredential?.observation?.outcome, "declined");
    const revoked = await f.post("prepare", f.prepareInput);
    assert.equal(revoked.status, 409);
    assert.equal(revoked.body.code, "web2_speech_credential_required");
    assert.equal(await f.preparationCount(), 0);

    // Replacing with a newly verified key unblocks prepare and survives restart.
    f.elevenlabs.accepted.add("sk_fixture_speech_live_2");
    const replaced = await f.send("speech-save", {
      apiKey: "sk_fixture_speech_live_2",
      requestId: "c".repeat(32),
      baseGeneration: 1,
    });
    assert.equal(replaced.speechCredential?.generation, 2);
    await f.restart();
    const prepared = await f.prepare();
    assert.equal(prepared.phase, "prepared");
    assert.equal(await f.preparationCount(), 1);
    const stateText = JSON.stringify(await f.state());
    assert(!stateText.includes("sk_fixture_speech_live_1"));
    assert(!stateText.includes("sk_fixture_speech_live_2"));
  } finally {
    await f.close();
  }
});

test("live paired Wizard connects a Telegram bot, preserves 0600 custody, replaces safely, and disconnects", async () => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  const bot1Token = "9121969577:FixtureWizardBotOne_0123456789abcdef";
  const bot2Token = "9221969588:FixtureWizardBotTwo_0123456789abcdef";
  f.telegram.bots.set(bot1Token, { id: "9121969577", username: "harborlightsbot" });
  f.telegram.bots.set(bot2Token, { id: "9221969588", username: "harbornightsbot" });
  try {
    // Before community setup is live, connecting a Telegram bot fails closed.
    const premature = await f.post("telegram-connect", {
      botToken: bot1Token,
      requestId: "1".repeat(32),
      baseGeneration: 0,
    });
    assert.equal(premature.status, 409);
    assert.equal(premature.body.code, "web2_telegram_origin_required");

    // Drive setup to live.
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
    view = await f.install();
    await f.mine();
    view = await f.send("reconcile", {});
    view = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
    view = await f.send("publishing-authorize", {
      signature: await f.sign(view.publishing!.typedData),
      requestDigest: view.publishing!.requestDigest,
      reviewed: true,
    });
    view = await f.send("publishing-attach", {});
    assert.equal(view.publishing?.live, true);

    // Invalid/declined tokens save nothing.
    const badFormat = await f.send("telegram-connect", {
      botToken: "not-a-bot-token",
      requestId: "2".repeat(32),
      baseGeneration: 0,
    });
    assert.deepEqual(badFormat.outcome, { action: "telegram-connect", state: "declined" });
    assert.equal(badFormat.telegram?.state, "disconnected");

    // Transient setWebhook failure leaves token saved in pending state; telegram-check finishes connecting.
    f.telegram.setWebhookFailOnce = true;
    const unconfirmed = await f.send("telegram-connect", {
      botToken: bot1Token,
      requestId: "3".repeat(32),
      baseGeneration: 0,
    });
    assert.equal(unconfirmed.outcome?.action, "telegram-connect");
    assert.equal(unconfirmed.outcome?.state, "unconfirmed");
    assert.equal(unconfirmed.telegram?.state, "pending");
    assert.equal(unconfirmed.telegram?.username, "@harborlightsbot");

    await f.restart();
    const checked = await f.send("telegram-check", { requestId: "3".repeat(32) });
    assert.equal(checked.outcome?.action, "telegram-check");
    assert.equal(checked.outcome?.state, "connected");
    assert.equal(checked.telegram?.state, "connected");
    assert.equal(checked.telegram?.username, "@harborlightsbot");
    assert.equal(checked.telegram?.generation, 1);

    // 0600 secret custody and zero secret leakage in state.json, view, and journal.
    const tokenMode = (await lstat(f.telegramDirectory + "/bot-token.secret")).mode & 0o777;
    const secretMode = (await lstat(f.telegramDirectory + "/webhook-secret.secret")).mode & 0o777;
    assert.equal(tokenMode, 0o600);
    assert.equal(secretMode, 0o600);
    const stateFile = await readFile(f.telegramDirectory + "/state.json", "utf8");
    const webhookSecret = (await readFile(f.telegramDirectory + "/webhook-secret.secret", "utf8")).trim();
    assert(!stateFile.includes(bot1Token));
    assert(!stateFile.includes(webhookSecret));
    const viewJson = JSON.stringify(await f.state());
    assert(!viewJson.includes(bot1Token));
    assert(!viewJson.includes(webhookSecret));
    const journalText = await readFile(f.journal, "utf8");
    assert(!journalText.includes(bot1Token));
    assert(!journalText.includes(webhookSecret));

    // Declined replacement leaves bot 1 intact.
    const declinedReplace = await f.send("telegram-connect", {
      botToken: "9999999999:DeclinedReplacementBotToken_0123456789",
      requestId: "4".repeat(32),
      baseGeneration: 1,
    });
    assert.deepEqual(declinedReplace.outcome, { action: "telegram-connect", state: "declined" });
    assert.equal(declinedReplace.telegram?.username, "@harborlightsbot");
    assert.equal(declinedReplace.telegram?.generation, 1);

    // Valid replacement updates username, rotates webhook secret, and deletes old webhook.
    const replaced = await f.send("telegram-connect", {
      botToken: bot2Token,
      requestId: "5".repeat(32),
      baseGeneration: 1,
    });
    assert.equal(replaced.outcome?.action, "telegram-connect");
    assert.equal(replaced.outcome?.state, "connected");
    assert.equal(replaced.telegram?.username, "@harbornightsbot");
    assert.equal(replaced.telegram?.generation, 2);
    assert(f.telegram.calls.some((c) => c.method === "deleteWebhook" && c.botId === "9121969577"));
    const webhookSecret2 = (await readFile(f.telegramDirectory + "/webhook-secret.secret", "utf8")).trim();
    assert.notEqual(webhookSecret2, webhookSecret);

    // Disconnect deletes webhook, removes 0600 secret files, and survives restart.
    const disconnected = await f.send("telegram-disconnect", { baseGeneration: 2 });
    assert.equal(disconnected.outcome?.action, "telegram-disconnect");
    assert.equal(disconnected.outcome?.state, "disconnected");
    assert.equal(disconnected.telegram?.state, "disconnected");
    assert.equal(disconnected.telegram?.username, undefined);
    assert(f.telegram.calls.some((c) => c.method === "deleteWebhook" && c.botId === "9221969588"));
    await assert.rejects(lstat(f.telegramDirectory + "/bot-token.secret"), /ENOENT/);
    await assert.rejects(lstat(f.telegramDirectory + "/webhook-secret.secret"), /ENOENT/);

    await f.restart();
    const afterRestart = await f.state();
    assert.equal(afterRestart.telegram?.state, "disconnected");
    assert.equal(afterRestart.telegram?.generation, 2);
  } finally {
    await f.close();
  }
});

test("revoked community speech key blocks resume-prepare, install, and publishing until repaired", async () => {
  // 1. Speech declined after initial prepare blocks resume-prepare across restart.
  const interrupted = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    preVerifySpeech: false,
  });
  try {
    interrupted.elevenlabs.accepted.add("sk_speech_resume_1");
    await interrupted.send("speech-save", {
      apiKey: "sk_speech_resume_1",
      requestId: "1".repeat(32),
      baseGeneration: null,
    });
    interrupted.dropPrepareReply();
    const lost = await interrupted.prepare();
    assert.equal(lost.phase, "unknown");
    // Revoke speech key before resume-prepare, then probe while ElevenLabs is
    // unavailable (503): last definitive "declined" must stay preserved across
    // the unavailable probe and across restart, keeping resume-prepare blocked.
    interrupted.elevenlabs.accepted.delete("sk_speech_resume_1");
    const checked = await interrupted.send("speech-check", {});
    assert.equal(checked.speechCredential?.observation?.outcome, "declined");
    assert.equal(checked.speechCredential?.definitiveObservation?.outcome, "declined");
    interrupted.elevenlabs.unavailable = true;
    const unavailableProbe = await interrupted.send("speech-check", {});
    assert.equal(unavailableProbe.speechCredential?.observation?.outcome, "unavailable");
    assert.equal(unavailableProbe.speechCredential?.definitiveObservation?.outcome, "declined");
    interrupted.elevenlabs.unavailable = false;
    await interrupted.restart();
    const afterRestartView = await interrupted.state();
    assert.equal(afterRestartView.speechCredential?.observation?.outcome, "unavailable");
    assert.equal(afterRestartView.speechCredential?.definitiveObservation?.outcome, "declined");
    const blockedResume = await interrupted.post("resume-prepare", {});
    assert.equal(blockedResume.status, 409);
    assert.equal(blockedResume.body.code, "web2_speech_credential_required");
    // Repairing speech unblocks resume-prepare.
    interrupted.elevenlabs.accepted.add("sk_speech_resume_2");
    await interrupted.send("speech-save", {
      apiKey: "sk_speech_resume_2",
      requestId: "2".repeat(32),
      baseGeneration: 1,
    });
    const resumed = await interrupted.send("resume-prepare", {});
    assert.equal(resumed.phase, "prepared");
  } finally {
    await interrupted.close();
  }

  // 2. Speech declined after prepare blocks installation-prepare, install,
  //    publishing-prepare, and publishing-attach until repaired.
  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    preVerifySpeech: false,
  });
  try {
    let gen = 1;
    const revokeSpeech = async (key: string) => {
      f.elevenlabs.accepted.delete(key);
      const res = await f.send("speech-check", {});
      assert.equal(res.speechCredential?.observation?.outcome, "declined");
      await f.restart();
    };
    const repairSpeech = async (key: string, reqChar: string) => {
      f.elevenlabs.accepted.add(key);
      const res = await f.send("speech-save", {
        apiKey: key,
        requestId: reqChar.repeat(32),
        baseGeneration: gen,
      });
      assert.equal(res.speechCredential?.state, "saved");
      gen = res.speechCredential!.generation!;
    };

    f.elevenlabs.accepted.add("sk_speech_stage_1");
    await f.send("speech-save", {
      apiKey: "sk_speech_stage_1",
      requestId: "a".repeat(32),
      baseGeneration: null,
    });
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge!) });

    // Declined speech blocks installation-prepare.
    await revokeSpeech("sk_speech_stage_1");
    const blockedInstallPrep = await f.post("installation-prepare", {});
    assert.equal(blockedInstallPrep.status, 409);
    assert.equal(blockedInstallPrep.body.code, "web2_speech_credential_required");
    assert.equal((await f.state()).installPlan, null);

    await repairSpeech("sk_speech_stage_2", "b");
    view = await f.send("installation-prepare", {});
    assert(view.installPlan);

    // Declined speech blocks both cached installation-prepare and install apply.
    await revokeSpeech("sk_speech_stage_2");
    const blockedCachedPrep = await f.post("installation-prepare", {});
    assert.equal(blockedCachedPrep.status, 409);
    assert.equal(blockedCachedPrep.body.code, "web2_speech_credential_required");
    const installSig = await f.sign(view.installationChallenge!);
    const blockedInstall = await f.post("install", {
      planId: view.installPlan.planId,
      planDigest: view.installPlan.planDigest,
      approved: true,
      installationSignature: installSig,
    });
    assert.equal(blockedInstall.status, 409);
    assert.equal(blockedInstall.body.code, "web2_speech_credential_required");
    assert.equal(f.applies(), 0);
    // Read-only status observation stays available even while speech is declined.
    const statusWhileDeclined = await f.send("installation-observe", {});
    assert.equal(statusWhileDeclined.observation?.state, "prepared");

    await repairSpeech("sk_speech_stage_3", "c");
    view = await f.send("install", {
      planId: view.installPlan.planId,
      planDigest: view.installPlan.planDigest,
      approved: true,
      installationSignature: installSig,
    });
    assert.equal(f.applies(), 1);
    await f.mine();
    view = await f.send("reconcile", {});

    // Declined speech blocks publishing-prepare.
    await revokeSpeech("sk_speech_stage_3");
    const blockedPubPrep = await f.post("publishing-prepare", {
      ownerWallet: f.prepareInput.controller,
      rolesReviewed: true,
    });
    assert.equal(blockedPubPrep.status, 409);
    assert.equal(blockedPubPrep.body.code, "web2_speech_credential_required");

    await repairSpeech("sk_speech_stage_4", "d");
    view = await f.send("publishing-prepare", {
      ownerWallet: f.prepareInput.controller,
      rolesReviewed: true,
    });
    view = await f.send("publishing-authorize", {
      signature: await f.sign(view.publishing!.typedData),
      requestDigest: view.publishing!.requestDigest,
      reviewed: true,
    });

    // Declined speech blocks publishing-attach until repaired.
    await revokeSpeech("sk_speech_stage_4");
    const blockedPubAttach = await f.post("publishing-attach", {});
    assert.equal(blockedPubAttach.status, 409);
    assert.equal(blockedPubAttach.body.code, "web2_speech_credential_required");

    await repairSpeech("sk_speech_stage_5", "e");
    view = await f.send("publishing-attach", {});
    assert.equal(view.publishing?.live, true);
  } finally {
    await f.close();
  }

  // 3. When the host transitions from starting to running after speech is
  //    declined, installation-status observes running without issuing a first
  //    redemption; reconcile (first redemption), explicit first redeem, and
  //    topup all refuse with 409 until speech is repaired, while read-only
  //    status checks remain available.
  const f3 = await hostedWizardFixture({
    fundedEnrollment: true,
    scriptedInstallation: true,
    preVerifySpeech: false,
  });
  try {
    f3.elevenlabs.accepted.add("sk_speech_effect_1");
    await f3.send("speech-save", {
      apiKey: "sk_speech_effect_1",
      requestId: "a".repeat(32),
      baseGeneration: null,
    });
    let view = await f3.state();
    view = await f3.send("authorize", { signature: await f3.sign(view.challenge!) });
    view = await f3.send("installation-prepare", {});
    f3.startSlowly(1);
    const installSig = await f3.sign(view.installationChallenge!);
    view = await f3.send("install", {
      planId: view.installPlan!.planId,
      planDigest: view.installPlan!.planDigest,
      approved: true,
      installationSignature: installSig,
    });
    assert.equal(view.observation?.state, "starting");
    assert.equal(f3.broadcasts(), 0);

    // Revoke speech while host is starting -> installation-status observes
    // starting then running without triggering inline first redemption.
    f3.elevenlabs.accepted.delete("sk_speech_effect_1");
    await f3.send("speech-check", {});
    const stillStarting = await f3.send("installation-status", {});
    assert.equal(stillStarting.observation?.state, "starting");
    const observedRunning = await f3.send("installation-status", {});
    assert.equal(observedRunning.observation?.state, "running");
    assert.equal(observedRunning.enrollment, null);
    assert.equal(f3.broadcasts(), 0);

    // Read-only registration-status stays available, while first redeem via
    // reconcile or explicit redeem is blocked with 409 and zero broadcasts.
    const statusOk = await f3.send("registration-status", {});
    assert.equal(statusOk.observation?.state, "running");
    const blockedReconcile = await f3.post("reconcile", {});
    assert.equal(blockedReconcile.status, 409);
    assert.equal(blockedReconcile.body.code, "web2_speech_credential_required");
    const blockedRedeem = await f3.post("redeem", {});
    assert.equal(blockedRedeem.status, 409);
    assert.equal(blockedRedeem.body.code, "web2_speech_credential_required");
    assert.equal(f3.broadcasts(), 0);

    // Repair speech -> first redemption succeeds.
    f3.elevenlabs.accepted.add("sk_speech_effect_2");
    await f3.send("speech-save", {
      apiKey: "sk_speech_effect_2",
      requestId: "b".repeat(32),
      baseGeneration: 1,
    });
    view = await f3.send("reconcile", {});
    assert.equal(f3.broadcasts(), 1);
    await f3.mine();
    view = await f3.send("reconcile", {});
    assert(view.enrollment?.operations.some((op) => op.kind === "registration" && op.state === "consumed"));

    // Revoke speech before topup -> topup refuses with 409 (zero new broadcasts)
    // while read-only reconcile remains available; repair unblocks topup.
    f3.elevenlabs.accepted.delete("sk_speech_effect_2");
    await f3.send("speech-check", {});
    const blockedTopup = await f3.post("topup", {});
    assert.equal(blockedTopup.status, 409);
    assert.equal(blockedTopup.body.code, "web2_speech_credential_required");
    assert.equal(f3.broadcasts(), 1);
    const readStillOk = await f3.send("reconcile", {});
    assert(readStillOk.enrollment?.operations.some((op) => op.kind === "registration" && op.state === "consumed"));

    f3.elevenlabs.accepted.add("sk_speech_effect_3");
    await f3.send("speech-save", {
      apiKey: "sk_speech_effect_3",
      requestId: "c".repeat(32),
      baseGeneration: 2,
    });
    view = await f3.send("topup", {});
    assert(f3.broadcasts() > 1);
  } finally {
    await f3.close();
  }
});

test("Telegram replacement preserves prior token until webhook confirms and recovers cleanup and disconnect across restart", async () => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  const bot1Token = "9121969577:FixtureRecoveryBotOne_0123456789abc";
  const bot2Token = "9221969588:FixtureRecoveryBotTwo_0123456789abc";
  f.telegram.bots.set(bot1Token, { id: "9121969577", username: "harborlightsbot" });
  f.telegram.bots.set(bot2Token, { id: "9221969588", username: "harbornightsbot" });
  try {
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
    view = await f.install();
    await f.mine();
    view = await f.send("reconcile", {});
    view = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
    view = await f.send("publishing-authorize", {
      signature: await f.sign(view.publishing!.typedData),
      requestDigest: view.publishing!.requestDigest,
      reviewed: true,
    });
    view = await f.send("publishing-attach", {});
    assert.equal(view.publishing?.live, true);

    // Connect bot 1 cleanly.
    const connected1 = await f.send("telegram-connect", {
      botToken: bot1Token,
      requestId: "1".repeat(32),
      baseGeneration: 0,
    });
    assert.equal(connected1.telegram?.state, "connected");
    assert.equal(connected1.telegram?.username, "@harborlightsbot");
    assert.equal((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim(), bot1Token);

    // Replace with bot 2 while setWebhook fails: active bot 1 token and
    // generation 1 files must NOT be overwritten; bot 2 is staged in g2 files.
    f.telegram.setWebhookFailOnce = true;
    const unconfirmedReplace = await f.send("telegram-connect", {
      botToken: bot2Token,
      requestId: "2".repeat(32),
      baseGeneration: 1,
    });
    assert.equal(unconfirmedReplace.outcome?.action, "telegram-connect");
    assert.equal(unconfirmedReplace.outcome?.state, "unconfirmed");
    assert.equal(unconfirmedReplace.telegram?.state, "connected");
    assert.equal(unconfirmedReplace.telegram?.username, "@harborlightsbot");
    assert.deepEqual(unconfirmedReplace.telegram?.pendingReplacement, {
      botId: "9221969588",
      username: "@harbornightsbot",
    });
    assert.equal((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim(), bot1Token);
    assert.equal((await readFile(f.telegramDirectory + "/bot-token-g1.secret", "utf8")).trim(), bot1Token);
    assert.equal((await readFile(f.telegramDirectory + "/bot-token-g2.secret", "utf8")).trim(), bot2Token);
    assert.equal((await lstat(f.telegramDirectory + "/bot-token-g2.secret")).mode & 0o777, 0o600);
    assert.equal(f.telegram.calls.filter((c) => c.method === "deleteWebhook").length, 0);

    // Restart preserves bot 1 active and bot 2 staged.
    await f.restart();
    const afterRestart = await f.state();
    assert.equal(afterRestart.telegram?.state, "connected");
    assert.equal(afterRestart.telegram?.username, "@harborlightsbot");
    assert.equal(afterRestart.telegram?.pendingReplacement?.username, "@harbornightsbot");
    assert.equal((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim(), bot1Token);

    // Recover replacement while bot 1's old-webhook cleanup transiently fails:
    // bot 2 promotes atomically via state.json, deleteWebhook is attempted for
    // bot 1, and g1 files + cleanupPending survive restart for retry.
    f.telegram.deleteWebhookFailOnce = true;
    const recoveredReplace = await f.send("telegram-check", { requestId: "2".repeat(32) });
    assert.equal(recoveredReplace.outcome?.action, "telegram-check");
    assert.equal(recoveredReplace.outcome?.state, "connected");
    assert.equal(
      recoveredReplace.outcome?.action === "telegram-check" && recoveredReplace.outcome.state === "connected"
        ? recoveredReplace.outcome.cleanupPending
        : undefined,
      true,
    );
    assert.equal(recoveredReplace.telegram?.state, "connected");
    assert.equal(recoveredReplace.telegram?.username, "@harbornightsbot");
    assert.equal(recoveredReplace.telegram?.generation, 2);
    assert.equal(recoveredReplace.telegram?.pendingReplacement, undefined);
    assert.equal(recoveredReplace.telegram?.cleanupPending, true);
    assert.equal((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim(), bot2Token);
    assert.equal((await readFile(f.telegramDirectory + "/bot-token-g2.secret", "utf8")).trim(), bot2Token);
    assert.equal((await readFile(f.telegramDirectory + "/bot-token-g1.secret", "utf8")).trim(), bot1Token);
    assert.equal((await lstat(f.telegramDirectory + "/bot-token-g1.secret")).mode & 0o777, 0o600);
    assert.equal(
      f.telegram.calls.filter((c) => c.method === "deleteWebhook" && c.botId === "9121969577").length,
      1,
    );

    // Simulate a crash after state.json switched to g2 before active delivery
    // file sync: startup reconciles bot-token.secret strictly from state.json.
    await writeFile(f.telegramDirectory + "/bot-token.secret", bot1Token + "\n", { mode: 0o600 });
    await f.restart();
    assert.equal((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim(), bot2Token);
    assert.equal((await f.state()).telegram?.cleanupPending, true);
    const drained = await f.send("telegram-check", {});
    assert.equal(drained.telegram?.cleanupPending, undefined);
    assert.equal(
      f.telegram.calls.filter((c) => c.method === "deleteWebhook" && c.botId === "9121969577").length,
      2,
    );
    await assert.rejects(lstat(f.telegramDirectory + "/bot-token-g1.secret"), /ENOENT/);
    await assert.rejects(lstat(f.telegramDirectory + "/webhook-secret-g1.secret"), /ENOENT/);

    // Disconnect when deleteWebhook fails transiently disables local delivery
    // immediately (removes active bot-token.secret and webhook-secret.secret)
    // while retaining private g2 retry credential and state "disconnecting"
    // (cleanupPending: true) across restart.
    f.telegram.deleteWebhookFailOnce = true;
    const unconfirmedDisconnect = await f.send("telegram-disconnect", { baseGeneration: 2 });
    assert.deepEqual(unconfirmedDisconnect.outcome, {
      action: "telegram-disconnect",
      state: "unconfirmed",
      botId: "9221969588",
      username: "@harbornightsbot",
      generation: 2,
      webhookDeleted: false,
    });
    assert.equal(unconfirmedDisconnect.telegram?.state, "disconnecting");
    assert.equal(unconfirmedDisconnect.telegram?.cleanupPending, true);
    await assert.rejects(lstat(f.telegramDirectory + "/bot-token.secret"), /ENOENT/);
    await assert.rejects(lstat(f.telegramDirectory + "/webhook-secret.secret"), /ENOENT/);
    assert.equal((await readFile(f.telegramDirectory + "/bot-token-g2.secret", "utf8")).trim(), bot2Token);
    assert.equal((await lstat(f.telegramDirectory + "/bot-token-g2.secret")).mode & 0o777, 0o600);

    await f.restart();
    const pendingDisconnect = await f.state();
    assert.equal(pendingDisconnect.telegram?.state, "disconnecting");
    assert.equal(pendingDisconnect.telegram?.cleanupPending, true);
    await assert.rejects(lstat(f.telegramDirectory + "/bot-token.secret"), /ENOENT/);
    const blockedConnect = await f.post("telegram-connect", {
      botToken: bot1Token,
      requestId: "3".repeat(32),
      baseGeneration: 2,
    });
    assert.equal(blockedConnect.status, 409);
    assert.equal(blockedConnect.body.code, "web2_telegram_disconnect_pending");

    // Retrying disconnect confirms deletion and removes g2 private retry files.
    const confirmedDisconnect = await f.send("telegram-disconnect", { baseGeneration: 2 });
    assert.deepEqual(confirmedDisconnect.outcome, {
      action: "telegram-disconnect",
      state: "disconnected",
      generation: 2,
      webhookDeleted: true,
    });
    assert.equal(confirmedDisconnect.telegram?.state, "disconnected");
    assert.equal(confirmedDisconnect.telegram?.cleanupPending, undefined);
    assert.equal(
      f.telegram.calls.filter((c) => c.method === "deleteWebhook" && c.botId === "9221969588").length,
      2,
    );
    await assert.rejects(lstat(f.telegramDirectory + "/bot-token.secret"), /ENOENT/);
    await assert.rejects(lstat(f.telegramDirectory + "/webhook-secret.secret"), /ENOENT/);
    await assert.rejects(lstat(f.telegramDirectory + "/bot-token-g2.secret"), /ENOENT/);
    await assert.rejects(lstat(f.telegramDirectory + "/webhook-secret-g2.secret"), /ENOENT/);
  } finally {
    await f.close();
  }
});

test("uncertain Telegram replacement candidates reconcile webhook cleanup before supersede or disconnect while keeping same-bot rotations safe", async () => {
  const driveToLive = async (f: Awaited<ReturnType<typeof hostedWizardFixture>>) => {
    let view = await f.prepare();
    view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
    view = await f.install();
    await f.mine();
    view = await f.send("reconcile", {});
    view = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
    view = await f.send("publishing-authorize", {
      signature: await f.sign(view.publishing!.typedData),
      requestDigest: view.publishing!.requestDigest,
      reviewed: true,
    });
    view = await f.send("publishing-attach", {});
    assert.equal(view.publishing?.live, true);
  };

  const botAToken1 = "9121969577:FixtureUncertainBotA1_0123456789abc";
  const botAToken2 = "9121969577:FixtureUncertainBotA2_0123456789abc";
  const botAToken3 = "9121969577:FixtureUncertainBotA3_0123456789abc";
  const botBToken = "9221969588:FixtureUncertainBotB1_0123456789abc";
  const botCToken = "9321969599:FixtureUncertainBotC1_0123456789abc";

  // 1. Connect A -> stage B (provider applies setWebhook then loses reply) ->
  //    restart -> submit C: B's webhook is reconciled (even across transient
  //    deleteWebhook failure + restart) so only C remains hooked.
  const f1 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  f1.telegram.bots.set(botAToken1, { id: "9121969577", username: "bot_alpha" });
  f1.telegram.bots.set(botBToken, { id: "9221969588", username: "bot_bravo" });
  f1.telegram.bots.set(botCToken, { id: "9321969599", username: "bot_charlie" });
  try {
    await driveToLive(f1);
    await f1.send("telegram-connect", { botToken: botAToken1, requestId: "1".repeat(32), baseGeneration: 0 });
    assert.deepEqual([...f1.telegram.webhooks.keys()].sort(), ["9121969577"]);

    f1.telegram.setWebhookApplyThenLoseOnce = true;
    const stagedB = await f1.send("telegram-connect", { botToken: botBToken, requestId: "2".repeat(32), baseGeneration: 1 });
    assert.equal(stagedB.outcome?.state, "unconfirmed");
    // Both A and B have webhooks on the provider right now.
    assert.deepEqual([...f1.telegram.webhooks.keys()].sort(), ["9121969577", "9221969588"]);

    await f1.restart();
    // Transient deleteWebhook failure on B keeps B in pendingCleanups (g2 preserved on disk).
    f1.telegram.deleteWebhookFailOnce = true;
    const blockedC = await f1.send("telegram-connect", { botToken: botCToken, requestId: "3".repeat(32), baseGeneration: 1 });
    assert.deepEqual(blockedC.outcome, { action: "telegram-connect", state: "unavailable" });
    assert.equal(blockedC.telegram?.state, "connected");
    assert.equal(blockedC.telegram?.username, "@bot_alpha");
    assert.equal(blockedC.telegram?.cleanupPending, true);
    assert.equal((await lstat(f1.telegramDirectory + "/bot-token-g2.secret")).mode & 0o777, 0o600);

    // After restart, retrying submit C drains B's webhook, connects C, and deletes A's webhook.
    await f1.restart();
    const connectedC = await f1.send("telegram-connect", { botToken: botCToken, requestId: "4".repeat(32), baseGeneration: 1 });
    assert.equal(connectedC.outcome?.state, "connected");
    assert.equal(connectedC.telegram?.username, "@bot_charlie");
    assert.equal(connectedC.telegram?.cleanupPending, undefined);
    assert.deepEqual([...f1.telegram.webhooks.keys()].sort(), ["9321969599"]);
    await assert.rejects(lstat(f1.telegramDirectory + "/bot-token-g1.secret"), /ENOENT/);
    await assert.rejects(lstat(f1.telegramDirectory + "/bot-token-g2.secret"), /ENOENT/);
  } finally {
    await f1.close();
  }

  // 2. Connect A -> stage B (provider applies setWebhook then loses reply) ->
  //    restart -> disconnect A: both A and B webhooks are deleted (and retry
  //    across restart if B's deleteWebhook fails transiently).
  const f2 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  f2.telegram.bots.set(botAToken1, { id: "9121969577", username: "bot_alpha" });
  f2.telegram.bots.set(botBToken, { id: "9221969588", username: "bot_bravo" });
  try {
    await driveToLive(f2);
    await f2.send("telegram-connect", { botToken: botAToken1, requestId: "1".repeat(32), baseGeneration: 0 });
    f2.telegram.setWebhookApplyThenLoseOnce = true;
    const stagedB = await f2.send("telegram-connect", { botToken: botBToken, requestId: "2".repeat(32), baseGeneration: 1 });
    assert.equal(stagedB.outcome?.state, "unconfirmed");
    assert.deepEqual([...f2.telegram.webhooks.keys()].sort(), ["9121969577", "9221969588"]);

    await f2.restart();
    // Transient deleteWebhook failure on B keeps state "disconnecting" until B is also deleted.
    f2.telegram.deleteWebhookFailOnce = true;
    const partialDisconnect = await f2.send("telegram-disconnect", { baseGeneration: 1 });
    assert.equal(partialDisconnect.outcome?.action, "telegram-disconnect");
    assert.equal(partialDisconnect.outcome?.state, "unconfirmed");
    assert.equal(partialDisconnect.telegram?.state, "disconnecting");
    assert.equal(partialDisconnect.telegram?.cleanupPending, true);
    await assert.rejects(lstat(f2.telegramDirectory + "/bot-token.secret"), /ENOENT/);

    await f2.restart();
    const doneDisconnect = await f2.send("telegram-disconnect", { baseGeneration: 1 });
    assert.equal(doneDisconnect.outcome?.action, "telegram-disconnect");
    assert.equal(doneDisconnect.outcome?.state, "disconnected");
    assert.equal(doneDisconnect.telegram?.state, "disconnected");
    assert.equal(doneDisconnect.telegram?.cleanupPending, undefined);
    assert.deepEqual([...f2.telegram.webhooks.keys()], []);
    await assert.rejects(lstat(f2.telegramDirectory + "/bot-token-g1.secret"), /ENOENT/);
    await assert.rejects(lstat(f2.telegramDirectory + "/bot-token-g2.secret"), /ENOENT/);
  } finally {
    await f2.close();
  }

  // 3. Same-bot safety: connect A (token1) -> stage A (token2, applied then lost) ->
  //    restart -> submit A (token3) never calls deleteWebhook on A; then
  //    stage A (token2, applied then lost) -> submit C deletes A once C connects.
  const f3 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  f3.telegram.bots.set(botAToken1, { id: "9121969577", username: "bot_alpha" });
  f3.telegram.bots.set(botAToken2, { id: "9121969577", username: "bot_alpha" });
  f3.telegram.bots.set(botAToken3, { id: "9121969577", username: "bot_alpha" });
  f3.telegram.bots.set(botCToken, { id: "9321969599", username: "bot_charlie" });
  try {
    await driveToLive(f3);
    await f3.send("telegram-connect", { botToken: botAToken1, requestId: "1".repeat(32), baseGeneration: 0 });
    f3.telegram.setWebhookApplyThenLoseOnce = true;
    await f3.send("telegram-connect", { botToken: botAToken2, requestId: "2".repeat(32), baseGeneration: 1 });
    await f3.restart();

    // Superseding uncertain same-bot token2 with same-bot token3 must NOT call deleteWebhook on A.
    const rotated = await f3.send("telegram-connect", { botToken: botAToken3, requestId: "3".repeat(32), baseGeneration: 1 });
    assert.equal(rotated.outcome?.state, "connected");
    assert.equal(rotated.telegram?.username, "@bot_alpha");
    assert.equal(f3.telegram.calls.filter((c) => c.method === "deleteWebhook").length, 0);
    assert.deepEqual([...f3.telegram.webhooks.keys()], ["9121969577"]);

    // Now stage another same-bot rotation (token2), lose reply, restart, then switch to distinct bot C:
    // A must stay hooked if C's setWebhook fails, and be deleted once C connects.
    const activeGen = rotated.telegram!.generation;
    f3.telegram.setWebhookApplyThenLoseOnce = true;
    await f3.send("telegram-connect", { botToken: botAToken2, requestId: "4".repeat(32), baseGeneration: activeGen });
    await f3.restart();
    f3.telegram.setWebhookFailOnce = true;
    const unconfirmedC = await f3.send("telegram-connect", { botToken: botCToken, requestId: "5".repeat(32), baseGeneration: activeGen });
    assert.equal(unconfirmedC.outcome?.state, "unconfirmed");
    assert.deepEqual([...f3.telegram.webhooks.keys()], ["9121969577"]);

    const confirmedC = await f3.send("telegram-check", { requestId: "5".repeat(32) });
    assert.equal(confirmedC.outcome?.state, "connected");
    assert.equal(confirmedC.telegram?.username, "@bot_charlie");
    assert.equal(confirmedC.telegram?.cleanupPending, undefined);
    assert.deepEqual([...f3.telegram.webhooks.keys()], ["9321969599"]);
  } finally {
    await f3.close();
  }
});

test("missing Telegram generation token custody disables local delivery without claiming remote webhook deletion on disconnect or cleanup", async () => {
  const botAToken = "9611969577:MissingCustodyBotA_0123456789abcdef";
  const botBToken = "9621969588:MissingCustodyBotB_0123456789abcdef";

  const driveToLive = async (f: Awaited<ReturnType<typeof hostedWizardFixture>>) => {
    await f.prepare();
    await f.send("authorize", { signature: await f.sign((await f.state()).challenge!) });
    await f.install();
    await f.mine();
    await f.send("reconcile", {});
    const pub = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
    await f.send("publishing-authorize", {
      signature: await f.sign(pub.publishing!.typedData),
      requestDigest: pub.publishing!.requestDigest,
      reviewed: true,
    });
    await f.send("publishing-attach", {});
  };

  // 1. Connected bot whose secret file is missing on disk counts as not connected
  //    everywhere, and Disconnect ends cleanly (without calling deleteWebhook or
  //    looping in disconnecting) so one press connects a new bot.
  const f1 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  f1.telegram.bots.set(botAToken, { id: "9611969577", username: "missing_alpha" });
  f1.telegram.bots.set(botBToken, { id: "9621969588", username: "missing_beta" });
  try {
    await driveToLive(f1);
    const connected = await f1.send("telegram-connect", {
      botToken: botAToken,
      requestId: "a".repeat(32),
      baseGeneration: 0,
    });
    assert.equal(connected.telegram?.state, "connected");
    assert.equal(connected.telegram?.generation, 1);
    assert.equal(f1.telegram.webhooks.has("9611969577"), true);

    const gen1Path = f1.telegramDirectory + "/bot-token-g1.secret";
    await unlink(gen1Path);
    await f1.restart();

    // Missing secret file counts as not connected in Settings/state, and startup
    // removes stale active delivery aliases.
    const afterMissing = await f1.state();
    assert.equal(afterMissing.telegram?.state, "disconnected");
    assert.equal(afterMissing.telegram?.generation, 1);
    await assert.rejects(lstat(f1.telegramDirectory + "/bot-token.secret"), /ENOENT/);
    await assert.rejects(lstat(f1.telegramDirectory + "/webhook-secret.secret"), /ENOENT/);

    // Disconnect ends cleanly instead of repeating an error, with zero remote
    // deleteWebhook calls and webhookDeleted: false.
    const callsBefore = f1.telegram.calls.filter((c) => c.method === "deleteWebhook").length;
    const disc = await f1.send("telegram-disconnect", { baseGeneration: 1 });
    assert.equal(disc.outcome?.action, "telegram-disconnect");
    assert.equal(disc.outcome?.state, "disconnected");
    assert.equal(disc.outcome?.webhookDeleted, false);
    assert.equal(disc.telegram?.state, "disconnected");
    assert.equal(disc.telegram?.cleanupPending, undefined);
    assert.equal(disc.telegram?.cleanupCustodyMissing, undefined);
    assert.equal(f1.telegram.calls.filter((c) => c.method === "deleteWebhook").length, callsBefore);
    await assert.rejects(lstat(f1.telegramDirectory + "/webhook-secret-g1.secret"), /ENOENT/);

    await f1.restart();
    const afterRestart = await f1.state();
    assert.equal(afterRestart.telegram?.state, "disconnected");
    assert.equal(afterRestart.telegram?.cleanupPending, undefined);
    assert.equal(afterRestart.telegram?.cleanupCustodyMissing, undefined);

    // One connect immediately connects a new bot without stranded cleanup.
    const reconnected = await f1.send("telegram-connect", {
      botToken: botBToken,
      requestId: "d".repeat(32),
      baseGeneration: 1,
    });
    assert.equal(reconnected.telegram?.state, "connected");
    assert.equal(reconnected.telegram?.generation, 2);
    assert.equal(reconnected.telegram?.cleanupPending, undefined);

    // Missing, empty, or foreign secret files all count as not connected everywhere,
    // and Disconnect ends cleanly without calling Telegram with invalid/foreign tokens.
    await unlink(f1.telegramDirectory + "/webhook-secret-g2.secret");
    assert.equal((await f1.state()).telegram?.state, "disconnected");

    // Reconnecting B cleanly restores gen 3, then test empty and foreign token files.
    const gen3 = await f1.send("telegram-connect", {
      botToken: botBToken,
      requestId: "e".repeat(32),
      baseGeneration: 2,
    });
    assert.equal(gen3.telegram?.state, "connected");
    assert.equal(gen3.telegram?.generation, 3);
    const gen3TokenPath = f1.telegramDirectory + "/bot-token-g3.secret";
    const gen3SecretPath = f1.telegramDirectory + "/webhook-secret-g3.secret";
    const savedGen3Token = await readFile(gen3TokenPath, "utf8");
    const savedGen3Secret = await readFile(gen3SecretPath, "utf8");
    for (const [path, bad] of [
      [gen3TokenPath, ""],
      [gen3TokenPath, "9999999999:ForeignTokenFixture_0123456789abcdef\n"],
      [gen3SecretPath, ""],
      [gen3SecretPath, "wrong-secret\n"],
    ] as const) {
      await writeFile(path, bad, { mode: 0o600 });
      assert.equal((await f1.state()).telegram?.state, "disconnected");
      await writeFile(path, path === gen3TokenPath ? savedGen3Token : savedGen3Secret, { mode: 0o600 });
    }
    // Foreign token on disk: Disconnect still finishes cleanly with zero remote
    // deleteWebhook calls and removes the foreign generation files.
    await writeFile(gen3TokenPath, "9999999999:ForeignTokenFixture_0123456789abcdef\n", { mode: 0o600 });
    const callsBeforeForeign = f1.telegram.calls.filter((c) => c.method === "deleteWebhook").length;
    const discForeign = await f1.send("telegram-disconnect", { baseGeneration: 3 });
    assert.equal(discForeign.outcome?.state, "disconnected");
    assert.equal(discForeign.outcome?.webhookDeleted, false);
    assert.equal(discForeign.telegram?.state, "disconnected");
    assert.equal(f1.telegram.calls.filter((c) => c.method === "deleteWebhook").length, callsBeforeForeign);
    await assert.rejects(lstat(gen3TokenPath), /ENOENT/);
    await assert.rejects(lstat(gen3SecretPath), /ENOENT/);

    // Reconnect gen 4, then externally rewrite state.json to disconnected (as
    // finishCommunityReturn does): the 409 itself refreshes cachedSnapshot BEFORE
    // any later GET /api/web2/state, and one connect immediately succeeds.
    const gen4 = await f1.send("telegram-connect", {
      botToken: botBToken,
      requestId: "1".repeat(32),
      baseGeneration: 3,
    });
    assert.equal(gen4.telegram?.state, "connected");
    assert.equal(gen4.telegram?.generation, 4);
    const cur = await f1.state();
    const stateFile = f1.telegramDirectory + "/state.json";
    await writeFile(
      stateFile,
      JSON.stringify({
        schema: "pirate.web2-telegram-setup/1",
        state: "disconnected",
        generation: 4,
        lastAllocatedGeneration: 4,
        updatedAt: Math.floor(Date.now() / 1000),
      }) + "\n",
      { mode: 0o600 },
    );
    // Before any GET, the cached snapshot is still stale "connected".
    assert.equal(f1.cachedSnapshot().telegram?.state, "connected");
    const conflict = await f1.raw("POST", "/api/web2/telegram-disconnect", {
      baseGeneration: 4,
      revision: cur.revision,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "web2_telegram_not_connected");
    assert.equal(conflict.body.error, "No Telegram bot is connected.");
    // Immediately after the 409, BEFORE any later GET, the cached snapshot is already disconnected.
    assert.equal(f1.cachedSnapshot().telegram?.state, "disconnected");
    const after409 = await f1.send("telegram-connect", {
      botToken: botAToken,
      requestId: "f".repeat(32),
      baseGeneration: 4,
    });
    assert.equal(after409.telegram?.state, "connected");
    assert.equal(after409.telegram?.generation, 5);
  } finally {
    await f1.close();
  }

  // 1b. "Check again" after a cut connection checks whether the bot now serves
  //     another site and refuses to overwrite that webhook without explicit takeOver.
  const fCut = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  fCut.telegram.bots.set(botAToken, { id: "9611969577", username: "missing_alpha" });
  try {
    await driveToLive(fCut);
    const reqId = "2".repeat(32);
    fCut.telegram.setWebhookFailOnce = true;
    const cut = await fCut.send("telegram-connect", {
      botToken: botAToken,
      requestId: reqId,
      baseGeneration: 0,
    });
    assert.equal(cut.outcome?.state, "unconfirmed");
    assert.equal(cut.telegram?.state, "pending");

    // Meanwhile the bot was connected to another community.
    const otherWebhook = "https://other-site.example/api/telegram/webhook";
    fCut.telegram.webhooks.set("9611969577", otherWebhook);
    const setsBeforeCheck = fCut.telegram.calls.filter((c) => c.method === "setWebhook").length;

    const checked = await fCut.send("telegram-check", { requestId: reqId });
    assert.equal(checked.outcome?.action, "telegram-check");
    assert.equal(checked.outcome?.state, "in-use");
    assert.equal((checked.outcome as { otherWebhook?: string }).otherWebhook, "other-site.example");
    assert.equal(fCut.telegram.calls.filter((c) => c.method === "setWebhook").length, setsBeforeCheck);
    assert.equal(fCut.telegram.webhooks.get("9611969577"), otherWebhook);

    // Replaying telegram-connect without takeOver also refuses without overwriting.
    const replay = await fCut.send("telegram-connect", {
      botToken: botAToken,
      requestId: reqId,
      baseGeneration: 0,
    });
    assert.equal(replay.outcome?.state, "in-use");
    assert.equal(fCut.telegram.calls.filter((c) => c.method === "setWebhook").length, setsBeforeCheck);
    assert.equal(fCut.telegram.webhooks.get("9611969577"), otherWebhook);

    // Only with the owner's explicit takeOver does Check again take over the webhook.
    const taken = await fCut.send("telegram-check", { requestId: reqId, takeOver: true });
    assert.equal(taken.outcome?.action, "telegram-check");
    assert.equal(taken.outcome?.state, "connected");
    assert.equal(taken.telegram?.state, "connected");
    assert.equal(fCut.telegram.calls.filter((c) => c.method === "setWebhook").length, setsBeforeCheck + 1);
    assert.equal(
      fCut.telegram.webhooks.get("9611969577"),
      `https://${fCut.communityHostname}/api/telegram/webhook`,
    );
  } finally {
    await fCut.close();
  }

  // 2. drainPendingCleanups with a retired generation's token file missing:
  //    Must keep the entry unresolved (cleanupPending: true, cleanupCustodyMissing: true)
  //    across telegram-check and restart rather than dropping it as settled.
  const f2 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  f2.telegram.bots.set(botAToken, { id: "9611969577", username: "missing_alpha" });
  f2.telegram.bots.set(botBToken, { id: "9621969588", username: "missing_beta" });
  try {
    await driveToLive(f2);
    await f2.send("telegram-connect", { botToken: botAToken, requestId: "b".repeat(32), baseGeneration: 0 });
    const gen1Path = f2.telegramDirectory + "/bot-token-g1.secret";
    const savedGen1 = await readFile(gen1Path, "utf8");

    // Promote B while A's deleteWebhook fails once so gen 1 stays in pendingCleanups.
    f2.telegram.deleteWebhookFailOnce = true;
    const promoted = await f2.send("telegram-connect", {
      botToken: botBToken,
      requestId: "c".repeat(32),
      baseGeneration: 1,
    });
    assert.equal(promoted.telegram?.state, "connected");
    assert.equal(promoted.telegram?.generation, 2);
    assert.equal(promoted.telegram?.cleanupPending, true);
    assert.equal(f2.telegram.webhooks.has("9611969577"), true);

    // Lose gen 1's token file before retrying cleanup.
    await unlink(gen1Path);
    await f2.restart();

    const checked = await f2.send("telegram-check", {});
    assert.equal(checked.outcome?.action, "telegram-check");
    assert.equal(checked.outcome?.state, "connected");
    assert.equal((checked.outcome as { cleanupPending?: boolean }).cleanupPending, true);
    assert.equal(checked.telegram?.state, "connected");
    assert.equal(checked.telegram?.cleanupPending, true);
    assert.equal(checked.telegram?.cleanupCustodyMissing, true);
    assert.equal(f2.telegram.webhooks.has("9611969577"), true);

    await f2.restart();
    const restarted = await f2.state();
    assert.equal(restarted.telegram?.cleanupPending, true);
    assert.equal(restarted.telegram?.cleanupCustodyMissing, true);

    // Restoring gen 1's token lets telegram-check finish deleting A's webhook.
    await writeFile(gen1Path, savedGen1, { mode: 0o600 });
    const cleaned = await f2.send("telegram-check", {});
    assert.equal(cleaned.telegram?.cleanupPending, undefined);
    assert.equal(cleaned.telegram?.cleanupCustodyMissing, undefined);
    assert.equal(f2.telegram.webhooks.has("9611969577"), false);
    assert.equal(f2.telegram.webhooks.has("9621969588"), true);
  } finally {
    await f2.close();
  }
});
