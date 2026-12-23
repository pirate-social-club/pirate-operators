// Mount the real invitation, host and payer views with the real checkout
// client. Only the HTTP replies, the wallet and time are local.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView } from "../src/api-contract.ts";
import { LiveBroadcastMount } from "../src/live/live-broadcast-mount.tsx";
import { LivePaymentPage } from "../src/live/live-payment-status.tsx";

const payer = "0x" + "2".repeat(40), owner = "0x" + "3".repeat(40);
const community = "0x" + "a".repeat(64), order = "0x" + "4".repeat(64);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const invite = "1".repeat(64), handle = "7".repeat(64);
const setupId = "11111111-1111-4111-8111-111111111111";
const per = 28965150720n, total = per << 21n;
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const amount = total.toString().slice(0, -16) + "." + total.toString().slice(-16) + " xBZZ";
const reservePath = "POST /api/live/setup/reserve/" + invite;
const reviewPath = "GET /api/live/payment-review/" + handle;
const wait = (waitingFor: string): Reply => [503, { error: "live_quote_settling", waitingFor }];
type Reply = [number, unknown] | "lost";

let dispose: (() => void) | undefined;
function unmount() {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
}
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  location.hash = "";
});

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  // Digests and other native work settle outside the fake clock.
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(0);
  flush();
}

// The wallet lock uses native digests, which finish outside the fake clock.
async function appears(check: () => unknown, label: string) {
  const limit = performance.now() + 2_000;
  while (!check() && performance.now() < limit) await advance();
  expect(check(), label).toBeTruthy();
}

// The last scripted reply repeats, so a persistent failure stays persistent.
function start(view: () => JSX.Element, script: Record<string, Reply[]>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const calls: string[] = [];
  const funding = { method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [] };
  const review = { community, payer, owner, order, token, perChunk: String(per), total: String(total),
    depth: 21, bucketDepth: 16, immutable: true, approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
    purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n) };
  const standard: Record<string, Reply> = {
    ["GET /api/public/live-payment/" + handle]: [200, { funding }],
    [reviewPath]: [200, { handle, chainId: 100, funding: { ...funding, review } }],
    [reservePath]: [200, { reserved: true }],
    "GET /api/live/active": [200, { active: null }],
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    calls.push(key);
    const queue = script[key];
    const reply = queue ? queue.length > 1 ? queue.shift()! : queue[0]! : standard[key];
    if (!reply) throw new Error("unexpected request " + key);
    if (reply === "lost") throw new TypeError("network");
    return Response.json(reply[1], { status: reply[0] });
  });
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(view, root);
  const button = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  return {
    root, review,
    count: (key: string) => calls.filter(c => c === key).length,
    button,
    async click(label: string) {
      await appears(() => button(label)?.disabled === false, label);
      button(label)!.click();
      await advance();
    },
    text: () => root.textContent ?? "",
  };
}

const session = { authenticated: true, authorId: "0x" + "1".repeat(64), mossAddress: payer, csrf: "csrf",
  creator: null, pendingConnection: null, publisher: false, publicResults: "off" } as unknown as CommunitySessionView;
function sponsor(route: string) {
  location.hash = route;
  return () => <LivePaymentPage route={route} community={community} session={session} signIn={() => {}} leave={() => {}} />;
}
const invitation = "#/live-invite/" + invite, payment = "#/live-payment/" + handle;

test("a sponsor sees what the reservation waits for, then gets exactly one", async () => {
  const ui = start(sponsor(invitation), {
    [reservePath]: [wait("price_update"), wait("price_update"), [200, { reserved: true }]],
  });
  await ui.click("Reserve storage");
  expect(ui.text()).toMatch(/updating its storage price/);
  expect(ui.text()).toMatch(/Nothing is reserved yet/);
  expect(ui.button("Reserve storage")!.disabled).toBe(true);
  await advance(5_000);
  expect(ui.text()).toMatch(/updating its storage price/);
  await advance(5_000);
  expect(ui.text()).toMatch(/Storage reserved/);
  expect(ui.text()).not.toMatch(/updating its storage price/);
  await advance(300_000);
  expect(ui.count(reservePath)).toBe(3);
});

