import assert from "node:assert/strict";
import { test } from "node:test";
import { type ProgressFacts, waitProgress } from "../src/setup/setup-progress.ts";

const reg = (state: string) => ({ kind: "registration" as const, state });
const topup = (state: string) => ({ kind: "topup" as const, state });
const REG = ["Recording your community", "Waiting for the network to confirm"];
const FUNDED = [...REG, "Topping up network fees"];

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
    // Activation and the other waits have no separable runner facts.
    ["activation pending", "activating", { observation: { state: "running" } }, undefined],
    ["preparing", "preparing", {}, undefined],
    ["resuming", "resuming", {}, undefined],
  ];
  for (const [name, kind, facts, expected] of cases) assert.deepEqual(waitProgress(kind, facts), expected, name);
});
