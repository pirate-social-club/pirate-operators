import { render, type JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { userEvent, within } from "storybook/test";
import { afterEach, expect, test, vi } from "vitest";
import {
  AuctionControls, YourAuctions, type AuctionState, type MemberAuction, type Recovery,
} from "../src/shell/names/auction-states.tsx";
import { Stopped } from "../src/shell/names/name-store.stories.tsx";
import { inArabic } from "./story-language.ts";

let dispose: () => void;
let restore: (() => void) | undefined;
function mount(view: () => JSX.Element, arabic = false) {
  if (arabic) restore = inArabic();
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view, host);
  flush();
  return within(host);
}
afterEach(() => {
  dispose?.();
  restore?.();
  restore = undefined;
  document.body.replaceChildren();
});

const ready = { status: "ready", revision: "first" } as const;
const paid = { kind: "paid", price: "$50", renewal: "$25" } as const;
const start = {
  phase: "start", sale: { kind: "highest", price: "$20" }, renewal: "$25", days: 7,
  previous: "none", locked: false, held: false, allowed: false,
} as const;
const deadline = Date.UTC(2028, 3, 19, 16, 45);
const outbid = { id: "a", name: "wave.harbor", status: "outbid" } as const;
const won = { id: "b", name: "echo.harbor", status: "won", deadline } as const;

test("the cancelled Store example has no bids or repayment", () => {
  const page = mount(Stopped.render as () => JSX.Element);
  expect(page.getByText("Cancelled")).toBeTruthy();
  expect(page.getByText("0")).toBeTruthy();
  expect(page.queryByText(/wallet|came back/u)).toBeNull();
});

test("only one reviewed part runs per keyboard confirmation, even after a partial Start", async () => {
  const [state, refresh] = createSignal<AuctionState>({ ...start, replaces: "$250" });
  const [revision, advance] = createSignal(0);
  const send = vi.fn();
  const page = mount(() => <AuctionControls state={state()} recovery={{ status: "ready", revision: String(revision()) }}
    actions={{ lock: send, hold: send, allow: send, create: send }} />);
  expect(page.getByText(/Replaces.*\$250/u)).toBeTruthy();
  await userEvent.tab();
  expect(document.activeElement?.textContent).toBe("Lock price");
  await userEvent.keyboard("{Enter}");
  flush();
  expect(page.getByRole<HTMLButtonElement>("button").disabled).toBe(true);
  for (const [index, label] of ["Hold name", "Allow auction sales", "Create auction"].entries()) {
    refresh({ ...start, locked: true, held: index > 0, allowed: index > 1 });
    advance(index + 1);
    flush();
    const button = page.getByRole("button", { name: label });
    button.click();
    button.click();
    flush();
  }
  expect(send.mock.calls).toEqual([["lock"], ["hold"], ["allow"], ["create"]]);
});

test("an old lot must close before a restart or release, with no repeated setup", () => {
  const [state, refresh] = createSignal<AuctionState>({ ...start, previous: "noBids", locked: true, held: true, allowed: true });
  const [revision, advance] = createSignal(0);
  const send = vi.fn();
  const page = mount(() => <AuctionControls state={state()} recovery={{ status: "ready", revision: String(revision()) }}
    actions={{ close: send, create: send, refundExpired: send, clear: send, release: send }} />);
  function confirm(label: string) {
    flush();
    expect(page.getAllByRole("button")).toHaveLength(1);
    page.getByRole("button", { name: label }).click();
    advance(n => n + 1);
  }
  confirm("Close auction without bids");
  refresh({ ...start, previous: "none", locked: true, held: true, allowed: true });
  confirm("Create auction");
  refresh({ phase: "release", previous: "expired", locked: true, after: paid });
  confirm("Request expired bid refund");
  refresh({ phase: "release", previous: "none", locked: true, after: paid });
  confirm("Clear price");
  refresh({ phase: "release", previous: "none", locked: false, after: paid });
  confirm("Release name");
  expect(send.mock.calls.flat()).toEqual(["close", "create", "refundExpired", "clear", "release"]);
});

