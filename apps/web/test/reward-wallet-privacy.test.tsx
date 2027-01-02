// Actual controller, page compositions and HTTP client; deferred native Response.json.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { toast, Toaster } from "../src/design-system.ts";
import { LiveRewardWallet } from "../src/live/rewards.tsx";
import { useRewardWalletController } from "../src/wallet/use-reward-wallet.ts";
const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
const token = "0x" + "33".repeat(20);
const address = "0x" + "11".repeat(20);
const wallet = (accountId = a) => ({
  schema: "pirate.learner-wallet/1",
  accountId,
  address,
  chainId: 6343,
  token,
  decimals: 18,
  balanceAtomic: "30000000000000000",
  operator: false,
  practiceOnly: true,
  drawings: [],
});
const credit = (account_id = a, credit_id = "credit_0001") => ({
  credit_id,
  account_id,
  offer_id: "offer_0001",
  chain_id: 6343,
  token_address: token,
  token_decimals: 18,
  amount_atomic: "30000000000000000",
  paid_atomic: "0",
  payment_id: null,
  claim: { status: "unclaimed", payout_status: "awaiting_payment" },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/wallet");
});
function http() {
  let deny = 0,
    bodyReads = 0,
    pollReads = 0,
    deferredPoll = false;
  let heldWallet: ReturnType<typeof deferred<unknown>> | undefined;
  let heldPage: ReturnType<typeof deferred<unknown>> | undefined;
  let pageOwner = a,
    pageRows = [credit()];
  const body = deferred<unknown>(),
    poll = deferred<unknown>();
  const original = {
    intent_id: "intent_0001",
    state: "pending",
    expires_at: Date.now() + 300000,
    launch_url: null,
  };
  const originalBytes = JSON.stringify(original);
  const requests: { path: string; method: string }[] = [];
  const readSignals: AbortSignal[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), location.origin).pathname;
      const method = init?.method ?? "GET";
      requests.push({ path, method });
      const headers = new Headers(init?.headers);
      expect(headers.get("x-csrf-token")).toBe("session-a");
      if (method === "GET") {
        expect(init?.signal).toBeDefined();
        readSignals.push(init!.signal!);
      }
      if (deny) {
        const response = new Response(null, { status: deny });
        response.json = () => {
          bodyReads++;
          return body.promise;
        };
        return response;
      }
      if (path === "/api/rewards/wallet") {
        if (heldWallet) {
          const response = new Response();
          response.json = () => heldWallet!.promise;
          return response;
        }
        return Response.json(wallet());
      }
      if (path === "/api/rewards/credits") {
        expect(headers.get("x-pirate-reward-owner")).toBe(a);
        if (heldPage) {
          const response = new Response();
          response.json = () => heldPage!.promise;
          return response;
        }
        return Response.json({
          object: "reward_credit_list",
          accountId: pageOwner,
          items: pageRows,
          next_cursor: null,
        });
      }
      if (path === "/api/rewards/claim-verification-intents")
        return Response.json(original);
      if (path === "/api/rewards/verification-intents/intent_0001/complete") {
        pollReads++;
        if (deferredPoll) {
          const response = new Response();
          response.json = () => poll.promise;
          return response;
        }
        return Response.json(original);
      }
      throw Error("Unexpected request: " + method + " " + path);
    }),
  );
  return {
    requests,
    readSignals,
    original,
    originalBytes,
    deny(status: number) {
      deny = status;
    },
    resume() {
      deny = 0;
    },
    reads: () => bodyReads,
    pollReads: () => pollReads,
    holdPoll() {
      deferredPoll = true;
    },
    releasePoll() {
      poll.resolve({ ...original, state: "verified" });
    },
    releaseErrorBody() {
      body.resolve({ error: "session_required" });
    },
    holdWallet() {
      heldWallet = deferred<unknown>();
    },
    releaseWallet() {
      heldWallet!.resolve(wallet());
    },
    holdPage() {
      heldPage = deferred<unknown>();
    },
    releasePage() {
      heldPage!.resolve({
        object: "reward_credit_list",
        accountId: a,
        items: [credit()],
        next_cursor: null,
      });
    },
    foreignRows() {
      pageRows = [credit(b, "credit_b002")];
    },
    foreignEnvelope() {
      pageOwner = b;
      pageRows = [credit(b, "credit_b002")];
    },
  };
}
function mount(page = false) {
  const host = document.createElement("div");
  document.body.append(host);
  let controller!: ReturnType<typeof useRewardWalletController>;
  const [session, setSession] = createSignal<string | null>("session-a");
  const csrf = () => session() ?? "";
  function Controller() {
    controller = useRewardWalletController({
      get csrf() {
        return csrf();
      },
      onExit() {},
    });
    return <output>{controller.view()?.balanceAtomic ?? "masked"}</output>;
  }
  const dispose = render(
    () =>
      page ? (
        <>
          <LiveRewardWallet csrf={csrf()} onExit={() => {}} />
          <Toaster />
        </>
      ) : (
        <Controller />
      ),
    host,
  );
  disposers.push(dispose);
  return {
    host,
    controller: () => controller,
    replace: () => setSession("session-b"),
    // Actual nullable test session; props retain their existing string CSRF contract.
    setSession,
    dispose,
  };
}
const waitReady = async (x: ReturnType<typeof mount>) => {
  await vi.waitFor(() =>
    expect(x.controller().view()?.balanceAtomic).toBe("30000000000000000"),
  );
};
for (const status of [401, 503]) {
  test(`a wallet that could not load at ${status} announces the failure`, async () => {
    const f = http();
    f.deny(status);
    const x = mount(true);
    f.releaseErrorBody();
    await vi.waitFor(() =>
      expect(x.host.textContent).toContain("Couldn’t load your wallet"),
    );
    expect(x.host.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn’t load your wallet",
    );
  });
}

