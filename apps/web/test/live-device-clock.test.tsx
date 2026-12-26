// Paid Live and replay timing with a wrong device clock:
// - monotonic elapsed checks never compare server times against Date.now();
// - old and new server answers both work;
// - before payment, >30 s clock skew warns in EN/AR and waits without extra
//   requests until fixed, and never offers a second payment.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { LIVE_MIN_SESSION_MS } from "../../../packages/community/live.ts";
import { liveCheckout } from "../src/live/live-checkout.ts";
import { LiveBroadcastMount } from "../src/live/live-broadcast-mount.tsx";
import { LiveOrder, LivePaymentPage } from "../src/live/live-payment-status.tsx";
import { LiveWatchPage } from "../src/media/live-watch.tsx";

const community = "0x" + "c".repeat(64);
const purchase = "0x" + "6".repeat(64);
const payer = "0x" + "2".repeat(40);
const owner = "0x" + "e1".repeat(20);
const orderId = "0x" + "e2".repeat(32);
const handle = "7".repeat(64);
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const total = 60_744_323_762_749_440n;
const perChunk = total >> 21n;
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const reviewTerms = {
  community,
  payer,
  owner,
  order: orderId,
  token,
  perChunk: String(perChunk),
  total: String(total),
  depth: 21,
  bucketDepth: 16,
  immutable: true,
  approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
  purchase:
    "0x5239af71" +
    word(BigInt(owner)) +
    word(perChunk) +
    word(21n) +
    word(16n) +
    orderId.slice(2) +
    word(1n),
};

let dispose: (() => void) | undefined;
const realPerformanceNow = performance.now.bind(performance);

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  await vi.advanceTimersByTimeAsync(0);
  flush();
}

function mount(view: () => JSX.Element) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view, host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  return {
    host,
    button,
    text: () => host.textContent ?? "",
    async see(check: () => unknown, label: string) {
      const limit = realPerformanceNow() + 2_000;
      while (!check() && realPerformanceNow() < limit) await advance(0);
      expect(check(), label).toBeTruthy();
    },
  };
}

test.each(["new-server", "old-server"] as const)(
  "a paid Live opens the camera and goes live on a device whose clock is one day fast (%s)",
  async (serverKind) => {
    const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
    // Device clock is 1 day ahead of the server.
    vi.useFakeTimers({
      now: serverStart + 86_400_000,
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const monoStart = performance.now();
    const serverNow = () => serverStart + Math.round(performance.now() - monoStart);
    const json = (body: unknown) =>
      Response.json(body, { headers: { date: new Date(serverNow()).toUTCString() } });
    const setup = {
      schema: "pirate.community-live/1",
      id: "11111111-1111-4111-8111-111111111111",
      communityId: community,
      accountId: "acct-1",
      title: "Clock test live",
      replayHours: 72,
      createdAtMs: serverStart - 10_000,
      updatedAtMs: serverStart - 10_000,
    };
    const stream = { getTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => stream) },
    });
    let sawDurationsHeader = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), location.origin).pathname;
        const now = serverNow();
        if (path === "/api/live/active") return json({ active: null });
        if (path === "/api/live/reserved-setup") return json({ setupId: setup.id });
        if (path === "/api/live/setup/" + setup.id) return json({ setup });
        if (path === "/api/live/setup/" + setup.id + "/payment-link")
          return json({ sponsorUrl: "/api/public/live-payment/" + handle });
        if (path === "/api/public/live-payment/" + handle)
          return json({
            funding: {
              method: "contract",
              network: "Gnosis",
              community,
              amountDisplay: "6.0744323762749440 xBZZ",
              contractAddress: postage,
              expiresAtMs: serverStart + 600_000,
              ...(serverKind === "new-server"
                ? { expiresInMs: Math.max(0, serverStart + 600_000 - now) }
                : {}),
              phase: "preparing",
              transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchase }],
            },
          });
        if (path === "/api/live/payment-confirmation/" + handle) {
          if (new Headers(init?.headers).get("x-live-durations") === "1")
            sawDurationsHeader = true;
          return json({
            handle,
            chainId: 100,
            phase: "ready",
            tx: purchase,
            validUntilMs: now + 58_000,
            ...(serverKind === "new-server" ? { validForMs: 58_000 } : {}),
          });
        }
        throw new Error("unexpected request " + path);
      }),
    );

    const page = mount(() => (
      <LiveBroadcastMount
        csrf={() => "fixture-csrf"}
        host={{
          mossAddress: payer,
          livePaid: true,
          expiresAt: serverStart + LIVE_MIN_SESSION_MS + 3_600_000,
          ...(serverKind === "new-server"
            ? { expiresInMs: LIVE_MIN_SESSION_MS + 3_600_000 }
            : {}),
        }}
        signIn={() => {
          throw new Error("must not ask to sign in when session is still valid on server");
        }}
        onClose={() => {}}
      />
    ));

    await page.see(() => page.button("Open camera"), "Open camera button appears");
    expect(sawDurationsHeader).toBe(true);
    expect(page.text()).not.toContain("Sign in again");
    expect(page.text()).not.toContain("Set your device clock");
    // Wait 50 s monotonically: still valid, then opens camera without tripping stale check.
    await advance(50_000);
    expect(page.button("Open camera")).toBeDefined();
    page.button("Open camera")!.click();
    await page.see(() => page.button("Go live"), "camera opens and offers Go live");
  },
);

