import { afterEach, expect, test, vi } from "vitest";
import { startLiveCapture, type LiveCaptureOptions } from "../src/media/live-capture.ts";

// Drive the browser muxer's separate playlist generation and file completion
// callbacks. All buffering, retries, failure reporting and teardown are real.
type Sink = { onFinalize: (bytes: ArrayBuffer) => Promise<void> };
type Muxer = {
  target: (info: { path: string }) => Sink;
  format: { onPlaylist?: (text: string) => void };
};
type RecordedSample = {
  data: { id?: string; close?: () => void };
  timestamp: number;
  duration: number;
  closed: boolean;
  close: () => void;
};
let muxer: Muxer;
let video: { fail: (error: Error) => void };
let videoConfig: Record<string, unknown> | undefined;
let addedSamples: RecordedSample[] = [];
let nextVideoAddError: Error | undefined;
let nextVideoSampleError: Error | undefined;
let audioInstances = 0;
let finalize: () => Promise<void>;
vi.mock("mediabunny", () => {
  class Source {
    fail!: (error: Error) => void;
    errorPromise = new Promise<void>((_, reject) => { this.fail = reject; });
    close() {}
  }
  class MockAudioSource extends Source {
    constructor() {
      super();
      audioInstances++;
    }
  }
  class MockVideoSample {
    data: { id?: string; close?: () => void };
    timestamp: number;
    duration: number;
    closed = false;
    constructor(data: { id?: string; close?: () => void }, init: { timestamp: number; duration?: number }) {
      if (nextVideoSampleError) {
        const error = nextVideoSampleError;
        nextVideoSampleError = undefined;
        throw error;
      }
      this.data = data;
      this.timestamp = init.timestamp;
      this.duration = init.duration ?? 0;
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.data?.close?.();
    }
  }
  class MockVideoSampleSource {
    config: Record<string, unknown>;
    closed = false;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      videoConfig = config;
    }
    async add(sample: RecordedSample) {
      if (nextVideoAddError) {
        const error = nextVideoAddError;
        nextVideoAddError = undefined;
        throw error;
      }
      addedSamples.push(sample);
    }
    close() {
      this.closed = true;
    }
  }
  return {
    canEncodeVideo: () => true, canEncodeAudio: () => true,
    Quality: class {}, CmafOutputFormat: class {},
    HlsOutputFormat: class { constructor(options: object) { return options; } },
    PathedTarget: class { constructor(_: string, create: Muxer["target"]) { return create; } },
    BufferTarget: class { constructor(options: Sink) { return options; } },
    MediaStreamVideoTrackSource: Source, MediaStreamAudioTrackSource: MockAudioSource,
    VideoSampleSource: MockVideoSampleSource, VideoSample: MockVideoSample,
    Output: class {
      constructor(options: Muxer) { muxer = options; }
      addVideoTrack(source: Source | MockVideoSampleSource) {
        if ("fail" in source) video = source;
      }
      addAudioTrack(source: Source) { video = source; }
      async start() {}
      async cancel() {}
      finalize() { return finalize(); }
    },
  };
});

const segment = "segment-1.m4s";
const timing = "1.987123456789,2026-12-13T04:00:02.000Z";
const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n\n'
  + "#EXTINF:1.987123456789,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:02.000Z\nsegment-1.m4s\n";
const encode = (text: string) => new TextEncoder().encode(text).buffer;

