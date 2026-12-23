import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { communityRuntime } from "./community-runtime.ts";
import { CommunityMedia } from "../services/community-media.ts";
import { communityMediaApi } from "../services/community-media-api.ts";
import {
  MediaRepository,
  MEDIA_COMMIT_GUARD,
  mediaCommitValues,
} from "../packages/community-media/repository.ts";
import {
  MediaError,
  sha256,
  SAMPLE_RATE,
  validateIntent,
} from "../packages/community-media/validation.ts";
import { FFmpegMediaProcessor } from "../packages/community-media/ffmpeg.ts";
import {
  BoundMediaProcessor,
  communityMediaRender,
} from "../packages/community-media/processor-transport.ts";
import type {
  MediaIntent,
  MediaProcessor,
  PublishedMediaSong,
} from "../packages/community-media/contracts.ts";

import { actor, reviewer, fixture, exec } from "./community-media-fixture.ts";

test("processing failure retries are bounded; duplicate consumers and lost queue sends are safe", async (t) => {
  const f = await fixture(t),
    item = await f.reserve();
  f.ports.enqueue = async () => {
    throw Error("lost queue");
  };
  await f.service.upload(item.id, actor, f.source);
  assert.equal((await f.repository.get(item.id)).state, "queued");
  f.ports.processor = undefined;
  for (let n = 0; n < 3; n++) {
    await Promise.all([f.service.process(item.id), f.service.process(item.id)]);
    const record = await f.repository.get(item.id);
    assert.equal(record.state, "failed");
    assert.equal(record.attempts, n + 1);
    if (n < 2) await f.service.retry(item.id, actor);
  }
  await assert.rejects(
    f.service.retry(item.id, actor),
    /media_retry_unavailable/,
  );
});

test("a stopped host uses up no try, but a recording that always interrupts comes to an end", async (t) => {
  const f = await fixture(t),
    item = await f.reserve(),
    working = f.ports.processor!;
  let failure = "media_render_timeout";
  f.ports.processor = {
    render: async () => {
      throw new MediaError(failure, 503);
    },
  };
  await f.service.upload(item.id, actor, f.source);
  for (let n = 0; n < 2; n++)
    await assert.rejects(f.service.process(item.id), /media_render_timeout/);
  // Only the last try is left. The host stops the renderer, then the community.
  failure = "media_renderer_interrupted";
  await assert.rejects(f.service.process(item.id), /media_renderer_interrupted/);
  failure = "media_renderer_unreachable";
  for (let n = 0; n < 20; n++)
    await assert.rejects(f.service.process(item.id), /media_renderer_unreachable/);
  let record = await f.repository.get(item.id);
  assert.equal(record.state, "queued");
  await f.repository.save(record, {
    state: "processing",
    claim: "stopped_community",
    leaseUntil: f.now(),
    attempts: record.attempts + 1,
  });
  await f.service.recover();
  assert.equal((await f.repository.get(item.id)).state, "queued");
  f.ports.processor = working;
  await f.service.process(item.id);
  assert.equal((await f.repository.get(item.id)).state, "ready");

  // The same loss again and again is the recording's own doing.
  const bad = await f.reserve({ requestId: "request_0002" });
  let renders = 0;
  f.ports.processor = {
    render: async () => {
      renders++;
      throw new MediaError("media_renderer_interrupted", 503);
    },
  };
  await f.service.upload(bad.id, actor, f.source);
  do {
    await f.service.process(bad.id).catch(() => {});
    record = await f.repository.get(bad.id);
  } while (record.state === "queued" && renders < 20);
  assert.equal(record.state, "failed");
  assert.equal(record.error, "media_renderer_interrupted");
  assert.equal(renders, 8);
});