test.each([
  ["/", "Set your device clock to the right time before paying.", false],
  ["/?lang=ar", "اضبط ساعة جهازك على الوقت الصحيح قبل الدفع.", true],
] as const)(
  "before payment, a clock more than 30 s off warns (%s) and waits until right with no extra requests",
  async (url, expectedNotice, arabic) => {
    history.replaceState(null, "", url);
    const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
    // Start 45 s fast.
    vi.useFakeTimers({
      now: serverStart + 45_000,
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const monoStart = performance.now();
    const serverNow = () => serverStart + Math.round(performance.now() - monoStart);
    const json = (body: unknown) =>
      Response.json(body, { headers: { date: new Date(serverNow()).toUTCString() } });
    const calls: string[] = [];
    const walletCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input), location.origin).pathname;
        calls.push(path);
        const now = serverNow();
        const expiresAtMs = serverStart + 600_000;
        if (path === "/api/public/live-payment/" + handle)
          return json({
            funding: {
              method: "contract",
              network: "Gnosis",
              community,
              amountDisplay: "6.0744323762749440 xBZZ",
              contractAddress: postage,
              expiresAtMs,
              expiresInMs: Math.max(0, expiresAtMs - now),
              phase: "review",
              transactions: [],
            },
          });
        if (path === "/api/live/payment-review/" + handle)
          return json({
            handle,
            chainId: 100,
            funding: {
              method: "contract",
              network: "Gnosis",
              community,
              amountDisplay: "6.0744323762749440 xBZZ",
              contractAddress: postage,
              expiresAtMs,
              expiresInMs: Math.max(0, expiresAtMs - now),
              phase: "review",
              transactions: [],
              review: reviewTerms,
            },
          });
        if (path === "/api/live/payment-confirmation/" + handle)
          return json({ handle, chainId: 100, phase: "waiting" });
        throw new Error("unexpected request " + path);
      }),
    );
    vi.stubGlobal("ethereum", {
      on() {},
      removeListener() {},
      async request({ method }: { method: string }) {
        walletCalls.push(method);
        if (method === "eth_accounts") return [payer];
        if (method === "eth_chainId") return "0x64";
        throw new Error("wallet must not be asked to transact: " + method);
      },
    });

    const lifetime = new AbortController();
    const current = () => "fixture-csrf";
    const client = liveCheckout(current, lifetime.signal, true);
    const page = mount(() => (
      <LiveOrder
        handle={handle}
        community={community}
        client={client}
        payer={payer}
        current={current}
        leave={() => {}}
      />
    ));

    await page.see(() => page.text().includes(expectedNotice), "clock warning shown");
    if (arabic) {
      expect(page.host.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain(
        expectedNotice,
      );
    }
    expect(page.button("Pay")?.disabled).toBe(true);
    page.button("Pay")?.click();
    await advance(0);
    expect(walletCalls.includes("eth_sendTransaction")).toBe(false);

    // While the clock stays 45 s fast, the warning and disabled button stay put.
    await advance(10_000);
    expect(page.text()).toContain(expectedNotice);
    expect(page.button("Pay")?.disabled).toBe(true);

    // Fix the device clock locally; within 1 s, Pay unlocks with zero extra HTTP requests.
    const callsBeforeFix = calls.length;
    vi.setSystemTime(serverNow());
    await advance(1_000);
    expect(calls.length).toBe(callsBeforeFix);
    expect(page.text()).not.toContain(expectedNotice);
    expect(page.button("Pay")?.disabled).toBe(false);
    lifetime.abort();
  },
);

