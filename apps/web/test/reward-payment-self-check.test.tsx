// The payout page looks for an unclear payment by itself. Ways this could go
// wrong: a look opens the wallet or dispatches; it asks while the page is out of
// sight, or stops for good; two looks run at once; a failed look changes what was
// known; the found payment is not shown; it goes on asking after the answer; a
// payment never opened in a wallet, or one the service cannot look for, is asked
// about; the reply to the wallet step is lost and the page keeps the old record,
// from before the payment may have gone out. The real page and panel run; only the service and the clock are doubles.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RewardPayment } from "../../../packages/rewards/contracts.ts";
import { OLD_PAYMENT_MESSAGE } from "../../../packages/rewards/pay-once.ts";
import { LiveRewardOperator } from "../src/live/reward-operator.tsx";
import { createRewardOperatorStoryData } from "../src/wallet/reward-operator-story-fixtures.ts";

let dispose: (() => void) | undefined;
let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  delete (document as { visibilityState?: unknown }).visibilityState;
  vi.useRealTimers();
  document.body.replaceChildren();
});

const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
  await vi.advanceTimersByTimeAsync(0);
};
const show = async (shown: boolean) => {
  hidden = !shown;
  document.dispatchEvent(new Event("visibilitychange"));
  await pass(0);
};

async function mount(patch: Partial<RewardPayment>) {
  const story = createRewardOperatorStoryData("ready");
  const base = await story.operator();
  let payment: RewardPayment = {
    ...base.payments[0]!,
    guardNonce: ((0x5053n << 240n) | 17n).toString(),
    state: "submitted",
    everDispatched: true,
    attempts: [
      { attemptId: "attempt-1", action: "pay", outcome: "unknown", transactionHash: null, createdAt: 1 },
    ],
    ...patch,
  };
  const calls: string[] = [];
  let answer: "same" | "fails" | "hangs" | "confirmed" = "same";
  let online = true;
  let outcome: Promise<void> | undefined;
  let outcomeSignal: AbortSignal | undefined;
  const sign = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <LiveRewardOperator
        csrf="fixture"
        onExit={() => {}}
        sign={sign}
        data={{
          ...story,
          async operator() {
            if (!online) throw new Error("offline");
            return { ...base, offers: [], payments: [payment] };
          },
          async operation<T>(path: string, _body: unknown, signal?: AbortSignal): Promise<T> {
            calls.push(path);
            if (!online) throw new Error("offline");
            if (path.endsWith("/outcome")) {
              outcomeSignal = signal;
              await outcome;
            }
            if (path.endsWith("/dispatch"))
              payment = { ...payment, state: "awaiting_signature", everDispatched: true };
            if (answer === "hangs") return new Promise<T>(() => {});
            if (answer === "fails") throw new Error("offline");
            if (answer === "confirmed")
              payment = { ...payment, state: "confirmed", transactionHash: `0x${"ab".repeat(32)}` };
            return payment as T;
          },
        }}
      />
    ),
    host,
  );
  await pass(0);
  await pass(0);
  return {
    calls,
    sign,
    text: () => host.textContent ?? "",
    checking: () => (host.textContent ?? "").includes("Checking this payment"),
    now: (next: typeof answer) => (answer = next),
    holdOutcome: (pending: Promise<void>) => (outcome = pending),
    outcomeSignal: () => outcomeSignal,
    connection: (next: boolean) => (online = next),
    async press(name: string) {
      [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === name)!.click();
      await pass(0);
    },
    checkAgain: () =>
      [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Check again")!.click(),
  };
}

const LOOK = "/payments/payment-prepared-1/reconcile";

