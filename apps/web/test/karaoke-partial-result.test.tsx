// Behavioral tests for incomplete Karaoke attempt display through KaraokePage.
// Failure modes: incomplete 12/23 omits assessed-of-total; full 23/23 adds a
// caveat or alters score; unmeasured lines drop either message; 0/23 omits
// denominator or invents score; missing/inconsistent lines fabricate from song.
// Silence needs microphone advice. A failed measurement needs another take.
import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import {
  aggregateKaraokeSession, bucketRecognizedWordsIntoLines, scoreKaraokeLine,
} from "../../../packages/scoring/scoring.ts";
import { KaraokePage } from "../src/karaoke/page.tsx";
import type { KaraokeAttemptView, OperatorKaraokePort } from "../src/karaoke/operator-karaoke-adapter.ts";
import type { UseKaraokeCaptureOptions, UseKaraokeCaptureResult } from "../src/karaoke/use-karaoke-capture.ts";
import type { KaraokeCaptureState } from "../../../packages/karaoke/capture-controller.ts";
import type { KaraokePlaybackGraph } from "../src/karaoke/playback-graph.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

const songLines = Array.from({ length: 23 }, (_, i) => ({
  lineId: `line-${i + 1}`, ordinal: i + 1, text: `Fixture lyric line ${i + 1}`,
  startMs: (i + 1) * 1000, endMs: (i + 1) * 1000 + 800, words: [],
}));
const opened: KaraokeAttemptView = {
  state: "open", ticket: { body: { ticketId: "partial-ticket" } },
  socketUrl: "wss://fixture.invalid/unused", proof: "fixture-proof", elapsedMs: null,
};

function finishedView(opts: {
  assessed: number; silent?: number; unmeasured?: number; unattempted?: number; unpaid?: number;
  linesTotal?: number; emptyLines?: boolean; scoredLineCount?: number; timingScore?: number | null;
  status?: "completed" | "abandoned" | "expired" | "payment_missing";
  withoutPresentation?: boolean;
}): KaraokeAttemptView {
  const lines = opts.emptyLines ? [] : [
    ...Array.from({ length: opts.assessed }, () => ({ status: "assessed", scoreBps: 10000 })),
    ...Array.from({ length: opts.silent ?? 0 }, () => ({ status: "silent", scoreBps: null })),
    ...Array.from({ length: opts.unmeasured ?? 0 }, () => ({ status: "unmeasured", scoreBps: null })),
    ...Array.from({ length: opts.unattempted ?? 0 }, () => ({ status: "unattempted", scoreBps: null })),
    ...Array.from({ length: opts.unpaid ?? 0 }, () => ({ status: "unpaid", scoreBps: null })),
  ];
  const score = opts.assessed > 0 ? 1 : 0;
  return {
    state: "finished",
    result: {
      body: {
        ticketId: "partial-ticket", status: opts.status ?? "completed", summary: { scoreBps: score * 10000 }, lines,
        ...(opts.linesTotal === undefined ? {} : { linesTotal: opts.linesTotal }),
        unmeasuredCount: opts.unmeasured ?? 0,
        ...(opts.withoutPresentation
          ? {}
          : {
              presentation: {
                finalScore: score, lyricsScore: score,
                timingScore: opts.timingScore === undefined ? (opts.assessed > 0 ? 1 : null) : opts.timingScore,
                timingTrend: "on_time", scoredLineCount: opts.scoredLineCount ?? opts.assessed,
                uncertainLineCount: opts.unmeasured ?? 0, bestCombo: opts.assessed,
              },
            }),
      },
    },
    record: { consented: true, consent: null, publication: null },
  };
}

