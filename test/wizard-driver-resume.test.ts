import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hashJson, hashText } from "../packages/community/common.ts";
import { runWizardDriverFlow, type DriverBrowserSession } from "../harness/wizard-driver-flow.ts";
import { parseDriverInput, type DriverEvent } from "../harness/wizard-driver-protocol.ts";
import { createDriverPostGate, driverViewAllowsAction } from "../harness/wizard-driver-post.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

const origin = "http://127.0.0.1:8000";
const commitment = hashText("reviewed managed installation");
const sealDigest = hashText("sealed inputs");
const review = hashText("reviewed enrollment");
const grantSha256 = hashText("grant");
const selectionDigest = hashText("configured selection");
const profileHash = hashText("managed profile");
const digest = hashText("evidence");
type View = Record<string, any>;

function write(dir: string, step: string, value: unknown) {
  writeFileSync(join(dir, step + "-ready.json"), JSON.stringify(value), { mode: 0o600 });
}

function report(v: View, phase: "armed" | "closed") {
  const s = v.selection, m = v.challenge.message;
  const binding = {
    scope: "service-wide",
    target: { prefix: "fixture", accountId: "a".repeat(32), workerId: "fixture-worker",
      databaseId: "fixture-database", packageDigest: hashText("package") },
    hostPolicyHash: hashText("host-policy"), issuerHash: hashText("issuer"),
    configurationSha256: hashText("configuration"), registrar: "0x" + "4".repeat(40), registrarRevision: "9", hostInstallationId: v.installPlan.installationId,
    serviceOrigin: v.policy.serviceOrigin, origin: s.origin, communityId: s.communityId,
    directoryInstallationId: s.installationId, controller: s.controller, publisher: s.publisher,
    chainId: 6343, directory: v.challenge.domain.verifyingContract, communityKey: m.communityKey,
    enrollmentId: m.enrollmentId, configUri: s.configurationUri, commitment: m.registrationCommitment,
    policyHash: m.policyHash, noticeSha256: m.noticeSha256,
  };
  const original = { binding, phase, review, pending: null, originalHash: null };
  if (phase === "armed") return original;
  const receipt = v.enrollment.operations[0].receipt;
  return { ...original, pending: { nonce: 1, requestHash: hashText("request") }, registration: { ...receipt, communityId: s.communityId, nonce: 1,
    safeBlockNumber: receipt.blockNumber, safeBlockHash: receipt.blockHash } };
}

function restart(v: View, checkpoint: string) {
  const { installationId, planId, planDigest } = v.installPlan;
  const handback = {
    schema: "pirate.managed-install-handback/1", installationId, serviceStopped: true,
    agentStopped: true, leaseReleased: true, evidenceDigest: digest,
  };
  const delivery = { commitment, sealDigest, handbackDigest: hashJson(handback),
    recordDigest: hashText("installed inputs"), credentialDigest: hashText("fourth role") };
  const scope = {
    installationId, planId, planDigest, communityId: v.selection.communityId,
    transactionHash: v.enrollment.operations[0].transactionHash, profileHash, selectionDigest,
    grantSha256, admissionReference: "reviewed-admission", pinCustody: "community",
  };
  return { checkpoint, handback, delivery, seal: { action: "seal", commitment, sealDigest }, scope,
    restart: { agentStartedFirst: true, serviceRunning: true, agentRunning: true,
      recordDigest: delivery.recordDigest, credentialDigest: delivery.credentialDigest, evidenceDigest: digest } };
}

const unexpected = async (): Promise<never> => assert.fail("unexpected operation");
const base: DriverBrowserSession = {
  activationHeld: () => false, allowMutations() {}, goto: async () => {}, hasPairingForm: async () => true,
  submitPairingCode: async () => true, currentHeading: unexpected, hasStoppedAlert: async () => false,
  fillField: unexpected, clickButton: unexpected, clickButtonAndWaitAction: unexpected,
  clickButtonAndWaitPopup: unexpected, promptClosed: () => false, close: async () => {},
  readState: unexpected, observeInstallation: unexpected, preparePublishing: unexpected,
};

