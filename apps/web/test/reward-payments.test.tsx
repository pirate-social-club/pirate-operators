// Winner payments in Management: one open at a time, the way back to a declined
// one, a payment that is looked for by itself, and where focus goes.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { within } from "storybook/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ACCOUNTS, tasks as fixtureTasks } from "../src/shell/management/community-management.fixtures.ts";
import type { OpenPayment, RewardOutcome, RewardTask } from "../src/shell/management/reward-tasks.ts";
import { createRewardsPages } from "../src/shell/management/rewards-pages.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

const settle = async () => {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    flush();
  }
};
const page = () => within(document.body);
const button = (name: string | RegExp) => page().queryByRole("button", { name }) as HTMLButtonElement | null;
async function press(name: string | RegExp) {
  const found = button(name);
  expect(found, `button ${name}`).not.toBeNull();
  found!.click();
  await settle();
}
const text = () => document.body.textContent ?? "";
const winnersTask = (patch: Partial<Extract<RewardTask, { kind: "winners" }>> = {}) => ({
  ...(fixtureTasks().find((task) => task.kind === "winners") as Extract<RewardTask, { kind: "winners" }>),
  ...patch,
});

interface Wallet {
  onPay?: RewardOutcome;
  /** What looking answers, until the test says otherwise. */
  onCheck?: RewardOutcome | "no reply";
}

