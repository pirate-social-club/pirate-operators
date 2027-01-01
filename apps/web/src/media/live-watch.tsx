import { liveFetch } from "../live/member-live.ts";
import { publicService, shareLink } from "../live/member-service.ts";
import { phoneRead } from "../../../../packages/community/phone-reads.ts";
import { publicReport } from "../../../../packages/community/public-report.ts";
import Hls from "hls.js";
import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import {
  Avatar, Button, cn, createMediaQuery, IconArrowLeft, IconBroadcast, IconMicrophone, IconShareNetwork,
  Modal, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle, Spinner,
  toast, Toaster, Type,
} from "../design-system.ts";
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
} from "../live-status-locale.ts";
import {
  liveWatchStatusMessage,
  type LiveWatchStatusKey,
} from "./live-watch-locale.ts";
import type { LocaleCode } from "../locale.ts";
import { fallbackUserName } from "../shell/fallback-name.ts";
import { createProfileClient } from "../shell/profiles/client.ts";
import { shareCommunityLink } from "../shell/reference/community-more-menu.tsx";
import { ErrorState } from "../ui/error-state.tsx";
import type { PublicLiveBroadcastView } from "../../../../packages/community/live.ts";
import {
  createKeyboardCover, createLiveChatView, LiveChatField, LiveChatMessages, LiveChatPanel, LiveChatToggle, type LiveChat,
} from "./live-chat.tsx";
import { liveChatWords } from "./live-chat-locale.ts";
import { readPublicLiveBroadcast, readPublicLivePostBySlug } from "./live-client.ts";
import { clock } from "./live-clock.ts";
import { remainingFrom } from "./live-site-time.ts";
import { ReplayLine, WatchMenu, type WatchMenuRow } from "./live-watch-parts.tsx";

// The drawn icons.
const SOUND_ON =
  "M155.51,24.81a8,8,0,0,0-8.42.88L77.25,80H32A16,16,0,0,0,16,96v64a16,16,0,0,0,16,16H77.25l69.84,54.31A8,8,0,0,0,160,224V32A8,8,0,0,0,155.51,24.81ZM32,96H72v64H32ZM144,207.640,88,164.09V91.91l56-43.55Zm54-106.08a40,40,0,0,1,0,52.88,8,8,0,0,1-12-10.58,24,24,0,0,0,0-31.72,8,8,0,0,1,12-10.58ZM248,128a79.9,79.9,0,0,1-20.37,53.34,8,8,0,0,1-11.92-10.67,64,64,0,0,0,0-85.33,8,8,0,1,1,11.92-10.67A79.830,79.830,0,0,1,248,128Z";
const SOUND_OFF =
  "M155.51,24.81a8,8,0,0,0-8.42.88L77.25,80H32A16,16,0,0,0,16,96v64a16,16,0,0,0,16,16H77.25l69.84,54.31A8,8,0,0,0,160,224V32A8,8,0,0,0,155.51,24.81ZM32,96H72v64H32ZM144,207.640,88,164.09V91.91l56-43.55Zm101.66-61.3a8,8,0,0,1-11.32,11.32L216,139.31l-18.34,18.35a8,8,0,0,1-11.32-11.32L204.69,128l-18.35-18.34a8,8,0,0,1,11.32-11.32L216,116.69l18.34-18.35a8,8,0,0,1,11.32,11.32L227.31,128Z";
const PLAY =
  "M240,128a15.74,15.74,0,0,1-7.6,13.51L88.32,229.65a16,16,0,0,1-16.2.3A15.86,15.86,0,0,1,64,216.13V39.87a15.86,15.86,0,0,1,8.12-13.82,16,16,0,0,1,16.2.3L232.4,114.49A15.74,15.74,0,0,1,240,128Z";
const PAUSE =
  "M200,32H160a16,16,0,0,0-16,16V208a16,16,0,0,0,16,16h40a16,16,0,0,0,16-16V48A16,16,0,0,0,200,32Zm0,176H160V48h40ZM96,32H56A16,16,0,0,0,40,48V208a16,16,0,0,0,16,16H96a16,16,0,0,0,16-16V48A16,16,0,0,0,96,32Zm0,176H56V48H96Z";
const FULL =
  "M216,48V88a8,8,0,0,1-16,0V56H168a8,8,0,0,1,0-16h40A8,8,0,0,1,216,48ZM88,200H56V168a8,8,0,0,0-16,0v40a8,8,0,0,0,8,8H88a8,8,0,0,0,0-16Zm120-40a8,8,0,0,0-8,8v32H168a8,8,0,0,0,0,16h40a8,8,0,0,0,8-8V168A8,8,0,0,0,208,160ZM88,40H48a8,8,0,0,0-8,8V88a8,8,0,0,0,16,0V56H88a8,8,0,0,0,0-16Z";
const EXIT_FULL =
  "M152,96V48a8,8,0,0,1,16,0V88h40a8,8,0,0,1,0,16H160A8,8,0,0,1,152,96ZM96,152H48a8,8,0,0,0,0,16H88v40a8,8,0,0,0,16,0V160A8,8,0,0,0,96,152Zm112,0H160a8,8,0,0,0-8,8v48a8,8,0,0,0,16,0V168h40a8,8,0,0,0,0-16ZM96,40a8,8,0,0,0-8,8V88H48a8,8,0,0,0,0,16H96a8,8,0,0,0,8-8V48A8,8,0,0,0,96,40Z";
const Drawn = (props: { readonly d: string; readonly class: string }) => (
  <svg aria-hidden="true" class={props.class} fill="currentColor" viewBox="0 0 256 256"><path d={props.d} /></svg>
);
const pill = "pointer-events-auto inline-flex h-11 items-center gap-2.5 rounded-full bg-black/70 px-4 text-[15px] font-semibold leading-5 text-white";
const roundControl = "size-[52px] rounded-full bg-black/30 p-0 text-white hover:bg-black/40";

interface WatchMeasurements {
  readonly firstPictureMs?: number;
  readonly cameraDelayMs?: number;
  readonly stalls: number;
}

/** Signed-out public live/replay player for one community post URL. The same
 * metadata endpoint describes the live state and the post-End replay state. */
