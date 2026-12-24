import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  canEncodeAudio,
  canEncodeVideo,
  CanvasSource,
  Input,
  MediaStreamAudioTrackSource,
  MediaStreamVideoTrackSource,
  Mp4OutputFormat,
  Output,
  Quality,
  type AudioEncodingConfig,
  type VideoEncodingConfig,
} from "mediabunny";

import { GUIDED_TAKE_MAX_DURATION_SECONDS } from "./clip-duration.ts";
import { acquireScreenWakeLock } from "../../../../../../wake-lock.ts";
import { playCameraPreview } from "./camera-preview.ts";
import {
  createCaptureFailureBoundary,
  VideoCaptureError,
  videoAdmissionProblem,
} from "./capture-failure.ts";
import {
  isPortraitFrame,
  portraitCoverCrop,
  PORTRAIT_HEIGHT,
  PORTRAIT_WIDTH,
} from "./portrait-crop.ts";
import {
  VIDEO_CAPTURE_START_TIMEOUT_MS,
  VIDEO_CAPTURE_START_TIMEOUT_NOTICE,
  VIDEO_FRAME_DRAIN_TIMEOUT_MS,
  VIDEO_PREPARATION_TIMEOUT_NOTICE,
  VideoPreparationDeadlineError,
  withVideoPreparationDeadline,
} from "./video-preparation-deadline.ts";
export { VideoCaptureError } from "./capture-failure.ts";
export interface VideoCaptureSession {
  readonly stream: MediaStream;
  /** The capture timeline's origin in `performance.now()` terms: the moment
   * the encoder began. The guide's start is measured against this, not against
   * the later moment the session object reached its caller. */
  readonly captureOriginMs: number;
  readonly stop: () => Promise<File>;
  readonly cancel: () => Promise<void>;
}

// Android's variable-rate quality floor can make motion exceed the upload
// limit despite the requested bitrate. Probe and record with the same mode.
const videoQuality = new Quality({
  bitrate: 4_000_000,
  bitrateMode: "constant",
});
const audioQuality = new Quality({ bitrate: 128_000 });

/** Measures a chosen file's **video** duration in whole milliseconds, or null
 * when it cannot be read. The container duration is not the video's: an
 * aligned take carries the captured audio, which is not trimmed and can run
 * longer than the video, and a container that lasts longer than the excerpt
 * says nothing about whether the video itself covers it. The local duration
 * guard uses the video track; the sealed server probe remains authoritative. */
export async function measureVideoDuration(
  file: File,
  signal?: AbortSignal,
): Promise<number | null> {
  signal?.throwIfAborted();
  const input = new Input({
    source: new BlobSource(file),
    formats: ALL_FORMATS,
  });
  const abort = () => input.dispose();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const video = await input.getPrimaryVideoTrack();
    const duration =
      video === null
        ? await input.computeDuration()
        : await video.computeDuration();
    return Number.isFinite(duration) && duration > 0
      ? Math.round(duration * 1_000)
      : null;
  } catch {
    return null;
  } finally {
    signal?.removeEventListener("abort", abort);
    input.dispose();
  }
}

const DEFAULT_MAX_DURATION_SECONDS = 180;

/** What the host and this browser's own store take. */
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