test("a persistent price discrepancy ends the wait and leaves the next attempt to the sponsor", async () => {
  const script = { [reservePath]: [wait("price_update")] };
  const ui = start(sponsor(invitation), script);
  await ui.click("Reserve storage");
  await advance(120_000);
  expect(ui.root.querySelector('[role="alert"]')?.textContent).toMatch(/Nothing was reserved/);
  expect(ui.text()).not.toMatch(/updating its storage price/);
  const attempts = ui.count(reservePath);
  expect(attempts).toBeGreaterThan(10);
  expect(attempts).toBeLessThan(25);
  await advance(600_000);
  expect(ui.count(reservePath)).toBe(attempts);
  script[reservePath] = [[200, { reserved: true }]];
  await ui.click("Reserve storage");
  expect(ui.text()).toMatch(/Storage reserved/);
});

test("only a confirmed refusal repeats, never a lost reply, conflict or other outage", async () => {
  for (const last of ["lost", [409, { error: "live_reservation_unavailable" }],
    [503, { error: "live_order_unavailable" }], [503, { error: "live_quote_settling" }],
    [500, { error: "live_quote_settling", waitingFor: "price_update" }],
    [503, "gateway"]] as Reply[]) {
    const ui = start(sponsor(invitation), { [reservePath]: [wait("price_update"), last] });
    await ui.click("Reserve storage");
    await advance(5_000);
    expect(ui.root.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn’t reserve/);
    await advance(300_000);
    expect(ui.count(reservePath), JSON.stringify(last)).toBe(2);
    unmount();
    vi.useRealTimers();
  }
});

test("leaving the page or changing the link ends the wait", async () => {
  for (const leave of [unmount, () => { location.hash = "#/community"; }]) {
    const ui = start(sponsor(invitation), { [reservePath]: [wait("price_update")] });
    await ui.click("Reserve storage");
    leave();
    await advance(300_000);
    expect(ui.count(reservePath)).toBe(1);
    unmount();
    vi.useRealTimers();
  }
});

test("a broadcaster waits, sees the settled price and still has to choose each payment step", async () => {
  const setup = { id: setupId, communityId: community, title: "Evening session", createdAtMs: 1 };
  const provider = { request: vi.fn(async () => { throw new Error("the wallet was opened"); }) };
  vi.stubGlobal("ethereum", provider);
  const link = "/api/live/setup/" + setupId + "/payment-link";
  const ui = start(() => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />, {
    "GET /api/live/reserved-setup": [[200, { setupId: null }], [200, { setupId }]],
    "POST /api/live/setup": [[201, { setup, reservationPath: "/api/live/setup/reserve/" + invite }]],
    ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
    ["GET " + link]: [[404, {}]],
    ["POST " + link]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
    [reservePath]: [wait("price_update"), [200, { reserved: true }]],
  });
  await advance();
  const title = ui.root.querySelector<HTMLInputElement>("input")!;
  title.value = "Evening session";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await advance();
  await ui.click("Create invitation");
  await ui.click("Reserve for myself");
  expect(ui.text()).toMatch(/updating its storage price/);
  // The invitation stays usable for a sponsor while the host waits.
  expect(ui.root.querySelector<HTMLInputElement>("input")!.value).toContain(invite);
  await advance(5_000);
  expect(ui.count(reservePath)).toBe(2);
  expect(ui.count("POST /api/live/setup")).toBe(1);
  await ui.click("Show payment link");
  expect(ui.text()).toContain(amount);
  expect(ui.button("Review wallet order")).toBeTruthy();
  await advance(60_000);
  expect(ui.count(reviewPath)).toBe(0);
  expect(provider.request).not.toHaveBeenCalled();
});

test("a payer review waits for the reserved price and refuses a new one", async () => {
  const ui = start(sponsor(payment), {
    [reviewPath]: [wait("price_update"), [409, { error: "live_quote_changed" }]],
  });
  await advance();
  await ui.click("Review wallet order");
  expect(ui.text()).toMatch(/updating its storage price/);
  expect(ui.text()).toMatch(/order hasn’t changed/);
  await advance(5_000);
  expect(ui.text()).toMatch(/price changed, so this can’t be paid/i);
  expect(ui.text()).toMatch(/new invitation/);
  expect(ui.button("Connect wallet")).toBeUndefined();
  await advance(300_000);
  expect(ui.count(reviewPath)).toBe(2);
});

