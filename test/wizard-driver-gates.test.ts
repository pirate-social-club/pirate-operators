import test from "node:test";
import assert from "node:assert/strict";
import { runWizardDriverFlow, type DriverBrowserSession } from "../harness/wizard-driver-flow.ts";
import { launchManagedMachine } from "../harness/managed-machine.ts";
import { managedMachineFixture } from "./fixtures/managed-machine.ts";
import type { DriverEvent } from "../harness/wizard-driver-protocol.ts";

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashJson, hashText } from "../packages/community/common.ts";

// Recorded stages and operator attestations only. No signing transport or signatures.
const h = hashText;
const controller = "0x" + "1".repeat(40), publisher = "0x" + "2".repeat(40);
const selection = { name: "private-input", origin: "https://music.example", communityId: h("community"),
  controller, publisher, installationId: h("directory-install"), configurationUri: "ipfs://fixture" };
const message = { expiresAt: String(Math.floor(Date.now() / 1000) + 1800), controller, publisher, origin: selection.origin, installationId: selection.installationId,
  configurationUri: selection.configurationUri, enrollmentId: h("enrollment"), communityKey: h("key"),
  policyHash: h("policy"), noticeSha256: h("notice"), registrationCommitment: h("commitment") };
const domain = { chainId: 6343, verifyingContract: "0x" + "3".repeat(40) };
const host = { installationId: "private-host", planId: "web2-" + message.enrollmentId.slice(2),
  planDigest: "a".repeat(64) };
const receipt = { transactionHash: h("transaction"), blockHash: h("block"), blockNumber: "13" };
const policy = { version: "fixture", sha256: h("policy") };
const grant = {
  communityId: selection.communityId, ownerWallet: controller, communityOrigin: selection.origin,
  destination: { publisher, chainId: 6343 }, policy, validFrom: 1, expiresAt: 4_000_000_000,
};
const scope = { ...host, communityId: selection.communityId, transactionHash: receipt.transactionHash,
  profileHash: h("profile"), grantSha256: hashJson(grant), selectionDigest: h("selection"),
  admissionReference: "private-admission", pinCustody: "community" };
const sealDigest = h("seal");
const dns = { selection: { hostname: "music.example", name: selection.name }, serverIpv4: "203.0.113.10",
  challenge: { txtName: "_pirate-challenge.music.example", value: "private-txt", expiresAt: Date.now() + 600000 },
  control: "verified", verifiedHostname: "music.example", routing: "answers", routingAddresses: ["203.0.113.10"] };
const idle = { prepared: false, live: false, pending: false, transactionHash: null, confirmedOnChain: false };
const fresh = {
  schema: "pirate.web2-wizard-view/1",
  phase: "empty",
  busy: false,
  selection: null,
  communityAddress: null,
  observation: null,
  publishing: null,
  installPlan: null,
  enrollment: null,
  installationApproved: false,
  installationUnconfirmed: false,
  registrationRetryRequired: false,
  revision: 1, activation: idle, dns, controllerAuthorized: false, installationAvailable: true,
  policy: { chainId: 6343, serviceOrigin: "https://service.example", controllerInitialWei: "0", publisherInitialWei: "0" },
  signingOrigin: "https://wallet.example", serverPublisher: { address: publisher, custodyBindingDigest: h("custody") },
  fundingAvailable: false, fundingAuthorized: false,
};
const selected = { ...fresh, phase: "prepared", selection, challenge: { domain, message } };
const plan = { ...selected, controllerAuthorized: true, enrollmentStep: "install",
  installPlan: { ...host, binding: { planId: host.planId, generation: 1 },
    summary: { ...selection, registrationTransaction: null } } };
const running = { ...plan, phase: "running", enrollmentStep: "registered", installationApproved: true,
  installationReselectionAvailable: true, observation: { ...host, state: "running" },
  enrollment: { enrollmentId: message.enrollmentId, communityId: selection.communityId,
    installationId: selection.installationId, configurationUri: selection.configurationUri,
    operations: [{ kind: "registration", state: "consumed", transactionHash: receipt.transactionHash, receipt }] } };