test("withdrawal during processing cannot resurrect bytes or readiness", async (t) => {
  const f = await fixture(t),
    item = await f.reserve();
  await f.service.upload(item.id, actor, f.source);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = f.ports.processor!;
  f.ports.processor = {
    async render(...args) {
      entered();
      await stopped;
      return previous.render(...args);
    },
  };
  const running = f.service.process(item.id);
  await started;
  await f.service.withdraw(item.id, actor);
  release();
  await running;
  assert.equal((await f.repository.get(item.id)).state, "withdrawn");
  assert.equal(
    (await f.media.list({ prefix: f.service.prefix(item.id) })).objects.length,
    0,
  );
});

test("actual local FFmpeg renders song-backed phone MP4 through D1/R2 and HTTP", async (t) => {
  const f = await fixture(t),
    dir = await mkdtemp(join(tmpdir(), "media-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, "source.mp4"),
    songPath = join(dir, "song.wav");
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x240:r=30:d=6",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    sourcePath,
  ]);
  await exec("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=7",
    songPath,
  ]);
  const source = new Uint8Array(await readFile(sourcePath)),
    audio = new Uint8Array(await readFile(songPath));
  f.song.audioSha256 = await sha256(audio);
  const processor = new FFmpegMediaProcessor({
    tempRoot: dir,
    loadSong: async () => audio,
  });
  f.ports.processor = new BoundMediaProcessor({
    fetch: async (input, init) => {
      const request = new Request(input, {
        ...init,
        body: await new Response(init?.body).arrayBuffer(),
      });
      return communityMediaRender(request, processor, {
        authorize: async () => true,
        current: async (_community, id) => f.repository.get(id),
        song: async () => f.song,
        now: f.now,
      });
    },
  });
  const item = await f.reserve({
    requestId: "ffmpeg_0001",
    recordingSha256: await sha256(source),
    bytes: source.length,
  });
  await f.service.upload(item.id, actor, source);
  await f.service.process(item.id);
  const record = await f.repository.get(item.id);
  assert.equal(record.state, "ready", record.error);
  assert.equal(record.rendition?.videoCodec, "h264");
  assert.equal(record.rendition?.audioCodec, "aac");
  const response = await f.http(`/api/media/${item.id}/playback`, actor);
  const delivered = new Uint8Array(await response!.arrayBuffer());
  assert.equal(await sha256(delivered), record.rendition?.sha256);
  assert.ok(
    Buffer.from(delivered).indexOf("moov") <
      Buffer.from(delivered).indexOf("mdat"),
  );
  f.song.audioSha256 = "d".repeat(64);
  assert.equal(
    (await f.http(`/api/media/${item.id}/playback`, actor))?.status,
    409,
  );
});

test("lease recovery fences stale work; erasure scans tombstones for late outputs", async (t) => {
  const f = await fixture(t),
    item = await f.reserve();
  await f.service.upload(item.id, actor, f.source);
  const before = await f.repository.get(item.id);
  const leased = await f.repository.save(before, {
    state: "processing",
    claim: "lost_worker",
    leaseUntil: f.now() + 1,
    attempts: 1,
  });
  f.setNow(f.now() + 1);
  await f.service.recover();
  assert.equal((await f.repository.get(item.id)).state, "queued");
  await assert.rejects(
    f.repository.save(leased, { state: "ready" }),
    /media_state_changed/,
  );
  await f.service.process(item.id);
  assert.equal((await f.repository.get(item.id)).state, "ready");
  await f.service.withdraw(item.id, actor);
  await f.media.put(
    `${f.service.prefix(item.id)}late-output`,
    "interrupted worker fixture",
  );
  await f.service.recover();
  assert.equal(
    (await f.media.list({ prefix: f.service.prefix(item.id) })).objects.length,
    0,
  );
});

test("private render transport refuses unauthenticated calls before reading the body", async () => {
  const response = await communityMediaRender(
    new Request("https://community-media.internal/render", {
      method: "POST",
      body: "untrusted",
    }),
    {
      render: async () => {
        throw Error("must not render");
      },
    },
    {
      authorize: async () => false,
      current: async () => {
        throw Error("must not read");
      },
      song: async () => {
        throw Error("must not read");
      },
      now: () => Date.now(),
    },
  );
  assert.equal(response.status, 403);
});

