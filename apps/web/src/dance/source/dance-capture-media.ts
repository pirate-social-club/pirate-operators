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
  type EncodedPacket,
} from "mediabunny";
import type { DanceSession } from "./dance-preparation-api.ts";
import {
  DANCE_PICTURE_HOLD_LIMIT_MS,
  DANCE_SOURCE_START_LIMIT_MS,
  isNoPoseDanceWindow,
  validDanceCaptureWindow,
} from "./dance-capture-window.ts";

const refused = () => new Error("dance_capture_incomplete");

/** Keep the complete zero-based capture prefix, including its assigned cue.
 * Only the tail after the frozen endpoint is removed. Packets are copied,
 * never re-encoded, stretched or shifted to make an incomplete take fit. */
export async function boundDanceRecording(input: {
  readonly file: File;
  readonly window: Pick<DanceSession, "body_start_ms" | "body_end_ms" | "cue">;
  readonly maximumBytes: number;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}): Promise<File> {
  const current = () => {
    input.signal.throwIfAborted();
    input.assertCurrent();
  };
  const {
    body_start_ms: bodyStartMs,
    body_end_ms: bodyEndMs,
    cue,
  } = input.window;
  const { start_ms: cueStartMs, end_ms: cueEndMs, hold_ms: cueHoldMs } = cue;
  const noPose = isNoPoseDanceWindow(input.window);
  current();
  if (
    !validDanceCaptureWindow(input.window) ||
    !Number.isSafeInteger(input.maximumBytes) ||
    input.maximumBytes <= 0
  )
    throw refused();
  const end = bodyEndMs / 1000;
  const fitsCue = (start: number) =>
    noPose
      ? Math.round(start * 1e6) === 0
      : Math.round(
          (Math.max(start, cueStartMs / 1000) + cueHoldMs / 1000) * 1e6,
        ) <=
        cueEndMs * 1000;
  const audioStartLimitMs = noPose ? DANCE_SOURCE_START_LIMIT_MS : bodyStartMs;
  const source = new Input({
    source: new BlobSource(input.file),
    formats: ALL_FORMATS,
  });
  const target = new BufferTarget();
  const output = new Output({
    target,
    format: new Mp4OutputFormat({
      fastStart: "fragmented",
      minimumFragmentDuration: 1,
    }),
  });
  const abort = () => {
    source.dispose();
    void output.cancel().catch(() => {});
  };
  input.signal.addEventListener("abort", abort, { once: true });
  try {
    const [video, audio] = await Promise.all([
      source.getPrimaryVideoTrack(),
      source.getPrimaryAudioTrack(),
    ]);
    current();
    const [videoCodec, audioCodec] = await Promise.all([
      video?.getCodec(),
      audio?.getCodec(),
    ]);
    if (
      !video ||
      !audio ||
      videoCodec !== "avc" ||
      (audioCodec !== "aac" && audioCodec !== "opus")
    )
      throw refused();
    const [videoConfig, audioConfig] = await Promise.all([
      video.getDecoderConfig(),
      audio.getDecoderConfig(),
    ]);
    current();
    if (!videoConfig || !audioConfig) throw refused();
    const videoOutput = new EncodedVideoPacketSource("avc"),
      audioOutput = new EncodedAudioPacketSource(audioCodec);
    output.addVideoTrack(videoOutput);
    output.addAudioTrack(audioOutput);
    await output.start();
    current();
    const starts = { video: Infinity, audio: Infinity };
    const copy = async (kind: "video" | "audio") => {
      const track = kind === "video" ? video : audio;
      const sink = new EncodedPacketSink(track);
      let first = true,
        held: EncodedPacket | null = null,
        coveredUntil = 0;
      const write = async (packet: EncodedPacket, lasts: number) => {
        const duration = Math.min(lasts, end - packet.timestamp);
        const bounded =
          duration === packet.duration ? packet : packet.clone({ duration });
        if (kind === "video")
          await videoOutput.add(
            bounded,
            first ? { decoderConfig: videoConfig } : undefined,
          );
        else
          await audioOutput.add(
            bounded,
            first ? { decoderConfig: audioConfig } : undefined,
          );
        first = false;
      };
      for await (const packet of sink.packets()) {
        current();
        // The app's realtime baseline capture has no reordered frames. Do not
        // cut a dependency out of another encoder's reordered stream.
        if (
          packet.timestamp < (held?.timestamp ?? -Infinity) ||
          packet.duration <= 0
        )
          throw refused();
        // Non-presented AAC pre-roll may seed decoder history. This path
        // cannot preserve negative timestamps, so refuse instead of silently
        // dropping a packet or shifting either track to make it fit.
        if (packet.timestamp < 0) throw refused();
        if (!held) {
          starts[kind] = packet.timestamp;
          if (
            kind === "video"
              ? packet.type !== "key" || !fitsCue(packet.timestamp)
              : Math.round(packet.timestamp * 1e6) > audioStartLimitMs * 1000
          )
            throw refused();
          coveredUntil = packet.timestamp;
        } else {
          let lasts = held.duration;
          // The recorder skips pictures while the encoder is behind. Inside a
          // file fragment it already writes the picture before them as lasting
          // until the next one; the last picture of a fragment it does not.
          // Give both the same meaning and the same limit. Sound has no such
          // stand-in, so a hole in it always ends the take.
          if (
            kind === "video" &&
            Math.round(
              (Math.min(packet.timestamp, end) - held.timestamp) * 1e6,
            ) >
              DANCE_PICTURE_HOLD_LIMIT_MS * 1000
          )
            throw refused();
          if (coveredUntil < end && packet.timestamp - coveredUntil > 0.000001) {
            if (kind === "audio") throw refused();
            lasts = packet.timestamp - held.timestamp;
            coveredUntil = packet.timestamp;
          }
          await write(held, lasts);
        }
        held = packet;
        if (packet.timestamp >= end) break;
        coveredUntil = Math.max(
          coveredUntil,
          packet.timestamp + packet.duration,
        );
      }
      current();
      if (held && held.timestamp < end) await write(held, held.duration);
      if (first || coveredUntil + 0.000001 < end) throw refused();
      if (kind === "video") videoOutput.close();
      else audioOutput.close();
    };
    await Promise.all([copy("video"), copy("audio")]);
    current();
    if (Math.round(Math.min(starts.video, starts.audio) * 1e6) !== 0)
      throw refused();
    await output.finalize();
    current();
    if (!target.buffer || target.buffer.byteLength > input.maximumBytes)
      throw new Error("dance_capture_size_exceeded");
    const file = new File([target.buffer], "dance-recording.mp4", {
      type: "video/mp4",
    });
    const verified = new Input({
      source: new BlobSource(file),
      formats: ALL_FORMATS,
    });
    try {
      const [v, a] = await Promise.all([
        verified.getPrimaryVideoTrack(),
        verified.getPrimaryAudioTrack(),
      ]);
      current();
      if (!v || !a) throw refused();
      const [videoEnd, audioEnd, containerEnd, videoStart, audioStart] =
        await Promise.all([
          v.computeDuration(),
          a.computeDuration(),
          verified.computeDuration(),
          v.getFirstTimestamp(),
          a.getFirstTimestamp(),
        ]);
      current();
      if (
        Math.round(Math.min(videoStart, audioStart) * 1e6) !== 0 ||
        !fitsCue(videoStart) ||
        Math.round(audioStart * 1e6) > audioStartLimitMs * 1000 ||
        [videoEnd, audioEnd, containerEnd].some(
          (value) => Math.round(value * 1000) !== bodyEndMs,
        )
      )
        throw refused();
    } finally {
      verified.dispose();
    }
    return file;
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    input.signal.removeEventListener("abort", abort);
    source.dispose();
  }
}
