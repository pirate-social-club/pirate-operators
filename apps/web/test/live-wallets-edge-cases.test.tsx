// Paid Live edge cases for EIP-7702 smart accounts, OtherPurchase, fast cancel
// nonce saving, and tight second-Live storage dates in English and Arabic.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView } from "../src/api-contract.ts";
import { LiveBroadcastMount } from "../src/live/live-broadcast-mount.tsx";
import { LivePaymentPage } from "../src/live/live-payment-status.tsx";

const payer = "0x" + "2".repeat(40);
const owner = "0x" + "3".repeat(40);
const community = "0x" + "a".repeat(64);
const order = "0x" + "4".repeat(64);
const purchaseHash = "0x" + "9".repeat(64);
const otherTxHash = "0x" + "8".repeat(64);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const invite = "1".repeat(64);
const handle = "7".repeat(64);
const setupId = "11111111-1111-4111-8111-111111111111";
const per = 28965150720n;
const total = per << 21n;
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const amount = total.toString().slice(0, -16) + "." + total.toString().slice(-16) + " xBZZ";
const delegatedCode = "0xef0100" + "ab".repeat(20);

const inviteRoute = "#/live-invite/" + invite;
const paymentRoute = "#/live-payment/" + handle;
const reservePath = "POST /api/live/setup/reserve/" + invite;
const carryPath = "POST /api/live/payer/live-invite/" + invite + "/continue";
const reviewPath = "GET /api/live/payment-review/" + handle;
const confirmPath = "POST /api/live/payment-confirmation/" + handle;
const openedPath = "POST /api/live/payment-progress/" + handle + "/opened";
const sentPath = "POST /api/live/payment-progress/" + handle + "/sent";

type Reply = [number, unknown] | "lost";

let dispose: (() => void) | undefined;
function unmount() {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
}
afterEach(() => {
  unmount();
  history.replaceState(null, "", "/");
  location.hash = "";
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function storageSlot(orderId: string, payerAddress: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(orderId + ":" + payerAddress.toLowerCase())),
  );
  return "pirate.live-payment.v1." + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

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

function mountView(view: () => JSX.Element, script: Record<string, Reply[]> = {}, expiresAtMs?: number, now?: number) {
  vi.useFakeTimers({ ...(now === undefined ? {} : { now }), toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const calls: { key: string; headers: Headers }[] = [];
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
    [carryPath]: [404, { error: "live_payment_not_found" }],
    [reservePath]: [200, { reserved: true }],
    [openedPath]: [200, { recorded: true }],
    [sentPath]: [200, { recorded: true }],
    "GET /api/live/active": [200, { active: null }],
    "GET /api/live/reserved-setup": [200, { setupId: null }],
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    calls.push({ key, headers: new Headers(init.headers) });
    const queue = script[key];
    const reply = queue ? (queue.length > 1 ? queue.shift()! : queue[0]!) : standard[key];
    if (!reply) throw new Error("unexpected request " + key);
    if (reply === "lost") throw new TypeError("network");
    return Response.json(reply[1], { status: reply[0], headers: { date: new Date(Date.now()).toUTCString() } });
  });
  const root = document.body.appendChild(document.createElement("div"));
  dispose = render(view, root);
  const button = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const paymentSection = () => root.querySelector('section[aria-label="Storage payment"]')!;
  const line = () => [...(paymentSection()?.querySelectorAll('[role="status"] :is(h2, p), [role="alert"] :is(h2, p)') ?? [])]
    .map(el => el.textContent?.trim() ?? "").join(" / ");
  const details = () => [...(paymentSection()?.querySelectorAll("a") ?? [])].map(a => a.getAttribute("href"));
  return {
    root, calls, review, button, line, details,
    async click(label: string) {
      await appears(() => button(label)?.disabled === false, label);
      button(label)!.click();
      await advance();
    },
    text: () => root.textContent ?? "",
  };
}

function stubWallet(opts: {
  chain?: string; code?: string;
  knownTx?: () => unknown;
  finalizedCount?: () => number;
  minedCount?: () => number;
  bought?: () => boolean;
} = {}) {
  const state = {
    chain: opts.chain ?? "0x64",
    code: opts.code ?? "0x",
    sends: [] as unknown[],
  };
  vi.stubGlobal("ethereum", {
    on() {},
    removeListener() {},
    async request({ method, params }: { method: string; params?: unknown[] }) {
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts": return [payer];
        case "eth_chainId": return state.chain;
        case "eth_getCode": return state.code;
        case "eth_call": return "0x" + ((params![0] as { data: string }).data.startsWith("0xc81e25ab")
          ? word(opts.bought?.() ? 1n : 0n).repeat(6) : word(total));
        case "eth_estimateGas":
        case "eth_gasPrice": return "0x1";
        case "eth_getBalance": return "0x100";
        case "eth_getTransactionByHash": return opts.knownTx ? opts.knownTx() : null;
        case "eth_getTransactionCount": {
          const tag = params![1];
          const count = tag === "finalized" ? (opts.finalizedCount?.() ?? 0) : (opts.minedCount?.() ?? 0);
          return "0x" + count.toString(16);
        }
        case "eth_getTransactionReceipt": return null;
        case "eth_sendTransaction": state.sends.push(params?.[0]); return purchaseHash;
        default: throw new Error("unexpected wallet method " + method);
      }
    },
  });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), {
    locks: { request: (_: string, __: unknown, work: (lock: object) => unknown) => work({}) },
  }));
  return state;
}

