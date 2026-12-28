// Behavioral integration coverage for camera startup deadlines, mounted preview
// reuse, zero-dimension retry, and cancellation cleanup.
// Mounts the real VideoComposerSurface, useCommunityVideoFlow, XState composer
// machine, VideoComposerMedia, and startOriginalVideoCapture with landscape
// 2560x1440 tracks. Only browser media/WebCodecs primitives missing in jsdom
// are provided.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mediaClient } from "../src/media/client.ts";
import {
  useCommunityVideoFlow,
  type VideoComposerPorts,
} from "../src/media/video-flow.ts";
import { VideoComposerSurface } from "../src/media/reference/src/features/posts/video-submission/video-composer-surface.tsx";
import type { GuideAudio } from "../src/media/reference/src/features/posts/video-submission/video-composer-media.ts";
import {
  VideoCaptureError,
  videoAdmissionProblem,
} from "../src/media/reference/src/features/posts/video-submission/capture-failure.ts";

const STARTUP_DEADLINE_MS = 5_000;
const SONG_POST_ID = "0x" + "1".repeat(64);
const COMMUNITY_ID = "0x" + "2".repeat(64);
const ACCOUNT_ID = "account-camera-startup";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

class FakeMediaStreamTrack extends EventTarget {
  readonly kind: "video" | "audio";
  readyState: "live" | "ended" = "live";
  stopCalls = 0;
  private readonly settings: MediaTrackSettings;

  constructor(kind: "video" | "audio", settings: MediaTrackSettings) {
    super();
    this.kind = kind;
    this.settings = settings;
  }

  getSettings(): MediaTrackSettings {
    return this.settings;
  }

  stop() {
    this.stopCalls += 1;
    this.readyState = "ended";
  }
}

function createFakeTrack(
  kind: "video" | "audio",
  settings: MediaTrackSettings,
): FakeMediaStreamTrack {
  return new FakeMediaStreamTrack(kind, settings);
}

function createLandscapeStream() {
  const video = createFakeTrack("video", { width: 2560, height: 1440 });
  const audio = createFakeTrack("audio", {
    channelCount: 1,
    sampleRate: 48_000,
  });
  const stream = {
    getTracks: () => [video, audio],
    getVideoTracks: () => [video],
    getAudioTracks: () => [audio],
  } as unknown as MediaStream;
  return { stream, video, audio };
}

class FakeVideoFrame {
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly timestamp: number;
  readonly duration: number | null;
  readonly format = "RGBA";
  readonly colorSpace = {};
  closed = false;

  constructor(
    source: HTMLCanvasElement | FakeVideoFrame,
    init?: { timestamp?: number; duration?: number },
  ) {
    this.codedWidth =
      source instanceof FakeVideoFrame ? source.codedWidth : source.width;
    this.codedHeight =
      source instanceof FakeVideoFrame ? source.codedHeight : source.height;
    this.displayWidth = this.codedWidth;
    this.displayHeight = this.codedHeight;
    this.timestamp = init?.timestamp ?? 0;
    this.duration = init?.duration ?? null;
  }

  clone() {
    return new FakeVideoFrame(this, {
      timestamp: this.timestamp,
      duration: this.duration ?? undefined,
    });
  }

  close() {
    this.closed = true;
  }
}

class FakeEncoder extends EventTarget {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  encodeQueueSize = 0;
  static async isConfigSupported(config: unknown) {
    return { supported: true, config };
  }
  configure() {
    this.state = "configured";
  }
  encode() {}
  async flush() {}
  close() {
    this.state = "closed";
  }
}

class FakeMediaStreamTrackProcessor {
  readonly readable: ReadableStream<never>;
  constructor() {
    this.readable = new ReadableStream<never>({
      start() {},
      cancel() {},
    });
  }
}

class FakeWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage() {}
  terminate() {}
}

interface PlayAttempt {
  readonly element: HTMLVideoElement;
  readonly isConnected: boolean;
  readonly playDeferred: ReturnType<typeof deferred<void>>;
  pauseCalls: number;
}

interface HarnessOptions {
  readonly rejectRemote?: boolean;
  readonly lateDuration?: boolean | "silent" | "expired" | "changed" | "error";
  readonly onVideoPlay: (attempt: PlayAttempt, index: number) => void;
  /** A computer: the composer takes a file and cannot record. */
  readonly computer?: boolean;
  readonly inspectFile?: NonNullable<VideoComposerPorts["device"]>["inspectFile"];
  readonly openPreview?: NonNullable<VideoComposerPorts["device"]>["openPreview"];
}

