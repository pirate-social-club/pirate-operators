/** Actual original c7 packet-copy controller and exact encoded fixture.
 * Confirms file-prefix semantics; never physical camera acceptance. */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
} from "mediabunny";
import { boundDanceRecording } from "../src/dance/source/dance-capture-media.ts";
const window = {
  body_start_ms: 0,
  body_end_ms: 8013,
  cue: {
    kind: "none" as const,
    start_ms: 0 as const,
    end_ms: 0 as const,
    hold_ms: 0 as const,
  },
};
async function fixture(name = "capture-prefix-avc-aac.mp4") {
  return new File(
    [
      new Uint8Array(
        await readFile(new URL(`./dance-fixtures/${name}`, import.meta.url)),
      ),
    ],
    "take.mp4",
    { type: "video/mp4" },
  );
}
async function packets(file: File) {
  const input = new Input({
    source: new BlobSource(file),
    formats: ALL_FORMATS,
  });
  try {
    const video = await input.getPrimaryVideoTrack(),
      audio = await input.getPrimaryAudioTrack();
    assert.ok(video && audio);
    const read = async (track: typeof video | typeof audio) => {
      const rows = [];
      for await (const p of new EncodedPacketSink(track).packets())
        rows.push({
          timestamp: p.timestamp,
          duration: p.duration,
          digest: createHash("sha256").update(p.data).digest("hex"),
        });
      return rows;
    };
    return {
      video: await read(video),
      audio: await read(audio),
      ends: await Promise.all([
        video.computeDuration(),
        audio.computeDuration(),
        input.computeDuration(),
      ]),
    };
  } finally {
    input.dispose();
  }
}
test("non-frame-aligned frozen no-pose endpoint preserves every prefix packet hash and timestamp", async () => {
  const file = await fixture(),
    before = await packets(file);
  const bounded = await boundDanceRecording({
    file,
    window,
    maximumBytes: 1000000,
    signal: new AbortController().signal,
    assertCurrent: () => {},
  });
  const after = await packets(bounded);
  assert.deepEqual(
    after.ends.map((n) => Math.round(n * 1000)),
    [8013, 8013, 8013],
  );
  for (const kind of ["video", "audio"] as const) {
    const original = before[kind].filter(
      (p) => p.timestamp >= 0 && p.timestamp < 8.013,
    );
    assert.deepEqual(
      after[kind].map((p) => [p.timestamp, p.digest]),
      original.map((p) => [p.timestamp, p.digest]),
    );
    assert.equal(after[kind][0]!.timestamp, 0);
  }
});
test("negative AAC pre-roll, incomplete endpoint and byte overflow refuse rather than invent coverage", async () => {
  const options = {
    window,
    maximumBytes: 1000000,
    signal: new AbortController().signal,
    assertCurrent: () => {},
  };
  await assert.rejects(
    boundDanceRecording({
      ...options,
      file: await fixture("capture-preroll-avc-aac.mp4"),
    }),
    /incomplete/,
  );
  await assert.rejects(
    boundDanceRecording({
      ...options,
      window: { ...window, body_end_ms: 9000 },
      file: await fixture(),
    }),
    /incomplete/,
  );
  await assert.rejects(
    boundDanceRecording({
      ...options,
      maximumBytes: 100,
      file: await fixture(),
    }),
    /size_exceeded/,
  );
});
test("abort or changed authority during media work cannot return a usable file", async () => {
  for (const reason of ["abort", "authority"] as const) {
    const abort = new AbortController();
    let current = true;
    const pending = boundDanceRecording({
      file: await fixture(),
      window,
      maximumBytes: 1000000,
      signal: abort.signal,
      assertCurrent: () => {
        if (!current) throw Error("revoked");
      },
    });
    queueMicrotask(() => {
      if (reason === "abort") abort.abort();
      else current = false;
    });
    await assert.rejects(pending);
  }
});

type Rows = Awaited<ReturnType<typeof packets>>["video"];
const holes = (rows: Rows) =>
  rows.filter(
    (p, i) =>
      i > 0 &&
      p.timestamp - rows[i - 1]!.timestamp - rows[i - 1]!.duration > 0.001,
  ).length;
/** The fixture written again the way the recorder writes a take, without the
 * packets a busy encoder skipped. */
