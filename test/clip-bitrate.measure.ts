// Side branch only: the same clips through the encoder of 21e0b077 and the new one.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FFmpegMediaProcessor as Before } from "../packages/community-media/ffmpeg-before.ts";
import { FFmpegMediaProcessor as After } from "../packages/community-media/ffmpeg.ts";
import { sha256 } from "../packages/community-media/validation.ts";

const exec = promisify(execFile), SECONDS = 12, TURNS = 3;
const clips = {
  calm: "gradients=s=720x1280:r=30:speed=0.01",
  lively: "testsrc2=s=720x1280:r=30,noise=alls=12:allf=t",
  zoom: "mandelbrot=s=720x1280:r=30",
  extreme: "testsrc2=s=720x1280:r=30,noise=alls=40:allf=t",
};
const dir = await mkdtemp(join(tmpdir(), "clip-measure-"));
console.log(`processor: ${cpus()[0]!.model}, one encoder thread, ${SECONDS} s clips, median of ${TURNS} whole renders`);
console.log("clip     encoder  bytes     video kbit/s  busiest 2 s kbit/s  full pictures  likeness(SSIM)  seconds");
try {
  const song = join(dir, "song.wav");
  await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${SECONDS + 1}`, song]);
  const audio = new Uint8Array(await readFile(song)), audioSha256 = await sha256(audio);
  for (const [name, picture] of Object.entries(clips)) {
    const path = join(dir, `${name}.mp4`);
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", picture, "-t", String(SECONDS), "-c:v", "libx264", "-preset", "veryfast", "-b:v", "16M", "-maxrate", "16M", "-bufsize", "16M", "-pix_fmt", "yuv420p", path]);
    const source = new Uint8Array(await readFile(path)), recordingSha256 = await sha256(source);
    const times: Record<string, number[]> = { before: [], after: [] }, files: Record<string, string> = {};
    for (let turn = 0; turn < TURNS; turn++)
      for (const [label, Encoder] of [["before", Before], ["after", After]] as const) {
        const start = performance.now();
        const { bytes } = await new Encoder({ tempRoot: dir, loadSong: async () => audio }).render(
          source, { recordingSha256, audioSha256, startSample: 0, durationSamples: SECONDS * 48_000 } as never, { audioSha256 } as never);
        times[label]!.push((performance.now() - start) / 1000);
        files[label] = join(dir, `${name}-${label}.mp4`);
        await writeFile(files[label]!, bytes);
      }
    for (const label of ["before", "after"]) {
      const file = files[label]!;
      const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=dts_time,size,flags", "-of", "json", file]);
      const packets = (JSON.parse(stdout) as { packets: { dts_time: string; size: string; flags: string }[] }).packets
        .map((p) => ({ at: Number(p.dts_time), bits: Number(p.size) * 8, key: p.flags.startsWith("K") }));
      const total = packets.reduce((n, p) => n + p.bits, 0) / SECONDS;
      const busiest = Math.max(...packets.map((a) => packets.filter((p) => p.at >= a.at && p.at < a.at + 2).reduce((n, p) => n + p.bits, 0))) / 2;
      const { stderr } = await exec("ffmpeg", ["-hide_banner", "-i", file, "-i", path, "-lavfi", "[0:v][1:v]ssim", "-f", "null", "-"], { maxBuffer: 1 << 24 });
      const likeness = /All:([\d.]+)/.exec(stderr)?.[1] ?? "?";
      const median = times[label]!.toSorted((a, b) => a - b)[Math.floor(TURNS / 2)]!;
      console.log([name.padEnd(8), label.padEnd(7), String((await readFile(file)).length).padEnd(9), (total / 1000).toFixed(0).padEnd(13), (busiest / 1000).toFixed(0).padEnd(19), String(packets.filter((p) => p.key).length).padEnd(14), likeness.padEnd(15), median.toFixed(1)].join("  "));
    }
  }
} finally { await rm(dir, { recursive: true, force: true }); }