/** Browser admission is an early UX check; the sealed server probe stays authoritative. */
export async function inspectVideoFile(
  file: File,
  options: {
    readonly maxDurationSeconds?: number;
    readonly requirePortrait?: boolean;
    readonly canRecord?: boolean;
  } = {},
): Promise<File> {
  const declared = file.type.toLowerCase().split(";")[0]?.trim();
  const type =
    declared ||
    (/\.mov$/iu.test(file.name)
      ? "video/quicktime"
      : /\.mp4$/iu.test(file.name)
        ? "video/mp4"
        : "");
  if ((type !== "video/mp4" && type !== "video/quicktime") || file.size < 1)
    throw new VideoCaptureError("invalid_media", "Choose an MP4 or MOV video.");
  if (file.size > MAX_SOURCE_BYTES)
    throw new VideoCaptureError(
      "invalid_media",
      "That video is too large. Choose one up to 32 MB.",
    );
  const maxDuration =
    options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS;
  const input = new Input({
    source: new BlobSource(file),
    formats: ALL_FORMATS,
  });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    const container = (await input.getMimeType()).split(";")[0]?.trim();
    const duration = await input.computeDuration();
    // Scan metadata for the whole track: a prefix estimate can miss a later
    // high-rate section. Packet rate is average video FPS in Mediabunny 1.55.5.
    const averageFrameRate =
      video === null
        ? Number.NaN
        : await video
            .computePacketStats()
            .then((stats) => stats.averagePacketRate)
            .catch(() => Number.NaN);
    const problem = videoAdmissionProblem({
      container,
      hasVideo: video !== null,
      hasAudio: audio !== null,
      videoCodec: video === null ? null : await video.getCodec(),
      audioCodec: audio === null ? null : await audio.getCodec(),
      width: video === null ? 0 : await video.getCodedWidth(),
      height: video === null ? 0 : await video.getCodedHeight(),
      averageFrameRate,
      durationSeconds: duration,
      maxDurationSeconds: maxDuration,
      canRecord: options.canRecord,
    });
    if (problem !== null || video === null)
      throw new VideoCaptureError(
        "invalid_media",
        problem ?? "That video has no picture.",
      );
    if (
      options.requirePortrait &&
      !isPortraitFrame(
        await video.getDisplayWidth(),
        await video.getDisplayHeight(),
      )
    ) {
      throw new VideoCaptureError(
        "invalid_media",
        "The camera didn’t save a vertical video. Record again before uploading.",
      );
    }
    return new File([file], file.name, {
      type,
      lastModified: file.lastModified,
    });
  } finally {
    input.dispose();
  }
}

/** Production composition of the proved 1.55.5 fMP4 path; no WebM or AAC polyfill. */
export interface OriginalVideoCaptureInput {
  readonly onFailure: (error: VideoCaptureError) => void;
  readonly onLimit: () => void;
  /** Recording stops at this length. A guided take passes the excerpt plus
   * its tail guard; without one the platform limit stands. */
  readonly limitMs?: number;
  /** A live camera stream already shown as the preview. The recording takes
   * ownership of it and stops its tracks when the take ends. */
  readonly stream?: MediaStream;
  /** The camera to open when no preview stream is handed over. */
  readonly facingMode?: CameraFacing;
  /** An already-mounted preview video element bound to `stream`. When present,
   * landscape portrait-cropping reads frames from it directly instead of
   * playing a second detached video element. */
  readonly previewElement?: HTMLVideoElement;
  /** Cancels pending startup before a capture session is returned. */
  readonly signal?: AbortSignal;
  /** Start the file with video before admitting microphone samples. Both
   * retain synced-zero time; the microphone is never shifted to video zero. */
  readonly videoFirst?: boolean;
  /** Optional observation before encoder initialization. Both tracks keep
   * their shared synced-zero timestamps. This reports source arrival, not
   * camera exposure, audible output or encoded-packet acknowledgement. */
  readonly onSourceSample?: (sample: {
    readonly kind: "video" | "audio";
    readonly timestampMs: number;
    readonly durationMs: number;
    readonly originMs: number;
  }) => void;
}

async function assertRecordingCapability(): Promise<void> {
  if (
    !globalThis.isSecureContext ||
    !navigator.mediaDevices?.getUserMedia ||
    !("VideoEncoder" in globalThis) ||
    !("AudioEncoder" in globalThis) ||
    !(await canEncodeVideo("avc", {
      width: 720,
      height: 1280,
      quality: videoQuality,
      fullCodecString: "avc1.42e01f",
      hardwareAcceleration: "prefer-hardware",
      latencyMode: "realtime",
    })) ||
    !(await canEncodeAudio("aac", {
      numberOfChannels: 1,
      sampleRate: 48_000,
      quality: audioQuality,
    }))
  ) {
    throw new VideoCaptureError(
      "capability_unavailable",
      "This browser can’t record video. Upload a video instead.",
    );
  }
}

