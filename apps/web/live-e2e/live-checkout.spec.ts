import { expect, test, type Page } from "@playwright/test";
import { communityId, createLiveFixtureStore, origin, serveCommunity } from "./community-fixture.ts";

// Exercise the shipped app with an isolated order and a direct wallet double.
const invite = "1".repeat(64), handle = "7".repeat(64);
const payer = "0x" + "2".repeat(40), owner = "0x" + "3".repeat(40);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const approval = "0x" + "5".repeat(64), purchase = "0x" + "6".repeat(64);
const per = 28965150720n, total = per * 2n ** 21n;
const amount = total.toString().slice(0,-16) + "." + total.toString().slice(-16) + " xBZZ";
const word = (value: bigint) => value.toString(16).padStart(64,"0");
const order = "0x" + "4".repeat(64);
const review = {
  community: communityId, payer, owner, order, token, perChunk: String(per), total: String(total),
  depth: 21, bucketDepth: 16, immutable: true,
  approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
  purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n),
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const invitation = origin + "/#/live-invite/" + invite;
const payment = origin + "/#/live-payment/" + handle;

function checkout(publicPhase: "review" | "expired" | "preparing" = "review") {
  const store = createLiveFixtureStore();
  const calls: string[] = [];
  const terms = { method: "contract", network: "Gnosis", community: communityId, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 120000 };
  const state = { reserved: false, issued: false, failed: false, ready: false, drift: false, expired: false, camera: 0 };
  const setup = () => [...store.setups.values()][0]!;
  async function visit(page: Page, role: "host" | "publisher" | "payer" | "other" | "guest", target: string) {
    const host = role === "host" || role === "publisher";
    await page.exposeFunction("openedCamera", () => state.camera++);
    await page.addInitScript(() => {
      const notify = (window as unknown as {openedCamera(): void}).openedCamera;
      const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = constraints => { notify(); return open(constraints); };
    });
    await serveCommunity(page, role !== "guest", false, role === "publisher", "strict-origin", {
      membership: false, liveHost: host, liveStore: store, liveInvitation: invite,
    });
    await page.route(origin + "/api/**", async route => {
      const req = route.request(), path = new URL(req.url()).pathname, method = req.method();
      if (!/^\/api\/(live\/|public\/live-payment\/)/.test(path)) return route.fallback();
      calls.push(role + " " + method + " " + path);
      const json = (json: unknown, status = 200) => route.fulfill({ status, json });
      if (path === "/api/public/live-payment/" + handle) {
        expect(method).toBe("GET");
        expect(req.headers()["x-csrf-token"]).toBeUndefined();
        return json({ funding: { ...terms, phase: publicPhase, transactions: publicPhase === "preparing"
          ? [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchase }] : [] } });
      }
      if (path === "/api/live/reserved-setup") {
        expect(host && method === "GET").toBe(true);
        if (state.failed) return json({}, 503);
        return json({ setupId: state.reserved ? setup().id : null });
      }
      if (path.endsWith("/go-live")) {
        expect(host && state.ready && method === "POST").toBe(true);
        expect(req.headers()["x-live-capture"]).toMatch(/^[0-9a-f-]{36}$/);
        expect(req.postData()).toBeNull();
        expect(path).toBe("/api/live/setup/" + setup().id + "/go-live");
        return route.fallback();
      }
      if (path.startsWith("/api/live/broadcast/") || path === "/api/live/setup" ||
          path === "/api/live/active" || /^\/api\/live\/setup\/[0-9a-f-]{36}$/.test(path)) return route.fallback();
      expect(req.headers()["x-live-capture"]).toBeUndefined();
      expect(req.postData()).toBeNull();
      if (method === "POST") expect(req.headers()["x-csrf-token"]).toBe("fixture-csrf");
      if (path === "/api/live/setup/reserve/" + invite) {
        expect(method).toBe("POST");
        if (state.reserved) return json({}, 409);
        state.reserved = true;
        return json({ reserved: true });
      }
      if (path.endsWith("/payment-link")) {
        expect(host && state.reserved).toBe(true);
        if (method === "POST") state.issued = true;
        if (!state.issued) return json({}, 404);
        return json({ sponsorUrl: "/api/public/live-payment/" + handle });
      }
      if (path === "/api/live/payment-review/" + handle) {
        expect(method).toBe("GET");
        if (role !== "payer") return json({}, 404);
        return json({ handle, chainId: 100, funding: { ...terms, transactions: [], phase: "review",
          review: state.drift ? { ...review, owner: payer } : review } });
      }
      if (path === "/api/live/payment-confirmation/" + handle) {
        expect(method).toBe("POST");
        if (!host && role !== "payer") return json({}, 404);
        if (state.expired) return json({ handle, chainId: 100, phase: "expired" });
        return json({ handle, chainId: 100, phase: state.ready ? "ready" : "preparing",
          // The responding server is two seconds ahead of this browser.
          tx: purchase, validUntilMs: Date.now() + 62_000 });
      }
      throw Error("Unexpected Live request " + path);
    });
    await page.goto(target);
  }
  return { calls, state, store, visit };
}

