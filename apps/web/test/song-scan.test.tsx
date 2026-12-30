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
  const questions: AbortSignal[] = [], launches: string[] = [], opens: unknown[] = [], cancels: number[] = [];
  const result = vi.fn(), extend = vi.fn();
  let answer: Answer = pending;
  const host = document.body.appendChild(document.createElement("div"));
  let verify!: ReturnType<typeof createSongVerification>["verify"];
  dispose = render(() => {
    const steps = createSongVerification({ device, simulateOpenApp: url => { launches.push(url); },
      transport: async (_url, init) => {
        const body = JSON.parse(String(init!.body));
        if (body.verification === "cancel") { cancels.push(1); return Response.json({ state: "cancelled" }); }
        if (body.verification === "open") { opens.push(body); return pending(); }
        questions.push(init!.signal!);
        return answer(init!.signal!);
      } });
    verify = steps.verify;
    return <steps.Sheet />;
  }, host);
  const id = "0x" + "1".repeat(64);
  void verify({ communityId: id, postId: id, authorId: id, csrf: "fixture", signal: new AbortController().signal,
    current: () => true, extend, command: { kind: "vote", vote: "up", commentId: null, version: 0, communityId: id,
      authorId: id, requestId: "fixture" } }).then(result, result);
  await vi.waitFor(() => { expect(dialog()).not.toBeNull(); expect(questions).toHaveLength(1); });
  return { questions, launches, opens, cancels, extend, result, answers: (next: Answer) => { answer = next; } };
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

test.each([
  ["verification_refused", 403, "Couldn’t check"],
  ["verification_changed", 409, "Scan timed out"],
] as const)(
  "%s keeps the sheet open with Try again, keeps the member's action, and lets them retry", async (error, status, heading) => {
    const page = await scan();
    action("Open Very.org app")!.click();
    await show("hidden");
    page.answers(refusal(error, status));
    await show("visible");
    await vi.waitFor(() => expect(dialog()?.textContent).toContain(heading));
    expect(page.result).not.toHaveBeenCalled();
    expect(action("Try again")).toBeTruthy();
    const polled = page.questions.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.questions).toHaveLength(polled);

    page.answers(pending);
    action("Try again")!.click();
    await vi.waitFor(() => expect(page.opens).toHaveLength(2));
    expect(page.extend).toHaveBeenCalledOnce();
    expect(page.opens[1]).toEqual(page.opens[0]);
    await vi.waitFor(() => expect(action("Open Very.org app")).toBeTruthy());
    action("Open Very.org app")!.click();
    expect(page.launches).toHaveLength(2);
    page.answers(() => Response.json({ state: "complete" }));
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(page.result).toHaveBeenCalledExactlyOnceWith(true));
    expect(dialog()).toBeNull();
  });

test("Back from an expired scan closes the sheet without sending cancel", async () => {
  const page = await scan();
  page.answers(refusal("verification_changed", 409));
  await vi.advanceTimersByTimeAsync(1500);
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
  action("Back")!.click();
  await vi.waitFor(() => expect(page.result).toHaveBeenCalledExactlyOnceWith(false));
  expect(dialog()).toBeNull();
  expect(page.cancels).toEqual([]);
});

test("a phone offers a QR code for a second phone and returns without cancelling", async () => {
  const page = await scan();
  action("Scan with another phone")!.click();
  await vi.waitFor(() => expect(dialog()?.querySelector('img[alt="QR code for the Very.org app"]')).not.toBeNull());
  expect(page.result).not.toHaveBeenCalled();
  action("Back")!.click();
  await vi.waitFor(() => expect(action("Open Very.org app")).toBeTruthy());
  expect(page.result).not.toHaveBeenCalled();
  expect(page.cancels).toEqual([]);
});

test("after 930 seconds the expired sheet stays open until the member retries or closes", async () => {
  const page = await scan();
  await vi.advanceTimersByTimeAsync(930_000);
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
  expect(page.result).not.toHaveBeenCalled();
  const polled = page.questions.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(dialog()?.textContent).toContain("Scan timed out");
  expect(page.result).not.toHaveBeenCalled();
  expect(page.questions).toHaveLength(polled);

  action("Try again")!.click();
  await vi.waitFor(() => expect(page.opens).toHaveLength(2));
  page.answers(() => Response.json({ state: "complete" }));
  await vi.advanceTimersByTimeAsync(1500);
  await vi.waitFor(() => expect(page.result).toHaveBeenCalledExactlyOnceWith(true));
  expect(dialog()).toBeNull();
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
