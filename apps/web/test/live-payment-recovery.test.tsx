// Mount the real host and payer views with the real checkout client and
// browser storage recovery. Only HTTP replies, the wallet and time are local.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView } from "../src/api-contract.ts";
import { LiveBroadcastMount } from "../src/live/live-broadcast-mount.tsx";
import { LivePaymentPage } from "../src/live/live-payment-status.tsx";
import { pendingStoragePurchase } from "../src/media/live-storage-recovery.ts";

const payer = "0x" + "2".repeat(40);
const owner = "0x" + "3".repeat(40);
const community = "0x" + "a".repeat(64);
const order = "0x" + "4".repeat(64);
const purchaseHash = "0x" + "9".repeat(64);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const handle = "7".repeat(64);
const setupId = "11111111-1111-4111-8111-111111111111";
const per = 28965150720n;
const total = per << 21n;
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const amount = total.toString().slice(0, -16) + "." + total.toString().slice(-16) + " xBZZ";
const confirmPath = "POST /api/live/payment-confirmation/" + handle;
const reviewPath = "GET /api/live/payment-review/" + handle;
const openedPath = "POST /api/live/payment-progress/" + handle + "/opened";
const sentPath = "POST /api/live/payment-progress/" + handle + "/sent";
const paymentRoute = "#/live-payment/" + handle;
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

async function storageSlot(orderId: string, payerAddress: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(orderId + ":" + payerAddress.toLowerCase())),
  );
  return "pirate.live-payment.v1." + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

// Hashing runs outside the fake clock. The clock stands still until it is done,
// or a long wait would run past looks the page would have made.
let hashing = 0;
const digest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = async (...input: Parameters<typeof digest>) => {
  hashing++;
  try { return await digest(...input); }
  finally { hashing--; }
};
async function idle() {
  for (let quiet = 0; quiet < 5; quiet = hashing ? 0 : quiet + 1)
    await new Promise<void>(resolve => setImmediate(resolve));
}

async function advance(ms = 0) {
  for (let left = ms; left > 0; left -= 5_000) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 5_000));
    await idle();
  }
  await idle();
  await vi.advanceTimersByTimeAsync(0);
  flush();
}

const realPerformanceNow = performance.now.bind(performance);

async function appears(check: () => unknown, label: string) {
  const limit = realPerformanceNow() + 2_000;
  while (!check() && realPerformanceNow() < limit) await advance();
  expect(check(), label).toBeTruthy();
}

const session = {
  authenticated: true, authorId: "0x" + "1".repeat(64), mossAddress: payer, csrf: "csrf",
  creator: null, pendingConnection: null, publisher: false, publicResults: "off",
} as unknown as CommunitySessionView;

/** A test with its own order passes that order's expiry: one that differs from
 * the reviewed price, even by a millisecond, is rightly never offered. */
function mountView(view: () => JSX.Element, script: Record<string, Reply[]> = {}, expiresAtMs?: number) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const calls: string[] = [];
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: expiresAtMs ?? Date.now() + 600_000, phase: "review", transactions: [],
  };
  const review = {
    community, payer, owner, order, token, perChunk: String(per), total: String(total),
    depth: 21, bucketDepth: 16, immutable: true,
    approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
    purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n),
  };
  const standard: Record<string, Reply> = {
    ["GET /api/public/live-payment/" + handle]: [200, { funding }],
    [reviewPath]: [200, { handle, chainId: 100, funding: { ...funding, review } }],
    [confirmPath]: [200, { handle, chainId: 100, phase: "waiting" }],
    // Nothing was reserved with the invitation yet.
    ["POST /api/live/payer/live-invite/" + handle + "/continue"]: [404, { error: "live_payment_not_found" }],
    [openedPath]: [200, { recorded: true }],
    [sentPath]: [200, { recorded: true }],
    "GET /api/live/active": [200, { active: null }],
    "GET /api/live/reserved-setup": [200, { setupId: null }],
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    calls.push(key);
    // Both take only the payer's session, which the payer's page names. A member gets 401.
    if (/\/(?:reserve|payment-review)\//.test(path) && new Headers(init.headers).get("x-live-payer") !== "1")
      return Response.json({ error: "session_required" }, { status: 401 });
    const queue = script[key];
    const reply = queue ? (queue.length > 1 ? queue.shift()! : queue[0]!) : standard[key];
    if (!reply) throw new Error("unexpected request " + key);
    if (reply === "lost") throw new TypeError("network");
    return Response.json(reply[1], { status: reply[0] });
  });
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(view, root);
  const button = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const paymentSection = () => root.querySelector('section[aria-label="Storage payment"]')!;
  /** The heading and its one line. */
  const line = () => [...(paymentSection()?.querySelectorAll('[role="status"] :is(h2, p), [role="alert"] :is(h2, p)') ?? [])]
    .map(el => el.textContent?.trim() ?? "").join(" / ");
  const details = () => [...paymentSection().querySelectorAll("a")].map(a => a.getAttribute("href"));
  return {
    root, calls, button, line, details,
    async click(label: string) {
      await appears(() => button(label)?.disabled === false, label);
      button(label)!.click();
      await advance();
    },
    text: () => root.textContent ?? "",
  };
}

const checking = "Checking your payment / You can leave this page.";
const preparing = "Getting storage ready / Your payment went through.";
const paid = "Paid / The host can go live now.";
const notFound = "Couldn’t find your payment / Don’t pay again.";
const unread = "Couldn’t check your wallet / Check it before you pay.";
const tooShort = "This storage ends too soon / The host can set up a new stream.";
const expired = "This price expired / Check any payment you sent.";
/** Once the service has answered, the payer also reads how to go on. */
const expiredForPayer = expired + " Ask the host for a new link.";
const failed = /^Payment failed \/ Ask the host for a new link after \d\d:\d\d\.$/;
const purchaseDetails = ["https://gnosisscan.io/tx/" + purchaseHash];

/** The payer's wallet. The amount is already allowed, so paying is next. */
function stubWallet(receipt: () => unknown, connect: () => Promise<string[]> = async () => [payer]) {
  const sends: unknown[] = [], methods: string[] = [];
  /** What became of a request whose answer was lost. */
  const lost = { pending: false, bought: false };
  vi.stubGlobal("ethereum", {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      methods.push(method);
      switch (method) {
        case "eth_requestAccounts": return connect();
        case "eth_accounts": return [payer];
        case "eth_chainId": return "0x64";
        case "eth_getCode": return "0x";
        case "eth_call": return "0x" + ((params![0] as { data: string }).data.startsWith("0xc81e25ab")
          ? word(lost.bought ? 1n : 0n).repeat(6) : word(total));
        case "eth_getTransactionCount": return lost.pending && params![1] === "pending" ? "0x8" : "0x7";
        case "eth_estimateGas": case "eth_gasPrice": return "0x1";
        case "eth_getBalance": return "0x100";
        case "eth_getTransactionReceipt": return receipt();
        case "eth_sendTransaction": sends.push(params?.[0]); return purchaseHash;
        default: throw new Error("unexpected wallet method " + method);
      }
    },
  });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  return { sends, methods, lost };
}
const receiptOf = (status: "0x0" | "0x1") => ({ status, transactionHash: purchaseHash, from: payer, to: postage });
const reply = (phase: string, tx = true): Reply => [200, { handle, chainId: 100, phase,
  ...(tx ? { tx: purchaseHash, validUntilMs: Date.now() + 60_000 } : {}) }];

