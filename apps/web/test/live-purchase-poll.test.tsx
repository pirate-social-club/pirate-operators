// While the price holds, the page looks by itself for a payment made elsewhere.
// Once the service has seen one, it is followed until it is ready.
// Only HTTP replies and time are simulated. The order view and its client are real.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { liveCheckout } from "../src/live/live-checkout.ts";
import { LiveOrder } from "../src/live/live-payment-status.tsx";

const community = "0x" + "c".repeat(64), purchase = "0x" + "6".repeat(64);
const payer = "0x" + "2".repeat(40), otherPayer = "0x" + "3".repeat(40);
const handle = "7".repeat(64), otherHandle = "8".repeat(64);
const confirmation = "POST /api/live/payment-confirmation/" + handle;
// Taken before time is simulated.
const { setImmediate: realTurn, setTimeout: realTimeout, clearTimeout: realClear } = globalThis;
let dispose: (() => void) | undefined;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Phase = "waiting" | "expired" | "confirming" | "preparing" | "released" | "ready" | "failed";

const word = (value: bigint) => value.toString(16).padStart(64, "0");
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const total = 60_744_323_762_749_440n, perChunk = total >> 21n;
const review = {
  community, payer, owner: "0x" + "e1".repeat(20), order: "0x" + "e2".repeat(32),
  token: "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da", perChunk: String(perChunk), total: String(total),
  depth: 21, bucketDepth: 16, immutable: true,
  approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
  purchase: "0x5239af71" + word(BigInt("0x" + "e1".repeat(20))) + word(perChunk) + word(21n) + word(16n) +
    "e2".repeat(32) + word(1n),
};

async function order(...phases: Phase[]) {
  const expiresAtMs = Date.now() + 600_000;
  const reads: { call: string; signal: AbortSignal }[] = [];
  const state = { open: 0, most: 0, hold: undefined as Promise<void> | undefined, session: true };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path.startsWith("/api/public/live-payment/")) return Response.json({ funding: {
      method: "contract", network: "Gnosis", community, amountDisplay: "6.0744323762749440 xBZZ",
      contractAddress: postage, expiresAtMs, phase: "review", transactions: [],
    } });
    // The order is read once before Pay is offered. It is not a payment check.
    if (path.startsWith("/api/live/payment-review/") && new Headers(init?.headers).get("x-live-payer") === "1") return Response.json({
      handle: path.split("/").at(-1), chainId: 100, funding: {
        method: "contract", network: "Gnosis", community, amountDisplay: "6.0744323762749440 xBZZ",
        contractAddress: postage, expiresAtMs, phase: "review", transactions: [], review: { ...review, payer: who() },
      },
    });
    // Anything other than a confirmation, such as a reservation or wallet order, is also recorded.
    reads.push({ call: init?.method + " " + path, signal: init!.signal! });
    const phase = phases[Math.min(reads.length, phases.length) - 1]!;
    state.most = Math.max(state.most, ++state.open);
    await state.hold;
    state.open--;
    if (phase === "failed") return Response.json({}, { status: 503 });
    return Response.json({ handle: path.split("/").at(-1), chainId: 100, phase,
      ...(phase === "waiting" || phase === "expired" ? {} : { tx: purchase, validUntilMs: Date.now() + 60_000 }) });
  }));
  vi.stubGlobal("ethereum", { on() {}, removeListener() {}, async request({ method }: { method: string }) {
    if (method === "eth_accounts") return [payer];
    if (method === "eth_chainId") return "0x64";
    throw new Error("the wallet was opened: " + method);
  } });
  const current = () => { if (!state.session) throw Error("session changed"); return "fixture-csrf"; };
  const [who, setWho] = createSignal(payer), [link, setLink] = createSignal(handle);
  const lifetime = new AbortController(), ready = vi.fn(), released = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const client = liveCheckout(current, lifetime.signal, true);
  dispose = render(() => <LiveOrder handle={link()} community={community} client={client}
    payer={who()} current={current} ready={ready} released={released} leave={() => {}} />, host);
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
  for (let turn = 0; turn < 4; turn++) await pass(0);
  // Before Pay opens, the page looks for an earlier purchase. Its name is a hash
  // from a real thread, which simulated time cannot hurry. A Pay that stays
  // closed is left to the test.
  let late = false;
  const limit = realTimeout(() => { late = true; }, 2_000);
  while (!late && button("Pay")?.disabled) {
    await new Promise<void>(resolve => { realTurn(() => resolve()); });
    await pass(0);
  }
  realClear(limit);
  return {
    reads, state, button, pass, ready, released, setWho, setLink,
    text: () => host.textContent!,
  };
}
const checking = /Checking your payment/;
const price = /Price held until/;

test("a payment made elsewhere is followed to ready without a press", async () => {
  const page = await order("waiting", "confirming", "preparing", "ready");
  expect(page.reads).toHaveLength(1);
  expect(page.text()).toMatch(price);
  expect(page.button("Pay")?.disabled).toBe(false);
  await page.pass(2_000);
  expect(page.text()).toMatch(checking);
  expect(page.button("Pay")).toBeUndefined();

  // The last answer stays on screen while the next read is in progress.
  let release!: () => void;
  page.state.hold = new Promise(resolve => { release = resolve; });
  await page.pass(4_000);
  expect(page.reads).toHaveLength(3);
  expect(page.text()).toMatch(checking);
  release();
  await page.pass(0);
  expect(page.text()).toMatch(/Getting storage ready/);
  await page.pass(5_000);
  expect(page.button("Open camera")).toBeDefined();
  await page.pass(30_000);
  expect(page.reads.map(read => read.call)).toEqual(Array(4).fill(confirmation));
  expect(page.ready).not.toHaveBeenCalled();
});