for (const status of [401, 403]) {
  test(`actual portfolio masks amounts, winnings and action portals at ${status} headers`, async () => {
    const f = http(),
      x = mount(true);
    await vi.waitFor(() => expect(x.host.textContent).toContain("0.03"));
    const receive = [...x.host.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Receive",
    )!;
    receive.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')).not.toBeNull(),
    );
    f.deny(status);
    const refresh = x.host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh balances"]',
    )!;
    expect(refresh).not.toBeNull();
    refresh.click();
    await vi.waitFor(() => expect(x.host.textContent).not.toContain("0.03"));
    expect(f.reads()).toBe(0);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(x.host.textContent).not.toContain(address);
    expect(x.host.querySelector('a[href="/wallet"]')?.textContent).toBe(
      "Sign in again",
    );
    expect(
      [...x.host.querySelectorAll("button")].some((button) =>
        /Send|Receive|Claim|Verify to claim|Try again/.test(button.textContent ?? ""),
      ),
    ).toBe(false);
    f.releaseErrorBody();
    await Promise.resolve();
    expect(x.host.textContent).not.toContain("0.03");
    expect(
      f.requests.some((r) => /\/claim$|\/sends|dispatch|outcome/.test(r.path)),
    ).toBe(false);
  });
  test(`actual controller ${status} invalidates a held verification body and its scheduled timer`, async () => {
    const f = http(),
      x = mount();
    await waitReady(x);
    vi.useFakeTimers();
    await x.controller().verify("credit_0001");
    expect(x.controller().intent()?.intent_id).toBe("intent_0001");
    f.holdPoll();
    const pending = x.controller().resumeVerification();
    await Promise.resolve();
    await Promise.resolve();
    expect(f.pollReads()).toBe(2);
    f.deny(status);
    await expect(x.controller().refresh()).rejects.toMatchObject({ status });
    expect(f.reads()).toBe(0);
    expect(x.controller().view()).toBeNull();
    expect(x.controller().credits()).toEqual([]);
    expect(x.controller().intent()).toBeNull();
    expect(x.controller().qr()).toBe("");
    expect(x.controller().busy()).toBe(false);
    f.releasePoll();
    await pending;
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.pollReads()).toBe(2);
    expect(x.controller().intent()).toBeNull();
    expect(JSON.stringify(f.original)).toBe(f.originalBytes);
    expect(
      f.requests.some((r) => /\/claim$|\/sends|dispatch|outcome/.test(r.path)),
    ).toBe(false);
  });
}