test("the payer sees the old and new allowance before choosing to change it", async () => {
  const sends: unknown[] = [];
  let allowance = 5n * 10n ** 16n;
  let receipt: unknown = null;
  vi.stubGlobal("ethereum", { async request({ method, params }: { method: string; params?: { data: string }[] }) {
    switch (method) {
      case "eth_requestAccounts": case "eth_accounts": return [payer];
      case "eth_chainId": return "0x64";
      case "eth_getCode": return "0x";
      case "eth_call": return "0x" + word(params![0]!.data.startsWith("0xdd62ed3e") ? allowance : total);
      case "eth_estimateGas": case "eth_gasPrice": return "0x1";
      case "eth_getBalance": return "0x100";
      case "eth_getTransactionReceipt": return receipt;
      case "eth_sendTransaction":
        sends.push(params![0]!.data);
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        try {
          document.dispatchEvent(new Event("visibilitychange"));
          return "0x" + "5".repeat(64);
        } finally {
          Reflect.deleteProperty(document, "visibilityState");
        }
      default: throw new Error("unexpected " + method);
    }
  } });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  const script: Record<string, Reply[]> = {};
  const ui = start(sponsor(payment), script);
  await advance();
  await ui.click("Review wallet order");
  await ui.click("Connect wallet");
  await ui.click("Check wallet");
  await appears(() => ui.button("Change approval"), "replacement approval");
  expect(ui.text()).toMatch(/currently allows 5 xBZZ/);
  expect(ui.text()).toContain("exactly " + amount);
  expect(ui.button("Buy storage")).toBeUndefined();
  expect(sends).toEqual([]);
  // A price update between the review and the click never opens the wallet.
  script[reviewPath] = [wait("price_update")];
  await ui.click("Change approval");
  await appears(() => ui.text().includes("Prices are updating. Nothing was sent"), "price notice");
  expect(sends).toEqual([]);
  delete script[reviewPath];
  await advance(60_000);
  expect(sends).toEqual([]);
  await ui.click("Check wallet");
  await ui.click("Change approval");
  await appears(() => ui.text().includes("Approval sent"), "approval notice");
  expect(sends).toEqual([ui.review.approval]);
  // The page waits for the approval by itself, also while the payer is in the wallet app.
  allowance = total;
  await advance(60_000);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  const away = ui.count(reviewPath);
  await advance(60_000);
  expect(ui.count(reviewPath)).toBe(away);
  expect(ui.text()).toContain("Approval sent. Waiting for it to confirm.");
  expect(ui.button("Check wallet")).toBeUndefined();
  expect(ui.button("Buy storage")).toBeUndefined();
  receipt = { status: "0x1", transactionHash: "0x" + "5".repeat(64), from: payer, to: token };
  Reflect.deleteProperty(document, "visibilityState");
  document.dispatchEvent(new Event("visibilitychange"));
  // Buying stays a separate choice.
  await appears(() => ui.button("Buy storage"), "buy offered once the approval confirmed");
  expect(ui.text()).not.toContain("Waiting for it to confirm");
  expect(sends).toHaveLength(1);
});

test("an approval that does not confirm offers Check again and never a second approval", async () => {
  const sends: unknown[] = [];
  vi.stubGlobal("ethereum", { async request({ method, params }: { method: string; params?: { data: string }[] }) {
    switch (method) {
      case "eth_requestAccounts": case "eth_accounts": return [payer];
      case "eth_chainId": return "0x64";
      case "eth_getCode": return "0x";
      case "eth_call": return "0x" + word(params![0]!.data.startsWith("0xdd62ed3e") ? 0n : total);
      case "eth_estimateGas": case "eth_gasPrice": return "0x1";
      case "eth_getBalance": return "0x100";
      case "eth_getTransactionReceipt": return null;
      case "eth_sendTransaction": sends.push(params![0]!.data); return "0x" + "5".repeat(64);
      default: throw new Error("unexpected " + method);
    }
  } });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  const ui = start(sponsor(payment), {});
  await advance();
  await ui.click("Review wallet order");
  await ui.click("Connect wallet");
  await ui.click("Check wallet");
  await ui.click("Approve xBZZ");
  await appears(() => ui.text().includes("Waiting for it to confirm"), "approval waited for");
  expect(ui.button("Check again")).toBeUndefined();
  await advance(5 * 60_000 + 10_000);
  await appears(() => ui.button("Check again"), "check offered after a while");
  expect(ui.button("Approve xBZZ")).toBeUndefined();
  await ui.click("Check again");
  await appears(() => ui.text().includes("Waiting for it to confirm"), "waiting again");
  expect(sends).toHaveLength(1);
});
