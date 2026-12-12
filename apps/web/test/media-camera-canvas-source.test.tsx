// Fast behavioral coverage for landscape CanvasSource capture, bounded in-flight
// frame work, mounted preview reuse, zero-dimension retry, detached fallback,
// interruption/orientation/duration guards, and native portrait passthrough.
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
  measureVideoDuration,
  startOriginalVideoCapture,
  VideoCaptureError,
} from "../src/media/reference/src/features/posts/video-submission/capture.ts";
import {
  VIDEO_CAPTURE_START_TIMEOUT_MS,
  VIDEO_FRAME_DRAIN_TIMEOUT_MS,
} from "../src/media/reference/src/features/posts/video-submission/video-preparation-deadline.ts";

const SONG_POST_ID = "0x" + "1".repeat(64);
const COMMUNITY_ID = "0x" + "2".repeat(64);
const ACCOUNT_ID = "account-camera-canvas";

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
  settings: MediaTrackSettings;

  constructor(kind: "video" | "audio", settings: MediaTrackSettings) {
    super();
    this.kind = kind;
    this.settings = { ...settings };
  }

  getSettings(): MediaTrackSettings {
    return { ...this.settings };
  }

  stop() {
    this.stopCalls += 1;
    this.readyState = "ended";
  }

  endExternally() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