// The author of a recording that is blamed is told to choose another one, and
// loses it. So only what the tool finds in the file itself may blame it.
//   the file is not a video           the recording
//   killed for want of memory         the host, tried again
//   stopped with the renderer         the host, tried again
//   no space left for the output      the host; ffmpeg exits with its own code
//   the program cannot start          the host
//   the song cannot be read           the song, never the recording
test("a render that the machine ends never blames the recording", async (t) => {
  const f = await fixture(t),
    dir = await mkdtemp(join(tmpdir(), "media-fault-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const make = async (name: string, ...args: string[]) => {
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", ...args, join(dir, name)]);
    return new Uint8Array(await readFile(join(dir, name)));
  };
  const [good, song] = await Promise.all([
    make("good.mp4", "color=c=blue:s=320x240:r=30:d=6", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p"),
    make("song.wav", "sine=frequency=440:sample_rate=48000:duration=7"),
  ]);
  const tool = async (name: string, script: string) => {
    await writeFile(join(dir, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
    return join(dir, name);
  };
  const killed = await tool("killed", "kill -KILL $$"),
    stopped = await tool("stopped", 'ffmpeg -v error -re -f lavfi -i testsrc=d=9 -f null - & sleep 0.5; kill -TERM $!; wait $!'),
    full = await tool("full", 'exec ffmpeg "${@:1:$#-1}" -f mp4 /dev/full'),
    noLibraries = await tool("no-libraries", "exit 127"),
    noMemory = await tool("no-memory", 'echo "x264 [error]: malloc of size 4194304 failed" >&2; exit 1'),
    missing = join(dir, "missing");
  const { id } = await f.reserve();
  await f.service.upload(id, actor, f.source);
  const base = await f.repository.get(id);
  const render = async (tools: { ffmpeg?: string; ffprobe?: string }, recording = good, audio = song) => {
    const audioSha256 = await sha256(audio);
    return new FFmpegMediaProcessor({ tempRoot: dir, loadSong: async () => audio, ...tools })
      .render(recording, { ...base, recordingSha256: await sha256(recording), audioSha256 }, { ...f.song, audioSha256 })
      .then(() => "rendered", (error: unknown) => (error as MediaError).code);
  };
  const noise = new Uint8Array(3000).fill(7);
  const cases: [name: string, outcome: Promise<string>, expected: string][] = [
    ["good", render({}), "rendered"],
    ["not a video", render({}, noise), "media_video_invalid"],
    ["ffmpeg killed", render({ ffmpeg: killed }), "media_renderer_interrupted"],
    ["ffprobe killed", render({ ffprobe: killed }), "media_renderer_interrupted"],
    ["ffmpeg stopped", render({ ffmpeg: stopped }), "media_renderer_interrupted"],
    ["disk full", render({ ffmpeg: full }), "media_processing_failed"],
    ["ffmpeg without its libraries", render({ ffmpeg: noLibraries }), "media_processing_failed"],
    ["ffmpeg without memory", render({ ffmpeg: noMemory }), "media_processing_failed"],
    ["ffmpeg missing", render({ ffmpeg: missing }), "media_processing_failed"],
    ["ffprobe missing", render({ ffprobe: missing }), "media_processing_failed"],
    ["song unreadable", render({}, good, noise), "media_song_audio_unavailable"],
  ];
  for (const [name, outcome, expected] of cases) assert.equal(await outcome, expected, name);
});

test("a stored recording that was damaged on the host counts as lost there, not as the author's fault", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const { id } = await f.reserve({ purpose: "public-feed", publicConsent: true });
  await f.service.upload(id, actor, f.source);
  const { sourceKey } = await f.repository.get(id);
  await f.ports.bucket.put(sourceKey!, new Uint8Array(f.source.length));
  await f.service.process(id);
  const { state, error, canRetry } = await f.service.status(id, actor);
  assert.deepEqual([state, error, canRetry], ["failed", "media_source_missing", true]);
});
