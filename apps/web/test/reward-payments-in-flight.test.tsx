// A payment call that is still out, in Management. Ways this could pay twice or
// lose a payment: closing the screen releases the hold; a second call starts
// while one is out; a late answer changes a newer attempt or closes a newer
// screen; Cancel goes missing while a payment is still open. Every answer here
// is resolved by hand.
import { render } from "@solidjs/web";
import { createRoot, createSignal, flush } from "solid-js";
import { within } from "storybook/test";
import { afterEach, expect, test, vi } from "vitest";
import type { PaymentAnswer, AccountTask, RewardOutcome, RewardTask } from "../src/shell/management/reward-tasks.ts";
import { ACCOUNTS, MONEY_TASKS, tasks as fixtureTasks } from "../src/shell/management/community-management.fixtures.ts";
import { createPaymentHolds } from "../src/shell/management/payment-holds.ts";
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
/** Review is left by Back, a result by Close. */
const close = () => press(button("Close") ? "Close" : "Back");

const task = <K extends RewardTask["kind"]>(kind: K) =>
  fixtureTasks().find((item) => item.kind === kind) as Extract<RewardTask, { kind: K }>;
const winners = (patch: Partial<Extract<RewardTask, { kind: "winners" }>> = {}) => ({ ...task("winners"), ...patch });

/** Calls that wait until the test answers them. */
function waiting<T>() {
  const out: { readonly id: string; readonly answer: (value: T) => void; readonly fail: () => void }[] = [];
  let most = 0;
  const open = new Map<string, number>();
  const call = vi.fn((id: string) => {
    open.set(id, (open.get(id) ?? 0) + 1);
    most = Math.max(most, open.get(id)!);
    return new Promise<T>((resolve, reject) => {
      out.push({
        id,
        answer: (value) => {
          open.set(id, open.get(id)! - 1);
          resolve(value);
        },
        fail: () => {
          open.set(id, open.get(id)! - 1);
          reject(new Error("offline"));
        },
      });
    });
  });
  return {
    call,
    /** The most calls ever out at once for one task. */
    most: () => most,
    async answer(value: T, index = out.length - 1) {
      out[index]!.answer(value);
      await settle();
    },
    async fail() {
      out.at(-1)!.fail();
      await settle();
    },
  };
}

