import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch, untrack } from "solid-js";
import {
  Button,
  FormNote,
  IconArrowsClockwise,
  IconMicrophone,
  IconX,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Spinner,
  toast,
} from "../design-system.ts";
import { createPhoneLayout } from "./reference/src/features/shell/composing-surface.tsx";
import {
  createKeyboardCover, createLiveChatView, LiveChatField, LiveChatMessages, LiveChatPanel, LiveChatToggle, type LiveChat,
} from "./live-chat.tsx";
import { liveChatWords } from "./live-chat-locale.ts";
import {
  LIVE_MIN_SESSION_MS,
  type ActiveLiveHost,
  type LiveBroadcastView,
  type LiveGoLiveResponse,
  type LiveSetupView,
} from "../../../../packages/community/live.ts";
import { recheckSessionOn401 } from "../live/session-recheck.ts";
import type { LiveCaptureSession, LiveUploadMetadata } from "./live-capture.ts";
import { LIVE_DISK_FULL } from "./live-client.ts";
import { endUnfinished, LiveEnding, liveStopped, lossEnding, serverFull, type LiveEndingText } from "./live-broadcast-ending.tsx";
import { holdLive, holdTab } from "../live/live-hold.ts";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs, type LocaleCode } from "../live-status-locale.ts";
import { clock } from "./live-clock.ts";
import { liveHostCatalog } from "./live-host-locale.ts";
import { LiveDiskFull, LiveUploadRejected } from "./live-client.ts";
import { noRoomToStart } from "./live-room-locale.ts";
import { LiveTitle } from "./live-title.tsx";
import { acquireScreenWakeLock } from "../wake-lock.ts";

export class LiveStorageCheckFailed extends Error {}

type HostPhase =
  | { phase: "preview" | "starting" }
  | { phase: "broadcasting" | "ending"; broadcast: LiveBroadcastView; session: LiveCaptureSession; incomplete: boolean }
  /** No picture goes out any more, and End live has yet to be confirmed. */
  | { phase: "interrupted"; broadcast: LiveBroadcastView; session: LiveCaptureSession; incomplete: boolean; ending: LiveEndingText;
      /** An unconfirmed End live, a stopped camera or microphone, or a stopped upload. */
      cause: "end" | "device" | "upload" }
  | { phase: "ended"; broadcast: LiveBroadcastView; incomplete: boolean; replay: Replay }
  | { phase: "blocked"; ending: LiveEndingText & { readonly onAction?: () => void } };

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
type HostWords = ReturnType<typeof liveHostCatalog>;
const cameraOffStall = (words: HostWords, locale: LocaleCode): Stall =>
  ({ title: words.cameraOff, line: words.allowCamera, locale, retry: "camera" });
/** Why the browser gave no picture. Only a refusal is about permission. */
function cameraStall(words: HostWords, locale: LocaleCode, failure?: unknown): Stall {
  const name = (failure as { name?: unknown } | undefined)?.name;
  if (errorCode(failure) === "live_no_microphone")
    return { title: words.noMicrophone, line: words.connectMicrophone, locale, retry: "camera" };
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return { title: words.noCamera, line: words.connectCamera, locale, retry: "camera" };
  if (name === "NotReadableError")
    return { title: words.cameraInUse, line: words.closeItThere, locale, retry: "camera" };
  return cameraOffStall(words, locale);
}
const errorCode = (failure: unknown) => failure instanceof Error ? failure.message : undefined;
/** A camera that was lost is known to the server only after 10 seconds of silence. */
const UNSURE_MS = 12_000;
/** How often one Resume asks, a second apart. After about as long the server ends the live. */
const RESUME_TRIES = 30;
/** The recording of the page before is not settled yet, or could not be read back just then. */
const UNSETTLED = new Set(["live_resume_pending", "live_resume_unavailable"]);
/** `answered`: the server had already given the live back to this page. */
function resumeRefused(failure: unknown, answered: boolean): LiveEndingText {
  const code = errorCode(failure), title = "Couldn’t resume";
  if (code === "live_capture_changed") return { title, line: "Check your other page." };
  if (code === "live_capture_expired" || code === "live_broadcast_ended") return { title, line: "The live has ended." };
  if (!answered && (failure instanceof TypeError || code === "live_service_unavailable" ||
      (failure instanceof DOMException && failure.name === "TimeoutError")))
    return { title, line: "Check your connection, then try again." };
  return { title, line: "Try again in a moment." };
}

const noRoom = (failure: unknown) =>
  failure instanceof LiveUploadRejected && failure.status === LIVE_DISK_FULL;

function lossOfControl(failure: unknown) {
  return failure instanceof Error &&
    ["live_capture_changed", "live_broadcast_ended", "live_capture_expired"].includes(failure.message);
}

export interface LivePreviewOptions {
  readonly facingMode?: "user" | "environment";
  readonly audio?: boolean;
}
export interface LiveBroadcastPorts {
  /** The time at the site, which also says when a live started. Undefined
   * while it is not known. */
  readonly now?: () => number | undefined;
  readonly openPreview: (options?: LivePreviewOptions) => Promise<MediaStream | null>;
  readonly createSetup: (input: { requestId: string; title: string }) => Promise<LiveSetupView>;
  readonly active?: () => Promise<ActiveLiveHost | null>;
  readonly resume?: (active: ActiveLiveHost) => Promise<LiveBroadcastView>;
  readonly goLive: (id: string) => Promise<LiveGoLiveResponse>;
  readonly readBroadcast: (id: string) => Promise<LiveBroadcastView>;
  readonly heartbeat?: (id: string, failed: boolean, micOff?: boolean) => Promise<void>;
  readonly endBroadcast: (id: string) => Promise<LiveBroadcastView>;
  readonly uploadFile: (id: string, path: string, body: ArrayBuffer, metadata?: LiveUploadMetadata) => Promise<void>;
  /** No camera access for an invitation check. Use the actual tracks at start. */
  readonly checkCapture?: (stream?: MediaStream) => Promise<void>;
  readonly startCapture: (input: {
    stream: MediaStream;
    singleRendition?: boolean;
    upload: (path: string, body: ArrayBuffer, metadata?: LiveUploadMetadata) => Promise<void>;
  }) => Promise<LiveCaptureSession>;
}

