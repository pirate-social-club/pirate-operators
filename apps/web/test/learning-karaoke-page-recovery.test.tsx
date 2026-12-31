// Unrun page/controller regressions with memory ports; no actual audio or socket.
import { render } from "@solidjs/web";
import { createSignal, onCleanup } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { KaraokePage } from "../src/karaoke/page.tsx";
import { createBrowserMicCaptureDeps } from "../src/karaoke/mic-capture-browser.ts";
import { KaraokeMicCapture, KaraokeMicError } from "../../../packages/karaoke/mic-capture.ts";
import type {
  OperatorKaraokePort,
  KaraokeAttemptView,
} from "../src/karaoke/operator-karaoke-adapter.ts";
import { KARAOKE_START_UNKNOWN_MESSAGE } from "../src/karaoke/operator-karaoke-adapter.ts";
import { LearningServiceError } from "../src/karaoke/operator-learning-http.ts";
import { ShownError } from "../src/ui/readable-error.ts";
import type {
  UseKaraokeCaptureOptions,
  UseKaraokeCaptureResult,
} from "../src/karaoke/use-karaoke-capture.ts";
import type { KaraokeCaptureState } from "../../../packages/karaoke/capture-controller.ts";
import type { KaraokePlaybackGraph } from "../src/karaoke/playback-graph.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  vi.restoreAllMocks();
  vi.useRealTimers();
  history.replaceState(null, "", "/");
  document.body.replaceChildren();
});
const opened: KaraokeAttemptView = {
  state: "open",
  ticket: { body: { ticketId: "same-ticket" } },
  socketUrl: "wss://fixture.invalid/unused",
  proof: "fixture-proof",
  elapsedMs: null,
};
const recovered: KaraokeAttemptView = {
  state: "finished",
  result: {
    body: {
      ticketId: "same-ticket",
      status: "completed",
      summary: { scoreBps: 8200 },
      lines: [],
      unmeasuredCount: 0,
      presentation: {
        finalScore: 0.82,
        lyricsScore: 0.88,
        timingScore: null,
        timingTrend: "on_time",
        scoredLineCount: 1,
        uncertainLineCount: 0,
        bestCombo: 1,
      },
    },
  },
  record: { consented: true, consent: null, publication: { state: "pending" } },
};
function port(): OperatorKaraokePort {
  return {
    playbackUrl: () => undefined,
    song: vi.fn(async () => ({
      lines: [
        {
          lineId: "line",
          ordinal: 0,
          text: "Meet me by the old harbor",
          startMs: 1000,
          endMs: 4000,
          words: [],
        },
      ],
      segments: [],
    })),
    attempt: vi.fn(async () => opened),
    ticket: vi.fn(async () => ({
      ticketId: "new-ticket",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "fixture-proof",
    })),
    request: async () => {
      throw new Error("No history/enrollment capability in this test");
    },
    dispose: vi.fn(),
  };
}
function captureDouble(initialStatus: "idle" | "error" = "error") {
  const started = vi.fn<() => "refused" | void>(),
    startedTickets: string[] = [],
    disposed = vi.fn();
  let updateState: (state: KaraokeCaptureState) => void = () => {};
  let receive: UseKaraokeCaptureOptions["onMessage"];
  let refusals = 0;
  const errored = (): KaraokeCaptureState => ({
    status: "error",
    phase: "aborted",
    micError: null,
    error: { code: "connection_lost", message: "Connection lost" },
  });
  const refuseMicrophone = () =>
    updateState({
      ...errored(),
      micError: { code: "permission_denied", message: "Permission denied" },
      error: null,
    });
  const createCapture = (
    options: UseKaraokeCaptureOptions,
  ): UseKaraokeCaptureResult => {
    const [state, setState] = createSignal<KaraokeCaptureState>(
      initialStatus === "error"
        ? errored()
        : { status: "idle", phase: "idle", micError: null, error: null },
    );
    updateState = setState;
    receive = options.onMessage;
    onCleanup(disposed);
    return {
      state,
      playbackGraph: {} as KaraokePlaybackGraph,
      playbackInterrupted: () => false,
      readyFor: (id) => options.enabled && id === options.ticketId,
      controls: {
        start: async () => {
          startedTickets.push(options.ticketId);
          if (started() === "refused") return refuseMicrophone();
          if (refusals > 0) {
            refusals--;
            setState({ status: "connecting", phase: "connecting", micError: null, error: null });
            setTimeout(() => setState({
              ...errored(),
              error: { code: "karaoke_socket_closed_before_open", message: "Closed (1006)" },
            }), 50);
            return;
          }
          setState({
            status: "active",
            phase: "live",
            micError: null,
            error: null,
          });
        },
        abort(code: string) {
          setState({
            status: "error",
            phase: "aborted",
            micError: null,
            error: { code, message: "Karaoke take aborted" },
          });
        },
        stop() {},
        reconnect: () => true,
        send: () => false,
        resumePlayback: async () => false,
        attachPlaybackElement() {},
        noteTime() {},
        notePlay() {},
        notePause() {},
        noteSeek() {},
        noteFinish() {},
      },
    };
  };
  return {
    createCapture,
    started,
    startedTickets,
    disposed,
    /** The host turns the next connections away, as it does for a take that has
     * ended and is not settled yet. */
    refuse: (times: number) => { refusals = times; },
    fail: () => updateState(errored()),
    refuseMicrophone,
    message: (value: Record<string, unknown>) => receive?.(value),
  };
}
function mount(service: OperatorKaraokePort, initialStatus: "idle" | "error" = "error") {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const capture = captureDouble(initialStatus),
    host = document.createElement("div");
  document.body.append(host);
  let tornDown = false;
  const teardown = render(
    () => (
      <KaraokePage
        account="fixture-account"
        csrf="fixture-csrf"
        postId="fixture-post"
        title="Fixture song"
        serviceMode="internal"
        signInPermission
        onExit={() => {}}
        port={service}
        createCapture={capture.createCapture}
      />
    ),
    host,
  );
  const dispose = () => {
    if (tornDown) return;
    tornDown = true;
    teardown();
    host.remove();
  };
  cleanup.push(dispose);
  return { host, capture, dispose };
}
async function start(host: HTMLElement, name = "Start") {
  const button = await vi.waitFor(() => {
    const value = [...host.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === name,
    );
    expect(value).toBeDefined();
    return value!;
  });
  button.click();
}
// Soon after Stop the host still calls the take open and turns it away. Ways
// this can fail: the page says it did not work; it buys another take by itself;
// it never asks again; an accepted take stays silent; the result is not shown.
const left: KaraokeAttemptView = { ...opened, elapsedMs: 5000 };
const buttonNamed = (host: HTMLElement, name: string) =>
  [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
test("a refused Resume waits, then shows the result of that take", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(left)
    .mockResolvedValueOnce(left)
    .mockResolvedValue(recovered);
  const { host, capture } = mount(service, "idle");
  capture.refuse(100);
  await start(host, "Resume");
  await vi.waitFor(() => expect(host.textContent).toContain("Checking your last take…"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(buttonNamed(host, "Try again")).toBeUndefined();
  await vi.waitFor(() => expect(host.textContent).toContain("Great work!"), { timeout: 12_000 });
  expect(host.textContent).not.toContain("Checking your last take…");
  expect(service.ticket).not.toHaveBeenCalled();
}, 20_000);
test("a Resume accepted on a later try sings on, with the song playing", async () => {
  const service = port();
  service.playbackUrl = () => "/fixture.mp3";
  vi.mocked(service.attempt).mockResolvedValue(left);
  const { host, capture } = mount(service, "idle");
  capture.refuse(1);
  await start(host, "Resume");
  await vi.waitFor(() => expect(host.textContent).toContain("Checking your last take…"));
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled(), { timeout: 12_000 });
  expect(host.textContent).not.toContain("Checking your last take…");
  expect(capture.started).toHaveBeenCalledTimes(2);
  expect(service.ticket).not.toHaveBeenCalled();
}, 20_000);
test("a microphone refused on a later try of Resume is what the page says", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue(left);
  const { host, capture } = mount(service, "idle");
  capture.refuse(1);
  await start(host, "Resume");
  await vi.waitFor(() => expect(host.textContent).toContain("Checking your last take…"));
  capture.started.mockReturnValue("refused");
  await vi.waitFor(() => expect(host.textContent).not.toContain("Checking your last take…"), { timeout: 12_000 });
  expect(host.textContent).toContain("Microphone is off. Allow it, then try again.");
  expect(host.textContent).not.toContain("That didn’t work. Try again.");
  expect(service.ticket).not.toHaveBeenCalled();
}, 20_000);
test("a refused take that leaves nothing goes back to Start and buys nothing", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(left)
    .mockResolvedValue({ state: "none" });
  const { host, capture } = mount(service, "idle");
  capture.refuse(100);
  await start(host, "Resume");
  await vi.waitFor(() => expect(buttonNamed(host, "Start")).toBeDefined(), { timeout: 12_000 });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(service.ticket).not.toHaveBeenCalled();
}, 20_000);
test("a late finished receipt recovers this take without another ticket or capture", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(opened)
    .mockResolvedValue(recovered);
  const { host, capture } = mount(service);
  await start(host);
  await vi.waitFor(() => expect(host.textContent).toContain("Great work!"));
  expect(service.ticket).not.toHaveBeenCalled();
  expect(capture.started).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Your result is saved but not published yet.");
});
// Results publication panel, workspace_owner answer of December 3: show it
// only when there is a publication status to tell, in plain words, keep
// "Check again" for an unresolved status, and hide it when there is no
// publication record. Ways it can go wrong, written down first: the raw state
// leaks ("Publication status: pending."); a result with no publication record
// still shows a panel; "Check again" shows for a final status; a check that
// finds the result published keeps the pending words; a failed check hides
// the status it could not refresh; a published result the chain has not
// confirmed yet reads as final, though the operator may still republish it.
// From the PR 122 review: "Check again" is offered for a private result the
// operator never re-reads (kept private before anything was sent, no
// `checkedAt`), and a result on chain awaiting confirmation is described as
// not published.
type Publication = {
  state: string;
  confirmed?: boolean;
  reason?: string;
  checkedAt?: number;
} | null;
const finishedWith = (publication: Publication): KaraokeAttemptView =>
  ({
    ...recovered,
    record: { ...(recovered as { record: object }).record, publication },
  }) as KaraokeAttemptView;