function createCameraStream(width: number, height: number) {
  const video = new FakeMediaStreamTrack("video", { width, height });
  const audio = new FakeMediaStreamTrack("audio", {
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

class FakeEncodedChunk {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly duration: number;
  readonly byteLength: number;
  private readonly bytes: Uint8Array;

  constructor(init: {
    type: "key" | "delta";
    timestamp: number;
    duration?: number;
    data: Uint8Array;
  }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration ?? 0;
    this.bytes = init.data;
    this.byteLength = init.data.byteLength;
  }

  copyTo(destination: BufferSource) {
    const view =
      destination instanceof ArrayBuffer
        ? new Uint8Array(destination)
        : new Uint8Array(
            destination.buffer,
            destination.byteOffset,
            destination.byteLength,
          );
    view.set(this.bytes);
  }
}

class FakeAudioData {
  readonly format: string;
  readonly sampleRate: number;
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly timestamp: number;
  readonly duration: number;
  closed = false;

  constructor(
    init:
      | number
      | {
          format?: string;
          sampleRate: number;
          numberOfFrames: number;
          numberOfChannels: number;
          timestamp: number;
        },
  ) {
    if (typeof init === "number") {
      this.format = "f32-planar";
      this.sampleRate = 48_000;
      this.numberOfFrames = 1024;
      this.numberOfChannels = 1;
      this.timestamp = init;
    } else {
      this.format = init.format ?? "f32-planar";
      this.sampleRate = init.sampleRate;
      this.numberOfFrames = init.numberOfFrames;
      this.numberOfChannels = init.numberOfChannels;
      this.timestamp = init.timestamp;
    }
    this.duration = Math.round(
      (this.numberOfFrames / this.sampleRate) * 1_000_000,
    );
  }

  allocationSize() {
    return this.numberOfFrames * 4;
  }

  copyTo(destination: BufferSource) {
    const view =
      destination instanceof ArrayBuffer
        ? new Uint8Array(destination)
        : new Uint8Array(
            destination.buffer,
            destination.byteOffset,
            destination.byteLength,
          );
    view.fill(0);
  }

  clone() {
    return new FakeAudioData({
      format: this.format,
      sampleRate: this.sampleRate,
      numberOfFrames: this.numberOfFrames,
      numberOfChannels: this.numberOfChannels,
      timestamp: this.timestamp,
    });
  }

  close() {
    this.closed = true;
  }
}

// Minimal valid avcC box payload (Baseline L3.1, 1 SPS + 1 PPS) and AAC-LC 48kHz mono ASC.
const FAKE_AVCC = new Uint8Array([
  1, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xe0, 0x1f, 0x01,
  0x00, 0x02, 0x68, 0xce,
]);
const FAKE_AAC_ASC = new Uint8Array([0x11, 0x88]);
const FAKE_NALU = new Uint8Array([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]);
const FAKE_AAC_FRAME = new Uint8Array([0x21, 0x10, 0x04, 0x60]);

interface VideoEncoderBehavior {
  blockOnEncodeCount?: number;
  errorOnEncodeCount?: number;
  emitChunks?: boolean;
}

let videoEncoderBehavior: VideoEncoderBehavior = {};
const createdVideoEncoders: FakeVideoEncoder[] = [];

class FakeVideoEncoder extends EventTarget {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  encodeQueueSize = 0;
  configured: VideoEncoderConfig | null = null;
  encodedTimestampsUs: number[] = [];
  flushCalls = 0;
  closeCalls = 0;
  private emittedConfig = false;
  private readonly callbacks: {
    output?: (chunk: unknown, meta?: unknown) => void;
    error?: (error: Error) => void;
  };

  constructor(callbacks: {
    output?: (chunk: unknown, meta?: unknown) => void;
    error?: (error: Error) => void;
  }) {
    super();
    this.callbacks = callbacks;
    createdVideoEncoders.push(this);
  }

  static async isConfigSupported(config: unknown) {
    return { supported: true, config };
  }

  configure(config: VideoEncoderConfig) {
    this.state = "configured";
    this.configured = config;
  }

  encode(frame: FakeVideoFrame, options?: { keyFrame?: boolean }) {
    this.encodedTimestampsUs.push(frame.timestamp);
    const count = this.encodedTimestampsUs.length;
    if (videoEncoderBehavior.errorOnEncodeCount === count) {
      this.callbacks.error?.(new DOMException("Simulated encoder failure", "EncodingError"));
      return;
    }
    if (videoEncoderBehavior.emitChunks && this.configured) {
      const chunk = new FakeEncodedChunk({
        type: count === 1 || options?.keyFrame ? "key" : "delta",
        timestamp: frame.timestamp,
        duration: frame.duration ?? 33_333,
        data: FAKE_NALU,
      });
      const meta = this.emittedConfig
        ? undefined
        : {
            decoderConfig: {
              codec: this.configured.codec,
              codedWidth: this.configured.width,
              codedHeight: this.configured.height,
              description: FAKE_AVCC,
            },
          };
      this.emittedConfig = true;
      this.callbacks.output?.(chunk, meta);
    }
    if (videoEncoderBehavior.blockOnEncodeCount === count) {
      this.encodeQueueSize = 4;
    }
  }

  releaseBackpressure() {
    this.encodeQueueSize = 0;
    this.dispatchEvent(new Event("dequeue"));
  }

  async flush() {
    this.flushCalls += 1;
  }

  close() {
    this.closeCalls += 1;
    this.state = "closed";
  }
}

class FakeAudioEncoder extends EventTarget {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  encodeQueueSize = 0;
  private configured: AudioEncoderConfig | null = null;
  private emittedConfig = false;
  private readonly callbacks: {
    output?: (chunk: unknown, meta?: unknown) => void;
    error?: (error: Error) => void;
  };

  constructor(callbacks?: {
    output?: (chunk: unknown, meta?: unknown) => void;
    error?: (error: Error) => void;
  }) {
    super();
    this.callbacks = callbacks ?? {};
  }

  static async isConfigSupported(config: unknown) {
    return { supported: true, config };
  }
  configure(config: AudioEncoderConfig) {
    this.state = "configured";
    this.configured = config;
  }
  encode(data: FakeAudioData) {
    if (videoEncoderBehavior.emitChunks && this.configured) {
      const chunk = new FakeEncodedChunk({
        type: "key",
        timestamp: data.timestamp,
        duration: data.duration,
        data: FAKE_AAC_FRAME,
      });
      const meta = this.emittedConfig
        ? undefined
        : {
            decoderConfig: {
              codec: this.configured.codec,
              sampleRate: this.configured.sampleRate,
              numberOfChannels: this.configured.numberOfChannels,
              description: FAKE_AAC_ASC,
            },
          };
      this.emittedConfig = true;
      this.callbacks.output?.(chunk, meta);
    }
  }
  async flush() {}
  close() {
    this.state = "closed";
  }
}

const processedTracks: MediaStreamTrack[] = [];
const audioStreamControllers: ReadableStreamDefaultController<FakeAudioData>[] = [];

class FakeMediaStreamTrackProcessor {
  readonly readable: ReadableStream<FakeAudioData>;
  constructor(init: { track: MediaStreamTrack }) {
    processedTracks.push(init.track);
    this.readable = new ReadableStream<FakeAudioData>({
      start(controller) {
        if (init.track.kind === "audio") {
          audioStreamControllers.push(controller);
        }
      },
      cancel() {},
    });
  }
}

class FakeWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage() {}
  terminate() {}
}

function setVideoReady(
  video: HTMLVideoElement,
  width: number,
  height: number,
  readyState: number,
  paused: boolean,
) {
  Object.defineProperty(video, "videoWidth", { configurable: true, value: width });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: height });
  Object.defineProperty(video, "readyState", { configurable: true, value: readyState });
  Object.defineProperty(video, "paused", { configurable: true, value: paused });
}

