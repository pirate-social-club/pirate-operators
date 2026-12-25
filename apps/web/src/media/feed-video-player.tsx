// URL-only feed surface adapted from @pirate/web-solid-ui c7cb8783,
// patterns/engagement/vertical-feed/video-player.tsx.
import { createEffect, createSignal, flush, onCleanup, Show, untrack } from "solid-js";
import { IconPlay, Spinner, cn } from "../design-system.ts";
import { claimEarlyVideo } from "../live/early-read.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";

const retryWords = {
  en: "Tap to try again",
  ar: "اضغط للمحاولة مرة أخرى",
} as const;

interface Props {
  readonly videoUrl: string;
  readonly isPlaying: boolean;
  readonly isMuted: boolean;
  readonly priorityLoad: boolean;
  readonly onTogglePlay: () => void;
  readonly onPlayFailed?: () => void;
  readonly onMutedFallback?: () => void;
  /** Where the video was left, seen until its own first frame covers it. */
  readonly picture?: HTMLCanvasElement;
}

const retryDelays = [100, 250];

export function FeedVideoPlayer(props: Props) {
  let slot!: HTMLDivElement;
  const initialUrl = untrack(() => props.videoUrl);
  const prewarmed = untrack(() => props.priorityLoad)
    ? claimEarlyVideo(initialUrl)
    : undefined;
  const adopted = prewarmed !== undefined;
  const video = prewarmed ?? document.createElement("video");
  video.className = "absolute inset-0 z-20 h-full w-full object-cover";
  video.loop = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.tabIndex = -1;
  video.muted = untrack(() => props.isMuted);
  video.preload = untrack(() => (props.priorityLoad ? "auto" : "metadata"));

  const locale = liveStatusLocale();
  const [loading, setLoading] = createSignal(true, { ownedWrite: true });
  const [failed, setFailed] = createSignal(false, { ownedWrite: true });
  let disposed = false;
  let generation = 0;
  let pending = false;
  let ready = false; // DOM events can run before the loading signal has flushed.
  let inUserGesture = false;
  let autoRetried = false;
  let adoptedPending = adopted;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onLoadedMetadata = () => {
    adoptedPending = false;
    ready = true;
    autoRetried = false;
    setLoading(false);
    if (untrack(() => props.isPlaying)) void play();
  };
  const onError = () => {
    adoptedPending = false;
    ready = false;
    cancel();
    setFailed(true);
    setLoading(false);
  };
  function recoverAdoptedIdle() {
    if (
      disposed ||
      !adoptedPending ||
      ready ||
      untrack(failed) ||
      !video.isConnected ||
      !untrack(() => props.isPlaying) ||
      document.visibilityState === "hidden" ||
      video.error ||
      video.readyState !== 0 ||
      video.networkState !== HTMLMediaElement.NETWORK_IDLE
    ) {
      return false;
    }
    const url = untrack(() => props.videoUrl);
    if (url !== initialUrl) {
      adoptedPending = false;
      return false;
    }
    adoptedPending = false;
    autoRetried = false;
    loadVideo(url);
    return true;
  }
  const onSuspend = () => {
    recoverAdoptedIdle();
  };
  video.addEventListener("loadedmetadata", onLoadedMetadata);
  video.addEventListener("error", onError);
  video.addEventListener("suspend", onSuspend);

  // Rejections from a prior source, user pause or swipe must never start
  // another attempt or change the controls on the current video.
  function cancel() {
    generation++;
    if (pending || timer !== undefined || !video.paused) video.pause();
    clearTimeout(timer);
    timer = undefined;
    pending = false;
  }
  function loadVideo(url: string) {
    adoptedPending = false;
    cancel();
    ready = false;
    setLoading(true);
    setFailed(false);
    video.muted = untrack(() => props.isMuted);
    video.src = url;
    video.load();
  }
  function autoRetry() {
    if (!failed() || autoRetried || !untrack(() => props.isPlaying)) return;
    if (document.visibilityState === "hidden" || navigator.onLine === false) return;
    autoRetried = true;
    loadVideo(untrack(() => props.videoUrl));
  }
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    if (!recoverAdoptedIdle()) autoRetry();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    if (!recoverAdoptedIdle()) autoRetry();
  };
  window.addEventListener("online", autoRetry);
  window.addEventListener("pageshow", onPageShow);
  document.addEventListener("visibilitychange", onVisible);
  onCleanup(() => {
    disposed = true;
    window.removeEventListener("online", autoRetry);
    window.removeEventListener("pageshow", onPageShow);
    document.removeEventListener("visibilitychange", onVisible);
    video.removeEventListener("loadedmetadata", onLoadedMetadata);
    video.removeEventListener("error", onError);
    video.removeEventListener("suspend", onSuspend);
    cancel();
    // Out of the page alone, it would go on downloading. Later in this turn,
    // so whoever is leaving can still take a picture of it.
    queueMicrotask(() => {
      video.removeAttribute("src");
      video.load();
    });
  });

  async function play(attempt = 0) {
    if (!video || !video.paused || pending || timer !== undefined) return;
    if (!untrack(() => props.isPlaying) || !ready) return;
    const current = generation;
    const fromGesture = inUserGesture;
    const wantedMuted = untrack(() => props.isMuted);
    video.muted = wantedMuted;
    pending = true;
    try {
      await video.play();
    } catch (error) {
      if (current !== generation || !props.isPlaying || !video.paused) return;
      const errorName =
        typeof error === "object" && error !== null && "name" in error
          ? String(error.name)
          : "";
      if (errorName === "AbortError" && attempt < retryDelays.length) {
        timer = setTimeout(() => {
          timer = undefined;
          if (current === generation && props.isPlaying) void play(attempt + 1);
        }, retryDelays[attempt]);
      } else if (
        errorName === "NotAllowedError" &&
        !wantedMuted &&
        !fromGesture &&
        props.onMutedFallback
      ) {
        video.muted = true;
        try {
          await video.play();
          if (current === generation && props.isPlaying) {
            props.onMutedFallback();
          }
        } catch {
          if (current === generation && props.isPlaying && video.paused) {
            props.onPlayFailed?.();
          }
        }
      } else {
        props.onPlayFailed?.();
      }
    } finally {
      if (current === generation) pending = false;
    }
  }

  createEffect(() => props.isMuted, muted => { video.muted = muted; });
  createEffect(() => props.priorityLoad, priority => {
    video.preload = priority ? "auto" : "metadata";
  });
  createEffect(() => props.videoUrl, (url, before) => {
    // Attach inside the effect once Solid has moved the template host into
    // `document`; inserting into a cloned <template> node adopts the video
    // into the inert template document and aborts its in-flight range request.
    if (video.parentNode !== slot) slot.appendChild(video);
    // Adopted early video already started this exact URL: keep its single range
    // request and synchronize state/events now that the element is mounted.
    // Defer synthetic events one microtask so Solid commits MediaFeed's active()
    // before onFirstFrame runs (preserving onShown and next-video preloading).
    if (before === undefined && adopted && url === initialUrl) {
      video.muted = untrack(() => props.isMuted);
      if (video.error) {
        onError();
        const errorGen = generation;
        queueMicrotask(() => {
          if (!disposed && video.isConnected && generation === errorGen && video.error) {
            video.dispatchEvent(new Event("error"));
          }
        });
        return;
      }
      if (video.readyState >= 1) {
        adoptedPending = false;
        ready = true;
        autoRetried = false;
        setLoading(false);
        const readyGen = generation;
        if (video.readyState >= 2) {
          queueMicrotask(() => {
            if (
              !disposed &&
              video.isConnected &&
              generation === readyGen &&
              video.readyState >= 2
            ) {
              video.dispatchEvent(new Event("loadeddata"));
            }
          });
        }
        if (untrack(() => props.isPlaying)) void play();
        return;
      }
      if (video.networkState === HTMLMediaElement.NETWORK_IDLE) {
        recoverAdoptedIdle();
      }
      return;
    }
    // A list that is read again brings the same video in a new object. Only one
    // that failed is loaded again.
    if (url === before && !untrack(failed)) return;
    autoRetried = false;
    loadVideo(url);
  });
  createEffect(() => props.isPlaying, (playing, before) => {
    if (!playing) cancel();
    else if (before !== undefined && untrack(failed)) autoRetry();
    else if (untrack(failed)) return;
    else if (before !== undefined && !inUserGesture && recoverAdoptedIdle()) return;
    else void play();
  });

  return (
    <div class="relative h-full w-full bg-black">
      <Show when={failed() ? undefined : props.picture}>
        {(picture) => (
          <div class="absolute inset-0 z-10 [&>canvas]:h-full [&>canvas]:w-full [&>canvas]:object-cover" aria-hidden="true" data-video-picture>
            {picture()}
          </div>
        )}
      </Show>
      <div ref={slot} class="contents" />
      <button
        type="button"
        disabled={failed()}
        aria-label={props.isPlaying ? "Pause video" : "Play video"}
        class={cn("group absolute inset-0 z-30 flex cursor-pointer items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white", !props.isPlaying && "bg-black/20 hover:bg-black/30")}
        onClick={event => {
          event.stopPropagation();
          const wasPlaying = props.isPlaying;
          inUserGesture = true;
          try {
            props.onTogglePlay();
            flush();
            if (wasPlaying) cancel();
            else if (
              !ready &&
              !video.error &&
              video.readyState === 0 &&
              video.networkState === HTMLMediaElement.NETWORK_IDLE
            ) {
              autoRetried = false;
              loadVideo(untrack(() => props.videoUrl));
            } else {
              void play(); // Keep play within the browser's user gesture.
            }
          } finally {
            inUserGesture = false;
          }
        }}
      >
        <Show when={!props.isPlaying}>
          <span class="flex size-20 items-center justify-center rounded-full bg-black/40 backdrop-blur-sm group-hover:bg-black/50">
            <IconPlay class="ml-1 size-10 text-white" />
          </span>
        </Show>
      </button>
      <Show when={loading() && props.isPlaying}>
        <div class="pointer-events-none absolute inset-0 z-30 flex items-center justify-center">
          <Spinner size="lg" class="size-16 text-white" decorative />
        </div>
      </Show>
      <Show when={failed()}>
        <div role="alert" class="absolute inset-0 z-40 flex items-center justify-center bg-black/80">
          <button
            type="button"
            class="flex h-full w-full cursor-pointer items-center justify-center text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white"
            onClick={event => {
              event.stopPropagation();
              autoRetried = false;
              loadVideo(untrack(() => props.videoUrl));
            }}
          >
            <span {...liveStatusLocaleAttrs(locale)}>
              {retryWords[locale]}
            </span>
          </button>
        </div>
      </Show>
    </div>
  );
}