test.each([
  ["/", "This wallet is set to a smart account", "Switch that off or use another wallet.", "Use another wallet", "Check again", false],
  ["/?lang=ar", "هذه المحفظة مضبوطة كحساب ذكي", "أوقف هذا الخيار أو استخدم محفظة أخرى.", "استخدام محفظة أخرى", "تحقق مرة أخرى", true],
] as const)(
  "EIP-7702 smart account is told before reserving (%s), offers Use another wallet, and never says Wrong wallet",
  async (url, expectedTitle, expectedDetail, otherLabel, checkLabel, arabic) => {
    history.replaceState(null, "", url);
    location.hash = inviteRoute;
    const wallet = stubWallet({ code: delegatedCode });
    const otherWallet = vi.fn();
    const ui = mountView(
      () => <LivePaymentPage route={inviteRoute} community={community} session={session} signIn={() => {}} otherWallet={otherWallet} leave={() => {}} />,
    );
    await appears(() => ui.line() === expectedTitle + " / " + expectedDetail, "smart account shown before reserving");
    expect(ui.text()).not.toContain("Wrong wallet");
    expect(ui.button("Reserve")).toBeUndefined();
    expect(ui.calls.some(c => c.key === reservePath)).toBe(false);
    if (arabic) {
      expect(ui.root.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain(expectedTitle);
    }
    await ui.click(otherLabel);
    expect(otherWallet).toHaveBeenCalledTimes(1);

    // Turning smart-account mode off lets Check again return to Reserve.
    wallet.code = "0x";
    await ui.click(checkLabel);
    await appears(() => ui.button("Reserve")?.disabled === false, "Reserve opens once delegation is off");
    unmount();
    vi.useRealTimers();

    // When the browser wallet is on another network, clicking Reserve hits the server's Gnosis check
    // and shows the same smart-account screen with Use another wallet (no order reserved).
    history.replaceState(null, "", url);
    location.hash = inviteRoute;
    stubWallet({ chain: "0x1", code: "0x" });
    const serverUi = mountView(
      () => <LivePaymentPage route={inviteRoute} community={community} session={session} signIn={() => {}} otherWallet={otherWallet} leave={() => {}} />,
      { [reservePath]: [[409, { error: "live_payer_smart_account" }]] },
    );
    await serverUi.click("Reserve");
    await appears(() => serverUi.line() === expectedTitle + " / " + expectedDetail, "server smart account refusal");
    expect(serverUi.text()).not.toContain("Wrong wallet");
    expect(serverUi.button(otherLabel)?.disabled).toBe(false);
    unmount();
    vi.useRealTimers();

    // Already on the payment page: not_eoa from the wallet also shows true words and Use another wallet.
    history.replaceState(null, "", url);
    location.hash = paymentRoute;
    stubWallet({ code: delegatedCode });
    const payUi = mountView(
      () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} otherWallet={otherWallet} leave={() => {}} />,
    );
    await payUi.click("Pay");
    await appears(() => payUi.line() === expectedTitle + " / " + expectedDetail, "payment page smart account");
    expect(payUi.text()).not.toContain("Wrong wallet");
    expect(payUi.button(otherLabel)?.disabled).toBe(false);
  },
);