async function camera(upload = vi.fn<LiveCaptureOptions["upload"]>(async () => {})) {
  vi.stubGlobal("isSecureContext", true);
  addedSamples = [];
  nextVideoAddError = undefined;
  nextVideoSampleError = undefined;
  videoConfig = undefined;
  audioInstances = 0;
  const videoTrack = { kind: "video", readyState: "live", getSettings: () => ({ width: 1280, height: 720 }) };
  const audioTrack = { kind: "audio", readyState: "live", getSettings: () => ({}) };
  const stream = {
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => [audioTrack],
  } as unknown as MediaStream;
  finalize = async () => {};
  const session = await startLiveCapture({ stream, upload });
  const failed = vi.fn();
  session.error.catch(failed);
  const { target, format } = muxer;
  const emit = (path: string, body: string) => target({ path }).onFinalize(encode(body));
  return { session, failed, upload, emit, format, video, videoTrack, audioTrack };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("stop saves an orphan once and reports an incomplete recording to both callers", async () => {
  const { emit, session, upload, failed } = await camera();
  await emit(segment, "tail");
  expect(upload).not.toHaveBeenCalled();
  const stops = await Promise.allSettled([session.stop(), session.stop()]);
  expect(stops.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(failed).toHaveBeenCalledWith(new Error("live_segment_playlist_missing"));
  expect(upload.mock.calls).toEqual([[segment, encode("tail"), { captureCompletedAtMs: expect.any(Number) }]]);
  expect(session.uploadedPaths()).toEqual([segment]);
  expect(session.bytesUploaded()).toBe(4);
});

test("finalization failure saves the muxer's exact timing without publishing its unfinished file", async () => {
  const { emit, session, upload, failed, format } = await camera();
  const failure = new Error("finalization failed");
  finalize = async () => {
    await emit(segment, "bytes");
    format.onPlaylist?.(playlist);
    throw failure;
  };
  await expect(session.stop()).rejects.toBe(failure);
  expect(upload.mock.calls).toEqual([[segment, encode("bytes"), expect.objectContaining({ segmentTiming: timing })]]);
  expect(failed).toHaveBeenCalledWith(failure);
});

test("source failure drains before End and a late playlist cannot publish", async () => {
  const { emit, session, upload, failed, video } = await camera();
  await emit(segment, "tail");
  const failure = new Error("camera stopped");
  video.fail(failure);
  await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  expect(failed).toHaveBeenCalledWith(failure);
  await emit("live.m3u8", playlist).catch(() => {});
  await expect(session.stop()).rejects.toBe(failure);
  expect(session.uploadedPaths()).toEqual([segment]);
});

test.each([
  playlist.replace(segment, "segment-2.m4s"),
  playlist.replace("1.987123456789", "1..2"),
  playlist.replace("2026-12-13", "2026-02-31"),
])("invalid playlist %#: retain media, report failure and suppress later ENDLIST", async text => {
  const { emit, session, failed } = await camera();
  await emit(segment, "tail");
  await expect(emit("live.m3u8", text)).rejects.toThrow("live_segment_timing_missing");
  await emit("live.m3u8", playlist + "#EXT-X-ENDLIST\n").catch(() => {});
  await expect(session.stop()).rejects.toThrow("live_segment_timing_missing");
  expect(failed).toHaveBeenCalledOnce();
  expect(session.uploadedPaths()).toEqual([segment]);
});

test("a second completed segment cannot overwrite or strand the first", async () => {
  const { emit, session } = await camera();
  await emit(segment, "one");
  await expect(emit("segment-2.m4s", "two")).rejects.toThrow("live_segment_playlist_missing");
  await expect(session.stop()).rejects.toThrow("live_segment_playlist_missing");
  expect(session.uploadedPaths()).toEqual([segment, "segment-2.m4s"]);
  expect(session.bytesUploaded()).toBe(6);
});

test("cancel abandons a held segment and ignores late callbacks across consecutive cameras", async () => {
  for (const body of ["one", "two"]) {
    const { emit, session, upload, failed, video } = await camera();
    await emit(segment, body);
    await session.cancel();
    video.fail(new Error("closed"));
    await emit("live.m3u8", playlist);
    await session.stop();
    expect(upload).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  }
  const { emit, session, upload } = await camera();
  await emit("init.m4s", "init");
  await emit(segment, "three");
  finalize = () => emit("live.m3u8", playlist + "\n#EXT-X-ENDLIST\n");
  await session.stop();
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment, "live.m3u8"]);
  expect(upload.mock.calls[1]).toEqual([segment, encode("three"), expect.objectContaining({ segmentTiming: timing })]);
});

test("cancel waits for a started PUT and drops the playlist queued behind it", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const { emit, upload, session } = await camera();
  upload.mockReturnValueOnce(pending);
  await emit(segment, "media");
  const writing = emit("live.m3u8", playlist);
  await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
  const canceled = session.cancel();
  release();
  await Promise.all([writing, canceled]);
  expect(session.uploadedPaths()).toEqual([segment]);
  expect(upload).toHaveBeenCalledOnce();
});