/** Which way the camera looks: at the author, or away from them. */
export type CameraFacing = "user" | "environment";

async function openCameraStream(
  facingMode: CameraFacing = "user",
): Promise<MediaStream> {
  try {
    // Phone cameras size themselves by their landscape sensor. Asking for
    // 1920x1080 made the Pixel 8 front camera deliver native 1080x1920
    // portrait frames, where asking for 720x1280 delivered 1280x720 landscape
    // and left only a 405x720 portrait crop. Landscape frames still go through
    // the centered portrait crop below.
    return await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode,
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: true,
    });
  } catch {
    throw new VideoCaptureError(
      "camera_denied",
      "Camera or microphone access is off.",
    );
  }
}

/** Opens the camera for a live preview before recording, so the capture
 * screen shows the camera immediately. The caller stops the tracks when the
 * preview is abandoned; a recording started from it stops them itself. */
export async function openCameraPreview(
  options: { readonly facingMode?: CameraFacing } = {},
): Promise<MediaStream> {
  await assertRecordingCapability();
  return openCameraStream(options.facingMode);
}

const PORTRAIT_FRAME_RATE = 30;
const PORTRAIT_FRAME_INTERVAL_SECONDS = 1 / PORTRAIT_FRAME_RATE;


const captureAborted = () =>
  new DOMException("The operation was cancelled", "AbortError");

const hasUsableVideoFrame = (video: HTMLVideoElement) =>
  video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;