function openPayment(script: Record<string, Reply[]> = {}) {
  location.hash = paymentRoute;
  return mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    script,
  );
}
function expectNothingToPay(button: (label: string) => HTMLButtonElement | undefined) {
  for (const label of ["Pay", "Approve 6.08 xBZZ", "Pay 6.08 xBZZ"]) expect(button(label), label).toBeUndefined();
}

test("after a reload a sent purchase is followed without a press and never offered again", async () => {
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:" + purchaseHash);
  let receipt: unknown = null;
  const wallet = stubWallet(() => receipt);
  const script: Record<string, Reply[]> = { [confirmPath]: ["lost"] };
  const ui = openPayment(script);
  await appears(() => ui.line() === checking, "the sent purchase is recognised");
  expect(ui.details()).toEqual(purchaseDetails);
  expectNothingToPay(ui.button);

  // A mined receipt is display only. The service has not said it is paid.
  receipt = receiptOf("0x1");
  await advance(6_000);
  expect(wallet.methods).toContain("eth_getTransactionReceipt");
  expect(ui.line()).toBe(checking);
  script[confirmPath] = [reply("waiting", false)];
  await advance(60_000);
  await appears(() => ui.line() === checking, "a receipt outranks not found");
  expectNothingToPay(ui.button);

  // The answer counts for a minute, so the page has to ask while it is fresh.
  script[confirmPath] = [reply("ready")];
  document.dispatchEvent(new Event("visibilitychange"));
  await appears(() => ui.line() === paid, "the service marks it paid");
  // Reading never asked the wallet for anything.
  expect(wallet.methods).not.toContain("eth_requestAccounts");
  expect(wallet.sends).toEqual([]);
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);
});

test("a phone that hides the page behind its wallet does not end the looking", async () => {
  // The wallet app is open and has not answered.
  const wallet = stubWallet(() => null, () => new Promise(() => {}));
  const script: Record<string, Reply[]> = {};
  const ui = openPayment(script);
  await ui.click("Pay");
  await appears(() => wallet.methods.includes("eth_requestAccounts"), "wallet asked");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  try {
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(60_000);
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
  }
  script[confirmPath] = [reply("preparing")];
  document.dispatchEvent(new Event("visibilitychange"));
  await appears(() => ui.line() === preparing, "the service's answer");
  expect(wallet.sends).toEqual([]);
  expectNothingToPay(ui.button);
});

test("only a reverted receipt says the payment failed, and the service still has the last word", async () => {
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:" + purchaseHash);
  const wallet = stubWallet(() => receiptOf("0x0"));
  const script: Record<string, Reply[]> = {};
  const ui = openPayment(script);
  await appears(() => ui.line() === checking, "the sent purchase is recognised");
  await advance(6_000);
  await appears(() => failed.test(ui.line()), "reverted receipt");
  expect(ui.details()).toEqual(purchaseDetails);
  expect(ui.button("Done")?.disabled).toBe(false);
  expectNothingToPay(ui.button);
  // The stored marker must never be removed, even after a revert.
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);
  await advance(30_000);
  expect(ui.line()).toMatch(failed);
  expect(wallet.sends).toEqual([]);

  script[confirmPath] = [reply("preparing")];
  await advance(60_000);
  await appears(() => ui.line() === preparing, "a payment the service found");
});

test("a reverted payment is not called failed while the order may have been bought by another", async () => {
  localStorage.setItem(await storageSlot(order, payer), "buy:" + purchaseHash);
  const wallet = stubWallet(() => receiptOf("0x0"));
  wallet.lost.bought = true;
  const ui = openPayment();
  await appears(() => ui.line() === checking, "the sent payment");
  await advance(30_000);
  expect(wallet.methods).toContain("eth_getTransactionCount");
  expect(ui.line()).toBe(checking);
  expectNothingToPay(ui.button);
  wallet.lost.bought = false;
  await advance(20_000);
  await appears(() => failed.test(ui.line()), "failed once no purchase is found");
  expectNothingToPay(ui.button);
  expect(wallet.sends).toEqual([]);
});

test("the host's page reads no wallet, and only the service's answer opens the camera", async () => {
  localStorage.setItem(await storageSlot(order, payer), "buy:" + purchaseHash);
  const wallet = stubWallet(() => receiptOf("0x1"));
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const confirmations: Reply[] = ["lost"];
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
      [confirmPath]: confirmations,
    },
  );
  await appears(() => ui.button("Copy payment link"), "the link");
  // A few lost answers. After more of them the page asks only once a minute.
  await advance(5_000);
  expect(ui.button("Open camera")).toBeUndefined();
  expectNothingToPay(ui.button);

  confirmations[0] = reply("ready");
  await advance(20_000);
  await appears(() => ui.button("Open camera"), "open camera after the service's answer");
  expect(ui.line()).toBe("Paid / You can go live now.");
  expect(ui.button("Copy payment link")).toBeUndefined();
  expect(wallet.methods).toEqual([]);
  expect(wallet.sends).toEqual([]);
});