test("failed segment PUT blocks publication until stop drains the original bytes in order", async () => {
  vi.useFakeTimers();
  const { emit, upload, session, failed } = await camera();
  const failure = new Error("offline");
  upload.mockRejectedValue(failure);
  const at = Date.now();
  await emit(segment, "media");
  await vi.advanceTimersByTimeAsync(15);
  const writing = expect(emit("live.m3u8", playlist)).rejects.toBe(failure);
  await vi.runAllTimersAsync();
  await writing;
  expect(failed).toHaveBeenCalledWith(failure);
  expect(session.uploadedPaths()).toEqual([]);
  expect(upload.mock.calls.every(([path]) => path === segment)).toBe(true);
  upload.mockResolvedValue(undefined);
  await session.stop();
  expect(upload.mock.calls.at(-2)).toEqual([segment, encode("media"), { captureCompletedAtMs: at, segmentTiming: timing }]);
  expect(session.uploadedPaths()).toEqual([segment, "live.m3u8"]);
  expect(session.bytesUploaded()).toBe(5 + encode(playlist).byteLength);
});

test("End releases a stalled writer and preserves the muxer tail despite a late source error", async () => {
  const { emit, session, upload, failed, video } = await camera();
  let release!: () => void;
  upload.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  await emit(segment, "first");
  const writing = emit("live.m3u8", playlist);
  await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
  const error = new Error("codec closed during drain");
  const tail = playlist + "#EXTINF:1.3,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.000Z\nsegment-2.m4s\n";
  let closed = false;
  finalize = async () => {
    await writing;
    video.fail(error);
    await Promise.resolve();
    await emit("segment-2.m4s", "last");
    await emit("live.m3u8", tail);
    await emit("live.m3u8", tail + "#EXT-X-ENDLIST\n");
    closed = true;
  };
  const stop = session.stop().catch(reason => reason);
  try {
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
    expect(upload).toHaveBeenCalledOnce();
    expect(session.uploadedPaths()).toEqual([]);
  } finally {
    release();
  }
  expect(await stop).toBe(error);
  expect(failed).not.toHaveBeenCalled();
  expect(session.uploadedPaths()).toEqual([segment, "live.m3u8", "segment-2.m4s", "live.m3u8", "live.m3u8"]);
  expect(upload.mock.calls.at(-1)?.[1]).toEqual(encode(tail + "#EXT-X-ENDLIST\n"));
});

function fakeProcessorRegistry() {
  type FakeFrame = { id: string; timestamp: number; closed: boolean; close: () => void };
  const controllers = new Map<object, ReadableStreamDefaultController<FakeFrame>>();
  const canceled = new Set<object>();
  let failNext: Error | undefined;
  class FakeMediaStreamTrackProcessor {
    readable: ReadableStream<FakeFrame>;
    constructor({ track }: { track: object }) {
      if (failNext) {
        const error = failNext;
        failNext = undefined;
        throw error;
      }
      this.readable = new ReadableStream<FakeFrame>({
        start(controller) {
          controllers.set(track, controller);
        },
        cancel() {
          canceled.add(track);
        },
      });
    }
  }
  vi.stubGlobal("MediaStreamTrackProcessor", FakeMediaStreamTrackProcessor);
  return {
    push(track: object, id: string, timestamp = 0) {
      const frame: FakeFrame = {
        id,
        timestamp,
        closed: false,
        close() { this.closed = true; },
      };
      controllers.get(track)!.enqueue(frame);
      return frame;
    },
    isCanceled: (track: object) => canceled.has(track),
    failNextProcessor: (error: Error) => { failNext = error; },
  };
}