async function settleAsync(cycles = 8) {
  for (let i = 0; i < cycles; i += 1) {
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
  videoEncoderBehavior = {};
  createdVideoEncoders.length = 0;
  processedTracks.length = 0;
  audioStreamControllers.length = 0;
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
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
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
  disposers.push(() => {
    delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  });
  vi.stubGlobal("MediaStreamTrack", FakeMediaStreamTrack);
  vi.stubGlobal("VideoFrame", FakeVideoFrame);
  vi.stubGlobal("AudioData", FakeAudioData);
  vi.stubGlobal("EncodedVideoChunk", FakeEncodedChunk);
  vi.stubGlobal("EncodedAudioChunk", FakeEncodedChunk);
  vi.stubGlobal("VideoEncoder", FakeVideoEncoder);
  vi.stubGlobal("AudioEncoder", FakeAudioEncoder);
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

test("landscape capture reuses already-mounted preview and encodes portrait frames via CanvasSource without detached playback or captureStream", async () => {
  const drawImage = vi.fn();
  const captureStream = vi.fn();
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

  const playSpy = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  const { stream, video, audio } = createCameraStream(2560, 1440);
  const preview = document.createElement("video");
  preview.srcObject = stream;
  setVideoReady(preview, 1920, 1080, 3, false);
  document.body.append(preview);

  const failures: VideoCaptureError[] = [];
  const session = await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: (error) => failures.push(error),
    onLimit: () => {},
  });

  // Mounted playing preview with pixels needs no extra play() and no detached video.
  expect(playSpy).not.toHaveBeenCalled();
  expect(captureStream).not.toHaveBeenCalled();
  expect(processedTracks.filter((track) => track.kind === "video")).toHaveLength(0);

  // Advance across multiple 30fps frames and verify centered 9:16 crop + monotonic timestamps.
  await settleAsync();
  for (let i = 0; i < 6; i += 1) {
    await vi.advanceTimersByTimeAsync(40);
    await settleAsync(3);
  }

  expect(failures).toEqual([]);
  expect(createdVideoEncoders).toHaveLength(1);
  const encoder = createdVideoEncoders[0]!;
  expect(encoder.configured?.width).toBe(720);
  expect(encoder.configured?.height).toBe(1280);
  expect(encoder.encodedTimestampsUs.length).toBeGreaterThanOrEqual(4);
  for (let i = 1; i < encoder.encodedTimestampsUs.length; i += 1) {
    expect(encoder.encodedTimestampsUs[i]!).toBeGreaterThan(
      encoder.encodedTimestampsUs[i - 1]!,
    );
  }
  expect(drawImage).toHaveBeenCalledWith(
    preview,
    656.25,
    0,
    607.5,
    1080,
    0,
    0,
    720,
    1280,
  );

  // Cancel cleans up tracks, stops rAF/timers, and does not clear caller-owned preview.srcObject.
  await session.cancel();
  await settleAsync();
  expect(video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
  expect(preview.srcObject).toBe(stream);
  expect(vi.getTimerCount()).toBe(0);
});

test("a synchronous canvas frame error releases both tracks immediately", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D,
  );
  const { stream, video, audio } = createCameraStream(2560, 1440);
  const preview = document.createElement("video");
  setVideoReady(preview, 1920, 1080, 3, false);
  document.body.append(preview);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const failures: VideoCaptureError[] = [];
  await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: (error) => failures.push(error),
    onLimit: () => {},
  });
  await settleAsync();
  expect(preview.srcObject).toBe(stream);
  vi.stubGlobal("VideoFrame", class extends FakeVideoFrame {
    constructor(...args: ConstructorParameters<typeof FakeVideoFrame>) {
      super(...args);
      throw new DOMException("No pixels", "InvalidStateError");
    }
  });
  await vi.advanceTimersByTimeAsync(90);
  await settleAsync();
  expect(failures.map((e) => e.reason)).toEqual(["encoder_failed"]);
  expect(video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
  expect(preview.srcObject).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

test("a blocked video encoder stops live capture even before the user taps Stop", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D,
  );
  videoEncoderBehavior = { blockOnEncodeCount: 1 };
  const { stream, video, audio } = createCameraStream(2560, 1440);
  const preview = document.createElement("video");
  preview.srcObject = stream;
  setVideoReady(preview, 1920, 1080, 3, false);
  document.body.append(preview);
  const failures: VideoCaptureError[] = [];
  await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: (error) => failures.push(error),
    onLimit: () => {},
  });
  await settleAsync();
  await vi.advanceTimersByTimeAsync(VIDEO_FRAME_DRAIN_TIMEOUT_MS);
  await settleAsync();
  expect(failures.map((f) => f.reason)).toEqual(["encoder_failed"]);
  expect(video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
  createdVideoEncoders[0]!.releaseBackpressure();
  await settleAsync();
  expect(failures).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("CanvasSource frame work is strictly bounded to one in-flight frame and stop drain times out cleanly if encoder stalls", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  // Block backpressure on frame 1 so CanvasSource.add() stays pending.
  videoEncoderBehavior = { blockOnEncodeCount: 1 };

  const { stream, video, audio } = createCameraStream(2560, 1440);
  const preview = document.createElement("video");
  preview.srcObject = stream;
  setVideoReady(preview, 1920, 1080, 3, false);
  document.body.append(preview);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  disposers.push(() => process.off("unhandledRejection", onUnhandled));

  const session = await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: () => {},
    onLimit: () => {},
  });

  // Wait for frame 0 to reach encoder and enter backpressure.
  await settleAsync();
  expect(createdVideoEncoders).toHaveLength(1);
  const encoder = createdVideoEncoders[0]!;
  expect(encoder.encodedTimestampsUs).toHaveLength(1);
  const drawsAtBlock = drawImage.mock.calls.length;

  // Fire 10 animation frames while frame 0 is still in flight: no extra draws or encodes stack.
  for (let i = 0; i < 10; i += 1) {
    await vi.advanceTimersByTimeAsync(40);
    await settleAsync(2);
  }
  expect(encoder.encodedTimestampsUs).toHaveLength(1);
  expect(drawImage.mock.calls.length).toBe(drawsAtBlock);

  // Release backpressure once -> frame loop resumes, then block again on frame 2 to test stop() drain timeout.
  videoEncoderBehavior = { blockOnEncodeCount: 2 };
  encoder.releaseBackpressure();
  await settleAsync();
  await vi.advanceTimersByTimeAsync(50);
  await settleAsync();
  expect(encoder.encodedTimestampsUs).toHaveLength(2);

  // Call stop() while frame 2 is permanently blocked in flight.
  const stopResult = session.stop().then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  );
  await settleAsync(2);
  await vi.advanceTimersByTimeAsync(VIDEO_FRAME_DRAIN_TIMEOUT_MS);
  await settleAsync();

  const settled = await stopResult;
  expect(settled.ok).toBe(false);
  if (!settled.ok) {
    expect(settled.error).toBeInstanceOf(VideoCaptureError);
    expect((settled.error as VideoCaptureError).reason).toBe("encoder_failed");
    expect((settled.error as VideoCaptureError).message).toContain(
      "couldn’t finish",
    );
  }
  expect(video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(unhandled).toHaveLength(0);
});

