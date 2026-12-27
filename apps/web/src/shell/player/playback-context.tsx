import {
  createContext,
  createEffect,
  createSignal,
  onCleanup,
  useContext,
  untrack,
} from "solid-js";
import type { Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { SongPlaybackGrant } from "../playback-access.ts";
import { liveStatusLocale } from "../../live-status-locale.ts";
import {
  playbackStatusCatalog,
  playbackStatusMessage,
  type PlaybackStatusKey,
} from "./playback-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { createPlaybackAccessCache } from "./access-cache.ts";
import {
  mediaFacts,
  pauseMedia,
  registerPlaybackPause,
  seekMedia,
} from "./media-state.ts";

type PlayerGrant = Omit<SongPlaybackGrant, "expires_at" | "renew_after"> & {
  readonly expires_at?: number;
  readonly renew_after?: number;
};

const playbackMessageKeys = {
  access: { short: "accessShort", detail: "accessDetail" },
  audio: { short: "audioShort", detail: "audioDetail" },
  blocked: { short: "blockedShort", detail: "blockedDetail" },
  seek: { short: "seekShort", detail: "seekDetail" },
} as const satisfies Record<
  "access" | "audio" | "blocked" | "seek",
  { readonly short: PlaybackStatusKey; readonly detail: PlaybackStatusKey }
>;

export type PlaybackIssue = keyof typeof playbackMessageKeys;

const enPlayback = playbackStatusCatalog("en");

export const playbackMessages = {
  access: {
    short: enPlayback.accessShort,
    detail: enPlayback.accessDetail,
  },
  audio: {
    short: enPlayback.audioShort,
    detail: enPlayback.audioDetail,
  },
  blocked: {
    short: enPlayback.blockedShort,
    detail: enPlayback.blockedDetail,
  },
  seek: {
    short: enPlayback.seekShort,
    detail: enPlayback.seekDetail,
  },
};

export function playbackMessage(
  issue: PlaybackIssue,
  variant: "short" | "detail",
  locale: LocaleCode = liveStatusLocale(),
): string {
  return playbackStatusMessage(locale, playbackMessageKeys[issue][variant]);
}

export interface PersistentPlaybackTrack {
  readonly postId: string;
  readonly reader: (postId: string) => Promise<SongPlaybackGrant>;
  readonly audio: HTMLAudioElement;
  readonly busy: Accessor<boolean>;
  readonly playing: Accessor<boolean>;
  readonly waiting: Accessor<boolean>;
  readonly stalled: Accessor<boolean>;
  readonly position: Accessor<number | undefined>;
  readonly duration: Accessor<number | undefined>;
  readonly issue: Accessor<keyof typeof playbackMessages | undefined>;
  readonly canSeek: Accessor<boolean>;
  readonly play: () => void;
  readonly pause: () => void;
  readonly seek: (ms: number) => void;
  readonly retry: () => void;
}

export interface SongPlaybackContextValue {
  readonly active: Accessor<PersistentPlaybackTrack | null>;
  readonly match: (
    postId: string,
    reader: (postId: string) => Promise<SongPlaybackGrant>,
  ) => PersistentPlaybackTrack | null;
  readonly attach: (track: PersistentPlaybackTrack, host: HTMLElement) => void;
  readonly park: (track: PersistentPlaybackTrack, host: HTMLElement) => void;
  readonly activateAndPlay: (options: {
    postId: string;
    title: string;
    reader: (postId: string) => Promise<SongPlaybackGrant>;
    cacheAccess?: boolean;
    now?: () => number;
    crossOrigin?: "anonymous" | "use-credentials";
    host?: HTMLElement;
  }) => PersistentPlaybackTrack;
  readonly stop: () => void;
}

const SongPlaybackContext = createContext<SongPlaybackContextValue | null>(
  null,
);

/** Atomic DOM move preserves active media playback in Chromium without pausing. */
function moveNode(parent: HTMLElement, child: Node) {
  if (child.parentNode === parent) return;
  const target = parent as HTMLElement & {
    moveBefore?: (node: Node, child: Node | null) => void;
  };
  if (
    typeof target.moveBefore === "function" &&
    child.ownerDocument === parent.ownerDocument &&
    child.isConnected &&
    parent.isConnected
  ) {
    try {
      target.moveBefore(child, null);
      return;
    } catch {
      /* Fall back to appendChild when atomic move is unsupported for this pair. */
    }
  }
  const media = child instanceof HTMLAudioElement ? child : null;
  const wasPlaying = media !== null && !media.paused && !media.ended;
  parent.appendChild(child);
  if (wasPlaying && media && media.paused) {
    void media.play().catch(() => {});
  }
}

const sharedAccessCache = createPlaybackAccessCache();

export function createTrackSession(
  options: {
    postId: string;
    title: string;
    reader: (postId: string) => Promise<SongPlaybackGrant>;
    cacheAccess?: boolean;
    now?: () => number;
    crossOrigin?: "anonymous" | "use-credentials";
    parking?: HTMLElement;
  },
  access = sharedAccessCache,
) {
  const audio = document.createElement("audio");
  audio.hidden = true;
  audio.preload = "metadata";
  audio.setAttribute("aria-label", "Audio for " + options.title);
  if (options.crossOrigin) audio.crossOrigin = options.crossOrigin;
  // Set CORS before src, including when a cached track starts a range read.
  function loadSource(source: SongPlaybackGrant) {
    if (source.anonymous) audio.crossOrigin = "anonymous";
    audio.src = source.playback_url;
  }
  options.parking?.appendChild(audio);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resumeAt = 0;
  let shouldResume = false;
  let playAttempt = 0;

  const now = () => Math.floor((options.now?.() ?? Date.now()) / 1000);
  const [busy, setBusy] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [stalled, setStalled] = createSignal(false);
  const [waiting, setWaiting] = createSignal(false);
  const [position, setPosition] = createSignal<number>();
  const [duration, setDuration] = createSignal<number>();
  const [issue, setIssue] = createSignal<keyof typeof playbackMessages>();
  const [grant, setGrant] = createSignal<PlayerGrant | undefined>(
    options.cacheAccess === false
      ? undefined
      : access.read(options.reader, options.postId, now()),
  );

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const updateFacts = () => {
    if (disposed) return;
    const facts = mediaFacts(audio);
    setPosition(facts.position);
    setDuration(facts.duration);
  };
  const schedule = () => {
    clearTimer();
    const current = grant();
    if (!current || disposed || current.renew_after === undefined) return;
    if (now() >= current.renew_after) {
      void renew();
      return;
    }
    timer = setTimeout(
      () => {
        if (!disposed && !audio.paused) void renew();
      },
      Math.max(1, (current.renew_after - now()) * 1000),
    );
  };
  function waitToPlay(resume: () => void, fromGesture = false) {
    const wait = globalThis.window?.pirateMediaWait?.(fromGesture ? audio : undefined);
    if (!wait) return false;
    const attempt = ++playAttempt;
    shouldResume = true;
    setWaiting(true);
    void wait.then(() => {
      if (!disposed && attempt === playAttempt && shouldResume) resume();
    }, () => {});
    return true;
  }
  const startAudio = () => {
    if (waitToPlay(startAudio)) return;
    const attempt = ++playAttempt;
    shouldResume = false;
    setWaiting(true);
    void audio.play().catch((error: unknown) => {
      if (disposed || attempt !== playAttempt) return;
      setWaiting(false);
      setStalled(false);
      setPlaying(false);
      setIssue(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "blocked"
          : "audio",
      );
    });
  };
  const renew = async (fromGesture = false): Promise<void> => {
    if (busy() || disposed) return;
    clearTimer();
    ++playAttempt;
    setStalled(false);
    const retrying = issue() !== undefined;
    setIssue(undefined);
    const cached =
      options.cacheAccess === false
        ? undefined
        : access.read(options.reader, options.postId, now());
    if (cached !== undefined) {
      resumeAt = audio.currentTime || 0;
      shouldResume = true;
      setWaiting(true);
      if (grant() !== cached) setGrant(cached);
      if (audio.src !== cached.playback_url) loadSource(cached);
      if (retrying) {
        audio.load();
        return;
      }
      if (audio.readyState > 0) startAudio();
      return;
    }
    setBusy(true);
    resumeAt = audio.currentTime || 0;
    const previousSource = audio.currentSrc || audio.src;
    shouldResume = true;
    audio.pause();
    if (fromGesture && !previousSource) audio.load();
    setWaiting(true);
    try {
      const response = await options.reader(options.postId);
      const next: PlayerGrant = {
        ...response,
        expires_at:
          response.expires_at === undefined
            ? undefined
            : Number(response.expires_at),
        renew_after:
          response.renew_after === undefined
            ? undefined
            : Number(response.renew_after),
      };
      const url = new URL(next.playback_url);
      if (
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && url.origin === location.origin)) ||
        url.username ||
        url.password ||
        ((next.expires_at !== undefined || next.renew_after !== undefined) &&
          (!Number.isFinite(next.expires_at) ||
            !Number.isFinite(next.renew_after) ||
            next.renew_after! <= now() ||
            next.expires_at! <= next.renew_after!))
      )
        throw new Error("Invalid playback grant");
      // The network can change while the reader obtains a grant.
      const wait = globalThis.window?.pirateMediaWait?.();
      if (wait) await wait;
      if (options.cacheAccess !== false)
        access.publish(options.reader, options.postId, next);
      if (disposed) return;
      setGrant(next);
      if (audio.src !== next.playback_url) {
        loadSource(next);
      } else if (previousSource === next.playback_url) {
        audio.load();
      }
    } catch {
      if (!disposed) {
        setStalled(false);
        shouldResume = false;
        setWaiting(false);
        setPlaying(false);
        setGrant(undefined);
        setIssue("access");
      }
    } finally {
      if (!disposed) setBusy(false);
    }
  };

  const onLoadedMetadata = () => {
    if (disposed) return;
    updateFacts();
    if (Number.isFinite(audio.duration))
      audio.currentTime = Math.min(resumeAt, Math.max(0, audio.duration));
    if (shouldResume) startAudio();
  };
  const onPlaying = () => {
    if (disposed || audio.paused) return;
    setStalled(false);
    if (issue() === "seek") setIssue(undefined);
    setPlaying(true);
    setWaiting(false);
    updateFacts();
    schedule();
  };
  const onPlayEvent = () => {
    if (disposed || audio.paused) return;
    for (const media of document.querySelectorAll<HTMLMediaElement>(
      "audio, video",
    ))
      if (media !== audio) pauseMedia(media);
  };
  const onWaiting = () => {
    if (!disposed && !audio.paused) setWaiting(true);
  };
  const onStalled = () => {
    if (!disposed && (shouldResume || waiting())) setStalled(true);
  };
  const onPause = () => {
    if (disposed || (!audio.paused && !audio.ended)) return;
    setPlaying(false);
    setWaiting(shouldResume);
    setStalled(false);
    clearTimer();
    updateFacts();
  };
  const onEmptied = () => {
    if (disposed) return;
    setPlaying(false);
    setWaiting(shouldResume);
    setPosition(undefined);
    setDuration(undefined);
  };
  const onError = () => {
    if (disposed) return;
    ++playAttempt;
    shouldResume = false;
    setStalled(false);
    clearTimer();
    setPlaying(false);
    setWaiting(false);
    setIssue("audio");
  };

  audio.addEventListener("loadedmetadata", onLoadedMetadata);
  audio.addEventListener("durationchange", updateFacts);
  audio.addEventListener("timeupdate", updateFacts);
  audio.addEventListener("playing", onPlaying);
  audio.addEventListener("play", onPlayEvent);
  audio.addEventListener("waiting", onWaiting);
  audio.addEventListener("stalled", onStalled);
  audio.addEventListener("pause", onPause);
  audio.addEventListener("ended", onPause);
  audio.addEventListener("seeked", updateFacts);
  audio.addEventListener("emptied", onEmptied);
  audio.addEventListener("error", onError);

  const unsubscribe = access.subscribe(
    options.reader,
    options.postId,
    (next) => {
      if (!disposed && options.cacheAccess !== false) {
        setGrant(next);
        // A packed player attaches the cached source only through play().
        if (!globalThis.window?.pirateMediaWait && audio.src !== next.playback_url) loadSource(next);
      }
    },
  );

  // The cache can outlive an audio element, including A → B → A.
  const initial = untrack(grant);
  if (initial && !globalThis.window?.pirateMediaWait) loadSource(initial);

  const play = () => {
    if (disposed || waitToPlay(play, true)) return;
    if (busy()) {
      shouldResume = true;
      setWaiting(true);
      return;
    }
    const current = grant();
    if (
      !current ||
      !audio.src ||
      (current.renew_after !== undefined && current.renew_after <= now()) ||
      (issue() && issue() !== "blocked")
    ) {
      void renew(true);
      return;
    }
    setIssue(undefined);
    startAudio();
  };
  const pause = () => {
    if (disposed) return;
    ++playAttempt;
    shouldResume = false;
    setWaiting(false);
    setStalled(false);
    setPlaying(false);
    clearTimer();
    audio.pause();
  };
  const unregister = registerPlaybackPause(audio, pause);
  const seek = (ms: number) => {
    if (disposed) return;
    try {
      if (seekMedia(audio, ms)) {
        resumeAt = audio.currentTime;
        if (issue() === "seek") setIssue(undefined);
        updateFacts();
      }
    } catch {
      setIssue("seek");
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimer();
    unsubscribe();
    unregister();
    audio.removeEventListener("loadedmetadata", onLoadedMetadata);
    audio.removeEventListener("durationchange", updateFacts);
    audio.removeEventListener("timeupdate", updateFacts);
    audio.removeEventListener("playing", onPlaying);
    audio.removeEventListener("play", onPlayEvent);
    audio.removeEventListener("waiting", onWaiting);
    audio.removeEventListener("stalled", onStalled);
    audio.removeEventListener("pause", onPause);
    audio.removeEventListener("ended", onPause);
    audio.removeEventListener("seeked", updateFacts);
    audio.removeEventListener("emptied", onEmptied);
    audio.removeEventListener("error", onError);
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    audio.remove();
  };

  const track: PersistentPlaybackTrack = {
    postId: options.postId,
    reader: options.reader,
    audio,
    busy,
    playing,
    waiting,
    stalled,
    position,
    duration,
    issue,
    canSeek: () =>
      duration() !== undefined && grant() !== undefined && issue() !== "audio",
    play,
    pause,
    seek,
    retry: play,
  };

  return { track, dispose };
}

