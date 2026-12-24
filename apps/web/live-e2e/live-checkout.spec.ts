import { expect, test, type Locator, type Page, type Request, type Route } from "@playwright/test";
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
const button = (page: Page | Locator, name: string) => page.getByRole("button", { name, exact: true });
/** A dialog on a computer, the whole screen on a phone. */
const card = (page: Page) => page.getByRole("dialog", { name: "Pay" })
  .or(page.getByRole("region", { name: "Storage payment" }));
const price = "6.08 xBZZ";
const readPayer = (role: string) => role + " GET /api/live/payer/live-payment/" + handle;
const checking = "Checking your payment";
const couldNotCheck = "Couldn’t check your wallet";
const purchaseUrl = "https://gnosisscan.io/tx/" + purchase;
const details = (page: Page) => card(page).getByRole("link", { name: "View transaction" });
async function expectNothingToPay(page: Page) {
  for (const action of ["Pay", "Approve " + price, "Pay " + price])
    await expect(button(page, action)).toHaveCount(0);
}
/** Coming back to the page asks at once instead of at the next turn. */
const comeBack = (page: Page) => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
async function expectPaymentLink(page: Page) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await button(page, "Copy payment link").click();
  await expect(button(page, "Copied")).toBeVisible();
  // Beside the link the host sees what it costs and until when.
  await expect(card(page).getByText(price, { exact: true })).toBeVisible();
  await expect(card(page).getByText("Price held until")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(payment);
}
async function expectInvitation(page: Page) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await expect(card(page).getByText("Evening session", { exact: true })).toBeVisible();
  await button(page, "Copy link").click();
  await expect(button(page, "Copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(invitation);
}
const invitation = origin + "/#/live-invite/" + invite;
const payment = origin + "/#/live-payment/" + handle;

const stranger = "0x" + "9".repeat(40);

function checkout(publicPhase: "review" | "expired" | "preparing" = "review") {
  const store = createLiveFixtureStore();
  const calls: string[] = [];
  const terms = { method: "contract", network: "Gnosis", community: communityId, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 120000 };
  const state = { reserved: false, issued: false, failed: false, paid: false, ready: false, drift: false, expired: false, camera: 0 };
  const setup = () => [...store.setups.values()][0]!;
  /** The payer's one cookie in a browser: a new sign-in, or going on, replaces it. */
  type Jar = { link?: string; by?: string };
  const browserJar: Jar = {}, challenges = new Map<string, string>();
  let reservedBy = "";
  async function visit(page: Page, role: "host" | "publisher" | "payer" | "other" | "guest", target: string) {
    const host = role === "host" || role === "publisher";
    // "other" is signed in as payer too, with a wallet that did not reserve.
    const jar: Jar = role === "payer" || role === "other" ? { by: role === "payer" ? payer : stranger,
      link: /live-(?:invite|payment)\/[a-f0-9]{64}/.exec(target)?.[0] ?? "live-payment/" + handle } : browserJar;
    const signedIn = (link: string) => jar.link === link ? jar.by : undefined;
    /** Who asks as the payer. A member's session is nobody here, so the server answers 401. */
    const payerOf = (req: Request, link: string) => req.headers()["x-live-payer"] === "1" ? signedIn(link) : undefined;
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
        return json(state.reserved ? { setupId: setup().id } : { setupId: null, ...(store.setups.size
          ? { invitation: { title: setup().title, reservationPath: "/api/live/setup/reserve/" + invite } } : {}) });
      }
      if (path.endsWith("/go-live")) {
        expect(host && state.ready && method === "POST").toBe(true);
        expect(req.headers()["x-live-capture"]).toMatch(/^[0-9a-f-]{36}$/);
        expect(req.postData()).toBeNull();
        expect(path).toBe("/api/live/setup/" + setup().id + "/go-live");
        return route.fallback();
      }
      if (path.startsWith("/api/live/broadcast/") || path === "/api/live/setup" ||
          path === "/api/live/active" ||
          // The community page looks for broadcasts on a timer.
          (path === "/api/live/posts" && method === "GET") || /^\/api\/live\/setup\/[0-9a-f-]{36}$/.test(path)) return route.fallback();
      expect(req.headers()["x-live-capture"]).toBeUndefined();
      const signing = /\/(?:challenge|verify|sign-out)$/.test(path);
      if (!signing) expect(req.postData()).toBeNull();
      if (method === "POST" && !signing) expect(req.headers()["x-csrf-token"]).toBe("fixture-csrf");
      // Only the payer's own pages name themselves, and the host's never do.
      if (/\/(?:reserve|payment-review)\//.test(path) && !host) expect(req.headers()["x-live-payer"]).toBe("1");
      if (path === "/api/live/setup/reserve/" + invite) {
        expect(method).toBe("POST");
        const by = payerOf(req, "live-invite/" + invite);
        if (!by) return json({ error: "session_required" }, 401);
        if (state.reserved && reservedBy !== by) return json({ error: "live_reservation_unavailable" }, 409);
        state.reserved = true;
        reservedBy = by;
        return json({ reserved: true });
      }
      if (path.startsWith("/api/live/payer/")) {
        const [, link, action] = /^\/api\/live\/payer\/(live-(?:invite|payment)\/[a-f0-9]{64})(?:\/(\w+(?:-\w+)?))?$/.exec(path)!;
        const body = () => req.postDataJSON() as Record<string, string>;
        if (!action) {
          const by = signedIn(link!);
          return by ? json({ payer: by, csrf: "fixture-csrf", title: "Evening session" }) : json({ error: "session_required" }, 401);
        }
        if (action === "challenge") {
          challenges.set(link!, body().address!.toLowerCase());
          return json({ id: "a".repeat(64), message: "Pay for one live stream here." });
        }
        if (action === "verify") {
          expect(body()).toEqual({ id: "a".repeat(64), signature: walletSignature });
          Object.assign(jar, { link, by: challenges.get(link!) });
          return json({ payer: jar.by, csrf: "fixture-csrf", title: "Evening session" });
        }
        if (action === "continue") {
          const by = signedIn(link!);
          if (!by) return json({ error: "session_required" }, 401);
          if (!state.reserved || reservedBy !== by) return json({ error: "live_payment_not_found" }, 404);
          jar.link = "live-payment/" + handle;
          return json({ sponsorUrl: "/api/public/live-payment/" + handle });
        }
        jar.link = jar.by = undefined;
        return json({ signedOut: true });
      }
      if (path.endsWith("/payment-link")) {
        expect(host && state.reserved).toBe(true);
        if (method === "POST") state.issued = true;
        if (!state.issued) return json({}, 404);
        return json({ sponsorUrl: "/api/public/live-payment/" + handle });
      }
      if (path === "/api/live/payment-review/" + handle) {
        expect(method).toBe("GET");
        const by = payerOf(req, "live-payment/" + handle);
        if (!by) return json({ error: "session_required" }, 401);
        if (by !== payer) return json({ error: "live_payment_not_found" }, 404);
        return json({ handle, chainId: 100, funding: { ...terms, transactions: [], phase: "review",
          review: state.drift ? { ...review, owner: payer } : review } });
      }
      if (path.startsWith("/api/live/payment-progress/" + handle + "/")) {
        expect(method).toBe("POST");
        expect(path).toMatch(/\/(?:opened|sent)$/);
        expect(payerOf(req, "live-payment/" + handle)).toBe(payer);
        return json({ recorded: true });
      }
      if (path === "/api/live/payment-confirmation/" + handle) {
        expect(method).toBe("POST");
        const by = payerOf(req, "live-payment/" + handle);
        if (!host && !by) return json({ error: "session_required" }, 401);
        if (!host && by !== payer) return json({ error: "live_payment_not_found" }, 404);
        if (state.expired) return json({ handle, chainId: 100, phase: "expired" });
        if (!state.paid && !state.ready) return json({ handle, chainId: 100, phase: "waiting" });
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
  await button(page, "Continue to payment").click();
  await expectInvitation(page);
  // A reload, or another device, comes back to the same invitation.
  await page.reload();
  await expectInvitation(page);
  expect(store.setups.size).toBe(1);
  expect(state.camera).toBe(0);
  await expect(button(page, "Go live")).toHaveCount(0);
  const sponsor = await browser.newPage();
  try {
    const { sends } = await wallet(sponsor);
    await visit(sponsor, "payer", invitation);
    await expect(button(sponsor, "Reserve")).toBeVisible();
    expect(state.reserved).toBe(false);
    await button(sponsor, "Reserve").click();
    // The payer's page goes on to the price by itself, and pays nothing.
    await expect(button(sponsor, "Pay")).toBeEnabled();
    await expect(card(sponsor).getByText(price, { exact: true })).toBeVisible();
    expect(sends()).toEqual([]);
    expect(sponsor.url()).toBe(payment);
    await expect(button(sponsor, "Go live")).toHaveCount(0);
  } finally { await sponsor.close(); }
  // The page finds the reservation by itself, and issues its link once.
  await comeBack(page);
  await expectPaymentLink(page);
  await page.reload();
  await expectPaymentLink(page);
  expect(calls.filter(v => v.includes(" POST ") && v.endsWith("/payment-link"))).toHaveLength(1);
  expect(store.setups.size).toBe(1);
  // The sponsor pays elsewhere. The host's page finds it without a press.
  state.paid = true;
  await expect(page.getByText("Getting storage ready")).toBeVisible({timeout: 15_000});
  expect(state.camera).toBe(0);
  await expect(button(page, "Go live")).toHaveCount(0);
  await expect(button(page, "Copy payment link")).toHaveCount(0);
  await expectNothingToPay(page);
  state.ready = true;
  await expect(page.getByText("You can go live now.")).toBeVisible({timeout: 15_000});
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  await expect(button(page, "Open camera")).toBeVisible();
  await button(page, "Open camera").click();
  await expect(page.getByRole("heading", { name: "Evening session" })).toBeVisible();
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
  await button(page, "Continue to payment").click();
  await expect(button(page, "Copy link")).toBeVisible();
  await expect(button(page, "Reserve for myself")).toHaveCount(0);
});

test("public status exposes only the price and how long it holds", async ({page}) => {
  const {visit,calls} = checkout();
  await page.setViewportSize({width: 375, height: 812});
  await visit(page, "guest", payment);
  await expect(card(page).getByText(price, { exact: true })).toBeVisible();
  await expect(card(page).getByText("Price held until")).toBeVisible();
  await expect(button(card(page), "Sign in to pay")).toBeVisible();
  await expectNothingToPay(page);
  expect([...calls].sort()).toEqual([readPayer("guest"), "guest GET /api/public/live-payment/" + handle]);
  for (const secret of [owner, payer, order, review.approval, review.purchase])
    await expect(page.locator("body")).not.toContainText(secret);
  await expect(button(page, "Go live")).toHaveCount(0);
});

for (const status of ["expired", "preparing"] as const) {
  test("a signed-out visitor cannot start another payment when the quote is " + status, async ({ page }) => {
    const { visit, calls } = checkout(status);
    await visit(page, "guest", payment);
    if (status === "preparing") {
      await expect(details(page)).toHaveAttribute("href", purchaseUrl);
      await expect(card(page).getByText("Sign in to check the storage.")).toBeVisible();
      await expect(page.getByText("Getting storage ready")).toHaveCount(0);
    } else await expect(card(page).getByText(/expired/i)).toBeVisible();
    await expect(button(card(page), "Sign in to pay")).toHaveCount(0);
    await expectNothingToPay(page);
    expect([...calls].sort()).toEqual([readPayer("guest"), "guest GET /api/public/live-payment/" + handle]);
    // Only the payer can have it checked, with a wallet this browser lacks.
    await button(card(page), "Sign in").click();
    await expect(card(page).getByText("No wallet here")).toBeVisible();
    await expect(page.locator('iframe[src^="https://account.megaeth.com"]')).toHaveCount(0);
  });
}

test("a public quote expires in place without prompting anyone to pay", async ({ page }) => {
  await page.clock.install();
  const { visit, calls } = checkout();
  await visit(page, "guest", payment);
  await expect(button(card(page), "Sign in to pay")).toBeVisible();
  await page.clock.fastForward(130_000);
  await expect(page.getByText(/expired/i)).toBeVisible();
  await expect(button(card(page), "Sign in to pay")).toHaveCount(0);
  expect([...calls].sort()).toEqual([readPayer("guest"), "guest GET /api/public/live-payment/" + handle]);
});

test("a payer can see the fee and approve on a phone without a covered button", async ({ page }) => {
  const { visit } = checkout();
  const { sends } = await wallet(page);
  await page.setViewportSize({width: 375, height: 812});
  await visit(page, "payer", payment);
  await button(page, "Pay").click();
  await expect(page.getByText(/0\.0001 xDAI/)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect(card(page).getByText(price, { exact: true })).toBeInViewport({ ratio: 1 });
  const approve = button(page, "Approve " + price);
  await expect(approve).toBeVisible();
  expect(await approve.evaluate(el => {
    const r = el.getBoundingClientRect();
    return [r.top + 2, r.bottom - 2].every(y => el.contains(document.elementFromPoint(r.left + r.width / 2, y)));
  })).toBe(true);
  // On a computer the same offer is a dialog that shows all of it at once.
  await page.setViewportSize({width: 1280, height: 800});
  const dialog = page.getByRole("dialog", { name: "Pay" });
  await expect(dialog.getByText(price, { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(button(page, "Approve " + price)).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  expect(sends()).toEqual([]);
});

test("another account is named before Pay is offered, and switching back offers it", async ({page}) => {
  const {visit} = checkout();
  const {calls, chain, sends} = await wallet(page);
  chain.account = owner;
  await visit(page, "payer", payment);
  await expect(page.getByText("Wrong account")).toBeVisible();
  await expect(page.getByText("Switch to the one you signed in with.")).toBeVisible();
  await expectNothingToPay(page);
  chain.account = payer;
  await button(page, "Check again").click();
  await expect(button(page, "Pay")).toBeEnabled();
  expect(new Set(calls.map(call => call.method))).toEqual(new Set(["eth_accounts", "eth_chainId"]));
  expect(sends()).toEqual([]);
});

const walletSignature = "0x" + "ab".repeat(65);
async function wallet(page: Page, buy = () => Promise.resolve(purchase)) {
  const calls: {method: string; params?: Record<string, string>[]}[] = [];
  let approved = false, allowed = false;
  // Transactions stay unmined while this is false.
  const chain = { mined: true, account: payer };
  await page.exposeFunction("simulateWallet", (req: typeof calls[number]) => {
    calls.push(req);
    allowed ||= approved && chain.mined;
    const tx = req.params?.[0];
    switch (req.method) {
      case "eth_requestAccounts": case "eth_accounts": return [chain.account];
      case "eth_chainId": return "0x64";
      case "personal_sign": return walletSignature;
      case "eth_getCode": return "0x";
      case "eth_getTransactionCount": return "0x1";
      case "eth_call": return tx?.data?.startsWith("0xc81e25ab") ? "0x" + word(0n).repeat(6) : "0x" + word(allowed || tx?.data?.startsWith("0x70a08231") ? total : 0n);
      case "eth_estimateGas": return "0xc350";
      case "eth_gasPrice": return "0x77359400";
      case "eth_getBalance": return "0x1000000000000000";
      case "eth_getTransactionReceipt": {
        const hash: unknown = req.params?.[0];
        if (hash === approval ? !allowed : !chain.mined || hash !== purchase) return null;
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
  return { calls, chain, sends: () => calls.filter(c => c.method === "eth_sendTransaction").map(c => c.params?.[0]) };
}

test("the payer sees each fee, chooses twice, sends the exact calls and cannot spend again after reload", async ({page}) => {
  test.setTimeout(90_000);
  const {state, visit} = checkout();
  const {calls,chain,sends} = await wallet(page);
  chain.mined = false;
  // What the service answers while the page looks by itself.
  let service: "down" | "waiting" | "up" = "waiting";
  await page.setViewportSize({width: 375, height: 812});
  await visit(page, "payer", payment);
  await page.route(origin + "/api/live/payment-confirmation/" + handle, route =>
    service === "down" ? route.fulfill({status: 503, json: {}})
      : service === "waiting" ? route.fulfill({json: {handle, chainId: 100, phase: "waiting"}})
        : route.fallback());
  await expect(button(page, "Pay")).toBeEnabled();
  // Storage paid for too early ends too soon, so this is read before paying.
  const early = card(page).getByText("About four days", {exact: true});
  await expect(card(page).getByText("Start within", {exact: true})).toBeVisible();
  await expect(early).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Who is connected was read, and nobody was asked.
  expect(calls.map(call => call.method)).toEqual(["eth_accounts", "eth_chainId"]);
  await button(page, "Pay").click();
  await expect(card(page).getByText("1 of 2")).toBeVisible();
  await expect(card(page).getByText("About 0.0001 xDAI")).toBeVisible();
  await expect(early).toBeInViewport();
  expect(sends()).toEqual([]);
  await button(page, "Approve " + price).click();
  await expect(page.getByText("Waiting for it to confirm.")).toBeVisible();
  await expect(details(page)).toHaveAttribute("href","https://gnosisscan.io/tx/" + approval);
  const common = {chainId: "0x64", from: payer, value: "0x0"};
  expect(sends()).toEqual([{...common, to: token, data: review.approval}]);
  await expectNothingToPay(page);
  // The approval confirms without a press. Paying stays a separate choice.
  chain.mined = true;
  await expect(button(page, "Pay " + price)).toBeVisible({timeout: 15_000});
  await expect(card(page).getByText("2 of 2")).toBeVisible();
  await expect(early).toBeInViewport();
  expect(sends()).toHaveLength(1);
  chain.mined = false;
  service = "down";
  await button(page, "Pay " + price).click();
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  expect(sends()).toEqual([{...common, to: token, data: review.approval}, {...common, to: postage, data: review.purchase}]);
  await expect(page.getByText(checking)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expectNothingToPay(page);
  service = "waiting";
  await page.waitForResponse(/payment-confirmation/, {timeout: 15_000});
  await expect(page.getByText(checking)).toBeVisible();
  await expectNothingToPay(page);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  state.expired = true;
  service = "up";
  await expect(page.getByText("This price expired")).toBeVisible({timeout: 15_000});
  await expect(button(page, "Check again")).toBeEnabled();
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  await expectNothingToPay(page);
  state.expired = false;
  service = "down";
  chain.mined = true;
  const connected = () => calls.filter(call => call.method === "eth_requestAccounts").length;
  const before = connected();
  await page.reload();
  await expect(page.getByText(checking)).toBeVisible();
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  await expectNothingToPay(page);
  state.ready = true;
  service = "up";
  await expect(page.getByText("The host can go live now.")).toBeVisible({timeout: 15_000});
  await expect(button(page, "Go live")).toHaveCount(0);
  expect(connected()).toBe(before);
  expect(sends()).toHaveLength(2);
});

test("a failed check of the order prevents dispatch until a fresh check", async ({page}) => {
  test.setTimeout(60_000);
  const {visit} = checkout();
  let finishBuy!: (hash: string) => void;
  const walletPrompt = new Promise<string>(resolve => { finishBuy = resolve; });
  const {sends} = await wallet(page, () => walletPrompt);
  await visit(page, "payer", payment);
  await button(page, "Pay").click();
  for (const action of ["Approve " + price, "Pay " + price]) {
    // After the approval the next step is offered by itself.
    await expect(button(page, action)).toBeVisible({timeout: 15_000});
    const before = sends();
    await page.route(origin + "/api/live/payment-review/" + handle,
      route => route.fulfill({status: 503, json: {}}), {times: 1});
    await button(page, action).click();
    await expect(page.getByRole("alert")).toContainText(couldNotCheck);
    expect(sends()).toEqual(before);
    await expect(button(page, action)).toHaveCount(0);

    await button(page, "Check again").click();
    await button(page, action).click();
    await expect.poll(() => sends().length).toBe(before.length + 1);
  }
  await expect(page.getByText("Confirm in your wallet")).toBeVisible();
  await expectNothingToPay(page);
  finishBuy(purchase);
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  await expectNothingToPay(page);
  expect(sends()).toHaveLength(2);
});

test("an open wallet request keeps the dialog, and a declined payment can be made after a reload", async ({page}) => {
  const {visit} = checkout();
  let decline!: () => void;
  const held = new Promise<string>((_, reject) => { decline = () => reject(new Error("declined")); });
  held.catch(() => {});
  let asked = 0;
  const {sends} = await wallet(page, () => asked++ ? Promise.resolve(purchase) : held);
  await visit(page, "payer", payment);
  await button(page, "Pay").click();
  await button(page, "Approve " + price).click();
  await button(page, "Pay " + price).click();
  await expect.poll(() => sends().length).toBe(2);
  const waiting = page.getByText("Confirm in your wallet");
  await expect(waiting).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await expect(button(page, "Close")).toBeDisabled();
  await expect(waiting).toBeVisible();
  expect(page.url()).toBe(payment);
  // The page goes away all the same, and the payer declines afterwards.
  await page.reload();
  decline();
  await expect(page.getByText("Couldn’t find your payment")).toBeVisible();
  await expectNothingToPay(page);
  await button(page, "Check again").click();
  await button(page, "Pay").click();
  await button(page, "Pay " + price).click();
  await expect(details(page)).toHaveAttribute("href", purchaseUrl);
  await expectNothingToPay(page);
  expect(sends()).toHaveLength(3);
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
});

test("a reload while the wallet asks keeps the warning without inventing a receipt", async ({page}) => {
  const {visit} = checkout();
  let finish!: (value: string) => void;
  const held = new Promise<string>(resolve => { finish = resolve; });
  const {sends} = await wallet(page, () => held);
  await visit(page, "payer", payment);
  await button(page, "Pay").click();
  await button(page, "Approve " + price).click();
  await button(page, "Pay " + price).click();
  await expect.poll(() => sends().length).toBe(2);
  await page.route(origin + "/api/live/payment-confirmation/" + handle,
    route => route.fulfill({status: 503, json: {}}));
  await page.reload();
  try {
    await expect(page.getByText("Couldn’t find your payment")).toBeVisible();
    await expectNothingToPay(page);
    await expect(details(page)).toHaveCount(0);
  } finally { finish(purchase); }
  expect(sends()).toHaveLength(2);
});

test("a private expiry withdraws the offer even when the public page is still open", async ({page}) => {
  const {state, visit} = checkout();
  const {sends} = await wallet(page);
  await visit(page, "payer", payment);
  await button(page, "Pay").click();
  await expect(button(page, "Approve " + price)).toBeVisible();
  state.expired = true;
  await expect(page.getByText(/price expired/)).toBeVisible({timeout: 15_000});
  await expectNothingToPay(page);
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
    await expect(page.getByRole("alert")).toContainText(
      role === "payer" ? "Couldn’t check this payment" : "Couldn’t find this payment");
    await expectNothingToPay(page);
    for (const secret of [owner, order, review.approval, review.purchase])
      await expect(page.locator("body")).not.toContainText(secret);
    // Without an order that can be trusted the wallet is not read or asked.
    expect(calls).toEqual([]);
  });
}

test("a pending purchase stays visible across failed checks, a disappearance and replacement", async ({page}) => {
  test.setTimeout(75_000);
  const {visit, state} = checkout();
  await visit(page, "payer", payment);
  const again = button(page, "Check again");
  const link = details(page);
  const pending = "0x" + "8".repeat(64);
  let service: number | "timeout" | "malformed" | "seen" | "gone" | "up" = 503;
  await page.route(origin + "/api/live/payment-confirmation/" + handle, route =>
    service === "up" ? route.fallback()
      : service === "timeout" ? route.abort("timedout")
        : service === "malformed" ? route.fulfill({body: "invalid"})
          : typeof service === "number" ? route.fulfill({status: service, json: {}})
            : route.fulfill({json: service === "gone" ? {handle, chainId: 100, phase: "waiting"}
              : {handle, chainId: 100, phase: "confirming", tx: pending, validUntilMs: Date.now() + 60_000}}));
  // No wallet in this browser. The service is still asked before anything else.
  await button(page, "Connect wallet").click();
  await expect(page.getByRole("alert")).toContainText(couldNotCheck);
  await expectNothingToPay(page);
  service = "seen";
  await again.click();
  await expect(page.getByText(checking)).toBeVisible();
  await expectNothingToPay(page);
  service = "gone";
  const gone = page.getByText("Couldn’t find your payment");
  await expect(gone).toBeVisible({timeout: 15_000});
  await expect(again).toBeEnabled();
  await expectNothingToPay(page);
  // A refusal only a person can settle is shown at once.
  for (const refusal of [401, 403, 404]) {
    service = refusal;
    await comeBack(page);
    await expect(page.getByRole("alert")).toContainText(refusal === 404 ? "Couldn’t find this payment" : "Sign in again");
    await expect(button(card(page), refusal === 404 ? "Check again" : "Sign in")).toBeEnabled();
    await expect(link).toHaveAttribute("href", "https://gnosisscan.io/tx/" + pending);
    await expectNothingToPay(page);
    service = "gone";
    await comeBack(page);
    await expect(gone).toBeVisible();
  }
  // Any other failed read is no answer: the page keeps what it knew and asks on.
  for (const failure of [503, "timeout", "malformed"] as const) {
    service = failure;
    const asked = page.waitForRequest(/payment-confirmation/, {timeout: 15_000});
    await again.click();
    await asked;
    await expect(gone).toBeVisible();
    await expect(link).toHaveAttribute("href", "https://gnosisscan.io/tx/" + pending);
    await expectNothingToPay(page);
  }
  state.paid = true;
  service = "up";
  await comeBack(page);
  await expect(page.getByText("Getting storage ready")).toBeVisible({timeout: 15_000});
  await expect(link).toHaveAttribute("href", purchaseUrl);
  await expectNothingToPay(page);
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
  await button(page, "Continue to payment").click();
  await expect(button(page, "Copy link")).toBeVisible();
  state.reserved = true;
  await comeBack(page);
  await expectPaymentLink(page);
  await page.reload();
  await expect(page.getByText(/This browser may not stream/)).toBeVisible();
  expect(state.camera).toBe(0);
  state.ready = true;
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
  await expect(page.getByText("You can go live now.")).toBeVisible();
});

test("after a takeover the old camera closes without ending the new host’s stream", async ({page}) => {
  const {visit, calls, state} = checkout();
  await visit(page, "host", origin);
  await button(page, "Post").click();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Continue to payment").click();
  await expect(button(page, "Copy link")).toBeVisible();
  state.reserved = true;
  await comeBack(page);
  state.ready = true;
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
  await button(page, "Continue to payment").click();
  await expect(button(page, "Copy link")).toBeVisible();
  state.reserved = true;
  await comeBack(page);
  state.ready = true;
  await button(page, "Open camera").click();
  await button(page, "Go live").click();
  await expect(page.getByRole("alert")).toContainText("Reload this page");
  await expect(button(page, "Go live")).toHaveCount(0);
  expect(store.broadcasts.size).toBe(0);
  await page.reload();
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
  await button(page, "Continue to payment").click();
  await expect(button(page, "Copy link")).toBeVisible();
  state.reserved = true;
  await comeBack(page);
  state.ready = true;
  await button(page, "Open camera").click();
  expect(blockedDuringSetup).toBe(0);
  await page.unroute(/\/live-capture-[^/]+\.js$/, blockCapture);
  await button(page, "Go live").click();
  await expect.poll(() => store.broadcasts.size).toBe(1);
  await expect(page.getByText("You are live", { exact: true })).toBeVisible();
  expect(store.setups.size).toBe(1);
});

/** The host's MOSS account. No browser wallet holds this address. */
const moss = "0x" + "9".repeat(40);

test("a MOSS host invites, and an ordinary wallet in the same browser signs in, reserves and pays while the host stays signed in", async ({page, context}) => {
  test.setTimeout(90_000);
  const { visit, state, calls: asked } = checkout();
  await visit(page, "host", "about:blank");
  let hostCsrf = "";
  const hostSession = (route: Route) => route.fulfill({ json: {
    authenticated: true, authorId: "0x" + "1".repeat(64), mossAddress: moss, csrf: hostCsrf = "fixture-csrf",
    creator: null, pendingConnection: null, publisher: false, liveHost: true, livePaid: true,
    danceBootstrap: false, publicResults: "unavailable",
  } });
  await page.route(origin + "/api/session", hostSession);
  await page.goto(origin);
  await button(page, "Post").click();
  await page.getByLabel("Live title").fill("Evening session");
  await button(page, "Continue to payment").click();
  await expectInvitation(page);
  // Reserving here would bind the order to an address that cannot pay.
  await expect(button(page, "Reserve for myself")).toHaveCount(0);

  // The same person, in a second tab of the same browser, with another wallet.
  const tab = await context.newPage();
  const { calls, sends } = await wallet(tab);
  await visit(tab, "guest", "about:blank");
  await tab.route(origin + "/api/session", hostSession);
  const member: string[] = [];
  tab.on("request", req => { if (/\/api\/(?:auth|logout)/.test(req.url())) member.push(req.url()); });
  await tab.goto(invitation);
  // The host's own session is not taken for the payer's.
  await expect(button(tab, "Reserve")).toHaveCount(0);
  await button(card(tab), "Sign in").click();
  await expect(card(tab).getByText("0x2222…2222")).toBeVisible();
  // What is paid for is named before anything is reserved.
  await expect(card(tab).getByText("Evening session", { exact: true })).toBeVisible();
  expect(calls.filter(call => call.method === "personal_sign")).toHaveLength(1);
  await button(tab, "Use another wallet").click();
  await expect(card(tab).getByText("Switch to it in your wallet, then sign in.")).toBeVisible();
  await button(card(tab), "Sign in").click();
  await button(tab, "Reserve").click();
  // One link: the price follows by itself, with the same sign-in, and nothing is asked of the wallet for it.
  const named = card(tab).getByText("Evening session", { exact: true });
  await expect(card(tab).getByText("Price held until")).toBeVisible();
  await expect(named).toBeVisible();
  expect(tab.url()).toBe(payment);
  expect(calls.filter(call => call.method === "personal_sign")).toHaveLength(2);
  expect(sends()).toEqual([]);

  await comeBack(page);
  await expectPaymentLink(page);
  await expectNothingToPay(page);
  await expect(page.getByText(/Wrong account|Connect a wallet/)).toHaveCount(0);

  await button(tab, "Pay").click();
  await expect(card(tab).getByText("1 of 2")).toBeVisible();
  await expect(named).toBeVisible();
  await button(tab, "Approve " + price).click();
  await expect(card(tab).getByText("2 of 2")).toBeVisible({ timeout: 15_000 });
  await expect(named).toBeVisible();
  await button(tab, "Pay " + price).click({ timeout: 15_000 });
  await expect(details(tab)).toHaveAttribute("href", purchaseUrl);
  expect(sends().map(tx => (tx as unknown as { from: string }).from)).toEqual([payer, payer]);
  // The payer leaves and opens the one link again: the payment, and nothing more to reserve or pay.
  await tab.goto("about:blank");
  await tab.goto(invitation);
  // The browser's sign-in went on to the payment, so the link asks for one and speaks of nothing else.
  await expect(card(tab).getByText("Sign in to open this link")).toBeVisible();
  await expect(card(tab).getByText(/reserve/i)).toHaveCount(0);
  await button(card(tab), "Sign in").click();
  await expect(details(tab)).toHaveAttribute("href", purchaseUrl);
  await expect(button(tab, "Reserve")).toHaveCount(0);
  await expectNothingToPay(tab);
  expect(sends()).toHaveLength(2);
  await expect(tab.locator('iframe[src^="https://account.megaeth.com"]')).toHaveCount(0);
  expect(member).toEqual([]);

  state.ready = true;
  await expect(page.getByText("You can go live now.")).toBeVisible({timeout: 15_000});
  await expect(button(page, "Open camera")).toBeVisible();
  expect(hostCsrf).toBe("fixture-csrf");
  // The host's page reserves nothing and asks for no order to sign.
  expect(asked.filter(call => call.startsWith("host") && /\/(?:reserve|payment-review)\//.test(call))).toEqual([]);
});

test("a payer without a wallet, and one who declines, are told so in English and Arabic", async ({page}) => {
  const { visit } = checkout();
  await visit(page, "guest", origin + "/?lang=ar#/live-payment/" + handle);
  await button(card(page), "Sign in to pay").click();
  await expect(card(page).getByText("لا توجد محفظة هنا")).toBeVisible();
  await expect(card(page)).toHaveAttribute("dir", "rtl");
  await page.addInitScript(() => Object.defineProperty(window, "ethereum", { value: {
    request: () => Promise.reject(Object.assign(new Error("declined"), { code: 4001 })),
  } }));
  await page.goto("about:blank");
  await page.goto(payment);
  await button(card(page), "Sign in to pay").click();
  await expect(card(page).getByText("Not signed in")).toBeVisible();
  await expectNothingToPay(page);
  await expect(button(card(page), "Try again")).toBeEnabled();
});
