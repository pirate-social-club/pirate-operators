/** Node-only community processor. Never import into a Worker bundle. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  MediaProcessor,
  MediaRecord,
  PublishedMediaSong,
} from "./contracts.ts";
import {
  MAX_MEDIA_BYTES,
  MediaError,
  requireMedia,
  sha256,
} from "./validation.ts";
import { verifyVideoTiming } from "./video-timing.ts";
const exec = promisify(execFile);
export const DEFAULT_RENDER_TIMEOUT_MS = 90_000;
interface Probe {
  streams: {
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    duration?: string;
  }[];
  format: { duration: string };
}
export interface FFmpegMediaOptions {
  /** Private work directory, supplied by the community operator. */
  tempRoot: string;
  /** Exact published song bytes, from a server-owned verified reader. */
  loadSong(song: PublishedMediaSong): Promise<Uint8Array>;
  ffmpeg?: string;
  ffprobe?: string;
  /** Hard wall-clock limit for one complete render (probe + transcode + verify). */
  renderTimeoutMs?: number;
}
function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: string; code?: string; killed?: boolean; signal?: string };
  return (
    e.name === "AbortError" ||
    e.code === "ABORT_ERR" ||
    Boolean(e.killed && (e.signal === "SIGKILL" || e.signal === "SIGTERM"))
  );
}
/** What a tool says when the machine, not the file, stopped it. It then ends
 * with an exit code of its own, as for a file that it cannot read. */
const MACHINE_FAULT =
  /No space left on device|Disk quota exceeded|Cannot allocate memory|malloc of size \d+ failed|Too many open files|Input\/output error|Resource temporarily unavailable|Permission denied|Read-only file system/i;
/** Why ffmpeg or ffprobe failed. The recording is blamed only when the tool ran
 * to its own end and the machine was not the reason: its author is then told to
 * choose another, and loses this one. */