for (const transition of ["replacement", "disposal"] as const) {
  for (const body of ["wallet", "credits"] as const) {
    test(`late ${body} body after ${transition} cannot publish original private values`, async () => {
      const f = http(),
        x = mount();
      await waitReady(x);
      if (body === "wallet") f.holdWallet();
      else f.holdPage();
      const pending = x.controller().run(x.controller().refresh);
      await vi.waitFor(() =>
        expect(
          f.requests.filter((r) => r.path === "/api/rewards/" + body),
        ).toHaveLength(2),
      );
      if (transition === "replacement") x.replace();
      else x.dispose();
      if (body === "wallet") f.releaseWallet();
      else f.releasePage();
      await pending;
      expect(x.controller().view()).toBeNull();
      expect(x.controller().credits()).toEqual([]);
      expect(x.controller().intent()).toBeNull();
      expect(x.controller().qr()).toBe("");
      expect(f.requests.some((r) => /\/claim$|dispatch/.test(r.path))).toBe(
        false,
      );
    });
  }
}
test("foreign rows and envelopes cannot replace the current private projection", async () => {
  const f = http(),
    x = mount();
  await waitReady(x);
  f.foreignRows();
  await x.controller().run(x.controller().refresh);
  expect(x.controller().view()).toBeNull();
  expect(x.controller().credits()).toEqual([]);
  expect(x.controller().authorityLost()).toBe(true);
});
test("temporary 503 retains the same projection and explicit retry can recover without a claim", async () => {
  const f = http(),
    x = mount();
  await waitReady(x);
  f.deny(503);
  f.releaseErrorBody();
  await x.controller().run(x.controller().refresh);
  expect(x.controller().view()?.balanceAtomic).toBe("30000000000000000");
  expect(x.controller().authorityLost()).toBe(false);
  f.resume();
  await x.controller().run(x.controller().refresh);
  expect(x.controller().credits()).toHaveLength(1);
  expect(x.controller().notice()).toBe("");
  expect(f.requests.some((r) => r.method === "POST")).toBe(false);
});

// How old numbers can pass for new ones:
// 1. a failed refresh says nothing, or a second one after the first was closed;
// 2. the server answers without a balance, and the last one disappears;
// 3. the words stay after a refresh that worked.
test("a failed refresh keeps the numbers and says that they are from before, until one works", async () => {
  const f = http();
  const x = mount(true);
  await vi.waitFor(() => expect(x.host.textContent).toContain("0.03"));

  const originalFetch = globalThis.fetch;
  let mode: "network" | "no-balance" | "ok" = "network";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (mode === "network") throw new TypeError("Failed to fetch");
      const response = await originalFetch(input, init);
      if (mode === "ok" || !String(input).endsWith("/api/rewards/wallet")) return response;
      return Response.json({ ...(await response.json()), balanceAtomic: null });
    }),
  );
  const refresh = () =>
    x.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh balances"]')!;
  const said = () => x.host.textContent!.includes("Couldn’t refresh");

  for (mode of ["network", "network", "no-balance"] as const) {
    await vi.waitFor(() => expect(refresh().disabled).toBe(false));
    refresh().click();
    await vi.waitFor(() => expect(said()).toBe(true));
    expect(x.host.textContent).not.toContain("Failed to fetch");
    expect(x.host.textContent).toContain("0.03");
    expect(x.host.textContent).not.toContain("Unavailable");
    await vi.waitFor(() => expect(refresh().disabled).toBe(false));
    // Closed by the member. The next failure has to be said again.
    toast.clear();
    await vi.waitFor(() => expect(said()).toBe(false));
  }

  mode = "network";
  refresh().click();
  await vi.waitFor(() => expect(said()).toBe(true));
  mode = "ok";
  await vi.waitFor(() => expect(refresh().disabled).toBe(false));
  refresh().click();
  await vi.waitFor(() => expect(said()).toBe(false));
  expect(x.host.textContent).toContain("0.03");
  expect(f.requests.some((r) => r.method === "POST")).toBe(false);
});

function expectPermanentlyMasked(x: ReturnType<typeof mount>) {
  const controller = x.controller();
  expect(controller.authorityLost()).toBe(true);
  expect(controller.view()).toBeNull();
  expect(controller.credits()).toEqual([]);
  expect(controller.summary()).toBeNull();
  expect(controller.intent()).toBeNull();
  expect(controller.qr()).toBe("");
  expect(controller.busy()).toBe(false);
  expect(controller.creditFromUrl()).toBeNull();
}

