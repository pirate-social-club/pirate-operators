import { publicReport } from "../../../../packages/community/public-report.ts";
import Hls from "hls.js";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { Button, cn, IconArrowLeft, IconMicrophone, Spinner, Type } from "../design-system.ts";
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
} from "../live-status-locale.ts";
import {
  liveWatchStatusMessage,
  type LiveWatchStatusKey,
} from "./live-watch-locale.ts";
import type { LocaleCode } from "../locale.ts";
import { liveMinutes } from "../shell/live-post-card.tsx";
import { ErrorState } from "../ui/error-state.tsx";
import type { PublicLiveBroadcastView } from "../../../../packages/community/live.ts";
import { readPublicLiveBroadcast, readPublicLivePostBySlug } from "./live-client.ts";

// The drawn icons for sound.
const SOUND_ON =
  "M155.51,24.81a8,8,0,0,0-8.42.88L77.25,80H32A16,16,0,0,0,16,96v64a16,16,0,0,0,16,16H77.25l69.84,54.31A8,8,0,0,0,160,224V32A8,8,0,0,0,155.51,24.81ZM32,96H72v64H32ZM144,207.640,88,164.09V91.91l56-43.55Zm54-106.08a40,40,0,0,1,0,52.88,8,8,0,0,1-12-10.58,24,24,0,0,0,0-31.72,8,8,0,0,1,12-10.58ZM248,128a79.9,79.9,0,0,1-20.37,53.34,8,8,0,0,1-11.92-10.67,64,64,0,0,0,0-85.33,8,8,0,1,1,11.92-10.67A79.830,79.830,0,0,1,248,128Z";
const SOUND_OFF =
  "M155.51,24.81a8,8,0,0,0-8.42.88L77.25,80H32A16,16,0,0,0,16,96v64a16,16,0,0,0,16,16H77.25l69.84,54.31A8,8,0,0,0,160,224V32A8,8,0,0,0,155.51,24.81ZM32,96H72v64H32ZM144,207.640,88,164.09V91.91l56-43.55Zm101.66-61.3a8,8,0,0,1-11.32,11.32L216,139.31l-18.34,18.35a8,8,0,0,1-11.32-11.32L204.69,128l-18.35-18.34a8,8,0,0,1,11.32-11.32L216,116.69l18.34-18.35a8,8,0,0,1,11.32,11.32L227.31,128Z";
/** The picture's place: the rest of a phone's screen, a 16:9 stage on a computer.
 * A phone held sideways is as wide as a small computer, so the stage also asks
 * for height: under 500 px the picture keeps the whole screen. */