test("zero-dimension preview frame failure stays retryable instead of trapping on capability_unavailable", async () => {
  const streams: ReturnType<typeof createCameraStream>[] = [];
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
  );
  const getUserMedia = vi.fn(async () => {
    const created = createCameraStream(2560, 1440);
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

  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  let videoPlayCount = 0;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this instanceof HTMLVideoElement) {
      videoPlayCount += 1;
      if (videoPlayCount <= 2) {
        // First preview + first Start resolve play() with zero dimensions.
        setVideoReady(this, 0, 0, 0, true);
      } else {
        // Recovered preview for Retry delivers real 1920x1080 pixels.
        setVideoReady(this, 1920, 1080, 3, false);
      }
    }
    return Promise.resolve();
  });

  const createGuideAudio = (): GuideAudio => ({
    currentTime: 0,
    readyState: 4,
    play: async () => {},
    pause: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  });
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
        audioUrl: "blob:fixture-song",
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
      release: () => {},
    }),
    resolveSong: async () => {
      throw new Error("Publishing is outside test scope");
    },
    device: { createGuideAudio },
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
      onExit: () => {},
    });
    return (
      <VideoComposerSurface
        flow={flow}
        communityId={COMMUNITY_ID}
        songReader={ports.songReader}
        songPicker={ports.songPicker}
        initialSong={{ postId: SONG_POST_ID, communityId: COMMUNITY_ID }}
        createGuideAudio={createGuideAudio}
        onExit={() => {}}
      />
    );
  }
  const dispose = render(() => <Harness />, host);
  disposers.push(dispose);

  await settleAsync();
  const previewAudio = host.querySelector("audio")!;
  Object.defineProperty(previewAudio, "duration", { configurable: true, value: 30 });
  previewAudio.dispatchEvent(new Event("loadedmetadata"));
  await settleAsync();
  await vi.advanceTimersByTimeAsync(1_000);
  await waitUntil(() => Boolean(findButton(host, "Next") && !findButton(host, "Next")!.disabled), "enabled Next");
  findButton(host, "Next")!.click();
  await waitUntil(() => streams.length === 1 && Boolean(findButton(host, "Start recording")), "preview 1");

  // Click Start while preview has 0x0 dimensions, then end track before frames arrive.
  findButton(host, "Start recording")!.click();
  await settleAsync();
  streams[0]!.video.endExternally();
  await settleAsync();

  // Must remain retryable (never trapped on "Recording isn't available here").
  expect(host.textContent).not.toContain("Recording isn’t available here");
  expect(host.textContent).toContain("usable frame");
  const retryStart = findButton(host, "Start recording");
  expect(retryStart).toBeDefined();
  expect(isInert(retryStart!)).toBe(false);
  expect(isInert(findButton(host, "Upload")!)).toBe(false);
  expect(isInert(findButton(host, "Close video capture")!)).toBe(false);
  await waitUntil(() => streams.length === 2, "recovered preview stream 2");

  // Clean retry succeeds on the recovered 1920x1080 preview.
  retryStart!.click();
  await waitUntil(() => Boolean(findButton(host, "Stop recording")), "Stop recording on retry");
  expect(drawImage).toHaveBeenCalled();

  dispose();
  await settleAsync();
  expect(vi.getTimerCount()).toBe(0);
});