for (const intermediate of ["session-b", null] as const) {
  const label =
    intermediate === null ? "A to missing session to A" : "A to B to A";
  for (const body of ["wallet", "credits"] as const) {
    test(`${label} latches loss and aborts a held ${body} read before the old body returns`, async () => {
      const f = http(),
        x = mount();
      await waitReady(x);
      const originalController = x.controller();
      if (body === "wallet") f.holdWallet();
      else f.holdPage();
      const pending = originalController.run(originalController.refresh);
      await vi.waitFor(() =>
        expect(
          f.requests.filter((r) => r.path === "/api/rewards/" + body),
        ).toHaveLength(2),
      );
      const read = f.readSignals.at(-1)!;
      expect(read.aborted).toBe(false);
      const requests = [...f.requests];
      x.setSession(intermediate);
      flush(); // Actual pinned Solid 2 compute/apply queues observe scope loss.
      expect(read.aborted).toBe(true); // Proves invalidation ran, beyond a derived B-only mask.
      x.setSession("session-a");
      flush();
      expect(x.controller()).toBe(originalController);
      expectPermanentlyMasked(x);
      if (body === "wallet") f.releaseWallet();
      else f.releasePage();
      await pending;
      await originalController.run(originalController.refresh);
      await originalController.refresh();
      await originalController.resumeVerification();
      await expect(
        originalController.claimFromRow("credit_0001"),
      ).rejects.toThrow("This changed. Reopen your wallet.");
      expectPermanentlyMasked(x);
      expect(f.requests).toEqual(requests);
      expect(JSON.stringify(f.original)).toBe(f.originalBytes);
      expect(f.requests.some((r) => r.method === "POST")).toBe(false);
    });
  }
  for (const phase of ["scheduled", "held"] as const) {
    test(`${label} cancels ${phase} verification permanently without claim or dispatch`, async () => {
      const f = http(),
        x = mount();
      await waitReady(x);
      vi.useFakeTimers();
      const originalController = x.controller();
      await originalController.verify("credit_0001");
      expect(originalController.intent()?.intent_id).toBe("intent_0001");
      let pending: Promise<void> | undefined;
      if (phase === "held") {
        f.holdPoll();
        pending = originalController.resumeVerification();
        await Promise.resolve();
        await Promise.resolve();
        expect(f.pollReads()).toBe(2);
      } else expect(f.pollReads()).toBe(1);
      const requests = [...f.requests],
        polls = f.pollReads();
      x.setSession(intermediate);
      flush();
      x.setSession("session-a");
      flush();
      expect(x.controller()).toBe(originalController);
      expectPermanentlyMasked(x);
      if (pending) {
        f.releasePoll();
        await pending;
      }
      await vi.advanceTimersByTimeAsync(15000);
      await originalController.resumeVerification();
      await originalController.run(originalController.refresh);
      expectPermanentlyMasked(x);
      expect(f.pollReads()).toBe(polls);
      expect(f.requests).toEqual(requests);
      expect(JSON.stringify(f.original)).toBe(f.originalBytes);
      expect(
        f.requests.some((r) =>
          /\/claim$|\/sends|dispatch|outcome|payments/.test(r.path),
        ),
      ).toBe(false);
      expect(location.pathname).toBe("/wallet");
      expect(location.search).toBe("");
    });
  }
  test(`${label} keeps the mounted page private until a fresh controller performs reads only`, async () => {
    const f = http(),
      x = mount(true);
    await vi.waitFor(() => expect(x.host.textContent).toContain("0.03"));
    const requests = [...f.requests];
    x.setSession(intermediate);
    flush();
    x.setSession("session-a");
    flush();
    await vi.waitFor(() => expect(x.host.textContent).not.toContain("0.03"));
    expect(x.host.querySelector('a[href="/wallet"]')?.textContent).toBe(
      "Sign in again",
    );
    expect(
      [...x.host.querySelectorAll("button")].some((button) =>
        /Send|Receive|Claim|Verify to claim|Try again/.test(button.textContent ?? ""),
      ),
    ).toBe(false);
    expect(f.requests).toEqual(requests);
    x.dispose();
    const fresh = mount(true);
    await vi.waitFor(() => expect(fresh.host.textContent).toContain("0.03"));
    expect(f.requests.slice(requests.length)).toEqual([
      { path: "/api/rewards/wallet", method: "GET" },
      { path: "/api/rewards/credits", method: "GET" },
    ]);
    expect(f.requests.some((r) => r.method === "POST")).toBe(false);
    expect(JSON.stringify(f.original)).toBe(f.originalBytes);
  });
}