async function mountFinished(view: KaraokeAttemptView) {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const service: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song: vi.fn(async () => ({ lines: songLines, segments: [] })),
    attempt: vi.fn<OperatorKaraokePort["attempt"]>().mockResolvedValueOnce(opened).mockResolvedValue(view),
    ticket: vi.fn(async () => { throw new Error("unexpected ticket"); }),
    request: async () => { throw new Error("unexpected request"); },
    dispose: vi.fn(),
  };
  const createCapture = (options: UseKaraokeCaptureOptions): UseKaraokeCaptureResult => {
    const [state] = createSignal<KaraokeCaptureState>({
      status: "error", phase: "aborted", micError: null,
      error: { code: "connection_lost", message: "Connection lost" },
    });
    return {
      state, playbackGraph: {} as KaraokePlaybackGraph, playbackInterrupted: () => false,
      readyFor: (id) => options.enabled && id === options.ticketId,
      controls: {
        start: async () => {}, abort() {}, stop() {}, reconnect: () => true, send: () => false,
        resumePlayback: async () => false, attachPlaybackElement() {},
        noteTime() {}, notePlay() {}, notePause() {}, noteSeek() {}, noteFinish() {},
      },
    };
  };
  const host = document.createElement("div");
  document.body.append(host);
  cleanup.push(render(() => (
    <KaraokePage
      account="fixture-account" csrf="fixture-csrf" postId="fixture-post" title="Fixture song"
      serviceMode="internal" signInPermission onExit={() => {}} port={service} createCapture={createCapture}
    />
  ), host));
  const start = await vi.waitFor(() => {
    const button = [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === "Start");
    expect(button).toBeDefined();
    return button!;
  });
  start.click();
  return vi.waitFor(() => {
    const results = host.querySelector<HTMLElement>("[data-activity-results]");
    expect(results).not.toBeNull();
    return results!;
  });
}

test("incomplete 12-of-23 attempt shows exact assessed count alongside 100%", async () => {
  const results = await mountFinished(finishedView({ assessed: 12, silent: 6, unattempted: 5, linesTotal: 23 }));
  expect(results.querySelector('p[aria-label$="%"]')?.getAttribute("aria-label")).toBe("Score 100%");
  expect(results.textContent).toContain("12 of 23 lines assessed");
});

test("full 23-of-23 attempt keeps full score display without a partial caveat", async () => {
  const results = await mountFinished(finishedView({ assessed: 23, linesTotal: 23 }));
  expect(results.querySelector('p[aria-label$="%"]')?.getAttribute("aria-label")).toBe("Score 100%");
  expect(results.textContent).not.toContain("lines assessed");
  expect(results.textContent).not.toContain("couldn't be measured");
});

test("incomplete attempt with unmeasured lines keeps both assessed count and caveat", async () => {
  const results = await mountFinished(finishedView({ assessed: 12, unmeasured: 3, silent: 8, linesTotal: 23, timingScore: null }));
  expect(results.textContent).toContain("12 of 23 lines assessed");
  expect(results.textContent).toContain("3 lines couldn't be measured, so they don't count toward your score.");
});

async function expectAnotherTake(results: HTMLElement) {
  expect(results.querySelector('p[aria-label$="%"]')).toBeNull();
  expect(results.textContent).toContain("No lines scored");
  expect(results.textContent).toContain("0 of 23 lines assessed");
  await vi.waitFor(() => {
    const again = [...document.querySelectorAll("button")]
      .find((node) => node.textContent?.trim() === "Sing again");
    expect(again?.disabled).toBe(false);
  });
}

test("measured silence keeps the microphone advice", async () => {
  const results = await mountFinished(finishedView({ assessed: 0, silent: 23, linesTotal: 23 }));
  expect(results.textContent).toContain("No lyrics heard. Check your microphone.");
  await expectAnotherTake(results);
});

test("a stalled provider leaves uncertain lines and offers another take without microphone advice", async () => {
  const buckets = bucketRecognizedWordsIntoLines({
    lines: songLines.map((line, index) => ({ ...line, lineIndex: index, scoredLineIndex: index })),
    words: [], nowMs: 25000, finalizedReason: "provider_failed",
  });
  const lineScores = buckets.map((bucket) => scoreKaraokeLine({ bucket }));
  const summary = aggregateKaraokeSession({ lineScores });
  expect(summary.scoredLineCount).toBe(0);
  expect(summary.uncertainLineCount).toBe(songLines.length);
  const view = finishedView({ assessed: 0, unmeasured: songLines.length, linesTotal: songLines.length });
  if (view.state !== "finished") throw new Error("expected finished response");
  view.result.body.presentation = { ...summary, bestCombo: 0 };
  const results = await mountFinished(view);
  expect(results.textContent).toContain("This take couldn’t be measured. Sing again.");
  expect(results.textContent).not.toMatch(/microphone|detected/i);
  await expectAnotherTake(results);
});