test("replaceVideoTrack continues the recording, monotonic stream clock and microphone across camera flips", async () => {
  const processors = fakeProcessorRegistry();
  const { session, failed, videoTrack } = await camera();
  expect(videoConfig).toMatchObject({ sizeChangeBehavior: "cover" });
  expect(audioInstances).toBe(1);

  const f1 = processors.push(videoTrack, "front-1", 0);
  const f2 = processors.push(videoTrack, "front-2", 33_333);
  await vi.waitFor(() => expect(addedSamples).toHaveLength(2));
  expect(f1.closed).toBe(true);
  expect(f2.closed).toBe(true);

  const rearTrack = { kind: "video", readyState: "live", getSettings: () => ({ width: 1920, height: 1080 }) } as unknown as MediaStreamTrack;
  await session.replaceVideoTrack(rearTrack);
  expect(processors.isCanceled(videoTrack)).toBe(true);
  expect(audioInstances).toBe(1);

  // Rear camera frame timestamps reset to 0, yet the encoded stream clock stays strictly monotonic.
  const r1 = processors.push(rearTrack, "rear-1", 0);
  const r2 = processors.push(rearTrack, "rear-2", 33_333);
  await vi.waitFor(() => expect(addedSamples).toHaveLength(4));
  expect(r1.closed).toBe(true);
  expect(r2.closed).toBe(true);
  expect(addedSamples.map(s => s.data.id)).toEqual(["front-1", "front-2", "rear-1", "rear-2"]);
  expect(addedSamples[1]!.timestamp).toBeGreaterThan(addedSamples[0]!.timestamp);
  expect(addedSamples[2]!.timestamp).toBeGreaterThan(addedSamples[1]!.timestamp);
  expect(addedSamples[3]!.timestamp).toBeGreaterThan(addedSamples[2]!.timestamp);
  expect(failed).not.toHaveBeenCalled();

  await session.stop();
  expect(processors.isCanceled(rearTrack)).toBe(true);
});

test("replaceVideoTrack retains the previous camera when the replacement track is invalid or processor setup fails", async () => {
  const processors = fakeProcessorRegistry();
  const { session, failed, videoTrack } = await camera();

  processors.push(videoTrack, "front-1", 0);
  await vi.waitFor(() => expect(addedSamples).toHaveLength(1));

  const endedTrack = { kind: "video", readyState: "ended", getSettings: () => ({}) } as unknown as MediaStreamTrack;
  await expect(session.replaceVideoTrack(endedTrack)).rejects.toThrow("live_capture_invalid_video_track");
  expect(processors.isCanceled(videoTrack)).toBe(false);

  const audioOnlyTrack = { kind: "audio", readyState: "live", getSettings: () => ({}) } as unknown as MediaStreamTrack;
  await expect(session.replaceVideoTrack(audioOnlyTrack)).rejects.toThrow("live_capture_invalid_video_track");
  expect(processors.isCanceled(videoTrack)).toBe(false);

  const brokenRear = { kind: "video", readyState: "live", getSettings: () => ({}) } as unknown as MediaStreamTrack;
  processors.failNextProcessor(new Error("processor unavailable"));
  await expect(session.replaceVideoTrack(brokenRear)).rejects.toThrow("processor unavailable");
  expect(processors.isCanceled(videoTrack)).toBe(false);

  // Previous camera continues feeding frames uninterrupted.
  processors.push(videoTrack, "front-2", 33_333);
  await vi.waitFor(() => expect(addedSamples).toHaveLength(2));
  expect(addedSamples.map(s => s.data.id)).toEqual(["front-1", "front-2"]);
  expect(failed).not.toHaveBeenCalled();

  await session.stop();
  await expect(session.replaceVideoTrack(brokenRear)).rejects.toThrow("live_capture_closed");
});

test("processor path closes frame and reports failure when VideoSample construction throws synchronously", async () => {
  const processors = fakeProcessorRegistry();
  const { session, failed, videoTrack } = await camera();

  const sampleError = new Error("frame wrap failed");
  nextVideoSampleError = sampleError;
  const frame = processors.push(videoTrack, "front-bad", 0);

  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(sampleError));
  expect(frame.closed).toBe(true);
  expect(addedSamples).toHaveLength(0);

  await expect(session.stop()).rejects.toBe(sampleError);
});