test("the page cannot auto-install, redeem, reselect or activate across a hold", async () => {
  const gate = createDriverPostGate();
  const dangerous = ["install", "redeem", "reconcile", "installation-reselect", "activation-prepare",
    "activation-confirm", "publishing-prepare", "publishing-attach", "topup"];
  for (const scope of [false, "setup", "dns"] as const) {
    gate.set(scope);
    for (const action of dangerous) assert.equal(await gate.permit(action, async () => true), false);
  }
  gate.set("install");
  const verified = async () => true;
  assert(await gate.permit("install", verified));
  assert.equal(await gate.permit("install", verified), false);
  gate.set("publish");
  for (const action of ["install", "redeem", "reconcile", "installation-reselect", "activation-confirm"])
    assert.equal(await gate.permit(action, async () => true), false);
  assert.equal(await gate.permit("publishing-prepare", verified), false);
  assert.equal(await gate.permit("activation-prepare"), false);
  assert(gate.activationHeld());
  gate.set(false);
  assert.equal(await gate.permit("activation-confirm"), false);
  gate.set("activate");
  assert(await gate.permit("activation-prepare", verified));
  assert(await gate.permit("activation-confirm", verified));
  assert.equal(await gate.permit("publishing-attach"), false);
});

test("signing-preflight is admitted only as a pre-Connect setup observation under paired and retry controls", async () => {
  const gate = createDriverPostGate();
  const verified = async () => true;
  const denied = async () => false;
  assert.equal(gate.preflightHeld(), false);
  assert.equal(await gate.permit("storage-check", verified), false);
  assert.equal(gate.preflightHeld(), false);
  for (const scope of [false, "dns", "install", "publish", "activate"] as const) {
    gate.set(scope);
    assert.equal(await gate.permit("signing-preflight", verified), false, String(scope));
  }
  assert.equal(gate.preflightHeld(), true);
  gate.set("setup");
  assert.equal(gate.preflightHeld(), false);
  assert.equal(await gate.permit("signing-preflight", denied), false);
  assert.equal(await gate.permit("signing-preflight", verified), true);
  assert.equal(await gate.permit("signing-preflight", verified), true);

  const preConnect = {
    busy: false,
    registrationRetryRequired: false,
    installationUnconfirmed: false,
    selection: null,
    controllerAuthorized: false,
    installationApproved: false,
    enrollment: null,
  };
  assert.equal(driverViewAllowsAction("signing-preflight", preConnect), true);
  for (const blocked of [
    { selection: { name: "after-connect" } },
    { controllerAuthorized: true },
    { installationApproved: true },
    { enrollment: { enrollmentId: "0x1" } },
    { busy: true },
    { registrationRetryRequired: true },
    { installationUnconfirmed: true },
  ]) {
    assert.equal(driverViewAllowsAction("signing-preflight", { ...preConnect, ...blocked }), false, JSON.stringify(blocked));
  }
});

test("resume requires a pinned checkpoint and cannot be mixed with observation or setup", () => {
  const resume = { mode: "resume", pairingCode: "fixture", handoffDirectory: "/private",
    checkpoint: digest, commitment };
  assert.equal(parseDriverInput(JSON.stringify(resume)).mode, "resume");
  for (const change of [{ mode: "returning" }, { mode: "fresh" }, { checkpoint: undefined },
    { commitment: "wrong" }, { handoffDirectory: undefined }, { filebaseKey: "fixture" },
    { upgradeHandoff: { confirmed: true, expectedCommunityId: digest } }])
    assert.throws(() => parseDriverInput(JSON.stringify({ ...resume, ...change })));
});

