import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FFmpegMediaProcessor } from "../packages/community-media/ffmpeg.ts";
import type {
  MediaRecord,
  PublishedMediaSong,
} from "../packages/community-media/contracts.ts";
import { sha256 } from "../packages/community-media/validation.ts";

const exec = promisify(execFile);
const SECONDS = 8,
  CEILING = 1_200_000,
  BUFFER = 2_400_000;

interface Packet {
  readonly time: number;
  readonly bits: number;
  readonly key: boolean;
}

/** One clip through the real encoder, and the video packets it holds. */
async function rendered(t: TestContext, picture: string) {
  const dir = await mkdtemp(join(tmpdir(), "media-bitrate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, "source.mp4"),
    songPath = join(dir, "song.wav"),
    outputPath = join(dir, "output.mp4");
  await exec("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", picture, "-t", String(SECONDS),
    "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "16M", "-maxrate", "16M",
    "-bufsize", "16M", "-pix_fmt", "yuv420p", sourcePath,
  ]);
  await exec("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i",
    `sine=frequency=440:sample_rate=48000:duration=${SECONDS + 1}`, songPath,
  ]);
  const source = new Uint8Array(await readFile(sourcePath)),
    audio = new Uint8Array(await readFile(songPath)),
    audioSha256 = await sha256(audio);
  const { bytes, facts } = await new FFmpegMediaProcessor({
    tempRoot: dir,
    loadSong: async () => audio,
  }).render(
    source,
    {
      recordingSha256: await sha256(source),
      audioSha256,
      startSample: 0,
      durationSamples: SECONDS * 48_000,
    } as MediaRecord,
    { audioSha256 } as PublishedMediaSong,
  );
  await writeFile(outputPath, bytes);
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries",
    "packet=dts_time,size,flags", "-of", "json", outputPath,
  ]);
  const packets = (
    JSON.parse(stdout) as {
      packets: { dts_time: string; size: string; flags: string }[];
    }
  ).packets.map(
    (packet): Packet => ({
      time: Number(packet.dts_time),
      bits: Number(packet.size) * 8,
      key: packet.flags.startsWith("K"),
    }),
  );
  assert.ok(packets.length >= SECONDS * 30 - 1);
  return { facts, packets };
}

/** The most any stretch of the clip sends beyond the ceiling's own pace. */
function burst(packets: readonly Packet[]) {
  let most = 0,
    held = 0,
    before = packets[0]!.time;
  for (const { time, bits } of packets) {
    held = Math.max(0, held - CEILING * (time - before)) + bits;
    most = Math.max(most, held);
    before = time;
  }
  return most;
}

test("a busy clip keeps its size and stays under the bitrate ceiling throughout", async (t) => {
  const { facts, packets } = await rendered(
    t,
    "testsrc2=s=720x1280:r=30,noise=alls=40:allf=t",
  );
  assert.deepEqual([facts.width, facts.height], [720, 1280]);
  const most = burst(packets);
  // A twentieth is left for the container's own bytes in each packet.
  assert.ok(most <= BUFFER * 1.05, `${most} bits held, ${BUFFER} allowed`);
  const average =
    packets.reduce((sum, packet) => sum + packet.bits, 0) / SECONDS;
  assert.ok(average > CEILING / 2, `${average} bit/s is too calm to prove it`);
  assert.ok(average <= CEILING + BUFFER / SECONDS, `${average} bit/s`);
});

test("a clip has a full picture at least every two seconds", async (t) => {
  const { packets } = await rendered(t, "color=c=blue:s=720x1280:r=30");
  const full = packets.filter((packet) => packet.key).map(({ time }) => time);
  assert.ok(full.length >= SECONDS / 2, `${full.length} full pictures`);
  for (const [index, time] of full.slice(1).entries())
    assert.ok(time - full[index]! <= 2.001, `${time - full[index]!} s apart`);
});
