import {
  createContext,
  createEffect,
  createSignal,
  onCleanup,
  useContext,
  untrack,
  type Accessor,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import type { SongPlaybackGrant } from "../playback-access.ts";
import type { createTrackSession, PersistentPlaybackTrack } from "./track-session.ts";

export interface SongPlaybackContextValue {
  readonly active: Accessor<PersistentPlaybackTrack | null>;
  readonly match: (
    postId: string,
    reader: (postId: string) => Promise<SongPlaybackGrant>,
  ) => PersistentPlaybackTrack | null;
  readonly attach: (track: PersistentPlaybackTrack, host: HTMLElement) => void;
  readonly park: (track: PersistentPlaybackTrack, host: HTMLElement) => void;
  // The song page brings the session factory with its controls. A tap can
  // start playback synchronously while Home only keeps the active track.
  readonly activateAndPlay: (options: {
    postId: string;
    title: string;
    reader: (postId: string) => Promise<SongPlaybackGrant>;
    cacheAccess?: boolean;
    now?: () => number;
    crossOrigin?: "anonymous" | "use-credentials";
    host?: HTMLElement;
  }, createSession: typeof createTrackSession) => PersistentPlaybackTrack;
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
    activateAndPlay: (options, createSession) => {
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
      const session = createSession({ ...options, parking });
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