const authorization = {
  schema: "pirate.owner-publishing-authorization/2", communityId: selection.communityId, ownerWallet: controller,
  policy, validFrom: grant.validFrom, expiresAt: grant.expiresAt,
};
// Independent wire example for the native request shown on the remounted page.
const typedData = {
  domain: { name: "Pirate Owner Publishing Authorization", version: "2", ...domain },
  primaryType: "OwnerPublishingAuthorization",
  types: {
    OwnerPublishingAuthorization: [
      { name: "schema", type: "string" },
      { name: "communityId", type: "bytes32" },
      { name: "ownerWallet", type: "address" },
      { name: "policyVersion", type: "string" },
      { name: "policySha256", type: "bytes32" },
      { name: "validFrom", type: "uint64" },
      { name: "expiresAt", type: "uint64" },
    ],
  },
  message: {
    schema: authorization.schema, communityId: selection.communityId, ownerWallet: controller,
    policyVersion: policy.version, policySha256: policy.sha256, validFrom: "1", expiresAt: "4000000000",
  },
};
const prepared = {
  authorized: false, attached: false, grantAttached: false, live: true, pending: false, activationPending: false,
  authorization, typedData, requestDigest: hashJson(typedData),
  selection: { selectionDigest: scope.selectionDigest, grant: { sha256: scope.grantSha256, ...grant } },
};
const publishing = {
  ...running,
  publishing: { ...prepared, authorized: true, attached: true, grantAttached: true },
  activation: { ...idle, prepared: true, requestDigest: h("batch"), batch: {} },
};
function ready(dir: string, step: string, value: unknown) {
  writeFileSync(join(dir, step + "-ready.json"), JSON.stringify(value), { mode: 0o600 });
}
const stages = [
  ["Connect your wallet", fresh],
  ["Register your community", { ...selected, enrollmentStep: "approve" }],
  ["Install on this server", plan],
  ["Turn on publishing", running],
  ["Turn on Study, Karaoke, and Dance", publishing],
  ["Your community is live", { ...publishing, activation: { ...publishing.activation, live: true, confirmedOnChain: true, transactionHash: h("activity") } }],
] as const;

