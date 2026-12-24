import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { LiveBroadcastFlow } from "../src/media/live-broadcast.tsx";
import assert from "node:assert/strict";
import { liveClient, LiveUploadRejected } from "../src/media/live-client.ts";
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

async function camera(upload = vi.fn<LiveCaptureOptions["upload"]>(async () => {}), singleRendition = false) {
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
  const session = await startLiveCapture({ stream, upload, singleRendition });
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

async function primedCamera() {
  const fixture = await camera();
  await fixture.emit("init.m4s", "init");
  expect(fixture.session.uploadedPaths()).toEqual(["init.m4s"]);
  expect(fixture.session.bytesUploaded()).toBe(4);
  expect(fixture.upload.mock.calls[0]?.[0]).toBe("init.m4s");
  fixture.upload.mockClear();
  return fixture;
}

// Same callback as the host. Only fetch and the camera/muxer are synthetic.
async function httpCapture(reply: (path: string, n: number, signal?: AbortSignal | null) => Response | Promise<Response>) {
  vi.useFakeTimers();
  const sent: { path: string; body: ArrayBuffer; headers: Headers; at: number }[] = [];
  const client = liveClient(() => "fixture", async (url, init) => {
    assert.equal(init?.method, "PUT");
    assert.equal(init?.credentials, "same-origin");
    const prefix = "/api/live/broadcast/fixture/file/";
    assert.ok(String(url).startsWith(prefix));
    const path = String(url).slice(prefix.length);
    sent.push({ path, body: init?.body as ArrayBuffer, headers: new Headers(init?.headers), at: Date.now() });
    return reply(path, sent.filter(x => x.path === path).length, init?.signal);
  });
  const current = await camera(vi.fn<LiveCaptureOptions["upload"]>(
    (path, body, meta) => client.uploadFile("fixture", path, body, meta),
  ), true);
  await current.emit("init.m4s", "init");
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(current.session.uploadedPaths(), ["init.m4s"]);
  const publish = async () => {
    await current.emit(segment, "media");
    await current.emit("live.m3u8", playlist);
  };
  return { ...current, sent, publish };
}

for (const status of [400, 401, 403, 404, 409, 413, 422]) {
  test("permanent upload HTTP " + status + " stops before backoff and cannot replay on End", async () => {
    const f = await httpCapture(path => path !== segment ? Response.json({ received: true })
      : status === 403 ? new Response("denied", { status })
      : Response.json({ error: status === 409 ? "live_media_conflict" : "invalid_live_media" }, { status }));
    await f.publish();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(f.failed.mock.calls.length, 1);
    const failure = f.failed.mock.calls[0]![0] as Error & { status: number };
    assert.equal(failure.status, status);
    for (let i = 0; i < 2; i++) {
      const rejected = assert.rejects(f.session.stop(), (err: unknown) => err === failure);
      await vi.advanceTimersByTimeAsync(1_600);
      await rejected;
    }
    assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", segment]);
    assert.deepEqual(f.session.uploadedPaths(), ["init.m4s"]);
  });
}

for (const kind of ["dropped", "truncated", 408, 429, 500, 503, 599]) {
  test("uncertain upload " + kind + " retries original bytes, timing and owner before playlist", async () => {
    const f = await httpCapture((path, n) => {
      if (path !== segment || n > 1) return Response.json({ received: true });
      if (kind === "dropped") throw new TypeError("ACK lost");
      if (kind === "truncated") return new Response("{");
      return new Response("temporary", { status: Number(kind) });
    });
    await f.publish();
    await vi.advanceTimersByTimeAsync(249);
    assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", segment]);
    await vi.advanceTimersByTimeAsync(1);
    await f.session.stop();
    assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", segment, segment, "live.m3u8"]);
    const original = f.sent[1]!, retry = f.sent[2]!;
    assert.equal(retry.at - original.at, 250);
    assert.equal(retry.body, original.body);
    assert.deepEqual(retry.body, encode("media"));
    assert.equal(retry.headers.get("x-live-segment-timing"), timing);
    assert.ok(f.sent.every(x => x.headers.get("x-live-upload-order") === "contiguous"));
    assert.ok(original.headers.get("x-live-capture-completed-at-ms"));
    assert.equal(retry.headers.get("x-live-capture-completed-at-ms"), original.headers.get("x-live-capture-completed-at-ms"));
    const owner = f.sent[0]!.headers.get("x-live-capture");
    assert.ok(owner && f.sent.every(x => x.headers.get("x-live-capture") === owner));
    assert.equal(f.failed.mock.calls.length, 0);
  });
}

// A connection that never answers, but does honor cancellation as fetch does.
const hang = (signal?: AbortSignal | null) => new Promise<Response>((_, reject) => {
  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
});

test("a hung upload is cut off in time to resend the same file before the capture fails", async () => {
  const f = await httpCapture((path, n, signal) => path === segment && n === 1
    ? hang(signal) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(12_000);
  await f.session.stop();
  assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", segment, segment, "live.m3u8"]);
  const original = f.sent[1]!, retry = f.sent[2]!;
  // The service may hold a PUT for 5.5 s while its predecessor commits.
  assert.ok(retry.at - original.at > 5_500);
  assert.equal(retry.body, original.body);
  assert.deepEqual([...retry.headers], [...original.headers]);
  assert.equal(f.failed.mock.calls.length, 0);
});

test("a hung End is released and a later End reads the committed result", async () => {
  vi.useFakeTimers();
  let ends = 0;
  const client = liveClient(() => "fixture", async (_url, init) => ++ends === 1
    ? hang(init?.signal) : Response.json({ broadcast: { state: "ended" } }));
  const settled = vi.fn();
  const first = client.endBroadcast("fixture").catch(settled);
  // The service itself can spend 60 s finishing the final playlist.
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(settled.mock.calls.length, 0);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(settled.mock.calls.length, 1);
  await first;
  assert.equal((await client.endBroadcast("fixture")).state, "ended");
});

test("conflict during finalization cannot start a recovery pass in this or the next End", async () => {
  const f = await httpCapture((path, n) => path === "live.m3u8" && n > 1
    ? Response.json({ error: "live_capture_changed" }, { status: 409 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(0);
  finalize = () => f.emit("live.m3u8", playlist + "#EXT-X-ENDLIST\n");
  for (let i = 0; i < 2; i++) {
    const rejected = assert.rejects(f.session.stop());
    await vi.advanceTimersByTimeAsync(1_600);
    await rejected;
  }
  assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", segment, "live.m3u8", "live.m3u8"]);
});

test("terminal headers stop the capture even when the response body stalls", async () => {
  const f = await httpCapture(path => path === segment
    ? new Response(new ReadableStream(), { status: 409 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(f.failed.mock.calls.length, 1);
  await assert.rejects(f.session.stop());
  assert.equal(f.sent.length, 2);
});

// PUT times of one file through an outage: 250 ms doubling to 2 s, for 20 s.
const outageTimes = [0, 250, 750, 1_750, 3_750, 5_750, 7_750, 9_750, 11_750, 13_750, 15_750, 17_750, 19_750];

const noRoom = (error: unknown) => error instanceof LiveUploadRejected && error.status === 507;

test("a server without room for a moment gets the same segment again and the live goes on", async () => {
  // The last try of the 20 seconds is the one that finds room.
  const f = await httpCapture((path, n) => path === segment && n < outageTimes.length
    ? Response.json({ error: "live_disk_full" }, { status: 507 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(19_750);
  const tries = f.sent.filter(x => x.path === segment);
  assert.deepEqual(tries.map(x => x.at - tries[0]!.at), outageTimes);
  assert.ok(tries.every(x => x.body === tries[0]!.body));
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "live.m3u8"]);
  await vi.advanceTimersByTimeAsync(30_000);
  assert.equal(f.failed.mock.calls.length, 0);
  await f.session.stop();
});

test("a server that stays full stops the live after 20 seconds and is named as the reason", async () => {
  const f = await httpCapture(path => path === segment
    ? Response.json({ error: "live_disk_full" }, { status: 507 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(19_900);
  assert.equal(f.failed.mock.calls.length, 0);
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(f.failed.mock.calls.length, 1);
  assert.ok(noRoom(f.failed.mock.calls[0]![0]));
  await assert.rejects(f.session.stop(), noRoom);
});

test("End on a full server names it as well, but another fault after it keeps its own name", async () => {
  for (const last of [507, 503]) {
    const f = await httpCapture((path, n) => path !== segment ? Response.json({ received: true })
      : new Response("refused", { status: n === 1 ? 507 : last }));
    await f.publish();
    await vi.advanceTimersByTimeAsync(0);
    const ended = assert.rejects(f.session.stop(), (error: unknown) => noRoom(error) === (last === 507));
    await vi.advanceTimersByTimeAsync(20_000);
    await ended;
  }
});

test("a fourth attempt succeeds and the live upload continues", async () => {
  const f = await httpCapture((path, n) => path === segment && n <= 3
    ? new Response("pending", { status: 503 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(1_749);
  assert.equal(f.sent.filter(x => x.path === segment).length, 3);
  await vi.advanceTimersByTimeAsync(1);
  const tries = f.sent.filter(x => x.path === segment);
  assert.deepEqual(tries.map(x => x.at - tries[0]!.at), outageTimes.slice(0, 4));
  assert.ok(tries.every(x => x.body === tries[0]!.body));
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "live.m3u8"]);
  await f.emit("segment-2.m4s", "second");
  await f.emit("live.m3u8", playlist + "#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.000Z\nsegment-2.m4s\n");
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "live.m3u8", "segment-2.m4s", "live.m3u8"]);
  assert.equal(f.failed.mock.calls.length, 0);
  await f.session.stop();
  assert.equal(vi.getTimerCount(), 0);
});

const later = (n: number) => playlist + Array.from({ length: n - 1 }, (_, i) =>
  `#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:${String(4 + 2 * i).padStart(2, "0")}.000Z\nsegment-${i + 2}.m4s\n`).join("");

test("a refused playlist costs only itself, and the next one carries the live on", async () => {
  const f = await httpCapture((path, n) => path === "live.m3u8" && n === 1
    ? Response.json({ error: "invalid_live_media" }, { status: 400 }) : Response.json({ received: true }));
  await f.publish();
  // Nothing waits for an answer after the refusal, so a slow encoder is no failed upload.
  await vi.advanceTimersByTimeAsync(25_000);
  expect(f.failed).not.toHaveBeenCalled();
  await f.emit("segment-2.m4s", "second");
  await f.emit("live.m3u8", later(2));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.failed).not.toHaveBeenCalled();
  assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", segment, "live.m3u8", "segment-2.m4s", "live.m3u8"]);
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "segment-2.m4s", "live.m3u8"]);
  await f.session.stop();
});

test("a server that refuses every playlist stops the live after 20 seconds", async () => {
  const f = await httpCapture(path => path === "live.m3u8"
    ? Response.json({ error: "invalid_live_media" }, { status: 400 }) : Response.json({ received: true }));
  await f.publish();
  for (let n = 2; n <= 10; n++) {
    await vi.advanceTimersByTimeAsync(2_000);
    await f.emit(`segment-${n}.m4s`, "more");
    await f.emit("live.m3u8", later(n));
  }
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  await f.emit("segment-11.m4s", "more");
  await f.emit("live.m3u8", later(11));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.failed).toHaveBeenCalledTimes(1);
  assert.equal((f.failed.mock.calls[0]![0] as LiveUploadRejected).status, 400);
});

test("a changed clock neither shortens nor lengthens the 20 seconds of refusals", async () => {
  for (const jump of [60_000, -300_000]) {
    const f = await httpCapture(path => path === "live.m3u8"
      ? Response.json({ error: "invalid_live_media" }, { status: 400 }) : Response.json({ received: true }));
    await f.publish();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(Date.now() + jump);
    for (let n = 2; n <= 9; n++) {
      await f.emit(`segment-${n}.m4s`, "more");
      await f.emit("live.m3u8", later(n));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.failed, `${jump} ms, playlist ${n}`).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(3_000);
    await f.emit("segment-10.m4s", "more");
    await f.emit("live.m3u8", later(10));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.failed, `${jump} ms`).toHaveBeenCalledTimes(1);
    await f.session.cancel();
  }
});

test("a page that stood still for 20 s sends its file again and the live goes on", { timeout: 60_000 }, async () => {
  let tries = 0;
  const client = liveClient(() => "fixture", async (url, init) => String(url).endsWith(segment) && ++tries === 1
    ? hang(init?.signal) : Response.json({ received: true }));
  const f = await camera(vi.fn<LiveCaptureOptions["upload"]>(
    (path, body, meta) => client.uploadFile("fixture", path, body, meta)), true);
  await f.emit("init.m4s", "init");
  await vi.waitFor(() => assert.deepEqual(f.session.uploadedPaths(), ["init.m4s"]));
  await f.emit(segment, "media");
  await f.emit("live.m3u8", playlist);
  // Really block this thread: every timer is due at once when it wakes.
  const until = performance.now() + 21_000;
  while (performance.now() < until);
  await vi.waitFor(() => assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "live.m3u8"]), { timeout: 5_000 });
  assert.equal(tries, 2);
  expect(f.failed).not.toHaveBeenCalled();
  await f.session.stop();
});

test("the 20 s budget ends the retries and fails the capture once", async () => {
  const f = await httpCapture(path => path === segment
    ? new Response("pending", { status: 503 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(19_999);
  assert.equal(f.failed.mock.calls.length, 0);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(f.failed.mock.calls.length, 1);
  assert.equal((f.failed.mock.calls[0]![0] as Error).message, "live_upload_timeout");
  // The expiry also releases the wait that was due to end at 21.75 s.
  assert.equal(vi.getTimerCount(), 0);
  await vi.advanceTimersByTimeAsync(30_000);
  const tries = f.sent.filter(x => x.path === segment);
  assert.deepEqual(tries.map(x => x.at - tries[0]!.at), outageTimes);
  assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", ...outageTimes.map(() => segment)]);
  assert.equal(f.failed.mock.calls.length, 1);
});

test("End during backoff aborts the wait and drains at once", async () => {
  const f = await httpCapture((path, n) => path === segment && n <= 4
    ? new Response("pending", { status: 503 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(1_850);
  assert.equal(f.sent.filter(x => x.path === segment).length, 4);
  const at = Date.now();
  // No timer is advanced: 1.9 s of the fourth wait is still outstanding.
  await f.session.stop();
  assert.equal(Date.now(), at);
  const tries = f.sent.filter(x => x.path === segment);
  assert.deepEqual(tries.map(x => x.at - tries[0]!.at), [0, 250, 750, 1_750, 1_850]);
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "live.m3u8"]);
  assert.equal(f.failed.mock.calls.length, 0);
  assert.equal(vi.getTimerCount(), 0);
  await vi.advanceTimersByTimeAsync(30_000);
  assert.equal(f.sent.length, 7);
});

test("cancel during backoff aborts the wait without another PUT", async () => {
  const f = await httpCapture(path => path === segment
    ? new Response("pending", { status: 503 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(1_850);
  await f.session.cancel();
  assert.equal(vi.getTimerCount(), 0);
  await vi.advanceTimersByTimeAsync(30_000);
  assert.equal(f.sent.filter(x => x.path === segment).length, 4);
  assert.equal(f.failed.mock.calls.length, 0);
});

test("late 409 after a sibling exhausted its budget still closes the End recovery gate", async () => {
  const f = await httpCapture(async path => {
    if (path === segment) return new Response("pending", { status: 503 });
    if (path === "segment-2.m4s") {
      await new Promise(resolve => setTimeout(resolve, 900));
      return new Response("conflict", { status: 409 });
    }
    return Response.json({ received: true });
  });
  await f.publish();
  await vi.advanceTimersByTimeAsync(19_500);
  await f.emit("segment-2.m4s", "second");
  await f.emit("live.m3u8", playlist + "#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.000Z\nsegment-2.m4s\n");
  await vi.advanceTimersByTimeAsync(500);
  assert.equal(f.failed.mock.calls.length, 1);
  const rejected = assert.rejects(f.session.stop());
  await vi.advanceTimersByTimeAsync(2_000);
  await rejected;
  assert.deepEqual(f.sent.map(x => x.path),
    ["init.m4s", ...outageTimes.slice(0, -1).map(() => segment), "segment-2.m4s", segment]);
});

test("a fully transient outage still allows End to drain the same retained segment", async () => {
  const f = await httpCapture((path, n) => path === segment && n <= outageTimes.length
    ? new Response("pending", { status: 503 }) : Response.json({ received: true }));
  await f.publish();
  await vi.advanceTimersByTimeAsync(20_000);
  assert.equal(f.failed.mock.calls.length, 1);
  await f.session.stop();
  assert.deepEqual(f.sent.map(x => x.path), ["init.m4s", ...outageTimes.map(() => segment), segment, "live.m3u8"]);
  const recovered = f.sent.at(-2)!;
  assert.equal(recovered.body, f.sent[1]!.body);
  assert.equal(recovered.headers.get("x-live-capture"), f.sent[1]!.headers.get("x-live-capture"));
});

test("14s predecessor with a 2s successor offset and two pending responses fits one client budget", async () => {
  const f = await httpCapture(async (path, n) => {
    if (path === segment) await new Promise(resolve => setTimeout(resolve, 14_000));
    if (path === "segment-2.m4s" && n <= 2) {
      await new Promise(resolve => setTimeout(resolve, 5_500));
      return Response.json({ error: "live_media_pending" }, { status: 503 });
    }
    if (path === "segment-2.m4s") await new Promise(resolve => setTimeout(resolve, 500));
    return Response.json({ received: true });
  });
  await f.publish();
  await vi.advanceTimersByTimeAsync(2_000);
  await f.emit("segment-2.m4s", "second");
  await f.emit("live.m3u8", playlist + "#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.000Z\nsegment-2.m4s\n");
  await vi.advanceTimersByTimeAsync(11_999);
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s"]);
  await vi.advanceTimersByTimeAsync(251);
  await f.session.stop();
  assert.deepEqual(f.session.uploadedPaths(), ["init.m4s", segment, "live.m3u8", "segment-2.m4s", "live.m3u8"]);
  const at = f.sent[1]!.at;
  assert.deepEqual(f.sent.filter(x => x.path === "segment-2.m4s").map(x => x.at - at), [2000, 7750, 13750]);
});

test("stop saves an orphan once and reports an incomplete recording to both callers", async () => {
  const { emit, session, upload, failed } = await primedCamera();
  await emit(segment, "tail");
  expect(upload).not.toHaveBeenCalled();
  const stops = await Promise.allSettled([session.stop(), session.stop()]);
  expect(stops.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(failed).toHaveBeenCalledWith(new Error("live_segment_playlist_missing"));
  expect(upload.mock.calls).toEqual([[segment, encode("tail"), expect.objectContaining({ captureCompletedAtMs: expect.any(Number) })]]);
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment]);
  expect(session.bytesUploaded()).toBe(4 + 4);
});

test("finalization failure saves the muxer's exact timing without publishing its unfinished file", async () => {
  const { emit, session, upload, failed, format } = await primedCamera();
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
  const { emit, session, upload, failed, video } = await primedCamera();
  await emit(segment, "tail");
  const failure = new Error("camera stopped");
  video.fail(failure);
  await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  expect(failed).toHaveBeenCalledWith(failure);
  await emit("live.m3u8", playlist).catch(() => {});
  await expect(session.stop()).rejects.toBe(failure);
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment]);
});

test.each([
  playlist.replace(segment, "segment-2.m4s"),
  playlist.replace("1.987123456789", "1..2"),
  playlist.replace("2026-12-13", "2026-02-31"),
])("invalid playlist %#: retain media, report failure and suppress later ENDLIST", async text => {
  const { emit, session, failed } = await primedCamera();
  await emit(segment, "tail");
  await expect(emit("live.m3u8", text)).rejects.toThrow("live_segment_timing_missing");
  await emit("live.m3u8", playlist + "#EXT-X-ENDLIST\n").catch(() => {});
  await expect(session.stop()).rejects.toThrow("live_segment_timing_missing");
  expect(failed).toHaveBeenCalledOnce();
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment]);
});

test("a second completed segment cannot overwrite or strand the first", async () => {
  const { emit, session } = await primedCamera();
  await emit(segment, "one");
  await expect(emit("segment-2.m4s", "two")).rejects.toThrow("live_segment_playlist_missing");
  await expect(session.stop()).rejects.toThrow("live_segment_playlist_missing");
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment, "segment-2.m4s"]);
  expect(session.bytesUploaded()).toBe(4 + 6);
});

test("cancel abandons a held segment and ignores late callbacks across consecutive cameras", async () => {
  for (const body of ["one", "two"]) {
    const { emit, session, upload, failed, video } = await primedCamera();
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
  const { emit, upload, session } = await primedCamera();
  upload.mockReturnValueOnce(pending);
  await emit(segment, "media");
  const writing = emit("live.m3u8", playlist);
  await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
  const canceled = session.cancel();
  release();
  await Promise.all([writing, canceled]);
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment]);
  expect(upload).toHaveBeenCalledOnce();
});

test("failed segment PUT blocks publication until stop drains the original bytes in order", async () => {
  vi.useFakeTimers();
  const { emit, upload, session, failed } = await primedCamera();
  const failure = new Error("live_upload_timeout");
  upload.mockRejectedValue(new Error("offline"));
  const at = Date.now();
  await emit(segment, "media");
  await vi.advanceTimersByTimeAsync(15);
  // File completion means admission. The session reports async delivery failure.
  const writing = expect(session.error).rejects.toEqual(failure);
  await emit("live.m3u8", playlist);
  await vi.runAllTimersAsync();
  await writing;
  expect(failed).toHaveBeenCalledWith(failure);
  expect(session.uploadedPaths()).toEqual(["init.m4s"]);
  expect(upload).toHaveBeenCalledTimes(outageTimes.length);
  expect(upload.mock.calls.every(([path]) => path === segment)).toBe(true);
  upload.mockResolvedValue(undefined);
  await session.stop();
  expect(upload.mock.calls.at(-2)).toEqual([segment, encode("media"), expect.objectContaining({ captureCompletedAtMs: at, segmentTiming: timing })]);
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment, "live.m3u8"]);
  expect(session.bytesUploaded()).toBe(4 + 5 + encode(playlist).byteLength);
});

test("three seconds of delayed acknowledgement leave the muxer free and End drains in order", async () => {
  vi.useFakeTimers();
  const { emit, upload, session, failed } = await primedCamera();
  let release!: () => void;
  upload.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  const at = Date.now();
  await emit(segment, "first");
  let progressed = false;
  const writing = emit("live.m3u8", playlist).then(() => { progressed = true; });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(progressed).toBe(true);
  const tail = playlist + "#EXTINF:2.003,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.000Z\nsegment-2.m4s\n";
  await emit("segment-2.m4s", "second");
  await emit("live.m3u8", tail);
  await emit("master.m3u8", "final master");
  finalize = () => emit("live.m3u8", tail + "#EXT-X-ENDLIST\n");
  const done = session.stop();
  expect(session.stop()).toBe(done);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(upload.mock.calls.map(([path]) => path)).toEqual([segment, "segment-2.m4s"]);
  expect(session.bytesUploaded()).toBe(4 + 6);
  release();
  await Promise.all([writing, done]);
  expect(upload.mock.calls.map(([path, bytes]) => [path, bytes])).toEqual([
    [segment, encode("first")], ["segment-2.m4s", encode("second")],
    ["live.m3u8", encode(tail + "#EXT-X-ENDLIST\n")], ["master.m3u8", encode("final master")],
  ]);
  expect(upload.mock.calls[1]?.[2]).toMatchObject({
    captureCompletedAtMs: at + 2_000, segmentTiming: "2.003,2026-12-13T04:00:04.000Z",
  });
  expect(failed).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

// Opus can outlast the last video frame by a few packets. An audio-only
// final file made hls.js wait for video and never reach a natural end.
test.each([
  { scenario: "unsent Opus tail", videoTail: false, sent: false, joined: true },
  { scenario: "short video fragment", videoTail: true, sent: false, joined: false },
  { scenario: "already uploaded predecessor", videoTail: false, sent: true, joined: false },
])("Swarm End preserves every byte of a $scenario", async ({ videoTail, sent, joined }) => {
  const { emit, session, upload } = await camera(undefined, true);
  await emit("init.m4s", "init");
  const epoch = Date.parse("2026-12-13T04:00:02.000Z") / 1000;
  const packet = videoConfig?.onEncodedPacket as ((p: { timestamp: number }) => void) | undefined;
  packet?.({ timestamp: epoch + 1.95 });
  const previous = playlist.replace("1.987123456789", "2.01990032196");
  const both = previous + "#EXTINF:0.05999994278,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.020Z\nsegment-2.m4s\n";
  const first = async () => {
    await emit(segment, "video+audio");
    await emit("live.m3u8", previous);
  };
  if (sent) await first();
  finalize = async () => {
    if (!sent) await first();
    if (videoTail) packet?.({ timestamp: epoch + 2.021 });
    await emit("segment-2.m4s", "tail");
    await emit("live.m3u8", both);
    await emit("live.m3u8", both + "#EXT-X-ENDLIST\n");
  };
  await session.stop();
  const media = upload.mock.calls.filter(([name]) => name.startsWith("segment-"));
  const final = upload.mock.calls.filter(([name]) => name === "live.m3u8").at(-1)!;
  expect(media.map(([name]) => name)).toEqual(joined ? [segment] : [segment, "segment-2.m4s"]);
  expect(media.map(([, body]) => new TextDecoder().decode(body)).join("")).toBe("video+audiotail");
  const duration = joined ? "2.07990026474" : "2.01990032196";
  expect(media[0]![2]?.segmentTiming).toBe(duration + ",2026-12-13T04:00:02.000Z");
  const expected = joined ? previous.replace("2.01990032196", duration) : both;
  expect(new TextDecoder().decode(final[1])).toBe(expected.trimEnd() + "\n#EXT-X-ENDLIST\n");
});

test("lost acknowledgement retries only the same segment before playlist and master", async () => {
  vi.useFakeTimers();
  const { emit, session, failed, upload } = await primedCamera();
  upload.mockRejectedValueOnce(new Error("connection reset"));
  await emit(segment, "first");
  await emit("live.m3u8", playlist);
  await emit("master.m3u8", "master");
  await vi.advanceTimersByTimeAsync(249);
  expect(upload).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await session.stop();
  expect(upload.mock.calls.map(([path]) => path)).toEqual([segment, segment, "live.m3u8", "master.m3u8"]);
  expect(upload.mock.calls[1]).toEqual(upload.mock.calls[0]);
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment, "live.m3u8", "master.m3u8"]);
  expect(failed).not.toHaveBeenCalled();
});

test("later End retries only the unacknowledged closing playlist after an outage", async () => {
  vi.useFakeTimers();
  const { emit, session, upload, failed } = await primedCamera();
  await emit(segment, "first");
  await emit("live.m3u8", playlist);
  await vi.advanceTimersByTimeAsync(1);
  const tail = playlist + "#EXT-X-ENDLIST\n";
  finalize = vi.fn(() => emit("live.m3u8", tail));
  const n = outageTimes.length;
  upload.mockRejectedValue(new Error("offline"));
  const stopped = session.stop();
  expect(session.stop()).toBe(stopped);
  const rejected = expect(stopped).rejects.toThrow("live_upload_timeout");
  await vi.advanceTimersByTimeAsync(20_000);
  await rejected;
  expect(upload.mock.calls.slice(2)).toHaveLength(n);
  expect(failed).not.toHaveBeenCalled();
  const second = expect(session.stop()).rejects.toThrow("live_upload_timeout");
  await vi.advanceTimersByTimeAsync(20_000);
  await second;
  expect(upload.mock.calls.slice(2 + n)).toHaveLength(n);
  expect(failed).not.toHaveBeenCalled();
  upload.mockResolvedValue(undefined);
  await session.stop();
  await session.stop();
  expect(finalize).toHaveBeenCalledOnce();
  expect(upload).toHaveBeenCalledTimes(2 + n + n + 1);
  expect(upload.mock.calls[2]?.[1]).toEqual(encode(tail));
  for (const [path, bytes, meta] of upload.mock.calls.slice(2)) {
    expect(path).toBe("live.m3u8");
    expect(bytes).toBe(upload.mock.calls[2]?.[1]);
    expect(meta?.captureCompletedAtMs).toBe(upload.mock.calls[2]?.[2]?.captureCompletedAtMs);
  }
  expect(session.uploadedPaths()).toEqual(["init.m4s", segment, "live.m3u8", "live.m3u8"]);
});

test("a held segment is charged against the byte budget before admitting the playlist", async () => {
  const { emit, session, upload } = await primedCamera();
  await muxer.target({ path: segment }).onFinalize(new ArrayBuffer(4 * 1024 * 1024));
  await expect(emit("live.m3u8", playlist)).rejects.toThrow("live_upload_capacity");
  await expect(session.error).rejects.toThrow("live_upload_capacity");
  await expect(session.stop()).rejects.toThrow("live_upload_capacity");
  expect(upload.mock.calls.map(([path]) => path)).toEqual([segment]);
});

test("End releases a stalled writer and preserves the muxer tail despite a late source error", async () => {
  const { emit, session, upload, failed, video } = await primedCamera();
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
    expect(upload.mock.calls.map(([path]) => path)).toEqual([segment, "segment-2.m4s"]);
    expect(session.uploadedPaths()).toEqual(["init.m4s", "segment-2.m4s"]);
  } finally {
    release();
  }
  expect(await stop).toBe(error);
  expect(failed).not.toHaveBeenCalled();
  expect(session.uploadedPaths()).toEqual(["init.m4s", "segment-2.m4s", segment, "live.m3u8"]);
  expect(upload.mock.calls.map(([path, bytes]) => [path, bytes])).toEqual([
    [segment, encode("first")], ["segment-2.m4s", encode("last")],
    ["live.m3u8", encode(tail + "#EXT-X-ENDLIST\n")],
  ]);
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

test("uninitialized media is refused before any PUT", async () => {
  const { emit, session, upload } = await camera();
  await expect(emit(segment, "uninitialized")).rejects.toThrow("live_capture_sequence");
  await expect(session.stop()).rejects.toThrow("live_capture_sequence");
  expect(upload).not.toHaveBeenCalled();
});

test.each([
  { delay: 3700, loseInitAck: false }, { delay: 5500, loseInitAck: false },
  { delay: 6000, loseInitAck: false }, { delay: 6500, loseInitAck: false },
  { delay: 7000, loseInitAck: false }, { delay: 6000, loseInitAck: true },
])("600 s continuous capture at $delay ms on all PUTs, lost init $loseInitAck", async ({ delay, loseInitAck }) => {
  vi.useFakeTimers();
  const { emit, session, upload, failed, format } = await camera();
  const acknowledged = new Set<string>();
  const busy = new Set<string>();
  const ages: number[] = [];
  let media = 0, peak = 0, revision = 0, endCount = 0, initAttempts = 0;
  const live = "live.m3u8";
  upload.mockImplementation(async (path, bytes, meta) => {
    expect(busy.has(path)).toBe(false);
    busy.add(path);
    if (path.startsWith("segment-")) {
      const n = Number(path.slice(8, -4));
      expect(acknowledged.has("init.m4s")).toBe(true);
      if (n > 4) expect(acknowledged.has(`segment-${n - 4}.m4s`)).toBe(true);
      peak = Math.max(peak, ++media);
    }
    if (path === live) {
      const text = new TextDecoder().decode(bytes);
      const names = text.split("\n").filter(x => x.startsWith("segment-"));
      const end = text.includes("#EXT-X-ENDLIST");
      expect(names.every(name => acknowledged.has(name))).toBe(true);
      expect(names.length > revision || (end && names.length === revision)).toBe(true);
      if (end) endCount++;
      revision = names.length;
    }
    await new Promise<void>(resolve => setTimeout(resolve, delay));
    if (path === "init.m4s" && ++initAttempts === 1 && loseInitAck) {
      busy.delete(path);
      throw new Error("lost init response");
    }
    if (path === live) ages.push(Date.now() - meta!.captureCompletedAtMs);
    if (path.startsWith("segment-")) media--;
    acknowledged.add(path);
    busy.delete(path);
  });
  let text = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.m4s"\n';
  let from = 0;
  const pair = async (n: number, to: number) => {
    const path = `segment-${n}.m4s`;
    await emit(path, "synthetic");
    text += `#EXTINF:${(to - from) / 1000},\n#EXT-X-PROGRAM-DATE-TIME:${new Date(from).toISOString()}\n${path}\n`;
    from = to;
    format.onPlaylist?.(text);
    await emit(live, text);
    await emit("master.m3u8", `master-${n}`);
  };
  await vi.advanceTimersByTimeAsync(600);
  await emit("init.m4s", "init");
  for (let n = 1; n <= 300; n++) {
    await pair(n, 600 + (n - 1) * 2000);
    await vi.advanceTimersByTimeAsync(n === 300 ? 1400 : 2000);
  }
  finalize = async () => {
    await pair(301, 600000);
    await emit(live, text + "#EXT-X-ENDLIST\n");
  };
  const drain = session.stop();
  await vi.advanceTimersByTimeAsync(19999);
  await drain;
  expect(failed).not.toHaveBeenCalled();
  expect(revision).toBe(301);
  expect(endCount).toBe(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(busy.size).toBe(0);
  expect(ages.length).toBeGreaterThan(70);
  expect(ages.length).toBeLessThan(301);
  expect(Math.max(...ages)).toBeLessThan(30000);
  const mediaCalls = upload.mock.calls.filter(([p]) => p.endsWith(".m4s"));
  expect(initAttempts).toBe(loseInitAck ? 2 : 1);
  if (loseInitAck) expect(mediaCalls[1]).toEqual(mediaCalls[0]);
  expect(mediaCalls.filter(([path]) => path.startsWith("segment-"))).toHaveLength(301);
  expect(session.uploadedPaths().filter(path => path.endsWith(".m4s"))).toHaveLength(302);
  expect(session.uploadedPaths()).toHaveLength(upload.mock.calls.length - Number(loseInitAck));
  expect(audioInstances).toBe(1);
  expect(videoConfig).toMatchObject({ codec: "avc", keyFrameInterval: 2 });
  expect(vi.getTimerCount()).toBe(0);
}, 20000);

// Drive the host through the real capture queue and HTTP client. Only device,
// muxer and transport boundaries are synthetic. A 503 leaves End retryable.
test.each(["outage", "timeout", "source loss", "expired", "heartbeat sees End", "changed during End",
  "first playlist", "reserved", "resumed", "permanent", "recovery conflict", "expiry during stop", "expiry during End"])(
  "host keeps capture authority only for recoverable End failures (%s)", async mode => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("matchMedia", () => ({ matches: true, media: "", addEventListener() {}, removeEventListener() {} }));
    fakeProcessorRegistry();
    const tracks = ["video", "audio"].map(kind => Object.assign(new EventTarget(), {
      kind, readyState: "live", enabled: true, getSettings: () => ({}), stop: vi.fn(),
    }));
    const stream = {
      getTracks: () => tracks, getVideoTracks: () => [tracks[0]], getAudioTracks: () => [tracks[1]],
    } as unknown as MediaStream;
    const setup = { id: "fixture", title: "Studio" };
    const broadcast = { id: "stream", title: setup.title, mediaTransport: "swarm", state: "live", postPath: "/posts/fixture/" };
    const root = "/api/live/broadcast/stream";
    const first = mode === "first playlist";
    const race = mode === "recovery conflict";
    const reserved = mode === "reserved" || mode === "permanent" || race;
    let drop!: () => void, conflict!: () => void;
    const resumed = mode === "resumed";
    const expiry = mode === "expiry during stop" || mode === "expiry during End";
    const racingEnd = mode === "heartbeat sees End" || mode === "changed during End";
    const captures = new Set<string | null>();
    const pulses: boolean[] = [];
    const closings: { body: BodyInit | null | undefined; at: string | null }[] = [];
    const files: string[] = [];
    let starts = 0, ends = 0, acknowledged = 0, recovered = false;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const unavailable = () => Response.json({ error: "offline" }, { status: 503 });
    const client = liveClient(() => "fixture", async (url, init) => {
      const path = String(url);
      if (path === "/api/live/setup") return Response.json({ setup });
      const headers = new Headers(init?.headers);
      captures.add(headers.get("x-live-capture"));
      if (path === (resumed ? root + "/resume" : "/api/live/setup/fixture/go-live")) {
        starts++;
        return Response.json({ setup, broadcast });
      }
      if (path === root + "/heartbeat") {
        pulses.push(JSON.parse(String(init?.body)).failed);
        if (racingEnd && ends)
          return Response.json({ error: mode === "heartbeat sees End" ? "live_broadcast_ended" : "live_capture_changed" }, { status: 409 });
        if ((mode === "expired" && ends) || (expiry && closings.length))
          return Response.json({ error: "live_capture_expired" }, { status: 409 });
        return Response.json({});
      }
      if (path.startsWith(root + "/file/")) {
        files.push(path.slice((root + "/file/").length));
        if (race) {
          if (!recovered) return unavailable();
          if (path.endsWith("/" + segment)) {
            if (files.filter(file => file === segment).length < 3) return unavailable();
            return new Promise<Response>((_, reject) => { drop = () => reject(new TypeError("ACK lost")); });
          }
          if (path.endsWith("/segment-2.m4s")) return new Promise<Response>(resolve => {
            conflict = () => resolve(Response.json({ error: "live_media_conflict" }, { status: 409 }));
          });
        }
        if (path.endsWith("/live.m3u8") && new TextDecoder().decode(init?.body as ArrayBuffer).includes("#EXT-X-ENDLIST")) {
          closings.push({ body: init?.body, at: headers.get("x-live-capture-completed-at-ms") });
          if (mode === "permanent") return Response.json({ error: "live_media_conflict" }, { status: 409 });
          if (!recovered && mode !== "expiry during End" && !racingEnd) {
            if (mode === "timeout" || mode === "expiry during stop") await blocked;
            return unavailable();
          }
          acknowledged++;
        }
        return Response.json({});
      }
      if (path === root + "/end") {
        ends++;
        if (racingEnd) await blocked;
        if (mode === "expiry during End") { await blocked; return unavailable(); }
        // A preparing stream can accept End without ever publishing the post.
        return acknowledged || first || reserved || resumed
          ? Response.json({ broadcast: { ...broadcast, state: "ended", replayUntilMs: 72 * 60 * 60 * 1000,
            // End closes a playlist that already reached viewers, even without this page's last upload.
            publication: acknowledged || !first ? { finalConfirmedAtMs: 1 } : {} } })
          : unavailable();
      }
      throw new Error("unexpected route");
    });
    const host = document.body.appendChild(document.createElement("div"));
    const ports = {
      openPreview: async () => stream, startCapture: startLiveCapture, createSetup: client.createSetup,
      goLive: client.goLive, readBroadcast: client.readBroadcast, heartbeat: client.heartbeat,
      uploadFile: client.uploadFile, endBroadcast: client.endBroadcast,
    };
    const dispose = render(() => <LiveBroadcastFlow ports={{ ...ports, resume: client.resume }}
      initialSetup={reserved ? { ...setup, schema: "pirate.community-live/1", communityId: "fixture",
        accountId: "host", replayHours: 72, createdAtMs: 1, updatedAtMs: 1 } : undefined}
      resumeHost={resumed ? { id: broadcast.id, title: setup.title, revision: 2, interrupted: true } : undefined}
      onClose={() => {}} />, host);
    const advance = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
    const button = (label: string, within: ParentNode = host) =>
      [...within.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
    const click = (label: string) => button(label)!.click();
    /** End live asks first, except to try again an end that was chosen before. */
    const end = async () => {
      click("End live");
      await advance();
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog) button("End live", dialog)!.click();
    };
    try {
      await advance();
      if (!reserved && !resumed) {
        const title = host.querySelector<HTMLInputElement>('input[aria-label="Live title"]')!;
        title.value = setup.title;
        title.dispatchEvent(new Event("input", { bubbles: true }));
        await advance();
        click("Continue");
        await advance();
      }
      click(resumed ? "Resume live" : "Go live");
      await advance();
      expect(pulses).toEqual([false]);
      const emit = (path: string, body: string) => muxer.target({ path }).onFinalize(encode(body));
      finalize = vi.fn(() => emit("live.m3u8", playlist + "#EXT-X-ENDLIST\n"));
      await emit("init.m4s", "init");
      await emit(segment, "media");
      if (race) {
        // An init outage retains both segments for the next End.
        await emit("live.m3u8", playlist);
        await emit("segment-2.m4s", "second");
        const tail = playlist + "#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:2026-12-13T04:00:04.000Z\nsegment-2.m4s\n";
        finalize = vi.fn(() => emit("live.m3u8", tail + "#EXT-X-ENDLIST\n"));
        await end();
        await advance(20_001);
        const outage = files.length;
        expect(outage).toBeGreaterThan(3);
        expect(files.every(file => file === "init.m4s")).toBe(true);
        expect(host.textContent).toContain("Couldn’t end live");
        expect(ends).toBe(0);
        recovered = true;
        await end();
        await advance(1_600);
        expect(files.slice(outage)).toEqual(["init.m4s", segment, "segment-2.m4s", segment, segment]);
        // Both transports settle before either rejection can abort its sibling.
        drop();
        conflict();
        await advance();
        expect(ends).toBe(1);
        expect(host.textContent).toContain("The end of the recording may be incomplete.");
        expect(host.querySelector("[data-live-ended]")).toBeTruthy();
        expect(finalize).toHaveBeenCalledOnce();
        return;
      }
      if (!first) {
        await emit("live.m3u8", playlist);
        await emit("master.m3u8", "unused");
        await advance();
        expect(files).toEqual(["init.m4s", segment, "live.m3u8"]);
      }
      if (mode === "source loss") {
        video.fail(new Error("source lost"));
        await advance(6_000);
        // It goes on asking, so that it learns when the server ends the live.
        expect(pulses.slice(0, 2)).toEqual([false, true]);
        expect(pulses.slice(1)).not.toContain(false);
        expect(ends).toBe(0);
        return;
      }
      await end();
      // A transient outage holds End for its whole 20 s budget.
      await advance(racingEnd || expiry || mode === "permanent" ? 1_600 : 20_001);
      const refused = closings.length;
      if (racingEnd) {
        expect(ends).toBe(1);
        await advance(1_500);
        expect(pulses).toEqual([false, false]);
        const changed = mode === "changed during End";
        expect(host.textContent?.includes("Live on another screen")).toBe(changed);
        expect(host.querySelector("[data-live-ended]")).toBeNull();
        release();
        await advance(4_000);
        expect(!!host.querySelector("[data-live-ended]")).toBe(!changed);
        expect(host.textContent?.includes("Live on another screen")).toBe(changed);
        expect([starts, ends, acknowledged]).toEqual([1, 1, 1]);
        expect(pulses).toEqual([false, false]);
        for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
        return;
      }
      if (expiry) {
        const sent = mode === "expiry during End" ? 1 : 0;
        expect(ends).toBe(sent);
        await advance(1_500);
        expect(host.textContent).toContain("The connection didn’t come back.");
        release();
        await advance(4_000);
        expect(host.textContent).toContain("The connection didn’t come back.");
        expect(pulses).toEqual([false, false]);
        for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
        expect(ends).toBe(sent);
        return;
      }
      if (mode === "permanent") {
        expect(closings).toHaveLength(1);
        expect(ends).toBe(1);
        expect(host.querySelector("[data-live-ended]")).toBeTruthy();
        expect(host.textContent).toContain("The end of the recording may be incomplete.");
        return;
      }
      if (first || reserved || resumed) {
        expect(ends).toBe(0);
        expect(refused).toBeGreaterThan(3);
        expect(host.textContent).toContain("Couldn’t end live");
        expect(host.querySelector('button[aria-label="Flip camera"]')).toBeNull();
        const before = pulses.length;
        await advance(3_000);
        expect(pulses).toHaveLength(before + 1);
        expect(pulses).not.toContain(true);
        for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
        recovered = true;
        await end();
        await advance();
        expect([starts, acknowledged, ends]).toEqual([1, 1, 1]);
        expect(captures.size).toBe(1);
        expect(captures.has(null)).toBe(false);
        expect(closings).toHaveLength(refused + 1);
        expect(closings[refused]!.body).toBe(closings[0]!.body);
        expect(closings[refused]!.at).toBe(closings[0]!.at);
        expect(files.filter(path => path === segment)).toHaveLength(1);
        expect(finalize).toHaveBeenCalledOnce();
        expect(host.querySelector("[data-live-ended] a")?.getAttribute("href")).toBe(broadcast.postPath);
        for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
        return;
      }
      expect(ends).toBe(1);
      if (mode === "timeout") expect(refused).toBe(1);
      else expect(refused).toBeGreaterThan(3);
      const before = pulses.length;
      await advance(6_000);
      expect(pulses).not.toContain(true);
      if (mode === "expired") {
        expect(pulses).toHaveLength(before + 1);
        expect(host.textContent).toContain("The connection didn’t come back.");
        for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
        return;
      }
      expect(pulses).toHaveLength(before + 2);
      expect(host.querySelector("[data-live-broadcasting]")).toBeTruthy();
      expect(host.querySelector('button[aria-label="Flip camera"]')).toBeNull();
      recovered = true;
      await end();
      if (mode === "timeout") {
        await advance(1_000);
        expect(ends).toBe(1);
        expect(closings).toHaveLength(1);
        release();
      }
      await advance();
      expect(host.querySelector("[data-live-ended]")).toBeTruthy();
      expect([starts, ends, acknowledged]).toEqual([1, 2, 1]);
      expect(captures.size).toBe(1);
      expect(captures.has(null)).toBe(false);
      expect(closings).toHaveLength(refused + 1);
      expect(closings[0]!.at).toBeTruthy();
      for (const entry of closings) {
        expect(entry.body).toBe(closings[0]!.body);
        expect(entry.at).toBe(closings[0]!.at);
      }
      expect(files).toHaveLength(3 + closings.length);
      expect(finalize).toHaveBeenCalledOnce();
      for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
      const stopped = pulses.length;
      await advance(6_000);
      expect(pulses).toHaveLength(stopped);
    } finally {
      release();
      dispose();
      host.remove();
    }
  },
);