test("LiveRewardWallet uses explicit loadState for initial loading and account-change reloading without comparing notice text", async () => {
  const firstWallet = wallet(a);
  const changedWallet = { ...wallet(a), address: "0x" + "22".repeat(20) };
  let walletReads = 0;
  const firstRead = deferred<ReturnType<typeof wallet>>();
  const onAccountChanged = vi.fn();

  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <LiveRewardWallet
        csrf="session-a"
        onExit={() => {}}
        onAccountChanged={onAccountChanged}
        data={{
          wallet: async () => {
            walletReads += 1;
            if (walletReads === 1) return firstRead.promise;
            return changedWallet;
          },
          credits: async () => [credit(a)],
          claim: async () => {
            throw Error("unused");
          },
          intent: async () => {
            throw Error("unused");
          },
          poll: async () => {
            throw Error("unused");
          },
          operator: async () => {
            throw Error("unused");
          },
        }}
      />
    ),
    host,
  );
  disposers.push(dispose);

  // Initial loading state before refresh settles shows status, never ErrorState.
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    "Loading wallets…",
  );
  expect(host.querySelector('[role="alert"]')).toBeNull();

  firstRead.resolve(firstWallet);
  await vi.waitFor(() => expect(host.textContent).toContain("0.03"));

  // Identity change transitions to reloading state -> shows loading status, not ErrorState.
  const refresh = host.querySelector<HTMLButtonElement>(
    'button[aria-label="Refresh balances"]',
  )!;
  refresh.click();
  await vi.waitFor(() => expect(onAccountChanged).toHaveBeenCalledTimes(1));
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    "Loading wallets…",
  );
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("explicit ?lang=ar localizes wallet ErrorState and fixed failure notices in RTL while keeping the amounts", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  document.documentElement.dir = "ltr";
  document.documentElement.lang = "en";
  history.replaceState(null, "", "/wallet?lang=ar");

  // 1. Initial load failure shows Arabic RTL ErrorState without touching document.dir or localStorage.
  const f1 = http();
  f1.deny(503);
  const x1 = mount(true);
  f1.releaseErrorBody();
  await vi.waitFor(() =>
    expect(x1.host.querySelector('[role="alert"]')?.textContent).toContain(
      "تعذّر تحميل محفظتك",
    ),
  );
  const initialAlert = x1.host.querySelector('[role="alert"]')!;
  expect(initialAlert.getAttribute("lang")).toBe("ar");
  expect(initialAlert.getAttribute("dir")).toBe("rtl");
  // The button is beside the announced words, not inside them.
  expect(initialAlert.textContent).not.toContain("حاول مرة أخرى");
  expect(x1.host.textContent).toContain("حاول مرة أخرى");
  expect(document.documentElement.dir).toBe("ltr");
  expect(setItem).not.toHaveBeenCalled();
  x1.dispose();

  // 2. A failed refresh says so in Arabic, never in the words of the failure, and the amounts stay.
  http();
  const x2 = mount(true);
  await vi.waitFor(() => expect(x2.host.textContent).toContain("0.03"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("reward_backend_503");
    }),
  );
  x2.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh balances"]')!.click();
  await vi.waitFor(() =>
    expect(x2.host.textContent).toContain("تعذّر التحديث"),
  );
  expect(x2.host.textContent).not.toContain("reward_backend_503");
  expect(x2.host.textContent).toContain("0.03");
  expect(setItem).not.toHaveBeenCalled();
});

test("without ?lang=ar, wallet error copy ignores navigator.languages and saved preference", async () => {
  localStorage.setItem("pirate.ui-language", "ar");
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["ar", "ar-EG"]);
  history.replaceState(null, "", "/wallet");
  try {
    const f = http();
    f.deny(503);
    const x = mount(true);
    f.releaseErrorBody();
    await vi.waitFor(() =>
      expect(x.host.querySelector('[role="alert"]')?.textContent).toContain(
        "Couldn’t load your wallet",
      ),
    );
    const alert = x.host.querySelector('[role="alert"]')!;
    expect(alert.getAttribute("lang")).toBe("en");
    expect(alert.getAttribute("dir")).toBe("ltr");
  } finally {
    localStorage.removeItem("pirate.ui-language");
  }
});