test("a paid host recovers the same reservation and waits for private readiness before camera and start", async ({page, browser}) => {
  const { calls, state, store, visit } = checkout();
  await visit(page, "host", origin);
  await button(page, "Post").click();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Create invitation").click();
  await expect(page.getByLabel("Invitation link")).toHaveValue(invitation);
  expect(state.camera).toBe(0);
  await expect(button(page, "Go live")).toHaveCount(0);
  const sponsor = await browser.newPage();
  try {
    await visit(sponsor, "payer", invitation);
    await expect(button(sponsor, "Reserve storage")).toBeVisible();
    expect(state.reserved).toBe(false);
    await button(sponsor, "Reserve storage").click();
    await expect(sponsor.getByText(/Ask the host for the payment link/)).toBeVisible();
    await expect(button(sponsor, "Go live")).toHaveCount(0);
  } finally { await sponsor.close(); }
  await button(page, "Check reservation").click();
  await expect(button(page, "Show payment link")).toBeVisible();
  expect(state.issued).toBe(false);
  await button(page, "Show payment link").click();
  await expect(page.getByLabel("Payment link")).toHaveValue(payment);
  await page.reload();
  await expect(page.getByLabel("Payment link")).toHaveValue(payment);
  expect(calls.filter(v => v.includes(" POST ") && v.endsWith("/payment-link"))).toHaveLength(1);
  expect(store.setups.size).toBe(1);
  await button(page, "Verify purchase").click();
  await expect(page.getByText(/Preparing storage/)).toBeVisible();
  expect(state.camera).toBe(0);
  await expect(button(page, "Go live")).toHaveCount(0);
  // Once the service has seen the purchase, the page follows it by itself.
  await expect(button(page, "Verify purchase")).toHaveCount(0);
  state.ready = true;
  await expect(page.getByText("Storage is ready.")).toBeVisible({timeout: 15_000});
  await expect(page.getByRole("link", {name: "Purchase transaction"}))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  await expect(button(page, "Open camera")).toBeVisible();
  await expect(button(page, "Verify purchase")).toHaveCount(0);
  await button(page, "Open camera").click();
  await expect(page.getByLabel("Live title")).toHaveValue("Evening session");
  await expect(button(page, "Go live")).toBeEnabled();
  expect(state.camera).toBe(1);
  await page.route(origin + "/api/live/payment-confirmation/" + handle,
    route => route.fulfill({status: 503, json: {}}), {times: 1});
  await button(page, "Go live").click();
  await expect(page.getByRole("alert")).toContainText("Couldn’t check the purchase");
  await expect(page.getByRole("alert")).toContainText("Nothing started.");
  expect(store.broadcasts.size).toBe(0);
  await button(page, "Try again").click();
  await expect.poll(() => store.broadcasts.size).toBe(1);
  expect(store.setups.size).toBe(1);
});

test("an unavailable paid lookup on the publisher path never becomes free setup", async ({ page }) => {
  const {visit, state, calls} = checkout();
  state.failed = true;
  await visit(page, "publisher", origin);
  await button(page, "Post").click();
  await button(page, "Live").click();
  await expect(button(page, "Try again")).toBeVisible();
  await expect(button(page, "Go live")).toHaveCount(0);
  expect(state.camera).toBe(0);
  expect(calls.some(item => item.includes(" POST "))).toBe(false);
  state.failed = false;
  await button(page, "Try again").click();
  await page.getByLabel("Live title").fill("Host pays");
  await button(page, "Create invitation").click();
  await button(page, "Reserve for myself").click();
  await expect(button(page, "Show payment link")).toBeVisible();
  expect(state.reserved).toBe(true);
});

