import assert from "node:assert/strict";
import { test } from "node:test";
import { formatWaitElapsed, type ProgressFacts, waitProgress } from "../src/setup/setup-progress.ts";

const reg = (state: string) => ({ kind: "registration" as const, state });
const topup = (state: string) => ({ kind: "topup" as const, state });
const REG = ["Recording your community", "Waiting for the network to confirm"];
const FUNDED = [...REG, "Topping up network fees"];
const ACTIVITIES = [
  "Transaction submitted",
  "Confirming the transaction on the network",
  "Turning on activities on your server",
];

test("setup waits list only steps a recorded runner fact places", () => {
  const cases: Array<[string, Parameters<typeof waitProgress>[0], ProgressFacts, ReturnType<typeof waitProgress>]> = [
    // Installing: only a starting host places the install.
    ["install in flight, nothing observed", "installing", { observation: null }, undefined],
    ["host prepared", "installing", { observation: { state: "prepared" } }, undefined],
    ["host unavailable", "installing", { observation: { state: "unavailable" } }, undefined],
    ["host starting", "installing", { observation: { state: "starting" } }, { steps: ["Setting up the app", "Starting it"], current: 1 }],
    // Registering: no recorded registration is indistinguishable (sending, lost, unconfirmed).
    ["no registration", "registering", { operations: [], fundedRecipients: 2 }, undefined],
    ["registration reverted", "registering", { operations: [reg("reverted")] }, undefined],
    ["registration signed, unfunded policy", "registering", { operations: [reg("signed")] }, { steps: REG, current: 0 }],
    ["registration planned", "registering", { operations: [reg("planned")], fundedRecipients: 2 }, { steps: FUNDED, current: 0 }],
    ["registration dispatched", "registering", { operations: [reg("dispatched")], fundedRecipients: 2 }, { steps: FUNDED, current: 1 }],
    ["consumed, no top-up yet", "registering", { operations: [reg("consumed")], fundedRecipients: 2 }, { steps: FUNDED, current: 2 }],
    ["consumed, one recipient short", "registering", { operations: [reg("consumed"), topup("consumed")], fundedRecipients: 2 }, { steps: FUNDED, current: 2 }],
    ["consumed, a top-up dispatched", "registering", { operations: [reg("consumed"), topup("consumed"), topup("dispatched")], fundedRecipients: 2 }, { steps: FUNDED, current: 2 }],
    ["everything consumed", "registering", { operations: [reg("consumed"), topup("consumed"), topup("consumed")], fundedRecipients: 2 }, { steps: FUNDED, current: 3 }],
    ["consumed, unfunded policy", "registering", { operations: [reg("consumed")], fundedRecipients: 0 }, { steps: REG, current: 2 }],
    // Activity activation lists steps only once a transaction is durably saved.
    ["activities without tx", "activating-activities", { activation: { transactionHash: null, confirmedOnChain: false, waitingForSafeBlock: false, pending: false, live: false } }, undefined],
    ["activities waiting for safe block", "activating-activities", { activation: { transactionHash: "0x" + "1".repeat(64), confirmedOnChain: false, waitingForSafeBlock: true, pending: true, live: false } }, { steps: ACTIVITIES, current: 1 }],
    ["activities confirmed on chain, restarting host", "activating-activities", { activation: { transactionHash: "0x" + "1".repeat(64), confirmedOnChain: true, waitingForSafeBlock: false, pending: true, live: false } }, { steps: ACTIVITIES, current: 2 }],
    ["activities live", "activating-activities", { activation: { transactionHash: "0x" + "1".repeat(64), confirmedOnChain: true, waitingForSafeBlock: false, pending: false, live: true } }, { steps: ACTIVITIES, current: 3 }],
    // Activation and the other waits have no separable runner facts.
    ["activation pending", "activating", { observation: { state: "running" } }, undefined],
    ["preparing", "preparing", {}, undefined],
    ["resuming", "resuming", {}, undefined],
  ];
  for (const [name, kind, facts, expected] of cases) assert.deepEqual(waitProgress(kind, facts), expected, name);
});

test("formatWaitElapsed formats non-negative seconds as m:ss and clamps invalid values", () => {
  const cases: Array<[string, number, string]> = [
    ["zero", 0, "0:00"],
    ["negative zero", -0, "0:00"],
    ["negative", -12, "0:00"],
    ["NaN", Number.NaN, "0:00"],
    ["positive infinity", Number.POSITIVE_INFINITY, "0:00"],
    ["negative infinity", Number.NEGATIVE_INFINITY, "0:00"],
    ["sub-second", 0.9, "0:00"],
    ["single-digit seconds", 5, "0:05"],
    ["fifty-nine seconds", 59, "0:59"],
    ["one minute", 60, "1:00"],
    ["minutes and seconds", 83, "1:23"],
    ["fractional seconds floor", 83.9, "1:23"],
    ["double-digit minutes", 724, "12:04"],
    ["over one hour stays m:ss", 3661, "61:01"],
  ];
  for (const [name, input, expected] of cases) assert.equal(formatWaitElapsed(input), expected, name);
});
