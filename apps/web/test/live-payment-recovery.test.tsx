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

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(0);
  flush();
}

async function appears(check: () => unknown, label: string) {
  const limit = performance.now() + 2_000;
  while (!check() && performance.now() < limit) await advance();
  expect(check(), label).toBeTruthy();
}

const session = {
  authenticated: true, authorId: "0x" + "1".repeat(64), mossAddress: payer, csrf: "csrf",
  creator: null, pendingConnection: null, publisher: false, publicResults: "off",
} as unknown as CommunitySessionView;

function mountView(view: () => JSX.Element, script: Record<string, Reply[]> = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const calls: string[] = [];
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [],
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
    "GET /api/live/active": [200, { active: null }],
    "GET /api/live/reserved-setup": [200, { setupId: null }],
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    calls.push(key);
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
  const statuses = () => [...paymentSection().querySelectorAll('[role="status"]')].map(el => el.textContent?.trim() ?? "");
  const purchaseLinks = () => [...paymentSection().querySelectorAll("a")]
    .filter(a => a.textContent?.includes("Purchase transaction"));
  return {
    root, calls, button, paymentSection, statuses, purchaseLinks,
    async click(label: string) {
      await appears(() => button(label)?.disabled === false, label);
      button(label)!.click();
      await advance();
    },
    text: () => root.textContent ?? "",
  };
}

function stubWallet(receipts: () => unknown) {
  const sends: unknown[] = [];
  const receiptQueries: string[] = [];
  vi.stubGlobal("ethereum", {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [payer];
        case "eth_chainId":
          return "0x64";
        case "eth_getCode":
          return "0x";
        case "eth_getTransactionReceipt":
          receiptQueries.push(String(params?.[0] ?? ""));
          return receipts();
        case "eth_sendTransaction":
          sends.push(params?.[0]);
          throw new Error("spending must stay blocked for a stored purchase");
        default:
          throw new Error("unexpected wallet method " + method);
      }
    },
  });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  return { sends, receiptQueries };
}

function expectNoSpendButtons(button: (label: string) => HTMLButtonElement | undefined) {
  expect(button("Approve xBZZ")).toBeUndefined();
  expect(button("Change approval")).toBeUndefined();
  expect(button("Buy storage")).toBeUndefined();
}

test("reload with a stored purchase hash checks a mined receipt without offering Approve or Buy", async () => {
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:" + purchaseHash);
  let receipt: unknown = null;
  const wallet = stubWallet(() => receipt);
  const script: Record<string, Reply[]> = {
    // No answer from the service until the wallet has been looked at.
    [confirmPath]: ["lost"],
  };
  location.hash = paymentRoute;
  const ui = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    script,
  );

  await ui.click("Review wallet order");
  await appears(() => ui.button("Connect wallet"), "connect after stored buy reload");
  expect(ui.statuses()).toEqual(["This browser already submitted a purchase. Don’t pay again."]);
  expect(ui.text()).not.toContain("Approve the exact amount, then buy storage.");
  expect(ui.text()).not.toContain("Start within about four days.");
  expect(ui.purchaseLinks()).toHaveLength(1);
  expect(ui.purchaseLinks()[0]!.getAttribute("href")).toBe("https://gnosisscan.io/tx/" + purchaseHash);
  expectNoSpendButtons(ui.button);

  await ui.click("Connect wallet");
  await appears(() => ui.button("Check wallet"), "check wallet after connect");
  expectNoSpendButtons(ui.button);

  // First check while still in mempool replaces the generic line with the pending line.
  await ui.click("Check wallet");
  await appears(() => ui.statuses().includes("Checking your payment. Don’t pay again."), "pending receipt status");
  expect(ui.statuses()).toEqual(["Checking your payment. Don’t pay again."]);
  expect(ui.button("Check wallet")).toBeTruthy();
  expectNoSpendButtons(ui.button);

  // Next check sees a mined receipt: replaces the status line, display-only until service confirms.
  receipt = { status: "0x1", transactionHash: purchaseHash, from: payer, to: postage };
  await ui.click("Check wallet");
  await appears(
    () => ui.statuses().includes("Purchase mined. Don’t pay again."),
    "mined receipt status",
  );
  expect(ui.statuses()).toEqual(["Purchase mined. Don’t pay again."]);
  expect(ui.text()).not.toContain("This browser already submitted a purchase. Don’t pay again.");
  expect(ui.text()).not.toContain("Check your wallet. Don’t pay again.");
  expect(ui.purchaseLinks()).toHaveLength(1);
  expectNoSpendButtons(ui.button);
  expect(ui.button("Check wallet")).toBeUndefined();
  expect(ui.button("Connect wallet")).toBeUndefined();
  expect(ui.button("Open camera")).toBeUndefined();
  expect(ui.button("Verify purchase")).toBeUndefined();
  expect(wallet.receiptQueries).toEqual([purchaseHash, purchaseHash]);
  expect(wallet.sends).toEqual([]);
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);

  // Closing the review preserves the mined receipt line and does not reopen payment controls.
  await ui.click("Close review");
  expect(ui.statuses()).toEqual(["Purchase mined. Don’t pay again."]);
  expect(ui.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(ui.button);

  // Service returning waiting leaves the mined receipt status intact; only service ready marks it paid.
  script[confirmPath]!.splice(0, 1,
    [200, { handle, chainId: 100, phase: "waiting" }],
    [200, { handle, chainId: 100, phase: "ready", tx: purchaseHash, validUntilMs: Date.now() + 120_000 }]);
  const before = ui.calls.filter(call => call === confirmPath).length;
  for (let turn = 0; turn < 20 && ui.calls.filter(call => call === confirmPath).length === before; turn++) await advance(1_000);
  expect(ui.statuses()).toEqual(["Purchase mined. Don’t pay again."]);
  await advance(10_000);
  await appears(() => ui.statuses().includes("Storage is ready."), "service marks order ready");
  expect(ui.statuses()).toEqual(["Storage is ready."]);
  expect(wallet.sends).toEqual([]);
});

