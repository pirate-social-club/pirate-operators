import {
  BufferTarget,
  CmafOutputFormat,
  HlsOutputFormat,
  MediaStreamAudioTrackSource,
  MediaStreamVideoTrackSource,
  Output,
  PathedTarget,
  Quality,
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
}
export interface LiveCaptureOptions {
  readonly stream: MediaStream;
  readonly upload: (path: string, body: ArrayBuffer, metadata?: { captureCompletedAtMs: number }) => Promise<void>;
  readonly videoBitrate?: number;
  readonly audioBitrate?: number;
  readonly targetDurationSeconds?: number;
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
  const settings = video.getSettings();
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
  const audioSettings = audio.getSettings();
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

  const uploaded: string[] = [];
  let bytes = 0;
  let failed: Error | null = null;
  let rejectError!: (error: Error) => void;
  const errorPromise = new Promise<void>((_resolve, reject) => {
    rejectError = reject;
  });
  let uploadChain = Promise.resolve();
  let pendingSequence = 0;
  const pending = new Map<number, { path: string; body: ArrayBuffer; captureCompletedAtMs: number }>();
  const uploadFile = async (path: string, body: ArrayBuffer, captureCompletedAtMs: number) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await options.upload(path, body, { captureCompletedAtMs });
        return;
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  };
  const acknowledge = (id: number, path: string, byteLength: number) => {
    if (!pending.delete(id)) return;
    uploaded.push(path);
    bytes += byteLength;
  };
  const enqueueUpload = (path: string, body: ArrayBuffer, captureCompletedAtMs: number) => {
    const id = ++pendingSequence;
    pending.set(id, { path, body, captureCompletedAtMs });
    uploadChain = uploadChain.then(async () => {
      if (failed) throw failed;
      const file = pending.get(id);
      if (!file) return;
      await uploadFile(file.path, file.body, file.captureCompletedAtMs);
      acknowledge(id, file.path, file.body.byteLength);
    }).catch((error) => {
      failed = error instanceof Error ? error : new Error(String(error));
      rejectError(failed);
      throw failed;
    });
    return uploadChain;
  };
  const flushPending = async () => {
    for (const [id, file] of [...pending.entries()]) {
      await uploadFile(file.path, file.body, file.captureCompletedAtMs);
      acknowledge(id, file.path, file.body.byteLength);
    }
  };
  const target = new PathedTarget(
    "master.m3u8",
    ({ path }) =>
      new BufferTarget({
        onFinalize: (buffer) => enqueueUpload(path, buffer, Date.now()),
      }),
  );
  const output = new Output({
    target,
    format: new HlsOutputFormat({
      segmentFormat: new CmafOutputFormat({ minimumFragmentDuration: 1 }),
      targetDuration: options.targetDurationSeconds ?? 2,
      live: true,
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
  };
  const audioConfig: AudioEncodingConfig = {
    codec: "opus",
    quality: audioQuality,
  };
  const videoSource = new MediaStreamVideoTrackSource(video, videoConfig, {
    frameRate: 30,
    timestampBase: "unix",
  });
  const audioSource = new MediaStreamAudioTrackSource(audio, audioConfig, {
    timestampBase: "unix",
  });
  videoSource.errorPromise.catch((error) => rejectError(error instanceof Error ? error : new Error(String(error))));
  audioSource.errorPromise.catch((error) => rejectError(error instanceof Error ? error : new Error(String(error))));
  output.addVideoTrack(videoSource, { isRelativeToUnixEpoch: true });
  output.addAudioTrack(audioSource, { isRelativeToUnixEpoch: true });
  await output.start();
  let ended = false;
  let encoderStoppedAtMs: number | undefined;
  return {
    error: errorPromise,
    encoderStoppedAtMs: () => encoderStoppedAtMs,
    uploadedPaths: () => uploaded,
    bytesUploaded: () => bytes,
    async stop() {
      if (!ended) {
        ended = true;
        encoderStoppedAtMs ??= Date.now();
        videoSource.close();
        audioSource.close();
        await output.finalize();
      }
      await uploadChain.catch(() => undefined);
      await flushPending();
      if (failed && pending.size) throw failed;
    },
    async cancel() {
      if (ended) return;
      ended = true;
      await output.cancel().catch(() => {});
      await uploadChain.catch(() => {});
    },
  };
}