for (const [label, url] of [
  ["missing intent", "/verify/very?return_to=%2Fwallet%3Fclaim%3Dcredit_0001"],
  [
    "invalid intent",
    "/verify/very?return_to=%2Fwallet%3Fclaim%3Dcredit_0001&intent=bad!",
  ],
] as const) {
  test(`/verify/very with ${label} shows palmLinkIncomplete notice, resets URL to /wallet, and leaves wallet not busy`, async () => {
    const f = http();
    history.replaceState(null, "", url);
    const x = mount(true);
    await vi.waitFor(() =>
      expect(x.host.querySelector('[role="alert"]')?.textContent).toBe(
        "This palm verification link is incomplete. Press Claim to start again.",
      ),
    );
    expect(location.pathname).toBe("/wallet");
    expect(location.search).toBe("");
    const refresh = x.host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh balances"]',
    )!;
    expect(refresh).toBeTruthy();
    expect(refresh.disabled).toBe(false);
    const claimButton = [...x.host.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Claim",
    );
    expect(claimButton).toBeTruthy();
    expect(claimButton!.disabled).toBe(false);
    expect(
      f.requests.some((r) => /verification-intents/.test(r.path)),
    ).toBe(false);
    x.dispose();

    // Also confirm controller state directly (busy === false, verifyingCreditId === null).
    history.replaceState(null, "", url);
    const c = mount(false);
    await vi.waitFor(() =>
      expect(c.controller().notice()).toBe(
        "This palm verification link is incomplete. Press Claim to start again.",
      ),
    );
    expect(location.pathname).toBe("/wallet");
    expect(location.search).toBe("");
    expect(c.controller().busy()).toBe(false);
    expect(c.controller().verifyingCreditId()).toBeNull();
  });
}

// A lost answer must not trigger a second claim. A long history can hide a
// confirmed claim, and a partial or late read can overwrite newer private data.
async function longHistory(
  count: number,
  target: number,
  mode: "accepted" | "open" | "late" | "foreign" | "ack" | "inserted" | "owner" | "timeout" | "unknown" = "accepted",
) {
  vi.useFakeTimers();
  const id = (i: number) => "credit_" + String(i).padStart(5, "0");
  const rows = Array.from({ length: count }, (_, i) => credit(a, id(i)));
  const posts: string[] = [];
  const pages: AbortSignal[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    const headers = new Headers(init?.headers);
    expect(headers.get("x-csrf-token")).toBe("session-a");
    if (init?.method === "POST") {
      posts.push(url.pathname);
      if (mode === "timeout") return new Promise<Response>(() => {});
      if (mode !== "open") rows[target]!.claim.status = "accepted";
      if (mode === "unknown") rows[target]!.claim.status = "unknown";
      if (mode === "inserted") {
        rows.splice(target, 0, ...Array.from({ length: 300 }, (_, i) =>
          credit(a, id(target - 1) + "_" + id(i))));
      }
      if (mode === "ack") return Response.json({ outcome: "accepted", credit: rows[target] });
      throw new TypeError("Lost reply");
    }
    if (url.pathname === "/api/rewards/wallet")
      return Response.json(wallet(posts.length && mode === "owner" ? b : a));
    expect(url.pathname).toBe("/api/rewards/credits");
    expect(headers.get("x-pirate-reward-owner")).toBe(a);
    expect(url.searchParams.get("limit")).toBe("100");
    const cursor = url.searchParams.get("cursor");
    const start = cursor ? rows.findIndex((row) => row.credit_id === cursor) + 1 : 0;
    if (cursor) expect(start).toBeGreaterThan(0);
    const items = rows.slice(start, start + 100);
    if (posts.length) {
      pages.push(init!.signal!);
      // Even an aborted transport may deliver its response body later.
      await new Promise((resolve) => setTimeout(resolve, mode === "late" ? 25_000 : 6_000));
      if (mode === "foreign") items[0] = credit(b, items[0]!.credit_id);
    }
    return Response.json({
      object: "reward_credit_list",
      accountId: a,
      items,
      next_cursor: start + items.length < rows.length ? items.at(-1)!.credit_id : null,
    });
  });
  const x = mount();
  await waitReady(x);
  const ctl = x.controller();
  const before = ctl.creditsReadAt();
  const result = ctl.claimFromRow(id(target)).then(
    (answer) => answer.outcome,
    (error: Error) => error,
  );
  const status = () => ctl.credits().find((row) => row.credit_id === id(target))?.claim.status;
  return { x, ctl, before, posts, pages, result, status, path: `/api/rewards/credits/${id(target)}/claim` };
}

