import {
  BufferTarget,
  CmafOutputFormat,
  HlsOutputFormat,
  MediaStreamAudioTrackSource,
  Output,
  PathedTarget,
  Quality,
  VideoSample,
  VideoSampleSource,
  canEncodeAudio,
  canEncodeVideo,
  type AudioEncodingConfig,
  type VideoEncodingConfig,
} from "mediabunny";
import { LIVE_AUDIO_BITRATE, LIVE_VIDEO_BITRATE } from "../../../../packages/community/live.ts";
import { LIVE_DISK_FULL, LiveUploadRejected } from "./live-client.ts";

export interface LiveCaptureSession {
  readonly error: Promise<void>;
  readonly uploadedPaths: () => readonly string[];
  readonly bytesUploaded: () => number;
  readonly stop: () => Promise<void>;
  readonly encoderStoppedAtMs: () => number | undefined;
  readonly cancel: () => Promise<void>;
  readonly replaceVideoTrack: (track: MediaStreamTrack) => Promise<void>;
}
export interface LiveUploadMetadata {
  captureCompletedAtMs: number;
  /** Browser cancellation only. Never included in the HTTP headers. */
  readonly signal?: AbortSignal;
  /** Exact EXTINF and program date of this segment from the muxer. */
  segmentTiming?: string;
}
export interface LiveCaptureOptions {
  readonly stream: MediaStream;
  /** The Swarm feed serves the media playlist directly. */
  readonly singleRendition?: boolean;
  readonly upload: (path: string, body: ArrayBuffer, metadata?: LiveUploadMetadata) => Promise<void>;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
  readonly targetDurationSeconds?: number;
}