test("one failed measurement rules out microphone advice even with silent lines", async () => {
  const results = await mountFinished(finishedView({
    assessed: 0, unmeasured: 1, silent: 10, unpaid: 6, unattempted: 6, linesTotal: 23,
  }));
  expect(results.textContent).toContain("This take couldn’t be measured.");
  expect(results.textContent).not.toContain("microphone");
  await expectAnotherTake(results);
});

test("missing or inconsistent stored lines never fabricate a denominator from song lyrics", async () => {
  const missing = await mountFinished(finishedView({ assessed: 12, emptyLines: true }));
  expect(missing.textContent).not.toContain("23");
  expect(missing.textContent).not.toContain("lines assessed");
  const mismatchedTotal = await mountFinished(finishedView({ assessed: 12, silent: 11, linesTotal: 20 }));
  expect(mismatchedTotal.textContent).not.toContain("lines assessed");
  const mismatchedAssessed = await mountFinished(finishedView({ assessed: 10, silent: 13, linesTotal: 23, scoredLineCount: 12 }));
  expect(mismatchedAssessed.textContent).not.toContain("lines assessed");
});

test("a partial response missing its line array still displays the supplied score", async () => {
  const view = finishedView({ assessed: 12, silent: 11, linesTotal: 23 });
  if (view.state !== "finished") throw new Error("expected finished response");
  Reflect.deleteProperty(view.result.body, "lines");
  const results = await mountFinished(view);
  expect(results.querySelector('p[aria-label$="%"]')?.getAttribute("aria-label")).toBe("Score 100%");
  expect(results.textContent).not.toContain("lines assessed");
});

test("an abandoned take with scored lines says it did not count instead of congratulating", async () => {
  const results = await mountFinished(finishedView({
    assessed: 12, unattempted: 11, linesTotal: 23, status: "abandoned",
  }));
  expect(results.querySelector("h2")?.textContent).toBe("Take didn’t count");
  expect(results.textContent).toContain("This take ended before the song finished, so it doesn’t count. Sing again.");
  expect(results.textContent).toContain("12 of 23 lines assessed");
  expect(results.textContent).not.toMatch(/Outstanding|Great work|Performance complete/);
});

test("an abandoned take with no scored lines says it did not count without blaming the microphone", async () => {
  const results = await mountFinished(finishedView({
    assessed: 0, unattempted: 23, linesTotal: 23, status: "abandoned",
  }));
  expect(results.querySelector("h2")?.textContent).toBe("Take didn’t count");
  expect(results.textContent).toContain("This take ended before the song finished, so it doesn’t count. Sing again.");
  expect(results.textContent).not.toContain("microphone");
  expect(results.textContent).not.toContain("No lines scored");
});

test("an expired take without a presentation still says it did not count", async () => {
  const results = await mountFinished(finishedView({
    assessed: 0, status: "expired", withoutPresentation: true,
  }));
  expect(results.querySelector("h2")?.textContent).toBe("Take didn’t count");
  expect(results.textContent).toContain("This take ended before the song finished, so it doesn’t count. Sing again.");
});

test("an uncounted take reads in Arabic from right to left when ?lang=ar is set", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const results = await mountFinished(finishedView({
    assessed: 12, unattempted: 11, linesTotal: 23, status: "abandoned",
  }));
  const heading = results.querySelector("h2");
  expect(heading?.textContent).toBe("لم تُحتسب هذه المحاولة");
  expect(heading?.getAttribute("lang")).toBe("ar");
  expect(heading?.getAttribute("dir")).toBe("rtl");
  const note = [...results.querySelectorAll('p[lang="ar"]')].find((node) =>
    node.textContent?.includes("انتهت هذه المحاولة"));
  expect(note?.getAttribute("dir")).toBe("rtl");
  expect(note?.textContent).toBe("انتهت هذه المحاولة قبل نهاية الأغنية، لذلك لا تُحتسب. غنِّ مرة أخرى.");
});