async function resultsWith(publication: Publication) {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(opened)
    .mockResolvedValue(finishedWith(publication));
  const { host } = mount(service);
  await start(host);
  await vi.waitFor(() => expect(host.textContent).toContain("Great work!"));
  return { host, service };
}
const checkAgain = (host: HTMLElement) =>
  [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Check again",
  );
test("a result with no publication record shows no publication panel", async () => {
  const { host } = await resultsWith(null);
  expect(host.querySelector("[data-karaoke-publication]")).toBeNull();
  expect(host.textContent).not.toContain("Publication");
  expect(host.textContent).not.toContain("Your result is");
  expect(checkAgain(host)).toBeUndefined();
});
test("a pending publication says so plainly, and Check again re-reads the same result", async () => {
  const { host, service } = await resultsWith({ state: "pending" });
  expect(host.textContent).toContain("Your result is saved but not published yet.");
  expect(host.textContent).not.toContain("Publication status");
  expect(host.textContent).not.toContain("Result publication");
  const reads = vi.mocked(service.attempt).mock.calls.length;
  vi.mocked(service.attempt).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  checkAgain(host)!.click();
  await vi.waitFor(() =>
    expect(host.textContent).toContain("Couldn’t check right now."),
  );
  expect(host.textContent).toContain("Your result is saved but not published yet.");
  vi.mocked(service.attempt).mockResolvedValue(finishedWith({ state: "published" }));
  checkAgain(host)!.click();
  await vi.waitFor(() =>
    expect(host.textContent).toContain("Your result is published."),
  );
  expect(vi.mocked(service.attempt).mock.calls.length).toBe(reads + 2);
  expect(service.ticket).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Couldn’t check right now.");
  expect(checkAgain(host)).toBeUndefined();
});
test.each([
  [{ state: "published" }, "Your result is published.", false],
  [{ state: "published", confirmed: true }, "Your result is published.", false],
  [{ state: "published", confirmed: false }, "Still working.", true],
  [{ state: "failed" }, "Saved, but not published.", false],
  // Kept private before anything was sent: the operator never reads it again.
  [{ state: "private", revision: 1, reason: "authorization_withdrawn" }, "Your result is saved but not published.", false],
  // Withheld after a transaction was allocated: re-read from chain, may publish.
  [{ state: "private", revision: 1, reason: "authorization_withdrawn", checkedAt: 1_700_000_000 }, "Your result is saved but not published.", true],
] as const)("publication %j reads %j", async (publication, words, unresolved) => {
  const { host } = await resultsWith(publication);
  expect(host.textContent).toContain(words);
  expect(host.textContent).not.toContain("Publication status");
  expect(Boolean(checkAgain(host))).toBe(unresolved);
  if (words !== "Your result is published.")
    expect(host.textContent).not.toContain("Your result is published.");
});
test("recovery refuses another tab's ticket instead of replacing the charged identity", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(opened)
    .mockResolvedValue({
      ...opened,
      ticket: { body: { ticketId: "other-ticket" } },
    });
  const { host, capture } = mount(service);
  await start(host);
  await vi.waitFor(() =>
    expect(host.textContent).toContain("This changed. Reload to continue."),
  );
  expect(service.ticket).not.toHaveBeenCalled();
  expect(capture.started).not.toHaveBeenCalled();
});