async function waitForCameraVideoReady(
  cameraView: HTMLVideoElement,
  reusedPreview: boolean,
  videoTrack: MediaStreamVideoTrack,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (reusedPreview && hasUsableVideoFrame(cameraView) && !cameraView.paused && !cameraView.ended) return;
  try {
    await withVideoPreparationDeadline(
      async (startup) => {
        if (!reusedPreview || cameraView.paused) await playCameraPreview(cameraView);
        if (startup.aborted || hasUsableVideoFrame(cameraView)) return;
        if (videoTrack.readyState === "ended" || cameraView.error) {
          throw new VideoCaptureError(
            "startup_timeout",
            "The camera did not provide a usable frame. Try again.",
          );
        }
        await new Promise<void>((resolve, reject) => {
          const events = [
            "loadedmetadata",
            "loadeddata",
            "canplay",
            "playing",
            "resize",
          ] as const;
          const cleanup = () => {
            for (const name of events)
              cameraView.removeEventListener(name, check);
            cameraView.removeEventListener("error", onUnavailable);
            videoTrack.removeEventListener("ended", onUnavailable);
            startup.removeEventListener("abort", onAbort);
          };
          const check = () => {
            if (
              hasUsableVideoFrame(cameraView)
            ) {
              cleanup();
              resolve();
            }
          };
          const onUnavailable = () => {
            cleanup();
            reject(
              new VideoCaptureError(
                "startup_timeout",
                "The camera did not provide a usable frame. Try again.",
              ),
            );
          };
          const onAbort = () => {
            cleanup();
            reject(startup.reason ?? captureAborted());
          };
          for (const name of events) cameraView.addEventListener(name, check);
          cameraView.addEventListener("error", onUnavailable, { once: true });
          videoTrack.addEventListener("ended", onUnavailable, { once: true });
          startup.addEventListener("abort", onAbort, { once: true });
          check();
        });
      },
      VIDEO_CAPTURE_START_TIMEOUT_MS,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw captureAborted();
    if (error instanceof DOMException) {
      throw new VideoCaptureError("startup_timeout", "The camera did not provide a usable frame. Try again.");
    }
    if (error instanceof VideoPreparationDeadlineError) {
      throw new VideoCaptureError(
        "startup_timeout",
        VIDEO_CAPTURE_START_TIMEOUT_NOTICE,
      );
    }
    throw error;
  }
}

type PreparedPortraitVideo =
  | {
      readonly kind: "stream";
      readonly track: MediaStreamVideoTrack;
      readonly width: number;
      readonly height: number;
      readonly close: () => void;
    }
  | {
      readonly kind: "canvas";
      readonly canvas: HTMLCanvasElement;
      readonly cameraView: HTMLVideoElement;
      readonly width: number;
      readonly height: number;
      readonly drawFrame: () => boolean;
      readonly close: () => void;
    };

/** Android and desktop cameras may return landscape frames even for portrait
 * constraints. Encode the same centered 9:16 cover shown in the viewfinder
 * directly through Mediabunny CanvasSource; never silently upload landscape. */
async function preparePortraitVideoSource(
  stream: MediaStream,
  camera: MediaStreamVideoTrack,
  previewElement: HTMLVideoElement | undefined,
  signal?: AbortSignal,
): Promise<PreparedPortraitVideo> {
  if (signal?.aborted) throw captureAborted();
  const settings = camera.getSettings();
  if (isPortraitFrame(settings.width ?? 0, settings.height ?? 0)) {
    return {
      kind: "stream",
      track: camera,
      width: settings.width!,
      height: settings.height!,
      close: () => undefined,
    };
  }
  const canvas = document.createElement("canvas");
  canvas.width = PORTRAIT_WIDTH;
  canvas.height = PORTRAIT_HEIGHT;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) {
    throw new VideoCaptureError(
      "capability_unavailable",
      "This browser can’t save vertical video. Upload a video instead.",
    );
  }
  const ownElement = !previewElement?.isConnected;
  const cameraView = ownElement ? document.createElement("video") : previewElement;
  const alreadyBound = cameraView.srcObject === stream;
  if (ownElement) {
    cameraView.muted = true;
    cameraView.playsInline = true;
    cameraView.setAttribute("aria-hidden", "true");
    cameraView.dataset.captureSource = "fallback";
    cameraView.className = "pointer-events-none fixed bottom-0 left-0 size-1";
    document.body.append(cameraView);
  }
  if (!alreadyBound) cameraView.srcObject = stream;
  let closed = false;
  const close = () => {
    closed = true;
    if (ownElement) {
      cameraView.remove();
      cameraView.pause();
    }
    if (!alreadyBound && cameraView.srcObject === stream) {
      cameraView.srcObject = null;
    }
  };
  const drawFrame = (): boolean => {
    if (closed || !hasUsableVideoFrame(cameraView)) return false;
    const crop = portraitCoverCrop(
      cameraView.videoWidth,
      cameraView.videoHeight,
    );
    context.drawImage(
      cameraView,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      PORTRAIT_WIDTH,
      PORTRAIT_HEIGHT,
    );
    return true;
  };
  try {
    await waitForCameraVideoReady(cameraView, alreadyBound, camera, signal);
    if (closed || signal?.aborted) throw captureAborted();
    if (!hasUsableVideoFrame(cameraView)) {
      throw new VideoCaptureError(
        "startup_timeout",
        "The camera did not provide a usable frame. Try again.",
      );
    }
    try {
      if (!drawFrame()) {
        throw new VideoCaptureError(
          "startup_timeout",
          "The camera did not provide a usable frame. Try again.",
        );
      }
    } catch (error) {
      if (error instanceof VideoCaptureError) throw error;
      throw new VideoCaptureError(
        "capability_unavailable",
        "The camera could not draw a portrait frame.",
      );
    }
    return {
      kind: "canvas",
      canvas,
      cameraView,
      width: PORTRAIT_WIDTH,
      height: PORTRAIT_HEIGHT,
      drawFrame,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

export async function startOriginalVideoCapture(
  input: OriginalVideoCaptureInput,
): Promise<VideoCaptureSession> {
  if (input.signal?.aborted) {
    for (const track of input.stream?.getTracks() ?? []) track.stop();
    throw captureAborted();
  }
  await assertRecordingCapability();
  if (input.signal?.aborted) {
    for (const track of input.stream?.getTracks() ?? []) track.stop();
    throw captureAborted();
  }
  const stream = input.stream ?? (await openCameraStream(input.facingMode));
  if (input.signal?.aborted) {
    for (const track of stream.getTracks()) track.stop();
    throw captureAborted();
  }
  const target = new BufferTarget();
  const output = new Output({
    target,
    // This is a local file. Finalize one sample table so frame durations
    // reflect the actual spacing even when the camera cadence varies.
    format: new Mp4OutputFormat({ fastStart: false }),
  });
  let ended = false;
  let cancelled = false;
  let frameFailed = false;
  let encodeError: VideoCaptureError | null = null;
  let orientationLocked = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let portraitSource: PreparedPortraitVideo | undefined;
  let stopCanvasPump: () => void = () => {};
  let pauseAudioSource: () => void = () => {};
  let finishCanvasBeforeFinalize: (() => Promise<void>) | undefined;
  const drainAbort = new AbortController();
  let sourceOriginMs: number | undefined;
  let canvasCaptureOriginMs: number | undefined;
  let canvasAudioOffsetSec: number | undefined;
  let admitAudio: (() => void) | undefined;
  const observe = <
    T extends { readonly timestamp: number; readonly duration: number },
  >(
    kind: "video" | "audio",
    sample: T,
  ): T => {
    sourceOriginMs ??=
      canvasCaptureOriginMs ?? performance.now() - sample.timestamp * 1000;
    input.onSourceSample?.({
      kind,
      timestampMs: sample.timestamp * 1000,
      durationMs: sample.duration * 1000,
      originMs: sourceOriginMs,
    });
    if (kind === "video" && admitAudio) {
      const resume = admitAudio;
      admitAudio = undefined;
      if (!ended) resume();
    }
    return sample;
  };
  const tracks = stream.getTracks();
  const orientation = globalThis.screen?.orientation;
  const wakeLock = acquireScreenWakeLock();
  const release = () => {
    wakeLock.release();
    stopCanvasPump();
    if (!drainAbort.signal.aborted) drainAbort.abort(captureAborted());
    clearInterval(timer);
    orientation?.removeEventListener("change", rotated);
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", pageHidden);
    portraitSource?.close();
    for (const track of tracks) {
      track.removeEventListener("ended", trackEnded);
      track.stop();
    }
    if (orientationLocked) orientation?.unlock();
  };
  let dimensionsChanged = () => false;
  const boundary = createCaptureFailureBoundary({
    ended: () => ended,
    markEnded: () => {
      ended = true;
      pauseAudioSource();
      stopCanvasPump();
    },
    dimensionsChanged: () => dimensionsChanged(),
    release,
    cancel: () => output.cancel(),
    onFailure: input.onFailure,
  });
  const rotated = () =>
    boundary.fail(
      "orientation_lost",
      "The phone rotated during capture. Retake in one orientation.",
    );
  // A hidden page stops painting portrait frames, and on the Pixel 8 even the
  // native camera track kept its frame clock but froze the picture while
  // hidden. The take is cancelled rather than finalized, so a recording with
  // a frozen stretch never exists to be reviewed or uploaded.
  const pageHidden = () => {
    if (document.visibilityState === "hidden") {
      boundary.fail(
        "interrupted",
        "The recording stopped because you left the page. Record again.",
      );
    }
  };
  const trackEnded = () =>
    boundary.fail(
      "encoder_failed",
      "The camera or microphone stopped. Try recording again.",
    );
  try {
    const video = stream.getVideoTracks()[0];
    const audio = stream.getAudioTracks()[0];
    if (!video || !audio)
      throw new VideoCaptureError(
        "capability_unavailable",
        "A camera and a microphone are both needed to record.",
      );
    const settings = video.getSettings();
    const sound = audio.getSettings();
    portraitSource = await preparePortraitVideoSource(
      stream,
      video,
      input.previewElement,
      input.signal,
    );
    if (input.signal?.aborted) throw captureAborted();
    const { width, height } = portraitSource;
    const pixels = width * height;
    const profile =
      pixels <= 640 * 480
        ? "avc1.42e01e"
        : pixels <= 720 * 1280
          ? "avc1.42e01f"
          : "avc1.42e028";
    if (
      pixels > 1080 * 1920 ||
      !(await canEncodeVideo("avc", {
        width,
        height,
        quality: videoQuality,
        fullCodecString: profile,
        hardwareAcceleration: "prefer-hardware",
        latencyMode: "realtime",
      })) ||
      !(await canEncodeAudio("aac", {
        numberOfChannels: sound.channelCount ?? 1,
        sampleRate: sound.sampleRate ?? 48_000,
        quality: audioQuality,
      }))
    ) {
      throw new VideoCaptureError(
        "capability_unavailable",
        "This browser can’t record with this phone’s camera and microphone.",
      );
    }
    if (input.signal?.aborted) throw captureAborted();
    const videoConfig: VideoEncodingConfig = {
      codec: "avc",
      quality: videoQuality,
      fullCodecString: profile,
      keyFrameInterval: 1,
      hardwareAcceleration: "prefer-hardware",
      latencyMode: "realtime",
    };
    const audioConfig: AudioEncodingConfig = {
      codec: "aac",
      quality: audioQuality,
    };
    const usesCanvasClock = portraitSource.kind === "canvas";
    if (input.onSourceSample || input.videoFirst) {
      videoConfig.transform = { process: (sample) => observe("video", sample) };
    }
    if (usesCanvasClock) {
      // CanvasSource does not set Mediabunny's shared MediaStream clock. Keep
      // audio on public timestampBase "zero" and rebase it to captureOriginMs
      // when the first admitted audio sample arrives.
      audioConfig.transform = {
        process: (sample) => {
          if (canvasAudioOffsetSec === undefined) {
            const originMs = canvasCaptureOriginMs ?? performance.now();
            canvasAudioOffsetSec =
              Math.max(0, (performance.now() - originMs) / 1_000) -
              sample.timestamp;
          }
          sample.setTimestamp(sample.timestamp + canvasAudioOffsetSec);
          return input.onSourceSample || input.videoFirst
            ? observe("audio", sample)
            : sample;
        },
      };
    } else if (input.onSourceSample || input.videoFirst) {
      audioConfig.transform = { process: (sample) => observe("audio", sample) };
    }
    let canvasSource: CanvasSource | undefined;
    if (portraitSource.kind === "stream") {
      const videoSource = new MediaStreamVideoTrackSource(
        portraitSource.track,
        videoConfig,
        { frameRate: PORTRAIT_FRAME_RATE },
      );
      boundary.observe(videoSource.errorPromise);
      output.addVideoTrack(videoSource);
    } else {
      canvasSource = new CanvasSource(portraitSource.canvas, videoConfig);
      output.addVideoTrack(canvasSource);
    }
    const audioSource = new MediaStreamAudioTrackSource(
      audio,
      audioConfig,
      usesCanvasClock ? { timestampBase: "zero" } : undefined,
    );
    pauseAudioSource = () => {
      admitAudio = undefined;
      audioSource.pause();
    };
    if (input.videoFirst || usesCanvasClock) {
      audioSource.pause();
    }
    if (input.videoFirst) {
      admitAudio = () => audioSource.resume();
    }
    dimensionsChanged = () => {
      const current = video.getSettings();
      return (
        current.width !== settings.width || current.height !== settings.height
      );
    };
    boundary.observe(audioSource.errorPromise);
    document.addEventListener("visibilitychange", pageHidden);
    output.addAudioTrack(audioSource);
    // Locking is optional platform functionality. Changes are take-ending even
    // when the browser refuses the lock. A hidden page ends the take above.
    if (
      orientation &&
      "lock" in orientation &&
      typeof orientation.lock === "function"
    ) {
      try {
        await orientation.lock(orientation.type);
        orientationLocked = true;
      } catch {
        /* change guard remains active */
      }
    }
    orientation?.addEventListener("change", rotated);
    for (const track of tracks)
      track.addEventListener("ended", trackEnded, { once: true });
    await output.start();
    if (input.signal?.aborted) throw captureAborted();
    if (ended)
      throw new VideoCaptureError(
        "encoder_failed",
        "The recording didn’t start. Try again.",
      );
    // The exposed capture origin: the encoder is running and the file's
    // timeline begins here. Everything after this in setup time must not be
    // counted as recorded lead-in.
    const captureOriginMs = performance.now();
    if (usesCanvasClock) {
      canvasCaptureOriginMs = captureOriginMs;
    }
    if (portraitSource.kind === "canvas" && canvasSource) {
      const activeCanvas = portraitSource;
      const activeSource = canvasSource;
      let stalled: ReturnType<typeof setTimeout> | undefined;
      let pumpStopped = false;
      let rafId = 0;
      let inFlight: Promise<void> | null = null;
      let lastTimestampSec = -1;
      let encodedFrames = 0;

      const recordEncodeFailure = () => {
        if (cancelled) return;
        const changed = dimensionsChanged();
        const failure = new VideoCaptureError(
          changed ? "orientation_lost" : "encoder_failed",
          changed
            ? "Don’t turn your phone while recording. Record again."
            : "Recording failed. Try again or upload a video.",
        );
        encodeError ??= failure;
        boundary.fail(failure.reason, failure.message);
      };

      const enqueueFrame = (
        timestampSec: number,
        needsDraw: boolean,
        allowDuringStop: boolean,
      ): Promise<void> | null => {
        if (cancelled || encodeError || frameFailed) return null;
        if (!allowDuringStop && (pumpStopped || ended)) return null;
        if (inFlight !== null) return null;
        if (needsDraw) {
          try {
            if (!activeCanvas.drawFrame()) return null;
          } catch {
            frameFailed = true;
            if (!allowDuringStop) {
              boundary.fail("encoder_failed", "Recording stopped. Try again.");
            }
            return null;
          }
        }
        lastTimestampSec = timestampSec;
        encodedFrames += 1;
        // A full WebCodecs queue may never emit dequeue after an async
        // encoder error. Fail the live take even if Stop is never pressed.
        if (!allowDuringStop) stalled = setTimeout(recordEncodeFailure, VIDEO_FRAME_DRAIN_TIMEOUT_MS);
        // CanvasSource constructs the VideoFrame before it returns a promise.
        let frame: Promise<void>;
        try {
          frame = activeSource.add(timestampSec, PORTRAIT_FRAME_INTERVAL_SECONDS);
        } catch {
          clearTimeout(stalled);
          recordEncodeFailure();
          return null;
        }
        const pending = frame
          .catch(() => {
            recordEncodeFailure();
          })
          .finally(() => {
            clearTimeout(stalled);
            if (inFlight === pending) inFlight = null;
          });
        inFlight = pending;
        return pending;
      };

      const step = (nowMs: number, forceFirst: boolean) => {
        if (pumpStopped || ended || inFlight !== null) return;
        const elapsedSec = Math.max(0, (nowMs - captureOriginMs) / 1_000);
        // Keep a fixed 30 Hz timeline. A slightly early animation callback
        // must not shift every subsequent target later by another refresh.
        const timestampSec = Math.floor((elapsedSec + 0.002) * PORTRAIT_FRAME_RATE) / PORTRAIT_FRAME_RATE;
        if (timestampSec <= lastTimestampSec) return;
        enqueueFrame(timestampSec, !forceFirst, false);
      };

      const scheduleNext = () => {
        if (pumpStopped || ended) return;
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (pumpStopped || ended) return;
          step(performance.now(), false);
          scheduleNext();
        });
      };

      stopCanvasPump = () => {
        pumpStopped = true;
        clearTimeout(stalled);
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      };

      const awaitBounded = async (work: Promise<void>) => {
        try {
          await withVideoPreparationDeadline(
            () => work,
            VIDEO_FRAME_DRAIN_TIMEOUT_MS,
            drainAbort.signal,
          );
        } catch (error) {
          if (error instanceof VideoPreparationDeadlineError) {
            throw new VideoCaptureError(
              "encoder_failed",
              VIDEO_PREPARATION_TIMEOUT_NOTICE,
            );
          }
          throw error;
        }
      };

      finishCanvasBeforeFinalize = async () => {
        const stoppedAt = Math.max(0, (performance.now() - captureOriginMs) / 1_000);
        stopCanvasPump();
        if (inFlight !== null) {
          await awaitBounded(inFlight);
        }
        if (cancelled) throw captureAborted();
        if (encodeError) throw encodeError;
        if (frameFailed) {
          throw new VideoCaptureError(
            "encoder_failed",
            "Recording stopped. Try again.",
          );
        }
        if (
          stoppedAt >= lastTimestampSec + PORTRAIT_FRAME_INTERVAL_SECONDS &&
          hasUsableVideoFrame(activeCanvas.cameraView)
        ) {
          const closing = enqueueFrame(stoppedAt, true, true);
          if (closing !== null) {
            await awaitBounded(closing);
          }
        }
        if (cancelled) throw captureAborted();
        if (encodeError) throw encodeError;
        if (frameFailed) {
          throw new VideoCaptureError(
            "encoder_failed",
            "Recording stopped. Try again.",
          );
        }
        if (encodedFrames === 0) {
          throw new VideoCaptureError(
            "encoder_failed",
            "Recording failed. Try again or upload a video.",
          );
        }
      };

      step(captureOriginMs, true);
      scheduleNext();
    }
    if (usesCanvasClock && !input.videoFirst && !ended) {
      audioSource.resume();
    }
    const started = captureOriginMs;
    const limitMs =
      input.limitMs === undefined
        ? 180_000
        : Math.min(Math.max(3_000, input.limitMs), 181_500);
    let limitReported = false;
    timer = setInterval(() => {
      const current = video.getSettings();
      if (
        current.width !== settings.width ||
        current.height !== settings.height
      ) {
        rotated();
        return;
      }
      if (!limitReported && performance.now() - started >= limitMs) {
        limitReported = true;
        input.onLimit();
      }
    }, 100);
    return {
      stream,
      captureOriginMs,
      async stop() {
        if (ended)
          throw new VideoCaptureError(
            "encoder_failed",
            "Capture has already ended",
          );
        ended = true;
        pauseAudioSource();
        clearInterval(timer);
        let finalizingOutput = false;
        try {
          if (finishCanvasBeforeFinalize) {
            await finishCanvasBeforeFinalize();
          }
          finalizingOutput = true;
          await output.finalize();
          boundary.assertFinalized();
          if (encodeError) throw encodeError;
          if (frameFailed)
            throw new VideoCaptureError(
              "encoder_failed",
              "Recording stopped. Try again.",
            );
          if (!target.buffer)
            throw new VideoCaptureError(
              "encoder_failed",
              "The recording couldn’t be saved. Try again.",
            );
          return await inspectVideoFile(
            new File([target.buffer], "original-video.mp4", {
              type: "video/mp4",
            }),
            {
              // Only the app's own guided take is allowed its tail guard; a
              // chosen file keeps the ordinary admission bound.
              maxDurationSeconds: GUIDED_TAKE_MAX_DURATION_SECONDS,
              requirePortrait: true,
            },
          );
        } catch (error) {
          if (!finalizingOutput) {
            await output.cancel().catch(() => {});
          }
          throw error;
        } finally {
          release();
        }
      },
      async cancel() {
        cancelled = true;
        pauseAudioSource();
        stopCanvasPump();
        if (!drainAbort.signal.aborted) drainAbort.abort(captureAborted());
        if (ended) {
          await output.cancel().catch(() => {});
          release();
          return;
        }
        ended = true;
        try {
          await output.cancel();
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    ended = true;
    cancelled = true;
    release();
    await output.cancel().catch(() => {});
    throw error;
  }
}
