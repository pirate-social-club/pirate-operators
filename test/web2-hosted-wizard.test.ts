import test from "node:test";
import assert from "node:assert/strict";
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
test("paired Web2 Wizard retains one original across lost redeem reply and restart without Pirate-funded gas", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    const bad = await f.post("prepare", {
      ...f.prepareInput,
      controller: "0x1234",
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "web2_controller_address_invalid");
    assert.match(String(bad.body.error), /controller address/);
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
