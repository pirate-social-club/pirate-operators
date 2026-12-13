// Isolated behavioral coverage for landscape CanvasSource A/V clock alignment,
// AudioContext/ScriptProcessorNode mic fallback timing, videoFirst gating, and
// immediate audio pause on stop().
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  ALL_FORMATS,
  BlobSource,
  EncodedPacketSink,
  Input,
} from "mediabunny";
import {
  startOriginalVideoCapture,
  type VideoCaptureError,
} from "../src/media/reference/src/features/posts/video-submission/capture.ts";

class FakeMediaStreamTrack extends EventTarget {
  readonly kind: "video" | "audio";
  readyState: "live" | "ended" = "live";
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
    this.readyState = "ended";
  }
}

class FakeMediaStream {
  private readonly tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }

  getTracks() {
    return this.tracks;
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
}

function createCameraStream(width: number, height: number) {
  const video = new FakeMediaStreamTrack("video", { width, height });
  const audio = new FakeMediaStreamTrack("audio", {
    channelCount: 1,
    sampleRate: 48_000,
  });
  const stream = new FakeMediaStream([video, audio]) as unknown as MediaStream;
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
    source: HTMLCanvasElement | FakeVideoFrame | { width: number; height: number },
    init?: { timestamp?: number; duration?: number },
  ) {
    if (source instanceof FakeVideoFrame) {
      this.codedWidth = source.codedWidth;
      this.codedHeight = source.codedHeight;
    } else {
      this.codedWidth = source.width;
      this.codedHeight = source.height;
    }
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

class FakeAudioData {
  readonly format: string;
  readonly sampleRate: number;
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly timestamp: number;
  readonly duration: number;
  closed = false;

  constructor(init: {
    format?: string;
    sampleRate?: number;
    numberOfFrames?: number;
    numberOfChannels?: number;
    timestamp: number;
    data?: BufferSource;
  }) {
    this.format = init.format ?? "f32-planar";
    this.sampleRate = init.sampleRate ?? 48_000;
    this.numberOfFrames = init.numberOfFrames ?? 1024;
    this.numberOfChannels = init.numberOfChannels ?? 1;
    this.timestamp = init.timestamp;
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

class FakeAudioBuffer {
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly length: number;
  readonly duration: number;

  constructor(length: number, sampleRate = 48_000, numberOfChannels = 1) {
    this.length = length;
    this.sampleRate = sampleRate;
    this.numberOfChannels = numberOfChannels;
    this.duration = length / sampleRate;
  }

  copyFromChannel(
    destination: Float32Array,
    _channelNumber: number,
    _bufferOffset = 0,
  ) {
    destination.fill(0);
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

const FAKE_AVCC = new Uint8Array([
  1, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xe0, 0x1f, 0x01,
  0x00, 0x02, 0x68, 0xce,
]);
const FAKE_AAC_ASC = new Uint8Array([0x11, 0x88]);
const FAKE_NALU = new Uint8Array([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]);
const FAKE_AAC_FRAME = new Uint8Array([0x21, 0x10, 0x04, 0x60]);

let blockVideoOnEncodeCount: number | undefined;
let emitChunks = true;
const createdVideoEncoders: FakeVideoEncoder[] = [];
const createdAudioEncoders: FakeAudioEncoder[] = [];

class FakeVideoEncoder extends EventTarget {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  encodeQueueSize = 0;
  configured: VideoEncoderConfig | null = null;
  encodedTimestampsUs: number[] = [];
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
    if (emitChunks && this.configured) {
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
    if (blockVideoOnEncodeCount === count) {
      this.encodeQueueSize = 4;
    }
  }

  releaseBackpressure() {
    this.encodeQueueSize = 0;
    this.dispatchEvent(new Event("dequeue"));
  }

  async flush() {}

  close() {
    this.state = "closed";
  }
}

class FakeAudioEncoder extends EventTarget {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  encodeQueueSize = 0;
  configured: AudioEncoderConfig | null = null;
  encodedTimestampsUs: number[] = [];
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
    createdAudioEncoders.push(this);
  }

  static async isConfigSupported(config: unknown) {
    return { supported: true, config };
  }

  configure(config: AudioEncoderConfig) {
    this.state = "configured";
    this.configured = config;
  }

  encode(data: FakeAudioData) {
    this.encodedTimestampsUs.push(data.timestamp);
    if (emitChunks && this.configured) {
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

const audioControllers: ReadableStreamDefaultController<FakeAudioData>[] = [];
const videoControllers: ReadableStreamDefaultController<FakeVideoFrame>[] = [];
let onAudioProcessorStart:
  | ((controller: ReadableStreamDefaultController<FakeAudioData>) => void)
  | undefined;

class FakeMediaStreamTrackProcessor {
  readonly readable: ReadableStream<FakeAudioData | FakeVideoFrame>;

  constructor(init: { track: MediaStreamTrack }) {
    this.readable = new ReadableStream<FakeAudioData | FakeVideoFrame>({
      start(controller) {
        if (init.track.kind === "audio") {
          const audioController =
            controller as ReadableStreamDefaultController<FakeAudioData>;
          audioControllers.push(audioController);
          onAudioProcessorStart?.(audioController);
        } else {
          videoControllers.push(
            controller as ReadableStreamDefaultController<FakeVideoFrame>,
          );
        }
      },
      cancel() {},
    });
  }
}

interface FakeScriptProcessor {
  onaudioprocess: ((event: { inputBuffer: FakeAudioBuffer }) => void) | null;
  connect: () => void;
  disconnect: () => void;
}

const createdScriptProcessors: FakeScriptProcessor[] = [];

class FakeAudioContext {
  state: "suspended" | "running" | "closed" = "running";
  readonly destination = {};

  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }

  createScriptProcessor() {
    const node: FakeScriptProcessor = {
      onaudioprocess: null,
      connect() {},
      disconnect() {},
    };
    createdScriptProcessors.push(node);
    return node;
  }

  async resume() {
    this.state = "running";
  }

  async suspend() {
    this.state = "suspended";
  }

  async close() {
    this.state = "closed";
  }
}

class FakeWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  postMessage() {}
  terminate() {}
}

function mountLandscapePreview(stream: MediaStream) {
  const preview = document.createElement("video");
  preview.srcObject = stream;
  Object.defineProperty(preview, "videoWidth", { configurable: true, value: 1920 });
  Object.defineProperty(preview, "videoHeight", { configurable: true, value: 1080 });
  Object.defineProperty(preview, "readyState", { configurable: true, value: 3 });
  Object.defineProperty(preview, "paused", { configurable: true, value: false });
  document.body.append(preview);
  return preview;
}

async function settleAsync(cycles = 8) {
  for (let i = 0; i < cycles; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const disposers: (() => void)[] = [];

beforeEach(() => {
  blockVideoOnEncodeCount = undefined;
  emitChunks = true;
  createdVideoEncoders.length = 0;
  createdAudioEncoders.length = 0;
  audioControllers.length = 0;
  videoControllers.length = 0;
  createdScriptProcessors.length = 0;
  onAudioProcessorStart = undefined;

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
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D,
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
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("VideoFrame", FakeVideoFrame);
  vi.stubGlobal("AudioData", FakeAudioData);
  vi.stubGlobal("AudioBuffer", FakeAudioBuffer);
  vi.stubGlobal("EncodedVideoChunk", FakeEncodedChunk);
  vi.stubGlobal("EncodedAudioChunk", FakeEncodedChunk);
  vi.stubGlobal("VideoEncoder", FakeVideoEncoder);
  vi.stubGlobal("AudioEncoder", FakeAudioEncoder);
  vi.stubGlobal("MediaStreamTrackProcessor", FakeMediaStreamTrackProcessor);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

test("landscape CanvasSource capture preserves late mic audio offset instead of shifting first audio buffer to t=0", async () => {
  const { stream } = createCameraStream(1920, 1080);
  const preview = mountLandscapePreview(stream);
  const observed: Array<{
    kind: "video" | "audio";
    timestampMs: number;
    durationMs: number;
    originMs: number;
  }> = [];
  const failures: VideoCaptureError[] = [];

  const session = await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: (error) => failures.push(error),
    onLimit: () => {},
    onSourceSample: (sample) => observed.push(sample),
  });

  await settleAsync();
  await vi.advanceTimersByTimeAsync(240);
  await settleAsync();

  const stepUs = Math.round((1024 / 48_000) * 1_000_000);
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 9_000_000 }));
  await settleAsync();
  audioControllers[0]!.enqueue(
    new FakeAudioData({ timestamp: 9_000_000 + stepUs }),
  );
  await settleAsync();

  await session.cancel();
  expect(failures).toEqual([]);

  expect(createdVideoEncoders).toHaveLength(1);
  expect(createdVideoEncoders[0]!.encodedTimestampsUs[0]).toBe(0);

  expect(createdAudioEncoders).toHaveLength(1);
  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([
    240_000,
    240_000 + stepUs,
  ]);

  const firstVideo = observed.find((sample) => sample.kind === "video");
  const audioSamples = observed.filter((sample) => sample.kind === "audio");
  expect(firstVideo?.timestampMs).toBe(0);
  expect(firstVideo?.originMs).toBe(session.captureOriginMs);
  expect(audioSamples).toHaveLength(2);
  expect(audioSamples[0]!.timestampMs).toBeCloseTo(240, 1);
  expect(audioSamples[0]!.originMs).toBe(session.captureOriginMs);
  expect(audioSamples[1]!.timestampMs).toBeCloseTo(240 + 1024 / 48, 1);
});

test("landscape CanvasSource capture preserves late first buffer timing on the AudioContext ScriptProcessorNode mic fallback", async () => {
  vi.stubGlobal("MediaStreamTrackProcessor", undefined);

  const { stream } = createCameraStream(1920, 1080);
  const preview = mountLandscapePreview(stream);
  const failures: VideoCaptureError[] = [];

  const session = await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: (error) => failures.push(error),
    onLimit: () => {},
  });

  await settleAsync();
  expect(createdScriptProcessors).toHaveLength(1);
  const processor = createdScriptProcessors[0]!;

  await vi.advanceTimersByTimeAsync(180);
  await settleAsync();

  const chunkDurationUs = Math.round((4096 / 48_000) * 1_000_000);
  processor.onaudioprocess?.({ inputBuffer: new FakeAudioBuffer(4096, 48_000, 1) });
  await settleAsync();
  await vi.advanceTimersByTimeAsync(85);
  processor.onaudioprocess?.({ inputBuffer: new FakeAudioBuffer(4096, 48_000, 1) });
  await settleAsync();

  // Advance past the 3-second admission minimum so stop() finalizes and inspects the MP4.
  for (let i = 0; i < 32; i += 1) {
    await vi.advanceTimersByTimeAsync(100);
    await settleAsync(2);
  }

  const stopPromise = session.stop();
  await vi.advanceTimersByTimeAsync(100);
  await settleAsync();
  const file = await stopPromise;

  expect(failures).toEqual([]);
  expect(createdAudioEncoders).toHaveLength(1);
  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([
    180_000,
    180_000 + chunkDurationUs,
  ]);

  const probe = new Input({
    source: new BlobSource(file),
    formats: ALL_FORMATS,
  });
  try {
    const audioTrack = await probe.getPrimaryAudioTrack();
    expect(audioTrack).not.toBeNull();
    const audioSink = new EncodedPacketSink(audioTrack!);
    const firstAudioPacket = await audioSink.getFirstPacket();
    expect(firstAudioPacket).not.toBeNull();
    expect(firstAudioPacket!.timestamp).toBeCloseTo(0.18, 2);
  } finally {
    probe.dispose();
  }
});

test("landscape videoFirst drops audio arriving before video frame 0 and keeps post-resume audio on the shared capture clock", async () => {
  onAudioProcessorStart = (controller) => {
    controller.enqueue(new FakeAudioData({ timestamp: 1_000_000 }));
  };

  const { stream } = createCameraStream(1920, 1080);
  const preview = mountLandscapePreview(stream);
  const observed: Array<{
    kind: "video" | "audio";
    timestampMs: number;
    originMs: number;
  }> = [];

  const session = await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    videoFirst: true,
    onFailure: () => {},
    onLimit: () => {},
    onSourceSample: (sample) => observed.push(sample),
  });

  await settleAsync();
  expect(observed.length).toBeGreaterThanOrEqual(1);
  expect(observed[0]!.kind).toBe("video");
  expect(observed[0]!.timestampMs).toBe(0);
  expect(observed[0]!.originMs).toBe(session.captureOriginMs);
  expect(observed.filter((sample) => sample.kind === "audio")).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(150);
  await settleAsync();
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 2_000_000 }));
  await settleAsync();

  await session.cancel();

  const audioSamples = observed.filter((sample) => sample.kind === "audio");
  expect(audioSamples).toHaveLength(1);
  expect(audioSamples[0]!.timestampMs).toBeCloseTo(150, 1);
  expect(audioSamples[0]!.originMs).toBe(session.captureOriginMs);
  expect(createdAudioEncoders).toHaveLength(1);
  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([150_000]);
});

