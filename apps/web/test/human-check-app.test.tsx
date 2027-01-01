// @vitest-environment jsdom
// Getting the Very.org app in the middle of the human check, on the mounted wallet.
// Ways it could fail:
// 1. a phone is led to the other store, or the store's page gets a hold on ours;
// 2. the way to the store and back loses a scan that is still good;
// 3. a code that ends meanwhile says "Scan timed out", also after the phone
//    dropped the page and loaded it again;
// 4. the next tap opens the dead code instead of asking for a new one;
// 5. on a computer the code of a store goes away by itself, or leads back to a dead scan;
// 6. a phone that gets no code says that the app is missing, or offers no way to it;
// 7. a state has no way out, or its cross is named in the wrong language.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveRewardWallet } from "../src/live/rewards.tsx";
import type { LocaleCode } from "../src/locale.ts";
import { createWalletStoryData } from "../src/wallet/wallet-story-fixtures.ts";
import {
  VeryClaimPresentation,
  VeryClaimPrompt,
  type ScanProblem,
} from "../src/wallet/established/very-claim-presentation.tsx";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.5 Safari/605.1.15";
const APP_STORE = "https://apps.apple.com/app/id6746761869";
const GOOGLE_PLAY = "https://play.google.com/store/apps/details?id=xyz.veros.app";
const CODE_LIFE = 300_000;

