import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { enrollmentStep } from "../apps/community-wizard/server/web2-enrollment.ts";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

// The actual paired HTTP server, hosted handlers, D1, signatures and local RPC,
// with a scripted host. The fixture's approvals last 1800 seconds.
type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;
/** Run `work` as if it happened long enough ago for the approval to expire. */
async function earlier<T>(work: () => Promise<T>, seconds = 1860) {
  const now = Date.now;
  Date.now = () => now() - seconds * 1000;
  try {
    return await work();
  } finally {
    Date.now = now;
  }
}
async function approve(f: Fixture) {
  const view = await f.send("prepare", f.prepareInput);
  return f.send("authorize", { signature: await f.sign(view.challenge) });
}
const saved = async (f: Fixture): Promise<Journal> =>
  JSON.parse(await readFile(f.journal, "utf8"));
/** Installed and running, with the first registration request lost. */
async function stuck(f: Fixture) {
  await earlier(() => approve(f));
  f.loseRedeemBeforeDelivery(1);
  const view = await f.install();
  assert.equal(view.enrollmentStep, "confirm");
  assert.equal(f.broadcasts(), 0);
}

test("the next enrollment step follows from the saved state alone", () => {
  const approval = { prepared: {}, controllerSignature: "0x01" };
  const registration = (state: string) => ({
    ...approval,
    enrollment: { operations: [{ kind: "registration", state }] },
    pending: "redeem",
    observation: { state: "running" },
  });
  const cases: Array<[string, object]> = [
    ["prepare", {}],
    ["approve", { prepared: {} }],
    ["approve", { ...registration("consumed"), controllerSignature: null }],
    ["install", approval],
    ["install", { ...approval, observation: { state: "starting" } }],
    ["register", { ...approval, observation: { state: "running" } }],
    // A host that stops being seen does not settle a request already sent.
    ["confirm", { ...approval, pending: "redeem", observation: { state: "unavailable" } }],
    ["confirm", { ...approval, pending: "redeem", enrollment: { operations: [] } }],
    ["settle", registration("planned")],
    ["settle", registration("signed")],
    ["settle", registration("dispatched")],
    ["registered", registration("consumed")],
    ["reverted", registration("reverted")],
  ];
  const empty = {
    prepared: null,
    controllerSignature: null,
    enrollment: null,
    pending: null,
    observation: null,
  };
  for (const [expected, state] of cases)
    assert.equal(
      enrollmentStep({ ...empty, ...state } as unknown as Journal),
      expected,
      JSON.stringify(state),
    );
});

test("Try again after the approval expires asks for a new one and registers once", async () => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  try {
    await stuck(f);
    const before = await saved(f);
    await f.restart();

    let view = await f.send("redeem", {});
    assert.equal(view.enrollmentStep, "approve");
    assert.equal(view.approvalExpired, true);
    assert.equal(view.registrationRetryRequired, false);
    const after = await saved(f);
    assert.equal(after.prepared!.enrollmentId, before.prepared!.enrollmentId);
    assert(after.prepared!.expiresAt > before.prepared!.expiresAt);
    assert.deepEqual(after.rejectedAuthorizations, [
      { controller: before.controllerSignature, recipients: null },
    ]);
    // The install keeps the approval the host planned it with, and the saved
    // file keeps its shape so the previous build can open it.
    assert.deepEqual(after.installDraft, before.installDraft);
    assert.deepEqual(after.installPlan, before.installPlan);
    assert.deepEqual(after.installationCommitment, before.installationCommitment);
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
    assert.equal(f.broadcasts(), 0);

    await f.restart();
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.enrollmentStep, "register");
    assert.equal(view.approvalExpired, false);
    await f.send("reconcile", {});
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(f.broadcasts(), 1);
    view = await f.send("publishing-prepare", { ownerWallet: f.nominatedOwner, rolesReviewed: true });
    assert(view.publishing);
  } finally {
    await f.close();
  }
});