test("a purchase sent here is followed, and nothing offers to pay it again", async () => {
  const slot = await storageSlot(order, payer);
  let receipt: unknown = null;
  const wallet = stubWallet(() => receipt);
  const confirmations: Reply[] = [reply("waiting", false)];
  const ui = openPayment({ [confirmPath]: confirmations });
  await ui.click("Pay");
  await appears(() => ui.button("Pay 6.08 xBZZ"), "second step");
  expect(ui.text()).toContain("2 of 2");
  expect(ui.text()).toMatch(/About [0-9.]+ xDAI/);
  expect(wallet.sends).toEqual([]);
  confirmations[0] = "lost";
  await ui.click("Pay 6.08 xBZZ");
  await appears(() => ui.line() === checking, "sent");
  expect(ui.details()).toEqual(purchaseDetails);
  expectNothingToPay(ui.button);

  confirmations[0] = reply("waiting", false);
  await advance(20_000);
  expect(ui.line()).toBe(checking);

  // The quote runs out while the purchase is out. It is still followed.
  await advance(605_000);
  expect(ui.line()).toBe(notFound);
  expectNothingToPay(ui.button);
  confirmations[0] = reply("expired", false);
  await advance(61_000);
  await appears(() => ui.line() === expiredForPayer, "expired");
  // While a sent payment may still arrive, the host cannot make another link.
  const heldUntilMs = Math.ceil((Date.now() + 20 * 60_000) / 60_000) * 60_000;
  confirmations[0] = [200, { handle, chainId: 100, phase: "expired", heldUntilMs }];
  await ui.click("Check again");
  await appears(() => ui.line() === expired + " Ask the host for a new link after " + clock(heldUntilMs) + ".", "the end of the wait");
  expect(ui.button("Check again")?.disabled).toBe(false);
  expectNothingToPay(ui.button);

  receipt = receiptOf("0x0");
  confirmations[0] = reply("expired", false);
  await ui.click("Check again");
  await appears(() => /^Payment failed \/ Ask the host for a new link\.$/.test(ui.line()), "reverted");
  expectNothingToPay(ui.button);
  expect(wallet.sends).toHaveLength(1);
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);
});

test("a lost payment is offered again only once the chain shows it never happened, and is then paid once", async () => {
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:?");
  const wallet = stubWallet(() => null);
  wallet.lost.bought = true;
  const ui = openPayment();
  await appears(() => ui.line() === notFound, "unknown after the reload");
  await ui.click("Check again");
  await advance(20_000);
  expect(ui.line()).toBe(notFound);
  expectNothingToPay(ui.button);

  // It was declined. Looking alone changes nothing: the person asks.
  wallet.lost.bought = false;
  await advance(130_000);
  expect(ui.line()).toBe(notFound);
  await ui.click("Check again");
  await appears(() => ui.button("Pay")?.disabled === false, "the same order again");
  expect(wallet.sends).toEqual([]);
  await ui.click("Pay");
  await ui.click("Pay 6.08 xBZZ");
  await appears(() => ui.line() === checking, "sent");
  expect(wallet.sends).toHaveLength(1);
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);
  expectNothingToPay(ui.button);
});

test("an approval left open in the wallet does not block the order", async () => {
  localStorage.setItem(await storageSlot(order, payer), "approve:?");
  const wallet = stubWallet(() => null);
  wallet.lost.pending = true;
  const ui = openPayment();
  await ui.click("Pay");
  await appears(() => ui.line() === "Couldn’t check the approval / Check your wallet.", "still on its way");
  expectNothingToPay(ui.button);
  wallet.lost.pending = false;
  await ui.click("Check again");
  await appears(() => ui.button("Pay 6.08 xBZZ"), "goes on");
  expect(wallet.sends).toEqual([]);
});

test("the payer is told that the payment was not found, and Check again brings it back", async () => {
  const wallet = stubWallet(() => null);
  const script: Record<string, Reply[]> = { [reviewPath]: [[404, {}]] };
  const ui = openPayment(script);
  await appears(() => ui.line() === "Couldn’t find this payment / Check the link and your account.", "not found");
  expectNothingToPay(ui.button);
  await ui.click("Check again");
  await appears(() => ui.button("Check again"), "still not found");
  expectNothingToPay(ui.button);
  delete script[reviewPath];
  await ui.click("Check again");
  await appears(() => ui.button("Pay")?.disabled === false, "found");
  expect(ui.text()).toMatch(/Start within\s*About four days/);
  expect(new Set(wallet.methods)).toEqual(new Set(["eth_accounts", "eth_chainId"]));
});

test("while the order cannot be read nothing offers to pay, whatever this browser asked before", async () => {
  const slot = await storageSlot(order, payer);
  const settling: Reply = [503, { error: "live_quote_settling", waitingFor: "price_update" }];
  for (const stored of ["approve:?", "buy:?", "buy:" + purchaseHash]) {
    for (const answer of [[503, {}], "lost", settling] as Reply[]) {
      localStorage.setItem(slot, stored);
      const wallet = stubWallet(() => null);
      const script: Record<string, Reply[]> = { [reviewPath]: [answer] };
      const ui = openPayment(script);
      await appears(() => ui.calls.includes(reviewPath), "order read");
      for (let waited = 0; waited < 100_000; waited += 5_000) {
        await advance(5_000);
        expectNothingToPay(ui.button);
        expect(ui.text()).not.toContain("Nothing was sent");
      }
      expect(wallet.methods).toEqual([]);
      delete script[reviewPath];
      await ui.click(ui.button("Check again") ? "Check again" : "Try again");
      if (stored === "approve:?") await appears(() => ui.button("Pay")?.disabled === false, "the order again");
      else {
        await appears(() => ui.line() === (stored === "buy:?" ? notFound : checking), stored);
        expectNothingToPay(ui.button);
      }
      expect(wallet.sends).toEqual([]);
      unmount();
      vi.useRealTimers();
    }
  }
});

test("a price that settles after an unanswered approval does not say that nothing was sent", async () => {
  localStorage.setItem(await storageSlot(order, payer), "approve:?");
  stubWallet(() => null);
  const script: Record<string, Reply[]> = {};
  const ui = openPayment(script);
  await appears(() => ui.button("Pay")?.disabled === false, "pay offered");
  script[reviewPath] = [[503, { error: "live_quote_settling", waitingFor: "price_update" }]];
  await ui.click("Pay");
  await appears(() => ui.text().includes("Getting the price"), "the wait");
  expect(ui.text()).not.toContain("Nothing was sent");
});

test("a tab that comes back into view sees what another tab asked of the wallet", async () => {
  const wallet = stubWallet(() => null);
  const ui = openPayment();
  await appears(() => ui.button("Pay")?.disabled === false, "pay offered");
  localStorage.setItem(await storageSlot(order, payer), "buy:?");
  document.dispatchEvent(new Event("visibilitychange"));
  await appears(() => ui.line() === notFound, "the other tab's request");
  expectNothingToPay(ui.button);
  expect(wallet.sends).toEqual([]);
});

test("a price that had already expired is only checked", async () => {
  localStorage.setItem(await storageSlot(order, payer), "buy:" + purchaseHash);
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() - 10_000, phase: "expired", transactions: [],
  };
  const ui = openPayment({ ["GET /api/public/live-payment/" + handle]: [[200, { funding }]] });
  await appears(() => ui.button("Check again"), "check offered");
  expect(ui.line()).toBe(expired);
  expectNothingToPay(ui.button);
  expect(ui.calls.filter(c => c === reviewPath)).toEqual([]);
});

