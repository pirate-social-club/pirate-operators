// Behavioral tests for Safari-like first-tap audio unlocking and sound-engine
// recovery in Karaoke. Uses a test player double that refuses unmuted play()
// outside a tap and queues real-browser play/timeupdate/pause events; no real
// iPhone or Safari browser was used.
import { render } from "@solidjs/web";
import { createSignal, onCleanup } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { KaraokePage } from "../src/karaoke/page.tsx";
import { KaraokePracticeSurface } from "../src/karaoke/practice-surface.tsx";
import { KaraokePlaybackGraph } from "../src/karaoke/playback-graph.ts";
import {
  useKaraokeCapture,
  type UseKaraokeCaptureOptions,
  type UseKaraokeCaptureResult,
} from "../src/karaoke/use-karaoke-capture.ts";
import {
  createKaraokeCaptureController,
  type KaraokeCaptureState,
} from "../../../packages/karaoke/capture-controller.ts";
import type { KaraokeOperatorSocket } from "../../../packages/karaoke/operator-audio-client.ts";
import type {
  KaraokeAttemptView,
  OperatorKaraokePort,
} from "../src/karaoke/operator-karaoke-adapter.ts";
import type { KaraokeStageLine } from "../src/karaoke/lyric-stage.tsx";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose());
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const lyricLines: KaraokeStageLine[] = [
  {
    id: "line-1",
    text: "Meet me by the old harbor",
    startMs: 1000,
    endMs: 12000,
    tokens: [
      { text: "Meet", startMs: 1000, endMs: 4000, trailing: " " },
      { text: "me", startMs: 4000, endMs: 12000 },
    ],
  },
];

const buttonNamed = (host: HTMLElement, name: string) =>
  [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );

const waitMacrotasks = (ms = 25) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

interface ElementPlaybackState {
  unlocked: boolean;
  paused: boolean;
  audiblePlays: number;
  refuseNextAudible: boolean;
}

/**
 * Models WebKit's per-element autoplay restriction: unmuted play() outside a
 * tap rejects with NotAllowedError until play() runs synchronously inside a
 * tap on that same element. Also queues play, timeupdate, and pause events as
 * real browsers do so priming side effects are exercised.
 */
function installSafariPlayer() {
  let inTap = false;
  const states = new WeakMap<HTMLMediaElement, ElementPlaybackState>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const schedule = (fn: () => void) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, 0);
    timers.add(id);
  };

  const stateOf = (element: HTMLMediaElement): ElementPlaybackState => {
    let state = states.get(element);
    if (!state) {
      state = {
        unlocked: false,
        paused: true,
        audiblePlays: 0,
        refuseNextAudible: false,
      };
      states.set(element, state);
    }
    return state;
  };

  const attach = (element: HTMLMediaElement) => {
    const state = stateOf(element);
    Object.defineProperty(element, "paused", {
      configurable: true,
      get: () => state.paused,
    });
    return state;
  };

  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const state = stateOf(this);
    if (inTap) {
      state.unlocked = true;
    } else if (!state.unlocked && !this.muted) {
      return Promise.reject(
        new DOMException(
          "The request is not allowed by the user agent.",
          "NotAllowedError",
        ),
      );
    }
    if (!this.muted && state.refuseNextAudible) {
      state.refuseNextAudible = false;
      return Promise.reject(
        new DOMException("Playback refused", "NotAllowedError"),
      );
    }
    const wasPaused = state.paused;
    state.paused = false;
    if (!this.muted) state.audiblePlays += 1;
    if (wasPaused) {
      schedule(() => this.dispatchEvent(new Event("play")));
    }
    return Promise.resolve();
  });

  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const state = stateOf(this);
    const wasPlaying = !state.paused;
    state.paused = true;
    if (wasPlaying) {
      schedule(() => {
        this.dispatchEvent(new Event("timeupdate"));
        this.dispatchEvent(new Event("pause"));
      });
    }
  });

  cleanups.push(() => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  });

  return {
    attach,
    stateOf,
    isInTap: () => inTap,
    tap(button: HTMLButtonElement) {
      inTap = true;
      try {
        button.click();
      } finally {
        inTap = false;
      }
    },
  };
}