test("stop() pauses audio immediately before waiting on canvas encoder drain", async () => {
  blockVideoOnEncodeCount = 2;

  const { stream } = createCameraStream(1920, 1080);
  const preview = mountLandscapePreview(stream);
  const observedAudioMs: number[] = [];

  const session = await startOriginalVideoCapture({
    stream,
    previewElement: preview,
    onFailure: () => {},
    onLimit: () => {},
    onSourceSample: (sample) => {
      if (sample.kind === "audio") observedAudioMs.push(sample.timestampMs);
    },
  });

  await settleAsync();
  await vi.advanceTimersByTimeAsync(60);
  await settleAsync();

  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 5_000_000 }));
  await settleAsync();
  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([60_000]);

  const stopPromise = session.stop().catch(() => null);
  await settleAsync();

  // Audio arriving after stop() starts while the canvas frame is still draining must be ignored.
  await vi.advanceTimersByTimeAsync(120);
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 5_120_000 }));
  await settleAsync();
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 5_141_333 }));
  await settleAsync();

  createdVideoEncoders[0]!.releaseBackpressure();
  await vi.advanceTimersByTimeAsync(100);
  await settleAsync();
  await stopPromise;

  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([60_000]);
  expect(observedAudioMs).toHaveLength(1);
});

test("native portrait stream preserves videoFirst synced-zero timing and immediate audio pause on stop()", async () => {
  const { stream } = createCameraStream(720, 1280);
  const observed: Array<{ kind: "video" | "audio"; timestampMs: number }> = [];

  const session = await startOriginalVideoCapture({
    stream,
    videoFirst: true,
    onFailure: () => {},
    onLimit: () => {},
    onSourceSample: (sample) => observed.push(sample),
  });

  await settleAsync();

  // Audio arriving before the first video frame must be dropped while videoFirst pauses audio.
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 1_000_000 }));
  await settleAsync();
  expect(observed).toHaveLength(0);

  videoControllers[0]!.enqueue(
    new FakeVideoFrame({ width: 720, height: 1280 }, { timestamp: 0, duration: 33_333 }),
  );
  await settleAsync();
  await vi.advanceTimersByTimeAsync(40);
  await settleAsync();
  expect(observed[0]).toMatchObject({ kind: "video", timestampMs: 0 });

  await vi.advanceTimersByTimeAsync(110);
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 1_150_000 }));
  await settleAsync();

  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([150_000]);
  expect(observed.filter((sample) => sample.kind === "audio")).toHaveLength(1);

  const stopPromise = session.stop().catch(() => null);
  audioControllers[0]!.enqueue(new FakeAudioData({ timestamp: 1_171_333 }));
  await vi.advanceTimersByTimeAsync(100);
  await settleAsync();
  await stopPromise;

  expect(createdAudioEncoders[0]!.encodedTimestampsUs).toEqual([150_000]);
});