test("public status exposes only the amount, expiry, network and contract", async ({page}) => {
  const {visit,calls} = checkout();
  await page.setViewportSize({width: 375, height: 812});
  await visit(page, "guest", payment);
  const cost = page.getByText(amount, { exact: true });
  await expect(cost).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  // The exact amount and its unit must stay on one line for this phone-sized quote.
  expect(await cost.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
  })).toBe(1);
  await expect(page.getByText(postage, { exact: true })).toBeVisible();
  await expect(button(page, "Sign in to pay")).toBeVisible();
  expect(calls).toEqual(["guest GET /api/public/live-payment/" + handle]);
  for (const secret of [owner, payer, order, review.approval, review.purchase])
    await expect(page.locator("body")).not.toContainText(secret);
  await expect(button(page, "Go live")).toHaveCount(0);
});

for (const status of ["expired", "preparing"] as const) {
  test("a signed-out visitor cannot start another payment when the quote is " + status, async ({ page }) => {
    const { visit, calls } = checkout(status);
    await visit(page, "guest", payment);
    await expect(page.getByText(postage, { exact: true })).toBeVisible();
    if (status === "preparing") {
      await expect(page.getByRole("link", { name: "Purchase transaction" }))
        .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
    } else await expect(page.getByText(/expired/i)).toBeVisible();
    await expect(button(page, "Sign in to pay")).toHaveCount(0);
    expect(calls).toEqual(["guest GET /api/public/live-payment/" + handle]);
  });
}

test("a public quote expires in place without prompting anyone to pay", async ({ page }) => {
  await page.clock.install();
  const { visit, calls } = checkout();
  await visit(page, "guest", payment);
  await expect(button(page, "Sign in to pay")).toBeVisible();
  await page.clock.fastForward(130_000);
  await expect(page.getByText(/expired/i)).toBeVisible();
  await expect(button(page, "Sign in to pay")).toHaveCount(0);
  expect(calls).toEqual(["guest GET /api/public/live-payment/" + handle]);
});

test("a payer can see the fee and approve on a phone without a covered button", async ({ page }) => {
  const { visit } = checkout();
  const { sends } = await wallet(page);
  await page.setViewportSize({width: 375, height: 812});
  await visit(page, "payer", payment);
  await button(page, "Review wallet order").click();
  await button(page, "Connect wallet").click();
  await button(page, "Check wallet").click();
  await expect(page.getByText(/0\.0001 xDAI/)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.getByRole("heading", {name: "Sponsor a live stream"}).evaluate(el =>
    el.scrollIntoView({ block: "start", behavior: "instant" }));
  await expect(page.getByText(amount, { exact: true })).toBeInViewport({ ratio: 1 });
  const approve = button(page, "Approve xBZZ");
  await expect(approve).toBeVisible();
  expect(await approve.evaluate(el => {
    const r = el.getBoundingClientRect();
    return [r.top + 2, r.bottom - 2].every(y => el.contains(document.elementFromPoint(r.left + r.width / 2, y)));
  })).toBe(true);
  expect(sends()).toEqual([]);
});

async function wallet(page: Page, buy = () => Promise.resolve(purchase)) {
  const calls: {method: string; params?: Record<string, string>[]}[] = [];
  let approved = false;
  await page.exposeFunction("simulateWallet", (req: typeof calls[number]) => {
    calls.push(req);
    const tx = req.params?.[0];
    switch (req.method) {
      case "eth_requestAccounts": case "eth_accounts": return [payer];
      case "eth_chainId": return "0x64";
      case "eth_getCode": return "0x";
      case "eth_call": return "0x" + word(approved || tx?.data?.startsWith("0x70a08231") ? total : 0n);
      case "eth_estimateGas": return "0xc350";
      case "eth_gasPrice": return "0x77359400";
      case "eth_getBalance": return "0x1000000000000000";
      case "eth_getTransactionReceipt": {
        const hash: unknown = req.params?.[0];
        if (hash !== approval && hash !== purchase) return null;
        return { status: "0x1", transactionHash: hash, from: payer, to: hash === approval ? token : postage };
      }
      case "eth_sendTransaction":
        if (approved) return buy();
        approved = true;
        return approval;
      default: throw new Error("Unexpected wallet request");
    }
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "ethereum", { value: {
      request: (window as unknown as {simulateWallet: unknown}).simulateWallet,
      on() {}, removeListener() {},
    }});
  });
  return { calls, sends: () => calls.filter(c => c.method === "eth_sendTransaction").map(c => c.params?.[0]) };
}

