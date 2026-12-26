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
const carryPath = "POST /api/live/payer/live-invite/" + invite + "/continue";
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

const realPerformanceNow = performance.now.bind(performance);

// The wallet lock uses native digests, which finish outside the fake clock.
async function appears(check: () => unknown, label: string) {
  const limit = realPerformanceNow() + 2_000;
  while (!check() && realPerformanceNow() < limit) await advance();
  expect(check(), label).toBeTruthy();
}

// The last scripted reply repeats, so a persistent failure stays persistent.
function start(view: () => JSX.Element, script: Record<string, Reply[]>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const calls: string[] = [];
  let reserved = false;
  const funding = { method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [] };
  const review = { community, payer, owner, order, token, perChunk: String(per), total: String(total),
    depth: 21, bucketDepth: 16, immutable: true, approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
    purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n) };
  const standard: Record<string, Reply> = {
    ["GET /api/public/live-payment/" + handle]: [200, { funding }],
    [reviewPath]: [200, { handle, chainId: 100, funding: { ...funding, review } }],
    [reservePath]: [200, { reserved: true }],
    ["POST /api/live/payment-confirmation/" + handle]: [200, { handle, chainId: 100, phase: "waiting" }],
    "GET /api/live/active": [200, { active: null }],
    ["POST /api/live/payment-progress/" + handle + "/opened"]: [200, { recorded: true }],
    ["POST /api/live/payment-progress/" + handle + "/sent"]: [200, { recorded: true }],
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    calls.push(key);
    // Both take only the payer's session, which the payer's page names. A member gets 401.
    if (/\/(?:reserve|payment-review)\//.test(path) && new Headers(init.headers).get("x-live-payer") !== "1")
      return Response.json({ error: "session_required" }, { status: 401 });
    const queue = script[key];
    const reply = queue ? queue.length > 1 ? queue.shift()! : queue[0]!
      // Until this wallet has reserved there is no payment to go on to.
      : key === carryPath ? (reserved ? [200, { sponsorUrl: "/api/public/live-payment/" + handle }] : [404, {}]) as Reply
      : standard[key];
    if (!reply) throw new Error("unexpected request " + key);
    if (reply === "lost") throw new TypeError("network");
    if (key === reservePath && reply[0] === 200) reserved = true;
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
  await ui.click("Reserve");
  expect(ui.text()).toMatch(/Getting the price/);
  expect(ui.text()).toMatch(/Nothing is reserved yet/);
  expect(ui.button("Reserve")).toBeUndefined();
  await advance(5_000);
  expect(ui.text()).toMatch(/Getting the price/);
  await advance(5_000);
  await appears(() => location.hash === payment, "the page goes on to the price");
  expect(ui.text()).not.toMatch(/Getting the price/);
  await advance(300_000);
  expect(ui.count(reservePath)).toBe(3);
});

test("a page that cannot go on says what is reserved, and tries again without another reservation", async () => {
  const ui = start(sponsor(invitation), {
    [carryPath]: [[404, {}], "lost", [200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
  });
  await ui.click("Reserve");
  await appears(() => /Couldn’t open this payment/.test(ui.text()), "the failure");
  expect(ui.text()).toMatch(/It’s reserved\. Nothing was paid\./);
  expect(ui.button("Reserve")).toBeUndefined();
  expect(location.hash).toBe(invitation);
  await ui.click("Try again");
  await appears(() => location.hash === payment, "the price");
  expect(ui.count(reservePath)).toBe(1);
});

test("the one link opened again goes to the price it reserved, and reserves nothing", async () => {
  const ui = start(sponsor(invitation), { [carryPath]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]] });
  await appears(() => location.hash === payment, "the price");
  expect(ui.count(reservePath)).toBe(0);
  unmount();
  vi.useRealTimers();
  // An unread order may be a paid one, so nothing asks for another reservation.
  const unread = start(sponsor(invitation), { [carryPath]: [[503, {}], "lost", [404, {}]] });
  for (let failure = 0; failure < 2; failure++) {
    await appears(() => /Couldn’t open this link/.test(unread.text()), "the failure");
    expect(unread.button("Reserve")).toBeUndefined();
    await unread.click("Try again");
  }
  await appears(() => unread.button("Reserve"), "nothing was reserved");
});