test("a phone that hides the page behind its wallet does not end the looking", async () => {
  localStorage.setItem(await storageSlot(order, payer), "buy:" + purchaseHash);
  const wallet = stubWallet(() => null);
  const provider = (window as unknown as { ethereum: { request(call: { method: string }): Promise<unknown> } }).ethereum;
  const answer = provider.request.bind(provider);
  // The wallet app is open and has not answered.
  provider.request = call => call.method === "eth_requestAccounts" ? new Promise(() => {}) : answer(call);
  const script: Record<string, Reply[]> = { [confirmPath]: ["lost"] };
  location.hash = paymentRoute;
  const ui = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    script,
  );
  await ui.click("Review wallet order");
  await ui.click("Connect wallet");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  try {
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(60_000);
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
  }
  script[confirmPath] = [[200, { handle, chainId: 100, phase: "preparing", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }]];
  document.dispatchEvent(new Event("visibilitychange"));
  await appears(() => ui.statuses().includes("Preparing storage. Payment confirmed."), "the service's answer");
  expect(wallet.sends).toEqual([]);
  expectNoSpendButtons(ui.button);
});

test("reload with a stored purchase hash shows a reverted receipt and never offers Approve or Buy", async () => {
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:" + purchaseHash);
  const wallet = stubWallet(() => ({ status: "0x0", transactionHash: purchaseHash, from: payer, to: postage }));
  location.hash = paymentRoute;
  const ui = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
  );

  await ui.click("Review wallet order");
  await appears(() => ui.button("Connect wallet"), "connect after stored buy reload");
  // The service was asked by itself and has not seen it.
  await appears(() => ui.statuses().includes("Not found yet. Don’t pay again."), "service asked");
  expect(ui.statuses()).toHaveLength(1);
  expect(ui.text()).not.toContain("Approve the exact amount, then buy storage.");
  expect(ui.text()).not.toContain("Start within about four days.");
  expectNoSpendButtons(ui.button);

  await ui.click("Connect wallet");
  await ui.click("Check wallet");
  const reverted = "The purchase reverted. Check the transaction and payment status before starting a new order.";
  await appears(() => ui.statuses().includes(reverted), "reverted receipt status");
  expect(ui.statuses()).toEqual([reverted]);
  expect(ui.text()).not.toContain("This browser already submitted a purchase. Don’t pay again.");
  expect(ui.text()).not.toContain("Check your wallet. Don’t pay again.");
  expect(ui.purchaseLinks()).toHaveLength(1);
  expect(ui.purchaseLinks()[0]!.getAttribute("href")).toBe("https://gnosisscan.io/tx/" + purchaseHash);
  expectNoSpendButtons(ui.button);
  expect(ui.button("Check wallet")).toBeUndefined();
  expect(ui.button("Connect wallet")).toBeUndefined();
  expect(wallet.receiptQueries).toEqual([purchaseHash]);
  expect(wallet.sends).toEqual([]);
  // The stored buy marker must never be removed, even after a revert.
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);

  await ui.click("Close review");
  expect(ui.statuses()).toEqual([reverted]);
  expect(ui.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(ui.button);
  expect(ui.button("Check again")?.disabled).toBe(false);
});