test("a registration sent before the deadline is found after it, without a new approval", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    // Expires 20 seconds from now.
    await earlier(() => approve(f), 1780);
    const { prepared } = await saved(f);
    f.dropRedeemReply();
    await f.install();
    assert.equal(f.broadcasts(), 1);
    await f.mine();
    await new Promise((done) => setTimeout(done, prepared!.expiresAt * 1000 - Date.now() + 1500));
    const view = await f.send("redeem", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(view.controllerAuthorized, true);
    assert.equal((await saved(f)).prepared!.expiresAt, prepared!.expiresAt);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("a registration the chain never received is approved again and resent", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    // Expires 20 seconds from now.
    await earlier(() => approve(f), 1780);
    const { prepared } = await saved(f);
    f.dropNextBroadcast();
    f.dropRedeemReply();
    await f.install();
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 0);
    await new Promise((done) => setTimeout(done, prepared!.expiresAt * 1000 - Date.now() + 1500));
    // It was sent, so the chain may still be confirming it.
    let view = await f.send("redeem", {});
    assert.equal(view.enrollmentStep, "settle");
    assert.equal((await saved(f)).prepared!.expiresAt, prepared!.expiresAt);
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "settle");
    // Asked again, so it is not arriving.
    view = await f.send("redeem", {});
    assert.equal(view.enrollmentStep, "approve");
    assert.equal(view.approvalExpired, true);
    // Only a signature answers the renewed approval.
    assert.equal((await f.post("authorize", {})).body.code, "web2_controller_proof_required");
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.enrollmentStep, "register");
    await f.send("reconcile", {});
    assert.equal(f.broadcasts(), 1);
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("a lost renewal reply recovers after a restart", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await stuck(f);
    const before = await saved(f);
    f.dropPrepareReply();
    let view = await f.send("redeem", {});
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal((await saved(f)).prepared!.expiresAt, before.prepared!.expiresAt);
    await f.restart();
    // The registrar now refuses the old signature, and so does a second loss.
    f.dropPrepareReply();
    view = await f.send("registration-status", {});
    assert.equal(view.enrollmentStep, "confirm");
    view = await f.send("registration-status", {});
    assert.equal(view.enrollmentStep, "approve");
    assert.equal(view.approvalExpired, true);
    await f.send("authorize", { signature: await f.sign(view.challenge) });
    await f.send("reconcile", {});
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("a registrar that cannot renew leaves setup stopped and intact", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await stuck(f);
    // What a registrar without renewal answers once the approval has expired.
    f.interceptHosted(async (path, forward) =>
      path === "/redeem"
        ? Response.json({ error: "hosted_unavailable" }, { status: 503 })
        : path === "/prepare"
          ? Response.json({ error: "enrollment_inactive" }, { status: 409 })
          : forward(),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await f.post("redeem", {});
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, "web2_approval_expired");
      const view = await f.state();
      assert.equal(view.enrollmentStep, "confirm");
      assert.equal(view.controllerAuthorized, true);
    }
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("an unsigned approval with little time left is held, renewed at its end and signed once", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  const at = (view: Awaited<ReturnType<Fixture["state"]>>) =>
    Number((view.challenge as { message: { expiresAt: string } }).message.expiresAt);
  const renew = () => f.post("approval-renew", {});
  try {
    const first = await earlier(() => f.send("prepare", f.prepareInput), 1900);
    assert.equal(first.approvalRenewal, undefined);
    // 910 of its 1800 seconds have passed.
    const held = await earlier(() => f.state(), 990);
    assert.deepEqual(held.approvalRenewal, { at: at(first), due: false });
    const early = await earlier(renew, 990);
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "web2_approval_renewal_not_due");
    assert.equal(at(await earlier(() => f.state(), 990)), at(first), "nobody can end it early");

    assert.deepEqual((await f.state()).approvalRenewal, { at: at(first), due: true });
    let view = await f.send("approval-renew", {});
    assert.equal(view.approvalRenewal, undefined);
    assert.equal(view.approvalExpired, false, "nothing was signed, so nothing is asked for again");
    assert(at(view) > at(first));
    assert.equal((await renew()).status, 409);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.enrollmentStep, "install");
    assert.equal((await renew()).status, 409, "a signed approval is never replaced");
    assert.deepEqual((await saved(f)).rejectedAuthorizations, []);
    await f.install();
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("approval 1 still works 25 hours later, after registration opens", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, challengeSeconds: 2_592_000 });
  try {
    f.closeRegistrar();
    await earlier(() => approve(f), 25 * 3600);
    const { controllerSignature } = await saved(f);
    assert(controllerSignature);
    await f.restart();
    assert.equal((await f.state()).registrationService, "closed");
    f.openRegistrar();
    assert.equal((await f.state()).registrationService, "open");
    await f.install();
    const journal = await saved(f);
    assert.equal(journal.controllerSignature, controllerSignature);
    assert.deepEqual(journal.rejectedAuthorizations, []);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("signing after the deadline asks for the renewed approval", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    let view = await earlier(() => f.send("prepare", f.prepareInput));
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.enrollmentStep, "approve");
    assert.equal(view.approvalExpired, true);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    assert.equal(view.enrollmentStep, "install");
    await f.install();
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("a host that refuses an expired approval plans the install with the renewed one", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, scriptedApprovalExpiry: true });
  try {
    await earlier(() => approve(f));
    let view = await f.send("installation-prepare", {});
    assert.equal(view.enrollmentStep, "approve");
    assert.equal(view.installPlan, null);
    view = await f.send("authorize", { signature: await f.sign(view.challenge) });
    await f.install();
    const journal = await saved(f);
    assert.deepEqual(journal.installDraft!.authorization, {
      enrollment: journal.prepared!.enrollment,
      controllerSignature: journal.controllerSignature,
    });
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("a wizard that stops before the registrar replies sends nothing more on its own", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);
    // The state on disk once the registrar has the request: what a killed
    // process leaves behind, because each save is synced before its request.
    let left: string | undefined;
    f.interceptHosted(async (path, forward) => {
      const response = await forward();
      if (path === "/redeem") left = await readFile(f.journal, "utf8");
      return response;
    });
    await f.install();
    assert(left);
    f.interceptHosted(undefined);
    await f.restart(() => writeFile(f.journal, left!));
    assert.equal((await f.state()).enrollmentStep, "confirm");
    await f.send("registration-status", {});
    const view = await f.send("registration-status", {});
    assert.equal(view.enrollmentStep, "settle");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});
