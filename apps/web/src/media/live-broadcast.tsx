import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import {
  Button,
  FormNote,
  IconArrowsClockwise,
  IconMicrophone,
  IconX,
  Input,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Spinner,
  Type,
} from "../design-system.ts";
import { createPhoneLayout } from "./reference/src/features/shell/composing-surface.tsx";
import type {
  ActiveLiveHost,
  LiveBroadcastView,
  LiveGoLiveResponse,
  LiveSetupView,
} from "../../../../packages/community/live.ts";
import type { LiveCaptureSession, LiveUploadMetadata } from "./live-capture.ts";
import { endUnfinished, LiveEnding, lossEnding, uploadStopped, type LiveEndingText } from "./live-broadcast-ending.tsx";
import { LiveUploadRejected } from "./live-client.ts";
import { acquireScreenWakeLock } from "../wake-lock.ts";

export class LiveStorageCheckFailed extends Error {}

type HostPhase =
  | { phase: "preview" | "starting" }
  | { phase: "broadcasting" | "ending"; broadcast: LiveBroadcastView; session: LiveCaptureSession; incomplete: boolean }
  /** No picture goes out any more, and End live has yet to be confirmed. */
  | { phase: "interrupted"; broadcast: LiveBroadcastView; session: LiveCaptureSession; incomplete: boolean; ending: LiveEndingText }
  | { phase: "ended"; broadcast: LiveBroadcastView; incomplete: boolean; replay: Replay }
  | { phase: "blocked"; ending: LiveEndingText };

type Replay = "saved" | "none" | "unknown";
/** An ended stream may never have been published, so ended alone promises nothing. */
function replayOf(ended: LiveBroadcastView, uploaded: readonly string[]): Replay {
  // The service itself keeps a local recording, once it has the playlist.
  if (ended.mediaTransport !== "swarm") return uploaded.includes("live.m3u8") ? "saved" : "none";
  // The answer to a repeated End does not say what was published.
  if (!ended.publication) return "unknown";
  return ended.publication.finalConfirmedAtMs === undefined ? "none" : "saved";
}

/** Before the live starts: what stopped it, and what Try again does. */
type Stall = LiveEndingText & (
  | { readonly retry: "camera" }
  /** `host` is the live that this start knew of. */
  | { readonly retry: "start"; readonly host: ActiveLiveHost | null });
const sameHost = (a: ActiveLiveHost | null, b: ActiveLiveHost | null) =>
  a?.id === b?.id && a?.revision === b?.revision && a?.interrupted === b?.interrupted;
const CAMERA_OFF: Stall = {
  title: "Camera is off", line: "Allow camera and microphone, then try again.", retry: "camera",
};
const errorCode = (failure: unknown) => failure instanceof Error ? failure.message : undefined;

function lossOfControl(failure: unknown) {
  return failure instanceof Error &&
    ["live_capture_changed", "live_broadcast_ended", "live_capture_expired"].includes(failure.message);
}

export interface LivePreviewOptions {
  readonly facingMode?: "user" | "environment";
  readonly audio?: boolean;
}
export interface LiveBroadcastPorts {
  readonly openPreview: (options?: LivePreviewOptions) => Promise<MediaStream | null>;
  readonly createSetup: (input: { requestId: string; title: string }) => Promise<LiveSetupView>;
  readonly active?: () => Promise<ActiveLiveHost | null>;
  readonly resume?: (active: ActiveLiveHost) => Promise<LiveBroadcastView>;
  readonly goLive: (id: string) => Promise<LiveGoLiveResponse>;
  readonly readBroadcast: (id: string) => Promise<LiveBroadcastView>;
  readonly heartbeat?: (id: string, failed: boolean) => Promise<void>;
  readonly endBroadcast: (id: string) => Promise<LiveBroadcastView>;
  readonly uploadFile: (id: string, path: string, body: ArrayBuffer, metadata?: LiveUploadMetadata) => Promise<void>;
  /** No camera access for an invitation check. Use the actual tracks at start. */
  readonly checkCapture?: (stream?: MediaStream) => Promise<void>;
  readonly startCapture: (input: {
    stream: MediaStream;
    singleRendition?: boolean;
    upload: (path: string, body: ArrayBuffer, metadata?: LiveUploadMetadata) => Promise<void>;
  }) => Promise<LiveCaptureSession>;
  readonly copyAddress?: (address: string) => Promise<boolean>;
}

export interface LiveBroadcastFlowProps {
  readonly ports: LiveBroadcastPorts;
  readonly onClose: () => void;
  readonly onGoLive?: (broadcast: LiveBroadcastView) => void;
  /** Recovered setup for the same owner/browser session. */
  readonly initialSetup?: LiveSetupView;
  readonly purchaseLink?: () => JSX.Element;
  /** An interrupted paid host can only resume the original post. */
  readonly resumeHost?: ActiveLiveHost;
  /** Setup-time advisory shown before Go live, such as browser streaming support. */
  readonly setupNotice?: string;
}