test("a mined receipt on the paid host view is display only until the service confirms readiness", async () => {
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:" + purchaseHash);
  const wallet = stubWallet(() => ({ status: "0x1", transactionHash: purchaseHash, from: payer, to: postage }));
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

  await appears(() => ui.button("Review wallet order"), "reserved host order loaded");
  expect(ui.text()).not.toContain("Checking for an existing stream…");
  await ui.click("Review wallet order");
  await ui.click("Connect wallet");
  await ui.click("Check wallet");
  await appears(
    () => ui.statuses().includes("Purchase mined. Don’t pay again."),
    "host mined receipt status",
  );
  expect(ui.statuses()).toEqual(["Purchase mined. Don’t pay again."]);
  expectNoSpendButtons(ui.button);
  // Mined receipt alone never reveals Open camera.
  expect(ui.button("Open camera")).toBeUndefined();
  expect(ui.button("Verify purchase")).toBeUndefined();

  // Only service confirmation unlocks Open camera.
  confirmations[0] = [200, { handle, chainId: 100, phase: "ready", tx: purchaseHash, validUntilMs: Date.now() + 120_000 }];
  await advance(10_000);
  await appears(() => ui.button("Open camera"), "open camera after service confirmation");
  expect(ui.statuses()).toEqual(["Storage is ready."]);
  expect(wallet.sends).toEqual([]);
});

test("checking a purchase right after submitting in the same review replaces the status line without re-offering Buy", async () => {
  const slot = await storageSlot(order, payer);
  const sends: unknown[] = [];
  const confirmations: Reply[] = ["lost"];
  let receipt: unknown = { status: "0x0", transactionHash: purchaseHash, from: payer, to: postage };
  vi.stubGlobal("ethereum", {
    async request({ method, params }: { method: string; params?: { data?: string }[] }) {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [payer];
        case "eth_chainId":
          return "0x64";
        case "eth_getCode":
          return "0x";
        case "eth_call":
          return "0x" + word(total);
        case "eth_estimateGas":
        case "eth_gasPrice":
          return "0x1";
        case "eth_getBalance":
          return "0x100";
        case "eth_sendTransaction":
          sends.push(params?.[0]);
          return purchaseHash;
        case "eth_getTransactionReceipt":
          return receipt;
        default:
          throw new Error("unexpected wallet method " + method);
      }
    },
  });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  location.hash = paymentRoute;
  const ui = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    { [confirmPath]: confirmations },
  );

  await ui.click("Review wallet order");
  // The review reads the saved purchase first, which takes real time.
  await appears(() => ui.button("Connect wallet"), "review opened");
  expect(ui.text()).toContain("Approve the exact amount, then buy storage.");
  expect(ui.text()).toContain("Start within about four days.");
  await ui.click("Connect wallet");
  await ui.click("Check wallet");
  await ui.click("Buy storage");
  await appears(
    () => ui.statuses().includes("Checking your payment. Don’t pay again."),
    "submitted buy status",
  );
  expect(ui.statuses()).toEqual(["Checking your payment. Don’t pay again."]);
  expect(ui.text()).not.toContain("This browser already submitted a purchase. Don’t pay again.");
  expect(ui.text()).not.toContain("Approve the exact amount, then buy storage.");
  expect(ui.text()).not.toContain("Start within about four days.");
  expect(ui.purchaseLinks()).toHaveLength(1);
  expectNoSpendButtons(ui.button);
  expect(sends).toHaveLength(1);

  // The service not finding it yet replaces the sent notice and stays stable across repeats.
  const waitingNotice = "Not found yet. Don’t pay again.";
  confirmations[0] = [200, { handle, chainId: 100, phase: "waiting" }];
  await advance(10_000);
  await appears(() => ui.statuses().includes(waitingNotice), "waiting notice after submitted buy");
  expect(ui.statuses()).toEqual([waitingNotice]);
  await advance(10_000);
  expect(ui.statuses()).toEqual([waitingNotice]);
  expectNoSpendButtons(ui.button);

  // A later wallet receipt check replaces waiting.
  await ui.click("Check wallet");
  const reverted = "The purchase reverted. Check the transaction and payment status before starting a new order.";
  await appears(() => ui.statuses().includes(reverted), "same-session reverted receipt");
  expect(ui.statuses()).toEqual([reverted]);
  expectNoSpendButtons(ui.button);
  expect(sends).toHaveLength(1);
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);
});