test("a new take consumes the actual flat operator ticket without replacing its identity", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  const { host, capture } = mount(service);
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  expect(service.ticket).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Couldn’t use the microphone");
});

// Refused before a note is sung: the words stay and Start asks again. Refused
// once singing has begun, the take is what matters and the words make way.
test("a refused microphone keeps the words on screen, and Start asks again on the same take", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce({ state: "none" })
    .mockResolvedValue({ ...opened, ticket: { body: { ticketId: "new-ticket" } } });
  const { host, capture } = mount(service, "idle");
  capture.started.mockReturnValueOnce("refused");
  await start(host);
  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Microphone is off. Allow it, then try again.",
    ),
  );
  expect(host.textContent).toContain("Meet me by the old harbor");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(host.textContent).not.toContain("Microphone is off"));
  expect(service.ticket).toHaveBeenCalledOnce();

  capture.refuseMicrophone();
  await vi.waitFor(() => expect(host.textContent).toContain("Microphone is off"));
  expect(host.textContent).not.toContain("Meet me by the old harbor");
});

test("a scoring-failure retry re-arms playback on the same take and element", async () => {
  const service = port();
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  const play = vi.mocked(HTMLMediaElement.prototype.play);
  await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  const audio = host.querySelector("audio");
  expect(audio).not.toBeNull();
  capture.fail();
  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "That didn’t work. Try again.",
    ),
  );
  expect(host.textContent).not.toContain("Meet me by the old harbor");
  const retry = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Try again",
  );
  expect(retry).toBeDefined();
  retry!.click();
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
  expect(host.querySelector("audio")).toBe(audio);
  expect(service.ticket).not.toHaveBeenCalled();
});