test("the one-use pairing remains available when the handoff directory is absent or shared", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "driver-permissions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o755);
  const fresh = { mode: "fresh" as const, pairingCode: "unused" };
  assert.throws(() => parseDriverInput(JSON.stringify(fresh)));
  let pairs = 0;
  for (const handoffDirectory of [undefined, dir, join(dir, "missing")]) {
    const result = await runWizardDriverFlow({ origin, sound: false, promptTimeoutMs: 50,
      stepTimeoutMs: 50, pollIntervalMs: 1, emit: () => {}, notify: unexpected,
      input: { ...fresh, handoffDirectory },
      browser: { ...base, submitPairingCode: async () => { pairs++; return false; } } });
    assert.notEqual(result.exitCode, 0);
    assert.equal(pairs, 0);
  }
});

// The Wizard, hosted ledger, registration and server restart are real local fixtures.
// UI transport, native approval outcomes, host process evidence and CLI outputs are simulated.
async function registeredFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "driver-handoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await hostedWizardFixture({ scriptedInstallation: true, publishing: true,
    preVerifyDns: false, preVerifySpeech: true, contractController: true, signingOrigin: "https://sign.example" });
  t.after(() => f.close());
  const events: DriverEvent[] = [], actions: string[] = [];
  let view: View = await f.send("dns-select", { name: f.communityName, hostname: f.communityHostname });
  let heading = "Connect your domain";
  let armed = false;
  // As in a real run, the service has no registrar key until the hold is answered.
  f.closeRegistrar();
  const waits = () => heading === "Install on this server" && view.registrationService === "closed";
  const options = { origin, sound: false, promptTimeoutMs: 10_000, stepTimeoutMs: 10_000, pollIntervalMs: 2,
    notify: async () => true, emit(event: DriverEvent) {
      events.push(event);
      if (event.event !== "hold") return;
      const { step, checkpoint } = event;
      assert.equal(hashJson(JSON.parse(readFileSync(join(dir, step + ".json"), "utf8"))), checkpoint);
      if (step === "dns") {
        const request = JSON.parse(readFileSync(join(dir, "dns.json"), "utf8"));
        assert.equal(request.selection.hostname, f.communityHostname);
        assert.equal(request.challenge.txtName, "_pirate-challenge." + f.communityHostname);
        assert.equal(view.dns.control, "pending");
        f.dnsAnswers.txt.set(request.challenge.txtName, [request.challenge.value]);
        f.dnsAnswers.a.set(f.communityHostname, [request.serverIpv4]);
        write(dir, step, { checkpoint });
      }
      if (step === "enrollment") {
        assert.equal(f.redeemDeliveries(), 0);
        assert.equal(f.applies(), 0);
        assert(waits(), "the page waits for arming");
        f.openRegistrar();
        write(dir, step, { checkpoint, report: report(view, "armed") });
        armed = true;
      }
      if (step === "registration") {
        assert.equal(view.installationReselectionAvailable, true);
        assert.equal(view.enrollment.operations[0].state, "consumed");
        write(dir, step, { checkpoint, report: report(view, "closed") });
      }
    } };
  const browser: DriverBrowserSession = {
    ...base, currentHeading: async () => waits() ? "Waiting for registration to open" : heading,
    readState: async () => {
      if (view.registrationService) view = await f.state();
      return { ok: true, snapshot: { csrf: "private-csrf", view } };
    },
    async clickButtonAndWaitAction(label, action) {
      assert.equal(label, "Check");
      assert.equal(action, "dns-check");
      view = await f.send(action, {});
      assert.equal(view.dns.control, "verified");
      assert.deepEqual(view.dns.routingAddresses, ["203.0.113.10"]);
      heading = "Addresses";
      return { ok: true, status: 200 };
    },
    async clickButton(label) {
      assert.equal(label, "Continue");
      heading = "Connect your wallet";
    },
    async clickButtonAndWaitPopup(label) {
      actions.push(heading);
      if (label === "Connect wallet") {
        view = await f.prepare();
        heading = "Register your community";
      } else if (heading === "Register your community") {
        await f.send("authorize", { signature: await f.sign(view.challenge) });
        view = await f.send("installation-prepare", {});
        heading = "Install on this server";
      } else {
        assert.equal(heading, "Install on this server");
        assert(armed && !waits());
        const { planId, planDigest } = view.installPlan;
        await f.send("install", { planId, planDigest, approved: true,
          installationSignature: await f.sign(view.installationChallenge) });
        await f.mine();
        view = await f.send("reconcile", {});
        heading = "Turn on publishing";
      }
      return true;
    },
  };
  const initial = await runWizardDriverFlow({ ...options, browser,
    input: { mode: "fresh", pairingCode: "private-code", handoffDirectory: dir,
      domain: f.communityHostname, communityName: f.communityName } });
  assert.equal(initial.exitCode, 5);
  assert.deepEqual(events.filter(e => e.event === "hold").map(e => e.step),
    ["dns", "enrollment", "registration", "delivery"]);
  const checkpoint = events.at(-1)!.checkpoint!;
  assert.deepEqual(actions, ["Connect your wallet", "Register your community", "Install on this server"]);
  const proof = restart(view, checkpoint);
  await f.restart();
  const original: View = await f.state();
  const calls = f.hostedCalls();
  const input = () => parseDriverInput(JSON.stringify({ mode: "resume", pairingCode: "new-code",
    handoffDirectory: dir, checkpoint, commitment }));
  return { dir, f, options, events, browser, input, proof, original, calls };
}

