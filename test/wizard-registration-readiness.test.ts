// Approval 1 never waits for the registrar. Approval 2 and the registration
// wait until it is open. Real Wizard HTTP, hosted handlers, D1 and disposable chain.
//
// Failures these guard against:
// 1. Setup asks for approval 2 while the registrar has no key, or holds back
//    approval 1, which would keep the registrar armed over the owner's pause.
// 2. The registrar closes during the installation, the registration is sent
//    anyway, and the owner is told it was not confirmed.
// 3. The registrar closes between the page's read and its registration step.
// 4. "Try again" after a lost request sends into a closed registrar and leaves
//    the owner where they were.
// 5. The service cannot be read, and setup takes that for an open registrar.
// 6. What the service or transport said reaches the page or the log, or a
//    service without this check looks like one that will open soon.
// 7. A reply that skips the ordinary step, such as a key check, carries an old
//    reading of the registrar.
// 8. The approval given as the registrar closes is lost, or signed again.
// 9. The wait survives registration, or the open registrar registers twice.
// 10. Approval 2 is offered before the operator's program compared this enrollment,
//     on the word for another one, or long after a program that never opened.
// 11. The site is installed on that word, the opening fails, and the owner is stuck
//     or must sign again when the registrar opens later.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;
const saved = async (f: Fixture) => JSON.parse(await readFile(f.journal, "utf8"));
const pending = async (f: Fixture) => (await saved(f)).pending as string | null;

async function approve(f: Fixture) {
  const view = await f.prepare();
  return f.send("authorize", { signature: await f.sign(view.challenge) });
}

test("approval 1 ignores a closed registrar, approval 2 waits for it, and setup registers once after it opens", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    f.closeRegistrar();
    const prepared = await f.prepare();
    assert.equal(prepared.enrollmentStep, "approve");
    assert.equal(prepared.registrationService, undefined);
    await f.send("authorize", { signature: await f.sign(prepared.challenge) });
    const planned = await f.send("installation-prepare", {});
    assert(planned.installPlan);
    assert.equal(planned.enrollmentStep, "install");
    assert.equal(planned.registrationService, "closed");
    f.openRegistrar();
    const opened = await f.state();
    assert.equal(opened.registrationService, "open");
    assert.equal(opened.revision, planned.revision, "reading the registrar is not a setup step");
    f.closeRegistrar();
    assert.equal((await f.state()).registrationService, "closed");

    // It closes between the click and the request. The signed approval is kept,
    // the server installs, and the registration is not sent.
    let view = await f.install();
    const { installationCommitment } = await saved(f);
    assert(installationCommitment);
    assert.equal(f.applies(), 1);
    assert.equal(view.enrollmentStep, "register");
    assert.equal(view.registrationService, "closed");
    assert.equal(view.registrationRetryRequired, false);
    // The page read "open" just before this, but the server asks again.
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "register");
    assert.equal(await pending(f), null);
    assert.equal(f.redeemDeliveries(), 0);
    await f.restart();
    view = await f.state();
    assert.equal(view.enrollmentStep, "register");
    assert.equal(view.registrationRetryRequired, false);

    f.openRegistrar();
    await f.send("reconcile", {});
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.deepEqual((await saved(f)).installationCommitment, installationCommitment, "no second signature is asked for");
    assert.equal(f.applies(), 1);
    assert.equal(view.registrationService, undefined);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    await f.artifact("registration-readiness", view);
  } finally {
    await f.close();
  }
});

test("approval 2 may come once the operator has compared, and registers after a later opening", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    f.closeRegistrar();
    await approve(f);
    const { enrollmentId } = (await saved(f)).prepared;
    const compared = (enrollment: string, age: number, more = {}) => writeFile(join(f.directory, "web2-operator-comparison.json"),
      JSON.stringify({ schema: "pirate.web2-operator-comparison/1", enrollmentId: enrollment,
        comparedAt: Math.floor(Date.now() / 1000) - age, ...more }), { mode: 0o600 });
    const service = async () => (await f.state()).registrationService;
    await f.send("installation-prepare", {});
    assert.equal(await service(), "closed", "nobody has compared");
    await compared("0x" + "9".repeat(64), 0);
    assert.equal(await service(), "closed", "another enrollment");
    await compared(enrollmentId, 600);
    assert.equal(await service(), "closed", "a program that never opened");
    await compared(enrollmentId, -600);
    assert.equal(await service(), "closed", "a time that has not come");
    await compared(enrollmentId, 0, { comparedAt: "now" });
    assert.equal(await service(), "closed", "no time");
    await writeFile(join(f.directory, "web2-operator-comparison.json"), "{");
    assert.equal(await service(), "closed", "half a file");
    await compared(enrollmentId, 0);
    assert.equal(await service(), "opening");
    f.interceptHosted((path, forward) => path === "/readiness" ? Promise.resolve(Response.json({ error: "x" }, { status: 503 })) : forward());
    assert.equal(await service(), "closed", "a service that cannot be read is not one that is opening");
    f.interceptHosted((_path, forward) => forward());

    // The opening fails after approval 2. The site is installed and waits.
    let view = await f.install();
    const { installationCommitment } = await saved(f);
    assert(installationCommitment);
    assert.equal(view.enrollmentStep, "register");
    assert.equal(view.registrationService, "closed");
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(f.redeemDeliveries(), 0);
    await f.restart();
    // The operator starts again, compares and opens.
    f.openRegistrar();
    await f.send("reconcile", {});
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.deepEqual((await saved(f)).installationCommitment, installationCommitment, "no second signature is asked for");
    assert.deepEqual([f.applies(), f.redeemDeliveries(), f.broadcasts()], [1, 1, 1]);
  } finally {
    await f.close();
  }
});