test.each([[300, 0], [301, 0], [301, 300]])(
  "a lost reply with %i credits recovers credit %i without repeating the claim",
  async (count, target) => {
    const run = await longHistory(count, target);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(run.posts).toEqual([run.path]);
    expect(run.ctl.claiming()).toBe(false);
    expect(await run.result).toBe("accepted");
    expect(run.status()).toBe("accepted");
    expect(run.ctl.credits()).toHaveLength(count);
    expect(run.pages).toHaveLength(1);
    expect(run.ctl.creditsReadAt()).toBe(run.before);
    expect(run.ctl.failedRefreshes()).toBe(1);
  },
);

test("new rows before the target can take four slow reads without refreshing the whole history", async () => {
  const run = await longHistory(301, 300, "inserted");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.ctl.claiming()).toBe(true);
  expect(run.status()).toBe("unclaimed");
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await run.result).toBe("accepted");
  expect(run.status()).toBe("accepted");
  expect(run.pages).toHaveLength(4);
  expect(run.ctl.credits()).toHaveLength(301);
  expect(run.ctl.creditsReadAt()).toBe(run.before);
  expect(run.ctl.failedRefreshes()).toBe(1);
  expect(run.posts).toEqual([run.path]);
});

test("a changed wallet owner stops recovery before the credit read", async () => {
  const run = await longHistory(301, 300, "owner");
  await vi.advanceTimersByTimeAsync(0);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.ctl.authorityLost()).toBe(true);
  expect(run.ctl.credits()).toEqual([]);
  expect(run.pages).toHaveLength(0);
  expect(run.posts).toEqual([run.path]);
});

test("an unanswered claim with no evidence of acceptance stays unresolved", async () => {
  const run = await longHistory(301, 300, "timeout");
  await vi.advanceTimersByTimeAsync(26_000);
  expect(await run.result).toMatchObject({ name: "TimeoutError" });
  expect(run.status()).toBe("unclaimed");
  expect(run.posts).toEqual([run.path]);
});

test.each(["open", "unknown"] as const)("a prize with %s status after a lost reply stays unresolved", async (mode) => {
  const run = await longHistory(301, 300, mode);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(run.ctl.claiming()).toBe(false);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.status()).toBe("unclaimed");
  expect(run.posts).toEqual([run.path]);
});

test("a late page cannot settle a claim after its read timed out", async () => {
  const run = await longHistory(301, 0, "late");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.ctl.claiming()).toBe(false);
  expect(run.pages[0]!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.status()).toBe("unclaimed");
  expect(run.ctl.failedRefreshes()).toBe(1);
  expect(run.pages).toHaveLength(1);
  expect(run.posts).toEqual([run.path]);
});

test("a foreign row stops recovery and masks the old wallet", async () => {
  const run = await longHistory(301, 300, "foreign");
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.ctl.authorityLost()).toBe(true);
  expect(run.ctl.credits()).toEqual([]);
  expect(run.pages).toHaveLength(1);
  expect(run.posts).toEqual([run.path]);
});

test("a changed session drops a pending claim read and its continuation", async () => {
  const run = await longHistory(301, 300);
  await vi.advanceTimersByTimeAsync(1_000);
  run.x.replace();
  flush();
  expect(run.pages[0]!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.ctl.view()).toBeNull();
  expect(run.ctl.credits()).toEqual([]);
  expect(run.pages).toHaveLength(1);
});

test("a newer read supersedes recovery even if the older answer still arrives", async () => {
  const run = await longHistory(301, 300, "inserted");
  await vi.advanceTimersByTimeAsync(1_000);
  http();
  await run.ctl.refresh();
  expect(run.pages[0]!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await run.result).toBeInstanceOf(Error);
  expect(run.pages).toHaveLength(1);
  expect(run.ctl.credits().map((row) => row.credit_id)).toEqual(["credit_0001"]);
  expect(run.ctl.failedRefreshes()).toBe(0);
});

test("an acknowledged claim survives a slow full refresh and its late last page", async () => {
  const run = await longHistory(301, 300, "ack");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.ctl.claiming()).toBe(false);
  expect(await run.result).toBe("accepted");
  expect(run.pages.at(-1)!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(run.status()).toBe("accepted");
  expect(run.ctl.creditsReadAt()).toBe(run.before);
  expect(run.ctl.failedRefreshes()).toBe(1);
  expect(run.posts).toEqual([run.path]);
});