test("malformed and unhashed stored values block the review and match case-insensitive payer slots", async () => {
  const slot = await storageSlot(order, payer);
  const upperPayer = payer.toUpperCase();
  const validApprove = "approve:0x" + "8".repeat(64);

  localStorage.setItem(slot, validApprove);
  expect(await pendingStoragePurchase(order, upperPayer)).toBeUndefined();

  localStorage.setItem(slot, "buy:" + purchaseHash);
  expect(await pendingStoragePurchase(order, upperPayer)).toEqual({ action: "buy", hash: purchaseHash });

  // An unanswered approval says nothing about a payment.
  localStorage.setItem(slot, "approve:?");
  expect(await pendingStoragePurchase(order, upperPayer)).toBeUndefined();

  for (const malformed of ["", "junk", "buy:bad", "approve:0x" + "0".repeat(64), "buy:0x" + "0".repeat(64)]) {
    localStorage.setItem(slot, malformed);
    expect(await pendingStoragePurchase(order, upperPayer), malformed).toEqual({ action: "unknown" });
  }

  // On the mounted page neither a malformed nor an unhashed record opens the wallet.
  for (const stored of ["corrupted-record", "buy:?"]) {
    localStorage.setItem(slot, stored);
    const wallet = stubWallet(() => null);
    wallet.lost.pending = true;
    const ui = openPayment();
    await appears(() => ui.line() === notFound, stored);
    expectNothingToPay(ui.button);
    await advance(10_000);
    // Checking again never brings the price back on the way.
    await ui.click("Check again");
    expectNothingToPay(ui.button);
    await appears(() => ui.line() === notFound, stored + " after a check");
    // The chain is read for a lost request. The wallet is never opened.
    expect(wallet.methods).toEqual(stored === "buy:?"
      ? ["eth_chainId", "eth_getTransactionCount", "eth_getTransactionCount", "eth_call"] : []);
    expect(localStorage.getItem(slot)).toBe(stored);
    unmount();
    vi.useRealTimers();
  }
});

test("a paid host moves past checking for an existing stream on initial mount and after retry", async () => {
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
  );
  // Whether an order waits is not known yet, so no title is asked for.
  expect(ui.root.querySelector('[role="status"][aria-label="Loading"]')).toBeTruthy();
  expect(ui.root.querySelector("input")).toBeNull();
  await appears(() => ui.button("Continue to payment"), "host reaches setup form");
  expect(ui.root.querySelector('[role="status"][aria-label="Loading"]')).toBeNull();
  expect(ui.root.querySelector<HTMLInputElement>("input")?.placeholder).toBe("Give your live a title");
  expect(ui.calls).toContain("GET /api/live/active");
  expect(ui.calls).toContain("GET /api/live/reserved-setup");

  unmount();
  vi.useRealTimers();

  const retryUi = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    { "GET /api/live/active": [[503, {}], [200, { active: null }]] },
  );
  await appears(() => retryUi.button("Try again"), "retry button after initial check fails");
  await retryUi.click("Try again");
  await appears(() => retryUi.button("Continue to payment"), "host reaches setup form after retry");
});

test("a released order shows the released message on load and after a check without starting a refresh timer", async () => {
  const publicFunding = (phase: "preparing" | "released") => ({
    method: "contract",
    network: "Gnosis",
    community,
    contractAddress: postage,
    amountDisplay: amount,
    expiresAtMs: Date.now() + 600_000,
    phase,
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }],
  });

  // On initial load, a released order renders the released message rather than a payment to wait for.
  location.hash = paymentRoute;
  const loadedUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={null} signIn={() => {}} leave={() => {}} />,
    { ["GET /api/public/live-payment/" + handle]: [[200, { funding: publicFunding("released") }]] },
  );
  await appears(() => loadedUi.line() === tooShort, "released message on initial load");
  expect(loadedUi.details()).toEqual(purchaseDetails);
  expect(loadedUi.button("Sign in")).toBeUndefined();
  expect(loadedUi.button("Open camera")).toBeUndefined();
  expectNothingToPay(loadedUi.button);

  unmount();
  vi.useRealTimers();

  // After Verify returns released with a validUntilMs, the stale verify-again timer must not start.
  location.hash = paymentRoute;
  const verifiedUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    {
      ["GET /api/public/live-payment/" + handle]: [[200, { funding: publicFunding("preparing") }]],
      [confirmPath]: [[200, { handle, chainId: 100, phase: "released", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }]],
    },
  );
  await appears(() => verifiedUi.line() === tooShort, "released message without a press");
  expect(verifiedUi.details()).toEqual(purchaseDetails);
  expect(verifiedUi.button("Open camera")).toBeUndefined();
  expectNothingToPay(verifiedUi.button);

  await advance(120_000);
  expect(verifiedUi.line()).toBe(tooShort);
});

test("a released order on the paid host preserves the browser streaming warning when creating a new invitation", async () => {
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const nextSetup = { id: "22222222-2222-4222-8222-222222222222", communityId: community, title: "Next stream", createdAtMs: 2 };
  const captureWarning = "This browser may not stream video. Check the device you’ll stream from before paying.";
  const releaseCopy = "Your storage no longer covers a replay. Your payment is still recorded.";
  const publicFunding = {
    method: "contract",
    network: "Gnosis",
    community,
    contractAddress: postage,
    amountDisplay: amount,
    expiresAtMs: Date.now() + 600_000,
    phase: "preparing",
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }],
  };
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }], [200, { setupId: null }]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
      ["GET /api/public/live-payment/" + handle]: [[200, { funding: publicFunding }]],
      [confirmPath]: [[200, { handle, chainId: 100, phase: "released", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }]],
      // The first read of the new setup fails, so the notice must stay beside it.
      "POST /api/live/setup": [[503, {}], [200, { setup: nextSetup, reservationPath: "/api/live/setup/reserve/" + "5".repeat(64) }]],
    },
  );

  await appears(() => ui.root.querySelector<HTMLInputElement>("input[maxlength]"), "host returns to setup form");
  expect(ui.text()).toContain(releaseCopy);
  expect(ui.text()).toContain(captureWarning);

  const input = ui.root.querySelector<HTMLInputElement>("input[maxlength]")!;
  input.value = "Next stream";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  await ui.click("Continue to payment");
  await appears(() => ui.root.querySelector('[role="alert"]'), "the invitation failed");
  expect(ui.text()).toContain(releaseCopy);
  expect(ui.text()).toContain(captureWarning);
  await ui.click("Continue to payment");
  await appears(() => ui.button("Copy link"), "new invitation created");
  expect(ui.text()).not.toContain(releaseCopy);
  expect(ui.text()).toContain(captureWarning);
});