test("hidden video fallback samples frames across flip, retains previous camera on play failure, and cleans up on synchronous VideoSample error", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("MediaStreamTrackProcessor", undefined);
  class FakeMediaStream {
    readonly tracks: MediaStreamTrack[];
    constructor(tracks: MediaStreamTrack[] = []) {
      this.tracks = tracks;
    }
    getTracks() { return this.tracks; }
    getVideoTracks() { return this.tracks.filter((track) => track.kind === "video"); }
    getAudioTracks() { return this.tracks.filter((track) => track.kind === "audio"); }
  }
  vi.stubGlobal("MediaStream", FakeMediaStream);

  let nextPlayError: Error | undefined;
  const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    if (nextPlayError) {
      const error = nextPlayError;
      nextPlayError = undefined;
      throw error;
    }
    Object.defineProperties(this, {
      readyState: { value: 2, configurable: true },
      videoWidth: { value: 1280, configurable: true },
      videoHeight: { value: 720, configurable: true },
    });
  });
  const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  try {
    const { session, failed, videoTrack } = await camera();
    const initialVideos = [...document.body.querySelectorAll("video")];
    expect(initialVideos).toHaveLength(1);
    const firstVideo = initialVideos[0]!;
    expect((firstVideo.srcObject as unknown as FakeMediaStream).tracks).toEqual([videoTrack]);

    await vi.advanceTimersByTimeAsync(70);
    expect(addedSamples.length).toBeGreaterThanOrEqual(2);
    expect(addedSamples[0]!.data).toBe(firstVideo);
    expect(addedSamples[1]!.timestamp).toBeGreaterThan(addedSamples[0]!.timestamp);

    // Camera flip mounts a new hidden video, removes the old one, and keeps timestamps monotonic.
    const rearTrack = { kind: "video", readyState: "live", getSettings: () => ({ width: 1920, height: 1080 }) } as unknown as MediaStreamTrack;
    await session.replaceVideoTrack(rearTrack);
    expect(pauseSpy).toHaveBeenCalled();
    expect(firstVideo.srcObject).toBeNull();
    expect(firstVideo.isConnected).toBe(false);

    const flippedVideos = [...document.body.querySelectorAll("video")];
    expect(flippedVideos).toHaveLength(1);
    const secondVideo = flippedVideos[0]!;
    expect((secondVideo.srcObject as unknown as FakeMediaStream).tracks).toEqual([rearTrack]);
    expect(audioInstances).toBe(1);

    const beforeFlipCount = addedSamples.length;
    await vi.advanceTimersByTimeAsync(40);
    expect(addedSamples.length).toBeGreaterThan(beforeFlipCount);
    expect(addedSamples.at(-1)!.data).toBe(secondVideo);
    expect(addedSamples.at(-1)!.timestamp).toBeGreaterThan(addedSamples[beforeFlipCount - 1]!.timestamp);

    // Failed play on replacement cleans up the failed element and retains the active hidden video.
    const brokenTrack = { kind: "video", readyState: "live", getSettings: () => ({}) } as unknown as MediaStreamTrack;
    nextPlayError = new Error("play rejected");
    await expect(session.replaceVideoTrack(brokenTrack)).rejects.toThrow("play rejected");
    expect([...document.body.querySelectorAll("video")]).toEqual([secondVideo]);
    expect(failed).not.toHaveBeenCalled();

    const afterRejectedFlipCount = addedSamples.length;
    await vi.advanceTimersByTimeAsync(40);
    expect(addedSamples.length).toBeGreaterThan(afterRejectedFlipCount);
    expect(addedSamples.at(-1)!.data).toBe(secondVideo);

    // Synchronous VideoSample construction throw in the interval is routed to session.error and cleans up the hidden video.
    const syncError = new Error("video element sample failed");
    nextVideoSampleError = syncError;
    const countBeforeError = addedSamples.length;
    await vi.advanceTimersByTimeAsync(40);
    expect(failed).toHaveBeenCalledWith(syncError);
    expect(secondVideo.isConnected).toBe(false);
    expect(secondVideo.srcObject).toBeNull();
    expect([...document.body.querySelectorAll("video")]).toHaveLength(0);

    // Timer was stopped so subsequent ticks do not keep sampling or throwing.
    await vi.advanceTimersByTimeAsync(100);
    expect(addedSamples).toHaveLength(countBeforeError);
    await expect(session.stop()).rejects.toBe(syncError);
  } finally {
    playSpy.mockRestore();
    pauseSpy.mockRestore();
    document.body.replaceChildren();
  }
});