test("an unclear payment is looked for until it is found, and only read", async () => {
  const page = await mount({});
  expect(page.checking()).toBe(true);
  await pass(2_000);
  expect(page.calls).toEqual([LOOK]);
  expect(page.text()).not.toContain("Check account proof");
  await pass(10_000);
  expect(page.calls.length).toBeGreaterThanOrEqual(3);

  // Away: no question. Back: one at once.
  await show(false);
  const away = page.calls.length;
  await pass(3 * 60_000);
  expect(page.calls).toHaveLength(away);
  await show(true);
  expect(page.calls).toHaveLength(away + 1);
  expect(page.checking()).toBe(true);

  // One question at a time.
  page.now("hangs");
  await pass(10_000);
  const hanging = page.calls.length;
  await show(true);
  await pass(20_000);
  expect(page.calls).toHaveLength(hanging);
  page.now("confirmed");
  await pass(60_000);
  expect(page.checking()).toBe(false);
  expect(page.text()).toContain("Confirmed transaction:");

  const found = page.calls.length;
  await pass(10 * 60_000);
  await show(true);
  expect(page.calls).toHaveLength(found);
  expect(new Set(page.calls)).toEqual(new Set([LOOK]));
  expect(page.sign).not.toHaveBeenCalled();
});

test("without an answer for a while it says so, looks on every minute, and moves on by itself", async () => {
  const page = await mount({});
  await pass(14 * 60_000);
  expect(page.checking()).toBe(true);
  await pass(2 * 60_000);
  expect(page.checking()).toBe(false);
  expect(page.text()).toContain("Couldn’t confirm the payment");
  const slow = page.calls.length;
  await pass(10 * 60_000);
  expect(page.calls.length - slow).toBeGreaterThanOrEqual(9);
  expect(page.calls.length - slow).toBeLessThanOrEqual(11);

  const again = page.calls.length;
  page.checkAgain();
  await pass(0);
  expect(page.calls).toHaveLength(again + 1);
  expect(page.checking()).toBe(true);

  await pass(16 * 60_000);
  expect(page.text()).toContain("Couldn’t confirm the payment");
  page.now("confirmed");
  await pass(61_000);
  expect(page.text()).toContain("Confirmed transaction:");
  expect(page.text()).not.toContain("Couldn’t confirm the payment");
  expect(page.sign).not.toHaveBeenCalled();
});

test("one failed look changes nothing; failing again and again says it couldn’t confirm, not that it failed", async () => {
  const page = await mount({});
  page.now("fails");
  await pass(2_000);
  expect(page.checking()).toBe(true);
  await pass(60_000);
  expect(page.checking()).toBe(false);
  expect(page.text()).toContain("Couldn’t confirm the payment");
  expect(page.text()).toContain("submitted");
  expect(page.text()).not.toContain("offline");
});

// The wallet answers "cancelled" also when it is closed in the middle of paying.
test("a payment whose wallet was closed is looked for, and is never called declined", async () => {
  const page = await mount({
    state: "review_required",
    attempts: [
      { attemptId: "attempt-1", action: "pay", outcome: "cancelled", transactionHash: null, createdAt: 1 },
    ],
  });
  expect(page.checking()).toBe(true);
  expect(page.text()).not.toMatch(/declined|cancelled/i);
  expect(page.text()).toContain("Review retry");
  page.now("confirmed");
  await pass(10_000);
  expect(page.text()).toContain("Confirmed transaction:");
  expect(page.checking()).toBe(false);
});

test("closing the wallet while it pays leaves the payment being checked", async () => {
  const page = await mount({ state: "prepared", everDispatched: false, attempts: [] });
  page.sign.mockImplementation(async (_payment, _action, _attempt, dispatch: () => Promise<unknown>) => {
    await dispatch();
    return { outcome: "cancelled" };
  });
  await page.press("Review payment");
  await page.press("Approve in wallet");
  await pass(2_000);
  expect(page.checking()).toBe(true);
  expect(page.text()).not.toMatch(/declined/i);
  page.now("confirmed");
  await pass(10_000);
  expect(page.text()).toContain("Confirmed transaction:");
  expect(page.sign).toHaveBeenCalledTimes(1);
});

test("a payment never opened in a wallet is not looked for", async () => {
  const page = await mount({ state: "prepared", everDispatched: false, attempts: [] });
  await pass(60_000);
  expect(page.calls).toEqual([]);
  expect(page.checking()).toBe(false);
});

