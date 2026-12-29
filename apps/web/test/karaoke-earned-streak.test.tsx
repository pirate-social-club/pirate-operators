// The streak screen after a finished Karaoke take, the same one as after Study.
//
// Ways this can fail:
// - Continue leaves without showing the day the take earned;
// - a second take of the day, another take or an unreadable count shows one;
// - the take is asked about before it is finished;
// - the results stay on screen behind the streak.
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { KaraokePage } from "../src/karaoke/page.tsx";
import type { KaraokeAttemptView, OperatorKaraokePort } from "../src/karaoke/operator-karaoke-adapter.ts";
import type { KaraokeCaptureState } from "../../../packages/karaoke/capture-controller.ts";
import type { KaraokePlaybackGraph } from "../src/karaoke/playback-graph.ts";
import { karaokeStreak } from "../src/study/earned-streak.ts";

const id = (digit: string) => "0x" + digit.repeat(64);
const account = "0x" + "6".repeat(40), postId = id("2"), ticketId = id("a");
const earned = { kind: "earned", ticketId, postId, current: 3, today: 2,
  week: [true, true, true, false, false, false, false] };
const line = { lineId: "line-1", ordinal: 1, text: "Across the water", startMs: 0, endMs: 900, words: [] };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const settled = () => new Promise(resolve => setTimeout(resolve, 20));

async function sing(answer: () => Response) {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const fetcher = vi.fn<typeof fetch>(async () => answer());
  vi.stubGlobal("fetch", fetcher);
  const opened: KaraokeAttemptView = { state: "open", ticket: { body: { ticketId } },
    socketUrl: "wss://fixture.invalid/unused", proof: "fixture-proof", elapsedMs: null };
  const finished: KaraokeAttemptView = {
    state: "finished", record: { consented: true, consent: null, publication: null },
    result: { body: { ticketId, status: "completed", summary: { scoreBps: 10000 }, linesTotal: 1, unmeasuredCount: 0,
      lines: [{ status: "assessed", scoreBps: 10000 }],
      presentation: { finalScore: 1, lyricsScore: 1, timingScore: 1, timingTrend: "on_time",
        scoredLineCount: 1, uncertainLineCount: 0, bestCombo: 1 } } },
  };
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song: vi.fn(async () => ({ lines: [line], segments: [] })),
    attempt: vi.fn<OperatorKaraokePort["attempt"]>().mockResolvedValueOnce(opened).mockResolvedValue(finished),
    ticket: async () => { throw new Error("unexpected ticket"); },
    request: async () => { throw new Error("unexpected request"); },
    dispose: vi.fn(),
  };
  const host = document.body.appendChild(document.createElement("div")), exit = vi.fn();
  dispose = render(() => (
    <KaraokePage communityId={id("1")} account={account} csrf="csrf" postId={postId} title="Night crossing"
      serviceMode="internal" signInPermission onExit={exit} port={port}
      completionCapability={karaokeStreak({ account, csrf: "csrf" }, () => true)}
      createCapture={options => {
        const [state] = createSignal<KaraokeCaptureState>({ status: "error", phase: "aborted", micError: null,
          error: { code: "connection_lost", message: "Connection lost" } });
        return {
          state, playbackGraph: {} as KaraokePlaybackGraph, playbackInterrupted: () => false,
          readyFor: take => options.enabled && take === options.ticketId,
          controls: { start: async () => {}, abort() {}, stop() {}, reconnect: () => true, send: () => false,
            resumePlayback: async () => false, attachPlaybackElement() {}, noteTime() {}, notePlay() {},
            notePause() {}, noteSeek() {}, noteFinish() {} },
        };
      }} />
  ), host);
  const press = (label: string) => vi.waitFor(() => {
    const button = [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
    expect(button).toBeDefined();
    button!.click();
  });
  const start = () => press("Start");
  return { host, exit, fetcher, press, start };
}

test("the take that earned the day shows its streak once after the score", async () => {
  const page = await sing(() => Response.json(earned));
  await settled();
  expect(page.fetcher).not.toHaveBeenCalled();
  await page.start();
  await vi.waitFor(() => expect(page.fetcher).toHaveBeenCalledOnce());
  await settled();
  const [url, init] = page.fetcher.mock.calls[0];
  expect(url).toBe("/api/karaoke/tickets/" + ticketId + "/streak");
  expect(new Headers(init!.headers).get("x-study-account")).toBe(account);
  expect(page.host.querySelector("[data-activity-results]")).not.toBeNull();
  expect(page.host.textContent).not.toContain("day streak");
  await page.press("Continue");
  await vi.waitFor(() => expect(page.host.textContent).toContain("day streak"));
  expect(page.host.querySelector("h2")?.textContent).toBe("3");
  expect(page.host.querySelector("[data-activity-results]")).toBeNull();
  expect(page.exit).not.toHaveBeenCalled();
  await page.press("Continue");
  expect(page.exit).toHaveBeenCalledOnce();
  expect(page.fetcher).toHaveBeenCalledOnce();
});

test.each([
  ["the day was already earned", () => Response.json({ kind: "none" })],
  ["the answer is for another take", () => Response.json({ ...earned, ticketId: id("b") })],
  ["the answer names a lesson", () => Response.json({ ...earned, ticketId: undefined, lessonId: ticketId })],
  ["the count cannot be read", () => Response.json({ error: "unavailable" }, { status: 503 })],
])("the score leads straight out when %s", async (_, answer) => {
  const page = await sing(answer);
  await page.start();
  await vi.waitFor(() => expect(page.fetcher).toHaveBeenCalledOnce());
  await settled();
  await page.press("Continue");
  expect(page.exit).toHaveBeenCalledOnce();
  expect(page.host.textContent).not.toContain("day streak");
});