function toolFailure(error: unknown): MediaError {
  if (error instanceof MediaError) return error;
  if (isAbortError(error)) return new MediaError("media_render_timeout", 504);
  const { code, signal, stderr } = error as { code?: unknown; signal?: unknown; stderr?: unknown };
  // 255 is how ffmpeg ends after SIGTERM, 137 how a shell reports SIGKILL.
  if (signal || code === 255 || code === 137)
    return new MediaError("media_renderer_interrupted", 503);
  // 126 and 127: it could not start, or did not find its libraries.
  return typeof code === "number" && code !== 126 && code !== 127 && !MACHINE_FAULT.test(String(stderr ?? ""))
    ? new MediaError("media_video_invalid", 422)
    : new MediaError("media_processing_failed", 503);
}
export class FFmpegMediaProcessor implements MediaProcessor {
  readonly options: FFmpegMediaOptions;
  constructor(options: FFmpegMediaOptions) {
    this.options = options;
  }
  async probe(path: string, signal?: AbortSignal): Promise<Probe> {
    const { stdout } = await exec(
      this.options.ffprobe ?? "ffprobe",
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        "mov,matroska,webm,wav,mp3,flac,ogg",
        "-show_entries",
        "stream=codec_type,codec_name,width,height,duration:format=duration",
        "-of",
        "json",
        path,
      ],
      {
        timeout: 15_000,
        maxBuffer: 128 * 1024,
        killSignal: "SIGKILL",
        ...(signal ? { signal } : {}),
      },
    );
    return JSON.parse(stdout) as Probe;
  }
  async render(
    source: Uint8Array,
    media: MediaRecord,
    song: PublishedMediaSong,
    options?: { signal?: AbortSignal },
  ) {
    // The stored copy was right a moment ago, so this was damaged on the way.
    requireMedia(
      source.byteLength > 0 &&
        source.byteLength <= MAX_MEDIA_BYTES &&
        (await sha256(source)) === media.recordingSha256,
      "media_processing_failed",
      503,
    );
    const timeoutMs = this.options.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new MediaError("media_render_timeout", 504));
    }, timeoutMs);
    timer.unref?.();
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;
    const throwIfAborted = () => {
      if (timedOut) throw new MediaError("media_render_timeout", 504);
      if (options?.signal?.aborted) {
        throw new MediaError("media_renderer_interrupted", 503);
      }
    };
    try {
      const audio = await this.options.loadSong(song);
      throwIfAborted();
      requireMedia(
        audio.byteLength <= 25 * 1024 * 1024 &&
          (await sha256(audio)) === media.audioSha256 &&
          song.audioSha256 === media.audioSha256,
        "media_song_audio_mismatch",
        422,
      );
      const dir = await mkdtemp(join(this.options.tempRoot, "community-media-"));
      try {
        const original = join(dir, "recording"),
          canonical = join(dir, "song"),
          output = join(dir, "rendition.mp4");
        await Promise.all([
          writeFile(original, source, { mode: 0o600 }),
          writeFile(canonical, audio, { mode: 0o600 }),
        ]);
        throwIfAborted();
        const [videoResult, audioResult] = await Promise.allSettled([
          this.probe(original, signal),
          this.probe(canonical, signal),
        ]);
        throwIfAborted();
        if (videoResult.status === "rejected") {
          throw toolFailure(videoResult.reason);
        }
        if (audioResult.status === "rejected") {
          // These are the song's bytes, never the recording's.
          const failure = toolFailure(audioResult.reason);
          throw failure.code === "media_video_invalid"
            ? new MediaError("media_song_audio_unavailable", 503)
            : failure;
        }
        const videoProbe = videoResult.value;
        const audioProbe = audioResult.value;
        const video = videoProbe.streams.find((s) => s.codec_type === "video"),
          duration = media.durationSamples / 48_000;
        requireMedia(
          video &&
            (video.width ?? 0) > 0 &&
            (video.height ?? 0) > 0 &&
            (video.width ?? 0) <= 4096 &&
            (video.height ?? 0) <= 4096,
          "media_video_invalid",
          422,
        );
        requireMedia(
          audioProbe.streams.some((s) => s.codec_type === "audio") &&
            Number(audioProbe.format.duration) + 0.04 >=
              (media.startSample + media.durationSamples) / 48_000,
          "media_source_too_short",
          422,
        );
        try {
          await verifyVideoTiming(
            original,
            duration,
            "source",
            this.options.ffprobe,
            signal,
          );
        } catch (error) {
          throwIfAborted();
          throw toolFailure(error);
        }
        // Finite duration, protocols and formats, single thread and timeout bound
        // untrusted input. Source audio and all metadata are deliberately omitted.
        try {
          await exec(
            this.options.ffmpeg ?? "ffmpeg",
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-nostdin",
              "-y",
              "-threads",
              "1",
              "-protocol_whitelist",
              "file,pipe",
              "-format_whitelist",
              "mov,matroska,webm",
              "-i",
              original,
              "-ss",
              String(media.startSample / 48_000),
              "-protocol_whitelist",
              "file,pipe",
              "-format_whitelist",
              "mov,matroska,webm,wav,mp3,flac,ogg",
              "-i",
              canonical,
              "-t",
              String(duration),
              "-map",
              "0:v:0",
              "-map",
              "1:a:0",
              "-map_metadata",
              "-1",
              "-map_chapters",
              "-1",
              "-vf",
              "scale=w='min(720,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
              "-c:v",
              "libx264",
              "-threads",
              "1",
              "-preset",
              "veryfast",
              "-crf",
              "23",
              "-pix_fmt",
              "yuv420p",
              "-r",
              "30",
              "-c:a",
              "aac",
              "-b:a",
              "128k",
              "-ar",
              "48000",
              "-ac",
              "2",
              "-movflags",
              "+faststart",
              "-fs",
              String(MAX_MEDIA_BYTES),
              output,
            ],
            {
              timeout: Math.min(60_000, timeoutMs),
              maxBuffer: 128 * 1024,
              killSignal: "SIGKILL",
              signal,
            },
          );
        } catch (error) {
          throwIfAborted();
          throw toolFailure(error);
        }
        throwIfAborted();
        const bytes = new Uint8Array(await readFile(output)),
          probe = await this.probe(output, signal);
        const rendered = probe.streams.find((s) => s.codec_type === "video"),
          sound = probe.streams.find((s) => s.codec_type === "audio");
        requireMedia(
          rendered?.codec_name === "h264" && sound?.codec_name === "aac",
          "media_rendition_invalid",
          422,
        );
        const timing = await verifyVideoTiming(
          output,
          duration,
          "rendition",
          this.options.ffprobe,
          signal,
        );
        return {
          bytes,
          facts: {
            sha256: await sha256(bytes),
            bytes: bytes.byteLength,
            durationMs: timing.durationMs,
            width: rendered.width!,
            height: rendered.height!,
            videoCodec: "h264" as const,
            audioCodec: "aac" as const,
          },
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