const stage = "min-h-0 md:[@media(min-height:500px)]:col-span-2 md:[@media(min-height:500px)]:row-start-2 md:[@media(min-height:500px)]:aspect-video md:[@media(min-height:500px)]:max-h-[calc(100dvh-13rem)] md:[@media(min-height:500px)]:w-full md:[@media(min-height:500px)]:overflow-hidden md:[@media(min-height:500px)]:rounded-xl md:[@media(min-height:500px)]:bg-black";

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
  /** Opened inside the app: on a computer its sidebar stays beside the page. */
  readonly besideSidebar?: boolean;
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
  const [behindLive, setBehindLive] = createSignal(false);
  let video: HTMLVideoElement | undefined;
  let retryButton: HTMLElement | undefined;
  let hls: Hls | undefined;
  let clearNative: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let frameCallback = 0;
  let attachAttempt = 0;
  let playbackFailures = 0;
  let nextAutoReattachAtMs = 0;
  let focusRetryOnUnavailable = false;
  let viewerPaused = false;
  let pausedAtMs = Number.NEGATIVE_INFINITY;
  let attachedPostId = "";
  let disposed = false;
  let reading = false;
  let retryRequested = false;

  const notePlaybackFailure = (network = false) => {
    if (disposed) return;
    setPlayerLost(network);
    playbackFailures += 1;
    // Keep the first automatic reattach on the next 2 s metadata poll, then
    // back off to 10 s and 30 s until a picture arrives or Try again runs.
    const delayMs =
      playbackFailures === 1 ? 0 : playbackFailures === 2 ? 10_000 : 30_000;
    nextAutoReattachAtMs = delayMs > 0 ? Date.now() + delayMs : 0;
    setState("unavailable");
  };

  const readCurrent = () => props.slug
    ? readPublicLivePostBySlug(props.slug)
    : readPublicLiveBroadcast(props.postId!);

  const readBroadcast = async (explicit = false) => {
    if (reading) {
      if (explicit) retryRequested = true;
      return;
    }
    reading = true;
    try {
      const current = await readCurrent();
      if (disposed) return;
      retryRequested = false;
      setFailedReads(0);
      const previousPostId = broadcast()?.postId;
      if (previousPostId && previousPostId !== current.postId) {
        playbackFailures = 0;
        nextAutoReattachAtMs = 0;
        attachAttempt = 0;
        focusRetryOnUnavailable = false;
        viewerPaused = false;
        setPlayerLost(false);
      }
      setBroadcast(current);
      const nextState =
        current.state === "ended" && Date.now() >= current.replayUntilMs
          ? "expired"
          : current.replayPending ? "preparing" : "ready";
      if (
        nextState === "ready" &&
        !explicit &&
        state() === "unavailable" &&
        Date.now() < nextAutoReattachAtMs
      ) {
        return;
      }
      if (nextState === "expired" || nextState === "preparing") {
        focusRetryOnUnavailable = false;
      }
      setState(nextState);
      noteBehindLive();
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
    nextAutoReattachAtMs = 0;
    focusRetryOnUnavailable = true;
    viewerPaused = false;
    setState("loading");
    props.onRetry?.();
    void readBroadcast(true);
  };
  void readBroadcast(true);
  const metadataTimer = setInterval(() => void readBroadcast(), 2_000);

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
  const ensurePlayback = () => {
    if (!startupPlayback || !video || video.ended) return;
    if (video.paused) {
      // The browser reports "timeupdate" before "pause", so this can be the first sign of a pause.
      if (playbackAccepted) {
        startupPlayback = false;
        return;
      }
      void video.play().catch(() => undefined);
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
      nextAutoReattachAtMs = 0;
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
      void media.play().catch(() => undefined);
      return;
    }
    const last = seekable.length - 1;
    // Stop short of the end: playback at the very edge runs dry.
    const target = Math.max(seekable.start(last), seekable.end(last) - 12);
    if (Number.isFinite(target) && target > media.currentTime) media.currentTime = target;
  };
  // hls.js returns to the live edge by itself. The phone's own player stays
  // where the viewer paused or went back to, so there the page offers the way.
  const noteBehindLive = () => setBehindLive(
    !hls && !!video && video.seekable?.length > 0 && !video.ended &&
    measurements().firstPictureMs !== undefined && farBehind(video));
  const backToLive = () => {
    if (!video) return;
    viewerPaused = false;
    moveTowardLive(video);
    void video.play().catch(() => undefined);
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
    if (state() !== "ready" || broadcast()?.state !== "live" || viewerPaused || video.ended) return;
    if (!video.paused && !farBehind(video)) return;
    // Resume where the viewer is at once, and move only after a fresh read.
    void video.play().catch(() => undefined);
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
    attachAttempt += 1;
    document.addEventListener("visibilitychange", onVisibilityChange);
    const source = `/api/public/live/${current.postId}/${current.playlistPath}`;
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
        liveSyncDurationCount: 6,
        liveMaxLatencyDurationCount: 10,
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
          // buffer, the position and a user pause. Both kinds of retry share one limit.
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
      // Loading a new source pauses the video without the viewer asking.
      playbackAccepted = false;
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
      media.src = source;
      void media.play().catch(() => undefined);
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
  onCleanup(() => {
    disposed = true;
    clearTimeout(retryTimer);
    clearInterval(metadataTimer);
    clearPlayer();
  });
  const waitingCopy = (current: PublicLiveBroadcastView) =>
    current.state === "live"
      ? t("preparingVideo")
      : t("preparingRecording");
  const replaying = () => {
    const current = broadcast();
    return state() === "ready" && current?.state === "ended" ? current : undefined;
  };
  /** "Replay · 42 minutes", or "Replay" while its length is not known. */
  const replayLine = (current: PublicLiveBroadcastView) => {
    const minutes = liveMinutes(current);
    return minutes === undefined ? t("replay") : `${t("replay")} · ${new Intl.NumberFormat(locale, {
      style: "unit", unit: "minute", unitDisplay: "long",
    }).format(minutes)}`;
  };
  const availableUntil = (current: PublicLiveBroadcastView) => liveWatchStatusMessage(locale, "availableUntil", {
    time: new Date(current.replayUntilMs).toLocaleString(locale === "ar" ? "ar" : [], {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    }),
  });
  const goBack = () => (props.onBack ?? (() => history.back()))();
  /** A phone's way out of a page with nothing to watch. */
  const backFooter = () => (
    <div class="w-full border-t border-border-soft px-5 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] md:[@media(min-height:500px)]:hidden">
      <Button class="h-12 w-full" lang={statusAttrs.lang} dir={statusAttrs.dir} onClick={goBack} type="button" variant="outline">
        {t("backToCommunity")}
      </Button>
    </div>
  );
  const reconnectingMark = () => (
    <div
      role="status"
      lang={statusAttrs.lang}
      dir={statusAttrs.dir}
      class="inline-flex items-center gap-2.5 rounded-full bg-black/60 px-3 py-1.5 text-sm font-semibold leading-5 text-white"
    >
      <Spinner decorative />
      {t("reconnecting")}
    </div>
  );
  return (
    <main
      // A phone gives the picture the whole screen. On a computer it is a stage
      // on the page, with the title and the state below it.
      class={cn(
        "fixed inset-0 z-50 grid grid-rows-[auto_minmax(0,1fr)] bg-black text-white",
        "md:[@media(min-height:500px)]:grid-cols-[minmax(0,1fr)_auto] md:[@media(min-height:500px)]:grid-rows-[auto_auto_auto_auto] md:[@media(min-height:500px)]:content-start md:[@media(min-height:500px)]:gap-x-3 md:[@media(min-height:500px)]:gap-y-4 md:[@media(min-height:500px)]:overflow-y-auto md:[@media(min-height:500px)]:bg-background md:[@media(min-height:500px)]:px-8 md:[@media(min-height:500px)]:py-6",
        props.besideSidebar && "md:[@media(min-height:500px)]:start-[15.5rem]",
      )}
      data-live-watch
      data-live-watch-state={shown()}
      data-live-broadcast-state={broadcast()?.state ?? "loading"}
      data-first-picture-ms={measurements().firstPictureMs}
      data-camera-delay-ms={measurements().cameraDelayMs}
      data-stall-count={measurements().stalls}
    >
      <header class="z-10 flex h-14 items-center gap-2 bg-gradient-to-b from-black/80 to-transparent px-3 md:[@media(min-height:500px)]:contents">
        <Button
          aria-label="Back"
          class="size-10 rounded-full p-0 text-white hover:bg-white/10 md:[@media(min-height:500px)]:col-start-1 md:[@media(min-height:500px)]:row-start-1"
          onClick={goBack}
          type="button"
          variant="ghost"
        >
          <IconArrowLeft class="size-5" />
        </Button>
        <div class="min-w-0 flex-1 md:[@media(min-height:500px)]:col-start-1 md:[@media(min-height:500px)]:row-start-3">
          <Show when={shown() !== "gone"}>
            <Type as="h1" class="truncate text-white" variant="body-strong">
              {broadcast()?.title ?? "Live"}
            </Type>
          </Show>
          <Show when={state() === "ready" && !reconnecting() && broadcast()?.micOff}>
            <p
              role="status"
              class="flex w-fit items-center gap-1 text-[13px] font-semibold leading-4 text-white/85"
              lang={statusAttrs.lang}
              dir={statusAttrs.dir}
            >
              <span aria-hidden="true" class="relative grid size-3.5 place-items-center">
                <IconMicrophone class="size-3.5" />
                <span class="absolute h-4 w-px -rotate-45 bg-current" />
              </span>
              {t("micOff")}
            </p>
          </Show>
          <Show when={state() === "preparing"}>
            <p class="text-[13px] font-semibold leading-4 text-white/85" lang={statusAttrs.lang} dir={statusAttrs.dir}>
              {t("ended")}
            </p>
          </Show>
          <Show when={replaying()}>
            {(current) => (
              <p class="truncate text-[13px] font-semibold leading-4 text-white/85" lang={statusAttrs.lang} dir={statusAttrs.dir}>
                {replayLine(current())}
              </p>
            )}
          </Show>
        </div>
        <Show when={shown() !== "gone" && !reconnecting() && broadcast()?.state === "live"}>
          <div class="flex items-center gap-2 rounded-full bg-black/55 px-3 py-1 text-sm md:[@media(min-height:500px)]:col-start-2 md:[@media(min-height:500px)]:row-start-3 md:[@media(min-height:500px)]:self-center">
            <Show
              when={!broadcast()?.interrupted}
              fallback={
                <span role="status" lang={statusAttrs.lang} dir={statusAttrs.dir}>
                  {t("interrupted")}
                </span>
              }
            >
              <span class="size-2 rounded-full bg-red-500" aria-hidden="true" /> Live
            </Show>
          </div>
        </Show>
        <Show when={publicReport(broadcast()?.reportUrl).reportUrl}>
          {(href) => (
            <a class="shrink-0 py-2 text-sm underline md:[@media(min-height:500px)]:col-start-2 md:[@media(min-height:500px)]:row-start-1 md:[@media(min-height:500px)]:justify-self-end" href={href()} target="_blank" rel="noopener noreferrer">
              Report
            </a>
          )}
        </Show>
      </header>
      <Show
        when={state() === "ready" && broadcast() ? broadcast() : undefined}
        fallback={
          <section class={cn("grid grid-rows-[minmax(0,1fr)_auto] text-center", stage, shown() === "gone" && "md:[@media(min-height:500px)]:bg-transparent")}>
            <div class="grid max-w-sm place-content-center justify-items-center gap-4 place-self-center p-6">
              <Show when={shown() === "loading"}>
                <div
                  role="status"
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                  class="grid justify-items-center gap-4"
                >
                  <span class="size-10 animate-spin rounded-full border-2 border-white/20 border-t-white" aria-hidden="true" />
                  <Type as="p" class="text-white" variant="body">{t("loadingPost")}</Type>
                </div>
              </Show>
              <Show when={state() === "preparing"}>
                <div
                  role="status"
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                  class="grid justify-items-center gap-4"
                >
                  <span class="size-14 animate-spin rounded-full border-4 border-border border-t-primary" aria-hidden="true" />
                  <div class="grid gap-2">
                    <Type as="h2" class="text-xl font-semibold leading-7 text-white" variant="h2">{t("preparingReplay")}</Type>
                    <Type as="p" class="text-muted-foreground" variant="body">{t("showsWhenReady")}</Type>
                  </div>
                </div>
              </Show>
              <Show when={state() === "expired"}>
                <div
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                  class="grid justify-items-center gap-2"
                >
                  <Type as="h2" class="text-white" variant="h2">{t("replayUnavailable")}</Type>
                  <Type as="p" class="text-white/80" variant="caption">{t("replayEnded")}</Type>
                </div>
              </Show>
              <Show when={shown() === "gone"}>
                <ErrorState
                  page
                  headingLevel="h1"
                  tone="calm"
                  title={t("postGone")}
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                />
              </Show>
              <Show when={shown() === "unavailable"}>
                <Show when={!reconnecting()} fallback={reconnectingMark()}>
                  <div
                    role="alert"
                    lang={statusAttrs.lang}
                    dir={statusAttrs.dir}
                    class="grid justify-items-center gap-2"
                  >
                    <Type as="h2" class="text-white" variant="h2">{t("postUnavailable")}</Type>
                    <Type as="p" class="text-white/80" variant="caption">{t("postLoadFailed")}</Type>
                  </div>
                </Show>
                <Button
                  class="border-white/30 bg-white/10 text-white hover:bg-white/20"
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                  onClick={retry}
                  ref={(element) => {
                    retryButton = element;
                  }}
                  type="button"
                  variant="outline"
                >
                  {t("tryAgain")}
                </Button>
              </Show>
            </div>
            <Show when={state() === "preparing" || state() === "expired"}>{backFooter()}</Show>
          </section>
        }
      >
        {(current) => (
          <section class={cn("relative", stage)} aria-label={current().state === "live" ? "Watch live" : "Watch replay"}>
            <video
              autoplay
              class="h-full w-full object-contain"
              controls
              muted={muted()}
              playsinline
              ref={(element) => {
                video = element;
                element.addEventListener("waiting", () =>
                  publishMeasurements({ stalls: measurements().stalls + 1 })
                );
                element.addEventListener("pause", () => {
                  startupPlayback = false;
                  if (document.visibilityState === "hidden") return;
                  viewerPaused = true;
                  pausedAtMs = performance.now();
                });
                element.addEventListener("play", () => { viewerPaused = false; });
                element.addEventListener("playing", () => {
                  startupPlayback = false;
                  viewerPaused = false;
                });
                for (const event of ["loadeddata", "canplay", "playing", "timeupdate"])
                  element.addEventListener(event, () => {
                    ensurePlayback();
                    measureFrame();
                  });
                for (const event of ["timeupdate", "seeked", "pause"])
                  element.addEventListener(event, noteBehindLive);
              }}
            />
            <div class="pointer-events-none absolute inset-x-0 top-0 grid place-items-center p-8">
              <Show when={!reconnecting() && measurements().firstPictureMs === undefined}>
                <div
                  role="status"
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                  class="grid justify-items-center gap-3 rounded-2xl bg-black/55 p-5 text-center backdrop-blur"
                >
                  <span class="size-8 animate-spin rounded-full border-2 border-white/20 border-t-white" aria-hidden="true" />
                  <Type as="p" class="text-white" variant="body">{waitingCopy(current())}</Type>
                </div>
              </Show>
            </div>
            <Show when={reconnecting()}>
              <div class="pointer-events-none absolute inset-0 grid place-items-center">{reconnectingMark()}</div>
            </Show>
            <Show when={behindLive() && !reconnecting() && current().state === "live" && !current().interrupted}>
              {/* Above the player's own controls, whose Play stands in the middle. */}
              <div class="pointer-events-none absolute inset-x-0 bottom-20 grid place-items-center">
                <Button
                  class="pointer-events-auto h-11 gap-2.5 rounded-full bg-black/70 px-4 text-[15px] font-semibold leading-5 text-white hover:bg-black/80"
                  lang={statusAttrs.lang}
                  dir={statusAttrs.dir}
                  onClick={backToLive}
                  type="button"
                  variant="ghost"
                >
                  <svg aria-hidden="true" class="size-[18px] rtl:-scale-x-100" fill="currentColor" viewBox="0 0 256 256">
                    <path d="M200,32a8,8,0,0,0-8,8v69.23L72.43,34.45A15.95,15.95,0,0,0,48,47.88V208.12a16,16,0,0,0,24.43,13.43L192,146.77V216a8,8,0,0,0,16,0V40A8,8,0,0,0,200,32ZM64,207.93V48.05l127.84,80Z" />
                  </svg>
                  {t("backToLive")}
                </Button>
              </div>
            </Show>
            {/* Away from the browser's own controls along the bottom. */}
            <div class="absolute right-2 top-2">
              <Button
                class="size-11 rounded-full bg-black/40 p-0 text-white hover:bg-black/60"
                onClick={() => {
                  const nextMuted = !muted();
                  if (video) video.muted = nextMuted;
                  setMuted(nextMuted);
                  void video?.play().catch(() => undefined);
                }}
                type="button"
                variant="ghost"
              >
                <svg aria-hidden="true" class="size-6" fill="currentColor" viewBox="0 0 256 256">
                  <path d={muted() ? SOUND_OFF : SOUND_ON} />
                </svg>
                <span class="sr-only">{muted() ? "Unmute" : "Mute"}</span>
              </Button>
            </div>
          </section>
        )}
      </Show>
      <Show when={replaying()}>
        {(current) => (
          <p class="px-4 py-3 text-sm leading-5 text-white/70 md:[@media(min-height:500px)]:col-span-2 md:[@media(min-height:500px)]:row-start-4 md:[@media(min-height:500px)]:p-0" lang={statusAttrs.lang} dir={statusAttrs.dir}>
            {availableUntil(current())}
          </p>
        )}
      </Show>
    </main>
  );
}