test.each([
  ["/", "This payment doesn’t count", "It came from another sender or with different terms", "The earlier payment didn’t count.", false],
  ["/?lang=ar", "هذه الدفعة لا تُحتسب", "وصلت الدفعة من مرسل آخر أو بشروط مختلفة", "لم تُحتسب الدفعة السابقة", true],
] as const)(
  "OtherPurchase is named truthfully on confirm, review, and host setup (%s) and never asks to pay again silently",
  async (url, expectedTitle, expectedPart, hostNotice, arabic) => {
    history.replaceState(null, "", url);
    location.hash = paymentRoute;
    stubWallet();
    const ui = mountView(
      () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
      { [confirmPath]: [[200, { handle, chainId: 100, phase: "other_purchase", tx: otherTxHash }]] },
    );
    await appears(() => ui.line().startsWith(expectedTitle), "other purchase shown");
    expect(ui.line()).toContain(expectedPart);
    expect(ui.text()).not.toContain("Couldn’t check");
    expect(ui.button("Pay")).toBeUndefined();
    expect(ui.details()).toEqual(["https://gnosisscan.io/tx/" + otherTxHash]);
    if (arabic) {
      expect(ui.root.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain(expectedTitle);
    }
    unmount();
    vi.useRealTimers();

    // Review returning 409 live_other_purchase also refuses to offer Pay.
    history.replaceState(null, "", url);
    location.hash = paymentRoute;
    stubWallet();
    const reviewUi = mountView(
      () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
      { [reviewPath]: [[409, { error: "live_other_purchase" }]] },
    );
    await appears(() => reviewUi.line().startsWith(expectedTitle), "other purchase from review");
    expect(reviewUi.button("Pay")).toBeUndefined();
    unmount();
    vi.useRealTimers();

    // Host returning after an expired OtherPurchase sees the notice before creating a new link.
    history.replaceState(null, "", url);
    const hostUi = mountView(
      () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
      { "GET /api/live/reserved-setup": [[200, { setupId: null, otherPurchase: true }]] },
    );
    await appears(() => hostUi.text().includes(hostNotice), "host sees earlier payment did not count");
  },
);

test.each([
  ["/", "Payment failed / Ask the host for a new link.", false],
  ["/?lang=ar", "فشلت الدفعة / اطلب رابطًا جديدًا من المضيف.", true],
] as const)(
  "a fast cancel in the wallet saves the nonce at send, reports it, and ends the hold once final (%s)",
  async (url, expectedFailed, arabic) => {
    history.replaceState(null, "", url);
    location.hash = paymentRoute;
    let known: unknown = null;
    let finalized = 4;
    let mined = 4;
    stubWallet({
      knownTx: () => known,
      finalizedCount: () => finalized,
      minedCount: () => mined,
      bought: () => false,
    });
    const confirmations: Reply[] = [[200, { handle, chainId: 100, phase: "waiting" }]];
    const ui = mountView(
      () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
      { [confirmPath]: confirmations },
    );
    known = { hash: purchaseHash, from: payer, to: postage, input: ui.review.purchase, nonce: "0x4" };
    await ui.click("Pay");
    await ui.click("Pay 6.08 xBZZ");
    await appears(() => ui.line().startsWith("Checking your payment"), "sent payment tracked");
    const slot = await storageSlot(order, payer);
    expect(localStorage.getItem(slot + ".number")).toBe(purchaseHash + ":4");
    await appears(
      () => ui.calls.some(c => c.key === sentPath && c.headers.get("x-live-payment-nonce") === "4"),
      "nonce reported to server",
    );

    // Fast cancel: tx disappears from mempool immediately; stays checking until final.
    known = null;
    mined = 5;
    await advance(6_000);
    expect(ui.line()).toContain("Checking your payment");

    // Once finalized and quote ended, the server reports no 30-min hold and the UI shows failed immediately.
    finalized = 5;
    confirmations[0] = [200, { handle, chainId: 100, phase: "expired" }];
    await advance(610_000);
    await appears(() => ui.line() === expectedFailed, "failed without 30-min hold");
    if (arabic) {
      expect(ui.root.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain("فشلت الدفعة");
    }
  },
);

test.each([
  [
    "/",
    "A second storage is paid too. After this live, open Live again and start soon.",
    "Another payment came first. The host needs to start a later live with yours soon.",
    false,
  ],
  [
    "/?lang=ar",
    "تم دفع تخزين ثانٍ أيضًا. بعد هذا البث، افتح البث المباشر مجددًا وابدأ قريبًا.",
    "وصلت دفعة أخرى أولًا. يحتاج المضيف إلى بدء بث لاحق بدفعتك قريبًا.",
    true,
  ],
] as const)(
  "a second storage with no margin left says to start soon (%s) instead of promising a future date",
  async (url, hostLine, payerOwnLine, arabic) => {
    history.replaceState(null, "", url);
    const fixedNow = Date.UTC(2026, 11, 26, 12, 0, 0);
    const setup = { id: setupId, communityId: community, title: "Studio stream", createdAtMs: 1 };
    const hostUi = mountView(
      () => <LiveBroadcastMount csrf={() => "csrf"} host={{ mossAddress: payer, livePaid: true }} onClose={() => {}} />,
      {
        "GET /api/live/reserved-setup": [[200, { setupId }]],
        ["GET /api/live/setup/" + setupId]: [[200, { setup }]],
        ["GET /api/live/setup/" + setupId + "/payment-link"]: [[200, { sponsorUrl: "/api/public/live-payment/" + handle }]],
        [confirmPath]: [[200, { handle, chainId: 100, phase: "ready", tx: purchaseHash, validUntilMs: fixedNow + 60_000,
          second: { own: false, untilMs: fixedNow } }]],
      },
      fixedNow + 600_000,
      fixedNow,
    );
    await appears(() => hostUi.line().includes(hostLine), "host sees start soon");
    if (arabic) {
      expect(hostUi.root.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain(hostLine);
    }
    unmount();
    vi.useRealTimers();

    history.replaceState(null, "", url);
    location.hash = paymentRoute;
    const payerUi = mountView(
      () => <LivePaymentPage route={paymentRoute} community={community} session={session} signIn={() => {}} leave={() => {}} />,
      {
        [confirmPath]: [[200, { handle, chainId: 100, phase: "ready", tx: purchaseHash, validUntilMs: fixedNow + 60_000,
          second: { own: true, untilMs: fixedNow - 5_000 } }]],
      },
      fixedNow + 600_000,
      fixedNow,
    );
    await appears(() => payerUi.line().includes(payerOwnLine), "payer sees start soon");
  },
);
