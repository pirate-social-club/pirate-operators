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

async function scan(device: "android" | "desktop" = "android", options: { signal?: AbortSignal; pageSignal?: AbortSignal } = {}) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(device === "android" ? "Android" : "X11; Linux x86_64");
  const questions: AbortSignal[] = [], launches: string[] = [], result = vi.fn();
  let opens = 0;
  let answer: Answer = pending;
  const host = document.body.appendChild(document.createElement("div"));
  let verify!: ReturnType<typeof createSongVerification>["verify"];
  dispose = render(() => {
    const steps = createSongVerification({ device, simulateOpenApp: url => { launches.push(url); },
      transport: async (_url, init) => {
        const { verification } = JSON.parse(String(init!.body));
        if (verification === "cancel") return Response.json({ state: "cancelled" });
        if (verification === "open") {
          opens++;
          return pending();
        }
        questions.push(init!.signal!);
        return answer(init!.signal!);
      } });
    verify = steps.verify;
    return <steps.Sheet />;
  }, host);
  const id = "0x" + "1".repeat(64);
  void verify({ communityId: id, postId: id, authorId: id, csrf: "fixture",
    signal: options.signal ?? new AbortController().signal, pageSignal: options.pageSignal,
    current: () => true, command: { kind: "vote", vote: "up", commentId: null, version: 0, communityId: id,
      authorId: id, requestId: "fixture" } }).then(result, result);
  await vi.waitFor(() => { expect(dialog()).not.toBeNull(); expect(questions).toHaveLength(1); });
  return { questions, launches, result, opens: () => opens, answers: (next: Answer) => { answer = next; } };
}

test("lost, failed and busy answers are asked again with a growing pause, for fifteen minutes", async () => {
  const page = await scan();
  const faults: Answer[] = [refusal("verification_unavailable", 503), refusal("verification_pending", 409),
    () => new Response("<html>", { status: 502 }), async () => { throw new TypeError("Failed to fetch"); }];
  let turn = 0;
  page.answers(signal => faults[turn++ % faults.length]!(signal));
  await vi.advanceTimersByTimeAsync(890_000);
  expect(page.result).not.toHaveBeenCalled();
  expect(dialog()).not.toBeNull();
  expect(page.questions.length).toBeGreaterThan(60);
  expect(page.questions.length).toBeLessThan(90);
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

test.each([["verification_refused", 403, true, "Couldn’t check"], ["verification_changed", 409, false, "Scan timed out"]] as const)(
  "%s keeps the sheet open with Try again and settles with ScanEnded", async (error, status, refused, heading) => {
    const page = await scan();
    page.answers(refusal(error, status));
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(page.result).toHaveBeenCalledOnce());
    expect(page.result.mock.calls[0]![0]).toBeInstanceOf(ScanEnded);
    expect(page.result.mock.calls[0]![0].refused).toBe(refused);
    expect(dialog()!.textContent).toContain(heading);
    expect(action("Try again")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.questions).toHaveLength(2);
    action("Back")!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

test("deadline abort from parent still keeps the sheet open with Try again until dismissed or retried", async () => {
  const attemptStop = new AbortController();
  const pageStop = new AbortController();
  const page = await scan("android", { signal: attemptStop.signal, pageSignal: pageStop.signal });
  attemptStop.abort("deadline");
  await vi.waitFor(() => expect(dialog()!.textContent).toContain("Scan timed out"));
  expect(action("Try again")).toBeTruthy();
  // Leaving the song or account aborts pageSignal and closes the lingering sheet at once.
  pageStop.abort();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

test("a phone can show a QR code for a second phone and return without cancelling", async () => {
  const page = await scan("android");
  action("Scan with another phone")!.click();
  await vi.waitFor(() => expect(dialog()!.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/));
  action("Back")!.click();
  await vi.waitFor(() => expect(action("Open Very.org app")).toBeTruthy());
  expect(page.result).not.toHaveBeenCalled();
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