test("quote expiry keeps wallet receipt checks working for an open submitted review and updates precedence cleanly", async () => {
  const slot = await storageSlot(order, payer);
  const sends: unknown[] = [];
  let receipt: unknown = null;
  vi.stubGlobal("ethereum", {
    async request({ method, params }: { method: string; params?: { data?: string }[] }) {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [payer];
        case "eth_chainId":
          return "0x64";
        case "eth_getCode":
          return "0x";
        case "eth_call":
          return "0x" + word(total);
        case "eth_estimateGas":
        case "eth_gasPrice":
          return "0x1";
        case "eth_getBalance":
          return "0x100";
        case "eth_sendTransaction":
          sends.push(params?.[0]);
          return purchaseHash;
        case "eth_getTransactionReceipt":
          return receipt;
        default:
          throw new Error("unexpected wallet method " + method);
      }
    },
  });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));

  // Case 1: Buy in this session, quote timer expires while buy is pending, then Check wallet sees reverted.
  location.hash = paymentRoute;
  const buyConfirmations: Reply[] = ["lost"];
  const buyUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    {
      [confirmPath]: buyConfirmations,
    },
  );
  await buyUi.click("Review wallet order");
  await buyUi.click("Connect wallet");
  await buyUi.click("Check wallet");
  await buyUi.click("Buy storage");
  await appears(() => buyUi.statuses().includes("Checking your payment. Don’t pay again."), "sent after buy");
  buyConfirmations[0] = [200, { handle, chainId: 100, phase: "waiting" }];
  await advance(10_000);
  await appears(
    () => buyUi.statuses().includes("Not found yet. Don’t pay again."),
    "waiting after buy",
  );

  // Expire the quote timer while the buy is pending.
  await advance(605_000);
  expect(buyUi.button("Check wallet")?.disabled).toBe(false);
  expectNoSpendButtons(buyUi.button);

  // Server returning expired replaces waiting; Check wallet still works and replaces expired with reverted.
  buyConfirmations[0] = [200, { handle, chainId: 100, phase: "expired" }];
  await advance(61_000);
  await appears(
    () => buyUi.statuses().includes("The quote has expired. Check your purchase before paying again."),
    "expired replaces waiting",
  );
  expect(buyUi.button("Check again")?.disabled).toBe(false);
  expect(buyUi.button("Check wallet")?.disabled).toBe(false);
  expectNoSpendButtons(buyUi.button);

  receipt = { status: "0x0", transactionHash: purchaseHash, from: payer, to: postage };
  await buyUi.click("Check wallet");
  const reverted = "The purchase reverted. Check the transaction and payment status before starting a new order.";
  await appears(() => buyUi.statuses().includes(reverted), "reverted receipt after quote expiry");
  expect(buyUi.statuses()).toEqual([reverted]);
  expect(buyUi.purchaseLinks()).toHaveLength(1);
  expectNoSpendButtons(buyUi.button);
  expect(sends).toHaveLength(1);
  expect(localStorage.getItem(slot)).toBe("buy:" + purchaseHash);

  unmount();
  vi.useRealTimers();

  // Case 2: Reload with stored buy:<hash>, quote timer expires before Connect wallet, Connect + Check still work;
  // mined outranks waiting, but a later expired outranks mined.
  localStorage.setItem(slot, "buy:" + purchaseHash);
  receipt = { status: "0x1", transactionHash: purchaseHash, from: payer, to: postage };
  location.hash = paymentRoute;
  const reloadConfirmations: Reply[] = ["lost"];
  const reloadUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    {
      [confirmPath]: reloadConfirmations,
    },
  );
  await reloadUi.click("Review wallet order");
  await appears(() => reloadUi.button("Connect wallet"), "connect before expiry");
  expect(reloadUi.statuses()).toEqual(["This browser already submitted a purchase. Don’t pay again."]);

  await advance(605_000);
  const reviewCallsBeforeConnect = reloadUi.calls.filter(c => c === reviewPath).length;
  await reloadUi.click("Connect wallet");
  await appears(() => reloadUi.button("Check wallet"), "check wallet after post-expiry connect");
  expect(reloadUi.calls.filter(c => c === reviewPath).length).toBe(reviewCallsBeforeConnect);
  expectNoSpendButtons(reloadUi.button);

  await reloadUi.click("Check wallet");
  await appears(() => reloadUi.statuses().includes("Purchase mined. Don’t pay again."), "mined after expiry");
  // Waiting does not replace mined.
  reloadConfirmations[0] = [200, { handle, chainId: 100, phase: "waiting" }];
  await advance(61_000);
  expect(reloadUi.statuses()).toEqual(["Purchase mined. Don’t pay again."]);
  // Later expired does replace mined.
  reloadConfirmations[0] = [200, { handle, chainId: 100, phase: "expired" }];
  await advance(61_000);
  await appears(
    () => reloadUi.statuses().includes("The quote has expired. Check your purchase before paying again."),
    "expired replaces mined",
  );
  expectNoSpendButtons(reloadUi.button);

  unmount();
  vi.useRealTimers();

  // Case 3: After a reload with an already-expired quote, Verify purchase is the only route.
  localStorage.setItem(slot, "buy:" + purchaseHash);
  const expiredFunding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() - 10_000, phase: "expired", transactions: [],
  };
  location.hash = paymentRoute;
  const expiredReloadUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    { ["GET /api/public/live-payment/" + handle]: [[200, { funding: expiredFunding }]] },
  );
  await appears(() => expiredReloadUi.button("Verify purchase"), "verify available on expired reload");
  expect(expiredReloadUi.statuses()).toEqual(["This price expired. Check any pending payment."]);
  expect(expiredReloadUi.button("Review wallet order")).toBeUndefined();
  expect(expiredReloadUi.button("Connect wallet")).toBeUndefined();
  expectNoSpendButtons(expiredReloadUi.button);
  expect(expiredReloadUi.calls.filter(c => c === reviewPath)).toEqual([]);
});