test("a session that ended offers the sign-in, before and after reserving", async () => {
  const ended: Reply = [401, { error: "session_required" }];
  for (const [reserves, script] of [[false, { [carryPath]: [ended] }], [true, { [carryPath]: [[404, {}], ended] }],
    [true, { [reservePath]: [ended] }]] as [boolean, Record<string, Reply[]>][]) {
    const signIn = vi.fn();
    location.hash = invitation;
    const ui = start(() => <LivePaymentPage route={invitation} community={community} session={session} signIn={signIn} leave={() => {}} />, script);
    if (reserves) await ui.click("Reserve");
    await appears(() => /Sign in again/.test(ui.text()), "the ended session");
    expect(ui.button("Try again")).toBeUndefined();
    await ui.click("Sign in");
    expect(signIn).toHaveBeenCalledTimes(1);
    unmount();
    vi.useRealTimers();
  }
});

test("a persistent price discrepancy ends the wait and leaves the next attempt to the sponsor", async () => {
  const script = { [reservePath]: [wait("price_update")] };
  const ui = start(sponsor(invitation), script);
  await ui.click("Reserve");
  await advance(120_000);
  expect(ui.root.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn’t get the price/);
  expect(ui.text()).not.toMatch(/Getting the price/);
  const attempts = ui.count(reservePath);
  expect(attempts).toBeGreaterThan(10);
  expect(attempts).toBeLessThan(25);
  await advance(600_000);
  expect(ui.count(reservePath)).toBe(attempts);
  script[reservePath] = [[200, { reserved: true }]];
  await ui.click("Try again");
  await appears(() => location.hash === payment, "the page goes on to the price");
});

test("only a confirmed refusal repeats, never a lost reply, conflict or other outage", async () => {
  for (const last of ["lost", [409, { error: "live_reservation_unavailable" }],
    [503, { error: "live_order_unavailable" }], [503, { error: "live_quote_settling" }],
    [500, { error: "live_quote_settling", waitingFor: "price_update" }],
    [503, "gateway"]] as Reply[]) {
    const ui = start(sponsor(invitation), { [reservePath]: [wait("price_update"), last] });
    await ui.click("Reserve");
    await advance(5_000);
    expect(ui.root.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn’t reserve/);
    await advance(300_000);
    expect(ui.count(reservePath), JSON.stringify(last)).toBe(2);
    unmount();
    vi.useRealTimers();
  }
});

test.each(["eth_accounts", "eth_chainId", "the order"])("a late answer of an older check, held at %s, does not put Pay back over the offered amount", async point => {
  let late: (() => void) | undefined, hold = "";
  const held = async (asked: string) => {
    if (hold !== asked) return;
    hold = "";
    await new Promise<void>(resolve => { late = resolve; });
  };
  vi.stubGlobal("ethereum", { async request({ method, params }: { method: string; params?: { data: string }[] }) {
    await held(method);
    switch (method) {
      case "eth_accounts": case "eth_requestAccounts": return [payer];
      case "eth_chainId": return "0x64";
      case "eth_getCode": return "0x";
      case "eth_call": return "0x" + word(params![0]!.data.startsWith("0xdd62ed3e") ? 0n : total);
      case "eth_estimateGas": case "eth_gasPrice": return "0x1";
      case "eth_getBalance": return "0x100";
      default: throw new Error("unexpected " + method);
    }
  } });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  const ui = start(sponsor(payment), {});
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.includes("/payment-review/")) await held("the order");
    return answer(path, init);
  });
  // Pay is on screen, but off, while the first look is still going on.
  await appears(() => ui.button("Pay")?.disabled === false, "pay offered");
  hold = point;
  document.dispatchEvent(new Event("visibilitychange"));
  await appears(() => late, "the older check");
  await ui.click("Pay");
  await appears(() => ui.button("Approve 6.08 xBZZ"), "the offered amount");
  late!();
  for (let turn = 0; turn < 20; turn++) {
    await advance();
    expect(ui.button("Approve 6.08 xBZZ")).toBeTruthy();
    expect(ui.button("Pay"), "Pay is back").toBeUndefined();
  }
});

test("leaving the page or changing the link ends the wait", async () => {
  for (const leave of [unmount, () => { location.hash = "#/community"; }]) {
    const ui = start(sponsor(invitation), { [reservePath]: [wait("price_update")] });
    await ui.click("Reserve");
    leave();
    await advance(300_000);
    expect(ui.count(reservePath)).toBe(1);
    unmount();
    vi.useRealTimers();
  }
});