test("a failed read after a release still says the payment is recorded", async () => {
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "preparing",
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }],
  };
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }], [503, {}]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
      ["GET /api/public/live-payment/" + handle]: [[200, { funding }]],
      [confirmPath]: [[200, { handle, chainId: 100, phase: "released", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }]],
    },
  );
  await appears(() => ui.text().includes("Couldn’t check live storage."), "the read failed");
  expect(ui.text()).toContain("Your payment is still recorded.");
});

test("setup check probes bitrateMode constant and latencyMode realtime, and unpaid hosts show the setup warning too", async () => {
  const probedConfigs: VideoEncoderConfig[] = [];
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("VideoEncoder", Object.assign(function VideoEncoder() {}, {
    isConfigSupported: async (config: VideoEncoderConfig) => {
      probedConfigs.push(config);
      // Accept bare configs, reject constant + realtime (mimics a stricter encoder).
      const strict = config.bitrateMode === "constant" && config.latencyMode === "realtime";
      return { supported: !strict, config };
    },
  }));
  vi.stubGlobal("AudioEncoder", Object.assign(function AudioEncoder() {}, {
    isConfigSupported: async (config: AudioEncoderConfig) => ({ supported: true, config }),
  }));
  const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [],
        getVideoTracks: () => [],
        getAudioTracks: () => [],
      })),
    },
  });
  try {
    // Paid host sees the warning because setup probes constant + realtime.
    const paid = mountView(
      () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
      { "GET /api/live/reserved-setup": [[200, { setupId: null }]] },
    );
    await appears(
      () => paid.text().includes("This browser may not stream video."),
      "paid host sees warning when constant+realtime unsupported",
    );
    expect(probedConfigs.length).toBeGreaterThan(0);
    expect(probedConfigs.every((c) => c.bitrateMode === "constant" && c.latencyMode === "realtime")).toBe(true);

    // Unpaid host gets the same setup warning without importing live-capture.ts.
    const unpaid = mountView(
      () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer }} onClose={() => {}} />,
      { "GET /api/live/active": [[200, { active: null }]] },
    );
    await appears(
      () => unpaid.text().includes("This browser may not stream video."),
      "unpaid host sees setup warning",
    );
  } finally {
    if (previousMediaDevices) Object.defineProperty(navigator, "mediaDevices", previousMediaDevices);
    else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
  }
});

test("released during Go live closes the camera, returns to setup with the released notice, and keeps other confirm errors retryable", async () => {
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const releaseCopy = "Your storage no longer covers a replay. Your payment is still recorded.";
  const publicFunding = {
    method: "contract",
    network: "Gnosis",
    community,
    contractAddress: postage,
    amountDisplay: amount,
    expiresAtMs: Date.now() + 600_000,
    phase: "preparing",
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }],
  };
  const stopVideo = vi.fn();
  const stopAudio = vi.fn();
  const fakeVideoTrack = {
    kind: "video", readyState: "live", enabled: true, stop: stopVideo,
    getSettings: () => ({ width: 1280, height: 720 }),
    addEventListener() {}, removeEventListener() {},
  };
  const fakeAudioTrack = {
    kind: "audio", readyState: "live", enabled: true, stop: stopAudio,
    getSettings: () => ({ channelCount: 1, sampleRate: 48_000 }),
    addEventListener() {}, removeEventListener() {},
  };
  const fakeStream = {
    getTracks: () => [fakeVideoTrack, fakeAudioTrack],
    getVideoTracks: () => [fakeVideoTrack],
    getAudioTracks: () => [fakeAudioTrack],
  } as unknown as MediaStream;

  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("VideoEncoder", Object.assign(function VideoEncoder() {}, {
    isConfigSupported: async (config: unknown) => ({ supported: true, config }),
  }));
  vi.stubGlobal("AudioEncoder", Object.assign(function AudioEncoder() {}, {
    isConfigSupported: async (config: unknown) => ({ supported: true, config }),
  }));
  const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => fakeStream) },
  });
  try {
    const ui = mountView(
      () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
      {
        "GET /api/live/reserved-setup": [[200, { setupId }], [200, { setupId: null }]],
        ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
        ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
        ["GET /api/public/live-payment/" + handle]: [[200, { funding: publicFunding }]],
        [confirmPath]: [
          [200, { handle, chainId: 100, phase: "ready", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }],
          [503, {}],
          [200, { handle, chainId: 100, phase: "released", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }],
        ],
      },
    );

    await appears(() => ui.button("Open camera"), "open camera ready without a press");
    // Supported browser shows no early browser-streaming warning.
    expect(ui.text()).not.toContain("This browser may not stream video");

    await ui.click("Open camera");
    await appears(() => ui.button("Go live")?.disabled === false, "camera preview ready");

    // Non-released confirm failure keeps the camera open with the retryable error.
    await ui.click("Go live");
    await appears(
      () => ui.text().includes("Couldn’t check the purchase") && ui.text().includes("Nothing started."),
      "retryable confirm failure",
    );
    expect(stopVideo).not.toHaveBeenCalled();
    expect(stopAudio).not.toHaveBeenCalled();
    expect(ui.button("Try again")?.disabled).toBe(false);

    // Released at Go live closes the camera, stops tracks, returns to setup with the released notice, and never starts.
    await ui.click("Try again");
    await appears(() => ui.root.querySelector<HTMLInputElement>("input[maxlength]"), "returned to setup after released at go live");
    expect(stopVideo).toHaveBeenCalledTimes(1);
    expect(stopAudio).toHaveBeenCalledTimes(1);
    expect(ui.text()).toContain(releaseCopy);
    expect(ui.button("Go live")).toBeUndefined();
    expect(ui.calls.some(call => call.includes("/go-live") || call.includes("/broadcast"))).toBe(false);
  } finally {
    if (previousMediaDevices) Object.defineProperty(navigator, "mediaDevices", previousMediaDevices);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  }
});

test("the page's own looking never disturbs the wallet, and a payment made elsewhere ends the offer", async () => {
  const wallet = stubWallet(() => null);
  const confirms: (AbortSignal | null | undefined)[] = [];
  let hold: Promise<void> | undefined;
  let phase: "waiting" | "preparing" = "waiting";
  const script: Record<string, Reply[]> = {};
  const ui = openPayment(script);
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    if (init.method !== "POST") return answer(path, init);
    confirms.push(init.signal);
    if (hold) await hold;
    return Response.json((reply(phase, phase !== "waiting") as [number, unknown])[1]);
  });
  await appears(() => ui.button("Pay"), "price shown");
  await advance(2_000);

  // A look that is out is dropped when Pay is pressed, whatever it says later.
  let release!: () => void;
  hold = new Promise<void>(resolve => { release = resolve; });
  await advance(10_000);
  const dropped = confirms.at(-1)!;
  expect(dropped.aborted).toBe(false);
  hold = undefined;
  await ui.click("Pay");
  expect(dropped.aborted).toBe(true);
  release();
  await appears(() => ui.button("Pay 6.08 xBZZ"), "second step");

  // The offer stays while the page looks, and the fee renews without a request.
  await advance(125_000);
  await appears(() => ui.button("Pay 6.08 xBZZ")?.disabled === false, "offer renewed");
  expect(wallet.methods.filter(method => method === "eth_requestAccounts")).toHaveLength(1);
  expect(wallet.sends).toEqual([]);

  phase = "preparing";
  await advance(20_000);
  await appears(() => ui.line() === preparing, "paid elsewhere");
  expectNothingToPay(ui.button);
  expect(wallet.sends).toEqual([]);
});