test.each(["waiting", "failed"] as const)("while the service answers %s the price stays and is not asked often", async phase => {
  const page = await order(phase);
  await page.pass(60_000);
  expect(page.reads.length).toBeGreaterThan(4);
  expect(page.reads.length).toBeLessThan(12);
  expect(page.reads.every(read => read.call === confirmation)).toBe(true);
  expect(page.text()).toMatch(price);
  expect(page.button("Pay")?.disabled).toBe(false);
  expect(page.state.most).toBe(1);
});

test("a slow read is never overlapped", async () => {
  const page = await order("waiting", "confirming");
  let release!: () => void;
  page.state.hold = new Promise(resolve => { release = resolve; });
  await page.pass(20_000);
  expect(page.reads).toHaveLength(2);
  release();
  await page.pass(4_000);
  expect(page.reads).toHaveLength(3);
  expect(page.state.most).toBe(1);
});

test("a ready payment is not asked about again until its answer runs out", async () => {
  const page = await order("ready");
  await page.pass(50_000);
  expect(page.reads).toHaveLength(1);
  expect(page.button("Open camera")).toBeDefined();
  await page.pass(20_000);
  expect(page.reads).toHaveLength(1);
  expect(page.text()).toMatch(/Checked a while ago/);
  page.button("Check again")!.click();
  await page.pass(0);
  expect(page.button("Open camera")).toBeDefined();
});

test("an expired price is not offered, and a late payment is still found", async () => {
  const page = await order("expired", "expired", "confirming");
  expect(page.text()).toMatch(/This price expired/);
  expect(page.button("Pay")).toBeUndefined();
  expect(page.button("Check again")?.disabled).toBe(false);
  await page.pass(3 * 60_000);
  expect(page.text()).toMatch(checking);
});

test("a failed later read keeps the last answer and the page goes on", async () => {
  const page = await order("confirming", "failed", "ready");
  await page.pass(2_000);
  expect(page.reads).toHaveLength(2);
  expect(page.text()).toMatch(checking);
  expect(page.text()).not.toMatch(/ouldn’t check/);
  expect(page.button("Pay")).toBeUndefined();
  await page.pass(10_000);
  expect(page.button("Open camera")).toBeDefined();
});

test("leaving the page cancels a scheduled read and one in progress", async () => {
  const page = await order("preparing");
  let release!: () => void;
  page.state.hold = new Promise(resolve => { release = resolve; });
  await page.pass(2_000);
  expect(page.reads[1]!.signal.aborted).toBe(false);
  dispose!();
  expect(page.reads[1]!.signal.aborted).toBe(true);
  release();
  await page.pass(50_000);
  expect(page.reads).toHaveLength(2);

  const waiting = await order("preparing");
  dispose!();
  await waiting.pass(50_000);
  expect(waiting.reads).toHaveLength(1);
});

test.each(["payer", "order"] as const)("a changed %s ends the reads and discards one in progress", async change => {
  const page = await order("waiting", "ready");
  let release!: () => void;
  page.state.hold = new Promise(resolve => { release = resolve; });
  await page.pass(2_000);
  if (change === "payer") page.setWho(otherPayer); else page.setLink(otherHandle);
  flush();
  expect(page.reads[1]!.signal.aborted).toBe(true);
  release();
  await page.pass(50_000);
  expect(page.reads).toHaveLength(2);
  expect(page.button("Open camera")).toBeUndefined();
  expect(page.button("Pay")).toBeUndefined();
});

test("a replaced session or route sends no further read", async () => {
  const page = await order("preparing");
  page.state.session = false;
  await page.pass(50_000);
  expect(page.reads).toHaveLength(1);
});

test("a release stops polling and refreshes the host once without reopening checkout", async () => {
  const page = await order("preparing", "released", "ready");
  await page.pass(50_000);
  expect(page.reads).toHaveLength(2);
  expect(page.released).toHaveBeenCalledOnce();
  expect(page.text()).toMatch(/This storage ends too soon/);
  expect(page.button("Open camera")).toBeUndefined();
  expect(page.button("Pay")).toBeUndefined();
});

test("a purchase seen after a while is followed; after five minutes there is a button and it still goes on", async () => {
  const waiting = Array<"waiting">(3).fill("waiting");
  const confirming = Array<"confirming">(45).fill("confirming");
  const page = await order(...waiting, ...confirming, "ready");
  await page.pass(20_000);
  expect(page.text()).toMatch(checking);
  await page.pass(4.5 * 60_000);
  expect(page.button("Check again")).toBeUndefined();
  await page.pass(60_000);
  expect(page.button("Check again")?.disabled).toBe(false);
  expect(page.text()).toMatch(/Couldn’t check your payment/);
  expect(page.button("Pay")).toBeUndefined();
  const before = page.reads.length;
  await page.pass(3 * 60_000);
  expect(page.reads).toHaveLength(before + 3);
  await page.pass(20 * 60_000);
  expect(page.button("Check again")).toBeDefined();
  expect(page.reads.every(read => read.call === confirmation)).toBe(true);
  expect(page.state.most).toBe(1);
});

test("nothing is asked while the page is hidden, and at once when it is shown", async () => {
  const page = await order("confirming", "confirming", "ready");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  try {
    document.dispatchEvent(new Event("visibilitychange"));
    await page.pass(10 * 60_000);
    expect(page.reads).toHaveLength(1);
  } finally { Reflect.deleteProperty(document, "visibilityState"); }
  document.dispatchEvent(new Event("visibilitychange"));
  await page.pass(0);
  expect(page.reads).toHaveLength(2);
});