async function withSkipped(
  skipped: (kind: "video" | "audio", timestamp: number) => boolean,
) {
  const input = new Input({
    source: new BlobSource(await fixture()),
    formats: ALL_FORMATS,
  });
  try {
    const video = await input.getPrimaryVideoTrack(),
      audio = await input.getPrimaryAudioTrack();
    assert.ok(video && audio);
    const target = new BufferTarget();
    const output = new Output({
      target,
      format: new Mp4OutputFormat({
        fastStart: "fragmented",
        minimumFragmentDuration: 1,
      }),
    });
    const pictures = new EncodedVideoPacketSource("avc"),
      sound = new EncodedAudioPacketSource("aac");
    output.addVideoTrack(pictures);
    output.addAudioTrack(sound);
    await output.start();
    const videoConfig = (await video.getDecoderConfig())!,
      audioConfig = (await audio.getDecoderConfig())!;
    let missing = 0;
    const rows = [];
    for (const [kind, track] of [
      ["video", video],
      ["audio", audio],
    ] as const)
      for await (const packet of new EncodedPacketSink(track).packets())
        if (skipped(kind, packet.timestamp)) missing++;
        else rows.push({ kind, packet });
    // In the order of a live take. A track written ahead of the other would
    // let the writer close the hole at the end of a fragment.
    rows.sort((a, b) => a.packet.timestamp - b.packet.timestamp);
    for (const { kind, packet } of rows)
      if (kind === "video")
        await pictures.add(packet, { decoderConfig: videoConfig });
      else await sound.add(packet, { decoderConfig: audioConfig });
    pictures.close();
    sound.close();
    await output.finalize();
    return {
      missing,
      file: new File([target.buffer!], "take.mp4", { type: "video/mp4" }),
    };
  } finally {
    input.dispose();
  }
}
const bound = (file: File) =>
  boundDanceRecording({
    file,
    window,
    maximumBytes: 1000000,
    signal: new AbortController().signal,
    assertCurrent: () => {},
  });
// The fixture has a key picture every second from 1.021 s on. The recorder
// closes a fragment there, and only there the file shows the hole.
for (const [name, from, to, count, shown] of [
  ["one picture before a key picture", 3.98, 4.02, 1, 1],
  ["several pictures before a key picture", 3.7, 4.02, 9, 1],
  ["several pictures inside a second", 3.3, 3.6, 9, 0],
  ["the last pictures of the take", 7.8, 8.02, 6, 1],
  ["most of a second", 3.05, 3.95, 27, 0],
  ["most of a second before a key picture", 3.1, 4.02, 27, 1],
  ["more than a second", 3.5, 5.02, 45, 1],
] as const)
  test(`a take that skipped ${name} keeps every other packet and holds the picture before them`, async () => {
    const take = await withSkipped(
      (kind, t) => kind === "video" && t > from && t < to,
    );
    assert.equal(take.missing, count);
    const before = await packets(take.file);
    assert.equal(holes(before.video), shown);
    const after = await packets(await bound(take.file));
    assert.deepEqual(
      after.ends.map((n) => Math.round(n * 1000)),
      [8013, 8013, 8013],
    );
    for (const kind of ["video", "audio"] as const) {
      const rows = after[kind];
      assert.deepEqual(
        rows.map((p) => [p.timestamp, p.digest]),
        before[kind]
          .filter((p) => p.timestamp < 8.013)
          .map((p) => [p.timestamp, p.digest]),
      );
      rows.forEach((p, i) => {
        const next = rows[i + 1]?.timestamp ?? 8.013;
        assert.ok(
          Math.abs(p.timestamp + p.duration - next) < 0.001,
          `${kind} at ${p.timestamp} lasts until ${next}`,
        );
      });
    }
  });
test("a microphone that starts more than 250 ms late still ends the take", async () => {
  const take = await withSkipped((kind, t) => kind === "audio" && t < 0.27);
  assert.ok(take.missing > 0);
  await assert.rejects(bound(take.file), /^Error: dance_capture_incomplete$/);
});
test("one missing piece of sound still ends the take", async () => {
  const near = (await packets(await fixture())).audio.filter(
    (p) => p.timestamp > 3.9 && p.timestamp < 4.1,
  );
  let refusals = 0;
  for (const lost of near) {
    const take = await withSkipped(
      (kind, t) => kind === "audio" && Math.abs(t - lost.timestamp) < 0.001,
    );
    assert.equal(take.missing, 1);
    // The file shows the hole only where a fragment ends.
    if (holes((await packets(take.file)).audio) === 0) continue;
    refusals++;
    await assert.rejects(bound(take.file), /incomplete/);
  }
  assert.ok(refusals > 0);
});