test("Pay looks for an earlier payment first and stops when that cannot be read", async () => {
  const wallet = stubWallet(() => null);
  const confirmations: Reply[] = [[503, {}]];
  const ui = openPayment({ [confirmPath]: confirmations });
  await ui.click("Pay");
  await appears(() => ui.line() === unread, "stopped");
  // The order and the connected account were read before Pay was offered, and nothing since.
  expect(ui.calls.filter(c => c === reviewPath)).toHaveLength(1);
  expect(wallet.methods).toEqual(["eth_accounts", "eth_chainId"]);
  expect(ui.button("Pay")).toBeUndefined();

  confirmations[0] = reply("confirming");
  await ui.click("Check again");
  await appears(() => ui.line() === checking, "found");
  expectNothingToPay(ui.button);
  expect(wallet.methods).toEqual(["eth_accounts", "eth_chainId"]);
});

test("another account or network is named before Pay can be pressed, and a changed wallet is seen at once", async () => {
  const wallet = stubWallet(() => null);
  const state = { accounts: ["0x" + "8".repeat(40)], chain: "0x64" };
  const listeners = new Map<string, (() => void)[]>();
  const asked = vi.fn();
  vi.stubGlobal("ethereum", {
    async request(call: { method: string }) {
      asked(call.method);
      if (call.method === "eth_accounts") return state.accounts;
      if (call.method === "eth_chainId") return state.chain;
      throw new Error("the wallet was opened");
    },
    on: (name: string, listener: () => void) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]); },
    removeListener() {},
  });
  const ui = openPayment();
  // Until the wallet has answered, the price is shown and Pay cannot be pressed.
  let early = false;
  await appears(() => { early ||= ui.button("Pay")?.disabled === false; return ui.line().startsWith("Wrong account"); }, "account named");
  expect(early).toBe(false);
  expect(ui.line()).toBe("Wrong account / Switch to the one you signed in with.");
  expectNothingToPay(ui.button);

  state.accounts = [payer];
  state.chain = "0x1";
  for (const changed of listeners.get("accountsChanged") ?? []) changed();
  await appears(() => ui.line() === "Switch to Gnosis / Your wallet is on another network.", "network named");
  expectNothingToPay(ui.button);
  state.chain = "0x64";
  await ui.click("Check again");
  await appears(() => ui.button("Pay")?.disabled === false, "pay offered");

  // Switching away afterwards takes the offer back.
  state.accounts = [];
  for (const changed of listeners.get("accountsChanged") ?? []) changed();
  await appears(() => ui.line() === "Connect a wallet / You pay from a Gnosis wallet.", "nobody connected");
  expectNothingToPay(ui.button);
  expect(new Set(asked.mock.calls.flat())).toEqual(new Set(["eth_accounts", "eth_chainId"]));
  expect(wallet.sends).toEqual([]);
});

test("a host whose sponsor reserved can send the link or open it, and nothing is asked of a wallet here", async () => {
  const wallet = stubWallet(() => null);
  const signIn = vi.fn();
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} signIn={signIn} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
    },
  );
  await appears(() => ui.button("Copy payment link"), "the link");
  const offered = () => [...ui.root.ownerDocument.querySelectorAll("button")].map(row => row.textContent?.trim()).filter(Boolean);
  expect(offered().filter(label => /pay|sign in/i.test(label!))).toEqual(["Copy payment link"]);
  expect(ui.text()).toContain("6.08 xBZZ");
  expect(ui.text()).toContain("Studio stream");
  await advance(30_000);
  expect(ui.text()).toContain("Price held until");
  expectNothingToPay(ui.button);
  expect(offered().filter(label => /pay|sign in/i.test(label!))).toEqual(["Copy payment link"]);
  expect(signIn).not.toHaveBeenCalled();
  expect(ui.calls).not.toContain(reviewPath);
  expect(wallet.methods).toEqual([]);
});

test("nothing offers to pay after a purchase was seen or recorded, whatever the service says next", async () => {
  // Seen, gone, unreadable, expired.
  const seen: Reply[] = [reply("confirming")];
  const seenUi = openPayment({ [confirmPath]: seen });
  await appears(() => seenUi.line() === checking, "seen");
  expectNothingToPay(seenUi.button);
  const gone = notFound;
  seen[0] = reply("waiting", false);
  await advance(10_000);
  await appears(() => seenUi.line() === gone, "missing after seen");
  expect(seenUi.button("Check again")?.disabled).toBe(false);
  expect(seenUi.details()).toEqual(purchaseDetails);
  seen[0] = [503, {}];
  await seenUi.click("Check again");
  await advance(60_000);
  expect(seenUi.line()).toBe(gone);
  expectNothingToPay(seenUi.button);
  seen[0] = reply("expired", false);
  await seenUi.click("Check again");
  expect(seenUi.line()).toBe(gone);
  expectNothingToPay(seenUi.button);
  unmount();
  vi.useRealTimers();

  // Recorded, unreadable, released.
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "preparing",
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }],
  };
  const recorded: Reply[] = [[503, {}]];
  const recordedUi = openPayment({
    ["GET /api/public/live-payment/" + handle]: [[200, { funding }]], [confirmPath]: recorded,
  });
  await appears(() => recordedUi.line() === preparing, "recorded");
  // One failed read changes nothing; failing on and on says so, with a button.
  await advance(2_000);
  expect(recordedUi.line()).toBe(preparing);
  await advance(60_000);
  expect(recordedUi.line()).toBe("Couldn’t check the storage / Your payment went through.");
  expectNothingToPay(recordedUi.button);
  recorded[0] = reply("released");
  await recordedUi.click("Check again");
  await appears(() => recordedUi.line() === tooShort, "released");
  expectNothingToPay(recordedUi.button);
});