async function settleAsync(cycles = 6) {
  for (let index = 0; index < cycles; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    flush();
  }
}

async function waitUntil(condition: () => boolean, label: string) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    flush();
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function findButton(host: HTMLElement, label: string) {
  return [...host.querySelectorAll("button")].find(
    (node) =>
      node.getAttribute("aria-label") === label ||
      node.textContent?.trim() === label,
  );
}

function isInert(node: Element | null) {
  if (!node) return true;
  let current: Element | null = node;
  while (current) {
    if (
      current.hasAttribute("inert") ||
      (current as HTMLElement).inert === true
    )
      return true;
    current = current.parentElement;
  }
  return false;
}

const disposers: (() => void)[] = [];
let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  visibility = "visible";
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility,
  );
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: query.includes("pointer: coarse"),
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        onchange: null,
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("MediaStreamTrack", FakeMediaStreamTrack);
  vi.stubGlobal("VideoFrame", FakeVideoFrame);
  vi.stubGlobal("VideoEncoder", FakeEncoder);
  vi.stubGlobal("AudioEncoder", FakeEncoder);
  vi.stubGlobal("MediaStreamTrackProcessor", FakeMediaStreamTrackProcessor);
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function mountCaptureHarness(options: HarnessOptions) {
  const streams: ReturnType<typeof createLandscapeStream>[] = [];
  const playAttempts: PlayAttempt[] = [];
  const drawImage = vi.fn();
  const captureStream = vi.fn(() => {
    const track = createFakeTrack("video", { width: 720, height: 1280 });
    return {
      getTracks: () => [track],
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
    } as unknown as MediaStream;
  });

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
  );
  Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
    configurable: true,
    value: captureStream,
  });
  disposers.push(() => {
    delete (HTMLCanvasElement.prototype as { captureStream?: unknown })
      .captureStream;
  });

  const getUserMedia = vi.fn(async () => {
    const created = createLandscapeStream();
    streams.push(created);
    return created.stream;
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  disposers.push(() => {
    delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  });

  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    for (const attempt of playAttempts) {
      if (attempt.element === this) attempt.pauseCalls += 1;
    }
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this instanceof HTMLVideoElement) {
      const attempt: PlayAttempt = {
        element: this,
        isConnected: this.isConnected,
        playDeferred: deferred<void>(),
        pauseCalls: 0,
      };
      const index = playAttempts.push(attempt) - 1;
      options.onVideoPlay(attempt, index);
      return attempt.playDeferred.promise;
    }
    return Promise.resolve();
  });

  let guideReleases = 0;
  let guidePauses = 0;
  let guidePlays = 0;
  const createGuideAudio = (url: string): GuideAudio => {
    const listeners = new Map<string, Set<() => void>>();
    return {
      currentTime: 0,
      readyState: 4,
      play: async () => {
        guidePlays += 1;
        if (options.rejectRemote && url.startsWith("https:"))
          throw new DOMException("Unsupported stream", "NotSupportedError");
        for (const listener of listeners.get("playing") ?? []) listener();
      },
      pause: () => {
        guidePauses += 1;
      },
      addEventListener: (type, listener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type, listener) => {
        listeners.get(type)?.delete(listener);
      },
    };
  };

  let exits = 0;
  const ports: VideoComposerPorts = {
    storage: {
      exclusive: (work) => work(),
      load: async () => null,
      save: async () => {},
      remove: async () => {},
    },
    songReader: async (request) => {
      if (request.kind !== "post") throw new Error("Post request required");
      return {
        postId: request.postId,
        title: "Fixture Song",
        audioUrl: options.rejectRemote
          ? "https://community.example/song.mp3"
          : "blob:fixture-song",
      };
    },
    songPicker: async () => ({
      nextCursor: null,
      songs: [
        {
          postId: SONG_POST_ID,
          title: "Fixture Song",
          artist: "",
          artworkSrc: null,
        },
        {
          postId: "0x" + "9".repeat(64),
          title: "Other Song",
          artist: "",
          artworkSrc: null,
        },
      ],
    }),
    songPreflight: async (request) => ({
      state: "ready",
      song_post_id: request.body.song_post_id,
      audio_revision: 1,
      canonical_duration_samples: 30 * 48_000,
      interval_policy: {
        min_clip_duration_samples: 3 * 48_000,
        max_clip_duration_samples: 15 * 48_000,
        sample_rate_hz: 48_000,
      },
      interval: request.body.interval ? { accepted: true } : null,
    }),
    prepareGuideSource: async () => ({
      url: "blob:prepared-guide",
      blob: new Blob(["guide"]),
      release: () => {
        guideReleases += 1;
      },
    }),
    resolveSong: async () => {
      throw new Error("Publishing is outside camera startup coverage");
    },
    device: {
      createGuideAudio,
      ...(options.inspectFile ? { inspectFile: options.inspectFile } : {}),
      ...(options.openPreview ? { openPreview: options.openPreview } : {}),
    },
  };

  const host = document.createElement("div");
  document.body.append(host);
  const client = mediaClient(
    () => "csrf-fixture",
    async () => {
      throw new Error("No network calls expected");
    },
  );

  function Harness() {
    const flow = useCommunityVideoFlow({
      accountId: ACCOUNT_ID,
      communityId: COMMUNITY_ID,
      client,
      ports,
      onExit: () => {
        exits += 1;
      },
    });
    return (
      <VideoComposerSurface
        flow={flow}
        communityId={COMMUNITY_ID}
        songReader={ports.songReader}
        songPicker={ports.songPicker}
        initialSong={{ postId: SONG_POST_ID, communityId: COMMUNITY_ID }}
        createGuideAudio={createGuideAudio}
        onExit={() => {
          exits += 1;
        }}
      />
    );
  }

  const dispose = render(() => <Harness />, host);
  disposers.push(dispose);
  const harness = {
    host,
    dispose,
    streams,
    playAttempts,
    drawImage,
    captureStream,
    getUserMedia,
    guideReleases: () => guideReleases,
    guidePauses: () => guidePauses,
    guidePlays: () => guidePlays,
    exits: () => exits,
  };

  await settleAsync();
  const previewAudio = host.querySelector("audio");
  expect(previewAudio, "Song excerpt audio element").not.toBeNull();
  Object.defineProperty(previewAudio!, "duration", {
    configurable: true,
    value: options.lateDuration ? 0 : 30,
  });
  previewAudio!.dispatchEvent(new Event("loadedmetadata"));
  if (options.lateDuration) {
    await settleAsync();
    expect(host.textContent).not.toContain("This song’s length couldn’t load.");
    expect(findButton(host, "Next")?.disabled ?? true).toBe(true);
    if (options.lateDuration === true) {
      Object.defineProperty(previewAudio!, "duration", { value: 30 });
      previewAudio!.dispatchEvent(new Event("loadeddata"));
    } else {
      previewAudio!.dispatchEvent(new Event("loadeddata"));
      previewAudio!.dispatchEvent(new Event("canplay"));
      await vi.advanceTimersByTimeAsync(450);
      expect(findButton(host, "Next")?.disabled ?? true).toBe(true);
      if (options.lateDuration === "changed") {
        const back = findButton(host, "Back");
        expect(back).toBeDefined();
        back!.click();
        await settleAsync();
        findButton(host, "Play Other Song")!.click();
        await settleAsync();
        findButton(host, "Next")!.click();
        await settleAsync();
        expect(host.textContent).not.toContain("This song’s length couldn’t load.");
      }
      if (options.lateDuration === "expired") {
        await vi.advanceTimersByTimeAsync(4_549);
        expect(host.textContent).not.toContain("This song’s length couldn’t load.");
        await vi.advanceTimersByTimeAsync(1);
        await settleAsync();
        expect(host.textContent).toContain("This song’s length couldn’t load.");
      }
      if (options.lateDuration === "error")
        previewAudio!.dispatchEvent(new Event("error"));
      Object.defineProperty(previewAudio!, "duration", { value: 30 });
      await vi.advanceTimersByTimeAsync(1_000);
      if (options.lateDuration !== "silent") {
        expect(findButton(host, "Next")?.disabled ?? true).toBe(true);
        expect(host.textContent?.includes("That audio couldn’t be played")).toBe(
          options.lateDuration === "error",
        );
        return harness;
      }
    }
  }
  await settleAsync();
  await vi.advanceTimersByTimeAsync(1_000);
  await waitUntil(() => {
    const button = findButton(host, "Next");
    return Boolean(button && !button.disabled);
  }, "enabled Next button");

  const nextButton = findButton(host, "Next");
  expect(nextButton, "Next button on song sheet").toBeDefined();
  expect(nextButton!.disabled).toBe(false);
  nextButton!.click();
  if (options.computer) {
    await waitUntil(() => Boolean(findButton(host, "Choose a video")), "upload screen");
    return harness;
  }
  // A preview that cannot open leaves no stream to wait for.
  if (options.openPreview) return harness;
  await waitUntil(
    () => Boolean(findButton(host, "Start recording")) && streams.length === 1,
    "capture screen and preview stream",
  );

  const startButton = findButton(host, "Start recording");
  expect(startButton, "Start recording button on capture screen").toBeDefined();
  expect(isInert(startButton!)).toBe(false);
  expect(streams).toHaveLength(1);

  return harness;
}