test("a ten-minute phone sleep with a right clock never warns or blocks on the invitation or signed-out payment page", async () => {
  const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
  vi.useFakeTimers({
    now: serverStart,
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  const calls: string[] = [];
  let reserveCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), location.origin).pathname;
      calls.push(path);
      const headers = { date: new Date(serverStart).toUTCString() };
      if (path === "/api/live/payer/live-invite/" + handle + "/continue") {
        return reserveCalls === 0
          ? Response.json({ error: "not_found" }, { status: 404, headers })
          : Response.json({ error: "unavailable" }, { status: 503, headers });
      }
      if (path === "/api/live/setup/reserve/" + handle) {
        reserveCalls++;
        return Response.json({ reserved: true }, { headers });
      }
      if (path === "/api/public/live-payment/" + handle) {
        return Response.json(
          {
            funding: {
              method: "contract",
              network: "Gnosis",
              community,
              amountDisplay: "6.0744323762749440 xBZZ",
              contractAddress: postage,
              expiresAtMs: serverStart + 1_800_000,
              expiresInMs: 1_800_000,
              phase: "review",
              transactions: [],
            },
          },
          { headers },
        );
      }
      throw new Error("unexpected request " + path);
    }),
  );

  // 1. Invitation screen with a right clock, followed by a 10-minute OS sleep
  //    (Date.now() advances 10 min while performance.now() pauses).
  location.hash = "#/live-invite/" + handle;
  const invitePage = mount(() => (
    <LivePaymentPage
      route={location.hash}
      community={community}
      session={{ mossAddress: payer, csrf: "fixture-csrf" }}
      signIn={() => {}}
      leave={() => {}}
    />
  ));
  await invitePage.see(() => invitePage.button("Reserve"), "Reserve button appears");
  expect(invitePage.button("Reserve")?.disabled).toBe(false);
  expect(invitePage.text()).not.toContain("Set your device clock");

  const callsBeforeInviteSleep = calls.length;
  vi.setSystemTime(Date.now() + 10 * 60_000);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  await advance(1_000);
  expect(calls.length).toBe(callsBeforeInviteSleep);
  expect(invitePage.text()).not.toContain("Set your device clock");
  expect(invitePage.button("Reserve")?.disabled).toBe(false);
  invitePage.button("Reserve")!.click();
  await invitePage.see(() => reserveCalls === 1, "Reserve still sends after sleep");

  unmount();

  // 2. Signed-out payment page: right clock + 10-minute sleep, and wrong clock at arrival.
  //    "Sign in to pay" is never warned or blocked by the clock.
  vi.setSystemTime(serverStart);
  const signIn = vi.fn();
  location.hash = "#/live-payment/" + handle;
  const signedOutPage = mount(() => (
    <LivePaymentPage
      route={location.hash}
      community={community}
      session={null}
      signIn={signIn}
      leave={() => {}}
    />
  ));
  await signedOutPage.see(() => signedOutPage.button("Sign in to pay"), "Sign in to pay appears");
  expect(signedOutPage.button("Sign in to pay")?.disabled).toBe(false);
  expect(signedOutPage.text()).not.toContain("Set your device clock");

  const callsBeforeSignedOutSleep = calls.length;
  vi.setSystemTime(Date.now() + 10 * 60_000);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  await advance(1_000);
  expect(calls.length).toBe(callsBeforeSignedOutSleep);
  expect(signedOutPage.text()).not.toContain("Set your device clock");
  expect(signedOutPage.button("Sign in to pay")?.disabled).toBe(false);
  signedOutPage.button("Sign in to pay")!.click();
  expect(signIn).toHaveBeenCalledTimes(1);

  unmount();

  vi.setSystemTime(serverStart + 45_000);
  const wrongClockSignedOut = mount(() => (
    <LivePaymentPage
      route={location.hash}
      community={community}
      session={null}
      signIn={signIn}
      leave={() => {}}
    />
  ));
  await wrongClockSignedOut.see(() => wrongClockSignedOut.button("Sign in to pay"), "Sign in to pay on wrong clock");
  expect(wrongClockSignedOut.text()).not.toContain("Set your device clock");
  expect(wrongClockSignedOut.button("Sign in to pay")?.disabled).toBe(false);
  wrongClockSignedOut.button("Sign in to pay")!.click();
  expect(signIn).toHaveBeenCalledTimes(2);
});