test("a host whose session ends keeps the price, how long it holds and the link, with the sign-in beside them", async () => {
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const signIn = vi.fn();
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} signIn={signIn} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
      [confirmPath]: [[401, { error: "session_required" }]],
    },
  );
  await appears(() => ui.button("Sign in"), "the sign-in");
  expect(ui.text()).toContain("6.08 xBZZ");
  expect(ui.text()).toContain("Price held until");
  expect(ui.button("Copy payment link")).toBeTruthy();
  expectNothingToPay(ui.button);
  // No wallet in this browser, so no way to pay here.
  expect([...ui.root.querySelectorAll("a")].map(a => a.textContent)).not.toContain("Pay");
  await ui.click("Sign in");
  expect(signIn).toHaveBeenCalledTimes(1);
});

// The server refuses every payment route by this name until a new community's
// registration is final. Each page names the wait and offers no way to pay.
test("a new community's payment pages say what they wait for and open afterwards", async () => {
  stubWallet(() => null);
  const wait = "This community is being confirmed / Paying opens in a few minutes.";
  const hostWait = "Waiting for the network to confirm this new community.";
  const refused: Reply = [503, { error: "community_registration_confirming" }];
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [],
  };
  const page = (route: string) => {
    location.hash = route;
    return <LivePaymentPage route={route} community={community} session={session} signIn={() => {}} leave={() => {}} />;
  };
  const spend = ["Pay", "Check again", "Sign in to pay", "Open camera"];

  const payment = mountView(() => page(paymentRoute), {
    ["GET /api/public/live-payment/" + handle]: [refused, [200, { funding }]],
  }, funding.expiresAtMs);
  await appears(() => payment.line() === wait, "the payment link names the wait");
  for (const label of spend) expect(payment.button(label), label).toBeUndefined();
  expect(payment.text()).not.toContain("Check the link");
  await payment.click("Try again");
  await appears(() => payment.button("Pay"), "the order opens afterwards");
  expect(payment.text()).not.toContain("being confirmed");
  unmount();

  const invite = mountView(() => page("#/live-invite/" + handle), {
    ["POST /api/live/setup/reserve/" + handle]: [refused],
  });
  await invite.click("Reserve");
  await appears(() => invite.line() === wait, "the invitation names the wait");
  expect(location.hash).toBe("#/live-invite/" + handle);
  unmount();

  const host = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    { "GET /api/live/reserved-setup": [refused, [200, { setupId: null }]] },
  );
  await appears(() => host.text().includes(hostWait), "the host's page names the wait");
  expect(host.button("Continue to payment")).toBeUndefined();
  await host.click("Try again");
  await appears(() => host.button("Continue to payment"), "the host can start afterwards");
  expect(host.text()).not.toContain(hostWait);
});

test("the service hears that the wallet is opened and that it sent the payment, and a late price opens nothing", async () => {
  const wallet = stubWallet(() => null);
  const script: Record<string, Reply[]> = { [openedPath]: [[409, { error: "live_price_ending" }]] };
  const ui = openPayment(script);
  await ui.click("Pay");
  await ui.click("Pay 6.08 xBZZ");
  await appears(() => ui.line() === "This price is about to end / Nothing was paid. Ask the host for a new link.", "too late");
  expect(ui.button("Done")).toBeTruthy();
  expectNothingToPay(ui.button);
  expect(wallet.sends).toEqual([]);
  expect(ui.calls).not.toContain(sentPath);
  unmount();
  vi.useRealTimers();

  const paying = openPayment({ [sentPath]: ["lost", [200, { recorded: true }]] });
  await paying.click("Pay");
  await paying.click("Pay 6.08 xBZZ");
  await appears(() => paying.line() === checking, "sent");
  expect(paying.calls).toContain(openedPath);
  expect(paying.calls.indexOf(sentPath)).toBeGreaterThan(paying.calls.indexOf(openedPath));
  // A lost report is made again, and then it is enough.
  await advance(30_000);
  expect(paying.calls.filter(call => call === sentPath)).toHaveLength(2);
  expect(wallet.sends).toHaveLength(1);
});

test("while an earlier payment may still arrive everyone who waits reads why and how long", async () => {
  const wallet = stubWallet(() => null);
  const untilMs = Date.now() + 20 * 60_000;
  const held: Reply = [409, { error: "live_payment_on_its_way", untilMs }];
  const script: Record<string, Reply[]> = { [reviewPath]: [held] };
  const ui = openPayment(script);
  await appears(() => /^An earlier payment may still arrive \/ Don’t pay yet\. Try again after \d\d:\d\d\.$/.test(ui.line()), "the payer");
  expectNothingToPay(ui.button);
  delete script[reviewPath];
  await ui.click("Try again");
  await ui.click("Pay");
  await appears(() => ui.button("Pay 6.08 xBZZ"), "goes on once it is over");
  // It turns up between the price and the press.
  script[reviewPath] = [held];
  await ui.click("Pay 6.08 xBZZ");
  await appears(() => /Don’t pay yet\. Try again after \d\d:\d\d\.$/.test(ui.line()), "at the last moment");
  expect(wallet.sends).toEqual([]);
  unmount();
  vi.useRealTimers();

  const route = "#/live-invite/" + handle;
  location.hash = route;
  const invited = mountView(
    () => <LivePaymentPage route={route} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    { ["POST /api/live/setup/reserve/" + handle]: [held] },
  );
  await invited.click("Reserve");
  await appears(() => /^An earlier payment may still arrive \/ Nothing is reserved\. Try again after \d\d:\d\d\.$/.test(invited.line()), "whoever reserves");
  unmount();
  vi.useRealTimers();

  const host = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    { "GET /api/live/reserved-setup": [[200, { setupId: null, heldUntilMs: untilMs }]] },
  );
  const notice = () => /An earlier payment may still arrive\. The next price opens after \d\d:\d\d\./.test(document.body.textContent ?? "");
  await appears(notice, "the host");
  await advance(21 * 60_000);
  expect(notice()).toBe(false);
});

test("after a payer declines in the wallet, the page offers the same payment again at once", async () => {
  const wallet = stubWallet(() => null);
  const provider = (window as unknown as { ethereum: { request: (ask: { method: string }) => Promise<unknown> } }).ethereum;
  const answer = provider.request;
  let declined = 0;
  provider.request = async ask => {
    if (ask.method === "eth_sendTransaction" && !declined++) throw Object.assign(new Error("declined"), { code: 4001 });
    return answer(ask);
  };
  const script: Record<string, Reply[]> = {};
  const ui = openPayment(script);
  await ui.click("Pay");
  await ui.click("Pay 6.08 xBZZ");
  // From here on the service knows that the wallet was asked. This page knows more.
  script[confirmPath] = [[200, { handle, chainId: 100, phase: "waiting", reported: "opened" }]];
  await appears(() => ui.line() === "Not paid / You declined it in your wallet.", "declined");
  await ui.click("Try again");
  await appears(() => ui.button("Pay 6.08 xBZZ")?.disabled === false, "the same payment");
  expect(ui.text()).toContain("Price held until");
  await advance(15_000);
  expect(ui.text()).not.toContain("may be on its way");
  expect(wallet.sends).toEqual([]);
  await ui.click("Pay 6.08 xBZZ");
  await appears(() => ui.line() === checking, "sent");
  expect(wallet.sends).toHaveLength(1);
});