test("one consumed original survives handback and re-pairing, with no earlier effect on resume", async (t) => {
  const fixture = await registeredFixture(t);
  const { dir, f, options, events, input, proof, original, calls } = fixture;
  let view = original;
  const browser: DriverBrowserSession = { ...fixture.browser,
    readState: async () => ({ ok: true, snapshot: { csrf: "private-csrf", view } }) };
  const attempt = () => runWizardDriverFlow({ ...options, browser: { ...browser,
    clickButtonAndWaitPopup: unexpected }, input: input() });
  view = original;
  assert.notEqual((await attempt()).exitCode, 0);
  for (const change of [
    ...(["serviceStopped", "agentStopped", "leaseReleased"] as const).map(field => {
      const handback = { ...proof.handback, [field]: false };
      return { handback, delivery: { ...proof.delivery, handbackDigest: hashJson(handback) } };
    }),
    { restart: { ...proof.restart, agentStartedFirst: false } },
    { restart: { ...proof.restart, serviceRunning: false } },
    { restart: { ...proof.restart, agentRunning: false } },
    { restart: { ...proof.restart, recordDigest: digest } },
    { delivery: { ...proof.delivery, commitment: digest } },
    { scope: { ...proof.scope, transactionHash: digest } },
  ]) {
    write(dir, "delivery", { ...proof, ...change });
    assert.notEqual((await attempt()).exitCode, 0);
  }
  write(dir, "delivery", proof);
  const replaced = await runWizardDriverFlow({ ...options, input: input(), browser: { ...browser,
    async submitPairingCode() {
      write(dir, "delivery", { ...proof, scope: { ...proof.scope, selectionDigest: digest } });
      return true;
    },
  } });
  assert.equal(replaced.reason, "handoff_unverified");
  write(dir, "delivery", proof);
  const op = original.enrollment.operations[0];
  for (const change of [
    { selection: { ...original.selection, controller: original.selection.publisher } },
    { installPlan: { ...original.installPlan, planDigest: "f".repeat(64) } },
    { enrollment: { ...original.enrollment, operations: [op, op] } },
    { enrollment: { ...original.enrollment, operations: [{ ...op, state: "dispatched" }] } },
    { enrollment: { ...original.enrollment, operations: [{ ...op, receipt: null }] } },
    { dns: { ...original.dns, routingAddresses: ["203.0.113.10", "203.0.113.11"] } },
    { dns: { ...original.dns, challenge: { ...original.dns.challenge, value: "replacement" } } },
    { activation: { prepared: true, transactionHash: digest } },
    { publishing: { authorized: true, pending: true } }, { busy: true }, { registrationRetryRequired: true },
  ]) {
    view = { ...original, ...change };
    assert.notEqual((await attempt()).exitCode, 0);
  }
  view = original;
  for (const change of [
    { observation: { ...original.observation, installationId: "other-host" } },
    { activation: { prepared: true, pending: false, live: false } },
  ]) {
    view = original;
    const drift = await runWizardDriverFlow({ ...options, input: input(), browser: { ...browser,
      async observeInstallation() {
        view = { ...original, revision: original.revision + 1, ...change };
        return true;
      },
      clickButtonAndWaitPopup: unexpected,
    } });
    assert.equal(drift.exitCode, 3);
  }
  view = original;
  let mounted = original.revision;
  let paired = false;
  const observed = await runWizardDriverFlow({ ...options, input: input(), browser: { ...browser,
    async submitPairingCode() { paired = true; return true; },
    async goto() { if (paired) mounted = view.revision; },
    async observeInstallation(snapshot) {
      assert.equal(snapshot.view.revision, original.revision);
      view = await f.send("installation-observe", {});
      return true;
    },
    async preparePublishing(snapshot) {
      assert.equal(mounted, original.revision + 1);
      assert.equal(snapshot.view.revision, mounted);
      const reply = await f.post("publishing-prepare", { ownerWallet: f.prepareInput.controller,
        rolesReviewed: true }, mounted);
      assert.equal(reply.status, 200);
      view = await f.state();
      return true;
    },
    clickButtonAndWaitPopup: unexpected,
  } });
  // The fixture issuer returned a different grant. No signature may be requested.
  assert(view.publishing);
  assert.notEqual(view.publishing.selection.grant.sha256, proof.scope.grantSha256);
  assert.equal(view.publishing.authorized, false);
  assert.equal(view.publishing.attached, false);
  assert.equal(f.attachmentEffects(), 0);
  assert.equal(observed.exitCode, 3);
  assert(!events.some(e => e.gate === "enable_publishing"));
  assert.equal(f.hostedCalls(), calls);
  assert.equal(f.applies(), 1);
  assert.equal(f.redeemDeliveries(), 1);
  assert.equal(f.broadcasts(), 1);
  assert.doesNotMatch(JSON.stringify(events), /private-|new-code|wizard-community|reviewed-admission/);
});