function requestId() {
  return `live-${crypto.randomUUID()}`;
}

function stopTracks(tracks: Iterable<MediaStreamTrack>) {
  for (const track of tracks) track.stop();
}

function combineStream(videoTrack: MediaStreamTrack, audioTracks: readonly MediaStreamTrack[]): MediaStream {
  if (typeof MediaStream === "function") {
    return new MediaStream([videoTrack, ...audioTracks]);
  }
  const tracks = [videoTrack, ...audioTracks];
  return {
    getTracks: () => [...tracks],
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => [...audioTracks],
  } as unknown as MediaStream;
}

/** Production host live surface: camera preview with a title, then Go live,
 * live, and ended. LiveBroadcastMount handles any required storage checkout
 * before opening the camera. Controls float over the full-screen camera on
 * phones. Desktop uses the centered dialog. */
export function LiveBroadcastFlow(props: LiveBroadcastFlowProps) {
  // Both host mounts can supply a getter. One flow must keep one capture identity.
  const ports = props.ports;
  const phone = createPhoneLayout();
  const [stream, setStream] = createSignal<MediaStream | null>(null);
  const [facingMode, setFacingMode] = createSignal<"user" | "environment">("user");
  const [title, setTitle] = createSignal(props.initialSetup?.title ?? "");
  const [setup, setSetup] = createSignal<LiveSetupView | null>(props.initialSetup ?? null);
  const [host, setHost] = createSignal<HostPhase>({ phase: "preview" });
  const phase = () => host().phase;
  const busy = () => phase() === "starting" || phase() === "ending";
  const broadcast = () => {
    const state = host();
    return "broadcast" in state ? state.broadcast : null;
  };
  const capture = () => {
    const state = host();
    return "session" in state ? state.session : null;
  };
  const [encoderStoppedAtMs, setEncoderStoppedAtMs] = createSignal<number>();
  const [error, setError] = createSignal("");
  const [stall, setStall] = createSignal<Stall | null>(null);
  function stallStart(host: ActiveLiveHost | null, ending: LiveEndingText) {
    // The form shows this once a newer read changes what the host can do.
    setError(`${ending.title}. ${ending.line}`);
    setStall({ ...ending, retry: "start", host });
  }
  const [confirmEnd, setConfirmEnd] = createSignal(false);
  let closeTrigger: HTMLButtonElement | undefined;
  function leaveCamera(ending: LiveEndingText) {
    if (disposed || phase() === "blocked") return;
    stopRefreshing();
    stopPulses?.();
    setConfirmEnd(false);
    stopTracks(stream()?.getTracks() ?? []);
    setStream(null);
    void capture()?.cancel().catch(() => undefined);
    setHost({ phase: "blocked", ending });
  }
  function lostCamera(reason?: string) {
    leaveCamera(lossEnding(reason));
  }
  /** No page without its picture keeps the camera or the microphone on. */
  function cameraOff() {
    stopTracks(stream()?.getTracks() ?? []);
    setStream(null);
  }
  const [flipping, setFlipping] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [micOn, setMicOn] = createSignal(true);
  /** From the first failed heartbeat until one succeeds. */
  const [reconnecting, setReconnecting] = createSignal(false);
  let video: HTMLVideoElement | undefined;
  let disposed = false;
  const [previous, setPrevious] = createSignal<ActiveLiveHost | null>(props.resumeHost ?? null);
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshVersion = 0;
  const stopRefreshing = () => {
    clearTimeout(refreshTimer);
    // A read already in flight must not restore an old host or schedule another poll.
    refreshVersion++;
  };
  const refreshActive = async () => {
    if (disposed || !ports.active || !ports.resume) return;
    const version = refreshVersion;
    let current: ActiveLiveHost | null | undefined;
    try {
      current = await ports.active();
    } catch {
      // Even the first lookup can fail. Keep the last known host and retry.
    }
    if (version !== refreshVersion) return;
    if (props.resumeHost && current !== undefined && current?.id !== props.resumeHost.id) {
      setPrevious({ ...props.resumeHost, interrupted: false });
      setError("This live can’t be resumed. Close the camera.");
      return;
    }
    if (current !== undefined) {
      setPrevious(current);
      // A start that failed beside another live says nothing about this one.
      setStall(stopped => stopped?.retry === "start" && !sameHost(stopped.host, current) ? null : stopped);
    }
    if (current !== null) refreshTimer = setTimeout(refreshActive, 2_000);
  };
  void refreshActive();
  let stopPulses: (() => void) | undefined;
  let endRequest: Promise<LiveBroadcastView> | undefined;
  let updateMonitoredTracks: ((media: MediaStream) => void) | undefined;
  let reportCameraLoss: (() => void) | undefined;
  const switchingVideoTracks = new Set<MediaStreamTrack>();
  const monitor = (id: string, session: LiveCaptureSession, initialMedia: MediaStream) => {
    let stopped = false, pending = false;
    const heartbeat = ports.heartbeat;
    const watchedTracks = new Set<MediaStreamTrack>();
    const pulse = async () => {
      if (stopped || pending || !heartbeat) return;
      pending = true;
      try {
        await heartbeat(id, false);
        if (!stopped) setReconnecting(false);
      } catch (error) {
        // A heartbeat can see our committed End before its HTTP reply arrives.
        // Let that reply finish first. Capture replacement and expiry still
        // revoke immediately, even while End is pending.
        if (endRequest && error instanceof Error && error.message === "live_broadcast_ended")
          await endRequest.catch(() => undefined);
        // A transient connection failure gets another tick inside the resume window.
        if (stopped) return;
        if (lossOfControl(error)) lostCamera(errorCode(error));
        else setReconnecting(true);
      } finally {
        pending = false;
      }
    };
    const timer = heartbeat ? setInterval(() => void pulse(), 3_000) : undefined;
    const reportFailure = () => {
      if (stopped || disposed || phase() === "ending") return;
      stop();
      setHost(state => state.phase === "broadcasting" ? { ...state, phase: "interrupted", incomplete: true, ending: uploadStopped } : state);
      setError("");
      cameraOff();
      void heartbeat?.(id, true).catch(failure => {
        if (!disposed && phase() === "interrupted" && capture() === session && lossOfControl(failure)) lostCamera(errorCode(failure));
      });
    };
    const onTrackEnded = (event: Event) => {
      if (switchingVideoTracks.has(event.currentTarget as MediaStreamTrack)) return;
      reportFailure();
    };
    const syncTracks = (media: MediaStream) => {
      if (stopped) return;
      const nextTracks = new Set(media.getTracks());
      for (const track of watchedTracks) {
        if (!nextTracks.has(track)) {
          track.removeEventListener("ended", onTrackEnded);
          watchedTracks.delete(track);
        }
      }
      for (const track of nextTracks) {
        if (!watchedTracks.has(track)) {
          track.addEventListener("ended", onTrackEnded);
          watchedTracks.add(track);
        }
      }
    };
    const stop = () => {
      stopped = true;
      if (!disposed) setReconnecting(false);
      clearInterval(timer);
      for (const track of watchedTracks) track.removeEventListener("ended", onTrackEnded);
      watchedTracks.clear();
      updateMonitoredTracks = undefined;
      reportCameraLoss = undefined;
    };
    stopPulses = stop;
    updateMonitoredTracks = syncTracks;
    reportCameraLoss = reportFailure;
    syncTracks(initialMedia);
    session.error.catch(failure => {
      if (disposed || phase() === "ending" || capture() !== session) return;
      if (lossOfControl(failure)) lostCamera(errorCode(failure));
      else reportFailure();
    });
    if ([...watchedTracks].some(track => track.readyState === "ended")) reportFailure();
    else void pulse();
  };
  // One request id per flow, so a retried Go live reuses the same setup.
  const setupRequestId = requestId();

  const openPreview = async () => {
    // With no camera access the port throws at once, while setup is still being
    // drawn and state may not be written. Ask a moment later.
    await Promise.resolve();
    if (disposed) return;
    try {
      const opened = await ports.openPreview({ facingMode: "user" });
      if (disposed) {
        opened?.getTracks().forEach((track) => track.stop());
        return;
      }
      setFacingMode("user");
      setStream(opened);
    } catch {
      if (!disposed) setStall(CAMERA_OFF);
    }
  };
  void openPreview();
  createEffect(stream, (current) => {
    if (video) video.srcObject = current;
  });
  createEffect(
    () => [stream(), micOn()] as const,
    ([current, microphone]) => {
      for (const track of current?.getAudioTracks() ?? []) track.enabled = microphone;
    },
  );
  createEffect(
    () => phase() === "broadcasting",
    (broadcasting) => {
      if (!broadcasting) return;
      const lock = acquireScreenWakeLock();
      return () => lock.release();
    },
  );
  onCleanup(() => {
    disposed = true;
    stopRefreshing();
    stopPulses?.();
    void capture()?.cancel().catch(() => undefined);
    stream()?.getTracks().forEach((track) => track.stop());
  });

  const postHref = (current: LiveBroadcastView) => current.postPath;
  const close = (trigger: HTMLButtonElement) => {
    if (busy()) return;
    if (broadcast()?.state === "live" && phase() !== "blocked") {
      closeTrigger = trigger;
      setConfirmEnd(true);
      return;
    }
    props.onClose();
  };
  const flipCamera = async () => {
    if (flipping() || busy() || !stream() || encoderStoppedAtMs() !== undefined) return;
    const startedPhase = phase();
    if (startedPhase === "ended" || startedPhase === "interrupted") return;
    const startedCapture = capture();
    if (startedCapture && !updateMonitoredTracks) return;
    const previousStream = stream();
    const previousFacing = facingMode();
    const previousVideoTracks = previousStream?.getVideoTracks() ?? [];
    const existingAudioTracks = (previousStream?.getAudioTracks() ?? [])
      .filter((track) => track.readyState !== "ended");
    const keepAudio = existingAudioTracks.length > 0;
    const next = previousFacing === "user" ? "environment" : "user";
    const flipStillValid = () =>
      !disposed &&
      !busy() &&
      encoderStoppedAtMs() === undefined &&
      phase() === startedPhase &&
      capture() === startedCapture &&
      (!startedCapture || Boolean(updateMonitoredTracks));

    type OpenedCamera = {
      readonly stream: MediaStream;
      readonly videoTrack: MediaStreamTrack;
      readonly usedTracks: Set<MediaStreamTrack>;
    };
    const openCamera = async (
      targetFacing: "user" | "environment",
    ): Promise<OpenedCamera | "aborted" | null> => {
      let opened: MediaStream | null;
      try {
        opened = await ports.openPreview({ facingMode: targetFacing, audio: !keepAudio });
      } catch {
        return flipStillValid() ? null : "aborted";
      }
      if (!opened) return flipStillValid() ? null : "aborted";

      const openedTracks = opened.getTracks();
      const nextVideoTrack = opened.getVideoTracks().find((track) => track.readyState !== "ended");
      if (!nextVideoTrack) {
        stopTracks(openedTracks);
        return flipStillValid() ? null : "aborted";
      }
      if (!flipStillValid()) {
        stopTracks(openedTracks);
        return "aborted";
      }
      const usedTracks = new Set<MediaStreamTrack>([nextVideoTrack]);
      if (!keepAudio) {
        for (const track of opened.getAudioTracks()) {
          if (track.readyState !== "ended") usedTracks.add(track);
        }
      }
      for (const track of openedTracks) {
        if (!usedTracks.has(track)) track.stop();
      }
      return { stream: opened, videoTrack: nextVideoTrack, usedTracks };
    };

    const installCamera = async (
      candidate: OpenedCamera,
      nextFacing: "user" | "environment",
    ): Promise<"installed" | "aborted" | "failed"> => {
      if (startedCapture) {
        try {
          await startedCapture.replaceVideoTrack(candidate.videoTrack);
        } catch {
          stopTracks(candidate.usedTracks);
          return flipStillValid() ? "failed" : "aborted";
        }
        if (!flipStillValid()) {
          stopTracks(candidate.usedTracks);
          return "aborted";
        }
      }
      const nextStream = keepAudio
        ? combineStream(candidate.videoTrack, existingAudioTracks)
        : candidate.stream;
      if (startedCapture) updateMonitoredTracks?.(nextStream);
      setStream(nextStream);
      setFacingMode(nextFacing);
      for (const track of previousVideoTracks) {
        if (track !== candidate.videoTrack) track.stop();
      }
      return "installed";
    };

    for (const track of previousVideoTracks) switchingVideoTracks.add(track);
    setFlipping(true);
    setError("");
    try {
      let candidate = await openCamera(next);
      if (candidate === "aborted") return;
      if (!candidate) {
        stopTracks(previousVideoTracks);
        candidate = await openCamera(next);
        if (candidate === "aborted") return;
      }
      if (candidate) {
        const result = await installCamera(candidate, next);
        if (result === "installed" || result === "aborted") return;
      }
      if (!flipStillValid()) return;
      if (previousVideoTracks.some((track) => track.readyState !== "ended")) {
        setError("Couldn’t switch cameras.");
        return;
      }
      const restored = await openCamera(previousFacing);
      if (restored === "aborted") return;
      if (restored) {
        const result = await installCamera(restored, previousFacing);
        if (result === "aborted") return;
        if (result === "installed") {
          setError("Couldn’t switch cameras.");
          return;
        }
      }
      if (!flipStillValid()) return;
      if (startedCapture) {
        reportCameraLoss?.();
      } else {
        // Nothing holds the kept microphone once the stream is cleared.
        stopTracks(existingAudioTracks);
        setStream(null);
        setStall(CAMERA_OFF);
      }
    } finally {
      for (const track of previousVideoTracks) switchingVideoTracks.delete(track);
      setFlipping(false);
    }
  };
  // Capture serializes PUTs to each path. A rejected or outstanding PUT
  // stays here until this same session acknowledges it on a later End.
  const unacknowledged = new Set<string>();
  const goLive = async () => {
    const currentStream = stream();
    const prior = previous();
    if (phase() !== "preview" || flipping() || (prior ? !prior.interrupted : !title().trim())) return;
    if (!currentStream) {
      setStall(CAMERA_OFF);
      return;
    }
    stopRefreshing();
    setHost({ phase: "starting" });
    setError("");
    try {
      try {
        if (ports.checkCapture) await ports.checkCapture(currentStream);
      } catch (failure) {
        if (disposed) return;
        const reason = failure instanceof Error ? failure.message : "";
        if (reason === "live_recorder_load_failed") {
          leaveCamera({
            title: "Couldn’t load the recorder",
            line: "Reload this page, then open Live." + (props.initialSetup ? " Don’t pay again." : ""),
          });
          return;
        }
        if (reason === "live_capture_capability_unavailable") {
          leaveCamera({
            title: "Can’t stream from this browser",
            line: props.initialSetup ? "Open Live on another device with this account. Don’t pay again." : "Open Live on another device.",
          });
          return;
        }
        setHost({ phase: "preview" });
        if (reason === "live_capture_requires_camera_and_microphone") setStall(CAMERA_OFF);
        else stallStart(prior, { title: "Couldn’t go live", line: "Check your connection, then try again." });
        void refreshActive();
        return;
      }
      if (disposed) return;
      let started: LiveBroadcastView;
      if (prior && ports.resume) {
        started = await ports.resume(prior);
      } else {
        const current = setup() ?? await ports.createSetup({ requestId: setupRequestId, title: title().trim() });
        if (disposed) return;
        setSetup(current);
        const response = await ports.goLive(current.id);
        setSetup(response.setup);
        started = response.broadcast;
      }
      // A duplicate start can return the original broadcast even after End.
      if (started.state !== "live") {
        leaveCamera({
          title: "This stream has ended",
          line: props.initialSetup ? "Don’t pay again." : "Close Live to start a new one.",
        });
        return;
      }
      let session: LiveCaptureSession;
      unacknowledged.clear();
      try {
        session = await ports.startCapture({
          stream: currentStream,
          singleRendition: started.mediaTransport === "swarm",
          upload: async (path, body, metadata) => {
            if (phase() === "blocked") throw new Error("live_capture_changed");
            unacknowledged.add(path);
            await ports.uploadFile(started.id, path, body, metadata);
            unacknowledged.delete(path);
          },
        });
      } catch (captureError) {
        if (prior) {
          await ports.heartbeat?.(started.id, true).catch(() => undefined);
          throw captureError;
        }
        const ended = await ports.endBroadcast(started.id).catch(() => undefined);
        if (disposed) return;
        // If End was not confirmed, keep this page’s capture ID for retry.
        if (ended?.state !== "ended") {
          setHost({ phase: "preview" });
          stallStart(prior, { title: "Couldn’t go live", line: "Try again on this page." });
          return;
        }
        leaveCamera({
          title: "Recording couldn’t start",
          line: props.initialSetup ? "Don’t pay again." : "Close Live, then try again.",
        });
        return;
      }
      if (disposed) {
        session.error.catch(() => undefined);
        await session.cancel();
        return;
      }
      setHost({ phase: "broadcasting", broadcast: started, session, incomplete: false });
      monitor(started.id, session, currentStream);
      props.onGoLive?.(started);
    } catch (failure) {
      if (disposed) return;
      if (!prior && lossOfControl(failure)) {
        leaveCamera({
          title: "This camera can’t start the stream",
          line: props.initialSetup ? "Don’t pay again." : "Close Live, then try again.",
        });
        return;
      }
      setHost({ phase: "preview" });
      stallStart(prior, failure instanceof LiveStorageCheckFailed
        ? { title: "Couldn’t check the purchase", line: "Nothing started." }
        : prior
          ? { title: "Couldn’t resume", line: "Check your other page." }
          : { title: "Couldn’t go live", line: "Try again in a moment." });
      if (!broadcast()) void refreshActive();
    }
  };
  const tryAgain = () => {
    const stopped = stall();
    if (!stopped) return;
    setStall(null);
    setError("");
    if (stopped.retry === "start") return void goLive();
    // A kept track of a camera that stopped would hold the device.
    stopTracks(stream()?.getTracks() ?? []);
    setStream(null);
    void openPreview();
  };
  const readReplay = (id: string) =>
    ports.readBroadcast(id).then(read => replayOf(read, []), (): Replay => "unknown");
  const checkReplay = async (id: string) => {
    const replay = await readReplay(id);
    if (!disposed) setHost(state => state.phase === "ended" ? { ...state, replay } : state);
  };
  /** Nothing was published, so the same storage can carry a new stream. */
  const startAgain = () => {
    setEncoderStoppedAtMs(undefined);
    setStall(null);
    setError("");
    setHost({ phase: "preview" });
    void openPreview();
    void refreshActive();
  };
  const endLive = async () => {
    const state = host();
    if (state.phase !== "broadcasting" && state.phase !== "interrupted") return;
    const { session, broadcast: current } = state;
    setHost({ ...state, phase: "ending" });
    setError("");
    let incomplete = state.incomplete;
    let drainFailed = false;
    try {
      try {
        await session.stop();
      } catch (reason) {
        // Preserve deliberate End for an ordinary host with an acknowledged
        // prefix and only the closing playlist outstanding. A reserved setup
        // or resume must retain the same post even after a playlist PUT.
        const deliberate = !props.initialSetup && !props.resumeHost &&
          unacknowledged.size === 1 && unacknowledged.has("live.m3u8") &&
          session.uploadedPaths().includes("live.m3u8");
        const interrupted = unacknowledged.size > 0 ||
          (reason instanceof Error && reason.message === "live_upload_timeout");
        if (lossOfControl(reason) ||
            (interrupted && !deliberate && !(reason instanceof LiveUploadRejected))) {
          drainFailed = true;
          throw reason;
        }
        incomplete = true;
      } finally {
        if (!disposed) setEncoderStoppedAtMs(session.encoderStoppedAtMs());
      }
      if (disposed || phase() !== "ending") return;
      // Keep this capture's heartbeat through a retryable End rejection.
      // The monitor still handles source loss and server expiry.
      endRequest = ports.endBroadcast(current.id);
      const ended = await endRequest;
      if (disposed || phase() !== "ending") return;
      if (ended.endReason === "grace_expired") return lostCamera(ended.endReason);
      if (ended.state !== "ended") throw new Error("live_end_unconfirmed");
      stopPulses?.();
      stopTracks(stream()?.getTracks() ?? []);
      setStream(null);
      let replay = replayOf(ended, session.uploadedPaths());
      if (replay === "unknown") replay = await readReplay(ended.id);
      if (disposed) return;
      setHost({ phase: "ended", broadcast: ended, incomplete, replay });
    } catch (failure) {
      if (disposed || phase() !== "ending") return;
      if (lossOfControl(failure)) return lostCamera(errorCode(failure));
      // Keep prior source-loss state only; a later End retries unacked files and rethrows any refused/encoder failure.
      setHost({ ...state, phase: "interrupted", incomplete: state.incomplete, ending: endUnfinished(drainFailed) });
      cameraOff();
    } finally {
      endRequest = undefined;
    }
  };

  const setVideoElement = (element: HTMLVideoElement) => {
    video = element;
    element.srcObject = stream();
  };
  const warning = (message: string) => (
    <div role="alert" class="grid gap-2">
      <FormNote tone="warning">{message}</FormNote>
    </div>
  );
  const setupAdvisory = () =>
    phase() === "preview" && !error() && props.setupNotice ? props.setupNotice : "";
  const closeButton = (light = false) => (
    <Button
      aria-label="Close live setup"
      class={`size-10 rounded-full p-0 ${light ? "text-white hover:bg-white/10" : ""}`}
      disabled={busy()}
      onClick={(event) => close(event.currentTarget)}
      type="button"
      variant="ghost"
    >
      <IconX class="size-5" />
    </Button>
  );
  const micButton = (light = false) => (
    <Button
      aria-label={micOn() ? "Turn microphone off" : "Turn microphone on"}
      class={`size-10 rounded-full p-0 ${light ? "text-white hover:bg-white/10" : ""}`}
      onClick={() => setMicOn(!micOn())}
      type="button"
      variant="ghost"
    >
      <IconMicrophone class="size-5" />
    </Button>
  );
  const flipButton = () => (
    <Button
      aria-label="Flip camera"
      class="size-10 rounded-full p-0 text-white hover:bg-white/10"
      disabled={flipping() || busy() || !stream() || encoderStoppedAtMs() !== undefined || phase() === "ended" || phase() === "interrupted"}
      onClick={() => void flipCamera()}
      type="button"
      variant="ghost"
    >
      <IconArrowsClockwise class="size-5" />
    </Button>
  );
  const titleField = (light = false) => (
    <label class={`grid gap-2 text-sm font-medium ${light ? "text-white" : "text-foreground"}`}>
      <span>Title <span class="text-destructive">*</span></span>
      <Input
        aria-label="Live title"
        readonly={!!props.initialSetup}
        aria-required="true"
        class="h-12 rounded-xl border-border-soft bg-black/60 text-base"
        maxlength={300}
        onInput={(event) => setTitle(event.currentTarget.value)}
        placeholder="Give your live a title"
        value={title()}
      />
    </label>
  );
  const goLiveAction = (mobile: boolean) => (
    <Button
      class={mobile ? "h-12 w-full rounded-xl" : "min-w-28"}
      // A host can enter the title while the camera preview is still opening.
      disabled={busy() || flipping() || !stream() || (previous() ? !previous()?.interrupted : !title().trim())}
      loading={busy()}
      onClick={() => void goLive()}
      type="button"
    >
      {previous() ? "Resume live" : "Go live"}
    </Button>
  );
  const setupFields = (mobile: boolean) => (
    <Show when={previous()} fallback={titleField(mobile)}>
      {(live) => (
        <div class="grid gap-2" role="status">
          <span class="break-words font-medium">{live().title}</span>
          <span>{live().interrupted ? "Live stopped. Resume with this camera." : "Broadcasting on another page."}</span>
        </div>
      )}
    </Show>
  );
  const copyPostLink = async (current: LiveBroadcastView) => {
    const href = new URL(postHref(current), location.origin).href;
    const copiedValue = ports.copyAddress
      ? await ports.copyAddress(href)
      : await navigator.clipboard.writeText(href).then(() => true, () => false);
    setCopied(copiedValue);
    if (copiedValue) setTimeout(() => !disposed && setCopied(false), 2_000);
  };
  const reconnectingMark = () => (
    <Show when={phase() === "broadcasting" && reconnecting()}>
      <div role="status" class="inline-flex items-center gap-2.5 rounded-full bg-black/60 px-3 py-1.5 text-sm font-semibold leading-5 text-white">
        <Spinner decorative />
        Reconnecting
      </div>
    </Show>
  );
  const broadcastingControls = (current: LiveBroadcastView, mobile: boolean) => (
    <section aria-label="Broadcasting" class="grid gap-3" data-live-broadcasting>
      <Show when={phase() === "broadcasting"}>
        <div class="flex items-center gap-2">
          <span class="size-2.5 rounded-full bg-red-500" aria-hidden="true" />
          <Type as="div" class={mobile ? "text-white" : undefined} variant="body-strong">{reconnecting() ? "Reconnecting" : "You are live"}</Type>
        </div>
        <Type as="p" class={mobile ? "text-white/80" : undefined} variant="caption">
          Signed-out viewers can watch at this post link while you are live.
        </Type>
        <code class="break-all rounded-xl border border-border-soft bg-muted p-3 font-mono text-sm text-foreground">
          {postHref(current)}
        </code>
        <Button class="h-12 w-full rounded-xl" onClick={() => void copyPostLink(current)} type="button" variant="outline">
          {copied() ? "Copied" : "Copy post link"}
        </Button>
      </Show>
      <Button
        class="h-12 w-full rounded-xl"
        disabled={busy() || phase() === "blocked"}
        loading={busy()}
        onClick={() => void endLive()}
        type="button"
      >
        End live
      </Button>
    </section>
  );
  const broadcastControls = (mobile: boolean) => {
    const current = broadcast();
    if (!current) return null;
    return broadcastingControls(current, mobile);
  };

  const mobileSurface = () => (
    <section
      aria-label="Live"
      class="live-broadcast-surface relative h-dvh w-full overflow-hidden bg-black text-white"
      data-live-broadcast
      data-live-phase={phase()}
    >
      <div class="absolute inset-0 bg-neutral-900" aria-hidden="true" />
      <video autoplay class="absolute inset-0 h-full w-full object-cover" muted playsinline ref={setVideoElement} />
      <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-black/20" aria-hidden="true" />
      <header class="absolute inset-x-0 top-0 z-20 grid grid-cols-[3rem_1fr_3rem] items-center px-2 pt-[calc(env(safe-area-inset-top)+1rem)]">
        <div class="justify-self-start self-start">{closeButton(true)}</div>
        <div class="justify-self-center self-start pt-1">{reconnectingMark()}</div>
        <div class="flex flex-col items-center gap-2 justify-self-end">
          {flipButton()}
          {micButton(true)}
        </div>
      </header>
      <Show when={error() || setupAdvisory()}>
        <div class="absolute inset-x-4 top-32 z-20 grid gap-2 rounded-xl bg-background px-4 py-3">
          <Show when={setupAdvisory()}>
            {(message) => (
              <div role="status" class="grid gap-2">
                <FormNote tone="warning">{message()}</FormNote>
              </div>
            )}
          </Show>
          <Show when={error()}>{(message) => warning(message())}</Show>
        </div>
      </Show>
      <div class="absolute inset-x-0 bottom-0 z-20 grid gap-3 px-4 pb-[calc(env(safe-area-inset-bottom)+2rem)]">
        <Show when={!broadcast()} fallback={broadcastControls(true)}>
          {setupFields(true)}
          {goLiveAction(true)}
        </Show>
      </div>
    </section>
  );

  const desktopCamera = () => (
    <div class="relative aspect-video overflow-hidden rounded-xl bg-neutral-900">
      <video autoplay class="h-full w-full object-cover" muted playsinline ref={setVideoElement} />
      <div class="absolute left-3 top-4">{reconnectingMark()}</div>
      <div class="absolute right-3 top-3">{micButton(true)}</div>
    </div>
  );
  const desktopSurface = () => (
    <section
      aria-label="Live"
      class="live-broadcast-surface mx-auto grid w-full max-w-[544px] gap-5 rounded-2xl border border-border-soft bg-card p-5 shadow-lg md:p-6"
      data-live-broadcast
      data-live-phase={phase()}
    >
      <header class="flex items-center gap-3">
        {closeButton()}
        <Type as="h2" variant="h2">Live</Type>
      </header>
      <Show when={setupAdvisory()}>
        {(message) => (
          <div role="status" class="grid gap-2">
            <FormNote tone="warning">{message()}</FormNote>
          </div>
        )}
      </Show>
      <Show when={error()}>{(message) => warning(message())}</Show>
      <Show
        when={!broadcast()}
        fallback={
          <div class="grid gap-5">
            {desktopCamera()}
            {broadcastControls(false)}
          </div>
        }
      >
        {desktopCamera()}
        {setupFields(false)}
        <div class="flex justify-end border-t border-border-soft pt-4">
          {goLiveAction(false)}
        </div>
      </Show>
    </section>
  );

  const ended = () => {
    const state = host();
    return state.phase === "ended" && state;
  };
  const stalled = () => {
    const stopped = stall();
    if (!stopped || phase() !== "preview") return false;
    return (stopped.retry === "camera" || sameHost(stopped.host, previous())) && stopped;
  };
  const blocked = () => {
    const state = host();
    return state.phase === "blocked" && state.ending;
  };
  const interrupted = () => {
    const state = host();
    return state.phase === "interrupted" && state.ending;
  };
  const watchUntil = (at: number) => new Date(at).toLocaleString([], {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
  return (
    <>
      <Switch fallback={
        <Show when={phone()} fallback={desktopSurface()}>{mobileSurface()}</Show>
      }>
        <Match when={blocked()}>
          {(ending) => (
            <LiveEnding {...ending()} action={ending().action ?? "Close"} onAction={props.onClose}
              onClose={props.onClose} phase={phase()} phone={phone()}>
              {props.purchaseLink?.()}
            </LiveEnding>
          )}
        </Match>
        <Match when={interrupted()}>
          {(ending) => (
            <div data-live-broadcasting class="w-full">
              <LiveEnding {...ending()} action="End live" onAction={() => void endLive()} onClose={close}
                phase={phase()} phone={phone()} />
            </div>
          )}
        </Match>
        <Match when={phase() === "ending"}>
          <LiveEnding line="Keep this page open." onClose={close} phase={phase()} phone={phone()} title="Ending live" tone="wait" />
        </Match>
        <Match when={ended()}>
          {(state) => (
            <div data-live-ended class="w-full" data-capture-encoder-stopped-at-ms={encoderStoppedAtMs() === undefined ? undefined : String(encoderStoppedAtMs())}>
              <Switch>
                <Match when={state().replay === "saved"}>
                  <LiveEnding
                    action="View post"
                    href={postHref(state().broadcast)}
                    line={`Watch the replay until ${watchUntil(state().broadcast.replayUntilMs)}.` +
                      (state().incomplete ? " The end of the recording may be incomplete." : "")}
                    onClose={props.onClose}
                    phase={phase()}
                    phone={phone()}
                    title="Live ended"
                    tone="done"
                  />
                </Match>
                <Match when={state().replay === "none"}>
                  <LiveEnding
                    action={props.initialSetup ? "Start again" : "Close"}
                    line={"No replay was saved." + (props.initialSetup ? " You can use your storage again." : "")}
                    onAction={props.initialSetup ? startAgain : props.onClose}
                    onClose={props.onClose}
                    phase={phase()}
                    phone={phone()}
                    title="Live ended"
                  />
                </Match>
                <Match when={state().replay === "unknown"}>
                  <LiveEnding
                    action="Check again"
                    line="Couldn’t check the replay."
                    onAction={() => void checkReplay(state().broadcast.id)}
                    onClose={props.onClose}
                    phase={phase()}
                    phone={phone()}
                    title="Live ended"
                  />
                </Match>
              </Switch>
            </div>
          )}
        </Match>
        <Match when={stalled()}>
          {(stopped) => (
            <LiveEnding action="Try again" line={stopped().line} onAction={tryAgain} onClose={props.onClose}
              phase={phase()} phone={phone()} title={stopped().title} />
          )}
        </Match>
      </Switch>
      <Modal open={confirmEnd()} onOpenChange={setConfirmEnd}>
        <ModalContent
          aria-label="End live?"
          hideCloseButton
          class="grid gap-5 rounded-t-[var(--radius-sheet)] p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] sm:max-w-[440px] sm:rounded-[var(--radius-xl)]"
          onCloseAutoFocus={(event) => {
            if (closeTrigger?.isConnected && !closeTrigger.disabled) {
              event.preventDefault();
              closeTrigger.focus({ preventScroll: true });
            }
          }}
        >
          <ModalHeader class="max-sm:pe-0 max-sm:text-center">
            <ModalTitle>End live?</ModalTitle>
            <ModalDescription>It stops for everyone.</ModalDescription>
          </ModalHeader>
          {/* Keep going comes first, so opening this never puts focus on End live. */}
          <div class="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button class="max-sm:h-12 max-sm:w-full" type="button" variant="outline" onClick={() => setConfirmEnd(false)}>
              Keep going
            </Button>
            <Button class="max-sm:h-12 max-sm:w-full" type="button" variant="destructive" disabled={busy()} onClick={() => {
              setConfirmEnd(false);
              void endLive();
            }}>
              End live
            </Button>
          </div>
        </ModalContent>
      </Modal>
    </>
  );
}