test("malformed and unhashed stored values block the review and match case-insensitive payer slots", async () => {
  const slot = await storageSlot(order, payer);
  const upperPayer = payer.toUpperCase();
  const validApprove = "approve:0x" + "8".repeat(64);

  localStorage.setItem(slot, validApprove);
  expect(await pendingStoragePurchase(order, upperPayer)).toBeUndefined();

  localStorage.setItem(slot, "buy:" + purchaseHash);
  expect(await pendingStoragePurchase(order, upperPayer)).toEqual({ action: "buy", hash: purchaseHash });

  for (const malformed of ["", "junk", "approve:?", "buy:bad", "approve:0x" + "0".repeat(64), "buy:0x" + "0".repeat(64)]) {
    localStorage.setItem(slot, malformed);
    expect(await pendingStoragePurchase(order, upperPayer), malformed).toEqual({ action: "unknown" });
  }

  // On the mounted page, a malformed record never opens the wallet review.
  localStorage.setItem(slot, "corrupted-record");
  location.hash = paymentRoute;
  const ui = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
  );
  await ui.click("Review wallet order");
  await appears(
    () => ui.statuses().includes("Check your wallet before trying again. A payment may be pending."),
    "malformed stored value warning",
  );
  expect(ui.button("Connect wallet")).toBeUndefined();
  expectNoSpendButtons(ui.button);

  unmount();
  vi.useRealTimers();

  // An unhashed buy:? record keeps the generic wallet-check warning without opening WalletSteps.
  localStorage.setItem(slot, "buy:?");
  location.hash = paymentRoute;
  const unknownBuyUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
  );
  await unknownBuyUi.click("Review wallet order");
  await appears(() => unknownBuyUi.statuses().includes("Check your wallet. Don’t pay again."), "unhashed buy warning");
  expect(unknownBuyUi.statuses()).toEqual(["Check your wallet. Don’t pay again."]);
  expect(unknownBuyUi.button("Connect wallet")).toBeUndefined();
  expect(unknownBuyUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(unknownBuyUi.button);
});

test("a paid host moves past checking for an existing stream on initial mount and after retry", async () => {
  const ui = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
  );
  expect(ui.text()).toContain("Checking for an existing stream…");
  await appears(() => ui.button("Create invitation"), "host reaches setup form");
  expect(ui.text()).not.toContain("Checking for an existing stream…");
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
  expect(retryUi.text()).not.toContain("Checking for an existing stream…");
  await retryUi.click("Try again");
  await appears(() => retryUi.button("Create invitation"), "host reaches setup form after retry");
  expect(retryUi.text()).not.toContain("Checking for an existing stream…");
});