test("a missing result can be checked again without another ticket or capture", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue(opened);
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  const audio = host.querySelector("audio")!;
  vi.useFakeTimers();
  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Checking your result…");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn’t load your result",
  );
  expect(host.textContent).not.toContain("Great work!");
  vi.mocked(service.attempt).mockResolvedValue(recovered);
  const check = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Check again",
  );
  expect(check).toBeDefined();
  check!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Great work!");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(service.ticket).not.toHaveBeenCalled();
  expect(capture.started).toHaveBeenCalledOnce();
});

test("Check again says that it checks, and asks once however often it is pressed", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue(opened);
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  host.querySelector("audio")!.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(90_000);
  const answers: Array<(view: KaraokeAttemptView | Error) => void> = [];
  vi.mocked(service.attempt).mockImplementation(() => new Promise((resolve, reject) => {
    answers.push((view) => view instanceof Error ? reject(view) : resolve(view));
  }));
  // Both presses of a double tap reach the button before the page is drawn again.
  const press = async () => {
    const check = buttonNamed(host, "Check again")!;
    check.click();
    check.click();
    await vi.advanceTimersByTimeAsync(0);
  };
  await press();
  expect(answers).toHaveLength(1);
  expect(host.textContent).toContain("Checking your result…");
  answers[0]!(new Error("offline"));
  await vi.advanceTimersByTimeAsync(0);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t load your result");
  await press();
  expect(answers).toHaveLength(2);
  answers[1]!(finishedWith({ state: "pending" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Great work!");
  // The same for a result on screen that is not published yet.
  await press();
  expect(answers).toHaveLength(3);
  expect(host.textContent).toContain("Great work!");
  answers[2]!(finishedWith({ state: "published" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Your result is published.");
});

// Audit finding 15. The page handed the lyric stage an uncached expression,
// so every 50 ms clock tick re-sorted and re-mapped the whole song and the
// stage recreated every word span. Ways this hurts, written down first: the
// spans under the singer's eye are thrown away and rebuilt twenty times a
// second; a word's fill animation restarts from scratch on every tick;
// assistive state on the span is lost. The test watches one word's span while
// the clock moves through it.
test("the lyric stage keeps its word spans while the song plays", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({
    state: "none",
  } as KaraokeAttemptView);
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  const audio = await vi.waitFor(() => {
    const value = host.querySelector("audio");
    expect(value).not.toBeNull();
    return value!;
  });
  Object.defineProperty(audio, "paused", { configurable: true, get: () => false });
  const at = (seconds: number) =>
    Object.defineProperty(audio, "currentTime", {
      configurable: true,
      get: () => seconds,
      set: () => {},
    });
  const firstWord = () =>
    host.querySelector<HTMLElement>(".karaoke-line-active .karaoke-token");
  // The line moves from the cue slot to the active slot once, when it starts.
  at(1.05);
  const word = await vi.waitFor(() => {
    const value = firstWord();
    expect(value?.dataset.tokenState).toBe("active");
    return value!;
  });
  // Then the clock runs through the line and past its end, where the stage
  // holds the last line: several 50 ms ticks per step. The fixture line has no
  // word timings, so its one token spans the whole line.
  for (const seconds of [1.2, 2, 3, 4.2]) {
    at(seconds);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await vi.waitFor(() =>
    expect(firstWord()?.dataset.tokenState).toBe("complete"),
  );
  expect(firstWord()).toBe(word);
});

test("an unknown Karaoke start checks itself and centers a safe retry when nothing opened", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  vi.mocked(service.ticket).mockRejectedValue(
    new Error(KARAOKE_START_UNKNOWN_MESSAGE),
  );
  const { host } = mount(service);
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll("button")].some(
        (node) => node.textContent?.trim() === "Start",
      ),
    ).toBe(true),
  );
  const button = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Start",
  )!;
  vi.useFakeTimers();
  button!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Starting karaoke…");
  const status = host.querySelector('[role="status"]');
  expect(status?.textContent).toContain("Starting karaoke…");
  expect(status?.closest('[aria-busy="true"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Checking whether this take opened.");
  expect(host.textContent).not.toContain("This can take a few seconds.");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "That didn’t work. Try again.",
  );
  expect(host.textContent).not.toContain("Meet me by the old harbor");
  expect(
    [...host.querySelectorAll("button")].some(
      (node) => node.textContent?.trim() === "Check status",
    ),
  ).toBe(false);
  const retry = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Try again",
  );
  expect(retry).toBeDefined();
  expect(
    [...host.querySelectorAll("button")].some(
      (node) => node.textContent?.trim() === "Start",
    ),
  ).toBe(false);
  expect(service.ticket).toHaveBeenCalledOnce();
  retry!.click();
  await vi.waitFor(() => expect(service.ticket).toHaveBeenCalledTimes(2));
});