test("the payer sees the exact calls and fees, chooses twice and cannot spend again after reload", async ({page}) => {
  const {state, visit} = checkout();
  const {calls,sends} = await wallet(page);
  // What the service answers while the page follows the purchase by itself.
  let service: "down" | "waiting" | "up" = "down";
  await page.setViewportSize({width: 375, height: 812});
  await visit(page, "payer", payment);
  await page.route(origin + "/api/live/payment-confirmation/" + handle, route =>
    service === "down" ? route.fulfill({status: 503, json: {}})
      : service === "waiting" ? route.fulfill({json: {handle, chainId: 100, phase: "waiting"}})
        : route.fallback());
  await button(page, "Review wallet order").click();
  await expect(page.getByText(payer, { exact: true })).toBeVisible();
  await expect(page.getByText(owner, { exact: true })).toBeVisible();
  await expect(page.getByText("Start within about four days.", {exact: true})).toBeVisible();
  await page.getByText("Transaction details", { exact: true }).click();
  for (const data of [review.approval,review.purchase])
    await expect(page.getByText(data, {exact: true})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(calls).toEqual([]);
  await button(page, "Connect wallet").click();
  await button(page, "Check wallet").click();
  await expect(page.getByText(/0\.0001 xDAI/)).toBeVisible();
  expect(sends()).toEqual([]);
  await button(page, "Approve xBZZ").click();
  await expect(page.getByRole("link", {name:"Approval transaction"}))
    .toHaveAttribute("href","https://gnosisscan.io/tx/" + approval);
  const common = {chainId: "0x64", from: payer, value: "0x0"};
  expect(sends()).toEqual([{...common, to: token, data: review.approval}]);
  // The approval confirms without a press. Buying stays a separate choice.
  await expect(button(page, "Buy storage")).toBeVisible();
  expect(sends()).toHaveLength(1);
  await button(page, "Buy storage").click();
  await expect(page.getByRole("link", {name:"Purchase transaction"}))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  expect(sends()).toEqual([{...common, to: token, data: review.approval}, {...common, to: postage, data: review.purchase}]);
  await expect(page.getByText("Checking your payment. Don’t pay again.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(button(page, "Verify purchase")).toHaveCount(0);
  for (const action of ["Review wallet order", "Approve xBZZ", "Buy storage"])
    await expect(button(page, action)).toHaveCount(0);
  service = "waiting";
  await expect(page.getByText("Not found yet. Don’t pay again.")).toBeVisible({timeout: 15_000});
  await expect(page.getByText(/no longer visible|No payment found/)).toHaveCount(0);
  await expect(page.getByText(payer, {exact: true})).toBeVisible();
  await expect(page.getByRole("link", {name:"Approval transaction"})).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("link", {name:"Purchase transaction"})).toBeVisible();
  await button(page, "Close review").click();
  await expect(page.getByRole("link", {name:"Purchase transaction"}))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  state.expired = true;
  service = "up";
  await expect(page.getByText("The quote has expired. Check your purchase before paying again.")).toBeVisible({timeout: 15_000});
  await expect(button(page, "Check again")).toBeEnabled();
  await expect(page.getByText(/no longer visible|No payment found/)).toHaveCount(0);
  await expect(page.getByRole("link", {name:"Purchase transaction"}))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  await expect(button(page, "Review wallet order")).toHaveCount(0);
  state.expired = false;
  service = "down";
  await page.reload();
  await button(page, "Review wallet order").click();
  await expect(page.getByText(/already submitted a purchase/)).toBeVisible();
  await expect(button(page, "Buy storage")).toHaveCount(0);
  await button(page, "Connect wallet").click();
  await button(page, "Check wallet").click();
  await expect(page.getByText(/Purchase mined/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Purchase transaction" }))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  await expect(button(page, "Approve xBZZ")).toHaveCount(0);
  await expect(button(page, "Buy storage")).toHaveCount(0);
  state.ready = true;
  service = "up";
  await expect(page.getByText(/Storage is ready/)).toBeVisible({timeout: 15_000});
  await expect(button(page, "Go live")).toHaveCount(0);
  expect(sends()).toHaveLength(2);
});

test("a failed verification during wallet preflight prevents dispatch until a fresh check", async ({page}) => {
  const {visit} = checkout();
  let finishBuy!: (hash: string) => void;
  const walletPrompt = new Promise<string>(resolve => { finishBuy = resolve; });
  const {sends} = await wallet(page, () => walletPrompt);
  await visit(page, "payer", payment);
  await button(page, "Review wallet order").click();
  await button(page, "Connect wallet").click();
  const reviewUrl = origin + "/api/live/payment-review/" + handle;
  const confirmUrl = origin + "/api/live/payment-confirmation/" + handle;
  const failCheck = async () => {
    await page.route(confirmUrl, route => route.fulfill({status: 503, json: {}}), {times: 1});
    await button(page, "Verify purchase").click();
    await expect(page.getByRole("alert")).toContainText("couldn’t check the purchase");
  };

  for (const action of ["Approve xBZZ", "Buy storage"]) {
    // After the approval the next step is offered by itself.
    if (action === "Approve xBZZ") await button(page, "Check wallet").click();
    await expect(button(page, action)).toBeVisible();
    const before = sends();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(reviewUrl, async route => { await held; await route.fallback(); }, {times: 1});
    const started = page.waitForRequest(reviewUrl);
    await button(page, action).click();
    await started;
    try { await failCheck(); } finally { release(); }
    await expect(page.getByText(/Check the wallet again for an updated estimate|Approval sent/)).toBeVisible();
    expect(sends()).toEqual(before);
    await expect(button(page, action)).toHaveCount(0);

    await page.route(confirmUrl, route => route.fulfill({
      json: {handle, chainId: 100, phase: "waiting"},
    }), {times: 1});
    await button(page, "Verify purchase").click();
    await button(page, "Check wallet").click();
    await button(page, action).click();
    await expect.poll(() => sends().length).toBe(before.length + 1);
  }

  // Verification cannot cancel a request the provider has already received.
  try { await failCheck(); } finally { finishBuy(purchase); }
  await expect(page.getByRole("link", {name:"Purchase transaction"}))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  expect(sends()).toHaveLength(2);
});

test("closing a review during a wallet purchase keeps the warning without inventing a receipt", async ({page}) => {
  const {visit} = checkout();
  let finish!: (value: string) => void;
  const held = new Promise<string>(resolve => { finish = resolve; });
  const {sends} = await wallet(page, () => held);
  await visit(page, "payer", payment);
  for (const step of ["Review wallet order", "Connect wallet", "Check wallet", "Approve xBZZ", "Buy storage"])
    await button(page, step).click();
  await expect.poll(() => sends().length).toBe(2);
  await page.route(origin + "/api/live/payment-confirmation/" + handle,
    route => route.fulfill({status: 503, json: {}}));
  await button(page, "Close review").click();
  try {
    await expect(page.getByText("Check your wallet. Don’t pay again.")).toBeVisible();
    await expect(button(page, "Review wallet order")).toHaveCount(0);
    await expect(page.getByRole("link", {name:"Purchase transaction"})).toHaveCount(0);
    await expect(button(page, "Verify purchase")).toHaveCount(0);
  } finally { finish(purchase); }
});

test("a private expiry closes the wallet review even when the public page is still open", async ({page}) => {
  const {state, visit} = checkout();
  const {sends} = await wallet(page);
  await visit(page, "payer", payment);
  await button(page, "Review wallet order").click();
  await button(page, "Connect wallet").click();
  await button(page, "Check wallet").click();
  await expect(button(page, "Approve xBZZ")).toBeVisible();
  state.expired = true;
  await button(page, "Verify purchase").click();
  await expect(page.getByText(/price expired/)).toBeVisible();
  await expect(button(page, "Approve xBZZ")).toHaveCount(0);
  await expect(button(page, "Review wallet order")).toHaveCount(0);
  expect(sends()).toEqual([]);
});

test("a returning host keeps an unchanged form and discards it on session replacement", async ({page}) => {
  const {visit, calls} = checkout();
  await visit(page, "host", origin);
  await button(page, "Post").click();
  const title = page.getByLabel("Live title");
  await title.fill("Private rehearsal");
  let reads = 0;
  await page.route(origin + "/api/session", route => route.fulfill({ json: {
    authenticated: true, authorId: "0x" + "1".repeat(64), mossAddress: payer,
    csrf: ++reads === 1 ? "fixture-csrf" : "renewed-csrf", creator: null, pendingConnection: null,
    publisher: false, liveHost: true, livePaid: true, danceBootstrap: false, publicResults: "unavailable",
  }}));
  const resume = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true})));
  await resume();
  await expect.poll(() => reads).toBe(1);
  await expect(title).toHaveValue("Private rehearsal");
  await resume();
  await expect.poll(() => reads).toBe(2);
  await expect(title).toHaveValue("");
  expect(calls.filter(call => call.includes(" POST "))).toEqual([]);
});