test("wrong clock disables non-sent retry buttons with a warning and still allows checking a sent payment", async () => {
  const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
  vi.useFakeTimers({
    now: serverStart + 45_000,
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  const monoStart = performance.now();
  const serverNow = () => serverStart + Math.round(performance.now() - monoStart);
  const json = (body: unknown, status = 200, includeDate = true) =>
    Response.json(body, {
      status,
      ...(includeDate ? { headers: { date: new Date(serverNow()).toUTCString() } } : {}),
    });
  const calls: string[] = [];
  let reserveCalls = 0;
  let confirmCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), location.origin).pathname;
      calls.push(path);
      const now = serverNow();
      const expiresAtMs = serverStart + 600_000;
      if (path === "/api/live/payer/live-invite/" + handle + "/continue")
        return json({ error: "not_found" }, 404, false);
      if (path === "/api/live/setup/reserve/" + handle) {
        reserveCalls++;
        return json({ error: "live_payment_on_its_way", untilMs: serverStart + 600_000 }, 409, true);
      }
      if (path === "/api/public/live-payment/" + handle)
        return json({
          funding: {
            method: "contract",
            network: "Gnosis",
            community,
            amountDisplay: "6.0744323762749440 xBZZ",
            contractAddress: postage,
            expiresAtMs,
            expiresInMs: Math.max(0, expiresAtMs - now),
            phase: "review",
            transactions: [],
          },
        });
      if (path === "/api/live/payment-review/" + handle)
        return json({
          handle,
          chainId: 100,
          funding: {
            method: "contract",
            network: "Gnosis",
            community,
            amountDisplay: "6.0744323762749440 xBZZ",
            contractAddress: postage,
            expiresAtMs,
            expiresInMs: Math.max(0, expiresAtMs - now),
            phase: "review",
            transactions: [],
            review: reviewTerms,
          },
        });
      if (path === "/api/live/payment-confirmation/" + handle) {
        confirmCalls++;
        return json({ handle, chainId: 100, phase: "waiting" });
      }
      throw new Error("unexpected request " + path);
    }),
  );

  // 1. LiveOrder problem state ("Connect wallet" when eth_accounts is empty): disabled + warning until clock fixed.
  vi.stubGlobal("ethereum", {
    on() {},
    removeListener() {},
    async request({ method }: { method: string }) {
      if (method === "eth_accounts") return [];
      throw new Error("unexpected wallet request " + method);
    },
  });
  const lifetime = new AbortController();
  const current = () => "fixture-csrf";
  const problemClient = liveCheckout(current, lifetime.signal, true);
  const problemPage = mount(() => (
    <LiveOrder
      handle={handle}
      community={community}
      client={problemClient}
      payer={payer}
      current={current}
      leave={() => {}}
    />
  ));
  await problemPage.see(() => problemPage.button("Connect wallet"), "Connect wallet button appears");
  expect(problemPage.text()).toContain("Set your device clock to the right time before paying.");
  expect(problemPage.button("Connect wallet")?.disabled).toBe(true);
  const callsBeforeProblemFix = calls.length;
  vi.setSystemTime(serverNow());
  await advance(1_000);
  expect(calls.length).toBe(callsBeforeProblemFix);
  expect(problemPage.text()).not.toContain("Set your device clock");
  expect(problemPage.button("Connect wallet")?.disabled).toBe(false);
  lifetime.abort();

  unmount();

  // 2. LivePaymentPage retryable state ("earlier"): disabled + warning while clock stays wrong, then unlocks on fix.
  vi.setSystemTime(serverNow() + 45_000);
  location.hash = "#/live-invite/" + handle;
  const inviteRetry = mount(() => (
    <LivePaymentPage
      route={location.hash}
      community={community}
      session={{ mossAddress: payer, csrf: "fixture-csrf" }}
      signIn={() => {}}
      leave={() => {}}
    />
  ));
  await inviteRetry.see(() => inviteRetry.button("Reserve"), "Reserve button appears before Date arrives");
  inviteRetry.button("Reserve")!.click();
  await inviteRetry.see(() => inviteRetry.text().includes("An earlier payment may still arrive"), "lands on earlier");
  expect(inviteRetry.text()).toContain("Set your device clock to the right time before paying.");
  expect(inviteRetry.button("Try again")?.disabled).toBe(true);
  await advance(5_000);
  expect(inviteRetry.button("Try again")?.disabled).toBe(true);

  const callsBeforeRetryFix = calls.length;
  vi.setSystemTime(serverNow());
  await advance(1_000);
  expect(calls.length).toBe(callsBeforeRetryFix);
  expect(inviteRetry.text()).not.toContain("Set your device clock");
  expect(inviteRetry.button("Try again")?.disabled).toBe(false);
  inviteRetry.button("Try again")!.click();
  await inviteRetry.see(() => reserveCalls === 2, "Try again retries reserve once clock is right");

  unmount();

  // 3. Sent-payment check ("Couldn't find your payment" from a corrupted record): always runs even on a wrong clock.
  vi.setSystemTime(serverNow() + 45_000);
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(orderId + ":" + payer)),
  );
  const slot =
    "pirate.live-payment.v1." + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(slot, "corrupted-record");
  const sentLifetime = new AbortController();
  const sentClient = liveCheckout(current, sentLifetime.signal, true);
  const sentPage = mount(() => (
    <LiveOrder
      handle={handle}
      community={community}
      client={sentClient}
      payer={payer}
      current={current}
      leave={() => {}}
    />
  ));
  await sentPage.see(() => sentPage.text().includes("Couldn’t find your payment"), "sent-check problem shown");
  expect(sentClient.clock.clockOff()).toBe(true);
  expect(sentPage.button("Check again")?.disabled).toBe(false);
  const confirmsBefore = confirmCalls;
  sentPage.button("Check again")!.click();
  await sentPage.see(() => confirmCalls > confirmsBefore, "Check again runs even while clock is off");
  sentLifetime.abort();
});