test("a broadcaster finds the reservation, and a wallet in this browser gets a link to the payer's own page", async () => {
  const setup = { id: setupId, communityId: community, title: "Evening session", createdAtMs: 1 };
  const provider = { request: vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_accounts") return [payer];
    if (method === "eth_chainId") return "0x64";
    throw new Error("the wallet was opened");
  }) };
  vi.stubGlobal("ethereum", provider);
  const link = "/api/live/setup/" + setupId + "/payment-link";
  const ui = start(() => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />, {
    "GET /api/live/reserved-setup": [[200, { setupId: null }], [200, { setupId }]],
    "POST /api/live/setup": [[201, { setup, reservationPath: "/api/live/setup/reserve/" + invite }]],
    ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
    ["GET " + link]: [[404, {}]],
    ["POST " + link]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
  });
  await advance();
  const title = ui.root.querySelector<HTMLInputElement>("input")!;
  title.value = "Evening session";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await advance();
  await ui.click("Continue to payment");
  await appears(() => ui.button("Copy link"), "the invitation");
  expect(ui.button("Reserve for myself")).toBeUndefined();
  const pay = () => [...ui.root.querySelectorAll("a")].filter(a => a.textContent === "Pay").map(a => [a.getAttribute("href"), a.target]);
  expect(pay()).toEqual([[location.origin + "/" + invitation, "_blank"]]);
  await advance(2_000);
  await appears(() => ui.button("Copy payment link"), "the link for the payer");
  await advance(60_000);
  expect(ui.text()).toContain("6.08 xBZZ");
  expect(ui.button("Pay")).toBeUndefined();
  expect(pay()).toEqual([[location.origin + "/" + payment, "_blank"]]);
  expect(ui.text()).toContain("Price held until");
  expect(ui.count(reservePath)).toBe(0);
  expect(ui.count(reviewPath)).toBe(0);
  expect(ui.count("POST /api/live/setup")).toBe(1);
  // The browser wallet beside the host's account is not even read.
  expect(provider.request).not.toHaveBeenCalled();
});

test("a payer review waits for the reserved price and refuses a new one", async () => {
  const script: Record<string, Reply[]> = {};
  const ui = start(sponsor(payment), script);
  await advance();
  script[reviewPath] = [wait("price_update"), wait("price_update"), [409, { error: "live_quote_changed" }]];
  const before = ui.count(reviewPath);
  await ui.click("Connect wallet");
  await appears(() => /Getting the priceNothing was sent\./.test(ui.text()), "waiting for the price");
  await advance(5_000);
  await advance(5_000);
  expect(ui.text()).toMatch(/This price changed/);
  expect(ui.button("Done")).toBeTruthy();
  expect(ui.button("Pay")).toBeUndefined();
  await advance(300_000);
  expect(ui.count(reviewPath)).toBe(before + 3);
});

test("a full server says so before anything is reserved or paid, and can be tried again", async () => {
  const full: Reply = [503, { error: "live_disk_full" }];
  const script: Record<string, Reply[]> = { [reservePath]: [full, [200, { reserved: true }]] };
  let ui = start(sponsor(invitation), script);
  await ui.click("Reserve");
  expect(ui.text()).toMatch(/No room for a live/);
  expect(ui.text()).toMatch(/Nothing is reserved/);
  await advance(300_000);
  expect(ui.count(reservePath)).toBe(1);
  await ui.click("Try again");
  await appears(() => location.hash === payment, "the page goes on to the price");
  unmount();
  vi.useRealTimers();
  ui = start(sponsor(payment), { [reviewPath]: [full] });
  await appears(() => /No room for a live/.test(ui.text()), "the refusal");
  expect(ui.text()).toMatch(/Don’t pay yet/);
  expect(ui.button("Pay")).toBeUndefined();
  expect(ui.button("Try again")).toBeTruthy();
});

test("a community whose owner holds Live after a return reserves nothing and offers no Pay", async () => {
  const held: Reply = [409, { error: "community_return_broadcasts_held" }];
  let ui = start(sponsor(invitation), { [reservePath]: [held, [200, { reserved: true }]] });
  await ui.click("Reserve");
  expect(ui.text()).toMatch(/Live is on hold/);
  expect(ui.text()).toMatch(/Nothing is reserved/);
  await ui.click("Try again");
  await appears(() => location.hash === payment, "the page goes on to the price");
  unmount();
  vi.useRealTimers();
  ui = start(sponsor(payment), { [reviewPath]: [held] });
  await appears(() => /Live is on hold/.test(ui.text()), "the refusal");
  expect(ui.text()).toMatch(/Don’t pay yet/);
  expect(ui.button("Pay")).toBeUndefined();
});