/** The server's list never changes here: whatever changes is the page's doing. */
async function mount(list: readonly RewardTask[], wallet: Wallet = {}) {
  const calls = {
    onPay: vi.fn(async (_task: RewardTask) => wallet.onPay ?? "done"),
    onCheck: vi.fn(async (_task: RewardTask) => {
      if (wallet.onCheck === "no reply") throw new Error("offline");
      return wallet.onCheck ?? "uncertain";
    }),
    onCancel: vi.fn(async (_task: RewardTask) => {}),
  };
  let leave = () => {};
  function Harness() {
    const [tasks] = createSignal(list);
    const pages = createRewardsPages({
      get tasks() {
        return tasks();
      },
      songs: [],
      rewards: { drawing: "Closes 18:00", past: [] },
      payments: { accounts: ACCOUNTS, ...calls },
    });
    leave = pages.leave;
    return (
      <>
        <pages.Page />
        <pages.Payment />
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <Harness />, host);
  await settle();
  return {
    ...calls,
    /** What looking answers from now on. */
    answers: async (answer: Wallet["onCheck"]) => void (wallet.onCheck = answer),
    /** The next look, at once: the page was away and is shown again. */
    look: async (answer: Wallet["onCheck"]) => {
      wallet.onCheck = answer;
      const before = calls.onCheck.mock.calls.length;
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(calls.onCheck.mock.calls.length).toBe(before + 1);
    },
    /** The page's Back arrow. */
    home: async () => {
      leave();
      await settle();
    },
  };
}

/** Review is left by Back, a result by Close. */
const close = () => press(button("Close") ? "Close" : "Back");
const payNightowl = async () => {
  await press("Pay nightowl.pirate");
  await press("Approve in wallet");
};
const winnerIds = (task: RewardTask) => (task.kind === "winners" ? task.winners.map((winner) => winner.id) : []);

describe("one payment at a time", () => {
  test("an open payment holds every other Pay until it is cancelled", async () => {
    const calls = await mount([winnersTask({ oneAtATime: true })], { onPay: "cancelled" });
    await press(/Pay winners/);
    await payNightowl();
    expect(text()).toContain("Couldn’t confirm the payment. Check your wallet before you pay again.");
    await close();
    expect(button("Pay wavemaker.pirate")!.disabled).toBe(true);
    expect(button("Pay nightowl.pirate")).toBeNull();
    await press("Finish");
    expect(text()).toContain("Couldn’t confirm the payment. Check your wallet before you pay again.");
    await press("Cancel");
    expect(calls.onCancel).toHaveBeenCalledTimes(1);
    expect(button("Pay wavemaker.pirate")!.disabled).toBe(false);
    expect(button("Pay nightowl.pirate")!.disabled).toBe(false);
  });

  test.each(["wrong_account", "not_enough"] as const)("%s sent nothing, so every Pay comes back", async (outcome) => {
    await mount([winnersTask({ oneAtATime: true })], { onPay: outcome });
    await press(/Pay winners/);
    await payNightowl();
    await close();
    expect(button("Pay nightowl.pirate")!.disabled).toBe(false);
    expect(button("Pay wavemaker.pirate")!.disabled).toBe(false);
  });

  test("done marks that person paid and frees the next", async () => {
    await mount([winnersTask({ oneAtATime: true })]);
    await press(/Pay winners/);
    await payNightowl();
    await press("Done");
    expect(button("Pay nightowl.pirate")).toBeNull();
    expect(button("Pay wavemaker.pirate")!.disabled).toBe(false);
    await press("Pay wavemaker.pirate");
    await press("Approve in wallet");
    await press("Done");
    expect(button(/Pay winners/)).toBeNull();
  });

  test("an unclear payment reopens on the same person only", async () => {
    const calls = await mount([winnersTask({ oneAtATime: true })], { onPay: "uncertain" });
    await press(/Pay winners/);
    await payNightowl();
    await close();
    expect(button("Pay wavemaker.pirate")!.disabled).toBe(true);
    await calls.home();
    await press(/Pay winners.*Checking payment/);
    expect(text()).toContain("Checking this payment");
    expect(winnerIds(calls.onCheck.mock.calls[0]![0])).toEqual(["nightowl"]);
  });

  test("another task's Pay waits for the open one", async () => {
    await mount([
      winnersTask({ id: "today", open: { declined: true } }),
      winnersTask({ id: "yesterday", amount: "$40", oneAtATime: true }),
    ]);
    await press(/Pay winners/);
    expect(button("Pay nightowl.pirate")!.disabled).toBe(true);
    expect(text()).toContain("Finish the other payment first.");
  });
});

describe("a declined payment", () => {
  const expectDeclined = () => {
    expect(text()).toContain("Couldn’t confirm the payment. Check your wallet before you pay again.");
    expect(button("Approve in wallet")).not.toBeNull();
    expect(button("Cancel")).not.toBeNull();
  };

  test("comes back as declined after closing", async () => {
    await mount([winnersTask()], { onPay: "cancelled" });
    await press(/Pay winners/);
    await press("Review $60");
    await press("Approve in wallet");
    expectDeclined();
    await close();
    await press(/Finish a payment/);
    expectDeclined();
  });

  test("a cancel that fails says so in place of the line, and can be tried again", async () => {
    const calls = await mount([winnersTask({ open: { declined: true } })]);
    calls.onCancel.mockRejectedValueOnce(new Error("offline"));
    await press(/Finish a payment/);
    expectDeclined();
    await press("Cancel");
    expect(text()).toContain("Couldn’t cancel. Try again.");
    expect(text()).not.toContain("Check your wallet");
    await press("Cancel");
    expect(calls.onCancel).toHaveBeenCalledTimes(2);
    expect(button(/Finish a payment/)).toBeNull();
  });

  test.each<[string, OpenPayment]>([
    ["for everyone", { declined: true }],
    ["for one person", { winnerId: "wavemaker", declined: true }],
  ])("is shown as declined when the server's list says so, %s", async (_name, open) => {
    const calls = await mount([winnersTask({ oneAtATime: !!open.winnerId, open })]);
    await press(/Finish a payment/);
    expectDeclined();
    await press("Approve in wallet");
    expect(winnerIds(calls.onPay.mock.calls[0]![0])).toHaveLength(open.winnerId ? 1 : 6);
  });
});

const checking = () => [winnersTask({ checking: true })];
describe("a payment that may be out is looked for by itself", () => {
  const noPay = () => {
    expect(button("Cancel")!.disabled).toBe(false);
    expect(button("Approve in wallet")).toBeNull();
    expect(button(/^Review \$|Send again/)).toBeNull();
  };
  const stillChecking = () => {
    expect(text()).toContain("Checking this payment");
    expect(document.querySelector('[data-status-glyph="waiting"]')).not.toBeNull();
    expect(button("Check again")).toBeNull();
    noPay();
  };
  const stopped = () => {
    expect(text()).toContain("Couldn’t confirm the payment");
    // The reason takes the place of the usual line.
    expect(text()).not.toContain("Nothing else can be paid until it clears.");
    expect(button("Check again")).not.toBeNull();
    noPay();
  };

  test("nothing found and no reply stay on the check; a reason stops it and says why", async () => {
    const calls = await mount(checking());
    await press(/Pay winners.*Checking payment/);
    stillChecking();
    await calls.look("no reply");
    stillChecking();
    await calls.look("wrong_account");
    stopped();
    expect(text()).toContain("Wrong account. Open the payout account in your wallet.");
    await calls.look("no reply");
    stopped();
    expect(text()).toContain("Wrong account. Open the payout account in your wallet.");
    await close();
    await press(/Pay winners.*Checking payment/);
    stopped();
    const looks = calls.onCheck.mock.calls.length;
    await calls.answers("uncertain");
    await press("Check again");
    expect(calls.onCheck.mock.calls.length).toBe(looks + 1);
    stillChecking();
    await calls.look("not_enough");
    stopped();
    expect(text()).toContain("Not enough money.");
    // Behind that screen it goes on, and moves on by itself.
    await calls.look("done");
    expect(page().getByRole("heading", { name: "Paid" })).toBeTruthy();
    expect(calls.onPay).not.toHaveBeenCalled();
    expect(calls.onCancel).not.toHaveBeenCalled();
  });

  test("found: says Paid and looks no more", async () => {
    const calls = await mount(checking());
    await press(/Pay winners.*Checking payment/);
    await calls.look("done");
    expect(page().getByRole("heading", { name: "Paid" })).toBeTruthy();
    const looks = calls.onCheck.mock.calls.length;
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(calls.onCheck.mock.calls.length).toBe(looks);
  });

  test("found while its screen is closed: the row clears by itself", async () => {
    const calls = await mount(checking());
    expect(button(/Pay winners.*Checking payment/)).not.toBeNull();
    await calls.look("done");
    expect(button(/Checking payment/)).toBeNull();
  });

  test("certainly sent nothing: declined, with Approve and Cancel", async () => {
    const calls = await mount(checking());
    await press(/Pay winners.*Checking payment/);
    await calls.look("cancelled");
    expect(text()).toContain("Couldn’t confirm the payment. Check your wallet before you pay again.");
    expect(button("Cancel")).not.toBeNull();
    await close();
    await press(/Finish a payment/);
    expect(text()).toContain("Couldn’t confirm the payment. Check your wallet before you pay again.");
  });
});

describe("focus moves to the new title", () => {
  test.each([
    ["done", "Paid"],
    ["uncertain", "Checking this payment"],
    ["not_enough", "Not enough prize money"],
    ["cancelled", "Review"],
    ["wrong_account", "Review"],
  ] as const)("after %s", async (outcome, title) => {
    await mount([winnersTask()], { onPay: outcome });
    await press(/Pay winners/);
    await press("Review $60");
    await press("Approve in wallet");
    expect(document.activeElement?.textContent).toBe(title);
  });
});