async function drive(outcome: "confirmed" | "timeout" | "blocked" | "ambiguous",
  fault?: "sessionAlert" | "ordinaryAlert" | "driver401" | "driver403" | "driverZero" | "driverDrift" | "markerRace" | "lost" | "popup" | "directory" | "wallet" | "digest" | "early" | "routing" | "expired" | "activation" | "grant" | "hash" | "review" | "nonce" | "stale" | "arm" | "closed" | "unsafe" | "health" | "observe" | "selection",
  machine?: { commitment: string; seal: unknown; attach: unknown; health: unknown }) {
  const commitment = machine?.commitment ?? h("managed-install");
  const receipts = machine ?? {
    seal: { action: "seal", commitment, sealDigest },
    attach: { action: "attach", commitment },
    health: { action: "health", commitment: fault === "health" ? h("other") : commitment },
  };
  const dir = mkdtempSync(join(tmpdir(), "driver-gates-"));
  let observed = false, reviewed = false, health = false, remounted = false, mountedRevision = 1;
  let checkingPrompt = false, alertVisible = false;
  let revision = 1, preparations = 0, observations = 0;
  const events: DriverEvent[] = [],
    actions: string[] = [];
  let index = 0,
    open = false,
    reads = 0;
  const unexpected = async (): Promise<never> => assert.fail("unexpected setup operation");
  const browser: DriverBrowserSession = {
    allowMutations: () => {},
    activationHeld: () => index === 4 && !remounted,
    observeInstallation: async () => { observations++; revision++; observed = true; return fault !== "observe"; },
    async preparePublishing(snapshot) {
      assert.equal(snapshot.view.revision, 2);
      assert.equal(mountedRevision, 2);
      preparations++;
      revision++;
      reviewed = true;
      return fault !== "lost";
    },
    goto: async () => {
      mountedRevision = revision;
      if (index === 4) remounted = true;
    },
    hasPairingForm: async () => true,
    submitPairingCode: async () => true,
    currentHeading: async () => {
      if (alertVisible && fault === "sessionAlert") return "Setup session ended";
      return index === 4 && !remounted ? "Setup stopped" : stages[index]![0];
    },
    async hasStoppedAlert() {
      // The paired page transitions after the heading was sampled. Both
      // a session-ended page and an inline approval error expose an alert.
      if (index === 3 && open && (fault === "sessionAlert" || fault === "ordinaryAlert")) alertVisible = true;
      return alertVisible;
    },
    fillField: unexpected,
    clickButton: unexpected,
    clickButtonAndWaitAction: unexpected,
    close: async () => {},
    async clickButtonAndWaitPopup(label, _timeout, checkpoint) {
      assert.equal(open, false);
      if (index === 3) {
        assert(observed && reviewed && mountedRevision === revision);
        assert(checkpoint);
        // Even a lost commit after navigation release must spend the prompt.
        checkingPrompt = true;
        if (fault === "markerRace") writeFileSync(join(dir, "publishing-prompt.json"), "", { flag: "wx", mode: 0o600 });
        try { await checkpoint(() => true); }
        catch { return false; }
        finally { checkingPrompt = false; }
      } else assert.equal(checkpoint, undefined);
      if (index === 4) assert(!health && remounted);
      actions.push(label);
      open = outcome !== "blocked" && !(index === 3 && fault === "popup");
      return open;
    },
    promptClosed: () => open && outcome === "confirmed" && index === 2 && reads >= 1,
    async readState() {
      if (open && outcome === "confirmed" && index === 2 && reads === 0) {
        reads = 1;
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...plan, busy: true } } };
      }
      if (open && outcome === "confirmed" && ++reads === 2) {
        index++;
        open = false;
        reads = 0;
      }
      if (fault === "early" && index === 0)
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...fresh, activation: { ...idle, pending: true } } } };
      if (fault === "routing" && index === 0)
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...fresh, dns: { ...dns, routingAddresses: [] } } } };
      if (fault === "expired" && index === 2)
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...plan,
          challenge: { domain, message: { ...message, expiresAt: "1" } } } } };
      if (checkingPrompt && (fault === "driver401" || fault === "driver403"))
        return { ok: false, status: fault === "driver401" ? 401 : 403 };
      if (index === 3 && observed) {
        const p = structuredClone(prepared);
        if (fault === "grant") p.selection.grant.ownerWallet = publisher;
        if (fault === "directory") p.typedData.domain.verifyingContract = publisher;
        if (fault === "wallet") p.typedData.message.ownerWallet = publisher;
        p.requestDigest = fault === "digest" ? h("wrong digest") : hashJson(p.typedData);
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...running,
          activation: fault === "activation" ? { ...idle, pending: true } : idle,
          publishing: reviewed ? p : null, revision: checkingPrompt && fault === "driverDrift" ? revision + 1 : revision },
          sessionRemainingSeconds: checkingPrompt && fault === "driverZero" ? 0 : undefined } };
      }
      const view =
        open && outcome === "ambiguous" ? { ...fresh, installationUnconfirmed: true } : stages[index]![1];
      if ((fault === "selection" && index === 4) || (fault === "stale" && health))
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...publishing,
          publishing: { ...publishing.publishing, selection: { ...publishing.publishing.selection,
            selectionDigest: h("other") } } } } };
      if (index === 4 && !remounted)
        return { ok: true, snapshot: { csrf: "private-csrf", view: { ...publishing, activation: idle, revision: 2 } } };
      return { ok: true, snapshot: { csrf: "private-csrf", view: observed ? { ...view, revision: 2 } : view } };
    },
  };
  const options = {
    origin: "http://127.0.0.1:8000",

    sound: true,
    promptTimeoutMs: outcome === "timeout" ? 10 : 2000,
    stepTimeoutMs: 1000,
    pollIntervalMs: 1,
    browser,
    emit(event: DriverEvent) {
      events.push(event);
      if (event.event !== "hold") return;
      const { step, checkpoint } = event;
      if (step === "enrollment" || step === "registration") {
        const binding = { scope: "service-wide",
          target: { prefix: "fixture", accountId: "a".repeat(32), workerId: "fixture-worker",
            databaseId: "fixture-database", packageDigest: hashText("package") },
          hostPolicyHash: hashText("host-policy"), issuerHash: hashText("issuer"),
          configurationSha256: hashText("configuration"), registrar: "0x" + "4".repeat(40), registrarRevision: "9",
          origin: selection.origin, hostInstallationId: host.installationId,
          serviceOrigin: fresh.policy.serviceOrigin, communityId: selection.communityId,
          directoryInstallationId: selection.installationId, controller, publisher, chainId: 6343,
          directory: domain.verifyingContract, enrollmentId: message.enrollmentId, communityKey: message.communityKey,
          configUri: selection.configurationUri, commitment: message.registrationCommitment,
          policyHash: message.policyHash, noticeSha256: message.noticeSha256 };
        const report = { binding, review: h("review"), pending: null, originalHash: null };
        ready(dir, step, { checkpoint, report: step === "enrollment"
          ? { ...report, phase: fault === "arm" ? "disarmed" : "armed" }
          : { ...report, pending: { nonce: fault === "nonce" ? 2 : 1, requestHash: h("request") },
            review: fault === "review" ? h("other") : report.review, phase: fault === "closed" ? "contained" : "closed",
            registration: { ...receipt, communityId: selection.communityId, nonce: 1,
              safeBlockNumber: fault === "unsafe" ? "12" : "13", safeBlockHash: fault === "hash" ? h("wrong") : receipt.blockHash } } });
      }
      if (step === "health") {
        ready(dir, step, { checkpoint, scope, attach: receipts.attach, health: receipts.health });
        health = true;
      }
    },
    notify: async (notice: { sound: boolean; body: string }) => {
      assert(open);
      assert(notice.sound);
      assert(notice.body.length > 15);
      actions.push("notify");
      return true;
    },
  };
  try {
    let result = await runWizardDriverFlow({ ...options, input: { mode: "fresh", pairingCode: "private-code",
      handoffDirectory: dir, domain: "music.example", communityName: selection.name } });
    if (result.exitCode === 5) {
      const checkpoint = events.at(-1)!.checkpoint!;
      const handback = { schema: "pirate.managed-install-handback/1", installationId: host.installationId,
        serviceStopped: true, agentStopped: true, leaseReleased: true, evidenceDigest: h("stop") };
      const files = { recordDigest: h("record"), credentialDigest: h("role") };
      ready(dir, "delivery", { checkpoint, handback, scope, seal: receipts.seal,
        delivery: { commitment, sealDigest, handbackDigest: hashJson(handback), ...files },
        restart: { ...files, agentStartedFirst: true, serviceRunning: true, agentRunning: true, evidenceDigest: h("restart") } });
      const resume = () => runWizardDriverFlow({ ...options, input: { mode: "resume", pairingCode: "new-code",
        handoffDirectory: dir, checkpoint, commitment } });
      result = await resume();
      if (fault === "lost" || fault === "popup") {
        assert.equal(result.reason, fault === "lost" ? "handoff_unverified" : "popup_blocked");
        assert.equal(preparations, 1);
        result = await resume();
        assert.equal(preparations, 1);
        assert.equal(observations, fault === "lost" ? 2 : 1);
      }
    }
    assert.doesNotMatch(JSON.stringify(events), /private-/);
    return { result, events, actions, spent: existsSync(join(dir, "publishing-prompt.json")) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("only an opened prompt triggers an alert and each approval waits for server confirmation", async () => {
  const { result, events, actions } = await drive("confirmed");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(events.filter(e => e.event === "hold").map(e => e.step),
    ["enrollment", "registration", "delivery", "health"]);
  assert.deepEqual(actions, ["Connect wallet", "notify", ...Array(4).fill(["Approve", "notify"]).flat()]);
  assert.deepEqual(
    events.filter((e) => e.event === "waiting").map((e) => e.gate),
    ["connect_wallet", "register_community", "install_server", "enable_publishing", "activate_activities"],
  );
  assert(events.some((e) => e.event === "progress" && e.step === "wait_install"));
  assert.equal(events.at(-1)?.event, "complete");
});

test("intact machine receipts admit publishing and activation only for the matching handoffs", async t => {
  const { config, commitment, projectId, cloudTokenId, signer, target } = await managedMachineFixture(t);
  const now = Date.now(), validUntilMs = now + 960_000;
  // Simulate custody and child stdout only. Delivery and restart remain separate operator evidence.
  async function launch(operation: "seal" | "attach" | "health") {
    const targetDigest = hashJson({ ...target, operation });
    const approval = { scope: "existing-only", commitment, targetDigest, projectId, cloudTokenId, validUntilMs };
    return launchManagedMachine({
      operation, config, commitment, projectId, signer: operation === "seal" ? signer : undefined,
    }, {
      now: () => now,
      async login() {
        return {
          check(end) { assert.equal(end, now + 900_000); },
          async read({ secretName }) {
            return secretName === "MANAGED_ACCESS_APPROVAL_" + operation.toUpperCase()
              ? JSON.stringify(approval) : "fixture-" + secretName;
          },
        };
      },
      async verify() {
        return Response.json({ success: true, errors: [], result: {
          status: "active", id: cloudTokenId, expires_on: new Date(validUntilMs).toISOString(),
        } });
      },
      async dispatch(request, env) {
        assert.equal(request.operation, operation);
        assert.equal(env.PIRATE_M4_TARGET_DIGEST, targetDigest);
        return JSON.stringify({ action: operation, commitment, ...(operation === "seal" ? { sealDigest } : {}) });
      },
    });
  }
  const seal = await launch("seal"), attach = await launch("attach"), health = await launch("health");
  const machine = { commitment, seal, attach, health };
  const accepted = await drive("confirmed", undefined, machine);
  assert.equal(accepted.result.exitCode, 0);
  const events = JSON.stringify(accepted.events);
  for (const digest of [commitment, sealDigest, seal.targetDigest, attach.targetDigest, health.targetDigest]) {
    assert(!events.includes(digest));
  }

  for (const [change, approvals] of [
    [{ seal: { operation: "seal", commitment, targetDigest: seal.targetDigest, sealDigest } }, 2],
    [{ seal: { ...seal, commitment: h("other") } }, 2],
    [{ seal: { ...seal, sealDigest: h("other") } }, 2],
    [{ attach: health }, 4],
    [{ attach: { ...attach, commitment: h("other") } }, 4],
    [{ health: attach }, 4],
  ] as const) {
    const { result, actions } = await drive("confirmed", undefined, { ...machine, ...change });
    assert.equal(result.reason, "handoff_unverified");
    assert.equal(actions.filter(action => action === "Approve").length, approvals);
  }
});

test("a replaced native message or digest cannot open Approval 3, even with a self-consistent digest", async () => {
  for (const fault of ["wallet", "directory", "digest"] as const) {
    const { result, actions } = await drive("confirmed", fault);
    assert.equal(result.exitCode, 3, fault);
    assert.deepEqual(actions, ["Connect wallet", "notify", "Approve", "notify", "Approve", "notify"], fault);
  }
});

test("an alert appearing during publishing preserves session expiry and still blocks ordinary errors", async () => {
  for (const fault of ["sessionAlert", "ordinaryAlert"] as const) {
    const { result, events, spent } = await drive("confirmed", fault);
    assert.equal(result.reason, fault === "sessionAlert" ? "session_ended" : "setup_stopped");
    assert.equal(events.at(-1)?.step, "approve_publish");
    assert.equal(events.filter(event => event.gate === "enable_publishing").length, 1);
    assert(spent);
  }
});

test("the final driver read distinguishes expired pairing from changed handoff before navigation", async () => {
  for (const fault of ["driver401", "driver403", "driverZero", "driverDrift", "markerRace"] as const) {
    const { result, events, actions, spent } = await drive("confirmed", fault);
    assert.equal(result.reason, fault === "driverDrift" || fault === "markerRace" ? "handoff_unverified" : "session_ended", fault);
    assert.equal(events.at(-1)?.step, "approve_publish");
    assert.equal(spent, fault === "markerRace");
    assert.deepEqual(actions, ["Connect wallet", "notify", "Approve", "notify", "Approve", "notify"]);
    assert(!events.some(event => event.gate === "enable_publishing"));
  }
});

test("a lost prepare reply allows only the saved unsigned request, a possible popup forbids replay", async () => {
  const recovered = await drive("confirmed", "lost");
  assert.equal(recovered.result.exitCode, 0);
  assert.deepEqual(recovered.actions, ["Connect wallet", "notify", ...Array(4).fill(["Approve", "notify"]).flat()]);
  const stopped = await drive("confirmed", "popup");
  assert.equal(stopped.result.reason, "handoff_unverified");
  assert.deepEqual(stopped.actions, ["Connect wallet", "notify", "Approve", "notify", "Approve", "notify", "Approve"]);
});

test("operator evidence cannot advance a different original or substitute containment for safety", async () => {
  for (const fault of ["early", "routing", "expired", "activation", "grant", "arm", "closed", "unsafe", "hash", "review", "nonce", "observe", "selection", "health", "stale"] as const) {
    const { result, events } = await drive("confirmed", fault);
    assert.equal(result.exitCode, 3, fault);
    assert.equal(events.filter(e => e.event === "waiting").length,
      fault === "routing" || fault === "early" ? 0 : fault === "expired" || fault === "arm" ? 2 : fault === "health" || fault === "stale" ? 5 : fault === "selection" ? 4 : 3, fault);
  }
});

test("blocked, unanswered and ambiguous prompts never cause a second attempt", async () => {
  for (const outcome of ["blocked", "timeout", "ambiguous"] as const) {
    const { result, actions } = await drive(outcome);
    assert.deepEqual(actions, outcome === "blocked" ? ["Connect wallet"] : ["Connect wallet", "notify"]);
    assert.equal(
      result.reason,
      { blocked: "popup_blocked", timeout: "prompt_timeout", ambiguous: "unconfirmed_installation_effect" }[
        outcome
      ],
    );
  }
});

test("an address chooser with multiple protocols still uses only the Web2 domain route", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "driver-dns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const screens = [
    "Name your community",
    "Connect storage",
    "Domains",
    "Add a domain",
    "Connect your domain",
    "Domains",
    "Connect speech",
  ];
  let screen = 0;
  const actions: string[] = [];
  const unexpected = async (): Promise<never> => assert.fail("unexpected operation");
  const browser: DriverBrowserSession = {
    allowMutations: () => {},
    activationHeld: () => false,
    observeInstallation: unexpected,
    preparePublishing: unexpected,
    goto: async () => {},
    hasPairingForm: async () => true,
    submitPairingCode: async () => true,
    currentHeading: async () => screens[screen]!,
    hasStoppedAlert: async () => false,
    fillField: async () => {},
    clickButton: async (label) => {
      actions.push(label);
      screen++;
    },
    clickButtonAndWaitAction: async (_, action) => {
      actions.push(action);
      screen++;
      return { ok: true, status: 200 };
    },
    clickButtonAndWaitPopup: unexpected,
    promptClosed: () => false,
    close: async () => {},
    readState: async () => ({
      ok: true,
      snapshot: { csrf: "fixture", view: { ...fresh, mediaStorage: { state: screen < 2 ? "empty" : "saved" },
        dns: screen < 4 ? null : { ...dns, selection: { ...dns.selection, name: "Test" },
        control: screen >= 5 ? "verified" : "pending", verifiedHostname: screen >= 5 ? "music.example" : null } } },
    }),
  };
  const result = await runWizardDriverFlow({
    origin: "http://127.0.0.1:8000",
    input: { mode: "fresh", pairingCode: "fixture", communityName: "Test", domain: "music.example", handoffDirectory: dir,
      filebaseKey: "fixture-storage-key" },
    sound: false,
    promptTimeoutMs: 1000,
    stepTimeoutMs: 1000,
    pollIntervalMs: 1,
    browser,
    emit(event) {
      if (event.event === "hold" && event.step === "dns") {
        actions.push("operator");
        ready(dir, "dns", { checkpoint: event.checkpoint });
      }
    },
    notify: unexpected,
  });
  assert.equal(result.reason, "missing_input");
  assert.deepEqual(actions, ["identity-save", "storage-save", "Add Web2 domain", "dns-select", "operator", "dns-check", "Continue"]);
});
