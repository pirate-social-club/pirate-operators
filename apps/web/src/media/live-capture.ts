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
  /** Exact EXTINF and program date of this segment from the muxer. */
  segmentTiming?: string;
}
export interface LiveCaptureOptions {
  readonly stream: MediaStream;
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
  const videoBitrate = options.videoBitrate ?? 1_100_000;
  const audioBitrate = options.audioBitrate ?? 96_000;
  const videoQuality = new Quality({ bitrate: videoBitrate, bitrateMode: "constant" });
  const audioQuality = new Quality({ bitrate: audioBitrate });
  const audioSettings = audio?.getSettings() ?? {};
  if (
    !globalThis.isSecureContext ||
    !(await canEncodeVideo("avc", {
      width,
      height,
      quality: videoQuality,
      fullCodecString: profile,
      latencyMode: "realtime",
    })) ||
    !(await canEncodeAudio("opus", {
      numberOfChannels: audioSettings.channelCount ?? 1,
      sampleRate: audioSettings.sampleRate ?? 48_000,
      quality: audioQuality,
    }))
  )
    throw new Error("live_capture_capability_unavailable");
  return { videoQuality, audioQuality, profile };
}

export async function checkLiveCapture(stream?: MediaStream): Promise<void> {
  await encodingPlan({ stream });
}

/** Starts browser-owned live HLS/CMAF capture from the already-previewed
 * camera stream. File writes are uploaded in completion order; playlist updates
 * therefore cannot overtake the init or media segment they name. */
export async function startLiveCapture(
  options: LiveCaptureOptions,
): Promise<LiveCaptureSession> {
  const video = options.stream.getVideoTracks()[0];
  const audio = options.stream.getAudioTracks()[0];
  if (!video || !audio) throw new Error("live_capture_requires_camera_and_microphone");
  const { videoQuality, audioQuality, profile } = await encodingPlan(options);

  const uploaded: string[] = [];
  let bytes = 0;
  let captureFailure: Error | undefined;
  let encoderStoppedAtMs: number | undefined;
  let closingSourceError: Error | undefined;
  const writers = new Set<() => void>();
  let canceled = false;
  let finalized = false;
  let rejectError!: (error: Error) => void;
  const errorPromise = new Promise<void>((_resolve, reject) => {
    rejectError = reject;
  });
  // A target or source can fail before start() hands the promise to the host.
  void errorPromise.catch(() => {});
  const asError = (error: unknown) => error instanceof Error ? error : new Error(String(error));

  type Part = { path: string; body: ArrayBuffer; metadata: LiveUploadMetadata };
  const pending = new Set<Part>();
  let uploadChain = Promise.resolve();
  const uploadFile = async (part: Part) => {
    for (let attempt = 0; !canceled; attempt++) {
      try {
        await options.upload(part.path, part.body, part.metadata);
        pending.delete(part);
        uploaded.push(part.path);
        bytes += part.body.byteLength;
        return;
      } catch (error) {
        if (canceled) return;
        if (attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  };
  const enqueueUpload = (part: Part) => {
    pending.add(part);
    uploadChain = uploadChain.then(() => uploadFile(part));
    // Keep the chain rejected so a playlist cannot overtake a failed segment.
    // The source error path can enqueue a final segment without a waiting writer.
    void uploadChain.catch(error => {
      if (!canceled) rejectError(asError(error));
    });
    return uploadChain;
  };

  let held: Part | undefined;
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
    const part = { path, body, metadata: { captureCompletedAtMs: Date.now() } };
    if (/^segment-\d+\.m4s$/.test(path)) {
      if (held) {
        const error = failCapture(new Error("live_segment_playlist_missing"));
        enqueueUpload(part);
        throw error;
      }
      held = part;
      return;
    }
    if (path === "live.m3u8") {
      const text = playlistBody(new TextDecoder().decode(body));
      if (held) {
        const timing = segmentTiming(text, held.path);
        if (!timing) throw failCapture(new Error("live_segment_timing_missing"));
        held.metadata.segmentTiming = timing;
        enqueueUpload(held);
        held = undefined;
        lastPlaylist = text;
      } else if (text !== lastPlaylist) {
        // At End the muxer repeats the last complete playlist with ENDLIST.
        throw failCapture(new Error("live_segment_playlist_missing"));
      }
    }
    const uploaded = enqueueUpload(part);
    if (encoderStoppedAtMs !== undefined) return;
    // Apply backpressure during recording. At End, release the muxer lock
    // even if a PUT is stalled. stop() drains the same ordered uploads.
    let release!: () => void;
    const closing = new Promise<void>(resolve => { release = resolve; });
    writers.add(release);
    try {
      await Promise.race([uploaded, closing]);
    } finally {
      writers.delete(release);
    }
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
  const videoConfig: VideoEncodingConfig = {
    codec: "avc",
    quality: videoQuality,
    fullCodecString: profile,
    keyFrameInterval: options.targetDurationSeconds ?? 2,
    latencyMode: "realtime",
    sizeChangeBehavior: "cover",
  };
  const audioConfig: AudioEncodingConfig = {
    codec: "opus",
    quality: audioQuality,
  };
  const videoSource = new VideoSampleSource(videoConfig);
  const audioSource = new MediaStreamAudioTrackSource(audio, audioConfig, {
    timestampBase: "unix",
  });
  audioSource.errorPromise.catch(sourceFailed);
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
  try {
    activeReader = await attachVideoTrack(video);
  } catch (error) {
    videoClosed = true;
    await output.cancel().catch(() => {});
    throw error;
  }

  let stopping: Promise<void> | undefined;
  let canceling: Promise<void> | undefined;
  const stop = async () => {
    if (!finalized) {
      encoderStoppedAtMs = Date.now();
      videoClosed = true;
      activeReader?.detach();
      activeReader = undefined;
      for (const release of writers) release();
      try {
        videoSource.close();
        audioSource.close();
        await output.finalize();
      } catch (error) {
        failCapture(error);
      }
      finalized = true;
      if (held) failCapture(new Error("live_segment_playlist_missing"));
    }
    await uploadChain.catch(() => {});
    for (const part of pending) await uploadFile(part);
    if (captureFailure) throw captureFailure;
    if (closingSourceError) throw closingSourceError;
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
      canceling ??= (async () => {
        if (!finalized) await output.cancel().catch(() => {});
        await uploadChain.catch(() => {});
      })();
      return canceling;
    },
  };
}