class MemorySocket implements KaraokeOperatorSocket {
  private readonly listeners = new Map<string, ((event: never) => void)[]>();
  send(_value: string | ArrayBuffer) {}
  close() {
    this.emit("close", { code: 1000 });
  }
  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, value: unknown) {
    this.listeners.get(type)?.forEach((listener) => listener(value as never));
  }
  ready() {
    this.emit("message", {
      data: JSON.stringify({
        type: "ready",
        attemptId: "attempt-1",
        resumed: false,
        audioSequence: 0,
      }),
    });
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makePagePort(attemptView: KaraokeAttemptView): {
  port: OperatorKaraokePort;
  issueTicket: () => void;
} {
  const ticketGate = deferred<{
    ticketId: string;
    socketUrl: string;
    proof: string;
  }>();
  const port: OperatorKaraokePort = {
    playbackUrl: () => "/fixture-instrumental.mp3",
    song: vi.fn(async () => ({
      lines: [
        {
          lineId: "line-1",
          ordinal: 0,
          text: "Meet me by the old harbor",
          startMs: 1000,
          endMs: 12000,
          words: [],
        },
      ],
      segments: [],
    })),
    attempt: vi.fn(async () => attemptView),
    ticket: vi.fn(() => ticketGate.promise),
    request: async () => {
      throw new Error("Unused in first-tap test");
    },
    dispose: vi.fn(),
  };
  return {
    port,
    issueTicket: () =>
      ticketGate.resolve({
        ticketId: "ticket-1",
        socketUrl: "wss://fixture.invalid/attempt",
        proof: "proof-1",
      }),
  };
}

function makeDeferredCapture() {
  const startGate = deferred<void>();
  let setActive!: () => void;
  const started = vi.fn();

  const createCapture = (
    options: UseKaraokeCaptureOptions,
  ): UseKaraokeCaptureResult => {
    const [state, setState] = createSignal<KaraokeCaptureState>({
      status: "idle",
      phase: "idle",
      micError: null,
      error: null,
    });
    setActive = () =>
      setState({
        status: "active",
        phase: "live",
        micError: null,
        error: null,
      });
    onCleanup(() => {});
    return {
      state,
      playbackGraph: {} as KaraokePlaybackGraph,
      playbackInterrupted: () => false,
      readyFor: (id) => options.enabled && id === options.ticketId,
      controls: {
        start: async () => {
          started();
          setState({
            status: "connecting",
            phase: "connecting",
            micError: null,
            error: null,
          });
          await startGate.promise;
          setActive();
        },
        abort() {},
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
    finishConnect: () => startGate.resolve(),
  };
}

// Ways first-tap Karaoke playback can fail on Safari:
// 1. Start waits for ticket, microphone and socket, so audio.play() runs
//    outside the tap and is rejected with NotAllowedError.
// 2. Priming leaks audible sound or queued play/pause/timeupdate events before
//    the take becomes active.
// 3. Sing again, Try again (start error or centered status), and Resume (open
//    take after reload or interrupted playback) miss the tap unlock or lose
//    the song position.
// 4. Try again after "Couldn't play audio" retries the audio element without
//    resuming a suspended AudioContext inside the tap.

test("Start unlocks the audio element inside the tap and plays without sound leaking beforehand", async () => {
  const player = installSafariPlayer();
  const { port, issueTicket } = makePagePort({ state: "none" });
  const capture = makeDeferredCapture();
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePage
          account="member-wallet"
          csrf="fixture-csrf"
          postId="song-1"
          title="Paper Moon"
          serviceMode="internal"
          signInPermission
          onExit={() => {}}
          port={port}
          createCapture={capture.createCapture}
        />
      ),
      host,
    ),
  );

  const startBtn = await vi.waitFor(() => {
    const btn = buttonNamed(host, "Start");
    expect(btn).toBeDefined();
    return btn!;
  });
  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);

  player.tap(startBtn);
  await waitMacrotasks();

  // Nothing audible while waiting for the ticket, microphone and socket.
  expect(audio.paused).toBe(true);
  expect(audio.muted).toBe(false);
  expect(audioState.audiblePlays).toBe(0);
  expect(audio.currentTime).toBe(0);

  issueTicket();
  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  capture.finishConnect();

  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks();
  expect(audio.paused).toBe(false);
  expect(audio.muted).toBe(false);
  expect(audio.currentTime).toBe(0);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Couldn’t play audio");
  expect(host.textContent).not.toContain("Playback stopped");
});