test("wrong clock never blocks Check again on an unread review, recovers a sent payment, and never opens the wallet otherwise", async () => {
  const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
  vi.useFakeTimers({
    now: serverStart + 45_000,
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  const monoStart = performance.now();
  const serverNow = () => serverStart + Math.round(performance.now() - monoStart);
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { date: new Date(serverNow()).toUTCString() } });
  let reviewFail = true;
  let reviewCalls = 0;
  let sentCalls = 0;
  let walletRequested = false;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), location.origin).pathname;
      const now = serverNow();
      const expiresAtMs = serverStart + 600_000;
      if (path === "/api/public/live-payment/" + handle)
        return json({
          funding: {
            method: "contract", network: "Gnosis", community, amountDisplay: "6.0744323762749440 xBZZ",
            contractAddress: postage, expiresAtMs, expiresInMs: Math.max(0, expiresAtMs - now),
            phase: "review", transactions: [],
          },
        });
      if (path === "/api/live/payment-review/" + handle) {
        reviewCalls++;
        if (reviewFail) return json({ error: "live_payment_unavailable" }, 503);
        return json({
          handle, chainId: 100,
          funding: {
            method: "contract", network: "Gnosis", community, amountDisplay: "6.0744323762749440 xBZZ",
            contractAddress: postage, expiresAtMs, expiresInMs: Math.max(0, expiresAtMs - now),
            phase: "review", transactions: [], review: reviewTerms,
          },
        });
      }
      if (path === "/api/live/payment-confirmation/" + handle)
        return json({ handle, chainId: 100, phase: "waiting" });
      if (path === "/api/live/payment-progress/" + handle + "/sent") {
        sentCalls++;
        return json({ recorded: true });
      }
      throw new Error("unexpected request " + path);
    }),
  );
  vi.stubGlobal("ethereum", {
    on() {},
    removeListener() {},
    async request({ method }: { method: string }) {
      if (method === "eth_accounts") return [payer];
      if (method === "eth_chainId") return "0x64";
      if (method === "eth_getCode") return "0x";
      if (method === "eth_getTransactionReceipt") return null;
      if (method === "eth_requestAccounts") {
        walletRequested = true;
        return [payer];
      }
      throw new Error("unexpected wallet request " + method);
    },
  });

  const current = () => "fixture-csrf";
  // Case 1: Nothing was sent; Check again still re-reads review without opening the wallet while clock stays wrong.
  const firstLifetime = new AbortController();
  const firstClient = liveCheckout(current, firstLifetime.signal, true);
  const firstPage = mount(() => (
    <LiveOrder handle={handle} community={community} client={firstClient} payer={payer} current={current} leave={() => {}} />
  ));
  await firstPage.see(() => firstPage.text().includes("Couldn’t check this payment"), "unread shown on 503");
  expect(firstClient.clock.clockOff()).toBe(true);
  expect(firstPage.button("Check again")?.disabled).toBe(false);
  reviewFail = false;
  const reviewsBefore = reviewCalls;
  firstPage.button("Check again")!.click();
  await firstPage.see(() => reviewCalls > reviewsBefore && firstPage.button("Pay")?.disabled === true,
    "returns to disabled Pay without opening wallet");
  expect(walletRequested).toBe(false);
  firstLifetime.abort();
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();

  // Case 2: A purchase was sent locally before reload; Check again recovers and reports /sent despite wrong clock.
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(orderId + ":" + payer)),
  );
  const slot =
    "pirate.live-payment.v1." + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(slot, "buy:" + purchase);
  reviewFail = true;
  const secondLifetime = new AbortController();
  const secondClient = liveCheckout(current, secondLifetime.signal, true);
  const secondPage = mount(() => (
    <LiveOrder handle={handle} community={community} client={secondClient} payer={payer} current={current} leave={() => {}} />
  ));
  await secondPage.see(() => secondPage.text().includes("Couldn’t check this payment"), "unread shown before recovery");
  expect(secondPage.button("Check again")?.disabled).toBe(false);
  reviewFail = false;
  secondPage.button("Check again")!.click();
  await secondPage.see(() => sentCalls === 1 && secondPage.text().includes("Checking your payment"),
    "recovers sent payment and reports /sent on wrong clock");
  secondLifetime.abort();
});

