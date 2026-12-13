import { afterEach, expect, test, vi } from "vitest";
import { startLiveCapture, type LiveCaptureOptions } from "../src/media/live-capture.ts";

// Drive the browser muxer's separate playlist generation and file completion
// callbacks. All buffering, retries, failure reporting and teardown are real.
type Sink = { onFinalize: (bytes: ArrayBuffer) => Promise<void> };
type Muxer = {
  target: (info: { path: string }) => Sink;
  format: { onPlaylist?: (text: string) => void };
};
let muxer: Muxer;
let video: { fail: (error: Error) => void };
let finalize: () => Promise<void>;
vi.mock("mediabunny", () => {
  class Source {
    fail!: (error: Error) => void;
    errorPromise = new Promise<void>((_, reject) => { this.fail = reject; });
    close() {}
  }
  return {
    canEncodeVideo: () => true, canEncodeAudio: () => true,
    Quality: class {}, CmafOutputFormat: class {},
    HlsOutputFormat: class { constructor(options: object) { return options; } },
    PathedTarget: class { constructor(_: string, create: Muxer["target"]) { return create; } },
    BufferTarget: class { constructor(options: Sink) { return options; } },
    MediaStreamVideoTrackSource: Source, MediaStreamAudioTrackSource: Source,
    Output: class {
      constructor(options: Muxer) { muxer = options; }
      addVideoTrack(source: Source) { video = source; }
      addAudioTrack() {}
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
  const tracks = () => [{ getSettings: () => ({}) }];
  const stream = { getVideoTracks: tracks, getAudioTracks: tracks } as unknown as MediaStream;
  finalize = async () => {};
  const session = await startLiveCapture({ stream, upload });
  const failed = vi.fn();
  session.error.catch(failed);
  const { target, format } = muxer;
  const emit = (path: string, body: string) => target({ path }).onFinalize(encode(body));
  return { session, failed, upload, emit, format, video };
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