const disposers: Array<() => void> = [];
function mount(view: () => any) {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(view, host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}
const unmount = () => {
  while (disposers.length) disposers.pop()!();
};
function device(userAgent: string, maxTouchPoints: number) {
  Object.defineProperties(navigator, {
    userAgent: { configurable: true, value: userAgent },
    maxTouchPoints: { configurable: true, value: maxTouchPoints },
  });
}

/** Every link that the browser would follow, after the page's own handlers. */
let followed: string[] = [];
const intercept = (event: MouseEvent) => {
  const link = (event.target as HTMLElement | null)?.closest?.("a");
  if (!link || event.defaultPrevented) return;
  followed.push(link.href);
  event.preventDefault();
};
beforeEach(() => {
  followed = [];
  history.replaceState(null, "", "/wallet");
  vi.spyOn(window, "open").mockReturnValue(null);
  window.addEventListener("click", intercept);
  if (typeof window.matchMedia !== "function")
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }),
    });
});
afterEach(() => {
  unmount();
  window.removeEventListener("click", intercept);
  Reflect.deleteProperty(navigator, "userAgent");
  Reflect.deleteProperty(navigator, "maxTouchPoints");
  history.replaceState(null, "", "/wallet");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sheet = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const named = (name: string) =>
  [...(sheet()?.querySelectorAll<HTMLElement>("a, button") ?? [])].find(
    (one) => (one.getAttribute("aria-label") ?? one.textContent!.trim()) === name,
  );
async function press(name: string) {
  const control = await vi.waitFor(() => {
    const found = named(name);
    expect(found, `${name} in: ${sheet()?.textContent}`).toBeDefined();
    expect((found as HTMLButtonElement).disabled).not.toBe(true);
    return found!;
  });
  control.click();
  await vi.advanceTimersByTimeAsync(0);
}
const says = (text: string) => vi.waitFor(() => expect(sheet()?.textContent).toContain(text));

/** A server whose codes live five minutes by its own clock. */
function server() {
  const story = createWalletStoryData("verify-claim");
  const ends = new Map<string, number>();
  const answer = (id: string) => ({
    intent_id: id,
    state: ends.get(id)! > Date.now() ? ("pending" as const) : ("expired" as const),
    expires_at: ends.get(id)!,
    launch_url: ends.get(id)! > Date.now() ? `veros://verify?sessionId=${id}` : null,
  });
  return {
    codes: () => ends.size,
    data: {
      ...story,
      intent: async () => {
        const id = `intent-code-${ends.size + 1}`;
        ends.set(id, Date.now() + CODE_LIFE);
        return answer(id);
      },
      poll: async (id: string) => answer(id),
    },
  };
}
const wallet = (data: ReturnType<typeof server>["data"]) =>
  mount(() => <LiveRewardWallet csrf="csrf-get-app" onExit={() => {}} data={data} />);
async function claim(host: HTMLElement) {
  await vi.waitFor(() => {
    const button = [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Claim");
    expect(button).toBeDefined();
    button!.click();
  });
  await says("Pays to ");
  await press("Claim");
}
const clock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

for (const [label, agent, touch, url, logo] of [
  ["an iPhone", IPHONE, 5, APP_STORE, "apple"],
  ["an iPad reporting as a Mac", MAC, 5, APP_STORE, "apple"],
  ["an Android phone", ANDROID, 5, GOOGLE_PLAY, "google"],
] as const) {
  test(`${label} is led to its own store, and the running scan stays`, async () => {
    clock();
    device(agent, touch);
    const f = server();
    await claim(wallet(f.data));
    const onlyThisStore = () => {
      const link = named("Download app") as HTMLAnchorElement;
      expect([link.href, link.target, link.rel]).toEqual([url, "_blank", "noopener noreferrer"]);
      expect([...sheet()!.querySelectorAll("[data-store-logo]")].map((one) => one.getAttribute("data-store-logo"))).toEqual([logo]);
      expect(named("Cancel")).toBeUndefined();
    };
    await says("Scan your palmYou must prove you’re a unique human.");
    onlyThisStore();

    await press("Open Very.org app");
    await says("Waiting for Very.org");
    await vi.advanceTimersByTimeAsync(2_500);
    await says("The app didn’t openDo you have the Very.org app?");
    onlyThisStore();

    await press("Download app");
    await says("Scan your palm");
    // The store covers the page. That is not the app that opened.
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    visible.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sheet()!.textContent).toContain("Scan your palm");

    await press("Open Very.org app");
    await says("Waiting for Very.org");
    const code = "veros://verify?sessionId=intent-code-1";
    expect(followed).toEqual([code, url, code]);
    expect(f.codes()).toBe(1);
  });
}

test("a phone back from Very.org without a scan can open it again, with the same code", async () => {
  clock();
  device(IPHONE, 5);
  const f = server();
  await claim(wallet(f.data));
  const visible = vi.spyOn(document, "visibilityState", "get");
  const show = async (state: "visible" | "hidden") => {
    visible.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(500);
  };
  await press("Open Very.org app");
  await says("Waiting for Very.org");
  expect(named("Open again")).toBeUndefined();
  for (let again = 1; again <= 2; again++) {
    await show("hidden");
    await vi.advanceTimersByTimeAsync(5_000);
    await show("visible");
    await says("Waiting for Very.org");
    expect(named("Cancel")).toBeDefined();
    await press("Open again");
    await vi.advanceTimersByTimeAsync(500);
    expect(named("Open again")).toBeUndefined();
  }
  expect(followed).toEqual(Array(3).fill("veros://verify?sessionId=intent-code-1"));
  expect(f.codes()).toBe(1);
  await vi.advanceTimersByTimeAsync(2_500);
  await says("The app didn’t open");
});

test("a phone back from Very.org can open it again only once the scan is known to wait", async () => {
  clock();
  device(IPHONE, 5);
  const f = server();
  let online = true;
  await claim(wallet({
    ...f.data,
    poll: async (id: string) => {
      if (!online) throw new TypeError("Failed to fetch");
      return f.data.poll(id);
    },
  }));
  const visible = vi.spyOn(document, "visibilityState", "get");
  const show = async (state: "visible" | "hidden") => {
    visible.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
  };
  await press("Open Very.org app");
  await show("hidden");
  await vi.advanceTimersByTimeAsync(5_000);
  online = false;
  await show("visible");
  await vi.advanceTimersByTimeAsync(4_000);
  await says("Waiting for Very.org");
  expect(named("Open again")).toBeUndefined();
  online = true;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(named("Open again")).toBeDefined();
  // The phone stops the page's timers while the app is in front.
  await show("hidden");
  vi.setSystemTime(Date.now() + CODE_LIFE);
  await show("visible");
  await says("Scan timed out");
  expect(named("Open again")).toBeUndefined();
  expect(followed).toEqual(["veros://verify?sessionId=intent-code-1"]);
});

test("a code that ended after the app did not open is not opened again, but a new one", async () => {
  clock();
  device(IPHONE, 5);
  const f = server();
  await claim(wallet(f.data));
  await press("Open Very.org app");
  await vi.advanceTimersByTimeAsync(2_500);
  await says("The app didn’t open");
  followed = [];
  // Before the next check.
  vi.setSystemTime(Date.now() + CODE_LIFE);
  await press("Open again");
  await says("Waiting for Very.org");
  expect(followed).toEqual(["veros://verify?sessionId=intent-code-2"]);
  expect(f.codes()).toBe(2);
});

for (const reloads of [false, true]) {
  test(`a code that ends after the store stays quiet, and the next tap asks for a new one${reloads ? ", also when the page was loaded again" : ""}`, async () => {
    clock();
    device(IPHONE, 5);
    const f = server();
    await claim(wallet(f.data));
    await press("Open Very.org app");
    await vi.advanceTimersByTimeAsync(2_500);
    await press("Download app");
    if (reloads) {
      unmount();
      vi.setSystemTime(Date.now() + CODE_LIFE + 1_000);
      wallet(f.data);
    }
    await vi.waitFor(() => expect(sheet()).not.toBeNull());
    for (let waited = 0; waited < CODE_LIFE + 30_000; waited += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sheet()!.textContent).toContain("Scan your palm");
    }
    expect(f.codes()).toBe(1);
    followed = [];

    await press("Open Very.org app");
    await says("Waiting for Very.org");
    expect(f.codes()).toBe(2);
    expect(followed).toEqual(["veros://verify?sessionId=intent-code-2"]);
  });
}

test("a code that ends while the member scans is still said", async () => {
  clock();
  device(IPHONE, 5);
  const f = server();
  await claim(wallet(f.data));
  await press("Open Very.org app");
  await vi.advanceTimersByTimeAsync(2_500);
  await press("Download app");
  await press("Open Very.org app");
  await vi.advanceTimersByTimeAsync(CODE_LIFE + 5_000);
  await says("Scan timed out");
});

test("a phone that gets no code says so, leads to its store, and starts again", async () => {
  clock();
  device(ANDROID, 5);
  const f = server();
  let fails = true;
  const intent = f.data.intent;
  await claim(wallet({
    ...f.data,
    intent: async () => fails
      ? { intent_id: "intent-none", state: "opening" as never, expires_at: Date.now() + CODE_LIFE, launch_url: null }
      : intent(),
  }));
  await press("Open Very.org app");
  await vi.waitFor(() => expect(sheet()?.textContent).toBe("Couldn’t load the codeOpen Very.org appDownload app"));
  await press("Download app");
  await says("Scan your palmYou must prove you’re a unique human.");
  expect(followed).toEqual([GOOGLE_PLAY]);
  fails = false;
  await press("Open Very.org app");
  await says("Waiting for Very.org");
  expect(followed).toEqual([GOOGLE_PLAY, "veros://verify?sessionId=intent-code-1"]);
});

test("a computer shows the code of each store until the member comes back, then the same scan or a new one", async () => {
  clock();
  device(MAC, 0);
  const f = server();
  await claim(wallet(f.data));
  const scan = 'img[alt="Scan with Very.org to verify this claim"]';
  const shows = (code: string) => vi.waitFor(() => expect(sheet()?.querySelector(code)).toBeTruthy());
  const source = (code: string) => sheet()!.querySelector<HTMLImageElement>(code)!.src;
  await shows(scan);
  const first = source(scan);
  const seen = new Set([first]);
  for (const [button, words] of [
    ["Download app for iPhone", "Download appVery.org for iPhoneScan with your iPhone’s camera"],
    ["Download app for Android", "Download appVery.org for AndroidScan with your phone’s camera"],
  ] as const) {
    await press(button);
    const store = `img[alt="${button}"]`;
    await shows(store);
    expect(sheet()!.textContent).toContain(words);
    seen.add(source(store));
    await press("Back");
    await shows(scan);
    expect(source(scan)).toBe(first);
  }
  expect(seen.size).toBe(3);
  expect(f.codes()).toBe(1);

  await press("Download app for Android");
  await vi.advanceTimersByTimeAsync(CODE_LIFE + 30_000);
  expect(sheet()!.querySelector('img[alt="Download app for Android"]')).toBeTruthy();
  expect(f.codes()).toBe(1);
  await press("Back");
  await shows(scan);
  expect(f.codes()).toBe(2);
  expect(sheet()!.textContent).not.toContain("Code expired");
  expect(followed).toEqual([]);
});

type Shown = ScanProblem | "start" | "busy" | "ready" | "notOpened" | "waiting" | "failed" | "apple" | "google";
const states: Shown[] = [
  "start", "busy", "unchecked", "timedOut", "linked", "noCode", "tooSoon",
  "ready", "notOpened", "waiting", "failed", "apple", "google",
];
for (const [label, agent, locale, close] of [
  ["a phone", IPHONE, "en", "Close"],
  ["a computer", MAC, "en", "Close"],
  ["a phone in Arabic", IPHONE, "ar", "إغلاق"],
  ["a computer in Arabic", MAC, "ar", "إغلاق"],
] as const satisfies readonly (readonly [string, string, LocaleCode, string])[]) {
  test(`the cross closes every state on ${label}`, () => {
    device(agent, 0);
    for (const state of states) {
      const closed = vi.fn();
      const problem = (["unchecked", "timedOut", "linked", "noCode", "tooSoon"] as const).find((one) => one === state);
      mount(() =>
        problem || state === "start" || state === "busy" ? (
          <VeryClaimPrompt locale={locale} problem={problem} busy={state === "busy"} onScanPalm={() => {}} onCancel={closed} />
        ) : (
          <VeryClaimPresentation
            locale={locale}
            intent={{ intent_id: "intent-state", state: "pending", expires_at: Date.now() + CODE_LIFE, launch_url: "veros://verify?sessionId=state" }}
            qr=""
            busy={false}
            retrying={state === "failed"}
            verifierOpened={state === "waiting"}
            notOpened={state === "notOpened"}
            gettingApp={state === "apple" || state === "google" ? state : null}
            onCheck={() => {}}
            onCancel={closed}
          />
        ));
      named(close)!.click();
      expect(closed, state).toHaveBeenCalledTimes(1);
      unmount();
    }
  });
}