for (const role of ["payer", "other"] as const) {
  test("private terms stay hidden on a refused or changed review for " + role, async ({page}) => {
    const {visit, state} = checkout();
    const {calls} = await wallet(page);
    state.drift = true;
    await visit(page, role, payment);
    await button(page, "Review wallet order").click();
    await expect(page.getByText(/Couldn’t check this order/)).toBeVisible();
    await expect(button(page, "Connect wallet")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(review.purchase);
    expect(calls).toEqual([]);
  });
}

test("a pending purchase stays visible across failed checks, a disappearance and replacement", async ({page}) => {
  test.setTimeout(75_000);
  const {visit} = checkout();
  await visit(page, "payer", payment);
  const pay = button(page, "Review wallet order");
  const again = button(page, "Check again");
  const link = page.getByRole("link", {name: "Purchase transaction"});
  const pending = "0x" + "8".repeat(64);
  let service: number | "timeout" | "malformed" | "seen" | "gone" | "up" = 503;
  await page.route(origin + "/api/live/payment-confirmation/" + handle, route =>
    service === "up" ? route.fallback()
      : service === "timeout" ? route.abort("timedout")
        : service === "malformed" ? route.fulfill({body: "invalid"})
          : typeof service === "number" ? route.fulfill({status: service, json: {}})
            : route.fulfill({json: service === "gone" ? {handle, chainId: 100, phase: "waiting"}
              : {handle, chainId: 100, phase: "confirming", tx: pending, validUntilMs: Date.now() + 60_000}}));
  await expect(pay).toBeVisible();
  await button(page, "Verify purchase").click();
  await expect(page.getByRole("alert")).toContainText("couldn’t check the purchase");
  await expect(pay).toHaveCount(0);
  service = "seen";
  await button(page, "Verify purchase").click();
  await expect(page.getByText(/Confirming payment/)).toBeVisible();
  await expect(pay).toHaveCount(0);
  service = "gone";
  await expect(page.getByText(/no longer visible/)).toBeVisible({timeout: 15_000});
  await expect(page.getByText(/No payment found/)).toHaveCount(0);
  await expect(pay).toHaveCount(0);
  // A refusal only a person can settle is shown at once.
  for (const refusal of [401, 403, 404]) {
    service = refusal;
    await again.click();
    await expect(page.getByRole("alert")).toHaveText(refusal === 404 ? /Couldn’t find this purchase/ : /Sign in again/);
    await expect(link).toHaveAttribute("href", "https://gnosisscan.io/tx/" + pending);
    await expect(pay).toHaveCount(0);
  }
  // Any other failed read is no answer: the page keeps what it knew and asks on.
  for (const failure of [503, "timeout", "malformed"] as const) {
    service = failure;
    const asked = page.waitForRequest(/payment-confirmation/, {timeout: 15_000});
    if (failure === 503) await again.click();
    await asked;
    await expect(link).toHaveAttribute("href", "https://gnosisscan.io/tx/" + pending);
    await expect(pay).toHaveCount(0);
  }
  service = "up";
  if (await again.count()) await again.click();
  await expect(page.getByText(/Preparing storage/)).toBeVisible({timeout: 15_000});
  await expect(link).toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  await expect(pay).toHaveCount(0);
});

test("an unsupported host can share a reservation but cannot start or spend it", async ({page}) => {
  const {visit, calls, state, store} = checkout();
  await page.addInitScript(() => {
    VideoEncoder.isConfigSupported = async config => ({supported: false, config});
  });
  await visit(page, "host", origin);
  await button(page, "Post").click();
  await expect(page.getByText(/This browser may not stream/)).toBeVisible();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Create invitation").click();
  await button(page, "Reserve for myself").click();
  await button(page, "Show payment link").click();
  await expect(page.getByLabel("Payment link")).toHaveValue(payment);
  await page.reload();
  await expect(page.getByText(/This browser may not stream/)).toBeVisible();
  expect(state.camera).toBe(0);
  state.ready = true;
  await button(page, "Verify purchase").click();
  await button(page, "Open camera").click();
  const start = button(page, "Go live");
  await expect(start).toBeEnabled();
  const before = calls.length;
  await start.click();
  await expect(page.getByRole("alert")).toContainText("Can’t stream from this browser");
  await expect(page.getByRole("link", {name: "Purchase transaction"}))
    .toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
  await expect(start).toHaveCount(0);
  expect(calls.slice(before).filter(call => call.includes(" POST "))).toEqual([]);
  expect(store.broadcasts.size).toBe(0);
  expect(store.setups.size).toBe(1);
  await expect(button(page, "Close")).toBeFocused();
  await button(page, "Close").click();
  await button(page, "Post").click();
  await expect(page.getByLabel("Payment link")).toHaveValue(payment);
});

test("after a takeover the old camera closes without ending the new host’s stream", async ({page}) => {
  const {visit, calls, state} = checkout();
  await visit(page, "host", origin);
  await button(page, "Post").click();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Create invitation").click();
  await button(page, "Reserve for myself").click();
  await button(page, "Show payment link").click();
  state.ready = true;
  await button(page, "Verify purchase").click();
  await button(page, "Open camera").click();
  await page.route(origin + "/api/live/broadcast/*/heartbeat", route =>
    route.fulfill({status: 409, json: {error: "live_capture_changed"}}));
  await button(page, "Go live").click();
  await expect(page.getByRole("heading", {name: "Live on another screen"})).toBeVisible();
  await expect(page.getByText("You are live")).toHaveCount(0);
  await expect(button(page, "End live")).toHaveCount(0);
  await expect(button(page, "Done")).toBeFocused();
  await button(page, "Done").click();
  await expect(button(page, "Post")).toBeVisible();
  expect(calls.filter(call => call.endsWith("/end"))).toEqual([]);
});

test("a failed recorder download keeps the paid setup available after reload", async ({page}) => {
  const {visit, state, store} = checkout();
  await visit(page, "host", origin);
  await page.route(/\/live-capture-[^/]+\.js$/, route => route.abort(), {times: 1});
  await button(page, "Post").click();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Create invitation").click();
  await button(page, "Reserve for myself").click();
  await button(page, "Show payment link").click();
  state.ready = true;
  await button(page, "Verify purchase").click();
  await button(page, "Open camera").click();
  await button(page, "Go live").click();
  await expect(page.getByRole("alert")).toContainText("Reload this page");
  await expect(button(page, "Go live")).toHaveCount(0);
  expect(store.broadcasts.size).toBe(0);
  await page.reload();
  await expect(page.getByLabel("Payment link")).toHaveValue(payment);
  await button(page, "Verify purchase").click();
  await button(page, "Open camera").click();
  await button(page, "Go live").click();
  await expect.poll(() => store.broadcasts.size).toBe(1);
  expect(store.setups.size).toBe(1);
});

test("a recorder outage while setup is open does not block Go live later", async ({page}) => {
  const {visit, state, store} = checkout();
  let blockedDuringSetup = 0;
  const blockCapture = (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    blockedDuringSetup++;
    return route.abort();
  };
  await visit(page, "host", origin);
  await page.route(/\/live-capture-[^/]+\.js$/, blockCapture);
  await button(page, "Post").click();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Create invitation").click();
  await button(page, "Reserve for myself").click();
  await button(page, "Show payment link").click();
  state.ready = true;
  await button(page, "Verify purchase").click();
  await button(page, "Open camera").click();
  expect(blockedDuringSetup).toBe(0);
  await page.unroute(/\/live-capture-[^/]+\.js$/, blockCapture);
  await button(page, "Go live").click();
  await expect.poll(() => store.broadcasts.size).toBe(1);
  await expect(page.getByText("You are live", { exact: true })).toBeVisible();
  expect(store.setups.size).toBe(1);
});