/**
 * Keeps one live HTMLAudioElement across Feed -> Detail -> Back navigation
 * within the same community scope. Disposes immediately when scopeKey changes
 * or when the provider unmounts (e.g. reload or switching communities).
 */
export function SongPlaybackProvider(props: {
  scopeKey: string;
  children: JSX.Element;
}) {
  let parking: HTMLDivElement | undefined;
  let currentDispose: (() => void) | undefined;
  const [active, setActive] = createSignal<PersistentPlaybackTrack | null>(
    null,
  );

  const stop = () => {
    currentDispose?.();
    currentDispose = undefined;
    setActive(null);
  };

  createEffect(
    () => props.scopeKey,
    (_, previous) => {
      if (previous !== undefined) stop();
    },
  );
  onCleanup(() => currentDispose?.());

  const value: SongPlaybackContextValue = {
    active,
    match: (postId, reader) => {
      const current = active();
      return current && current.postId === postId && current.reader === reader
        ? current
        : null;
    },
    // The caller already tracks match(). These moves only need a snapshot
    // to guard against a stale effect or cleanup moving a replaced track.
    attach: (track, host) => {
      if (untrack(active) === track) moveNode(host, track.audio);
    },
    park: (track, host) => {
      if (
        untrack(active) === track &&
        parking &&
        track.audio.parentNode === host
      ) {
        moveNode(parking, track.audio);
      }
    },
    activateAndPlay: (options) => {
      const existing = active();
      if (
        existing &&
        existing.postId === options.postId &&
        existing.reader === options.reader
      ) {
        if (options.host) moveNode(options.host, existing.audio);
        existing.play();
        return existing;
      }
      stop();
      if (!parking) throw new Error("SongPlaybackProvider parking unavailable");
      const session = createTrackSession({ ...options, parking });
      currentDispose = session.dispose;
      setActive(session.track);
      if (options.host) moveNode(options.host, session.track.audio);
      session.track.play();
      return session.track;
    },
    stop,
  };

  return (
    <SongPlaybackContext value={value}>
      <div
        ref={(el: HTMLDivElement) => {
          parking = el;
        }}
        data-audio-parking
        hidden
      />
      {props.children}
    </SongPlaybackContext>
  );
}

export function useSongPlayback() {
  return useContext(SongPlaybackContext);
}