function playlistBody(text: string) {
  return text.trimEnd().replace(/\r?\n#EXT-X-ENDLIST$/, "").trimEnd();
}

// Match the live ingest timing contract without rounding the muxer's EXTINF.
function segmentTiming(text: string, path: string) {
  const lines = text.split(/\r?\n/);
  const duration = /^#EXTINF:([0-9]{1,3}(?:\.[0-9]{1,12})?),$/.exec(lines.at(-3) ?? "")?.[1];
  const date = /^#EXT-X-PROGRAM-DATE-TIME:(.+)$/.exec(lines.at(-2) ?? "")?.[1];
  if (lines[0] !== "#EXTM3U" || lines.at(-1) !== path || !duration || !date ||
      !(Number(duration) > 0 && Number(duration) <= 60) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) return;
  return duration + "," + date;
}

/** Calls `run` after `ms` in which the page was running. A page that stood still, with a busy
 * computer or in the background, sent nothing in that time and could hear no answer. */
function deadline(ms: number, run: () => void) {
  const step = 1_000;
  let left = ms, timer: ReturnType<typeof setTimeout>;
  const next = () => {
    const wait = Math.min(step, left), at = Date.now();
    timer = setTimeout(() => {
      left -= Math.min(Math.max(wait, Date.now() - at), wait + step);
      if (left > 0) next(); else run();
    }, wait);
  };
  next();
  return () => clearTimeout(timer);
}

/** A browser can report AAC and still fail to make it. The next start in this
 * page then takes Opus first, so the host is not stopped at every try. */
let aacFailed = false;

// Before a host shares an invitation there are no media tracks. Use the
// requested preview settings, then check the actual tracks before admission.
async function encodingPlan(
  options: Partial<Omit<LiveCaptureOptions, "upload">>,
) {
  const video = options.stream?.getVideoTracks()[0];
  const audio = options.stream?.getAudioTracks()[0];
  if (options.stream && (!video || !audio || video.readyState === "ended" || audio.readyState === "ended"))
    throw new Error("live_capture_requires_camera_and_microphone");
  const settings = video?.getSettings() ?? {};
  const width = settings.width ?? 1280;
  const height = settings.height ?? 720;
  const pixels = width * height;
  const profile =
    pixels <= 640 * 480
      ? "avc1.42e01e"
      : pixels <= 1280 * 720
        ? "avc1.42e01f"
        : "avc1.42e028";
  const videoBitrate = options.videoBitrate ?? LIVE_VIDEO_BITRATE;
  const audioBitrate = options.audioBitrate ?? LIVE_AUDIO_BITRATE;
  const videoQuality = new Quality({ bitrate: videoBitrate, bitrateMode: "constant" });
  const audioQuality = new Quality({ bitrate: audioBitrate });
  const audioSettings = audio?.getSettings() ?? {};
  // Apple lists AAC for HLS and not Opus, so Opus is only for a browser that
  // cannot make AAC. The init segment names the one that was used.
  let audioCodec: "aac" | "opus" | undefined;
  for (const codec of aacFailed ? ["opus", "aac"] as const : ["aac", "opus"] as const) {
    if (await canEncodeAudio(codec, {
      numberOfChannels: audioSettings.channelCount ?? 1,
      sampleRate: audioSettings.sampleRate ?? 48_000,
      quality: audioQuality,
    })) {
      audioCodec = codec;
      break;
    }
  }
  if (
    !globalThis.isSecureContext ||
    !(await canEncodeVideo("avc", {
      width,
      height,
      quality: videoQuality,
      fullCodecString: profile,
      latencyMode: "realtime",
    })) ||
    !audioCodec
  )
    throw new Error("live_capture_capability_unavailable");
  return { videoQuality, audioQuality, audioCodec, profile };
}

export async function checkLiveCapture(stream?: MediaStream): Promise<void> {
  await encodingPlan({ stream });
}

/** Starts browser-owned live HLS/CMAF capture from the already-previewed
 * camera stream. Distinct immutable media may overlap. Mutable manifests stay
 * ordered and cannot overtake any init or segment they reference. */
export async function startLiveCapture(
  options: LiveCaptureOptions,
): Promise<LiveCaptureSession> {
  const video = options.stream.getVideoTracks()[0];
  const audio = options.stream.getAudioTracks()[0];
  if (!video || !audio) throw new Error("live_capture_requires_camera_and_microphone");
  const { videoQuality, audioQuality, audioCodec, profile } = await encodingPlan(options);

  const uploaded: string[] = [];
  let bytes = 0;
  let captureFailure: Error | undefined;
  let rejectedUpload: LiveUploadRejected | undefined;
  let encoderStoppedAtMs: number | undefined;
  let closingSourceError: Error | undefined;
  let canceled = false;
  let finalized = false;
  let rejectError!: (error: Error) => void;
  const errorPromise = new Promise<void>((_resolve, reject) => {
    rejectError = reject;
  });
  // A target or source can fail before start() hands the promise to the host.
  void errorPromise.catch(() => {});
  const asError = (error: unknown) => error instanceof Error ? error : new Error(String(error));

  // At 1.196 Mbps a 20 s window is about 3 MB. Include all active bodies,
  // the held segment and waiting manifests. Do not wait on PUTs in the muxer.
  const maxBytes = 4 * 1024 * 1024;
  const maxParts = 24;
  // Transient failures retry until this budget expires. An ACK resets the
  // no-progress watchdog, but never increases the memory or file limits.
  const budgetMs = 20_000;
  const retryBaseMs = 250;
  const retryMaxMs = 2_000;
  type Part = {
    path: string; body: ArrayBuffer; metadata: LiveUploadMetadata;
    through: number; closing: boolean; started: boolean;
    /** The last answer was that the server has no room. */
    full?: LiveUploadRejected;
  };
  const pending = new Set<Part>();
  const active = new Set<Part>();
  let held: Part | undefined;
  let initialized = false;
  let initAck = false;
  let lastSegment = 0;
  let published = 0;
  let closed = false;
  let live = new AbortController();
  let idle: Promise<void> | undefined;
  let wakeDrain: (() => void) | undefined;
  const settle = () => {
    if (!active.size && (!pending.size || canceled || live.signal.aborted)) {
      wakeDrain?.();
      wakeDrain = undefined;
      idle = undefined;
    }
  };
  const settled = () => {
    const wait = idle ??= new Promise<void>(resolve => { wakeDrain = resolve; });
    settle();
    return wait;
  };
  let alarm: (() => void) | undefined;
  /** Runs while the server refuses every playlist, and counts only time the page ran. */
  let refusal: { over: boolean; stop: () => void } | undefined;
  const startRefusal = () => {
    const counted = { over: false, stop: deadline(budgetMs, () => { counted.over = true; }) };
    return counted;
  };
  let closeOnFailure: (() => void) | undefined;
  const interrupt = (error: Error) => {
    if (canceled || live.signal.aborted) return;
    alarm?.();
    refusal?.stop();
    // The server stayed full for as long as any other fault may last.
    const full = [...pending].find(part => part.full)?.full;
    if (full && !(error instanceof LiveUploadRejected)) error = rejectedUpload ??= full;
    // After sealing starts, a transport failure belongs to this End only.
    // A failed heartbeat would revoke the capture needed for a later retry.
    if (encoderStoppedAtMs === undefined) rejectError(error);
    live.abort(error);
    settle();
    // Stop producing new data. Retain all unacknowledged parts for End.
    if (encoderStoppedAtMs === undefined) closeOnFailure?.();
  };
  const watch = (progress = false) => {
    if (progress) {
      alarm?.();
      alarm = undefined;
    }
    if (alarm !== undefined || canceled || live.signal.aborted || encoderStoppedAtMs !== undefined) return;
    if (pending.size || held)
      alarm = deadline(budgetMs, () => interrupt(new Error("live_upload_timeout")));
  };
  const backoffs = new Set<() => void>();
  const backoff = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      backoffs.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
    backoffs.add(wake);
  });
  // End resends at once and cancel leaves at once. Neither sits out a wait.
  const endBackoffs = () => { for (const wake of [...backoffs]) wake(); };
  const uploadFile = async (part: Part, signal: AbortSignal) => {
    // The caller's deadline and the watchdog abort the signal. They bound
    // the retries, so there is no attempt limit here.
    for (let delay = retryBaseMs; !canceled; delay = Math.min(delay * 2, retryMaxMs)) {
      signal.throwIfAborted();
      try {
        await options.upload(part.path, part.body, { ...part.metadata, signal });
        // A late positive acknowledgement still owns this exact entry.
        // Remove it before a subsequent End examines the retained suffix.
        pending.delete(part);
        if (part.path === "init.m4s") initAck = true;
        if (part.path === "live.m3u8") {
          published = part.through;
          refusal?.stop();
          refusal = undefined;
        }
        uploaded.push(part.path);
        bytes += part.body.byteLength;
        watch(true);
        return;
      } catch (error) {
        if (canceled) return;
        // A sibling may already have aborted the group. Keep this definitive
        // response even then, so End cannot replay a rejected file.
        part.full = error instanceof LiveUploadRejected && error.status === LIVE_DISK_FULL ? error : undefined;
        if (error instanceof LiveUploadRejected && !part.full) {
          // The next playlist names everything this one does. Go on with it, and
          // stop only when the server takes none of them for as long as any fault may last.
          if (part.path === "live.m3u8" && encoderStoppedAtMs === undefined &&
              !(refusal ??= startRefusal()).over) {
            pending.delete(part);
            // Nothing is waiting any more, so no time may run out either.
            if (!pending.size && !held) {
              alarm?.();
              alarm = undefined;
            }
            return;
          }
          rejectedUpload ??= error;
          throw error;
        }
        signal.throwIfAborted();
        await backoff(delay, signal);
      }
    }
  };
  const startPart = (part: Part) => {
    part.started = true;
    active.add(part);
    // Progress on a different file cannot hide a stuck request or retry.
    const stopWaiting = deadline(budgetMs, () => interrupt(new Error("live_upload_timeout")));
    void uploadFile(part, live.signal)
      .catch(error => interrupt(asError(error)))
      .finally(() => {
        stopWaiting();
        active.delete(part);
        pump();
      });
  };
  function pump() {
    if (canceled || live.signal.aborted) return settle();
    // Keep the muxer's final flush private until we know whether its last
    // file is just a few sound packets. In-flight PUTs still own their bytes.
    if (options.singleRendition && encoderStoppedAtMs !== undefined && !finalized) return;
    if (!initAck) {
      const init = [...pending].find(p => p.path === "init.m4s");
      if (init && !active.has(init)) startPart(init);
      return;
    }
    // The service requires n-4 to be committed even if n-1 is still in
    // flight. Anchor the window at the earliest outstanding ordinal.
    let floor = Infinity;
    for (const part of pending) {
      if (!part.path.endsWith(".m4s")) continue;
      floor = Math.min(floor, part.through);
      if (!active.has(part) && part.through < floor + 4) startPart(part);
    }
    // Never wait for the newest encoder revision to become eligible. Pick
    // the newest fully acknowledged prefix. Once all media is confirmed,
    // ENDLIST covers every untouched prefix, even before first publication.
    // An attempted revision still owns its place until acknowledged.
    const closing = finalized && closed && floor === Infinity;
    for (const path of ["live.m3u8", "master.m3u8"]) {
      const playlist = path === "live.m3u8";
      const ready = [...pending].filter(p => p.path === path && !active.has(p) &&
        (playlist ? p.through < floor : (closing && published > 0) || p.through <= published));
      const latest = playlist && closing ? undefined : ready.filter(p => !p.closing).at(-1);
      for (const part of ready) {
        if (part.started || part === latest || part.closing || (playlist && !closing && part.through === 1)) continue;
        pending.delete(part);
        if (playlist && !(closing && part.through === lastSegment)) {
          // A master produced alongside a superseded live revision can
          // never become its current master. Do not retain it until End.
          for (const master of pending)
            if (master.path === "master.m3u8" && !master.started && master.through === part.through)
              pending.delete(master);
        }
      }
      if ([...active].some(p => p.path === path)) continue;
      // During End, let the final media catch up before selecting a revision.
      if (encoderStoppedAtMs !== undefined && (!finalized || floor !== Infinity)) continue;
      const next = ready.find(p => pending.has(p));
      if (next) startPart(next);
    }
    settle();
  }
  const enqueueUpload = (part: Part) => {
    pending.add(part);
    pump();
  };

  const failCapture = (error: unknown) => {
    captureFailure ??= asError(error);
    rejectError(captureFailure);
    // Preserve the bytes even if the muxer never supplied timing. Only the
    // service can decide whether a confirmed tail is safe to include in replay.
    if (held) {
      enqueueUpload(held);
      held = undefined;
    }
    return captureFailure;
  };
  const sourceFailed = (error: unknown) => {
    if (canceled || finalized) return;
    // A codec can reject an outstanding sample as its source closes. Report
    // that loss to End without blocking the muxer's remaining file callbacks.
    if (encoderStoppedAtMs !== undefined) closingSourceError ??= asError(error);
    else failCapture(error);
  };

  let lastPlaylist: string | undefined;
  const completePart = async (path: string, body: ArrayBuffer) => {
    if (canceled || finalized) return;
    if (captureFailure) throw captureFailure;
    if (options.singleRendition && path === "master.m3u8") return;
    let size = body.byteLength + (held?.body.byteLength ?? 0);
    for (const part of pending) size += part.body.byteLength;
    const full = () => size > maxBytes || pending.size + Number(!!held) >= maxParts;
    if (full()) {
      // A delayed init ACK can fill the queue before any prefix is playable.
      // Keep the earliest waiting snapshot for progress and the newest for
      // coverage. Reclaim only untouched intermediate live/master pairs.
      const waiting = [...pending].filter(p => p.path === "live.m3u8" && !p.started && !p.closing);
      for (const older of waiting.slice(1, -1).reverse()) {
        const master = [...pending].find(p => p.path === "master.m3u8" &&
          !p.started && p.through === older.through);
        if (!master && !options.singleRendition) continue;
        pending.delete(older);
        if (master) pending.delete(master);
        size -= older.body.byteLength + (master?.body.byteLength ?? 0);
        if (!full()) break;
      }
    }
    if (full()) {
      const error = failCapture(new Error("live_upload_capacity"));
      interrupt(error);
      throw error;
    }
    const media = /^segment-([1-9]\d{0,8})\.m4s$/.exec(path);
    if (path === "init.m4s") {
      if (initialized) throw failCapture(new Error("live_init_sequence"));
      initialized = true;
    } else if (!initialized || (closed && path !== "master.m3u8") ||
        (!media && path !== "live.m3u8" && path !== "master.m3u8")) {
      throw failCapture(new Error("live_capture_sequence"));
    }
    if (media && Number(media[1]) !== lastSegment + 1)
      throw failCapture(new Error("live_segment_sequence"));
    if (media) lastSegment++;
    const part: Part = { path, body, through: lastSegment, started: false, closing: false,
      metadata: { captureCompletedAtMs: Date.now() } };
    if (media) {
      if (held) {
        const error = failCapture(new Error("live_segment_playlist_missing"));
        enqueueUpload(part);
        throw error;
      }
      held = part;
      watch();
      return;
    }
    if (path === "live.m3u8") {
      const raw = new TextDecoder().decode(body);
      const text = playlistBody(raw);
      part.closing = /\r?\n#EXT-X-ENDLIST$/.test(raw.trimEnd());
      if (part.closing && encoderStoppedAtMs === undefined)
        throw failCapture(new Error("live_playlist_sequence"));
      const names = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
      if (!text.includes('#EXT-X-MAP:URI="init.m4s"') || names.length !== lastSegment ||
          names.some((name, i) => name !== `segment-${i + 1}.m4s`))
        throw failCapture(new Error("live_segment_timing_missing"));
      closed = part.closing;
      if (held) {
        const timing = segmentTiming(text, held.path);
        if (!timing) throw failCapture(new Error("live_segment_timing_missing"));
        held.metadata.segmentTiming = timing;
        enqueueUpload(held);
        held = undefined;
        lastPlaylist = text;
      } else if (!part.closing || text !== lastPlaylist) {
        // At End the muxer repeats the last complete playlist with ENDLIST.
        throw failCapture(new Error("live_segment_playlist_missing"));
      }
    }
    // Capture retains the original buffer and completion time until ACK.
    enqueueUpload(part);
    watch();
  };
  const target = new PathedTarget(
    "master.m3u8",
    ({ path }) =>
      new BufferTarget({
        onFinalize: (buffer) => completePart(path, buffer),
      }),
  );
  const output = new Output({
    target,
    format: new HlsOutputFormat({
      segmentFormat: new CmafOutputFormat({ minimumFragmentDuration: 1 }),
      targetDuration: options.targetDurationSeconds ?? 2,
      live: true,
      // The muxer knows the timing before the playlist target finalizes.
      // Preserve it if the file write fails, but wait for the file to publish.
      onPlaylist(text) {
        if (!held) return;
        const timing = segmentTiming(playlistBody(text), held.path);
        if (timing) held.metadata.segmentTiming = timing;
      },
      getPlaylistPath: () => "live.m3u8",
      getSegmentPath: (info) => `segment-${info.n}.m4s`,
      getInitPath: () => "init.m4s",
    }),
  });
  let lastVideoMs = -Infinity;
  const videoConfig: VideoEncodingConfig = {
    codec: "avc",
    onEncodedPacket(packet) { lastVideoMs = Math.max(lastVideoMs, packet.timestamp * 1000); },
    quality: videoQuality,
    fullCodecString: profile,
    keyFrameInterval: options.targetDurationSeconds ?? 2,
    latencyMode: "realtime",
    sizeChangeBehavior: "cover",
  };
  const audioConfig: AudioEncodingConfig = {
    codec: audioCodec,
    quality: audioQuality,
  };
  const videoSource = new VideoSampleSource(videoConfig);
  const audioSource = new MediaStreamAudioTrackSource(audio, audioConfig, {
    timestampBase: "unix",
  });
  audioSource.errorPromise.catch(error => {
    // A failed upload or a closing source also ends here, and says nothing of the encoder.
    if (audioCodec === "aac" && !captureFailure && !canceled && encoderStoppedAtMs === undefined) aacFailed = true;
    sourceFailed(error);
  });
  output.addVideoTrack(videoSource, { isRelativeToUnixEpoch: true });
  output.addAudioTrack(audioSource, { isRelativeToUnixEpoch: true });
  await output.start();

  const frameRate = 30;
  const frameDurationSeconds = 1 / frameRate;
  const maxInFlightFrames = 8;
  let clockBaseUnixSeconds: number | undefined;
  let clockBasePerfMs: number | undefined;
  let lastTimestampSeconds = -Infinity;
  let inFlightFrames = 0;
  let videoClosed = false;
  let activeTrack: MediaStreamTrack = video;
  let activeReader: { detach: () => void } | undefined;

  const nextTimestampSeconds = (nowPerfMs: number) => {
    if (clockBaseUnixSeconds === undefined || clockBasePerfMs === undefined) {
      clockBaseUnixSeconds = Date.now() / 1000;
      clockBasePerfMs = nowPerfMs;
    }
    const candidate = clockBaseUnixSeconds + (nowPerfMs - clockBasePerfMs) / 1000;
    const timestamp = candidate > lastTimestampSeconds
      ? candidate
      : lastTimestampSeconds + frameDurationSeconds;
    lastTimestampSeconds = timestamp;
    return timestamp;
  };
  const submitVideoSample = (sample: VideoSample) => {
    inFlightFrames++;
    void videoSource.add(sample)
      .catch((error) => {
        sourceFailed(error);
      })
      .finally(() => {
        inFlightFrames--;
        sample.close();
      });
  };
  type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => {
    readable: ReadableStream<VideoFrame>;
  };
  const attachVideoTrack = async (track: MediaStreamTrack): Promise<{ detach: () => void }> => {
    const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorCtor }).MediaStreamTrackProcessor;
    if (typeof Processor === "function") {
      const abort = new AbortController();
      let detached = false;
      const processor = new Processor({ track });
      const consumer = new WritableStream<VideoFrame>({
        write(frame) {
          if (detached || videoClosed || canceled || finalized || inFlightFrames >= maxInFlightFrames) {
            frame.close();
            return;
          }
          let sample: VideoSample;
          try {
            sample = new VideoSample(frame, {
              timestamp: nextTimestampSeconds(performance.now()),
              duration: frameDurationSeconds,
            });
          } catch (error) {
            frame.close();
            throw error;
          }
          submitVideoSample(sample);
        },
      });
      void processor.readable.pipeTo(consumer, { signal: abort.signal }).catch((error) => {
        if (detached || videoClosed || canceled || finalized) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        sourceFailed(error);
      });
      return {
        detach() {
          if (detached) return;
          detached = true;
          abort.abort();
        },
      };
    }
    if (typeof MediaStream === "function" && typeof document !== "undefined") {
      let detached = false;
      const element = document.createElement("video");
      element.style.position = "fixed";
      element.style.left = "-10000px";
      element.style.top = "-10000px";
      element.style.width = "1px";
      element.style.height = "1px";
      element.style.opacity = "0";
      element.style.pointerEvents = "none";
      element.muted = true;
      element.playsInline = true;
      element.srcObject = new MediaStream([track]);
      document.body.appendChild(element);
      let timer: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (detached) return;
        detached = true;
        if (timer !== undefined) clearInterval(timer);
        element.pause();
        element.srcObject = null;
        element.remove();
      };
      try {
        await element.play();
      } catch (error) {
        cleanup();
        throw error;
      }
      if (videoClosed || canceled || finalized) {
        cleanup();
        throw new Error("live_capture_closed");
      }
      timer = setInterval(() => {
        if (detached || videoClosed || canceled || finalized || inFlightFrames >= maxInFlightFrames) return;
        if (element.readyState < 2 || element.videoWidth <= 0 || element.videoHeight <= 0) return;
        try {
          const sample = new VideoSample(element, {
            timestamp: nextTimestampSeconds(performance.now()),
            duration: frameDurationSeconds,
          });
          submitVideoSample(sample);
        } catch (error) {
          cleanup();
          sourceFailed(error);
        }
      }, Math.round(1000 / frameRate));
      return { detach: cleanup };
    }
    return { detach() {} };
  };
  // A separate audio-only fragment at EOF can leave hls.js waiting forever
  // for the video buffer to grow. Keep both CMAF fragments byte-for-byte in
  // one segment, only when neither path has ever been sent.
  function joinClosingAudio() {
    if (!options.singleRendition || !closed || lastSegment < 2 || !Number.isFinite(lastVideoMs)) return;
    const suffix = [...pending].filter(p => p.through >= lastSegment - 1);
    if (suffix.some(p => p.started)) return;
    const previous = suffix.find(p => p.path === `segment-${lastSegment - 1}.m4s`);
    const tail = suffix.find(p => p.path === `segment-${lastSegment}.m4s`);
    const end = suffix.find(p => p.closing);
    if (!end || !previous?.metadata.segmentTiming || !tail?.metadata.segmentTiming) return;
    const [first, date] = previous.metadata.segmentTiming.split(",");
    const [extra, next] = tail.metadata.segmentTiming.split(",");
    const duration = Number(first) + Number(extra);
    if (Number(extra) > 0.25 || lastVideoMs < Date.parse(date!) || lastVideoMs >= Date.parse(next!) ||
        Math.round(duration) > (options.targetDurationSeconds ?? 2)) return;
    const lines = playlistBody(new TextDecoder().decode(end.body)).split(/\r?\n/);
    if (lines.at(-4) !== previous.path || lines.at(-1) !== tail.path) return;
    const combined = String(Number(duration.toFixed(12)));
    lines.splice(-6, 6, `#EXTINF:${combined},`, `#EXT-X-PROGRAM-DATE-TIME:${date}`, previous.path);
    const bytes = new Uint8Array(previous.body.byteLength + tail.body.byteLength);
    bytes.set(new Uint8Array(previous.body));
    bytes.set(new Uint8Array(tail.body), previous.body.byteLength);
    previous.body = bytes.buffer;
    previous.metadata = { ...tail.metadata, segmentTiming: combined + "," + date };
    end.body = new TextEncoder().encode(lines.join("\n") + "\n#EXT-X-ENDLIST\n").buffer;
    end.through = --lastSegment;
    for (const part of suffix) if (part !== end && part !== previous) pending.delete(part);
  }
  let sealing: Promise<void> | undefined;
  const seal = async () => {
    alarm?.();
    refusal?.stop();
    encoderStoppedAtMs = Date.now();
    videoClosed = true;
    activeReader?.detach();
    activeReader = undefined;
    try {
      videoSource.close();
      audioSource.close();
      await output.finalize();
      joinClosingAudio();
    } catch (error) {
      failCapture(error);
    }
    finalized = true;
    if (held) failCapture(new Error("live_segment_playlist_missing"));
    pump();
  };
  const closeEncoder = () => sealing ??= seal();
  closeOnFailure = () => { void closeEncoder(); };
  try {
    live.signal.throwIfAborted();
    activeReader = await attachVideoTrack(video);
    live.signal.throwIfAborted();
  } catch (error) {
    canceled = true;
    alarm?.();
    live.abort();
    videoClosed = true;
    activeReader?.detach();
    await output.cancel().catch(() => {});
    throw error;
  }

  let stopping: Promise<void> | undefined;
  let canceling: Promise<void> | undefined;
  const stop = async () => {
    // A bounded wait per End, with the same original files on a later End.
    // Only a failure predating this action permits a recovery pass. Never
    // give a PUT that exhausts its budget during this End a second one.
    const recovering = live.signal.aborted;
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error("live_upload_timeout");
        interrupt(error);
        reject(rejectedUpload ?? error);
      }, budgetMs);
    });
    try {
      endBackoffs();
      await Promise.race([closeEncoder(), timeout]);
      // Never start a recovery pass while a previous request could still
      // acknowledge. Reuse the same barriers and byte-identical parts.
      await Promise.race([settled(), timeout]);
      if (recovering && pending.size && !rejectedUpload) {
        live = new AbortController();
        pump();
        await Promise.race([settled(), timeout]);
      }
      // Either pass can retain a definitive refusal after a sibling aborts.
      if (rejectedUpload) throw rejectedUpload;
      if (pending.size) live.signal.throwIfAborted();
      if (captureFailure) throw captureFailure;
      if (closingSourceError) throw closingSourceError;
    } finally {
      clearTimeout(timer);
    }
  };
  const replaceVideoTrack = async (nextTrack: MediaStreamTrack) => {
    if (videoClosed || canceled || finalized || encoderStoppedAtMs !== undefined || captureFailure) {
      throw new Error("live_capture_closed");
    }
    if (!nextTrack || nextTrack.kind !== "video" || nextTrack.readyState === "ended") {
      throw new Error("live_capture_invalid_video_track");
    }
    if (nextTrack === activeTrack) return;
    const nextReader = await attachVideoTrack(nextTrack);
    if (videoClosed || canceled || finalized || encoderStoppedAtMs !== undefined || captureFailure) {
      nextReader.detach();
      throw new Error("live_capture_closed");
    }
    const previousReader = activeReader;
    activeReader = nextReader;
    activeTrack = nextTrack;
    previousReader?.detach();
  };
  return {
    error: errorPromise,
    encoderStoppedAtMs: () => encoderStoppedAtMs,
    uploadedPaths: () => uploaded,
    bytesUploaded: () => bytes,
    replaceVideoTrack,
    stop() {
      if (canceling) return canceling;
      // Concurrent callers share the drain. A later End may retry unacked files.
      return stopping ??= stop().finally(() => { stopping = undefined; });
    },
    async cancel() {
      if (stopping) return stopping.catch(() => {});
      canceled = true;
      videoClosed = true;
      activeReader?.detach();
      activeReader = undefined;
      held = undefined;
      pending.clear();
      alarm?.();
      refusal?.stop();
      endBackoffs();
      canceling ??= (async () => {
        let timer!: ReturnType<typeof setTimeout>;
        const timeout = new Promise<void>(resolve => {
          timer = setTimeout(() => { live.abort(); resolve(); }, budgetMs);
        });
        const cleanup = sealing ?? (finalized ? Promise.resolve() : output.cancel().catch(() => {}));
        try {
          await Promise.race([Promise.all([cleanup, settled()]), timeout]);
        } finally {
          clearTimeout(timer);
        }
      })();
      return canceling;
    },
  };
}