test("mounted fallback without previewElement enforces startup deadline and cleans up element and tracks", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
  );
  const fallbackVideos: HTMLVideoElement[] = [];
  const pauseCalls: HTMLVideoElement[] = [];
  const playPending = deferred<void>();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this instanceof HTMLVideoElement) pauseCalls.push(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this instanceof HTMLVideoElement && this.isConnected && this.dataset.captureSource === "fallback") {
      fallbackVideos.push(this);
      return playPending.promise;
    }
    return Promise.resolve();
  });

  const { stream, video, audio } = createCameraStream(2560, 1440);
  const pendingCapture = startOriginalVideoCapture({
    stream,
    onFailure: () => {},
    onLimit: () => {},
  }).then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  );

  await waitUntil(() => fallbackVideos.length === 1, "fallback video play");
  await vi.advanceTimersByTimeAsync(VIDEO_CAPTURE_START_TIMEOUT_MS);
  await settleAsync();

  const result = await pendingCapture;
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBeInstanceOf(VideoCaptureError);
    expect((result.error as VideoCaptureError).reason).toBe("startup_timeout");
  }
  expect(fallbackVideos[0]!.isConnected).toBe(false);
  expect(pauseCalls).toContain(fallbackVideos[0]!);
  expect(fallbackVideos[0]!.srcObject).toBeNull();
  expect(video.stopCalls).toBeGreaterThanOrEqual(1);
  expect(audio.stopCalls).toBeGreaterThanOrEqual(1);

  // Late play settlement must not draw or revive.
  setVideoReady(fallbackVideos[0]!, 1920, 1080, 3, false);
  playPending.resolve();
  await settleAsync();
  expect(drawImage).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("CanvasSource recording enforces visibility interruption, orientation loss, duration limit, encoder failure, and keeps native portrait passthrough", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  // 1. Visibility hidden interrupts CanvasSource recording and cleans up immediately.
  {
    const { stream, video, audio } = createCameraStream(2560, 1440);
    const preview = document.createElement("video");
    preview.srcObject = stream;
    setVideoReady(preview, 1920, 1080, 3, false);
    document.body.append(preview);
    const failures: VideoCaptureError[] = [];
    await startOriginalVideoCapture({
      stream,
      previewElement: preview,
      onFailure: (error) => failures.push(error),
      onLimit: () => {},
    });
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await settleAsync();
    expect(failures.map((f) => f.reason)).toEqual(["interrupted"]);
    expect(video.stopCalls).toBeGreaterThanOrEqual(1);
    expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
    preview.remove();
    visibility = "visible";
  }

  // 2. Orientation dimension change during CanvasSource recording triggers orientation_lost.
  {
    const { stream, video, audio } = createCameraStream(2560, 1440);
    const preview = document.createElement("video");
    preview.srcObject = stream;
    setVideoReady(preview, 1920, 1080, 3, false);
    document.body.append(preview);
    const failures: VideoCaptureError[] = [];
    await startOriginalVideoCapture({
      stream,
      previewElement: preview,
      onFailure: (error) => failures.push(error),
      onLimit: () => {},
    });
    video.settings = { width: 1440, height: 2560 };
    await vi.advanceTimersByTimeAsync(150);
    await settleAsync();
    expect(failures.map((f) => f.reason)).toEqual(["orientation_lost"]);
    expect(video.stopCalls).toBeGreaterThanOrEqual(1);
    expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
    preview.remove();
  }

  // 3. Duration limit invokes onLimit once at configured bound.
  {
    const { stream } = createCameraStream(2560, 1440);
    const preview = document.createElement("video");
    preview.srcObject = stream;
    setVideoReady(preview, 1920, 1080, 3, false);
    document.body.append(preview);
    const onLimit = vi.fn();
    const session = await startOriginalVideoCapture({
      stream,
      previewElement: preview,
      limitMs: 3_500,
      onFailure: () => {},
      onLimit,
    });
    await vi.advanceTimersByTimeAsync(3_600);
    await settleAsync();
    expect(onLimit).toHaveBeenCalledTimes(1);
    await session.cancel();
    await settleAsync();
    expect(vi.getTimerCount()).toBe(0);
    preview.remove();
  }

  // 4. Encoder error during CanvasSource.add() fails capture cleanly and stops tracks.
  {
    videoEncoderBehavior = { errorOnEncodeCount: 1 };
    const { stream, video, audio } = createCameraStream(2560, 1440);
    const preview = document.createElement("video");
    preview.srcObject = stream;
    setVideoReady(preview, 1920, 1080, 3, false);
    document.body.append(preview);
    const failures: VideoCaptureError[] = [];
    await startOriginalVideoCapture({
      stream,
      previewElement: preview,
      onFailure: (error) => failures.push(error),
      onLimit: () => {},
    });
    await settleAsync();
    await vi.advanceTimersByTimeAsync(50);
    await settleAsync();
    expect(failures.map((f) => f.reason)).toEqual(["encoder_failed"]);
    expect(video.stopCalls).toBeGreaterThanOrEqual(1);
    expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
    preview.remove();
    videoEncoderBehavior = {};
  }

  // 5. Native portrait track (720x1280) bypasses canvas cropping and uses MediaStreamVideoTrackSource.
  {
    drawImage.mockClear();
    processedTracks.length = 0;
    const { stream, video } = createCameraStream(720, 1280);
    const session = await startOriginalVideoCapture({
      stream,
      onFailure: () => {},
      onLimit: () => {},
    });
    expect(drawImage).not.toHaveBeenCalled();
    expect(processedTracks).toContain(video as unknown as MediaStreamTrack);
    await session.cancel();
    await settleAsync();
    expect(vi.getTimerCount()).toBe(0);
  }
});