test("another browser says that a payment is on its way, or to look in the wallet first", async () => {
  const wallet = stubWallet(() => null);
  const said = (reported: string): Reply => [200, { handle, chainId: 100, phase: "waiting", heldUntilMs: Date.now() + 40 * 60_000, reported }];
  // Sent just after the page last asked: pressing Pay asks again and stops there.
  const script: Record<string, Reply[]> = { [confirmPath]: [reply("waiting", false), said("sent")] };
  const sent = openPayment(script);
  await sent.click("Pay");
  await appears(() => sent.line() === "A payment is on its way / Don’t pay again.", "sent elsewhere");
  expectNothingToPay(sent.button);
  await advance(6 * 60_000);
  expectNothingToPay(sent.button);
  script[confirmPath] = [reply("preparing")];
  document.dispatchEvent(new Event("visibilitychange"));
  await appears(() => sent.line() === preparing, "it arrived");
  unmount();
  vi.useRealTimers();

  // Only asked: it may have been declined, so paying stays possible.
  const opened = openPayment({ [confirmPath]: [said("opened")] });
  await advance(5_000);
  await appears(() => opened.text().includes("A payment may be on its way. Check your wallet first."), "the warning");
  expect(opened.text()).toContain("6.08 xBZZ");
  await opened.click("Pay");
  await appears(() => opened.button("Pay 6.08 xBZZ"), "the payment");
  expect(opened.text()).toContain("Check your wallet first.");
  expect(wallet.sends).toEqual([]);
});

test("once the live has started or ended the payer reads so, and the page stops asking", async () => {
  const funding = { method: "contract", network: "Gnosis", community, contractAddress: postage, amountDisplay: amount,
    expiresAtMs: Date.now() - 60_000, phase: "preparing", transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }] };
  for (const [phase, line] of [["live", "Paid / The live has started."], ["ended", "Paid / The live is over."]] as const) {
    const ui = openPayment({ ["GET /api/public/live-payment/" + handle]: [[200, { funding }]],
      [confirmPath]: [[200, { handle, chainId: 100, phase, tx: purchaseHash }]] });
    await appears(() => ui.line() === line, phase);
    const asked = () => ui.calls.filter(call => call === confirmPath).length;
    const before = asked();
    await advance(10 * 60_000);
    expect(ui.line()).toBe(line);
    expect(asked()).toBe(before);
    expect(ui.button("Done")).toBeTruthy();
    expectNothingToPay(ui.button);
    unmount();
    vi.useRealTimers();
  }
  // A page left open since the payment was ready promises nothing about a live it does not follow.
  const left = openPayment({ [confirmPath]: [reply("ready")] });
  await appears(() => left.line() === paid, "ready");
  await advance(70_000);
  expect(left.line()).toBe("Paid / Your part is done.");
});

const clock = (at: number) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(at);

test("a failed payment names the time from which another price can be paid, not the end of this one", async () => {
  localStorage.setItem(await storageSlot(order, payer), "buy:" + purchaseHash);
  stubWallet(() => receiptOf("0x0"));
  const script: Record<string, Reply[]> = { [confirmPath]: ["lost"] };
  const ui = openPayment(script);
  // Without the service's answer no time is promised.
  await appears(() => ui.line() === "Payment failed / Ask the host for a new link later.", "no answer yet");
  // A whole minute, well after the price ends in ten.
  const heldUntilMs = Math.ceil((Date.now() + 35 * 60_000) / 60_000) * 60_000;
  script[confirmPath] = [[200, { handle, chainId: 100, phase: "waiting", heldUntilMs }]];
  const named = "Payment failed / Ask the host for a new link after " + clock(heldUntilMs) + ".";
  await advance(61_000);
  await appears(() => ui.line() === named, "the end of the wait");
  // Also once this price is over.
  script[confirmPath] = [[200, { handle, chainId: 100, phase: "expired", heldUntilMs }]];
  await advance(12 * 60_000);
  expect(ui.line()).toBe(named);
  expectNothingToPay(ui.button);
});

test("the host's order page says from when there is another price once this one is over", async () => {
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const heldUntilMs = Math.ceil((Date.now() + 30 * 60_000) / 60_000) * 60_000;
  const confirmations: Reply[] = [[200, { handle, chainId: 100, phase: "waiting", heldUntilMs }]];
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
      [confirmPath]: confirmations,
    },
  );
  await appears(() => ui.button("Copy payment link"), "the link");
  await advance(5_000);
  // While this price holds, it is the one to pay.
  expect(ui.text()).not.toContain("The next price opens");
  confirmations[0] = [200, { handle, chainId: 100, phase: "expired", heldUntilMs }];
  await advance(11 * 60_000);
  expect(ui.line()).toBe("This price expired / An earlier payment may still arrive. The next price opens after " + clock(heldUntilMs) + ".");
  expect(ui.button("Copy payment link")).toBeUndefined();
  confirmations[0] = [200, { handle, chainId: 100, phase: "expired" }];
  await advance(21 * 60_000);
  expect(ui.line()).toBe(expired);
});

test("when both were charged, host and payer read which storage waits, until when and how it is used", async () => {
  const untilMs = Date.now() + 4 * 86_400_000;
  const both = (own: boolean): Reply => [200, { handle, chainId: 100, phase: "ready", tx: purchaseHash,
    validUntilMs: Date.now() + 60_000, second: { own, untilMs } }];
  for (const [own, text] of [
    [false, /^Paid \/ A second storage is paid too\. The host can start a later live with it until about \d+ \w+, \d\d:\d\d\.$/],
    [true, /^Paid \/ Another payment came first\. The host can start a later live with yours until about \d+ \w+, \d\d:\d\d\.$/],
  ] as const) {
    const ui = openPayment({ [confirmPath]: [both(own)] });
    await appears(() => text.test(ui.line()), "the payer");
    // Also after the check has grown old.
    await advance(70_000);
    expect(ui.line()).toMatch(text);
    unmount();
    vi.useRealTimers();
  }
  const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
  const host = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    {
      "GET /api/live/reserved-setup": [[200, { setupId }]],
      ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
      ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
      [confirmPath]: [both(false)],
    },
  );
  await appears(() => /After this live, open Live again and start by about \d+ \w+, \d\d:\d\d\.$/.test(host.line()), "the host");
  expect(host.button("Open camera")).toBeTruthy();
});