test("fixing a wrong clock never offers payment a second time after one was sent", async () => {
  const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
  vi.useFakeTimers({
    now: serverStart + 90_000,
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  const monoStart = performance.now();
  const serverNow = () => serverStart + Math.round(performance.now() - monoStart);
  const json = (body: unknown) =>
    Response.json(body, { headers: { date: new Date(serverNow()).toUTCString() } });
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(orderId + ":" + payer)),
  );
  const slot =
    "pirate.live-payment.v1." + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(slot, "buy:" + purchase);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), location.origin).pathname;
      const now = serverNow();
      const expiresAtMs = serverStart + 600_000;
      if (path === "/api/public/live-payment/" + handle)
        return json({
          funding: {
            method: "contract",
            network: "Gnosis",
            community,
            amountDisplay: "6.0744323762749440 xBZZ",
            contractAddress: postage,
            expiresAtMs,
            expiresInMs: Math.max(0, expiresAtMs - now),
            phase: "review",
            transactions: [],
          },
        });
      if (path === "/api/live/payment-review/" + handle)
        return json({
          handle,
          chainId: 100,
          funding: {
            method: "contract",
            network: "Gnosis",
            community,
            amountDisplay: "6.0744323762749440 xBZZ",
            contractAddress: postage,
            expiresAtMs,
            expiresInMs: Math.max(0, expiresAtMs - now),
            phase: "review",
            transactions: [],
            review: reviewTerms,
          },
        });
      if (path === "/api/live/payment-progress/" + handle + "/sent")
        return json({ recorded: true });
      if (path === "/api/live/payment-confirmation/" + handle)
        return json({ handle, chainId: 100, phase: "waiting", reported: "sent" });
      throw new Error("unexpected request " + path);
    }),
  );

  location.hash = "#/live-payment/" + handle;
  const page = mount(() => (
    <LivePaymentPage
      route={location.hash}
      community={community}
      session={{ mossAddress: payer, csrf: "fixture-csrf" }}
      signIn={() => {}}
      leave={() => {}}
    />
  ));

  await page.see(() => page.text().includes("Checking your payment"), "follows sent payment");
  expect(page.button("Pay")).toBeUndefined();
  expect(page.text()).not.toContain("Set your device clock");

  vi.setSystemTime(serverNow());
  await advance(1_500);
  expect(page.button("Pay")).toBeUndefined();
  expect(page.text()).toContain("Checking your payment");
});