test("Sing again unlocks the element inside the tap and starts the new take at 0", async () => {
  const player = installSafariPlayer();
  const [status, setStatus] = createSignal<"ended" | "connecting" | "active">(
    "ended",
  );
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePracticeSurface
          title="Paper Moon"
          instrumentalAudioUrl="/fixture-instrumental.mp3"
          lines={lyricLines}
          singingStatus={status()}
          summary={{
            finalScore: 0.85,
            lyricsScore: 0.9,
            timingScore: 0.8,
            scoredLineCount: 1,
            uncertainLineCount: 0,
            timingTrend: "on_time",
          }}
          onExit={() => {}}
          onStartSinging={() => setStatus("connecting")}
        />
      ),
      host,
    ),
  );

  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);
  audio.currentTime = 12;

  const singAgainBtn = buttonNamed(host, "Sing again")!;
  expect(singAgainBtn).toBeDefined();
  player.tap(singAgainBtn);
  await waitMacrotasks();

  expect(audio.paused).toBe(true);
  expect(audio.muted).toBe(false);
  expect(audioState.audiblePlays).toBe(0);
  expect(audio.currentTime).toBe(0);

  setStatus("active");
  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks();
  expect(audio.paused).toBe(false);
  expect(audio.muted).toBe(false);
  expect(audio.currentTime).toBe(0);
  expect(host.textContent).not.toContain("Couldn’t play audio");
  expect(host.textContent).not.toContain("Playback stopped");
});

test("Try again after a start error unlocks the element inside the tap", async () => {
  const player = installSafariPlayer();
  const [status, setStatus] = createSignal<"idle" | "connecting" | "active">(
    "idle",
  );
  const [startError, setStartError] = createSignal<string | undefined>(
    "That didn’t work. Try again.",
  );
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePracticeSurface
          title="Paper Moon"
          instrumentalAudioUrl="/fixture-instrumental.mp3"
          lines={lyricLines}
          singingStatus={status()}
          startError={startError()}
          onStartSinging={() => {
            setStartError(undefined);
            setStatus("connecting");
          }}
        />
      ),
      host,
    ),
  );

  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);
  const retryBtn = buttonNamed(host, "Try again")!;
  expect(retryBtn).toBeDefined();

  player.tap(retryBtn);
  await waitMacrotasks();
  expect(audio.paused).toBe(true);
  expect(audioState.audiblePlays).toBe(0);

  setStatus("active");
  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks();
  expect(audio.paused).toBe(false);
  expect(host.textContent).not.toContain("Couldn’t play audio");
  expect(host.textContent).not.toContain("Playback stopped");
});

test("Try again on a centered scoring failure unlocks the element inside the tap", async () => {
  const player = installSafariPlayer();
  const [status, setStatus] = createSignal<"error" | "connecting" | "active">(
    "error",
  );
  const [failed, setFailed] = createSignal(true);
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePracticeSurface
          title="Paper Moon"
          instrumentalAudioUrl="/fixture-instrumental.mp3"
          lines={lyricLines}
          singingStatus={status()}
          centeredStatus={
            failed()
              ? {
                  title: "Scoring stopped. Start again.",
                  tone: "retryable",
                  error: true,
                }
              : undefined
          }
          centeredStatusAction={
            failed() ? { label: "Try again", armsPlayback: true } : undefined
          }
          onStartSinging={() => {
            setFailed(false);
            setStatus("connecting");
          }}
        />
      ),
      host,
    ),
  );

  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);
  const retryBtn = buttonNamed(host, "Try again")!;
  expect(retryBtn).toBeDefined();

  player.tap(retryBtn);
  await waitMacrotasks();
  expect(audio.paused).toBe(true);
  expect(audioState.audiblePlays).toBe(0);

  setStatus("active");
  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks();
  expect(audio.paused).toBe(false);
  expect(host.textContent).not.toContain("Couldn’t play audio");
  expect(host.textContent).not.toContain("Playback stopped");
});