test("a released order shows the released message on load and after a check without starting a refresh timer", async () => {
  const releasedCopy = "This storage no longer covers a replay. The host can set up a new stream.";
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

  // On initial load, a released order renders the released message rather than "Purchase recorded".
  location.hash = paymentRoute;
  const loadedUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={null} signIn={() => {}} leave={() => {}} />,
    { ["GET /api/public/live-payment/" + handle]: [[200, { funding: publicFunding("released") }]] },
  );
  await appears(() => loadedUi.statuses().includes(releasedCopy), "released message on initial load");
  expect(loadedUi.statuses()).toEqual([releasedCopy]);
  expect(loadedUi.text()).not.toContain("Purchase recorded");
  expect(loadedUi.purchaseLinks()).toHaveLength(1);
  expect(loadedUi.purchaseLinks()[0]!.getAttribute("href")).toBe("https://gnosisscan.io/tx/" + purchaseHash);
  expect(loadedUi.button("Sign in to pay")).toBeUndefined();
  expect(loadedUi.button("Review wallet order")).toBeUndefined();
  expect(loadedUi.button("Open camera")).toBeUndefined();
  expectNoSpendButtons(loadedUi.button);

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
  await appears(() => verifiedUi.statuses().includes(releasedCopy), "released message without a press");
  expect(verifiedUi.statuses()).toEqual([releasedCopy]);
  expect(verifiedUi.purchaseLinks()).toHaveLength(1);
  expect(verifiedUi.button("Review wallet order")).toBeUndefined();
  expect(verifiedUi.button("Open camera")).toBeUndefined();
  expectNoSpendButtons(verifiedUi.button);

  await advance(120_000);
  expect(verifiedUi.root.querySelector('[role="alert"]')).toBeNull();
  expect(verifiedUi.text()).not.toContain("Checked a while ago.");
  expect(verifiedUi.statuses()).toEqual([releasedCopy]);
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
  await ui.click("Create invitation");
  await appears(() => ui.root.querySelector('[role="alert"]'), "the invitation failed");
  expect(ui.text()).toContain(releaseCopy);
  expect(ui.text()).toContain(captureWarning);
  await ui.click("Create invitation");
  await appears(() => ui.button("Reserve for myself"), "new invitation created");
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

test("automatic checks never disturb wallet use, cancel on wallet actions, and pause spending only on manual Verify", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const sends: unknown[] = [];
  vi.stubGlobal("ethereum", {
    async request({ method, params }: { method: string; params?: { data?: string }[] }) {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          return [payer];
        case "eth_chainId":
          return "0x64";
        case "eth_getCode":
          return "0x";
        case "eth_call":
          return "0x" + word(total);
        case "eth_estimateGas":
        case "eth_gasPrice":
          return "0x1";
        case "eth_getBalance":
          return "0x100";
        case "eth_sendTransaction":
          sends.push(params?.[0]);
          return purchaseHash;
        case "eth_getTransactionReceipt":
          return null;
        default:
          throw new Error("unexpected wallet method " + method);
      }
    },
  });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));

  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [],
  };
  const review = {
    community, payer, owner, order, token, perChunk: String(per), total: String(total),
    depth: 21, bucketDepth: 16, immutable: true,
    approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
    purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n),
  };
  const confirms: { signal?: AbortSignal | null }[] = [];
  let holdConfirm: Promise<void> | undefined;
  let nextPhase: "waiting" | "ready" = "waiting";
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    if (key === "GET /api/public/live-payment/" + handle) return Response.json({ funding });
    if (key === reviewPath) return Response.json({ handle, chainId: 100, funding: { ...funding, review } });
    if (key === confirmPath) {
      confirms.push({ signal: init.signal });
      if (holdConfirm) await holdConfirm;
      if (nextPhase === "ready") {
        return Response.json({ handle, chainId: 100, phase: "ready", tx: purchaseHash, validUntilMs: Date.now() + 60_000 });
      }
      return Response.json({ handle, chainId: 100, phase: "waiting" });
    }
    throw new Error("unexpected request " + key);
  });

  location.hash = paymentRoute;
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    root,
  );
  const button = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const click = async (label: string) => {
    await appears(() => button(label)?.disabled === false, label);
    button(label)!.click();
    await advance();
  };

  // 1. Wallet action cancels a queued automatic check.
  await click("Verify purchase");
  expect(confirms).toHaveLength(1);
  await advance(2_000);
  await click("Review wallet order");
  await appears(() => button("Connect wallet"), "review opened after queued poll cancelled");
  await advance(20_000);
  expect(confirms).toHaveLength(1);

  // 2. An in-flight automatic check does not hide wallet buttons, is aborted on wallet action,
  //    never leaves Verify stuck disabled, and ignores any late reply.
  await click("Close review");
  await click("Verify purchase");
  expect(confirms).toHaveLength(2);
  let releaseAuto!: () => void;
  holdConfirm = new Promise<void>(resolve => { releaseAuto = resolve; });
  nextPhase = "ready";
  await advance(4_000);
  expect(confirms).toHaveLength(3);
  expect(confirms[2]!.signal?.aborted).toBe(false);
  expect(button("Verify purchase")?.disabled).toBe(true);
  expect(button("Review wallet order")?.disabled).toBe(false);

  await click("Review wallet order");
  expect(confirms[2]!.signal?.aborted).toBe(true);
  expect(button("Verify purchase")?.disabled).toBe(false);
  releaseAuto();
  holdConfirm = undefined;
  await advance(0);
  // The review reads the saved purchase first, which takes real time.
  await appears(() => button("Connect wallet"), "review opened over the check in flight");
  expect(button("Open camera")).toBeUndefined();
  expect(button("Connect wallet")?.disabled).toBe(false);

  // 3. While an estimate is showing, manual Verify still pauses spending, does not start
  //    automatic polling afterward, and Buy storage succeeds without interruption.
  await click("Connect wallet");
  await click("Check wallet");
  await appears(() => button("Buy storage")?.disabled === false, "buy estimate showing");

  let releaseManual!: () => void;
  holdConfirm = new Promise<void>(resolve => { releaseManual = resolve; });
  nextPhase = "waiting";
  button("Verify purchase")!.click();
  await advance();
  expect(confirms).toHaveLength(4);
  expect(button("Buy storage")).toBeUndefined();
  releaseManual();
  holdConfirm = undefined;
  await advance();
  await appears(() => button("Buy storage")?.disabled === false, "buy estimate restored after manual verify");

  // No automatic poll runs while the estimate is showing.
  await advance(20_000);
  expect(confirms).toHaveLength(4);
  await click("Buy storage");
  await appears(() => root.textContent?.includes("Checking your payment. Don’t pay again."), "buy completed cleanly");
  expect(sends).toHaveLength(1);
  expectNoSpendButtons(button);
});