test("a committed unsigned HTTP prepare survives restart with one authorization and one attachment", async t => {
  const { dir, f, options, events, input, proof, calls } = await registeredFixture(t);
  // The fixture issuer owns the grant window. Seed an interrupted HTTP prepare
  // and simulate operator review using its persisted selection, before pairing.
  await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
  const saved = JSON.parse(readFileSync(f.signingJournal, "utf8"));
  assert.equal(saved.accepted, null);
  const { selectionDigest, admissionReference, grant } = saved.selection;
  const scope = { ...proof.scope, selectionDigest, admissionReference, grantSha256: grant.sha256 };
  const reviewed = { ...proof, scope };
  write(dir, "delivery", reviewed);
  let current: View = await f.state();
  const original = current.publishing;
  let pairs = 0, prompts = 0, observations = 0, interrupt = true;
  const posts: string[] = [];
  const run = (packet = input()) => {
    const gate = createDriverPostGate();
    let verify: Parameters<DriverBrowserSession["allowMutations"]>[1];
    let mounted = -1;
    const browser: DriverBrowserSession = {
      ...base,
      allowMutations(mode, check) { gate.set(mode); verify = check; },
      async submitPairingCode() { pairs++; return true; },
      async goto() { mounted = current.revision; },
      async currentHeading() { return current.publishing?.attached ? "Your community is live" : "Turn on publishing"; },
      async readState() {
        if (interrupt && observations === 1) return { ok: false, status: 503 };
        return { ok: true, snapshot: { csrf: "private-csrf", view: current } };
      },
      async observeInstallation(snapshot) {
        assert.equal(snapshot.view.revision, current.revision);
        observations++;
        current = await f.send("installation-observe", {});
        return true;
      },
      async clickButtonAndWaitPopup(label, _timeout, checkpoint) {
        assert.equal(label, "Approve");
        assert(checkpoint);
        assert.equal(await gate.permit("publishing-authorize", async () => true), false);
        await checkpoint(() => true);
        assert.equal(mounted, current.revision);
        assert.deepEqual(current.publishing, original);
        prompts++;
        const { typedData, requestDigest } = current.publishing;
        const signature = await f.sign(typedData);
        for (const action of ["publishing-authorize", "publishing-attach"]) {
          assert(await gate.permit(action, async () => verify!(current, action)));
          posts.push(action);
          current = await f.send(action, action === "publishing-authorize" ? { signature, requestDigest, reviewed: true } : {});
        }
        return true;
      },
    };
    return runWizardDriverFlow({ ...options, browser, input: packet, emit(event) {
      if (event.event === "hold" && event.step === "health") {
        assert.equal(current.publishing.attached, true);
        write(dir, "health", { checkpoint: event.checkpoint, scope,
          attach: { action: "attach", commitment }, health: { action: "health", commitment } });
      }
      options.emit(event);
    } });
  };
  assert.equal((await run()).reason, "connection_lost");
  assert.equal(prompts, 0);
  await f.restart();
  interrupt = false;
  const state: View = await f.state();
  assert.deepEqual(state.publishing, original);
  current = state;
  for (const change of [{ scope: { ...scope, selectionDigest: digest } },
    { scope: { ...scope, grantSha256: digest } },
    { restart: { ...proof.restart, evidenceDigest: hashText("other restart") } }]) {
    write(dir, "delivery", { ...reviewed, ...change });
    assert.equal((await run()).reason, "handoff_unverified");
  }
  write(dir, "delivery", { ...reviewed, seal: { ...proof.seal, commitment: digest },
    delivery: { ...proof.delivery, commitment: digest } });
  assert.equal((await run({ ...input(), commitment: digest })).reason, "handoff_unverified");
  assert.equal(pairs, 1);
  write(dir, "delivery", reviewed);
  for (const publishing of [null, ...[{ pending: true }, { authorized: true }, { attached: true },
    { grantAttached: true }, { activationPending: true }, { live: false },
    { selection: { ...original.selection, selectionDigest: digest } },
    { requestDigest: digest }].map(change => ({ ...original, ...change }))]) {
    current = { ...state, publishing };
    assert.equal((await run()).exitCode, 3);
  }
  assert.equal(observations, 1);
  assert.equal(prompts, 0);
  current = state;
  assert.equal((await run()).exitCode, 0);
  assert.equal((await run()).reason, "handoff_unverified");
  assert.equal(observations, 2);
  assert.equal(prompts, 1);
  assert.deepEqual(posts, ["publishing-authorize", "publishing-attach"]);
  assert.equal(events.filter(e => e.gate === "enable_publishing").length, 1);
  assert.equal(f.attachmentEffects(), 1);
  assert.equal(f.hostedCalls(), calls);
  assert.equal(f.applies(), 1);
  assert.equal(f.redeemDeliveries(), 1);
  assert.equal(f.broadcasts(), 1);
  const attached = JSON.parse(readFileSync(f.signingJournal, "utf8"));
  assert.deepEqual(attached.selection, saved.selection);
  assert.deepEqual(attached.accepted.authorization, saved.authorization);
});