async function mount(list: readonly RewardTask[], accounts?: readonly AccountTask[]) {
  const pay = waiting<RewardOutcome>();
  const check = waiting<RewardOutcome>();
  const cancelling = waiting<void>();
  const answering = waiting<PaymentAnswer>();
  const onPay = vi.fn((item: RewardTask) => pay.call(item.id));
  const onCheck = vi.fn((item: RewardTask) => check.call(item.id));
  const onCancel = vi.fn((item: RewardTask) => cancelling.call(item.id));
  const [tasks, setTasks] = createSignal(list);
  let leave = () => {};
  function Harness() {
    const pages = createRewardsPages({
      get tasks() {
        return tasks();
      },
      songs: [],
      rewards: { drawing: "Closes 18:00", past: [] },
      payments: { accounts: ACCOUNTS, onPay, onCheck, onCancel },
      money: accounts && { tasks: accounts, onAnswer: (id) => answering.call(id) },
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
    pay,
    check,
    cancelling,
    answering,
    onPay,
    onCheck,
    onCancel,
    async refresh(next: readonly RewardTask[]) {
      setTasks(next);
      await settle();
    },
    async home() {
      leave();
      await settle();
    },
  };
}

const openWinners = async () => {
  await press(/Pay winners/);
  await press("Review $60");
};
const disabled = (...names: string[]) => names.map((name) => button(name)?.disabled);

test("closing while it sends keeps the hold, and the late answer lands on the reopened screen", async () => {
  const wallet = await mount([task("tickets")]);
  await press(/Buy today’s tickets/);
  await press("Pay $3");
  await close();
  await press(/Buy today’s tickets.*Checking payment/);
  expect(text()).toContain("Sending $3");
  expect(button("Pay $3")).toBeNull();
  expect(button("Check again")).toBeNull();
  await wallet.pay.answer("not_enough");
  expect(text()).toContain("Not enough USDC");
  expect(wallet.onPay).toHaveBeenCalledTimes(1);
  expect(wallet.pay.most()).toBe(1);
});

test("a person being paid stays the only one, through closing and reopening", async () => {
  const wallet = await mount([winners({ oneAtATime: true })]);
  await press(/Pay winners/);
  await press("Pay nightowl.pirate");
  await press("Approve in wallet");
  await close();
  expect(disabled("Pay wavemaker.pirate")).toEqual([true]);
  await press("Check");
  expect(text()).toContain("Sending $30");
  await wallet.pay.answer("wrong_account");
  expect(text()).toContain("Wrong account. Open the payout account in your wallet.");
  expect(wallet.onPay).toHaveBeenCalledTimes(1);
  expect(wallet.pay.most()).toBe(1);
});

test("closing while it cancels keeps every button waiting, and the answer closes nothing", async () => {
  const wallet = await mount([winners()]);
  await openWinners();
  await press("Approve in wallet");
  await wallet.pay.answer("cancelled");
  await press("Cancel");
  await close();
  await press(/Finish a payment/);
  expect(disabled("Approve in wallet", "Cancel")).toEqual([true, true]);
  await wallet.cancelling.answer();
  expect(button("Approve in wallet")!.disabled).toBe(false);
  expect(button("Cancel")).toBeNull();
  expect(text()).not.toContain("You declined");
  expect(wallet.onPay).toHaveBeenCalledTimes(1);
  expect(wallet.pay.most()).toBe(1);
});

test("a late cancel does not close the screen opened since", async () => {
  const wallet = await mount([task("tickets"), winners()]);
  await openWinners();
  await press("Approve in wallet");
  await wallet.pay.answer("cancelled");
  await press("Cancel");
  await close();
  await press(/Buy today’s tickets/);
  await wallet.cancelling.answer();
  expect(button("Pay $3")).not.toBeNull();
  expect(wallet.pay.most()).toBe(1);
});

test("Approve pressed during a cancel does nothing", async () => {
  const wallet = await mount([winners()]);
  await openWinners();
  await press("Approve in wallet");
  await wallet.pay.answer("cancelled");
  await press("Cancel");
  expect(disabled("Approve in wallet", "Cancel")).toEqual([true, true]);
  await press("Approve in wallet");
  expect(wallet.onPay).toHaveBeenCalledTimes(1);
  await wallet.cancelling.answer();
  expect(wallet.pay.most()).toBe(1);
});

test("looking for a payment holds nothing back, and a late look does not undo a cancel", async () => {
  const wallet = await mount([winners({ checking: true })]);
  await press(/Pay winners.*Checking payment/);
  expect(wallet.onCheck).toHaveBeenCalledTimes(1);
  await press("Cancel");
  expect(disabled("Cancel")).toEqual([true]);
  await wallet.check.answer("done");
  expect(text()).toContain("Checking this payment");
  await wallet.cancelling.answer();
  expect(button(/Checking payment|Finish a payment/)).toBeNull();
  await press(/Pay winners/);
  expect(button("Review $60")).not.toBeNull();
  expect(wallet.check.most()).toBe(1);
  expect(wallet.onPay).not.toHaveBeenCalled();
});

test("two payments answering out of order each change only their own", async () => {
  const wallet = await mount([task("tickets"), winners()]);
  await openWinners();
  await press("Approve in wallet");
  await close();
  await press(/Buy today’s tickets/);
  await press("Pay $3");
  await wallet.pay.answer("done", 1);
  expect(text()).toContain("Tickets bought");
  await wallet.pay.answer("cancelled", 0);
  expect(text()).toContain("Tickets bought");
  await press("Done");
  expect(button(/Buy today’s tickets/)).toBeNull();
  await press(/Finish a payment/);
  expect(text()).toContain("You declined. Nothing was sent.");
  expect(wallet.pay.most()).toBe(1);
});

test("the holds refuse a second call before any screen has updated", async () => {
  const work = waiting<RewardOutcome>();
  const list = [winners()];
  const item = list[0]!;
  const holds = createRoot((stop) => {
    dispose = stop;
    return createPaymentHolds(() => list);
  });
  const pay = () => work.call(item.id);
  const first = holds.send(item, pay);
  // No flush between these: the hold has to be there already.
  const again = holds.send(item, pay);
  const withdrawn = holds.cancel(item, async () => {
    throw new Error("must not be called");
  });
  expect(work.call).toHaveBeenCalledTimes(1);
  expect(await Promise.all([again, withdrawn])).toEqual([false, false]);
  await work.answer("uncertain");
  await first;
  expect(work.most()).toBe(1);
});

test.each(["not_enough", "wrong_account"] as const)(
  "declined, then %s, still offers Cancel",
  async (second) => {
    const wallet = await mount([winners()]);
    await openWinners();
    await press("Approve in wallet");
    await wallet.pay.answer("cancelled");
    await press("Approve in wallet");
    await wallet.pay.answer(second);
    expect(button("Cancel")).not.toBeNull();
    if (second === "not_enough") {
      await press("Add prize money");
      await press("Back");
      expect(text()).toContain("You declined. Nothing was sent.");
    }
    await press("Cancel");
    await wallet.cancelling.answer();
    expect(wallet.onCancel).toHaveBeenCalledTimes(1);
    expect(button(/Finish a payment/)).toBeNull();
    expect(wallet.pay.most()).toBe(1);
  },
);

test.each(["tickets", "prize"] as const)("finished %s leave the list until the list is read again", async (kind) => {
  const wallet = await mount([task(kind)]);
  const row = kind === "tickets" ? /Buy today’s tickets/ : /Collect prize/;
  await press(row);
  await press(kind === "tickets" ? "Pay $3" : "Collect $120");
  await wallet.pay.answer("done");
  await press("Done");
  expect(button(row)).toBeNull();
  await wallet.refresh([{ ...task(kind) }]);
  expect(button(row)).not.toBeNull();
});

test("a list read again while the result is up does not bring Pay back", async () => {
  const wallet = await mount([task("tickets")]);
  await press(/Buy today’s tickets/);
  await press("Pay $3");
  await wallet.pay.answer("done");
  await wallet.refresh([]);
  expect(text()).toContain("Tickets bought");
  expect(button("Pay $3")).toBeNull();
});

test.each(["tickets", "prize"] as const)("%s refused in the wallet says so and can be tried again", async (kind) => {
  const wallet = await mount([task(kind)]);
  const action = kind === "tickets" ? "Pay $3" : "Collect $120";
  await press(kind === "tickets" ? /Buy today’s tickets/ : /Collect prize/);
  await press(action);
  await wallet.pay.answer("cancelled");
  expect(text()).toContain("You declined. Nothing was sent.");
  expect(button("Cancel")).toBeNull();
  await press(action);
  expect(text()).not.toContain("You declined");
  expect(wallet.pay.most()).toBe(1);
});

test("a failed cancel leaves the wrong account named beside Try again", async () => {
  const wallet = await mount([winners()]);
  await openWinners();
  await press("Approve in wallet");
  await wallet.pay.answer("cancelled");
  await press("Approve in wallet");
  await wallet.pay.answer("wrong_account");
  await press("Cancel");
  await wallet.cancelling.fail();
  expect(text()).toContain("Couldn’t cancel. Try again.");
  expect(text()).toContain("Wrong account. Open the payout account in your wallet.");
  expect(disabled("Try again", "Cancel")).toEqual([false, false]);
});

test("a payment check answers once, and leaves the screen that is showing it", async () => {
  const wallet = await mount([], MONEY_TASKS);
  await press(/Check a payment/);
  await press("Yes");
  await wallet.home();
  await press(/Check a payment/);
  expect(disabled("Yes", "No")).toEqual([true, true]);
  await wallet.answering.answer("cleared");
  expect(button("Yes")).toBeNull();
  expect(button(/Add gas/)).not.toBeNull();
  expect(button(/Check a payment/)).toBeNull();
  expect(wallet.answering.call).toHaveBeenCalledTimes(1);
});

test("an answer that was not saved keeps the question with its buttons", async () => {
  const wallet = await mount([], MONEY_TASKS);
  await press(/Check a payment/);
  await press("Yes");
  await wallet.answering.fail();
  expect(text()).toContain("Couldn’t save. Choose again.");
  expect(text()).toContain("To 0x9a27…3f2e. Was this for a winner?");
  expect(disabled("Yes", "No")).toEqual([false, false]);
  await press("No");
  await wallet.answering.answer("cleared");
  expect(button(/Check a payment/)).toBeNull();
});

test("a late answer to a payment check closes no other screen", async () => {
  const wallet = await mount([], MONEY_TASKS);
  await press(/Check a payment/);
  await press("Yes");
  await wallet.home();
  await press(/Add gas/);
  await wallet.answering.answer("cleared");
  expect(text()).toContain("to the payout account.");
  await wallet.home();
  expect(button(/Check a payment/)).toBeNull();
});

test("an answer that must not be repeated stays said", async () => {
  const wallet = await mount([], MONEY_TASKS);
  await press(/Check a payment/);
  await press("No");
  await wallet.home();
  await wallet.answering.answer("unrecorded");
  await press(/Check a payment/);
  expect(text()).toContain("Don’t pay this person again");
  await wallet.home();
  await press(/Check a payment/);
  expect(text()).toContain("Don’t pay this person again");
  expect(button("Yes")).toBeNull();
});
