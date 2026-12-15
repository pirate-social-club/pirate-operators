import test from "node:test";
import assert from "node:assert/strict";
import { runWizardDriverFlow, type DriverBrowserSession } from "../harness/wizard-driver-flow.ts";
import type { DriverEvent } from "../harness/wizard-driver-protocol.ts";

// Recorded stages only. No signing transport, signature values or controller.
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
  activation: { live: false },
};
const selected = { ...fresh, phase: "prepared", selection: { name: "private-input" } };
const plan = { ...selected, controllerAuthorized: true, installPlan: {} };
const running = { ...plan, installationApproved: true, observation: { state: "running" } };
const publishing = {
  ...running,
  publishing: { authorized: true, attached: true, live: true },
  activation: { prepared: true, live: false },
};
const stages = [
  ["Connect your wallet", fresh],
  ["Register your community", { ...selected, enrollmentStep: "approve" }],
  ["Install on this server", plan],
  ["Turn on publishing", running],
  ["Turn on Study, Karaoke, and Dance", publishing],
  ["Your community is live", { ...publishing, activation: { live: true } }],
] as const;

async function drive(outcome: "confirmed" | "timeout" | "blocked" | "ambiguous") {
  const events: DriverEvent[] = [],
    actions: string[] = [];
  let index = 0,
    open = false,
    reads = 0;
  const unexpected = async (): Promise<never> => assert.fail("unexpected setup operation");
  const browser: DriverBrowserSession = {
    allowMutations: () => {},
    goto: async () => {},
    hasPairingForm: async () => true,
    submitPairingCode: async () => true,
    currentHeading: async () => stages[index]![0],
    hasStoppedAlert: async () => false,
    fillField: unexpected,
    clickButton: unexpected,
    clickButtonAndWaitAction: unexpected,
    close: async () => {},
    async clickButtonAndWaitPopup(label) {
      assert.equal(open, false);
      actions.push(label);
      open = outcome !== "blocked";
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
      const view =
        open && outcome === "ambiguous" ? { ...fresh, installationUnconfirmed: true } : stages[index]![1];
      return { ok: true, snapshot: { csrf: "private-csrf", view } };
    },
  };
  const result = await runWizardDriverFlow({
    origin: "http://127.0.0.1:8000",
    input: { mode: "fresh", pairingCode: "private-code" },
    sound: true,
    promptTimeoutMs: outcome === "timeout" ? 10 : 2000,
    stepTimeoutMs: 1000,
    pollIntervalMs: 1,
    browser,
    emit: (event) => events.push(event),
    notify: async (notice) => {
      assert(open);
      assert(notice.sound);
      assert(notice.body.length > 15);
      actions.push("notify");
      return true;
    },
  });
  assert.doesNotMatch(JSON.stringify(events), /private-/);
  return { result, events, actions };
}

test("only an opened prompt triggers an alert and each approval waits for server confirmation", async () => {
  const { result, events, actions } = await drive("confirmed");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(actions, ["Connect wallet", "notify", ...Array(4).fill(["Approve", "notify"]).flat()]);
  assert.deepEqual(
    events.filter((e) => e.event === "waiting").map((e) => e.gate),
    ["connect_wallet", "register_community", "install_server", "enable_publishing", "activate_activities"],
  );
  assert(events.some((e) => e.event === "progress" && e.step === "wait_install"));
  assert.equal(events.at(-1)?.event, "complete");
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

test("an address chooser with multiple protocols still uses only the Web2 domain route", async () => {
  const screens = [
    "Name your community",
    "Domains",
    "Add a domain",
    "Connect your domain",
    "Domains",
    "Connect storage",
  ];
  let screen = 0;
  const actions: string[] = [];
  const unexpected = async (): Promise<never> => assert.fail("unexpected operation");
  const browser: DriverBrowserSession = {
    allowMutations: () => {},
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
      snapshot: { csrf: "fixture", view: { ...fresh, dns: { control: screen >= 4 ? "verified" : "pending" } } },
    }),
  };
  const result = await runWizardDriverFlow({
    origin: "http://127.0.0.1:8000",
    input: { mode: "fresh", pairingCode: "fixture", communityName: "Test", domain: "music.example" },
    sound: false,
    promptTimeoutMs: 1000,
    stepTimeoutMs: 1000,
    pollIntervalMs: 1,
    browser,
    emit: () => {},
    notify: unexpected,
  });
  assert.equal(result.reason, "missing_input");
  assert.deepEqual(actions, ["identity-save", "Add Web2 domain", "dns-select", "dns-check", "Continue"]);
});