test("repeat checks keep the last answer visible without flicker for unsubmitted and submitted purchases", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [],
  };
  let holdConfirm: Promise<void> | undefined;
  const replies: Record<string, unknown>[] = [
    { handle, chainId: 100, phase: "waiting" },
    { handle, chainId: 100, phase: "confirming", tx: purchaseHash, validUntilMs: Date.now() + 60_000 },
    { handle, chainId: 100, phase: "preparing", tx: purchaseHash, validUntilMs: Date.now() + 60_000 },
  ];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    if (key === "GET /api/public/live-payment/" + handle) return Response.json({ funding });
    if (key === confirmPath) {
      if (holdConfirm) await holdConfirm;
      return Response.json(replies.shift() ?? { handle, chainId: 100, phase: "preparing", tx: purchaseHash, validUntilMs: Date.now() + 60_000 });
    }
    throw new Error("unexpected request " + key);
  });

  location.hash = paymentRoute;
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    root,
  );
  const button = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const statuses = () => [...root.querySelectorAll('section[aria-label="Storage payment"] [role="status"]')]
    .map(el => el.textContent?.trim() ?? "");

  await appears(() => button("Verify purchase")?.disabled === false, "verify ready");
  button("Verify purchase")!.click();
  await advance();
  expect(statuses()).toEqual(["No payment found yet. If you paid, check again."]);

  // Hold automatic check #2 in flight: unsubmitted waiting text stays visible without flicker.
  let release2!: () => void;
  holdConfirm = new Promise<void>(resolve => { release2 = resolve; });
  await advance(4_000);
  expect(button("Verify purchase")?.disabled).toBe(true);
  expect(statuses()).toEqual(["No payment found yet. If you paid, check again."]);
  release2();
  holdConfirm = undefined;
  await advance();
  expect(statuses()).toEqual(["Confirming payment. Don’t pay again."]);

  // Hold automatic check #3 in flight: confirming text stays visible without flicker.
  let release3!: () => void;
  holdConfirm = new Promise<void>(resolve => { release3 = resolve; });
  await advance(4_000);
  expect(button("Verify purchase")).toBeUndefined();
  expect(button("Check again")).toBeUndefined();
  expect(statuses()).toEqual(["Confirming payment. Don’t pay again."]);
  expect(button("Review wallet order")).toBeUndefined();
  release3();
  holdConfirm = undefined;
  await advance();
  expect(statuses()).toEqual(["Preparing storage. Payment confirmed."]);

  unmount();
  vi.useRealTimers();

  // Submitted purchase: repeat check keeps submitted waiting text visible while in flight.
  const slot = await storageSlot(order, payer);
  localStorage.setItem(slot, "buy:" + purchaseHash);
  let releaseSub!: () => void;
  let holdSub: Promise<void> | undefined;
  let subCalls = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const review = {
    community, payer, owner, order, token, perChunk: String(per), total: String(total),
    depth: 21, bucketDepth: 16, immutable: true,
    approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
    purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n),
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    if (key === "GET /api/public/live-payment/" + handle) return Response.json({ funding });
    if (key === reviewPath) return Response.json({ handle, chainId: 100, funding: { ...funding, review } });
    if (key === confirmPath) {
      subCalls++;
      if (holdSub) await holdSub;
      return Response.json({ handle, chainId: 100, phase: "waiting" });
    }
    throw new Error("unexpected request " + key);
  });
  const root2 = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    root2,
  );
  const button2 = (label: string) => [...root2.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const statuses2 = () => [...root2.querySelectorAll('section[aria-label="Storage payment"] [role="status"]')]
    .map(el => el.textContent?.trim() ?? "");

  await appears(() => button2("Review wallet order")?.disabled === false, "review ready");
  button2("Review wallet order")!.click();
  await advance();
  await appears(() => button2("Connect wallet"), "stored buy loaded");
  const waitingSubmitted = "Not found yet. Don’t pay again.";
  await appears(() => statuses2().includes(waitingSubmitted), "looked for without a press");
  expect(statuses2()).toEqual([waitingSubmitted]);
  const looked = subCalls;

  holdSub = new Promise<void>(resolve => { releaseSub = resolve; });
  await advance(10_000);
  expect(subCalls).toBe(looked + 1);
  expect(button2("Verify purchase")).toBeUndefined();
  expect(statuses2()).toEqual([waitingSubmitted]);
  expectNoSpendButtons(button2);
  releaseSub();
  holdSub = undefined;
  await advance();
  expect(statuses2()).toEqual([waitingSubmitted]);
});