test("a server that cannot say whether it has room says so, and takes nothing until it can", async () => {
  const silent: Reply = [503, { error: "live_disk_unknown" }];
  let ui = start(sponsor(invitation), { [reservePath]: [silent, [200, { reserved: true }]] });
  await ui.click("Reserve");
  expect(ui.text()).toMatch(/Storage isn’t ready.*Nothing is reserved\. Try again in a few minutes/);
  await ui.click("Try again");
  await appears(() => location.hash === payment, "the page goes on to the price");
  unmount();
  vi.useRealTimers();
  const script: Record<string, Reply[]> = { [reviewPath]: [silent] };
  ui = start(sponsor(payment), script);
  await appears(() => /Storage isn’t ready/.test(ui.text()), "the refusal");
  expect(ui.text()).toMatch(/Don’t pay yet/);
  expect(ui.button("Pay")).toBeUndefined();
  expect(ui.button("Try again")).toBeTruthy();
});

test("an open page asks again before it shows Pay, and offers none while the server is full", async () => {
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_accounts") return [payer];
    if (method === "eth_chainId") return "0x64";
    throw new Error("the wallet was opened");
  });
  vi.stubGlobal("ethereum", { request });
  const script: Record<string, Reply[]> = {};
  const ui = start(sponsor(payment), script);
  await appears(() => ui.button("Pay")?.disabled === false, "pay offered");
  const back = async () => { document.dispatchEvent(new Event("visibilitychange")); await advance(); };
  // A lost answer says nothing about the disk. Pay asks again when it is pressed.
  script[reviewPath] = ["lost"];
  await back();
  expect(ui.button("Pay")).toBeTruthy();
  script[reviewPath] = [[503, { error: "live_disk_full" }]];
  await back();
  await appears(() => /No room for a live/.test(ui.text()), "the refusal");
  expect(ui.button("Pay")).toBeUndefined();
  await back();
  await advance(60_000);
  expect(ui.button("Pay")).toBeUndefined();
  expect(ui.text()).toMatch(/Don’t pay yet/);
});

test("a price that is settling when the page opens is waited for, and Pay is offered after it", async () => {
  const script: Record<string, Reply[]> = { [reviewPath]: [wait("price_update")] };
  const ui = start(sponsor(payment), script);
  await advance();
  await advance(5_000);
  expect(ui.text()).toContain("Checking your payment");
  expect(ui.text()).not.toContain("Nothing was sent");
  expect(ui.button("Pay")).toBeUndefined();
  delete script[reviewPath];
  await advance(5_000);
  await appears(() => ui.button("Connect wallet"), "the way on");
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
  await ui.click("Pay");
  await appears(() => ui.button("Approve 6.08 xBZZ"), "replacement approval");
  expect(ui.text()).toContain("Your wallet allows 5.00 xBZZ now.");
  expect(ui.button("Pay 6.08 xBZZ")).toBeUndefined();
  expect(sends).toEqual([]);
  // A price update between the review and the click never opens the wallet.
  script[reviewPath] = [wait("price_update")];
  await ui.click("Approve 6.08 xBZZ");
  await appears(() => ui.text().includes("Couldn’t get the price"), "price notice");
  expect(sends).toEqual([]);
  delete script[reviewPath];
  await advance(60_000);
  expect(sends).toEqual([]);
  await ui.click("Try again");
  await ui.click("Approve 6.08 xBZZ");
  await appears(() => ui.text().includes("Approving"), "approval notice");
  expect(sends).toEqual([ui.review.approval]);
  // The page waits for the approval by itself, also while the payer is in the wallet app.
  await advance(60_000);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  const away = ui.count(reviewPath);
  await advance(60_000);
  expect(ui.count(reviewPath)).toBe(away);
  expect(ui.text()).toContain("Waiting for it to confirm.");
  expect(ui.button("Pay 6.08 xBZZ")).toBeUndefined();
  allowance = total;
  receipt = { status: "0x1", transactionHash: "0x" + "5".repeat(64), from: payer, to: token };
  Reflect.deleteProperty(document, "visibilityState");
  document.dispatchEvent(new Event("visibilitychange"));
  // Buying stays a separate choice.
  await appears(() => ui.button("Pay 6.08 xBZZ"), "buy offered once the approval confirmed");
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
  await ui.click("Pay");
  await ui.click("Approve 6.08 xBZZ");
  await appears(() => ui.text().includes("Waiting for it to confirm"), "approval waited for");
  expect(ui.button("Check again")).toBeUndefined();
  await advance(5 * 60_000 + 10_000);
  await appears(() => ui.button("Check again"), "check offered after a while");
  expect(ui.button("Approve 6.08 xBZZ")).toBeUndefined();
  await ui.click("Check again");
  await appears(() => ui.text().includes("Waiting for it to confirm"), "waiting again");
  expect(sends).toHaveLength(1);
});