test("stop() finalizes CanvasSource fMP4 with portrait dimensions and enforces output duration checks", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  videoEncoderBehavior = { emitChunks: true };

  // 1. A 3.5-second landscape take finalizes into an admitted portrait MP4 with ~3500 ms video duration.
  {
    const { stream, video, audio } = createCameraStream(2560, 1440);
    const preview = document.createElement("video");
    preview.srcObject = stream;
    setVideoReady(preview, 1920, 1080, 3, false);
    document.body.append(preview);

    const session = await startOriginalVideoCapture({
      stream,
      previewElement: preview,
      onFailure: () => {},
      onLimit: () => {},
    });
    const audioController = audioStreamControllers.at(-1)!;
    const enqueueAudioAt = (ms: number) => {
      audioController.enqueue(
        new FakeAudioData({
          format: "f32-planar",
          sampleRate: 48_000,
          numberOfFrames: 4_800,
          numberOfChannels: 1,
          timestamp: ms * 1_000,
        }),
      );
    };
    enqueueAudioAt(0);
    await settleAsync();
    for (let step = 1; step <= 35; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      enqueueAudioAt(step * 100);
      await settleAsync(4);
    }
    audioController.close();
    await settleAsync();

    const stopPromise = session.stop();
    await vi.advanceTimersByTimeAsync(100);
    await settleAsync();
    const file = await stopPromise;

    expect(file.type).toBe("video/mp4");
    expect(file.size).toBeGreaterThan(0);
    const durationMs = await measureVideoDuration(file);
    expect(durationMs).not.toBeNull();
    expect(durationMs!).toBeGreaterThanOrEqual(3_400);
    expect(durationMs!).toBeLessThanOrEqual(3_700);
    expect(video.stopCalls).toBeGreaterThanOrEqual(1);
    expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
    preview.remove();
  }

  // 2. A sub-3-second take is refused by inspectVideoFile's minimum duration check.
  {
    const { stream, video, audio } = createCameraStream(2560, 1440);
    const preview = document.createElement("video");
    preview.srcObject = stream;
    setVideoReady(preview, 1920, 1080, 3, false);
    document.body.append(preview);

    const session = await startOriginalVideoCapture({
      stream,
      previewElement: preview,
      onFailure: () => {},
      onLimit: () => {},
    });
    const audioController = audioStreamControllers.at(-1)!;
    const enqueueAudioAt = (ms: number) => {
      audioController.enqueue(
        new FakeAudioData({
          format: "f32-planar",
          sampleRate: 48_000,
          numberOfFrames: 4_800,
          numberOfChannels: 1,
          timestamp: ms * 1_000,
        }),
      );
    };
    enqueueAudioAt(0);
    await settleAsync();
    for (let step = 1; step <= 10; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      enqueueAudioAt(step * 100);
      await settleAsync(4);
    }
    audioController.close();
    await settleAsync();

    const stopResult = session.stop().then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(100);
    await settleAsync();
    const settled = await stopResult;
    expect(settled.ok).toBe(false);
    if (!settled.ok) {
      expect(settled.error).toBeInstanceOf(VideoCaptureError);
      expect((settled.error as VideoCaptureError).reason).toBe("invalid_media");
      expect((settled.error as VideoCaptureError).message).toContain(
        "shorter than 3 seconds",
      );
    }
    expect(video.stopCalls).toBeGreaterThanOrEqual(1);
    expect(audio.stopCalls).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
    preview.remove();
  }
});