test("Resume on a continued take after reload unlocks inside the tap and keeps the resumed position", async () => {
  const player = installSafariPlayer();
  const { port } = makePagePort({
    state: "open",
    ticket: { body: { ticketId: "open-ticket" } },
    socketUrl: "wss://fixture.invalid/attempt",
    proof: "proof-open",
    elapsedMs: 5000,
  });
  const capture = makeDeferredCapture();
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePage
          account="member-wallet"
          csrf="fixture-csrf"
          postId="song-1"
          title="Paper Moon"
          serviceMode="internal"
          signInPermission
          onExit={() => {}}
          port={port}
          createCapture={capture.createCapture}
        />
      ),
      host,
    ),
  );

  const resumeBtn = await vi.waitFor(() => {
    const btn = buttonNamed(host, "Resume");
    expect(btn).toBeDefined();
    return btn!;
  });
  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);
  Object.defineProperty(audio, "duration", { configurable: true, value: 60 });
  Object.defineProperty(audio, "readyState", { configurable: true, value: 0 });

  player.tap(resumeBtn);
  await waitMacrotasks();

  // Priming must stay silent and must not wipe the resumed progress position.
  expect(audio.paused).toBe(true);
  expect(audio.muted).toBe(false);
  expect(audioState.audiblePlays).toBe(0);
  const progress = host.querySelector('[role="progressbar"]');
  expect(Number(progress?.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(
    5000,
  );

  await vi.waitFor(() => expect(capture.started).toHaveBeenCalledOnce());
  Object.defineProperty(audio, "readyState", { configurable: true, value: 3 });
  audio.dispatchEvent(new Event("canplay"));
  expect(audio.currentTime).toBeGreaterThanOrEqual(5);

  capture.finishConnect();
  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks();
  expect(audio.paused).toBe(false);
  expect(audio.muted).toBe(false);
  expect(audio.currentTime).toBeGreaterThanOrEqual(5);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Couldn’t play audio");
  expect(host.textContent).not.toContain("Playback stopped");
});

test("Resume after an interruption unlocks inside the tap and keeps the held position across async resume", async () => {
  const player = installSafariPlayer();
  const [interrupted, setInterrupted] = createSignal(true);
  const resumeGate = deferred<boolean>();
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePracticeSurface
          title="Paper Moon"
          instrumentalAudioUrl="/fixture-instrumental.mp3"
          lines={lyricLines}
          singingStatus="active"
          playbackInterrupted={interrupted()}
          onResumePlayback={async () => {
            const ok = await resumeGate.promise;
            if (ok) setInterrupted(false);
            return ok;
          }}
        />
      ),
      host,
    ),
  );

  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);
  audio.currentTime = 12.5;

  const resumeBtn = buttonNamed(host, "Resume")!;
  expect(resumeBtn).toBeDefined();
  player.tap(resumeBtn);
  await waitMacrotasks();

  expect(audio.paused).toBe(true);
  expect(audio.muted).toBe(false);
  expect(audioState.audiblePlays).toBe(0);
  expect(audio.currentTime).toBe(12.5);

  resumeGate.resolve(true);
  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks();
  expect(audio.paused).toBe(false);
  expect(audio.muted).toBe(false);
  expect(audio.currentTime).toBe(12.5);
  expect(host.textContent).not.toContain("Couldn’t play audio");
  expect(host.textContent).not.toContain("Playback stopped");
});