test("an unresolved Karaoke start centers the check failure and Check again rechecks the same start", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce({ state: "none" })
    .mockRejectedValue(new Error("status unavailable"));
  vi.mocked(service.ticket).mockRejectedValue(
    new Error(KARAOKE_START_UNKNOWN_MESSAGE),
  );
  const { host } = mount(service);
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll("button")].some(
        (node) => node.textContent?.trim() === "Start",
      ),
    ).toBe(true),
  );
  const button = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Start",
  )!;
  vi.useFakeTimers();
  button!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Starting karaoke…");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn’t check if Karaoke started",
  );
  expect(host.textContent).not.toContain("Go back and try again in a minute.");
  expect(host.textContent).not.toContain("Meet me by the old harbor");
  const check = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Check again",
  );
  const back = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Back",
  );
  expect(check).toBeDefined();
  expect(back).toBeDefined();
  const reads = vi.mocked(service.attempt).mock.calls.length;
  check!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.mocked(service.attempt).mock.calls.length).toBeGreaterThan(reads);
  expect(host.textContent).toContain("Starting karaoke…");
});

// "Sing again" from the results screen. Ways it strands a singer: the request
// for the next take fails (offline, refused) and the screen does nothing
// visible because the notice renders only mid-take; the request is slow and
// the button shows no pending state so the singer taps again or leaves; a
// failure clears the results they were looking at; a retry after the failure
// is refused or charges nothing new.
const offline =
  "Couldn’t confirm it. Check before you try again.";
const singAgain = (host: HTMLElement) =>
  [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === "Sing again",
  );
// The same route as the first test above: an open take whose finish receipt
// arrives late lands on the results screen without a ticket.
async function mountResults() {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(opened)
    .mockResolvedValue(recovered);
  const mounted = mount(service);
  await start(mounted.host);
  await vi.waitFor(() =>
    expect(mounted.host.textContent).toContain("Great work!"),
  );
  await vi.waitFor(() => expect(singAgain(mounted.host)).toBeDefined());
  expect(service.ticket).not.toHaveBeenCalled();
  return { service, ...mounted };
}

test("a Sing again that fails keeps the results and says why", async () => {
  const { service, host, capture } = await mountResults();
  vi.mocked(service.ticket).mockRejectedValueOnce(new ShownError(offline));
  singAgain(host)!.click();
  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      offline,
    ),
  );
  expect(host.textContent).toContain("Great work!");
  expect(singAgain(host)?.disabled).toBe(false);
  expect(capture.started).not.toHaveBeenCalled();

  singAgain(host)!.click();
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  expect(service.ticket).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain(offline);
});

test("Sing again shows that it is working while the next take is requested", async () => {
  const { service, host } = await mountResults();
  let issue!: (value: Awaited<ReturnType<OperatorKaraokePort["ticket"]>>) => void;
  vi.mocked(service.ticket).mockReturnValueOnce(
    new Promise((resolve) => {
      issue = resolve;
    }),
  );
  singAgain(host)!.click();
  await vi.waitFor(() => expect(singAgain(host)?.disabled).toBe(true));
  expect(host.textContent).toContain("Great work!");
  issue({
    ticketId: "new-ticket",
    socketUrl: "wss://fixture.invalid/unused",
    proof: "fixture-proof",
  });
  await vi.waitFor(() => expect(host.textContent).not.toContain("Great work!"));
});
test.each(["speech_member_daily_limit_reached", "speech_budget_exhausted"])("a singer is told in plain words that the day is used up without Try again: %s", async (code) => {
  const { host, capture } = mount(port(), "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalled());
  capture.message({ type: "error", code });
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Practice is used up today. Try again tomorrow.",
    ),
  );
  expect(host.textContent).not.toContain(code);
  expect(buttonNamed(host, "Try again")).toBeUndefined();
});