test("held names show the actual release terms, while sold and unknown outcomes offer no release", () => {
  const [state, refresh] = createSignal<AuctionState>({ phase: "held", result: "unsold", after: paid });
  const open = vi.fn();
  const page = mount(() => <AuctionControls state={state()} recovery={ready} actions={{ reviewStart: open, reviewRelease: open }} />);
  expect(page.getByText(/After release.*\$50.*\$25 per year/u)).toBeTruthy();
  page.getByRole("button", { name: "Release name" }).click();
  page.getByRole("button", { name: "Start auction" }).click();
  expect(open.mock.calls).toEqual([["reviewRelease"]]);
  refresh({ phase: "held", result: "notStarted", after: { kind: "free" } });
  flush();
  expect(page.getByText(/After release.*Free/u)).toBeTruthy();
  refresh({ phase: "held", result: "cancelled", after: { kind: "unlisted" } });
  flush();
  expect(page.getByText(/After release.*Not for sale/u)).toBeTruthy();
  for (const phase of ["sold", "unknown"] as const) {
    refresh({ phase });
    flush();
    expect(page.getByText(phase === "sold" ? "Sold" : "Outcome unavailable")).toBeTruthy();
    expect(page.queryByRole("button")).toBeNull();
  }
});

test("a bid or missing bid data stops cancellation, including after a permission or price change", () => {
  const [state, refresh] = createSignal<AuctionState>({ phase: "running", bids: "none" });
  const send = vi.fn();
  const page = mount(() => <AuctionControls state={state()} recovery={ready} actions={{ cancel: send, allow: send }} />);
  const cancel = () => page.getByRole<HTMLButtonElement>("button", { name: "Cancel auction" });
  expect(cancel().disabled).toBe(false);
  refresh({ phase: "running", bids: "present", blocked: { reason: "permission" } });
  flush();
  expect(page.getByText(/no longer sell/u)).toBeTruthy();
  expect(cancel().disabled).toBe(true);
  cancel().click();
  refresh({ phase: "running", bids: "unknown", blocked: { reason: "renewal", current: "$40", limit: "$25" } });
  flush();
  expect(page.getByText(/\$40.*\$25/u)).toBeTruthy();
  expect(page.getByText("Bid history unavailable")).toBeTruthy();
  expect(cancel().disabled).toBe(true);
  expect(page.queryByRole("button", { name: /Set/u })).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

test("checking, waiting and unknown signatures cannot send a new action", () => {
  const check = vi.fn(), send = vi.fn();
  const [recovery, update] = createSignal<Recovery>({ status: "checking" });
  const page = mount(() => <AuctionControls state={start} recovery={recovery()} actions={{ lock: send }} />);
  for (const status of ["checking", "waiting", "unknown"] as const) {
    update({ status, onCheck: check });
    flush();
    const button = page.getByRole<HTMLButtonElement>("button", { name: "Lock price" });
    expect(button.disabled).toBe(true);
    button.click();
  }
  const retry = page.getByRole("button", { name: "Check again" });
  retry.click();
  retry.click();
  expect(check).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

test("verified outbid and winner actions survive missing refund history and lock together", async () => {
  const send = vi.fn();
  const [recovery, update] = createSignal<Recovery>(ready);
  const page = mount(() => <YourAuctions auctions={[outbid, won]} recovery={recovery()} onAction={send} />);
  expect(page.getByText(/You were outbid/u)).toBeTruthy();
  expect(page.getByText(/You won.*19 Apr 2028.*16:45/u)).toBeTruthy();
  expect(page.queryByText(/refund|collect|wallet|\$/iu)).toBeNull();
  const bid = page.getByRole("button", { name: "Bid on wave.harbor" });
  bid.click();
  page.getByRole("button", { name: /Get name.*echo/u }).click();
  flush();
  expect(send.mock.calls).toEqual([["a", "bid"]]);
  update({ status: "ready", revision: "next" });
  flush();
  page.getByRole("button", { name: /Get name.*echo/u }).focus();
  await userEvent.keyboard(" ");
  expect(send.mock.calls).toEqual([["a", "bid"], ["b", "settle"]]);
});

test("a verified payment is separate from expiry, an unavailable deadline or a blocked winner", () => {
  const send = vi.fn();
  const [rows, change] = createSignal<readonly MemberAuction[]>([
    { ...outbid, refundPaid: "$130" }, { ...won, blocked: { reason: "paused" } },
  ]);
  const page = mount(() => <YourAuctions auctions={rows()} recovery={ready} onAction={send} />);
  expect(page.getByText(/\$130 is back in your wallet/u)).toBeTruthy();
  expect(page.getByText(/moderator.*19 Apr 2028/u)).toBeTruthy();
  expect(page.getByRole<HTMLButtonElement>("button", { name: /Get name/u }).disabled).toBe(true);
  change([{ ...outbid, status: "checking" }, { ...won, deadline: NaN }]);
  flush();
  expect(page.queryByRole("button")).toBeNull();
  expect(page.queryByText(/wallet|Invalid Date/u)).toBeNull();
  change([{ ...won, status: "expired" }]);
  flush();
  page.getByRole("button", { name: /Get refund/u }).click();
  expect(send.mock.calls).toEqual([["b", "refundExpired"]]);
});

test("Arabic rows isolate prices and dates and retain keyboard actions", async () => {
  const send = vi.fn();
  const page = mount(() => <YourAuctions auctions={[{ ...outbid, refundPaid: "$88" }, won]} recovery={ready} onAction={send} />, true);
  expect(page.getByText("مزاداتك").closest("[dir]")?.getAttribute("dir")).toBe("rtl");
  expect(page.getByText(/\u2066\$88\u2069/u)).toBeTruthy();
  expect(page.getByText(/فزت بالمزاد.*2028.*16:45/u)).toBeTruthy();
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  expect(send.mock.calls).toEqual([["a", "bid"]]);
});

test.each([false, true])("only a blocked leader sees conditional refund eligibility (Arabic %s)", (arabic) => {
  const blocked = { reason: "paused" } as const;
  const leader = { ...outbid, status: "leading", blocked } as const;
  const timed = { ...leader, refundEligibleAt: Date.UTC(2029, 0, 7, 18, 30) };
  const [rows, change] = createSignal<readonly MemberAuction[]>([timed, { ...won, blocked }]);
  const send = vi.fn();
  const page = mount(() => <YourAuctions auctions={rows()} recovery={ready} onAction={send} />, arabic);
  const leading = () => page.getByText(arabic ? /عرضك هو الأعلى/u : /highest bidder/u).textContent;
  const paused = arabic ? "لا يمكن تقديم عروض الآن." : "No bids right now.";
  const condition = arabic ? "إذا استمرّ التوقّف، يمكنك طلب استرداد المبلغ بعد" : "If the auction stays on hold, you can request a refund after";
  expect(leading()).toContain(paused);
  expect(leading()).toContain(condition);
  expect(leading()).toMatch(/2029.*18:30 UTC/u);
  expect(leading()).not.toMatch(/2028|wallet|محفظتك|\$/u);
  const winner = page.getByText(arabic ? /فزت بالمزاد.*المشرف/u : /You won.*moderator/u);
  expect(winner.textContent).toMatch(/2028.*16:45 UTC/u);
  expect(winner.textContent).not.toContain(condition);
  const getName = page.getByRole<HTMLButtonElement>("button");
  expect(getName.disabled).toBe(true);
  getName.click();
  expect(send).not.toHaveBeenCalled();

  for (const row of [leader, { ...leader, refundEligibleAt: NaN }]) {
    change([row]);
    flush();
    expect(leading()).toContain(paused);
    expect(leading()).not.toMatch(/refund|استرداد|UTC|Invalid Date/u);
    expect(page.queryByRole("button")).toBeNull();
  }
  change([{ ...timed, blocked: undefined }]);
  flush();
  expect(leading()).toBe(arabic ? "عرضك هو الأعلى" : "You’re the highest bidder");
  expect(page.queryByRole("button")).toBeNull();
});
