// URL-only feed surface adapted from @pirate/web-solid-ui c7cb8783,
// patterns/engagement/vertical-feed/video-player.tsx.
import { createEffect, createSignal, flush, onCleanup, Show, untrack } from "solid-js";
import { IconPlay, Spinner, cn } from "../design-system.ts";
import { claimEarlyVideo } from "../live/early-read.ts";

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
  const initialUrl = untrack(() => props.videoUrl);
  const adopted = claimEarlyVideo(initialUrl);
  const video: HTMLVideoElement = adopted ?? document.createElement("video");
  let slot!: HTMLDivElement;
  video.className = "absolute inset-0 z-20 h-full w-full object-cover";
  video.loop = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.tabIndex = -1;
  video.preload = untrack(() => (props.priorityLoad ? "auto" : "metadata"));
  video.muted = untrack(() => props.isMuted);

  const [loading, setLoading] = createSignal(true, { ownedWrite: true });
  const [failed, setFailed] = createSignal(false, { ownedWrite: true });
  let generation = 0;
  let pending = false;
  let ready = false; // DOM events can run before the loading signal has flushed.
  let inUserGesture = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onLoadedMetadata = () => {
    ready = true;
    setLoading(false);
    if (untrack(() => props.isPlaying)) void play();
  };
  const onError = () => {
    ready = false;
    cancel();
    setFailed(true);
    setLoading(false);
  };
  video.addEventListener("loadedmetadata", onLoadedMetadata);
  video.addEventListener("error", onError);

  // Rejections from a prior source, user pause or swipe must never start
  // another attempt or change the controls on the current video.
  function cancel() {
    generation++;
    if (video && (pending || timer !== undefined || !video.paused)) video.pause();
    clearTimeout(timer);
    timer = undefined;
    pending = false;
  }
  onCleanup(() => {
    disposed = true;
    cancel();
    video.removeEventListener("loadedmetadata", onLoadedMetadata);
    video.removeEventListener("error", onError);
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
      } else if (video.readyState >= 1) {
        ready = true;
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
      }
      return;
    }
    // A list that is read again brings the same video in a new object. Only one
    // that failed is loaded again.
    if (url === before && !untrack(failed)) return;
    cancel();
    ready = false;
    setLoading(true);
    setFailed(false);
    video.muted = untrack(() => props.isMuted);
    video.src = url;
    video.load();
  });
  createEffect(() => props.isPlaying, playing => {
    if (!playing) cancel();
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
            else void play(); // Keep play within the browser's user gesture.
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
        <div class="absolute inset-0 z-40 flex items-center justify-center bg-black/80 text-white" role="alert">
          Playback error
        </div>
      </Show>
    </div>
  );
}