test.each(["new-server", "old-server"] as const)(
  "replay expiry follows server remaining time regardless of a 1-day fast or slow viewer clock (%s)",
  async (serverKind) => {
    const serverStart = Date.UTC(2026, 11, 26, 12, 0, 0);
    const replayUntilMs = serverStart + 48 * 3_600_000;
    // Viewer clock starts 3 days ahead (past replayUntilMs on device Date.now()).
    vi.useFakeTimers({
      now: serverStart + 72 * 3_600_000,
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    let currentServerNow = serverStart;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input), location.origin).pathname;
        if (path.startsWith("/api/public/live/")) {
          const remaining = Math.max(0, replayUntilMs - currentServerNow);
          return Response.json(
            {
              broadcast: {
                schema: "pirate.community-live-broadcast/1",
                communityId: community,
                postId: "0x" + "1".repeat(64),
                slug: "clock-replay",
                postPath: "/posts/clock-replay/",
                title: "Clock replay",
                state: "ended",
                startedAtMs: serverStart - 24 * 3_600_000,
                endedAtMs: serverStart - 23 * 3_600_000,
                replayUntilMs,
                ...(serverKind === "new-server" ? { replayRemainingMs: remaining } : {}),
                playlistPath: "live.m3u8",
              },
            },
            { headers: { date: new Date(currentServerNow).toUTCString() } },
          );
        }
        return Response.json({ profiles: [] });
      }),
    );

    const page = mount(() => <LiveWatchPage postId={"0x" + "1".repeat(64)} />);
    await page.see(
      () => page.host.querySelector("[data-live-watch-state]")?.getAttribute("data-live-watch-state") === "ready",
      "replay stays ready even though device clock is 3 days ahead",
    );
    expect(page.text()).not.toContain("This replay has ended");

    // Now set viewer clock 1 day slow while the replay has genuinely ended on the server.
    vi.setSystemTime(serverStart - 86_400_000);
    currentServerNow = replayUntilMs + 1_000;
    await advance(2_000);
    await page.see(() => page.text().includes("This replay has ended"), "ended replay shows ended even on slow clock");
  },
);