test.each(["speech_member_daily_limit_reached", "speech_budget_exhausted"])("a day-limit refusal before a take opens shows no Try again: %s", async (code) => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  vi.mocked(service.ticket).mockRejectedValueOnce(
    new LearningServiceError(
      409,
      code,
      "Practice is used up today. Try again tomorrow.",
    ),
  );
  const { host } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Practice is used up today. Try again tomorrow.",
    ),
  );
  expect(buttonNamed(host, "Try again")).toBeUndefined();
});

test("non-day-limit scoring failure keeps Try again", async () => {
  const { host, capture } = mount(port(), "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalled());
  capture.message({ type: "error", code: "stt_reconnect_failed" });
  await vi.waitFor(() =>
    expect(host.textContent).toContain("Scoring stopped. Start again."),
  );
  expect(buttonNamed(host, "Try again")).toBeDefined();
});

const abandonedTake = (ticketId: string): KaraokeAttemptView => ({
  state: "finished",
  result: {
    body: {
      ticketId,
      status: "abandoned",
      summary: { scoreBps: 0 },
      lines: [],
      unmeasuredCount: 1,
      presentation: {
        finalScore: 0,
        lyricsScore: 0,
        timingScore: null,
        timingTrend: "on_time",
        scoredLineCount: 0,
        uncertainLineCount: 1,
        bestCombo: 0,
      },
    },
  },
  record: { consented: true, consent: null, publication: null },
});

const openTakeFor = (
  ticketId: string,
  elapsedMs: number | null,
): KaraokeAttemptView => ({
  state: "open",
  ticket: { body: { ticketId } },
  socketUrl: "wss://fixture.invalid/unused",
  proof: `proof-${ticketId}`,
  elapsedMs,
});

const completedTake = (ticketId: string): KaraokeAttemptView => ({
  state: "finished",
  result: {
    body: {
      ticketId,
      status: "completed",
      summary: { scoreBps: 9200 },
      lines: [],
      unmeasuredCount: 0,
      presentation: {
        finalScore: 0.92,
        lyricsScore: 0.95,
        timingScore: null,
        timingTrend: "on_time",
        scoredLineCount: 1,
        uncertainLineCount: 0,
        bestCombo: 1,
      },
    },
  },
  record: { consented: true, consent: null, publication: { state: "published" } },
});

test("Try again after Scoring stopped waits through attempt_closed, settles, and starts a new scored take", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  vi.mocked(service.ticket)
    .mockResolvedValueOnce({
      ticketId: "take-1",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-1",
    })
    .mockResolvedValueOnce({
      ticketId: "take-2",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-2",
    });
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.startedTickets).toEqual(["take-1"]));
  expect(service.ticket).toHaveBeenCalledTimes(1);

  vi.useFakeTimers();
  capture.message({ type: "error", code: "stt_reconnect_failed" });
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Scoring stopped. Start again.");
  const retry = buttonNamed(host, "Try again");
  expect(retry).toBeDefined();

  vi.mocked(service.attempt)
    .mockResolvedValueOnce(openTakeFor("take-1", 3000))
    .mockResolvedValueOnce(openTakeFor("take-1", 5000))
    .mockResolvedValue(abandonedTake("take-1"));
  capture.refuse(100);

  retry!.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(host.textContent).toContain("Checking your last take…");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(buttonNamed(host, "Try again")).toBeUndefined();

  await vi.advanceTimersByTimeAsync(2100);
  expect(host.textContent).toContain("Checking your last take…");

  await vi.advanceTimersByTimeAsync(2100);
  expect(host.textContent).not.toContain("Checking your last take…");
  expect(host.textContent).toContain("Take didn’t count");
  expect(service.ticket).toHaveBeenCalledTimes(1);

  capture.refuse(0);
  const again = singAgain(host);
  expect(again).toBeDefined();
  again!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(service.ticket).toHaveBeenCalledTimes(2);
  expect(capture.startedTickets.at(-1)).toBe("take-2");

  capture.message({
    type: "line_scores",
    lineScores: [
      { lineId: "line", scoredLineIndex: 0, score: 0.92, uncertain: false },
    ],
    latestLineId: "line",
  });
  vi.mocked(service.attempt).mockResolvedValue(completedTake("take-2"));
  host.querySelector("audio")!.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(100);
  expect(host.textContent).toContain("Outstanding!");
  expect(host.textContent).toContain("92%");
});