function setVideoFrameReady(
  element: HTMLVideoElement,
  width: number,
  height: number,
  readyState = 3,
) {
  Object.defineProperty(element, "videoWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(element, "videoHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(element, "readyState", {
    configurable: true,
    value: readyState,
  });
}

test("hung preview startup times out, cleans timers, blocks late revival, restores usable controls, and retries cleanly via CanvasSource", async () => {
  const harness = await mountCaptureHarness({
    onVideoPlay(attempt, index) {
      // Index 0: initial preview bind (resolves with zero pixels).
      // Index 1: first Start recording attempt on mounted viewfinder (hangs).
      // Index 2+: recovered preview stream for Retry (delivers 2560x1440 pixels).
      if (index === 0) {
        attempt.playDeferred.resolve();
      } else if (index >= 2) {
        setVideoFrameReady(attempt.element, 2560, 1440, 3);
        attempt.playDeferred.resolve();
      }
    },
  });

  // First attempt: viewfinder startup hangs without delivering pixels.
  findButton(harness.host, "Start recording")!.click();
  await waitUntil(
    () => harness.playAttempts.length >= 2,
    "first camera startup play attempt",
  );

  expect(harness.playAttempts.every((entry) => entry.isConnected)).toBe(true);
  const firstStartAttempt = harness.playAttempts[1]!;
  expect(firstStartAttempt.element.srcObject).toBe(harness.streams[0]!.stream);
  expect(isInert(findButton(harness.host, "Start recording")!)).toBe(true);
  expect(vi.getTimerCount()).toBeGreaterThan(0);

  // Advance to the startup deadline.
  await vi.advanceTimersByTimeAsync(STARTUP_DEADLINE_MS);
  await settleAsync();

  // Tracks, guide, and startup timer are cleaned up and a fresh preview opens.
  expect(harness.streams[0]!.video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(harness.streams[0]!.audio.stopCalls).toBeGreaterThanOrEqual(1);
  expect(harness.guideReleases()).toBe(1);
  expect(harness.guidePauses()).toBeGreaterThanOrEqual(1);
  expect(vi.getTimerCount()).toBe(0);

  // Controls are restored and usable with a clear timeout notice.
  expect(harness.host.textContent).toContain("did not start in time");
  const retryStart = findButton(harness.host, "Start recording");
  const uploadButton = findButton(harness.host, "Upload");
  const closeButton = findButton(harness.host, "Close video capture");
  expect(retryStart).toBeDefined();
  expect(uploadButton).toBeDefined();
  expect(closeButton).toBeDefined();
  expect(isInert(retryStart!)).toBe(false);
  expect(isInert(uploadButton!)).toBe(false);
  expect(isInert(closeButton!)).toBe(false);

  // Late completion of the abandoned first play() must not draw, capture, or revive.
  firstStartAttempt.playDeferred.resolve();
  await settleAsync();

  expect(harness.drawImage).not.toHaveBeenCalled();
  expect(harness.captureStream).not.toHaveBeenCalled();
  expect(findButton(harness.host, "Stop recording")).toBeUndefined();
  expect(harness.guidePlays()).toBe(1); // Only checkPlayback ran; guide playback never started.

  // Clean retry succeeds on the mounted viewfinder using CanvasSource (no detached video or captureStream).
  retryStart!.click();
  await waitUntil(
    () => Boolean(findButton(harness.host, "Stop recording")),
    "Stop recording button after clean retry",
  );

  expect(harness.playAttempts.every((entry) => entry.isConnected)).toBe(true);
  expect(harness.drawImage).toHaveBeenCalled();
  expect(harness.captureStream).not.toHaveBeenCalled();
  const stopButton = findButton(harness.host, "Stop recording");
  expect(stopButton, "Stop recording button after clean retry").toBeDefined();
  expect(isInert(stopButton!)).toBe(false);

  // Teardown cleans the active retry session and leaves zero timers.
  harness.dispose();
  await settleAsync();
  expect(vi.getTimerCount()).toBe(0);
});

test("hiding the page during hung startup cancels immediately, clears timers, ignores late play, and keeps exit usable", async () => {
  const harness = await mountCaptureHarness({
    onVideoPlay(attempt, index) {
      if (index === 0) attempt.playDeferred.resolve();
    },
  });

  findButton(harness.host, "Start recording")!.click();
  await waitUntil(
    () => harness.playAttempts.length >= 2,
    "hung startup play attempt",
  );

  const hungAttempt = harness.playAttempts[1]!;
  expect(vi.getTimerCount()).toBeGreaterThan(0);

  // Cancel before the startup deadline via visibility change.
  await vi.advanceTimersByTimeAsync(1_000);
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await settleAsync();

  expect(vi.getTimerCount()).toBe(0);
  expect(harness.streams[0]!.video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(harness.streams[0]!.audio.stopCalls).toBeGreaterThanOrEqual(1);
  expect(harness.guideReleases()).toBe(1);

  // Late play resolution must not revive the cancelled startup.
  setVideoFrameReady(hungAttempt.element, 2560, 1440, 3);
  hungAttempt.playDeferred.resolve();
  await settleAsync();

  expect(harness.drawImage).not.toHaveBeenCalled();
  expect(harness.captureStream).not.toHaveBeenCalled();
  expect(findButton(harness.host, "Stop recording")).toBeUndefined();

  // Returning to visible restores usable capture controls, including Close.
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await settleAsync();

  const closeButton = findButton(harness.host, "Close video capture");
  expect(closeButton).toBeDefined();
  expect(isInert(closeButton!)).toBe(false);
  closeButton!.click();
  expect(harness.exits()).toBe(1);
});

test("unmounting during hung startup clears timers and suppresses late rejection or revival", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  disposers.push(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  const harness = await mountCaptureHarness({
    onVideoPlay(attempt, index) {
      if (index === 0) attempt.playDeferred.resolve();
    },
  });

  findButton(harness.host, "Start recording")!.click();
  await waitUntil(
    () => harness.playAttempts.length >= 2,
    "hung startup play before unmount",
  );

  const hungAttempt = harness.playAttempts[1]!;
  expect(vi.getTimerCount()).toBeGreaterThan(0);

  // Dispose composer before timeout expires.
  harness.dispose();
  await settleAsync();

  expect(vi.getTimerCount()).toBe(0);
  expect(harness.streams[0]!.video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(harness.streams[0]!.audio.stopCalls).toBeGreaterThanOrEqual(1);
  expect(harness.guideReleases()).toBe(1);

  // Late rejection after unmount must not surface as unhandled or revive anything.
  hungAttempt.playDeferred.reject(
    new DOMException("Late play error", "AbortError"),
  );
  await settleAsync();

  expect(unhandled).toHaveLength(0);
  expect(harness.drawImage).not.toHaveBeenCalled();
  expect(harness.captureStream).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("song duration arriving on loadeddata without durationchange unlocks capture", async () => {
  await mountCaptureHarness({
    lateDuration: true,
    onVideoPlay(attempt) {
      attempt.playDeferred.resolve();
    },
  });
});

test("a rejected remote stream must play from the verified guide before capture", async () => {
  const harness = await mountCaptureHarness({
    rejectRemote: true,
    onVideoPlay(attempt) {
      attempt.playDeferred.resolve();
    },
  });
  expect(harness.guidePlays()).toBe(2);
  expect(harness.guidePauses()).toBe(2);
  expect(harness.guideReleases()).toBe(1);
});

test("a positive duration after canplay without a media event unlocks capture", async () => {
  await mountCaptureHarness({
    lateDuration: "silent",
    onVideoPlay(attempt) { attempt.playDeferred.resolve(); },
  });
});

test.each(["changed", "expired", "error"] as const)(
  "late duration cannot revive a song after %s",
  async lateDuration => {
    const harness = await mountCaptureHarness({
      lateDuration,
      onVideoPlay(attempt) { attempt.playDeferred.resolve(); },
    });
    expect(harness.streams).toHaveLength(0);
  },
);

// A refused file must not tell the viewer to record on a screen that only takes
// a file. Phones record on the composer screen; computers cannot.
test.each([
  ["a phone", "records", "This video’s format isn’t supported. Record it here or choose another."],
  ["a computer", "takes files", "This video’s format isn’t supported. Choose another."],
  ["a phone whose browser cannot record", "cannot record", "This video’s format isn’t supported. Choose another."],
] as const)("a refused video format on %s offers only what the screen can do", async (_device, kind, copy) => {
  const computer = kind === "takes files";
  if (computer) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
  }
  const harness = await mountCaptureHarness({
    computer,
    ...(kind === "cannot record"
      ? {
          openPreview: async () => {
            throw new VideoCaptureError("capability_unavailable", "This browser can’t record video. Upload a video instead.");
          },
        }
      : {}),
    onVideoPlay: (attempt) => attempt.playDeferred.resolve(),
    inspectFile: async (_file, inspectOptions) => {
      throw new VideoCaptureError("invalid_media", videoAdmissionProblem({
        container: "video/quicktime",
        hasVideo: true,
        hasAudio: true,
        videoCodec: "hevc",
        audioCodec: "aac",
        width: 1080,
        height: 1920,
        averageFrameRate: 30,
        durationSeconds: 10,
        maxDurationSeconds: 15,
        canRecord: inspectOptions?.canRecord,
      })!);
    },
  });
  if (kind === "cannot record") {
    await waitUntil(() => /can’t record video/.test(harness.host.textContent!), "recording unavailable");
  }
  const picker = harness.host.querySelector<HTMLInputElement>('input[type="file"][accept*="quicktime"]')!;
  Object.defineProperty(picker, "files", {
    configurable: true,
    value: [new File(["video"], "clip.mov", { type: "video/quicktime" })],
  });
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await waitUntil(() => /video format|video’s format/i.test(harness.host.textContent!), "refusal notice");
  // The refusal stays readable after the composer looks for a camera again.
  await settleAsync(30);
  expect(harness.host.textContent).toContain(copy);
});

test("Flip opens the other camera only after the first has closed, and the take uses it", async () => {
  const opened: { facing: string; stream: ReturnType<typeof createLandscapeStream>; firstStopped: number }[] = [];
  const harness = await mountCaptureHarness({
    onVideoPlay: (attempt) => {
      setVideoFrameReady(attempt.element, 2560, 1440, 3);
      attempt.playDeferred.resolve();
    },
    openPreview: async ({ facingMode }) => {
      const stream = createLandscapeStream();
      opened.push({ facing: facingMode, stream, firstStopped: opened[0]?.stream.video.stopCalls ?? 0 });
      return stream.stream;
    },
  });
  await waitUntil(() => Boolean(findButton(harness.host, "Flip")), "Flip");
  findButton(harness.host, "Flip")!.click();
  await waitUntil(() => opened.length === 2, "the other camera");
  expect(opened.map((each) => each.facing)).toEqual(["user", "environment"]);
  expect(opened[1]!.firstStopped).toBe(1);
  await waitUntil(() => harness.host.querySelector("video")?.srcObject === opened[1]!.stream.stream, "its picture");

  findButton(harness.host, "Start recording")!.click();
  await waitUntil(() => Boolean(findButton(harness.host, "Stop recording")), "a take");
  expect(opened).toHaveLength(2);
  expect(harness.getUserMedia).not.toHaveBeenCalled();
  expect(opened[1]!.stream.video.stopCalls).toBe(0);
  expect(findButton(harness.host, "Flip")).toBeUndefined();
});

test("a second camera that will not open brings the first one back", async () => {
  const facings: string[] = [];
  const harness = await mountCaptureHarness({
    onVideoPlay: (attempt) => attempt.playDeferred.resolve(),
    openPreview: async ({ facingMode }) => {
      facings.push(facingMode);
      if (facingMode === "environment") throw new DOMException("In use", "NotReadableError");
      return createLandscapeStream().stream;
    },
  });
  await waitUntil(() => Boolean(findButton(harness.host, "Flip")), "Flip");
  findButton(harness.host, "Flip")!.click();
  await waitUntil(() => facings.length === 3 && Boolean(findButton(harness.host, "Flip")), "the first camera again");
  expect(facings).toEqual(["user", "environment", "user"]);
  expect(isInert(findButton(harness.host, "Start recording")!)).toBe(false);
  expect(harness.host.textContent).not.toContain("can’t record video");
});
