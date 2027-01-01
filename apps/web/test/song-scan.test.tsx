// The palm scan before a first vote or comment, on an ordinary phone. Ways it could fail:
// 1. one lost or failed question ends a scan that is still good, or it is asked without a pause;
// 2. a phone that comes back from Very.org waits, or a question it dropped blocks the next;
// 3. a refusal goes on forever, or cannot be told from a scan that is over;
// 4. somebody without the app gets no way to it, or loses the scan on the way.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
// Loaded on the first scan. Here before the cases, so that none waits for a cold import.
import "../src/verification/verify-sheet.tsx";
import { createSongVerification } from "../src/shell/song-verification.tsx";
import { ScanEnded } from "../src/shell/song-discussion-client.ts";

let dispose = () => {};
let visible = "visible";
beforeEach(() => {
  visible = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
  history.replaceState(null, "", "/");
  document.body.replaceChildren();
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const action = (name: string) => [...(dialog()?.querySelectorAll<HTMLElement>("a, button") ?? [])]
  .find(item => (item.getAttribute("aria-label") ?? item.textContent!.trim()) === name);
const show = async (state: "visible" | "hidden") => {
  visible = state;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
};
const refusal = (error: string, status: number) => () => Response.json({ error }, { status });
const pending = () => Response.json({ state: "pending", launchUrl: "veros://verify?action=verify" });
type Answer = (signal: AbortSignal) => Response | Promise<Response>;

async function scan(device: "android" | "desktop" = "android") {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(device === "android" ? "Android" : "X11; Linux x86_64");
  const questions: AbortSignal[] = [], launches: string[] = [], result = vi.fn();
  let answer: Answer = pending;
  const host = document.body.appendChild(document.createElement("div"));
  let verify!: ReturnType<typeof createSongVerification>["verify"];
  dispose = render(() => {
    const steps = createSongVerification({ device, simulateOpenApp: url => { launches.push(url); },
      transport: async (_url, init) => {
        const { verification } = JSON.parse(String(init!.body));
        if (verification === "cancel") return Response.json({ state: "cancelled" });
        if (verification === "open") return pending();
        questions.push(init!.signal!);
        return answer(init!.signal!);
      } });
    verify = steps.verify;
    return <steps.Sheet />;
  }, host);
  const id = "0x" + "1".repeat(64);
  void verify({ communityId: id, postId: id, authorId: id, csrf: "fixture", signal: new AbortController().signal,
    current: () => true, command: { kind: "vote", vote: "up", commentId: null, version: 0, communityId: id,
      authorId: id, requestId: "fixture" } }).then(result, result);
  await vi.waitFor(() => { expect(dialog()).not.toBeNull(); expect(questions).toHaveLength(1); });
  return { questions, launches, result, answers: (next: Answer) => { answer = next; } };
}

test("lost, failed and busy answers are asked again with a growing pause, for five minutes", async () => {
  const page = await scan();
  const faults: Answer[] = [refusal("verification_unavailable", 503), refusal("verification_pending", 409),
    () => new Response("<html>", { status: 502 }), async () => { throw new TypeError("Failed to fetch"); }];
  let turn = 0;
  page.answers(signal => faults[turn++ % faults.length]!(signal));
  await vi.advanceTimersByTimeAsync(290_000);
  expect(page.result).not.toHaveBeenCalled();
  expect(dialog()).not.toBeNull();
  expect(page.questions.length).toBeGreaterThan(20);
  expect(page.questions.length).toBeLessThan(35);
  page.answers(() => Response.json({ state: "complete" }));
  await vi.advanceTimersByTimeAsync(12_000);
  expect(page.result).toHaveBeenCalledExactlyOnceWith(true);
  expect(dialog()).toBeNull();
});

test("a phone back from the app asks at once and forgets the question it left", async () => {
  const page = await scan();
  let late!: (response: Response) => void;
  page.answers(() => new Promise(resolve => { late = resolve; }));
  await vi.advanceTimersByTimeAsync(1500);
  expect(page.questions).toHaveLength(2);
  action("Open Very.org app")!.click();
  action("Open Very.org app")?.click();
  await show("hidden");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(page.launches).toHaveLength(1);
  expect(dialog()!.textContent).toContain("Waiting for Very.org");
  page.answers(() => Response.json({ state: "complete" }));
  await show("visible");
  expect(page.questions[1]!.aborted).toBe(true);
  expect(page.questions).toHaveLength(3);
  await vi.waitFor(() => expect(page.result).toHaveBeenCalledExactlyOnceWith(true));
  late(Response.json({ error: "verification_refused" }, { status: 403 }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(page.questions).toHaveLength(3);
  expect(page.result).toHaveBeenCalledOnce();
});

test("a phone back without a scan can open the app again, with the same scan", async () => {
  const page = await scan();
  action("Open Very.org app")!.click();
  await vi.advanceTimersByTimeAsync(500);
  // While the app opens there is nothing to open again.
  expect(action("Open again")).toBeUndefined();
  for (const launches of [2, 3]) {
    await show("hidden");
    await vi.advanceTimersByTimeAsync(5_000);
    await show("visible");
    expect(dialog()!.textContent).toContain("Waiting for Very.org");
    expect(action("Cancel")).toBeDefined();
    action("Open again")!.click();
    await vi.advanceTimersByTimeAsync(500);
    expect(page.launches).toEqual(Array(launches).fill("veros://verify?action=verify"));
    expect(action("Open again")).toBeUndefined();
  }
  // An app that no longer opens is said as before.
  await vi.advanceTimersByTimeAsync(2_500);
  expect(dialog()!.textContent).toContain("The app didn’t open");
  expect(page.result).not.toHaveBeenCalled();
});

test("a phone back from the app can open it again only once the scan is known to wait", async () => {
  const page = await scan();
  action("Open Very.org app")!.click();
  await show("hidden");
  // Answered while the member is in the app. That says nothing about later.
  await vi.advanceTimersByTimeAsync(5_000);
  page.answers(async () => { throw new TypeError("Failed to fetch"); });
  await show("visible");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(dialog()!.textContent).toContain("Waiting for Very.org");
  expect(action("Open again")).toBeUndefined();
  page.answers(pending);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(action("Open again")).toBeDefined();
  page.answers(refusal("verification_changed", 409));
  await show("hidden");
  await show("visible");
  await vi.waitFor(() => expect(page.result).toHaveBeenCalledOnce());
  expect(page.result.mock.calls[0]![0]).toBeInstanceOf(ScanEnded);
  expect(page.launches).toHaveLength(1);
});

test.each(["waiting", "ended"] as const)("a phone back from the store asks before it opens a scan that is %s", async (now) => {
  const page = await scan();
  action("Open Very.org app")!.click();
  await vi.advanceTimersByTimeAsync(2_500);
  const store = action("Download app")!;
  store.addEventListener("click", event => event.preventDefault());
  store.click();
  await show("hidden");
  page.answers(async () => { throw new TypeError("Failed to fetch"); });
  await vi.advanceTimersByTimeAsync(5_000);
  await show("visible");
  action("Open again")!.click();
  await vi.advanceTimersByTimeAsync(500);
  expect(page.launches).toHaveLength(1);
  expect(action("Cancel")).toBeDefined();
  page.answers(now === "waiting" ? pending : refusal("verification_changed", 409));
  await vi.advanceTimersByTimeAsync(12_000);
  expect(page.launches).toHaveLength(now === "waiting" ? 2 : 1);
  expect(page.result).toHaveBeenCalledTimes(now === "waiting" ? 0 : 1);
});

test.each([["verification_refused", 403, true], ["verification_changed", 409, false]] as const)(
  "%s ends the scan and says which end it was", async (error, status, refused) => {
    const page = await scan();
    page.answers(refusal(error, status));
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(page.result).toHaveBeenCalledOnce());
    expect(page.result.mock.calls[0]![0]).toBeInstanceOf(ScanEnded);
    expect(page.result.mock.calls[0]![0].refused).toBe(refused);
    expect(dialog()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.questions).toHaveLength(2);
  });

test("a phone without the app is led to its store, and the same scan stays open", async () => {
  const page = await scan();
  expect(action("Download app")!.getAttribute("href")).toContain("play.google.com");
  action("Open Very.org app")!.click();
  await vi.advanceTimersByTimeAsync(2_500);
  expect(dialog()!.textContent).toContain("The app didn’t open");
  const store = action("Download app")!;
  store.addEventListener("click", event => event.preventDefault());
  store.click();
  await show("hidden");
  await vi.advanceTimersByTimeAsync(120_000);
  await show("visible");
  action("Open again")!.click();
  expect(page.launches).toEqual(Array(2).fill("veros://verify?action=verify"));
  await show("hidden");
  expect(page.result).not.toHaveBeenCalled();
});

test("a computer shows a code for each store and goes back to the scan, in Arabic too", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const page = await scan("desktop");
  action("تنزيل التطبيق لأجهزة iPhone")!.click();
  await vi.waitFor(() => expect(dialog()!.textContent).toContain("امسح بكاميرا iPhone"));
  action("رجوع")!.click();
  await vi.waitFor(() => expect(dialog()!.textContent).toContain("امسح بتطبيق Very.org"));
  expect(page.result).not.toHaveBeenCalled();
  action("رجوع")!.click();
  await vi.waitFor(() => expect(page.result).toHaveBeenCalledExactlyOnceWith(false));
});