export function LiveWatchPage(props: {
  readonly postId?: string;
  readonly slug?: string;
  readonly onBack?: () => void;
  /** The same link may name a song. Until that is known it is not gone. */
  readonly song?: "reading" | "failed";
  readonly onRetry?: () => void;
  /** How the app opens one of its own pages. Without it the link itself does. */
  readonly onNavigate?: (href: string) => void;
  /** Opened inside the app: on a computer its sidebar stays beside the page. */
  readonly besideSidebar?: boolean;
  /** Shown while the live plays as it happens. A replay has none. */
  readonly chat?: LiveChat;
  /** Owner-only Live controls: hide an ended replay, or pause/reopen chat. */
  readonly ownerControls?: {
    readonly hideReplay: (postId: string) => Promise<void>;
    readonly setChatPaused: (postId: string, paused: boolean) => Promise<void>;
  };
  readonly locale?: LocaleCode;
}) {
  const locale = props.locale ?? liveStatusLocale();
  const statusAttrs = liveStatusLocaleAttrs(locale);
  const t = (key: LiveWatchStatusKey) => liveWatchStatusMessage(locale, key);
  const openedAtMs = Date.now();
  const [broadcast, setBroadcast] = createSignal<PublicLiveBroadcastView | null>(null);
  const [state, setState] = createSignal<"loading" | "ready" | "unavailable" | "gone" | "expired" | "preparing">("loading");
  const shown = () =>
    state() !== "gone" || !props.song ? state()
      : props.song === "reading" ? "loading" : "unavailable";
  const [measurements, setMeasurements] = createSignal<WatchMeasurements>({ stalls: 0 });
  const [muted, setMuted] = createSignal(true);
  const [confirmHide, setConfirmHide] = createSignal<PublicLiveBroadcastView | null>(null);
  const [hidingReplay, setHidingReplay] = createSignal(false);
  // The viewer's own connection: reads that failed in a row, and a player whose
  // requests failed after it had shown a picture. One late read is no loss, and
  // a live the host dropped says so itself.
  const [failedReads, setFailedReads] = createSignal(0);
  const [playerLost, setPlayerLost] = createSignal(false);
  const reconnecting = () => {
    const current = broadcast();
    return current !== null && (failedReads() >= 2 ||
      (playerLost() && !current.interrupted && measurements().firstPictureMs !== undefined));
  };
  const [farBack, setFarBack] = createSignal(false);
  /** The picture runs late, in either player. Only the chat asks. */
  const [late, setLate] = createSignal(false, { ownedWrite: true });
  // Only a live can be behind live: a replay stands wherever its viewer left it.
  const behindLive = () => farBack() && broadcast()?.state === "live";
  // What the page draws in place of the browser's own controls.
  const [soundChosen, setSoundChosen] = createSignal(false);
  const [paused, setPaused] = createSignal(false, { ownedWrite: true });
  const [refused, setRefused] = createSignal(false, { ownedWrite: true });
  const [finished, setFinished] = createSignal(false, { ownedWrite: true });
  const [buffering, setBuffering] = createSignal(false, { ownedWrite: true });
  const [sawLive, setSawLive] = createSignal(false);
  // This player opened on the replay, so what ends in it is the replay.
  const [openedReplay, setOpenedReplay] = createSignal(false, { ownedWrite: true });
  const [position, setPosition] = createSignal(0);
  const [duration, setDuration] = createSignal(0, { ownedWrite: true });
  const [held, setHeld] = createSignal(false, { ownedWrite: true });
  const [ratio, setRatio] = createSignal(9 / 16);
  const [pointed, setPointed] = createSignal(false);
  const [full, setFull] = createSignal(false);
  // A phone held sideways is as wide as a small computer, so this also asks for height.
  const wide = createMediaQuery("(min-width: 768px) and (min-height: 500px)");
  // Beside the picture the chat needs room for both. Without it, it lies on the picture.
  const roomy = createMediaQuery(props.besideSidebar ? "(min-width: 1080px)" : "(min-width: 840px)");
  const chatWords = liveChatWords(locale);
  const chatView = createLiveChatView();
  const keyboard = createKeyboardCover();
  let frame: HTMLDivElement | undefined;
  let bufferingTimer: ReturnType<typeof setTimeout> | undefined;
  let pointedTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeAfterHold = false;
  let seekTo = 0;
  let video: HTMLVideoElement | undefined;
  let retryButton: HTMLElement | undefined;
  let hls: Hls | undefined;
  let clearNative: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let frameCallback = 0;
  let attachAttempt = 0;
  let playbackFailures = 0;
  let nextAutoReattachAtMono = 0;
  let focusRetryOnUnavailable = false;
  let viewerPaused = false;
  let pausedAtMs = Number.NEGATIVE_INFINITY;
  let attachedPostId = "";
  let disposed = false;
  let reading = false;
  let retryRequested = false;
  const link = () => props.slug ?? props.postId;
  /** The link whose replay has run out, which is final. */
  let expiredLink: string | undefined;

  const notePlaybackFailure = (network = false) => {
    if (disposed) return;
    setPlayerLost(network);
    playbackFailures += 1;
    // Keep the first automatic reattach on the next 2 s metadata poll, then
    // back off to 10 s and 30 s until a picture arrives or Try again runs.
    const delayMs =
      playbackFailures === 1 ? 0 : playbackFailures === 2 ? 10_000 : 30_000;
    nextAutoReattachAtMono = delayMs > 0 ? performance.now() + delayMs : 0;
    setState("unavailable");
  };

  const read: typeof fetch = (path, init) => liveFetch(String(path), init);
  const readCurrent = () => props.slug
    ? readPublicLivePostBySlug(props.slug, read)
    : readPublicLiveBroadcast(props.postId!, read);

  const readBroadcast = async (explicit = false) => {
    if (reading) {
      if (explicit) retryRequested = true;
      return;
    }
    reading = true;
    const asked = link();
    try {
      const current = await readCurrent();
      if (disposed) return;
      retryRequested = false;
      setFailedReads(0);
      const previousPostId = broadcast()?.postId;
      if (previousPostId && previousPostId !== current.postId) {
        playbackFailures = 0;
        nextAutoReattachAtMono = 0;
        attachAttempt = 0;
        focusRetryOnUnavailable = false;
        viewerPaused = false;
        setPlayerLost(false);
        setSawLive(false);
      }
      if (current.state === "live") setSawLive(true);
      setBroadcast(current);
      const replayLeft = current.state === "ended"
        ? remainingFrom(current, current.replayRemainingMs, current.replayUntilMs)
        : undefined;
      const nextState =
        current.state === "ended" && replayLeft !== undefined && replayLeft <= 0
          ? "expired"
          : current.replayPending ? "preparing" : "ready";
      expiredLink = nextState === "expired" ? asked : undefined;
      if (
        nextState === "ready" &&
        !explicit &&
        state() === "unavailable" &&
        performance.now() < nextAutoReattachAtMono
      ) {
        return;
      }
      if (nextState === "expired" || nextState === "preparing") {
        focusRetryOnUnavailable = false;
      }
      setState(nextState);
    } catch (error) {
      if (disposed) return;
      // Reads go on: a live that is still being set up answers this as well.
      if (error instanceof Error && error.message === "live_broadcast_not_found") setState("gone");
      else {
        setFailedReads((count) => explicit ? 2 : count + 1);
        if (explicit) setState("unavailable");
      }
    } finally {
      reading = false;
      if (retryRequested && !disposed) {
        retryRequested = false;
        void readBroadcast(true);
      }
    }
  };
  const retry = () => {
    if (disposed) return;
    attachAttempt = 0;
    playbackFailures = 0;
    nextAutoReattachAtMono = 0;
    focusRetryOnUnavailable = true;
    viewerPaused = false;
    setState("loading");
    props.onRetry?.();
    void readBroadcast(true);
  };
  const [host, setHost] = createSignal<{ readonly name: string; readonly avatar?: string; readonly profile?: string } | null>(null, { ownedWrite: true });
  const authorId = createMemo(() => broadcast()?.authorId);
  createEffect(authorId, (author) => {
    setHost(null);
    if (!author) return;
    const read = new AbortController();
    const show = (profile?: {
      readonly authorId: string;
      readonly displayName?: string | null;
      readonly avatarRef?: string | null;
    }) => {
      const name = profile?.displayName?.trim();
      const link = profile?.authorId === author ? "/#profile-" + author : undefined;
      if (!read.signal.aborted) setHost(name
        ? { name, avatar: profile?.avatarRef ?? undefined, profile: link }
        : { name: fallbackUserName(author), ...(link ? { profile: link } : {}) });
    };
    // The name as the server has it. A read that fails names the account as elsewhere.
    createProfileClient(broadcast()!.communityId).authors([author], read.signal)
      .then(([profile]) => show(profile), () => show());
    return () => read.abort();
  });
  void readBroadcast(true);
  const sampleIntervalMs = 2_000;
  /** Nobody waits for news of a replay that has run out, or in a hidden page
   * that stands still. One that lost its player may have been heard. */
  const wantsNews = () => link() !== expiredLink &&
    (document.visibilityState !== "hidden" || state() === "unavailable" ||
      (!!video && !video.paused && !video.ended));
  const metadataTimer = setInterval(() => {
    // Not after the read, which can hang or fail while the chat still comes in.
    noteBehindLive();
    if (wantsNews()) void readBroadcast();
  }, sampleIntervalMs);

  const publishMeasurements = (next: { firstPictureMs?: number; cameraDelayMs?: number; stalls?: number; playbackError?: string }) => {
    const merged = { ...measurements(), ...next };
    setMeasurements(merged);
    (window as unknown as { __pirateLiveMeasurements?: unknown }).__pirateLiveMeasurements = {
      postId: broadcast()?.postId ?? props.postId ?? props.slug,
      openedAtMs,
      ...merged,
    };
  };
  let startupPlayback = true;
  // True once this attachment's play request was accepted. A pause after that is the viewer's.
  let playbackAccepted = false;
  const play = () => {
    const media = video;
    return media?.play().catch((error: unknown) => {
      if (!disposed && video === media && error instanceof DOMException && error.name === "NotAllowedError") setRefused(true);
    });
  };
  const ensurePlayback = () => {
    if (!startupPlayback || !video || video.ended) return;
    if (video.paused) {
      // The browser reports "timeupdate" before "pause", so this can be the first sign of a pause.
      if (playbackAccepted) {
        startupPlayback = false;
        return;
      }
      void play();
    }
    playbackAccepted = !video.paused;
  };
  const measureFrame = () => {
    if (disposed || !video) return;
    const nowMs = Date.now();
    const current = measurements();
    const next: { firstPictureMs?: number; cameraDelayMs?: number } = {};
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      playbackFailures = 0;
      nextAutoReattachAtMono = 0;
      focusRetryOnUnavailable = false;
      if (current.firstPictureMs === undefined)
        next.firstPictureMs = nowMs - openedAtMs;
    }
    const playingDate = hls?.playingDate;
    if (playingDate) next.cameraDelayMs = Math.max(0, nowMs - playingDate.getTime());
    if (Object.keys(next).length) publishMeasurements(next);
    if ("requestVideoFrameCallback" in video && !frameCallback) {
      frameCallback = video.requestVideoFrameCallback(() => {
        frameCallback = 0;
        measureFrame();
      });
    }
  };
  const farBehind = (media: HTMLVideoElement) => {
    if (hls) {
      const details = hls.latestLevelDetails;
      return !!details && details.edge - media.currentTime > hls.maxLatency;
    }
    const seekable = media.seekable;
    return !seekable || seekable.length === 0 ||
      seekable.end(seekable.length - 1) - media.currentTime >= 20;
  };
  // Never backwards: a viewer already past the rejoin point stays where they are.
  const moveTowardLive = (media: HTMLVideoElement) => {
    if (hls) {
      const sync = hls.liveSyncPosition;
      if (sync != null && Number.isFinite(sync) && sync > media.currentTime) media.currentTime = sync;
      return;
    }
    const seekable = media.seekable;
    if (!seekable || seekable.length === 0) {
      media.load();
      void play();
      return;
    }
    const last = seekable.length - 1;
    // Stop short of the end: playback at the very edge runs dry.
    const target = Math.max(seekable.start(last), seekable.end(last) - 12);
    if (Number.isFinite(target) && target > media.currentTime) media.currentTime = target;
  };
  // What the page last saw move, the playlist and the picture apart. Both are
  // kept while the player has nothing to say.
  let playlistSeen: { readonly edge: number; readonly movedAtMs: number } | undefined;
  // The last displayed position and the start of its current forward run.
  let pictureSample: {
    readonly at?: number;
    readonly from?: number;
    readonly lateBy: number;
    readonly sampledAtMs: number;
  } | undefined;
  /** While the picture is late: what has moved since. Only both let the chat back. */
  let recovery: { readonly playlist: boolean; readonly picture: boolean } | undefined;
  let delayPostId = "";
  /** Another player counts from another start. What is known about the same live stays. */
  const renewDelay = (postId: string) => {
    const same = delayPostId === postId;
    delayPostId = postId;
    playlistSeen = undefined;
    pictureSample = same && pictureSample
      ? { lateBy: pictureSample.lateBy, sampledAtMs: pictureSample.sampledAtMs } : undefined;
    recovery = same && recovery ? { playlist: false, picture: false } : undefined;
    setLate(!!recovery);
  };
  /** The chat waits while the picture is 20 seconds behind the live, or more. */
  const noteDelay = () => {
    if (!video || video.ended) return;
    // A place that was only asked for is not on the screen yet.
    const onScreen = !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    if (!pictureSample && !onScreen) return;
    const nowMs = performance.now();
    const secondsSince = (ms: number) => (nowMs - ms) / 1_000;
    const edge = hls ? hls.latestLevelDetails?.edge
      : video.seekable?.length ? video.seekable.end(video.seekable.length - 1) : undefined;
    // Only a player that started anew has an edge this far behind the last one.
    if (edge !== undefined && playlistSeen && edge < playlistSeen.edge - 20) renewDelay(delayPostId);
    // hls.js corrects an edge by a hair as it reads the pieces, and an older
    // playlist can come once more. Neither is news.
    const playlistMoved = edge !== undefined && !!playlistSeen && edge > playlistSeen.edge + 0.5;
    if (edge !== undefined && (!playlistSeen || playlistMoved)) playlistSeen = { edge, movedAtMs: nowMs };
    const previous = pictureSample?.at;
    const at = onScreen ? video.currentTime : previous;
    const step = at !== undefined && previous !== undefined ? at - previous : 0;
    // The live goes on while its playlist stands still, so the playlist's age counts.
    const byPlaylist = playlistSeen && at !== undefined ? playlistSeen.edge - at + secondsSince(playlistSeen.movedAtMs) : 0;
    // After a full interval standing still, even during recovery, measure
    // forward motion from the last frame. A timer need not have fired.
    const stalled = pictureSample !== undefined && nowMs - pictureSample.sampledAtMs >= sampleIntervalMs;
    const from = stalled ? previous : pictureSample?.from;
    // hls.js nudges a stuck picture by up to 0.6 seconds in all.
    const pictureMoved = at !== undefined && from !== undefined && at - from >= 0.75;
    // While the picture stands, it falls behind by the time that passes, whatever
    // the playlist does. That time is in both, so the larger one counts.
    const byPicture = pictureSample && !pictureMoved
      ? pictureSample.lateBy + secondsSince(pictureSample.sampledAtMs) - step : byPlaylist;
    const lateBy = Math.max(byPlaylist, byPicture);
    const fallingBehind = !recovery && lateBy >= 20;
    // Duplicate callbacks cannot keep old motion alive. Small consecutive
    // steps count together until a rewind, a stall or the start of recovery.
    if (at !== undefined && (previous === undefined || step !== 0 || fallingBehind)) {
      const restart = step < 0 || pictureMoved || fallingBehind;
      pictureSample = { at, from: restart ? at : from ?? at, lateBy, sampledAtMs: nowMs };
    }
    if (recovery) {
      recovery = {
        playlist: recovery.playlist || playlistMoved,
        picture: pictureMoved || (recovery.picture && !stalled && step >= 0),
      };
      if (onScreen && edge !== undefined && recovery.playlist && recovery.picture && lateBy < 20) recovery = undefined;
    } else if (fallingBehind) recovery = { playlist: playlistMoved, picture: false };
    setLate(!!recovery);
  };
  const noteBehindLive = () => {
    // hls.js returns to the live edge by itself. The phone's own player stays
    // where the viewer paused or went back to, so there the page offers the way.
    setFarBack(!hls && !!video && video.seekable?.length > 0 && !video.ended &&
      measurements().firstPictureMs !== undefined && farBehind(video));
    noteDelay();
  };
  const backToLive = () => {
    if (!video) return;
    viewerPaused = false;
    moveTowardLive(video);
    void play();
    noteBehindLive();
  };
  // Timers are throttled or frozen while a page is hidden, so the broadcast may
  // have ended since the last read. Ask again before moving: a finished
  // recording must not be skipped to its last seconds.
  const rejoinLive = async (media: HTMLVideoElement, player: Hls | undefined) => {
    const current = await readCurrent().catch(() => broadcast());
    if (current?.state !== "live" || current.postId !== attachedPostId) return;
    if (disposed || video !== media || hls !== player || viewerPaused || media.ended ||
        document.visibilityState !== "visible") return;
    moveTowardLive(media);
  };
  // A phone stops or stalls a live picture while the page is hidden. Rejoin on
  // return, unless the viewer paused it.
  const onVisibilityChange = () => {
    if (disposed || !video) return;
    if (document.visibilityState === "hidden") {
      // A phone can send "pause" just before it hides the page.
      if (performance.now() - pausedAtMs <= 1_000) viewerPaused = false;
      return;
    }
    if (state() !== "ready") return;
    // A viewer pause survives a background interval, but the delay ages.
    noteDelay();
    if (broadcast()?.state !== "live" || viewerPaused || video.ended) {
      // Nothing starts it again by itself, so a player the phone stopped offers Play.
      setPaused(video.paused);
      return;
    }
    if (!video.paused && !farBehind(video)) return;
    // Resume where the viewer is at once, and move only after a fresh read.
    void play();
    void rejoinLive(video, hls);
  };
  const clearPlayer = () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (video && "cancelVideoFrameCallback" in video && frameCallback)
      video.cancelVideoFrameCallback(frameCallback);
    frameCallback = 0;
    clearNative?.();
    clearNative = undefined;
    hls?.destroy();
    hls = undefined;
  };
  const attach = (current: PublicLiveBroadcastView) => {
    if (!video || disposed || state() !== "ready") return;
    // A retry left over from an earlier post must not replace this player.
    clearTimeout(retryTimer);
    clearPlayer();
    renewDelay(current.postId);
    attachAttempt += 1;
    // This video element starts anew, unless the viewer had paused. The page asks
    // for playback itself: a browser that refuses the attribute alone says nothing.
    for (const reset of [setRefused, setFinished, setBuffering]) reset(false);
    setPaused(viewerPaused);
    setOpenedReplay(current.state === "ended");
    startupPlayback = !viewerPaused;
    playbackAccepted = false;
    video.autoplay = !viewerPaused;
    document.addEventListener("visibilitychange", onVisibilityChange);
    const path = `/api/public/live/${current.postId}/${current.playlistPath}`;
    if (publicService && phoneRead(path) !== "playlist") return notePlaybackFailure();
    const source = publicService + path;
    if (Hls.isSupported()) {
      const player = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        // Rounding the Unix timestamp and its MSE offset separately can put
        // the opening keyframe just before zero. Keep it inside the append window.
        timelineOffset: 0.000002,
        backBufferLength: 90,
        // The playlist comes from the Swarm feed, whose edge moves only once per feed write
        // (about 6 s on the public network), several segments at a time. Holding fewer than six
        // segments ran dry between writes and stalled about four times a minute. Start six
        // segments back, play slightly faster when behind, and jump forward past ten.
        // Seconds, not target durations: one long piece raises the target for the rest of the live.
        liveSyncDuration: 12,
        liveMaxLatencyDuration: 20,
        maxLiveSyncPlaybackRate: 1.2,
      });
      hls = player;
      player.on(Hls.Events.ERROR, (_event, data) => {
        // hls.js retries nonfatal playlist errors itself and keeps its buffer.
        const retriablePlaylist =
          data.fatal && attachAttempt < 30 &&
          ["manifestLoadError", "manifestLoadTimeOut", "levelLoadError", "levelLoadTimeOut"].includes(data.details);
        if (retriablePlaylist && !disposed) {
          // A level error follows a loaded manifest, and hls.js has only stopped loading.
          // Restart this player: a rebuild would fetch the same playlist but lose the
          // buffer, the position and a user pause. Both kinds of retry share one limit,
          // which starts anew once a playlist is read.
          const restartInPlace = data.details.startsWith("levelLoad");
          setPlayerLost(true);
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            if (!restartInPlace) return attach(current);
            attachAttempt += 1;
            player.startLoad();
          }, 750);
          return;
        }
        publishMeasurements({ playbackError: [data.type, data.details, data.error?.message].filter(Boolean).join(":") });
        if (data.fatal && !disposed) notePlaybackFailure(data.type === "networkError");
      });
      // hls.js 1.7.4 can merge a small gap behind the playhead and then
      // wait forever for that range before issuing EOS. Preserve normal gap
      // handling until the final fragment and restore it before every seek.
      const media = video;
      const defaultHole = player.config.maxBufferHole;
      let bufferedSN = -1;
      const restoreHole = () => { player.config.maxBufferHole = defaultHole; };
      const checkFinalRange = () => {
        const details = player.latestLevelDetails;
        const ranges = media.buffered;
        const last = ranges.length - 1;
        const tail = details?.fragments.at(-1);
        player.config.maxBufferHole =
          details && !details.live && details.startCC !== details.endCC &&
          tail && bufferedSN === tail.sn && !media.seeking && last > 0 &&
          media.currentTime >= ranges.start(last) &&
          ranges.end(last) > tail.start ? 0 : defaultHole;
      };
      // If a playlist stops advancing, a live follower can run out of data.
      // Wait for a fresh edge before resyncing. Never move a paused or rewound viewer.
      const attachedSlug = props.slug;
      let waiting: { at: number; position: number; edge: number } | undefined;
      const clearWait = () => { waiting = undefined; };
      const noteWait = () => {
        const details = player.latestLevelDetails;
        const sync = player.liveSyncPosition;
        if (waiting || !details?.live || media.paused || media.seeking || media.ended ||
            media.currentTime <= 0 || sync == null || !Number.isFinite(sync) ||
            media.currentTime < sync || details.edge - media.currentTime > player.maxLatency) return;
        waiting = { at: performance.now(), position: media.currentTime, edge: details.edge };
      };
      const recoverFollower = () => {
        if (!waiting || disposed || hls !== player) return;
        const details = player.latestLevelDetails;
        if (props.slug !== attachedSlug || (!attachedSlug && props.postId !== current.postId) ||
            !details?.live || broadcast()?.state !== "live" || media.paused || media.seeking || media.ended ||
            media.readyState > HTMLMediaElement.HAVE_CURRENT_DATA || media.currentTime !== waiting.position) {
          clearWait();
          return;
        }
        if (details.edge <= waiting.edge || details.edge - waiting.position <= player.maxLatency ||
            performance.now() - waiting.at < 4_000) return;
        const target = player.liveSyncPosition;
        if (target == null || !Number.isFinite(target) || target <= waiting.position) return;
        for (let i = 0; i < media.buffered.length; i++) {
          if (media.buffered.start(i) <= waiting.position && media.buffered.end(i) > waiting.position + 0.25) return;
        }
        for (let i = 0; i < media.seekable.length; i++) {
          if (media.seekable.start(i) <= target && target < media.seekable.end(i)) {
            clearWait();
            media.currentTime = target;
            return;
          }
        }
      };
      media.addEventListener("waiting", noteWait);
      media.addEventListener("playing", clearWait);
      media.addEventListener("pause", clearWait);
      media.addEventListener("seeking", clearWait);
      player.on(Hls.Events.LEVEL_UPDATED, recoverFollower);
      media.addEventListener("seeking", restoreHole, true);
      media.addEventListener("timeupdate", checkFinalRange);
      player.on(Hls.Events.LEVEL_UPDATED, () => {
        attachAttempt = 0;
        setPlayerLost(false);
        checkFinalRange();
      });
      player.on(Hls.Events.DESTROYING, () => {
        media.removeEventListener("waiting", noteWait);
        media.removeEventListener("playing", clearWait);
        media.removeEventListener("pause", clearWait);
        media.removeEventListener("seeking", clearWait);
        media.removeEventListener("seeking", restoreHole, true);
        media.removeEventListener("timeupdate", checkFinalRange);
      });
      player.on(Hls.Events.FRAG_BUFFERED, (_event, { frag }) => {
        if (frag.type === "main" && typeof frag.sn === "number")
          bufferedSN = Math.max(bufferedSN, frag.sn);
        setPlayerLost(false);
        checkFinalRange();
        if (!frameCallback) measureFrame();
      });
      player.loadSource(source);
      player.attachMedia(video);
      ensurePlayback();
      return;
    }
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      const media = video;
      const onLoadedData = () => {
        setPlayerLost(false);
        measureFrame();
      };
      const onNativeError = () => {
        if (disposed || video !== media) return;
        publishMeasurements({ playbackError: "nativeHlsError" });
        notePlaybackFailure(media.error?.code === 2); // MEDIA_ERR_NETWORK
      };
      media.addEventListener("loadeddata", onLoadedData, { once: true });
      media.addEventListener("error", onNativeError);
      clearNative = () => {
        media.removeEventListener("loadeddata", onLoadedData);
        media.removeEventListener("error", onNativeError);
      };
      if (publicService) media.crossOrigin = "anonymous";
      media.src = source;
      ensurePlayback();
      return;
    }
    notePlaybackFailure();
  };
  createEffect(
    () => [broadcast(), state(), shown()] as const,
    ([current, currentState, shownState]) => {
      if (currentState !== "ready") {
        clearTimeout(retryTimer);
        clearPlayer();
        attachedPostId = "";
      } else if (current && attachedPostId !== current.postId) {
        attachedPostId = current.postId;
        attach(current);
      }
      if (shownState === "unavailable" && focusRetryOnUnavailable && retryButton) {
        focusRetryOnUnavailable = false;
        const button = retryButton;
        queueMicrotask(() => {
          const active = document.activeElement;
          if (!disposed && button.isConnected && (active === null || active === document.body)) {
            button.focus();
          }
        });
      }
    },
  );
  const onFullscreen = () => setFull(!!frame && document.fullscreenElement === frame);
  document.addEventListener("fullscreenchange", onFullscreen);
  onCleanup(() => {
    disposed = true;
    clearTimeout(retryTimer);
    clearTimeout(bufferingTimer);
    clearTimeout(pointedTimer);
    clearInterval(metadataTimer);
    document.removeEventListener("fullscreenchange", onFullscreen);
    clearPlayer();
  });
  const replaying = () => {
    const current = broadcast();
    return state() === "ready" && current?.state === "ended" ? current : undefined;
  };
  const picture = () => measurements().firstPictureMs !== undefined;
  /** Somebody who watched it live is told that it ended, and then offered the replay. */
  const liveEnded = () => !!replaying() && finished() && sawLive();
  const line = () => !!replaying() && picture() && !liveEnded() && duration() > 0;
  // Taken away under the finger, the line never hears that it was let go.
  createEffect(line, (shownLine) => { if (!shownLine) setHeld(false); });
  /** Nothing moves until the viewer presses Play. */
  const stopped = () => paused() || refused();
  /** Whoever is behind the live would read what is still to come, also while
   * they write. What they wrote waits in chatView until the chat is back. */
  const chatting = () => !!props.chat && !full() && state() === "ready" && broadcast()?.state === "live" &&
    !(late() || stopped());
  const chat = () => chatting() && chatView.open() ? props.chat : undefined;
  const chatBeside = () => wide() && roomy() ? chat() : undefined;
  const chatOver = () => chatBeside() ? undefined : chat();
  /** On a phone the host is then one line at the top, and the title gives way. */
  const chatOnPhone = () => !!chatOver() && !wide();
  const writing = () => chatOnPhone() && chatView.writing();
  const offersSound = () => muted() && !soundChosen() && !held() && !writing();
  const chatFoot = () => writing() && keyboard() ? `${keyboard() + 12}px` : "calc(env(safe-area-inset-bottom, 0px) + 20px)";
  // What stands in the middle of the picture moves up when the chat reaches it.
  let chatBox: HTMLDivElement | undefined;
  const [chatHeight, setChatHeight] = createSignal(0);
  createEffect(() => !!chatOver() && !!broadcast(), (shownChat) => {
    if (!shownChat || !chatBox) return;
    const box = chatBox;
    const sized = new ResizeObserver(() => setChatHeight(box.offsetHeight));
    sized.observe(box);
    return () => sized.disconnect();
  });
  // While a finger moves the line only the picture, the line and the time show.
  const bare = () => held() && !wide();
  const controls = () => wide() && (pointed() || stopped() || held());
  const togglePlay = () => {
    if (!video) return;
    if (video.paused) {
      // Leave the pause and autoplay refusal in place until playback starts.
      void play();
    } else video.pause();
  };
  const setSound = (nextMuted: boolean) => {
    // The element first: a phone starts sound only inside the tap itself.
    if (video) video.muted = nextMuted;
    setMuted(nextMuted);
    setSoundChosen(true);
    if (!video?.paused || !replaying()) void play();
  };
  const seek = (seconds: number) => {
    setPosition(seconds);
    seekTo = seconds;
    // One seek at a time while the line moves. Letting go always seeks.
    if (video && !(held() && video.seeking)) video.currentTime = seconds;
  };
  const hold = (next: boolean) => {
    if (next) resumeAfterHold = !!video && (!video.paused || video.ended);
    else {
      if (video) video.currentTime = seekTo;
      // Playing on from the very end would start over.
      if (resumeAfterHold && seekTo < duration() - 0.25) void play();
    }
    setHeld(next);
  };
  const watchReplay = () => {
    setSawLive(false);
    setFinished(false);
    if (video) video.currentTime = 0;
    void play();
  };
  const toggleFull = () => {
    void (document.fullscreenElement ? document.exitFullscreen() : frame?.requestFullscreen())?.catch(() => undefined);
  };
  // The controls stand while the pointer is over the picture. Full screen it is
  // always over it, so there, and after a touch, they leave again.
  const point = (event: PointerEvent) => {
    setPointed(true);
    clearTimeout(pointedTimer);
    if (full() || event.pointerType !== "mouse") pointedTimer = setTimeout(() => setPointed(false), 3_000);
  };
  const address = (current: PublicLiveBroadcastView) => new URL(current.postPath, location.origin).href;
  const menuRows = (): WatchMenuRow[] => {
    const current = broadcast(), href = publicReport(current?.reportUrl).reportUrl;
    const owner = props.ownerControls;
    return [
      ...(state() === "ready" ? [{ label: t(muted() ? "unmute" : "mute"), run: () => setSound(!muted()) }] : []),
      ...(current && owner && current.state === "live" ? [{
        label: t(current.chatPaused ? "reopenChat" : "pauseChat"),
        run: () => {
          const next = !current.chatPaused;
          void owner.setChatPaused(current.postId, next).then(
            () => {
              setBroadcast((prev) => prev && prev.postId === current.postId
                ? (next ? { ...prev, chatPaused: true } : { ...prev, chatPaused: undefined })
                : prev);
              toast.success(t(next ? "chatPaused" : "chatReopened"));
            },
            () => toast.error(t("actionFailed")),
          );
        },
      }] : []),
      ...(current && owner && current.state === "ended" ? [{
        label: t("hideReplay"),
        run: () => setConfirmHide(current),
      }] : []),
      // The page for reports knows nothing of this one, so the address goes along.
      ...(current && href ? [{
        label: t("report"), href, run: () => void navigator.clipboard?.writeText(address(current)).then(
          () => toast.success(t("linkCopied")), () => toast.error(t("copyFailed"))),
      }] : []),
    ];
  };
  const openProfile = (event: MouseEvent, href: string) => {
    if (!props.onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    props.onNavigate(href);
  };
  const goBack = () => (props.onBack ?? (() => history.back()))();
  const words = { lang: statusAttrs.lang, dir: statusAttrs.dir } as const;
  const reconnectingMark = () => (
    <div role="status" {...words} class={pill}>
      <Spinner class="size-5" decorative />
      {t("reconnecting")}
    </div>
  );
  const micOffMark = (current: () => PublicLiveBroadcastView) => (
    <Show when={state() === "ready" && !reconnecting() && current().micOff}>
      <p role="status" {...words} class="flex h-[26px] shrink-0 items-center gap-[5px] rounded-full bg-black/55 px-2.5 text-[13px] font-semibold leading-4">
        <span aria-hidden="true" class="relative grid size-3.5 place-items-center">
          <IconMicrophone class="size-3.5" />
          <span class="absolute h-4 w-px -rotate-45 bg-current" />
        </span>
        {t("micOff")}
      </p>
    </Show>
  );
  const hostName = (size: string) => (
    <Show when={host()}>
      {(shownHost) => (
        <p class={cn("max-w-full truncate font-semibold", size)} data-live-host>
          <Show when={shownHost().profile} fallback={shownHost().name}>
            {(href) => (
              <a
                class="pointer-events-auto hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                href={href()}
                onClick={(event) => openProfile(event, href())}
              >
                {shownHost().name}
              </a>
            )}
          </Show>
        </p>
      )}
    </Show>
  );
  const heading = (key: LiveWatchStatusKey) => (
    <Type as="h2" class="text-xl font-semibold leading-7 text-white" variant="h2">{t(key)}</Type>
  );
  const endedMark = () => (
    <span aria-hidden="true" class="flex size-14 items-center justify-center rounded-full border-2 border-white/40 text-white/70">
      <IconBroadcast class="size-[26px]" />
    </span>
  );
  /** `quiet`: only a screen reader gets the words. */
  const waitingMark = (key: LiveWatchStatusKey, quiet = false) => (
    <div role="status" {...words} class="grid justify-items-center gap-4">
      <span class="size-10 animate-spin rounded-full border-4 border-border border-t-primary" aria-hidden="true" />
      <Type as="p" class={quiet ? "sr-only" : "text-white"} variant="body">{t(key)}</Type>
    </div>
  );
  /** The one thing in the middle of the picture. */
  const middle = (current: () => PublicLiveBroadcastView) => (
    <Switch>
      <Match when={reconnecting()}>{reconnectingMark()}</Match>
      <Match when={current().state === "live" && current().interrupted}>
        <div role="status" {...words} class={pill}>{t("interrupted")}</div>
      </Match>
      <Match when={liveEnded()}>
        <div role="status" {...words} class="pointer-events-auto grid justify-items-center gap-4">
          {endedMark()}
          {heading(openedReplay() ? "replayPlayed" : "ended")}
          <Button class="h-12 w-[180px]" onClick={watchReplay} type="button">{t("watchReplay")}</Button>
        </div>
      </Match>
      <Match when={refused() || (paused() && !held() && !behindLive())}>
        <Button
          aria-label={t("play")}
          class="pointer-events-auto size-16 rounded-full bg-white/15 p-0 text-white hover:bg-white/25"
          onClick={togglePlay}
          type="button"
          variant="ghost"
        >
          <Drawn d={PLAY} class="size-7" />
        </Button>
      </Match>
      <Match when={!picture()}>
        {current().state === "live" ? waitingMark("preparingVideo", true) : waitingMark("preparingRecording")}
      </Match>
      <Match when={behindLive()}>
        <Button class={cn(pill, "hover:bg-black/80")} {...words} onClick={backToLive} type="button" variant="ghost">
          <Drawn
            d="M200,32a8,8,0,0,0-8,8v69.23L72.43,34.45A15.95,15.95,0,0,0,48,47.88V208.12a16,16,0,0,0,24.43,13.43L192,146.77V216a8,8,0,0,0,16,0V40A8,8,0,0,0,200,32ZM64,207.93V48.05l127.84,80Z"
            class="size-[18px] rtl:-scale-x-100"
          />
          {t("backToLive")}
        </Button>
      </Match>
      <Match when={buffering() && !held()}>
        <span class="size-10 animate-spin rounded-full border-4 border-white/20 border-t-white" aria-hidden="true" />
      </Match>
      <Match when={offersSound()}>
        <Button class={cn(pill, "h-12 px-[18px] hover:bg-black/80")} {...words} onClick={() => setSound(false)} type="button" variant="ghost">
          <Drawn d={SOUND_OFF} class="size-5" />
          {t("tapForSound")}
        </Button>
      </Match>
    </Switch>
  );
  return (
    <main
      // Like the feed: a phone gives the picture the whole screen, a computer a
      // card with its actions beside it.
      class={cn(
        "fixed inset-0 z-50 text-white",
        wide() ? "flex items-center justify-center bg-background px-16" : "bg-black",
        props.besideSidebar && wide() && "start-[15.5rem]",
      )}
      data-live-watch
      data-live-watch-state={shown()}
      data-live-broadcast-state={broadcast()?.state ?? "loading"}
      data-first-picture-ms={measurements().firstPictureMs}
      data-camera-delay-ms={measurements().cameraDelayMs}
      data-stall-count={measurements().stalls}
    >
      <Button
        aria-label={t("back")}
        class={cn(
          "absolute z-40 size-11 rounded-full p-0 text-white hover:bg-white/10",
          wide() ? "left-4 top-4" : "left-2 top-[calc(env(safe-area-inset-top,0px)+8px)]", bare() && "invisible",
        )}
        onClick={goBack}
        type="button"
        variant="ghost"
      >
        <IconArrowLeft class="size-5" />
      </Button>
      <Show
        when={shown() !== "gone"}
        fallback={
          <div class="grid size-full place-items-center p-6 text-center">
            <ErrorState page headingLevel="h1" tone="calm" title={t("postGone")} {...words} />
          </div>
        }
      >
        <div class={wide() ? "flex w-full items-center justify-center gap-5" : "absolute inset-0"}>
          <div
            ref={(element) => { frame = element; }}
            class={cn(
              "relative overflow-hidden",
              picture() && state() === "ready" ? "bg-black" : "bg-[linear-gradient(180deg,var(--live-stage-from),var(--live-stage-to))]",
              wide() ? "shrink-0" : "size-full", wide() && !full() && "rounded-lg",
            )}
            style={wide() ? {
              // The actions, and the chat with its gap: 300px beside a wide picture, else 340px.
              width: `min(calc(100% - ${chatBeside() ? ratio() > 1 ? 24.25 : 26.75 : 4.25}rem), 860px, calc(83dvh * ${ratio()}))`,
              "aspect-ratio": String(ratio()),
            } : {}}
            onPointerMove={point}
            onPointerDown={point}
            onPointerLeave={() => { clearTimeout(pointedTimer); setPointed(false); }}
            onFocusIn={() => setPointed(true)}
            onFocusOut={(event) => {
              if (!event.relatedTarget || !frame?.contains(event.relatedTarget as Node)) setPointed(false);
            }}
          >
            <Show
              when={state() === "ready" && broadcast() ? broadcast() : undefined}
              fallback={
                <section class="grid size-full place-items-center px-6 text-center">
                  <Switch>
                    <Match when={shown() === "loading"}>{waitingMark("loadingPost")}</Match>
                    <Match when={state() === "preparing"}>
                      <div role="status" {...words} class="grid justify-items-center gap-4">
                        <span class="size-14 animate-spin rounded-full border-4 border-border border-t-primary" aria-hidden="true" />
                        <div class="grid gap-2">
                          {heading("preparingReplay")}
                          <Type as="p" class="text-muted-foreground" variant="body">{t("showsWhenReady")}</Type>
                        </div>
                      </div>
                    </Match>
                    <Match when={state() === "expired"}>
                      <div {...words} class="grid justify-items-center gap-4">{endedMark()}{heading("replayEnded")}</div>
                    </Match>
                    <Match when={shown() === "unavailable"}>
                      <div class="grid justify-items-center gap-4">
                        <Show when={!reconnecting()} fallback={reconnectingMark()}>
                          <div role="alert" {...words} class="grid justify-items-center gap-2">
                            {heading("postUnavailable")}
                            <Type as="p" class="text-white/80" variant="caption">{t("postLoadFailed")}</Type>
                          </div>
                        </Show>
                        <Button
                          class="border-white/30 bg-white/10 text-white hover:bg-white/20"
                          {...words}
                          onClick={retry}
                          ref={(element) => {
                            retryButton = element;
                          }}
                          type="button"
                          variant="outline"
                        >
                          {t("tryAgain")}
                        </Button>
                      </div>
                    </Match>
                  </Switch>
                </section>
              }
            >
              {(current) => (
                <section class="relative size-full" aria-label={t(current().state === "live" ? "watchLive" : "watchReplay")}>
                  <video
                    autoplay
                    class="size-full object-contain"
                    muted={muted()}
                    onClick={() => { if (!liveEnded() && (replaying() || stopped())) togglePlay(); }}
                    playsinline
                    ref={(element) => {
                      video = element;
                      element.addEventListener("waiting", () => {
                        publishMeasurements({ stalls: measurements().stalls + 1 });
                        clearTimeout(bufferingTimer);
                        bufferingTimer = setTimeout(() => { if (!element.paused) setBuffering(true); }, 700);
                      });
                      element.addEventListener("pause", () => {
                        // A browser also pauses a video that leaves the page.
                        if (!element.isConnected) return;
                        startupPlayback = false;
                        if (document.visibilityState === "hidden") return;
                        // Reaching the end pauses too, and that is not the viewer's.
                        viewerPaused = !element.ended;
                        pausedAtMs = performance.now();
                        setPaused(true);
                      });
                      element.addEventListener("play", () => { viewerPaused = false; });
                      element.addEventListener("playing", () => {
                        startupPlayback = false;
                        viewerPaused = false;
                      });
                      for (const event of ["play", "playing"])
                        element.addEventListener(event, () => {
                          // Both events can arrive before the next time update.
                          noteDelay();
                          setPaused(false);
                          setRefused(false);
                          setFinished(false);
                        });
                      element.addEventListener("ended", () => setFinished(true));
                      for (const event of ["playing", "seeked", "pause", "timeupdate"])
                        element.addEventListener(event, () => {
                          clearTimeout(bufferingTimer);
                          setBuffering(false);
                        });
                      for (const event of ["loadeddata", "canplay", "playing", "timeupdate"])
                        element.addEventListener(event, () => {
                          ensurePlayback();
                          measureFrame();
                        });
                      for (const event of ["timeupdate", "seeked", "pause"])
                        element.addEventListener(event, noteBehindLive);
                      for (const event of ["loadeddata", "timeupdate", "seeked", "durationchange"])
                        element.addEventListener(event, () => {
                          setDuration(Number.isFinite(element.duration) ? element.duration : 0);
                          if (!held() && !element.seeking) setPosition(element.currentTime);
                        });
                      for (const event of ["loadedmetadata", "resize"])
                        element.addEventListener(event, () => {
                          if (element.videoWidth && element.videoHeight) setRatio(element.videoWidth / element.videoHeight);
                        });
                    }}
                  />
                  <div class={cn("pointer-events-none absolute inset-0 z-20 grid place-items-center px-6 text-center", liveEnded() && "bg-black/65")}
                    style={chatOver() ? { bottom: `max(0px, calc(2 * (${chatFoot()} + ${chatHeight() + 32}px) - 100%))` } : {}}>
                    {middle(current)}
                  </div>
                  <Show when={current().state === "live" && !current().interrupted && !reconnecting() && picture()}>
                    <p role="status" {...words} class="sr-only">{t("live")}</p>
                  </Show>
                  {/* On a phone only a keyboard reaches Pause here: a tap on the picture does the same. */}
                  <div
                    class={cn(
                      "absolute top-3 z-30 flex gap-2 transition-opacity focus-within:opacity-100",
                      wide() ? "left-3" : "left-16", !controls() && "pointer-events-none opacity-0",
                    )}
                  >
                    <Show when={replaying() && !liveEnded() && (wide() || !stopped())}>
                      <Button class={roundControl} aria-label={t(stopped() ? "play" : "pause")} onClick={togglePlay} type="button" variant="ghost">
                        <Drawn d={stopped() ? PLAY : PAUSE} class="size-7" />
                      </Button>
                    </Show>
                    <Show when={wide()}>
                      <Button class={roundControl} aria-label={t(muted() ? "unmute" : "mute")} onClick={() => setSound(!muted())} type="button" variant="ghost">
                        <Drawn d={muted() ? SOUND_OFF : SOUND_ON} class="size-7" />
                      </Button>
                    </Show>
                  </div>
                  <Show when={wide() && document.fullscreenEnabled}>
                    <div class={cn("absolute top-3 z-30 transition-opacity focus-within:opacity-100", full() ? "right-3" : "right-[4.5rem]", !controls() && "pointer-events-none opacity-0")}>
                      <Button class={roundControl} aria-label={t(full() ? "exitFullScreen" : "fullScreen")} onClick={toggleFull} type="button" variant="ghost">
                        <Drawn d={full() ? EXIT_FULL : FULL} class="size-7" />
                      </Button>
                    </div>
                  </Show>
                  <Show when={line()}>
                    <ReplayLine
                      label={t("position")}
                      position={position()}
                      duration={duration()}
                      thick={controls() || stopped() || held()}
                      onHold={hold}
                      onSeek={seek}
                    />
                    <Show when={controls() || held()}>
                      <p
                        aria-hidden="true"
                        dir="ltr"
                        class={cn(
                          "pointer-events-none absolute z-20 font-semibold tabular-nums",
                          wide() ? "bottom-5 right-6 text-sm leading-[22px]"
                            : "inset-x-0 bottom-[calc(env(safe-area-inset-bottom,0px)+40px)] text-center text-[28px] leading-9",
                        )}
                      >
                        {clock(position())} <span class="text-white/60">/ {clock(duration())}</span>
                      </p>
                    </Show>
                  </Show>
                </section>
              )}
            </Show>
            {/* What is written over a picture stays readable on a bright one. */}
            <div aria-hidden="true" class={cn("pointer-events-none absolute inset-x-0 top-0 z-10 h-24 bg-gradient-to-b from-black/50 to-transparent", wide() && "hidden")} />
            <div aria-hidden="true" class={cn("pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/60 to-transparent", writing() ? "h-[90%]" : chatOver() ? "h-[60%]" : "h-56")} />
            <Show when={!chatOver() && broadcast()}>
              {(current) => (
                <div
                  class={cn(
                    "pointer-events-none absolute left-6 z-20 flex flex-col items-start gap-1",
                    wide() ? "bottom-5" : "bottom-[calc(env(safe-area-inset-bottom,0px)+24px)] right-20",
                    wide() && (line() ? "right-36" : "right-6"), bare() && "invisible",
                  )}
                >
                  {micOffMark(current)}
                  {hostName("text-lg leading-7")}
                  <h1 dir="auto" class="line-clamp-2 max-w-full break-words text-base leading-5 text-white/90">{current().title}</h1>
                </div>
              )}
            </Show>
            <Show when={chatOver() && broadcast()}>
              {(current) => (
                <>
                  <h1 class="sr-only">{current().title}</h1>
                  <Show when={chatOnPhone() && host()}>
                    {(shownHost) => (
                      <div class="absolute left-14 right-16 top-[calc(env(safe-area-inset-top,0px)+14px)] z-20 flex items-center gap-2">
                        <span aria-hidden="true"><Avatar class="size-8 text-sm" fallback={shownHost().name} src={shownHost().avatar} size="sm" /></span>
                        {hostName("text-base leading-6")}
                      </div>
                    )}
                  </Show>
                  <div
                    {...words}
                    ref={(element) => { chatBox = element; }}
                    class={cn("absolute left-4 z-20 flex flex-col items-start justify-end gap-4", chatOnPhone() && !writing() ? "right-20" : "right-4")}
                    data-live-chat
                    style={{
                      bottom: chatFoot(),
                      // In a low window the messages give way to the row at the top and to the sound button.
                      "max-height": `calc(100% - ${chatFoot()} - ${wide() ? "4.5rem" : "env(safe-area-inset-top, 0px) - 3.5rem"} - ${offersSound() ? 4 : 0}rem)`,
                    }}
                  >
                    {micOffMark(current)}
                    <Show when={wide()}>{hostName("shrink-0 text-lg leading-7")}</Show>
                    <LiveChatMessages
                      chat={props.chat!}
                      class="max-h-[min(16.5rem,35dvh)] w-full *:pt-6 [mask-image:linear-gradient(transparent,black_1.5rem)]"
                      hostId={current().authorId}
                      picture
                      view={chatView}
                      words={chatWords}
                    />
                    <Show when={!current().chatPaused && !props.chat?.paused?.()} fallback={
                      <p class="rounded-full bg-black/60 px-3 py-1.5 text-sm font-medium text-white/90">{t("chatPaused")}</p>
                    }>
                      <LiveChatField chat={props.chat!} picture view={chatView} words={chatWords} />
                    </Show>
                  </div>
                </>
              )}
            </Show>
            <Show when={!full() && !bare() && menuRows().length > 0}>
              <WatchMenu label={t("more")} wide={wide()} rows={menuRows()} {...words} />
            </Show>
          </div>
          <Show when={broadcast()}>
            {(current) => (
              <div
                class={cn(
                  "z-20 flex shrink-0 flex-col items-center",
                  wide() ? "gap-6" : "absolute bottom-[calc(env(safe-area-inset-bottom,0px)+16px)] right-4 gap-2", (bare() || writing()) && "invisible",
                )}
              >
                <Show when={!chatOnPhone() && host()}>
                  {(shownHost) => {
                    const avatar = () => <Avatar fallback={shownHost().name} src={shownHost().avatar} size="md" />;
                    // The name beside it is the same link, so only that one is read out.
                    return (
                      <Show when={shownHost().profile} fallback={<span aria-hidden="true">{avatar()}</span>}>
                        {(href) => (
                          <a aria-hidden="true" tabindex={-1} class="rounded-full" href={href()} onClick={(event) => openProfile(event, href())}>
                            {avatar()}
                          </a>
                        )}
                      </Show>
                    );
                  }}
                </Show>
                <Show when={chatting()}>
                  <LiveChatToggle
                    class={cn("rounded-full text-white hover:bg-white/10", wide() ? "size-[52px] bg-black/30" : "size-14")}
                    iconClass={wide() ? "size-7" : "size-8"}
                    strokeClass={wide() ? "h-8" : "h-9"}
                    variant="ghost"
                    view={chatView}
                    words={chatWords}
                  />
                </Show>
                <Button
                  aria-label={t("share")}
                  class={cn("rounded-full p-0 text-white hover:bg-white/10", wide() ? "size-[52px] bg-black/30" : "size-14")}
                  onClick={() => void shareCommunityLink(
                    shareLink(current().postPath), current().title, undefined, { copied: t("linkCopied"), failed: t("copyFailed") })}
                  type="button"
                  variant="ghost"
                >
                  <IconShareNetwork class={wide() ? "size-7" : "size-8"} />
                </Button>
              </div>
            )}
          </Show>
          <Show when={chatBeside()}>
            {(shownChat) => (
              <div class="contents" {...words}>
                <LiveChatPanel
                  chat={shownChat()}
                  class={cn("h-[83dvh]", ratio() > 1 ? "w-[300px]" : "w-[340px]")}
                  hostId={broadcast()?.authorId}
                  paused={broadcast()?.chatPaused || shownChat().paused?.()}
                  pausedLabel={t("chatPaused")}
                  view={chatView}
                  words={chatWords}
                />
              </div>
            )}
          </Show>
        </div>
      </Show>
      {/* Inside the app its own frame shows what was copied. */}
      <Show when={!props.besideSidebar}><Toaster /></Show>
      <Modal
        open={Boolean(confirmHide())}
        onOpenChange={(open) => {
          if (!open && !hidingReplay()) setConfirmHide(null);
        }}
      >
        <ModalContent closeButtonDisabled={hidingReplay()} {...statusAttrs}>
          <ModalHeader>
            <ModalTitle>{t("hideReplayTitle")}</ModalTitle>
            <ModalDescription>{t("hideReplayBody")}</ModalDescription>
          </ModalHeader>
          <ModalFooter>
            <Button
              type="button"
              variant="outline"
              disabled={hidingReplay()}
              onClick={() => setConfirmHide(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={hidingReplay()}
              onClick={() => {
                const target = confirmHide(), owner = props.ownerControls;
                if (!target || !owner || hidingReplay()) return;
                setHidingReplay(true);
                void owner.hideReplay(target.postId).then(
                  () => {
                    setConfirmHide(null);
                    toast.success(t("replayHidden"));
                    props.onBack?.();
                  },
                  () => toast.error(t("actionFailed")),
                ).finally(() => setHidingReplay(false));
              }}
            >
              {hidingReplay() ? t("hidingReplay") : t("hideReplay")}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </main>
  );
}
