// Generates an original non-musical constant-bitrate MP3 test signal (>= 180s)
// using ffmpeg and measures its exact duration with ffprobe.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface GeneratedTestMp3 {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly durationMs: number;
  readonly bitrateBps: number;
}

export function generateConstantBitrateTestMp3(options: {
  readonly durationSeconds?: number;
  readonly frequencyHz?: number;
  readonly bitrateKbps?: number;
} = {}): GeneratedTestMp3 {
  const durationSeconds = options.durationSeconds ?? 186;
  const frequencyHz = options.frequencyHz ?? 220;
  const bitrateKbps = options.bitrateKbps ?? 64;
  if (durationSeconds < 180) {
    throw new Error("test MP3 duration must be at least 180 seconds");
  }
  const dir = mkdtempSync(join(tmpdir(), "pirate-e2e-mp3-"));
  const outPath = join(dir, "signal.mp3");
  try {
    execFileSync(
      "ffmpeg",
      [
        "-v", "error",
        "-y",
        "-f", "lavfi",
        "-i", `sine=frequency=${frequencyHz}:sample_rate=44100:duration=${durationSeconds}`,
        "-ac", "1",
        "-c:a", "libmp3lame",
        "-b:a", `${bitrateKbps}k`,
        "-minrate", `${bitrateKbps}k`,
        "-maxrate", `${bitrateKbps}k`,
        "-bufsize", `${bitrateKbps}k`,
        "-write_xing", "1",
        "-id3v2_version", "0",
        "-f", "mp3",
        outPath,
      ],
      { stdio: "pipe" },
    );

    const probeRaw = execFileSync(
      "ffprobe",
      [
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        outPath,
      ],
      { encoding: "utf8" },
    );
    const probe = JSON.parse(probeRaw) as {
      format?: { duration?: string; bit_rate?: string };
      streams?: Array<{ codec_name?: string; duration?: string }>;
    };
    const stream = probe.streams?.[0];
    if (stream?.codec_name !== "mp3") {
      throw new Error(`unexpected generated audio codec: ${stream?.codec_name ?? "none"}`);
    }
    const rawDuration = Number(probe.format?.duration ?? stream.duration);
    if (!Number.isFinite(rawDuration) || rawDuration < 180) {
      throw new Error(`unexpected generated audio duration: ${rawDuration}`);
    }
    const buf = readFileSync(outPath);
    const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
    copy.set(buf);
    return {
      bytes: copy,
      durationMs: Math.round(rawDuration * 1000),
      bitrateBps: Number(probe.format?.bit_rate ?? bitrateKbps * 1000),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