test("Try again when the provider still refuses on the new take shows the same message without looping", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  vi.mocked(service.ticket)
    .mockResolvedValueOnce({
      ticketId: "take-1",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-1",
    })
    .mockResolvedValueOnce({
      ticketId: "take-2",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-2",
    });
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.startedTickets).toEqual(["take-1"]));

  vi.useFakeTimers();
  capture.message({ type: "error", code: "stt_reconnect_failed" });
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Scoring stopped. Start again.");

  // Even when elapsedMs is null, Try again enters the closing-take wait.
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(openTakeFor("take-1", null))
    .mockResolvedValue(abandonedTake("take-1"));
  capture.refuse(100);

  buttonNamed(host, "Try again")!.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(host.textContent).toContain("Checking your last take…");

  await vi.advanceTimersByTimeAsync(2100);
  expect(host.textContent).toContain("Take didn’t count");

  capture.refuse(0);
  singAgain(host)!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(service.ticket).toHaveBeenCalledTimes(2);
  expect(capture.startedTickets.at(-1)).toBe("take-2");

  const startsBeforeRefusal = capture.startedTickets.length;
  capture.message({ type: "error", code: "stt_reconnect_failed" });
  await vi.advanceTimersByTimeAsync(0);
  expect(host.textContent).toContain("Scoring stopped. Start again.");
  expect(buttonNamed(host, "Try again")).toBeDefined();
  expect(host.textContent).not.toContain("Checking your last take…");

  await vi.advanceTimersByTimeAsync(10_000);
  expect(service.ticket).toHaveBeenCalledTimes(2);
  expect(capture.startedTickets.length).toBe(startsBeforeRefusal);
});

test("a reload after Scoring stopped settles a closing take or starts a fresh one", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  vi.mocked(service.ticket)
    .mockResolvedValueOnce({
      ticketId: "take-1",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-1",
    })
    .mockResolvedValueOnce({
      ticketId: "take-2",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-2",
    })
    .mockResolvedValueOnce({
      ticketId: "take-3",
      socketUrl: "wss://fixture.invalid/unused",
      proof: "proof-3",
    });

  // 1. Take starts and scoring stops, then the singer reloads instead of tapping Try again.
  const first = mount(service, "idle");
  await start(first.host);
  await vi.waitFor(() => expect(first.capture.startedTickets).toEqual(["take-1"]));
  first.capture.message({ type: "error", code: "stt_reconnect_failed" });
  await vi.waitFor(() =>
    expect(first.host.textContent).toContain("Scoring stopped. Start again."),
  );
  first.dispose();

  // 2. Reload while the dead take is still inside payment grace: Resume -> wait -> Sing again -> take-2.
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(openTakeFor("take-1", 3000))
    .mockResolvedValueOnce(openTakeFor("take-1", 5000))
    .mockResolvedValue(abandonedTake("take-1"));
  const second = mount(service, "idle");
  second.capture.refuse(100);
  const resumeBtn = await vi.waitFor(() => {
    const value = buttonNamed(second.host, "Resume");
    expect(value).toBeDefined();
    return value!;
  });
  vi.useFakeTimers();
  resumeBtn.click();
  await vi.advanceTimersByTimeAsync(100);
  expect(second.host.textContent).toContain("Checking your last take…");
  await vi.advanceTimersByTimeAsync(4500);
  expect(second.host.textContent).toContain("Take didn’t count");
  expect(service.ticket).toHaveBeenCalledTimes(1);

  second.capture.refuse(0);
  singAgain(second.host)!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(service.ticket).toHaveBeenCalledTimes(2);
  expect(second.capture.startedTickets.at(-1)).toBe("take-2");
  second.dispose();
  vi.useRealTimers();

  // 3. Reload after the dead take has already settled: Start opens take-3 directly.
  vi.mocked(service.attempt).mockResolvedValue(abandonedTake("take-2"));
  const third = mount(service, "idle");
  await start(third.host, "Start");
  await vi.waitFor(() => expect(third.capture.startedTickets).toEqual(["take-3"]));
  expect(service.ticket).toHaveBeenCalledTimes(3);
  third.dispose();
});

test("a finished take the server no longer knows (state: none) stops waiting and returns to start", async () => {
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(opened)
    .mockResolvedValue({ state: "none" });
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  const audio = host.querySelector("audio")!;
  const readsBeforeEnd = vi.mocked(service.attempt).mock.calls.length;

  vi.useFakeTimers();
  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);

  expect(vi.mocked(service.attempt).mock.calls.length).toBe(readsBeforeEnd + 1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(vi.mocked(service.attempt).mock.calls.length).toBe(readsBeforeEnd + 1);
  expect(host.textContent).not.toContain("Checking your result…");
  expect(host.textContent).not.toContain("Couldn’t load your result");
  expect(checkAgain(host)).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "This take wasn’t saved.",
  );

  const retry = buttonNamed(host, "Try again");
  expect(retry).toBeDefined();
  retry!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(service.ticket).toHaveBeenCalledOnce();
  expect(capture.startedTickets.at(-1)).toBe("new-ticket");
});

test("Check again stops waiting and returns to start when the server reports state: none", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue(opened);
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  const audio = host.querySelector("audio")!;

  vi.useFakeTimers();
  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(90_000);
  expect(host.textContent).toContain("Couldn’t load your result");
  const check = checkAgain(host);
  expect(check).toBeDefined();

  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  check!.click();
  await vi.advanceTimersByTimeAsync(0);

  expect(host.textContent).not.toContain("Couldn’t load your result");
  expect(checkAgain(host)).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "This take wasn’t saved.",
  );
  const retry = buttonNamed(host, "Try again");
  expect(retry).toBeDefined();
  retry!.click();
  await vi.advanceTimersByTimeAsync(50);
  expect(service.ticket).toHaveBeenCalledOnce();
});