test("Try again after a lost request waits for a closed registrar instead of sending", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await approve(f);
    f.loseRedeemBeforeDelivery();
    assert.equal((await f.install()).registrationRetryRequired, true);
    f.closeRegistrar();
    let view = await f.send("redeem", {});
    assert.equal(view.enrollmentStep, "register");
    assert.equal(view.registrationService, "closed");
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(f.redeemDeliveries(), 0);
    f.openRegistrar();
    await f.send("reconcile", {});
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("anything but a readable open answer keeps setup waiting, without repeating what was said", async (t) => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await approve(f);
    const secret = "do-not-repeat-this";
    const logged = t.mock.method(console, "error", () => {});
    let answer: () => Promise<Response> = async () => { throw new TypeError(secret); };
    f.interceptHosted((path, forward) => (path === "/readiness" ? answer() : forward()));
    const reply = (body: unknown, status = 200) => async () => Response.json(body, { status });
    const ready = { schema: "pirate.hosted-enrollment-readiness/1", registration: "open" };
    const id = ((await f.state()).challenge as { message: { enrollmentId: string } }).message.enrollmentId;
    const codes = () => logged.mock.calls.map((call) => String(call.arguments[0]))
      .filter((line) => line.includes("registration_readiness_unread")).map((line) => JSON.parse(line).code);
    for (const [name, value, expected] of [
      ["lost reply", async () => { throw new TypeError(secret); }, "closed"],
      ["service failure", reply({ error: secret }, 503), "closed"],
      ["too many reads", reply({ error: "rate_limited" }, 429), "closed"],
      ["service without this check", reply({ error: "not_found" }, 404), "outdated"],
      ["another enrollment", reply({ ...ready, enrollmentId: "0x" + "1".repeat(64) }), "outdated"],
      ["unknown answer", reply({ ...ready, enrollmentId: id, registration: secret }), "outdated"],
      ["extra field", reply({ ...ready, enrollmentId: id, key: secret }), "outdated"],
      ["no object", reply(null), "outdated"],
    ] as [string, () => Promise<Response>, string][]) {
      answer = value;
      const view = await f.state();
      assert.equal(view.registrationService, expected, name);
      assert(!JSON.stringify(view).includes(secret), name);
    }
    assert.deepEqual(codes(), ["hosted_acknowledgement_unknown", "hosted_request_refused", "hosted_readiness_unsupported"],
      "each reason is logged once, with a fixed code");
    assert(!JSON.stringify(logged.mock.calls.map((call) => call.arguments)).includes(secret));
    answer = reply({ ...ready, enrollmentId: id });
    assert.equal((await f.state()).registrationService, "open");
    assert.equal(f.redeemDeliveries(), 0);
  } finally {
    await f.close();
  }
});

test("key checks and the saved plan are answered with a new reading of the registrar", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await approve(f);
    await f.send("installation-prepare", {});
    f.filebase.accepted.set("token-readiness", 1);
    // Each action follows a state read that finds it open. It closes right after.
    let reads = 0;
    f.interceptHosted((path, forward) => {
      if (path === "/readiness" && ++reads === 2) f.closeRegistrar();
      return forward();
    });
    for (const [action, input] of [
      ["installation-prepare", {}],
      ["speech-check", {}],
      ["storage-save", { requestId: "5".repeat(32), token: "token-readiness", baseGeneration: null }],
      ["storage-check", {}],
    ] as const) {
      f.openRegistrar();
      reads = 0;
      assert.equal((await f.send(action, input)).registrationService, "closed", action);
      assert.equal(reads, 2, action);
    }
  } finally {
    await f.close();
  }
});