test("spend buttons never return after a purchase is submitted, seen, or recorded regardless of reply order", async () => {
  // 1. Seen via confirming -> waiting (missing) -> 503 -> expired never reopens review or spend buttons.
  location.hash = paymentRoute;
  const seenConfirmations: Reply[] =
    [[200, { handle, chainId: 100, phase: "confirming", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }]];
  const seenUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    {
      [confirmPath]: seenConfirmations,
    },
  );
  await seenUi.click("Verify purchase");
  await appears(() => seenUi.statuses().includes("Confirming payment. Don’t pay again."), "seen via confirming");
  expect(seenUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(seenUi.button);

  seenConfirmations[0] = [200, { handle, chainId: 100, phase: "waiting" }];
  await advance(10_000);
  await appears(
    () => seenUi.statuses().includes("This purchase is no longer visible. Check the transaction. Don’t pay again."),
    "missing after seen",
  );
  expect(seenUi.button("Review wallet order")).toBeUndefined();
  expect(seenUi.button("Check again")?.disabled).toBe(false);
  expectNoSpendButtons(seenUi.button);

  // Reads that keep failing never turn it into a payment to make again.
  seenConfirmations[0] = [503, {}];
  await seenUi.click("Check again");
  await advance(60_000);
  expect(seenUi.statuses()).toContain("This purchase is no longer visible. Check the transaction. Don’t pay again.");
  expect(seenUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(seenUi.button);

  seenConfirmations[0] = [200, { handle, chainId: 100, phase: "expired" }];
  await seenUi.click("Check again");
  expect(seenUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(seenUi.button);

  unmount();
  vi.useRealTimers();

  // 2. Recorded via preparing -> 503 -> released never reopens review or spend buttons.
  const preparingFunding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "preparing",
    transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchaseHash }],
  };
  location.hash = paymentRoute;
  const recordedConfirmations: Reply[] = [[503, {}]];
  const recordedUi = mountView(
    () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
    {
      ["GET /api/public/live-payment/" + handle]: [[200, { funding: preparingFunding }]],
      [confirmPath]: recordedConfirmations,
    },
  );
  await appears(() => recordedUi.statuses().includes("Purchase recorded. Don’t pay again."), "recorded loaded");
  expect(recordedUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(recordedUi.button);

  // One failed read changes nothing; failing on and on says so, with a button.
  await advance(2_000);
  expect(recordedUi.text()).not.toContain("Couldn’t check.");
  await advance(60_000);
  expect(recordedUi.text()).toContain("Couldn’t check. Don’t pay again.");
  expect(recordedUi.statuses()).toEqual(["Purchase recorded. Don’t pay again."]);
  expect(recordedUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(recordedUi.button);

  recordedConfirmations[0] = [200, { handle, chainId: 100, phase: "released", tx: purchaseHash, validUntilMs: Date.now() + 60_000 }];
  await recordedUi.click("Check again");
  await appears(
    () => recordedUi.statuses().includes("This storage no longer covers a replay. The host can set up a new stream."),
    "released after recorded",
  );
  expect(recordedUi.button("Review wallet order")).toBeUndefined();
  expectNoSpendButtons(recordedUi.button);
});

// The server refuses every payment route by this name until a new community's
// registration is final. Each page names the wait and offers no way to pay.
test("a new community's payment pages say what they wait for and open afterwards", async () => {
  const wait = "Waiting for the network to confirm this new community.";
  const refused: Reply = [503, { error: "community_registration_confirming" }];
  const funding = {
    method: "contract", network: "Gnosis", community, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 600_000, phase: "review", transactions: [],
  };
  const page = (route: string) => {
    location.hash = route;
    return <LivePaymentPage route={route} community={community} session={session} signIn={() => {}} leave={() => {}} />;
  };
  const spend = ["Review wallet order", "Verify purchase", "Sign in to pay", "Open camera"];

  const payment = mountView(() => page(paymentRoute), {
    ["GET /api/public/live-payment/" + handle]: [refused, [200, { funding }]],
  });
  await appears(() => payment.text().includes(wait), "the payment link names the wait");
  for (const label of spend) expect(payment.button(label), label).toBeUndefined();
  expect(payment.text()).not.toContain("Check the link");
  await payment.click("Try again");
  await appears(() => payment.button("Review wallet order"), "the order opens afterwards");
  expect(payment.text()).not.toContain(wait);
  unmount();

  const invite = mountView(() => page("#/live-invite/" + handle), {
    ["POST /api/live/setup/reserve/" + handle]: [refused],
  });
  await invite.click("Reserve storage");
  await appears(() => invite.text().includes(wait), "the invitation names the wait");
  expect(invite.text()).not.toContain("Storage reserved");
  unmount();

  const host = mountView(
    () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
    { "GET /api/live/reserved-setup": [refused, [200, { setupId: null }]] },
  );
  await appears(() => host.text().includes(wait), "the host's page names the wait");
  expect(host.button("Create invitation")).toBeUndefined();
  await host.click("Try again");
  await appears(() => host.button("Create invitation"), "the host can start afterwards");
  expect(host.text()).not.toContain(wait);
});