type StopMonitor = (reason?: "interrupted") => void;

export interface LiveBroadcastFlowProps {
  readonly ports: LiveBroadcastPorts;
  readonly onClose: () => void;
  readonly onSignIn?: () => void;
  readonly sessionExpiresAt?: number;
  readonly sessionExpiresMono?: number;
  /** An interruption pauses monitoring. End or leaving still retires a paused room. */
  readonly onGoLive?: (broadcast: LiveBroadcastView) => void | StopMonitor;
  /** Recovered setup for the same owner/browser session. */
  readonly initialSetup?: LiveSetupView;
  /** Where the payment can be looked up, once there is one. */
  readonly paymentHref?: string;
  /** An interrupted paid host can only resume the original post. */
  readonly resumeHost?: ActiveLiveHost;
  /** Setup-time advisory shown before Go live, such as browser streaming support. */
  readonly setupNotice?: string;
  /** The title typed so far, which outlives a look at another kind of post. */
  readonly typedTitle?: { readonly read: () => string; readonly keep: (title: string) => void };
  /** The chat of this live, shown from its start until its end. */
  readonly chat?: LiveChat;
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

/** How long the live runs, from its start at the site. A resume or another
 * device shows the same, and a lost connection does not stop it. Without the
 * site's time there is none, rather than a wrong one. */
function LiveClock(props: { readonly now: () => number | undefined; readonly startedAtMs: number; readonly label: string }) {
  const [at, setAt] = createSignal(untrack(() => props.now()));
  const timer = setInterval(() => setAt(props.now()), 500);
  onCleanup(() => clearInterval(timer));
  return (
    <div role="timer" class="inline-flex h-8 items-center gap-2 rounded-full bg-black/70 px-3 text-[15px] font-semibold leading-5 text-white">
      <span aria-hidden="true" class="size-2 rounded-full bg-destructive" />
      <span class={at() === undefined ? "" : "sr-only"}>{props.label} </span>
      <Show when={at() !== undefined}>
        <span class="tabular-nums" dir="ltr">{clock((at()! - props.startedAtMs) / 1000)}</span>
      </Show>
    </div>
  );
}

/** Production host live surface: the title, then the camera, live, and ended.
 * A paid setup has its title, and LiveBroadcastMount its storage, before this. Controls float over the full-screen camera on
 * phones. A computer has the frame of New post, the same before and during. */
export function LiveBroadcastFlow(props: LiveBroadcastFlowProps) {
  // Both host mounts can supply a getter. One flow must keep one capture identity.
  const ports = props.ports;
  const phone = createPhoneLayout();
  const locale = liveStatusLocale(), words = liveHostCatalog(locale);
  /** A paid setup, or the paid live that this page goes back to. */
  const paid = () => !!(props.initialSetup || props.resumeHost);
  const [stream, setStream] = createSignal<MediaStream | null>(null);
  const [facingMode, setFacingMode] = createSignal<"user" | "environment">("user");
  const [title, setTitle] = createSignal(untrack(() => props.initialSetup?.title ?? props.typedTitle?.read() ?? ""));
  const [setup, setSetup] = createSignal<LiveSetupView | null>(props.initialSetup ?? null);
  const [host, setHost] = createSignal<HostPhase>({ phase: "preview" });
  const [chatView, setChatView] = createSignal(createLiveChatView());
  let chatPostId: string | undefined;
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
  function leaveCamera(ending: LiveEndingText & { readonly onAction?: () => void }) {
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
  const [micOn, setMicOn] = createSignal(true);
  /** The picture goes on, so this is one line over it until it is closed or
   * the next try. */
  const [switchFailure, switchFailed] = createSignal<"camera" | "microphone" | null>(null);
  const clearSwitchFailure = () => void switchFailed(null);
  const switchMicrophone = () => {
    clearSwitchFailure();
    const current = stream();
    if (current && !current.getAudioTracks().some((track) => track.readyState !== "ended")) return void switchFailed("microphone");
    setMicOn(!micOn());
  };
  /** From the first failed heartbeat until one succeeds. */
  const [reconnecting, setReconnecting] = createSignal(false);
  let video: HTMLVideoElement | undefined;
  let disposed = false;
  const [previous, setPrevious] = createSignal<ActiveLiveHost | null>(props.resumeHost ?? null);
  const [titled, setTitled] = createSignal(!!props.initialSetup);
  /** The title comes first. A live to go back to has one already. */
  const naming = createMemo(() => !titled() && !previous());
  /** Until the first answer there may be a live to go back to. */
  const [asked, setAsked] = createSignal(!ports.active || !ports.resume);
  /** Another page has the live. Until this is sure, it may be one that was
   * just closed or reloaded, and Resume opens in a moment. */
  const [elsewhere, setElsewhere] = createSignal(false);
  let elsewhereTimer: ReturnType<typeof setTimeout> | undefined;
  const settleHost = (current: ActiveLiveHost | null, before: ActiveLiveHost | null) => {
    if (!current || current.interrupted) {
      clearTimeout(elsewhereTimer);
      elsewhereTimer = undefined;
      setElsewhere(false);
    } else if (before?.id === current.id && before.revision && before.revision !== current.revision) setElsewhere(true);
    else elsewhereTimer ??= setTimeout(() => setElsewhere(true), UNSURE_MS);
  };
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshVersion = 0;
  /** The live of this page that Resume was pressed for. Its setup is used up. */
  let resuming: ActiveLiveHost | undefined;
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
    setAsked(true);
    const only = resuming ?? props.resumeHost;
    if (only && current !== undefined && current?.id !== only.id) {
      setPrevious({ ...only, interrupted: false });
      setError("This live can’t be resumed. Close the camera.");
      return;
    }
    if (current !== undefined) {
      settleHost(current, previous());
      setPrevious(current);
      // A start that failed beside another live says nothing about this one.
      setStall(stopped => stopped?.retry === "start" && !sameHost(stopped.host, current) ? null : stopped);
    }
    if (current !== null) refreshTimer = setTimeout(refreshActive, 2_000);
  };
  void refreshActive();
  let stopPulses: StopMonitor | undefined;
  let endRequest: Promise<LiveBroadcastView> | undefined;
  let updateMonitoredTracks: ((media: MediaStream) => void) | undefined;
  let reportCameraLoss: (() => void) | undefined;
  const switchingVideoTracks = new Set<MediaStreamTrack>();
  const monitor = (started: LiveBroadcastView, session: LiveCaptureSession, initialMedia: MediaStream) => {
    const { id } = started;
    // An unpublished post can keep returning 404 even after the host confirms End.
    const stopChat = props.onGoLive?.(started);
    let stopped = false, pending = false;
    const heartbeat = ports.heartbeat;
    const watchedTracks = new Set<MediaStreamTrack>();
    const pulse = async () => {
      if (stopped || pending || !heartbeat) return;
      pending = true;
      try {
        await heartbeat(id, false, !micOn());
        if (!stopped) setReconnecting(false);
      } catch (error) {
        // A heartbeat can see our committed End before its HTTP reply arrives.
        // Let that reply finish first. Capture replacement and expiry still
        // revoke immediately, even while End is pending.
        if (endRequest && error instanceof Error && error.message === "live_broadcast_ended")
          await endRequest.catch(() => undefined);
        // A transient connection failure gets another tick inside the resume window.
        if (stopped) return;
        const code = errorCode(error);
        // An End live whose answer was lost, or is still to come.
        if (code === "live_broadcast_ended" && phase() !== "broadcasting") await over(code, session);
        else if (lossOfControl(error)) lostCamera(code);
        else setReconnecting(true);
      } finally {
        pending = false;
      }
    };
    const timer = heartbeat ? setInterval(() => void pulse(), 3_000) : undefined;
    const reportFailure = (failure?: unknown) => {
      if (stopped || disposed || phase() === "ending") return;
      const device = [...watchedTracks].find(track => track.readyState === "ended")?.kind;
      const ending = liveStopped(words, !device ? "upload" : device === "audio" ? "microphone" : "camera");
      const full = !device && noRoom(failure);
      stop("interrupted");
      if (full) leaveCamera(serverFull);
      else setHost(state => state.phase === "broadcasting" ? { ...state, phase: "interrupted", incomplete: true, ending, cause: device ? "device" : "upload" } : state);
      if (device && unacknowledged.size === 0) setConfirmEnd(false);
      setError("");
      cameraOff();
      if (heartbeat) void untilOver(() => heartbeat(id, true), session);
      if (!device && !full) void askResumable(session);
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
    const stop: StopMonitor = reason => {
      // End can follow an interruption after the heartbeat has already stopped.
      if (typeof stopChat === "function") stopChat(reason);
      if (stopped) return;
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
      else reportFailure(failure);
    });
    if ([...watchedTracks].some(track => track.readyState === "ended")) reportFailure();
    else void pulse();
  };
  /** The page without its picture, before End live has an answer. */
  const waiting = (session: LiveCaptureSession) => {
    const state = host();
    return !disposed && capture() === session && state.phase === "interrupted" ? state : undefined;
  };
  /** Shows how a live ended that was waiting for that. False while it is not known. */
  const over = async (code: string | undefined, session: LiveCaptureSession) => {
    const stopped = waiting(session);
    if (!stopped) return false;
    const byItself = () => {
      leaveCamera({ title: words.ended, action: words.done, locale,
        line: stopped.cause === "end" ? words.endedItself : stopped.ending.line });
      return true;
    };
    if (code === "live_capture_changed") {
      lostCamera(code);
      return true;
    }
    // Its time is up. An End live whose answer was lost may still be what ended it.
    if (code === "live_capture_expired" && stopped.cause !== "end") return byItself();
    const read = await ports.readBroadcast(stopped.broadcast.id).catch(() => undefined);
    if (!waiting(session)) return false;
    if (read?.endReason === "grace_expired") return byItself();
    const known = read?.state === "ended" ? read : undefined;
    if (!known && code === "live_capture_expired") return false;
    stopPulses?.();
    setConfirmEnd(false);
    setHost({ phase: "ended", broadcast: known ?? { ...stopped.broadcast, state: "ended" }, incomplete: stopped.incomplete,
      replay: known ? replayOf(known, session.uploadedPaths()) : "unknown" });
    void session.cancel().catch(() => undefined);
    return true;
  };
  /** The server ends a stopped live by itself, or another page resumes it. A
   * repeated word that this camera failed changes nothing there, and its answer
   * tells, so that no question about it stays open. */
  const untilOver = async (tell: () => Promise<void>, session: LiveCaptureSession) => {
    let failures = 0;
    let askNow: (() => void) | undefined;
    const back = (event: Event) => {
      if (event.type === "visibilitychange" && document.visibilityState === "hidden") return;
      failures = 0;
      askNow?.();
    };
    const listening = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    stopAsking?.();
    stopAsking = () => { listening.abort(); clearTimeout(timer); };
    window.addEventListener("online", back, { signal: listening.signal });
    document.addEventListener("visibilitychange", back, { signal: listening.signal });
    for (let first = true; first || (!disposed && capture() === session); first = false) {
      try {
        // End live gets its own answer.
        if (first || waiting(session)) {
          await tell();
          failures = 0;
        }
      } catch (failure) {
        if (lossOfControl(failure) && await over(errorCode(failure), session)) break;
        failures++;
      }
      // Slower and slower while there is no answer, up to every 30 seconds, but
      // at once when the tab or the connection comes back.
      const pause = Math.min(3_000 * 2 ** Math.max(0, failures - 1), 30_000);
      await new Promise<void>(resolve => { askNow = resolve; timer = setTimeout(resolve, pause); });
      askNow = undefined;
      clearTimeout(timer);
    }
    listening.abort();
  };
  let stopAsking: (() => void) | undefined;
  // One request id per flow, so a retried Go live reuses the same setup.
  const setupRequestId = requestId();

  let previews = 0;
  const openPreview = async () => {
    const mine = ++previews;
    const unwanted = () => disposed || mine !== previews;
    // With no camera access the port throws at once, while setup is still being
    // drawn and state may not be written. Ask a moment later.
    await Promise.resolve();
    if (unwanted()) return;
    try {
      const opened = await ports.openPreview({ facingMode: "user" });
      if (unwanted()) {
        opened?.getTracks().forEach((track) => track.stop());
        return;
      }
      setFacingMode("user");
      setStream(opened);
    } catch (failure) {
      if (!unwanted()) setStall(cameraStall(words, locale, failure));
    }
  };
  const sessionExpiring = () => {
    if (!props.onSignIn || !asked() || previous() || broadcast()) return false;
    if (props.sessionExpiresMono !== undefined)
      return props.sessionExpiresMono - performance.now() < LIVE_MIN_SESSION_MS;
    return props.sessionExpiresAt !== undefined &&
      props.sessionExpiresAt - (ports.now?.() ?? Date.now()) < LIVE_MIN_SESSION_MS;
  };
  // Memoize so `setAsked(true)` or `broadcast()` updating without changing the
  // boolean wait state does not re-run `openPreview()` under Solid 2's
  // non-deduplicating `createEffect`.
  const waitCamera = createMemo(() => naming() || sessionExpiring());
  createEffect(waitCamera, (wait) => {
    if (!wait) return void openPreview();
    // Also when a live that could be resumed has ended meanwhile.
    previews++;
    cameraOff();
  });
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
      return () => {
        lock.release();
      };
    },
  );
  // Leaving would cut the live, so every way out asks "End live?" as that
  // button does. While it ends there is nothing to ask, and the page stays.
  createEffect(
    () => broadcast()?.state === "live" && phase() !== "blocked",
    (live) => live ? holdLive(() => askToEnd(), asksFirst) : undefined,
  );
  /** Only a live that viewers could already see can be resumed. */
  const sayStillOpen = async (id: string) => {
    const [read, active] = await Promise.all([
      ports.readBroadcast(id).catch(() => undefined), ports.active?.().catch(() => undefined),
    ]);
    if (read?.state === "ended") return;
    const resumable = active?.id === id;
    toast.warning(read || resumable ? words.stillOpen : words.maybeOpen,
      { description: resumable ? words.resumeSoon : words.endsAlone, duration: 10_000 });
  };
  // The tab asks for as long as the server has the live open, also while it ends.
  createEffect(
    () => broadcast()?.state === "live" && phase() !== "blocked",
    (open) => open ? holdTab() : undefined,
  );
  onCleanup(() => {
    // Resume is the way on from a stopped camera, so leaving is free, but it
    // does not end the live. State may not be written here.
    const left = untrack(() => phase() === "blocked" ? undefined : broadcast());
    if (left?.state === "live") void sayStillOpen(left.id);
    disposed = true;
    stopAsking?.();
    clearTimeout(elsewhereTimer);
    stopRefreshing();
    stopPulses?.();
    void capture()?.cancel().catch(() => undefined);
    stream()?.getTracks().forEach((track) => track.stop());
  });

  const postHref = (current: LiveBroadcastView) => current.postPath;
  const askToEnd = (trigger?: HTMLButtonElement) => {
    if (busy()) return;
    closeTrigger = trigger;
    setConfirmEnd(true);
  };
  const close = (trigger: HTMLButtonElement) => {
    if (busy()) return;
    if (broadcast()?.state === "live" && phase() !== "blocked" && asksFirst()) return askToEnd(trigger);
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
    let refusal: unknown;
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
      } catch (failure) {
        refusal = failure;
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
    clearSwitchFailure();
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
        switchFailed("camera");
        return;
      }
      const restored = await openCamera(previousFacing);
      if (restored === "aborted") return;
      if (restored) {
        const result = await installCamera(restored, previousFacing);
        if (result === "aborted") return;
        if (result === "installed") {
          switchFailed("camera");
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
        setStall(cameraStall(words, locale, refusal));
      }
    } finally {
      for (const track of previousVideoTracks) switchingVideoTracks.delete(track);
      setFlipping(false);
    }
  };
  // Capture serializes PUTs to each path. A rejected or outstanding PUT
  // stays here until this same session acknowledges it on a later End.
  const unacknowledged = new Set<string>();
  const cause = () => {
    const state = host();
    return state.phase === "interrupted" ? state.cause : undefined;
  };
  // After a camera or microphone stopped the way back is Resume, so the host is
  // free to leave. Files that wait for End live, or an end that was chosen, are not dropped.
  const asksFirst = () => cause() !== "device" || unacknowledged.size > 0;
  /** A slow server may still work on files and pulses that the page before this
   * one had sent. They delay Resume, and a late pulse moves the live on by a
   * revision. Neither is another page, so ask again with what is true now. */
  const resumeLive = async (stopped: ActiveLiveHost, resume: NonNullable<LiveBroadcastPorts["resume"]>) => {
    let current = stopped;
    for (let tries = 0;;) {
      try {
        return await resume(current);
      } catch (failure) {
        const code = errorCode(failure) ?? "", unsettled = UNSETTLED.has(code);
        if (!ports.active || (!unsettled && code !== "live_capture_changed")) throw failure;
        // One late pulse moves the revision once, and then the live falls silent
        // again. Another page keeps moving it.
        let { revision } = current, moves = 0;
        for (let wait = unsettled;; wait = true) {
          if (disposed || tries++ >= RESUME_TRIES) throw failure;
          if (wait) await new Promise(resolve => setTimeout(resolve, 1_000));
          const found = await ports.active().catch(() => undefined);
          if (disposed) throw failure;
          if (found === null) throw new Error("live_capture_expired");
          if (!found) continue;
          if (found.id !== current.id) throw failure;
          if (found.revision !== revision) { revision = found.revision; moves++; }
          if (moves > 1 || (!unsettled && !moves && found.interrupted)) throw failure;
          if (!found.interrupted) continue;
          current = found;
          break;
        }
      }
    }
  };
  const goLive = async () => {
    const currentStream = stream();
    const prior = previous();
    if (phase() !== "preview" || flipping() || (prior ? !prior.interrupted : !title().trim())) return;
    if (!currentStream) {
      setStall(cameraOffStall(words, locale));
      return;
    }
    stopRefreshing();
    setHost({ phase: "starting" });
    setError("");
    clearSwitchFailure();
    let resumed = false;
    try {
      try {
        if (ports.checkCapture) await ports.checkCapture(currentStream);
      } catch (failure) {
        if (disposed) return;
        const reason = failure instanceof Error ? failure.message : "";
        if (reason === "live_recorder_load_failed") {
          leaveCamera({
            title: words.noRecorder, locale,
            line: words.reloadPage + (paid() ? ` ${words.payOnce}` : ""),
          });
          return;
        }
        if (reason === "live_capture_capability_unavailable") {
          leaveCamera({
            title: words.cannotStream, locale,
            line: paid() ? words.otherDevicePaid : words.otherDevice,
          });
          return;
        }
        setHost({ phase: "preview" });
        if (reason === "live_capture_requires_camera_and_microphone") setStall(cameraOffStall(words, locale));
        else stallStart(prior, { title: "Couldn’t go live", tone: "failed", line: "Check your connection, then try again." });
        void refreshActive();
        return;
      }
      if (disposed) return;
      let started: LiveBroadcastView;
      if (prior && ports.resume) {
        started = await resumeLive(prior, ports.resume);
        resumed = true;
      } else {
        const current = setup() ?? await ports.createSetup({ requestId: setupRequestId, title: title().trim() });
        if (disposed) return;
        setSetup(current);
        const response = await ports.goLive(current.id);
        if (disposed) return;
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
          stallStart(prior, { title: "Couldn’t go live", tone: "failed", line: "Try again on this page." });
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
      // Resume keeps the draft. A new post needs new signals so even a late
      // Send can only update the old field.
      if (chatPostId && chatPostId !== started.postId) setChatView(createLiveChatView());
      chatPostId = started.postId;
      setHost({ phase: "broadcasting", broadcast: started, session, incomplete: false });
      monitor(started, session, currentStream);
    } catch (failure) {
      if (disposed) return;
      const code = errorCode(failure);
      if (!prior && code === "session_required") {
        await recheckSessionOn401();
        if (disposed) return;
      }
      if (!prior && (code === "live_session_expiring" || code === "session_required") && props.onSignIn) {
        leaveCamera({
          title: "Sign in again",
          line: code === "live_session_expiring" ? "Your sign-in ends soon. Sign in again before going live." : "Sign in again before going live.",
          action: "Sign in",
          onAction: props.onSignIn,
        });
        return;
      }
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
          ? resumeRefused(failure, resumed)
          : failure instanceof LiveDiskFull
          ? noRoomToStart(liveStatusLocale(), failure, ports.now?.())
          : { title: "Couldn’t go live", tone: "failed",
              line: props.initialSetup ? "Try again in a moment. Don’t pay again." : "Try again in a moment." });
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
  /** The live that the server itself last named as one to resume. */
  const [resumable, setResumable] = createSignal<string>();
  /** A playlist that was taken is not yet one that viewers can see, and only
   * then can the live be resumed. So the server says it, for as long as this page waits. */
  const askResumable = async (session: LiveCaptureSession) => {
    if (!ports.active || !ports.resume) return;
    setResumable(undefined);
    do {
      // Without an answer the last one still holds.
      const active = await ports.active().catch(() => undefined);
      if (!waiting(session)) return;
      if (active !== undefined) setResumable(active?.id);
      await new Promise(resolve => setTimeout(resolve, 2_000));
    } while (waiting(session));
  };
  const mayResume = () => cause() === "upload" && !!broadcast() && resumable() === broadcast()?.id;
  const resumeHere = () => {
    const state = host();
    if (state.phase !== "interrupted") return;
    stopAsking?.();
    stopPulses?.("interrupted");
    unacknowledged.clear();
    void state.session.cancel().catch(() => undefined);
    // Resume opens once the server has named the revision to go on from.
    resuming = { id: state.broadcast.id, title: state.broadcast.title, revision: 0, interrupted: false };
    setPrevious(resuming);
    setEncoderStoppedAtMs(undefined);
    setStall(null);
    setError("");
    setHost({ phase: "preview" });
    stopRefreshing();
    void openPreview();
    void refreshActive();
  };
  /** Nothing was published, so the same storage can carry a new stream. */
  const startAgain = () => {
    setEncoderStoppedAtMs(undefined);
    setStall(null);
    setError("");
    clearSwitchFailure();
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
        // The recording closes at once. Only its files still need time, not the camera.
        const sent = session.stop();
        cameraOff();
        await sent;
      } catch (reason) {
        if (noRoom(reason)) {
          // Without its last files End would wait for them in vain. The server
          // ends the live from a stopped camera, with everything it has.
          void ports.heartbeat?.(current.id, true).catch(() => undefined);
          return leaveCamera(serverFull);
        }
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
      let replay = replayOf(ended, session.uploadedPaths());
      if (replay === "unknown") replay = await readReplay(ended.id);
      if (disposed) return;
      setHost({ phase: "ended", broadcast: ended, incomplete, replay });
    } catch (failure) {
      if (disposed || phase() !== "ending") return;
      if (lossOfControl(failure)) return lostCamera(errorCode(failure));
      // Keep prior source-loss state only; a later End retries unacked files and rethrows any refused/encoder failure.
      setHost({ ...state, phase: "interrupted", incomplete: state.incomplete, ending: endUnfinished(words, drainFailed), cause: "end" });
    } finally {
      endRequest = undefined;
    }
  };

  const setVideoElement = (element: HTMLVideoElement) => {
    video = element;
    element.srcObject = stream();
  };
  const warning = (message: string, role: "alert" | "status" = "alert") => (
    <div role={role} class="grid gap-2" {...liveStatusLocaleAttrs("en")} {...wordsAttrs(message)}>
      <FormNote tone="warning">{message}</FormNote>
    </div>
  );
  const setupAdvisory = () =>
    phase() === "preview" && !error() && props.setupNotice ? props.setupNotice : "";
  /** White on the picture on a phone; under it, with a border, on a computer. */
  const micButton = (mobile: boolean) => (
    <Button
      aria-label={micOn() ? words.micOff : words.micOn}
      class={`relative p-0 ${mobile ? "size-14 rounded-full text-white hover:bg-white/10"
        : `size-12 shrink-0 ${micOn() ? "" : "text-destructive-text"}`}`}
      onClick={switchMicrophone}
      type="button"
      variant={mobile ? "ghost" : "outline"}
    >
      <IconMicrophone class={mobile ? "size-8" : "size-6"} />
      <Show when={!micOn()}>
        <span aria-hidden="true" class={`absolute w-0.5 -rotate-45 rounded-full bg-current ${mobile ? "h-9" : "h-7"}`} />
      </Show>
    </Button>
  );
  const flipButton = () => (
    <Button
      aria-label={words.flip}
      class="size-14 rounded-full p-0 text-white hover:bg-white/10"
      disabled={flipping() || busy() || !stream() || encoderStoppedAtMs() !== undefined || phase() === "ended" || phase() === "interrupted"}
      onClick={() => void flipCamera()}
      type="button"
      variant="ghost"
    >
      <IconArrowsClockwise class="size-8" />
    </Button>
  );
  const chatWords = liveChatWords(locale);
  const keyboard = createKeyboardCover();
  const chatting = () => phase() === "broadcasting" ? props.chat : undefined;
  // Each mounted field captures one view for the lifetime of its sends.
  const chat = createMemo(() => {
    const client = chatting(), view = chatView();
    return client && view.open() ? { client, view } : undefined;
  });
  const chatButton = (mobile: boolean) => (
    <Show when={chatting()}>
      <LiveChatToggle
        class={mobile ? "size-14 rounded-full text-white hover:bg-white/10" : "size-12 shrink-0"}
        iconClass={mobile ? "size-8" : "size-6"}
        strokeClass={mobile ? "h-9" : "h-7"}
        variant={mobile ? "ghost" : "outline"}
        view={chatView()}
        words={chatWords}
      />
    </Show>
  );
  const actionClass = (mobile: boolean) => mobile ? "h-12 w-full rounded-xl" : "min-w-[120px]";
  const goLiveAction = (mobile: boolean) => (
    <Button
      class={actionClass(mobile)}
      disabled={busy() || flipping() || !stream() || (!!previous() && !previous()?.interrupted)}
      loading={busy()}
      onClick={() => void goLive()}
      size="lg"
      type="button"
    >
      {previous() ? words.resume : words.goLive}
    </Button>
  );
  /** It takes the place of Go live, and the focus that went with it. */
  const endLiveAction = (shape: string) => (
    <Button
      ref={(button: HTMLElement) => queueMicrotask(() => {
        if (button.isConnected && document.activeElement === document.body) button.focus({ preventScroll: true });
      })}
      class={shape}
      onClick={(event) => askToEnd(event.currentTarget)}
      size="lg"
      type="button"
      variant="destructive"
    >
      {words.endLive}
    </Button>
  );
  const name = () => broadcast()?.title ?? previous()?.title ?? title();
  /** For a live to go back to, how it stands. */
  const standing = () => (
    <Show when={!broadcast() && previous()}>
      {(live) => (
        <p role="status">{live().interrupted ? words.stoppedHere : elsewhere() ? words.elsewhere : words.checking}</p>
      )}
    </Show>
  );
  const switchLine = () => (
    <Show when={switchFailure()}>
      {(device) => (
        <div role="alert" class="flex items-center gap-3 rounded-xl border border-destructive/25 bg-card py-1.5 pe-1.5 ps-4 text-card-foreground">
          <span aria-hidden="true" class="size-2 shrink-0 rounded-full bg-destructive" />
          <p class="min-w-0 flex-1 text-base font-semibold">
            {device() === "camera" ? words.noCameraSwitch : words.noMicrophoneSwitch}
          </p>
          <Button aria-label={words.close} class="size-11 shrink-0 rounded-full p-0" onClick={clearSwitchFailure} type="button" variant="ghost">
            <IconX class="size-4" />
          </Button>
        </div>
      )}
    </Show>
  );
  const runningTime = () => (
    <Show when={broadcast()}>
      {(live) => <LiveClock label={words.surface} now={ports.now ?? (() => undefined)} startedAtMs={live().startedAtMs} />}
    </Show>
  );
  const reconnectingMark = () => (
    <div class="pointer-events-none absolute inset-0 z-10 grid place-items-center">
      <Show when={phase() === "broadcasting" && reconnecting()}>
        <div role="status" class="inline-flex items-center h-11 gap-2.5 rounded-full bg-black/70 px-4 text-[15px] font-semibold leading-5 text-white">
          <Spinner class="size-5" decorative />
          {words.reconnecting}
        </div>
      </Show>
    </div>
  );
  /** A screen reader hears that the live is on. */
  const liveStatus = () => (
    <Show when={phase() === "broadcasting"}>
      <p class="sr-only" data-live-broadcasting role="status">{reconnecting() ? "" : words.youAreLive}</p>
    </Show>
  );

  const mobileSurface = () => (
    <section
      {...liveStatusLocaleAttrs(locale)}
      aria-label={words.surface}
      class="live-broadcast-surface relative h-dvh w-full overflow-hidden bg-black text-white"
      data-live-broadcast
      data-live-phase={phase()}
    >
      <div class="absolute inset-0 bg-neutral-900" aria-hidden="true" />
      <video autoplay class="absolute inset-0 h-full w-full object-cover" muted playsinline ref={setVideoElement} />
      <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-black/20" aria-hidden="true" />
      <Show when={chat()}>
        <div class={`pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 to-transparent ${chatView().writing() ? "h-[90%]" : "h-[66%]"}`} aria-hidden="true" />
      </Show>
      {/* Over the chat, and only its buttons take a touch. */}
      <header class={`absolute inset-x-0 top-0 ${chat() ? "pointer-events-none z-30 *:pointer-events-auto" : "z-20"} flex items-start justify-between pe-1 ps-4 pt-[calc(env(safe-area-inset-top)+0.5rem)]`}>
        <Show when={broadcast()} fallback={
          <Button aria-label={words.closeSetup} class="mt-1.5 size-11 rounded-full p-0 text-white hover:bg-white/10"
            disabled={busy()} onClick={(event) => close(event.currentTarget)} type="button" variant="ghost">
            <IconX class="size-[22px]" />
          </Button>
        }>
          {/* The bottom is the best place on a phone, and not for ending. */}
          <div class="flex items-center gap-3 pt-1.5">
            {runningTime()}
            {endLiveAction("h-11 rounded-full px-4")}
          </div>
        </Show>
        {/* In a low window a column would reach under the keyboard of a host who types. */}
        <div class={`flex flex-col items-center gap-2 ${props.chat ? "[@media(max-height:500px)_and_(min-width:480px)]:flex-row" : ""}`}>
          {flipButton()}
          {micButton(true)}
          {chatButton(true)}
        </div>
      </header>
      {reconnectingMark()}
      <Show when={error() || setupAdvisory()}>
        <div class={`absolute inset-x-4 z-20 ${chatting() ? "top-[calc(env(safe-area-inset-top)+12.5rem)]" : "top-[calc(env(safe-area-inset-top)+8.5rem)]"} grid gap-2 rounded-xl bg-background px-4 py-3`}>
          <Show when={setupAdvisory()}>{(message) => warning(message(), "status")}</Show>
          <Show when={error()}>{(message) => warning(message())}</Show>
        </div>
      </Show>
      {liveStatus()}
      {/* The messages give way to the row at the top and leave the buttons their
          side. In a low and narrow window the field, over a keyboard, does so too. */}
      <div
        class={`absolute inset-x-0 bottom-0 z-20 gap-4 px-4 ${chat()
          ? "flex max-h-[calc(100%-env(safe-area-inset-top,0px)-4rem)] flex-col justify-end [@media(max-height:500px)_and_(max-width:479px)]:me-16"
          : "grid pb-[calc(env(safe-area-inset-bottom)+2rem)]"}`}
        style={chat() ? { "padding-bottom": keyboard() ? `${keyboard() + 12}px` : "calc(env(safe-area-inset-bottom, 0px) + 1.25rem)" } : {}}
      >
        {switchLine()}
        <Show when={chat()} keyed>
          {({ client, view }) => (
            <div class="flex min-h-0 min-w-0 flex-col justify-end gap-4" data-live-chat>
              <LiveChatMessages chat={client} picture view={view} words={chatWords}
                class="me-16 max-h-[min(16.5rem,35dvh)] *:pt-6 [mask-image:linear-gradient(transparent,black_1.5rem)] [@media(max-height:500px)]:me-0" />
              <Show when={!client.paused?.()} fallback={
                <p class="rounded-full bg-black/60 px-3 py-1.5 text-sm font-medium text-white/90">{chatWords.paused}</p>
              }>
                <LiveChatField chat={client} picture view={view} words={chatWords} />
              </Show>
            </div>
          )}
        </Show>
        <Show when={!broadcast()}>
          <div class="grid gap-4">
            <div class="grid gap-1">
              <h2 class="break-words text-xl font-semibold leading-7">{name()}</h2>
              {standing()}
            </div>
            {goLiveAction(true)}
          </div>
        </Show>
      </div>
    </section>
  );

  /** Everything but the picture keeps its height. In a low window the picture
   * gives way, at its own shape, so that the buttons stay on screen. */
  const desktopSurface = () => (
    // The camera's video stays the same element when the chat comes or goes.
    <div class={chat() ? "@container w-full" : "contents"}>
      <div class={chat() ? "mx-auto flex max-w-[982px] flex-col items-center gap-6 @3xl:flex-row @3xl:items-start" : "contents"}>
        <section
          {...liveStatusLocaleAttrs(locale)}
          aria-label={words.surface}
          class={`live-broadcast-surface mx-auto flex max-h-[calc(100dvh-4rem)] w-full flex-col gap-8 ${chat() ? "max-w-[640px] @3xl:min-w-0 @3xl:flex-1" : "max-w-[760px]"}`}
          data-live-broadcast
          data-live-stage
          data-live-phase={phase()}
        >
          <div class="grid shrink-0 gap-1">
            <h1 class="break-words text-3xl font-semibold leading-9 tracking-[-0.025em]">{name()}</h1>
            {standing()}
          </div>
          <Show when={error() || setupAdvisory()}>
            <div class="grid shrink-0 gap-2">
              <Show when={setupAdvisory()}>{(message) => warning(message(), "status")}</Show>
              <Show when={error()}>{(message) => warning(message())}</Show>
            </div>
          </Show>
          {liveStatus()}
          <div class="grid aspect-video min-h-32 w-full shrink place-items-center [container-type:size]">
            <div class="relative aspect-video w-[min(100cqw,calc(100cqh*16/9))] overflow-hidden rounded-xl bg-neutral-900">
              <video autoplay class="absolute inset-0 h-full w-full object-cover" muted playsinline ref={setVideoElement} />
              <div class="absolute start-4 top-4">{runningTime()}</div>
              {reconnectingMark()}
              <div class="absolute inset-x-4 bottom-4 z-20">{switchLine()}</div>
            </div>
          </div>
          <div class="flex shrink-0 items-center justify-between gap-3 border-t border-border-soft pt-5">
            <div class="flex gap-3">
              {micButton(false)}
              {chatButton(false)}
            </div>
            <Show when={broadcast()} fallback={
              <div class="flex gap-3">
                <Button disabled={busy()} onClick={(event) => close(event.currentTarget)} size="lg" type="button" variant="outline">{words.cancel}</Button>
                {goLiveAction(false)}
              </div>
            }>
              {endLiveAction(actionClass(false))}
            </Show>
          </div>
        </section>
        <Show when={chat()} keyed>
          {({ client, view }) => (
            <div class="contents" {...liveStatusLocaleAttrs(locale)}>
              <LiveChatPanel chat={client} view={view} words={chatWords}
                paused={client.paused?.()} pausedLabel={chatWords.paused}
                class="h-[420px] w-full max-w-[640px] @3xl:h-[calc(100dvh-4rem)] @3xl:w-[318px]" />
            </div>
          )}
        </Show>
      </div>
    </div>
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
    if (state.phase === "blocked") return state.ending;
    return sessionExpiring()
      ? { title: "Sign in again", line: "Your sign-in ends soon. Sign in again before going live.", action: "Sign in", onAction: props.onSignIn }
      : false;
  };
  const interrupted = () => {
    const state = host();
    return state.phase === "interrupted" && state.ending;
  };
  return (
    <>
      <Switch fallback={
        <Show when={phone()} fallback={desktopSurface()}>{mobileSurface()}</Show>
      }>
        <Match when={blocked()}>
          {(ending) => (
            <LiveEnding {...ending()} action={ending().action ?? (ending().locale ? words.close : "Close")} onAction={ending().onAction ?? props.onClose}
              onClose={props.onClose} phase={phase()} phone={phone()}
              other={props.paymentHref ? { action: ending().locale ? words.viewPayment : "View payment", href: props.paymentHref } : undefined} />
          )}
        </Match>
        <Match when={interrupted()}>
          {(ending) => (
            <div data-live-broadcasting class="w-full">
              {/* This page can replace the camera under a finger that was on its
                  End live, so only an end that was chosen before is not asked again. */}
              <LiveEnding {...ending()} line={ending().line + (mayResume() ? ` ${words.resumeSoon}` : "")}
                action={mayResume() ? words.resume : words.endLive} locale={locale} onClose={close}
                onAction={() => mayResume() ? resumeHere() : cause() === "end" ? void endLive() : askToEnd()}
                other={mayResume() ? { action: words.endLive, onAction: () => askToEnd() } : undefined}
                phase={phase()} phone={phone()} />
            </div>
          )}
        </Match>
        <Match when={phase() === "ending"}>
          <LiveEnding line={words.keepOpen} locale={locale} onClose={close} phase={phase()} phone={phone()} title={words.ending} tone="wait" />
        </Match>
        <Match when={ended()}>
          {(state) => (
            <div data-live-ended class="w-full" data-capture-encoder-stopped-at-ms={encoderStoppedAtMs() === undefined ? undefined : String(encoderStoppedAtMs())}>
              <Switch>
                <Match when={state().replay === "saved"}>
                  <LiveEnding
                    action={words.viewPost}
                    href={postHref(state().broadcast)}
                    line={words.replayStays + (state().incomplete ? ` ${words.replayIncomplete}` : "")}
                    onClose={props.onClose}
                    phase={phase()}
                    phone={phone()}
                    title={words.ended}
                    locale={locale}
                    tone="done"
                  />
                </Match>
                <Match when={state().replay === "none"}>
                  <LiveEnding
                    action={props.initialSetup ? words.startAgain : words.close}
                    line={words.noReplay}
                    onAction={props.initialSetup ? startAgain : props.onClose}
                    onClose={props.onClose}
                    phase={phase()}
                    phone={phone()}
                    title={words.ended}
                    locale={locale}
                  />
                </Match>
                <Match when={state().replay === "unknown"}>
                  <LiveEnding
                    action={words.checkAgain}
                    line={words.replayUnchecked}
                    onAction={() => void checkReplay(state().broadcast.id)}
                    onClose={props.onClose}
                    phase={phase()}
                    phone={phone()}
                    title={words.ended}
                    locale={locale}
                  />
                </Match>
              </Switch>
            </div>
          )}
        </Match>
        <Match when={naming()}>
          <LiveTitle busy={busy()} error={error()} next="toCamera" notices={props.setupNotice ? [props.setupNotice] : []}
            onClose={props.onClose} onContinue={() => { setError(""); setTitled(true); }} onTitle={(text) => { setTitle(text); props.typedTitle?.keep(text); }}
            phone={phone()} title={title()} waiting={!asked()} />
        </Match>
        <Match when={stalled()}>
          {(stopped) => (
            <LiveEnding action={stopped().action ?? (stopped().locale ? words.tryAgain : "Try again")} locale={stopped().locale} line={stopped().line} onAction={tryAgain} onClose={props.onClose}
              phase={phase()} phone={phone()} title={stopped().title} tone={stopped().tone} />
          )}
        </Match>
      </Switch>
      <Modal open={confirmEnd()} onOpenChange={setConfirmEnd}>
        <ModalContent
          aria-label={words.askEnd}
          dir={liveStatusLocaleAttrs(locale).dir}
          hideCloseButton
          class="rounded-t-[var(--radius-sheet)] p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] sm:max-w-[440px] sm:rounded-[var(--radius-xl)]"
          onCloseAutoFocus={(event) => {
            if (closeTrigger?.isConnected && !closeTrigger.disabled) {
              event.preventDefault();
              closeTrigger.focus({ preventScroll: true });
            }
          }}
        >
          <div class="grid gap-5" lang={locale}>
            <ModalHeader class="max-sm:pe-0 max-sm:text-center">
              <ModalTitle>{words.askEnd}</ModalTitle>
              <ModalDescription>
                {phase() === "interrupted" && unacknowledged.size > 0 ? words.sendsRest
                  : cause() === "end" ? words.unconfirmed
                  : words.forEveryone}
              </ModalDescription>
            </ModalHeader>
            {/* Cancel comes first, so opening this never puts focus on End live. */}
            <div class="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <Button class="max-sm:w-full" size="lg" type="button" variant="outline" onClick={() => setConfirmEnd(false)}>
                {words.cancel}
              </Button>
              <Button class="max-sm:w-full sm:min-w-[120px]" size="lg" type="button" variant="destructive" disabled={busy()} onClick={() => {
                setConfirmEnd(false);
                void endLive();
              }}>
                {words.endLive}
              </Button>
            </div>
          </div>
        </ModalContent>
      </Modal>
    </>
  );
}