test("Try again after Couldn’t play audio resumes a suspended sound engine inside the tap", async () => {
  const player = installSafariPlayer();
  let contextState: AudioContextState = "suspended";
  const resumeInTap: boolean[] = [];
  const context = new EventTarget();
  const transition = (next: AudioContextState) => {
    contextState = next;
    context.dispatchEvent(new Event("statechange"));
  };
  Object.assign(context, {
    destination: {},
    resume: vi.fn(async () => {
      const allowed = player.isInTap();
      resumeInTap.push(allowed);
      if (!allowed) {
        throw new DOMException("User activation required", "NotAllowedError");
      }
      transition("running");
    }),
    close: async () => transition("closed"),
    createMediaElementSource: () => ({ connect() {}, disconnect() {} }),
  });
  Object.defineProperty(context, "state", { get: () => contextState });

  const sockets: MemorySocket[] = [];
  let graph!: KaraokePlaybackGraph;
  let capture!: UseKaraokeCaptureResult;
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(() => {
      capture = useKaraokeCapture(
        {
          enabled: true,
          ticketId: "ticket-1",
          openSocket: () => {
            const socket = new MemorySocket();
            sockets.push(socket);
            return socket;
          },
        },
        {
          createPlaybackGraph: (onInterrupted) =>
            (graph = new KaraokePlaybackGraph(
              () => context as AudioContext,
              onInterrupted,
            )),
          createController: (options) =>
            createKaraokeCaptureController({
              ...options,
              createCaptureEngine: () => ({
                start: async () => {
                  graph.acquire();
                },
                activate: async (stamp?: number) => stamp ?? 1000,
                captureClockMs: () => 1000,
                deactivateAndFlush: async () => {},
                stop: async () => {},
              }),
            }),
        },
      );
      return (
        <KaraokePracticeSurface
          title="Paper Moon"
          instrumentalAudioUrl="/fixture-instrumental.mp3"
          lines={lyricLines}
          singingStatus={capture.state()?.status ?? "idle"}
          playbackInterrupted={capture.playbackInterrupted()}
          onPlaybackElement={capture.controls.attachPlaybackElement}
          onResumePlayback={capture.controls.resumePlayback}
          onStartSinging={(ms) => {
            void capture.controls.start(ms);
          }}
          onPlay={capture.controls.notePlay}
          onPause={capture.controls.notePause}
          onTimeChange={capture.controls.noteTime}
        />
      );
    }, host),
  );

  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);
  audioState.refuseNextAudible = true;

  player.tap(buttonNamed(host, "Start")!);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  sockets[0]!.ready();

  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn’t play audio",
    ),
  );
  expect(contextState).toBe("suspended");

  const retryBtn = buttonNamed(host, "Try again")!;
  expect(retryBtn).toBeDefined();
  player.tap(retryBtn);

  await vi.waitFor(() => expect(contextState).toBe("running"));
  await vi.waitFor(() => expect(audio.paused).toBe(false));
  expect(resumeInTap).toEqual([true]);
  expect(audio.muted).toBe(false);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("queued browser events from tap priming do not interrupt playback when active arrives immediately", async () => {
  const player = installSafariPlayer();
  const [status, setStatus] = createSignal<"idle" | "connecting" | "active">(
    "idle",
  );
  const onPause = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  cleanups.push(
    render(
      () => (
        <KaraokePracticeSurface
          title="Paper Moon"
          instrumentalAudioUrl="/fixture-instrumental.mp3"
          lines={lyricLines}
          singingStatus={status()}
          onStartSinging={() => {
            setStatus("connecting");
            // Becomes active in a microtask: outside the tap, before queued
            // macrotask play/timeupdate/pause events from priming fire.
            queueMicrotask(() => setStatus("active"));
          }}
          onPause={onPause}
        />
      ),
      host,
    ),
  );

  const audio = host.querySelector("audio")!;
  const audioState = player.attach(audio);

  player.tap(buttonNamed(host, "Start")!);
  await vi.waitFor(() => expect(audioState.audiblePlays).toBe(1));
  await waitMacrotasks(30);

  expect(audio.paused).toBe(false);
  expect(audio.muted).toBe(false);
  expect(onPause).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Playback stopped");
  expect(host.textContent).not.toContain("Couldn’t play audio");
});