test("a take the server no longer knows shows Arabic copy with RTL attributes on ?lang=ar", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const service = port();
  vi.mocked(service.attempt)
    .mockResolvedValueOnce(opened)
    .mockResolvedValue({ state: "none" });
  const { host, capture } = mount(service, "idle");
  await start(host);
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  const audio = host.querySelector("audio")!;

  vi.useFakeTimers();
  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);

  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("لم تُحفظ هذه المحاولة.");
  expect(alert?.getAttribute("lang")).toBe("ar");
  expect(alert?.getAttribute("dir")).toBe("rtl");
});

test("createBrowserMicCaptureDeps reports unsupported_browser when mediaDevices is absent", async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  try {
    const errors: { code: string; message: string }[] = [];
    const capture = new KaraokeMicCapture({
      deps: createBrowserMicCaptureDeps("/capture-processor.js"),
      onChunk: () => {},
      onError: (error) => errors.push(error),
    });
    let thrown: unknown;
    try {
      await capture.start();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KaraokeMicError);
    expect((thrown as KaraokeMicError).code).toBe("unsupported_browser");
    expect((thrown as KaraokeMicError).message).toBe("This browser can’t record. Try another browser.");
    expect(errors).toEqual([
      { code: "unsupported_browser", message: "This browser can’t record. Try another browser." },
    ]);
  } finally {
    if (previous) Object.defineProperty(navigator, "mediaDevices", previous);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  }
});

test.each([
  ["", "This browser can’t record. Try another browser.", null],
  ["/?lang=ar", "لا يمكن لهذا المتصفح التسجيل. جرّب متصفحًا آخر.", "rtl"],
] as const)(
  "Karaoke without mediaDevices gives Study's advice instead of Try again (%s)",
  async (path, expected, dir) => {
    const previous = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    if (path) history.replaceState(null, "", path);
    try {
      const service = port();
      service.playbackUrl = () => "/never-ready.mp3";
      vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
      const host = document.createElement("div");
      document.body.append(host);
      cleanup.push(
        render(
          () => (
            <KaraokePage
              account="fixture-account"
              csrf="fixture-csrf"
              postId="fixture-post"
              title="Fixture song"
              serviceMode="internal"
              signInPermission
              onExit={() => {}}
              port={service}
            />
          ),
          host,
        ),
      );

      // Lyrics are readable before Start even though audio never fired canplay.
      await vi.waitFor(() => expect(host.textContent).toContain("Meet me by the old harbor"));
      await start(host);

      const alert = await vi.waitFor(() => {
        const node = host.querySelector('[role="alert"]');
        expect(node?.textContent).toBe(expected);
        return node!;
      });
      if (dir) {
        expect(alert.getAttribute("lang")).toBe("ar");
        expect(alert.getAttribute("dir")).toBe("rtl");
      }
      expect(host.textContent).toContain("Meet me by the old harbor");
      expect(host.textContent).not.toContain("Try again");
      expect(buttonNamed(host, "Try again")).toBeUndefined();
      expect(service.ticket).not.toHaveBeenCalled();
    } finally {
      if (previous) Object.defineProperty(navigator, "mediaDevices", previous);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    }
  },
);

test("Karaoke capture unsupported_browser micError shows Study's advice without Try again", async () => {
  const service = port();
  vi.mocked(service.attempt).mockResolvedValue({ state: "none" });
  const capture = captureDouble("idle");
  const originalCreate = capture.createCapture;
  const host = document.createElement("div");
  document.body.append(host);
  cleanup.push(
    render(
      () => (
        <KaraokePage
          account="fixture-account"
          csrf="fixture-csrf"
          postId="fixture-post"
          title="Fixture song"
          serviceMode="internal"
          signInPermission
          onExit={() => {}}
          port={service}
          createCapture={(options) => {
            const inner = originalCreate(options);
            const [state, setState] = createSignal<KaraokeCaptureState>({
              status: "idle",
              phase: "idle",
              micError: null,
              error: null,
            });
            return {
              ...inner,
              state,
              controls: {
                ...inner.controls,
                start: async () => {
                  setState({
                    status: "error",
                    phase: "aborted",
                    micError: {
                      code: "unsupported_browser",
                      message: "This browser can’t record. Try another browser.",
                    },
                    error: null,
                  });
                },
              },
            };
          }}
        />
      ),
      host,
    ),
  );
  await start(host);
  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "This browser can’t record. Try another browser.",
    ),
  );
  expect(host.textContent).not.toContain("Try again");
  expect(buttonNamed(host, "Try again")).toBeUndefined();
});