test("a payment from before the wallet changed says so instead of checking", async () => {
  const page = await mount({ guardNonce: ((0x5052n << 240n) | 17n).toString() });
  await pass(60_000);
  expect(page.calls).toEqual([]);
  expect(page.checking()).toBe(false);
  expect(page.text()).toContain(OLD_PAYMENT_MESSAGE);
});

test("a payment is followed although the reply to the wallet step was lost", async () => {
  const page = await mount({ state: "prepared", everDispatched: false, attempts: [] });
  expect(page.checking()).toBe(false);
  page.sign.mockImplementation(async (_payment, _action, _attempt, dispatch: () => Promise<unknown>) => {
    await dispatch();
    // The wallet sends it, and the connection drops before the page can say so.
    page.connection(false);
    return { outcome: "approved", hash: `0x${"ab".repeat(32)}` };
  });
  await page.press("Review payment");
  await page.press("Approve in wallet");
  expect(page.calls.at(-1)).toMatch(/\/outcome$/);
  await pass(6_000);
  expect(page.checking()).toBe(false);

  page.connection(true);
  await pass(10_000);
  expect(page.checking()).toBe(true);
  expect(page.text()).toContain("Review retry");
  page.now("confirmed");
  await pass(10_000);
  expect(page.text()).toContain("Confirmed transaction:");
  expect(page.sign).toHaveBeenCalledTimes(1);
});

test("a stalled outcome and failed refresh cannot offer the prepared payment again", async () => {
  const page = await mount({ state: "prepared", everDispatched: false, attempts: [] });
  let release!: () => void;
  page.holdOutcome(new Promise<void>((resolve) => { release = resolve; }));
  page.sign.mockImplementation(async (_payment, _action, _attempt, dispatch: () => Promise<unknown>) => {
    await dispatch();
    return { outcome: "approved", hash: `0x${"ab".repeat(32)}` };
  });
  await page.press("Review payment");
  await page.press("Approve in wallet");
  page.connection(false);
  await pass(16_000);
  expect(page.outcomeSignal()?.aborted).toBe(true);
  expect(page.text()).not.toMatch(/Review payment|Review retry|Approve in wallet/);
  page.connection(true);
  await pass(10_000);
  expect(page.text()).toContain("Review retry");
  release();
  await pass(0);
  expect(page.sign).toHaveBeenCalledTimes(1);
});

test("confirmation closes an open retry review without another approval", async () => {
  const page = await mount({});
  await page.press("Review retry");
  expect(page.text()).toContain("Approve in wallet");
  page.now("confirmed");
  await pass(10_000);
  expect(page.text()).toContain("Confirmed transaction:");
  expect(page.text()).not.toContain("Approve in wallet");
  expect(page.sign).not.toHaveBeenCalled();
});

test("a stalled outcome leads to checking that payment, even if the response arrives after confirmation", async () => {
  const page = await mount({ state: "prepared", everDispatched: false, attempts: [] });
  let release!: () => void;
  page.holdOutcome(new Promise<void>((resolve) => { release = resolve; }));
  page.sign.mockImplementation(async (_payment, _action, _attempt, dispatch: () => Promise<unknown>) => {
    await dispatch();
    return { outcome: "approved", hash: `0x${"ab".repeat(32)}` };
  });
  await page.press("Review payment");
  await page.press("Approve in wallet");
  const sent = ["/payments/payment-prepared-1/dispatch", "/payments/payment-prepared-1/outcome"];
  await pass(14_999);
  expect(page.calls).toEqual(sent);
  expect(page.outcomeSignal()?.aborted).toBe(false);
  await pass(3_001);
  expect(page.outcomeSignal()?.aborted).toBe(true);
  expect(page.checking()).toBe(true);
  expect(page.calls).toContain(LOOK);
  expect(page.text()).not.toContain("Approve in wallet");
  page.now("confirmed");
  await pass(10_000);
  expect(page.text()).toContain("Confirmed transaction:");
  const confirmed = [...page.calls];
  release();
  await pass(60_000);
  expect(page.calls).toEqual(confirmed);
  expect(page.calls.filter((path) => path !== LOOK)).toEqual(sent);
  expect(page.sign).toHaveBeenCalledTimes(1);
  expect(page.text()).toContain("Confirmed transaction:");
});
