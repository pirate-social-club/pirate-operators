// Independently owned source copy. src/features/posts/song-player/song-player.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Adapter differences: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
// Central controls/captured identity: docs/archive/lanes/v1/v1-shell-player-controls-20261111.md.
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";
import {
  Button,
  IconMusicNote,
  IconPause,
  IconPlay,
  MediaControlButton,
  Scrubber,
  Spinner,
  Type,
} from "../../design-system.ts";
import { SongPlaybackControls } from "../player/playback-controls.tsx";
import { mediaFacts, seekMedia, timeLabel } from "../player/media-state.ts";
import { createPlaybackAccessCache } from "../player/access-cache.ts";
import {
  useSongPlayback,
  type PersistentPlaybackTrack,
  type SongPlaybackContextValue,
} from "../player/playback-context.tsx";
import type { SongPlaybackGrant } from "../playback-access.ts";

type PlayerGrant = Omit<SongPlaybackGrant, "expires_at" | "renew_after"> & {
  readonly expires_at?: number;
  readonly renew_after?: number;
};

/**
 * A community feed can replace its post components while a grant request is in
 * flight. Retain the grant's actual validity, and reuse it only within the same
 * captured reader and post. A late result may reach that reader's remount,
 * never another access context.
 */
const playbackAccess = createPlaybackAccessCache();

export interface SongPlayerProps {
  readonly postId: string;
  readonly title: string;
  /** Stable immutable access context; replace the reader when authority changes. */
  readonly readAccess: (postId: string) => Promise<SongPlaybackGrant>;
  readonly now?: () => number;
  /**
   * Compact mode retains the centralized controls inside the authored card.
   * Hidden media remains present; native controls never render.
   */
  readonly compact?: boolean;
  /**
   * `"tile"` renders the Paper post song row card (bordered tile with artwork,
   * title, optional artist, round primary play button on the right, and an
   * inline scrubber inside the card once playback is active).
   */
  readonly variant?: "default" | "tile";
  readonly artworkSrc?: string;
  readonly artist?: string;
  readonly titleHref?: string;
  readonly nativeNavigation?: boolean;
  readonly headingLevel?: "h1" | "span";
  /** Targeted private detail owns its grant for this mount only. */
  readonly cacheAccess?: boolean;
  /** Optional CORS attribute for cross-origin anonymous media mirrors. */
  readonly crossOrigin?: "anonymous" | "use-credentials";
}

function SongTileControls(props: {
  readonly title: string;
  readonly artist?: string;
  readonly artworkSrc?: string;
  readonly titleHref?: string;
  readonly nativeNavigation?: boolean;
  readonly headingLevel?: "h1" | "span";
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly position?: number;
  readonly duration?: number;
  readonly canSeek: boolean;
  readonly active: boolean;
  readonly issue?: string;
  readonly retryDisabled?: boolean;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onSeek: (ms: number) => void;
  readonly onRetry: () => void;
}) {
  const [failedArtworkSrc, setFailedArtworkSrc] = createSignal<string>();
  const visibleArtworkSrc = () =>
    props.artworkSrc && failedArtworkSrc() !== props.artworkSrc
      ? props.artworkSrc
      : undefined;
  const showScrubber = () =>
    props.active &&
    (props.playing ||
      props.buffering ||
      (props.position !== undefined && props.position > 0));
  const durationMs = () =>
    props.duration !== undefined ? props.duration * 1000 : 100;
  const positionMs = () =>
    props.position !== undefined
      ? Math.min(
          props.position * 1000,
          props.duration !== undefined
            ? props.duration * 1000
            : props.position * 1000,
        )
      : 0;
  const titleContent = () => (
    <Show when={props.titleHref} fallback={props.title}>
      {(href) => (
        <a
          href={href()}
          rel={props.nativeNavigation ? "external" : undefined}
          class={
            props.headingLevel === "span"
              ? "hover:underline after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
              : "hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          }
        >
          {props.title}
        </a>
      )}
    </Show>
  );
  return (
    <div class="relative flex w-full min-w-0 flex-col rounded-xl border border-border-soft bg-muted p-3">
      <div class="flex min-w-0 items-center gap-3">
        <div class="grid size-14 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-skeleton">
          <Show
            when={visibleArtworkSrc()}
            fallback={<IconMusicNote class="size-7 text-muted-foreground" />}
          >
            {(src) => (
              <img
                alt=""
                aria-hidden="true"
                class="size-full object-cover"
                src={src()}
                onError={() => setFailedArtworkSrc(src())}
              />
            )}
          </Show>
        </div>
        <div class="flex min-w-0 flex-1 flex-col">
          <Show
            when={props.headingLevel === "span"}
            fallback={
              <h1 class="break-words text-base leading-6 font-semibold text-foreground">
                {titleContent()}
              </h1>
            }
          >
            <span class="break-words text-base leading-6 font-semibold text-foreground">
              {titleContent()}
            </span>
          </Show>
          <Show when={props.artist}>
            {(artist) => (
              <span class="truncate text-sm leading-5 text-muted-foreground">
                {artist()}
              </span>
            )}
          </Show>
        </div>
        <MediaControlButton
          aria-label={`${props.playing ? "Pause" : "Play"} ${props.title}`}
          aria-busy={props.buffering ? "true" : "false"}
          class="relative z-10 size-11 shrink-0 border-transparent bg-transparent text-primary-foreground shadow-none before:absolute before:inset-0 before:rounded-full before:bg-primary before:shadow-sm hover:bg-transparent hover:before:bg-primary/90"
          disabled={props.buffering}
          onClick={() => (props.playing ? props.onPause() : props.onPlay())}
          size="md"
        >
          <Show
            when={!props.buffering}
            fallback={
              <Spinner class="relative z-10 size-5 text-primary-foreground" />
            }
          >
            <Show
              when={props.playing}
              fallback={<IconPlay class="relative z-10 size-5" />}
            >
              <IconPause class="relative z-10 size-5" />
            </Show>
          </Show>
        </MediaControlButton>
      </div>
      <Show when={showScrubber()}>
        <div
          dir="ltr"
          data-song-time
          class="relative z-10 mt-2.5 flex min-w-0 items-center gap-2 border-t border-border-soft pt-2.5"
        >
          <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
            {timeLabel(props.position)}
          </span>
          <Scrubber
            ariaLabel={`Track position for ${props.title}`}
            ariaValueText={`${timeLabel(props.position)} / ${timeLabel(props.duration)}`}
            class="h-full min-w-0 flex-1 opacity-100"
            disabled={!props.canSeek}
            max={durationMs()}
            onChange={(value) => props.onSeek(Math.min(value, durationMs()))}
            showThumb
            showValueBubble
            step={1000}
            value={positionMs()}
            valueLabel={timeLabel(props.position)}
          />
          <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
            {timeLabel(props.duration)}
          </span>
        </div>
      </Show>
      <Show when={props.issue}>
        {(message) => (
          <div class="relative z-10 mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-2.5">
            <Type role="status" variant="caption">
              {message()}
            </Type>
            <Button
              disabled={props.retryDisabled}
              onClick={props.onRetry}
              size="sm"
              type="button"
              variant="outline"
            >
              Retry playback
            </Button>
          </div>
        )}
      </Show>
    </div>
  );
}
/** Remount on actual post/access-port identity changes; stale mounts dispose. */
export function SongPlayer(props: SongPlayerProps) {
  const shared = useSongPlayback();
  const identity = createMemo(() => ({
    postId: props.postId,
    reader: props.readAccess,
    cache: props.cacheAccess,
    crossOrigin: props.crossOrigin,
  }));
  return (
    <Show when={identity()} keyed>
      {(scope) =>
        shared ? (
          <SharedSongPlayerInstance
            {...props}
            playback={shared}
            postId={scope.postId}
            readAccess={scope.reader}
            cacheAccess={scope.cache}
            crossOrigin={scope.crossOrigin}
          />
        ) : (
          <SongPlayerInstance
            {...props}
            postId={scope.postId}
            readAccess={scope.reader}
            cacheAccess={scope.cache}
            crossOrigin={scope.crossOrigin}
          />
        )
      }
    </Show>
  );
}
function SharedSongPlayerInstance(
  props: SongPlayerProps & { playback: SongPlaybackContextValue },
) {
  const postId = untrack(() => props.postId);
  const reader = untrack(() => props.readAccess);
  const cacheAccess = untrack(() => props.cacheAccess);
  const crossOrigin = untrack(() => props.crossOrigin);
  let slot: HTMLDivElement | undefined;
  let attached: PersistentPlaybackTrack | null = null;

  const active = createMemo(() => props.playback.match(postId, reader));
  const buffering = createMemo(() => {
    const track = active();
    return track ? track.busy() || track.waiting() : false;
  });

  createEffect(
    () => active(),
    (track) => {
      if (attached && attached !== track && slot) {
        props.playback.park(attached, slot);
        attached = null;
      }
      if (track && slot) {
        props.playback.attach(track, slot);
        attached = track;
      }
    },
  );

  onCleanup(() => {
    if (attached && slot) {
      props.playback.park(attached, slot);
      attached = null;
    }
  });

  const play = () => {
    const existing = active();
    if (existing) {
      if (slot) props.playback.attach(existing, slot);
      existing.play();
      return;
    }
    const started = props.playback.activateAndPlay({
      postId,
      title: props.title,
      reader,
      cacheAccess,
      now: props.now,
      crossOrigin,
      host: slot,
    });
    attached = started;
  };

  return (
    <div
      class={props.compact ? "w-full min-w-0" : "flex min-w-0 flex-col gap-2"}
      data-song-player={postId}
    >
      <Show
        when={props.variant === "tile"}
        fallback={
          <>
            <SongPlaybackControls
              title={props.title}
              playing={active()?.playing() ?? false}
              buffering={buffering()}
              position={active()?.position()}
              duration={active()?.duration()}
              canSeek={active()?.canSeek() ?? false}
              onPlay={play}
              onPause={() => active()?.pause()}
              onSeek={(ms) => active()?.seek(ms)}
            />
            <Show when={active()?.issue()}>
              {(message) => (
                <Type role="status" variant="caption">
                  {message()}
                </Type>
              )}
            </Show>
            <Show when={active()?.issue()}>
              <Button
                disabled={active()?.busy() ?? false}
                onClick={() => active()?.retry()}
                size="sm"
                type="button"
                variant="outline"
              >
                Retry playback
              </Button>
            </Show>
          </>
        }
      >
        <SongTileControls
          title={props.title}
          artist={props.artist}
          artworkSrc={props.artworkSrc}
          titleHref={props.titleHref}
          nativeNavigation={props.nativeNavigation}
          headingLevel={props.headingLevel}
          playing={active()?.playing() ?? false}
          buffering={buffering()}
          position={active()?.position()}
          duration={active()?.duration()}
          canSeek={active()?.canSeek() ?? false}
          active={active() !== null}
          issue={active()?.issue()}
          retryDisabled={active()?.busy() ?? false}
          onPlay={play}
          onPause={() => active()?.pause()}
          onSeek={(ms) => active()?.seek(ms)}
          onRetry={() => active()?.retry()}
        />
      </Show>
      <div
        ref={(el: HTMLDivElement) => {
          slot = el;
        }}
        class="contents"
      />
      <Show when={!active()}>
        <audio
          hidden
          aria-label={"Audio for " + props.title}
          crossorigin={crossOrigin}
          preload="none"
        />
      </Show>
    </div>
  );
}
function SongPlayerInstance(props: SongPlayerProps) {
  const postId = untrack(() => props.postId);
  const reader = untrack(() => props.readAccess);
  const cacheAccess = untrack(() => props.cacheAccess);
  let audio: HTMLAudioElement | undefined;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resumeAt = 0;
  let shouldResume = false;
  const [busy, setBusy] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [waiting, setWaiting] = createSignal(false);
  const [position, setPosition] = createSignal<number>();
  const [duration, setDuration] = createSignal<number>();
  const updateFacts = () => {
    if (!audio || disposed) return;
    const facts = mediaFacts(audio);
    setPosition(facts.position);
    setDuration(facts.duration);
  };
  const [issue, setIssue] = createSignal<string>();
  const now = () => Math.floor((props.now?.() ?? Date.now()) / 1000);
  const [grant, setGrant] = createSignal<PlayerGrant | undefined>(
    untrack(() =>
      cacheAccess === false
        ? undefined
        : playbackAccess.read(reader, postId, now()),
    ),
  );
  const canSeek = createMemo(
    () => duration() !== undefined && grant() !== undefined,
  );
  const buffering = createMemo(() => busy() || waiting());
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  onCleanup(() => {
    disposed = true;
    clearTimer();
    audio?.pause();
    audio?.removeAttribute("src");
    audio?.load();
  });
  onCleanup(
    playbackAccess.subscribe(reader, postId, (next) => {
      if (!disposed && cacheAccess !== false) setGrant(next);
    }),
  );
  const renew = async (start: boolean): Promise<void> => {
    if (busy() || disposed) return;
    clearTimer();
    const retrying = issue() !== undefined;
    setIssue(undefined);
    const cached =
      cacheAccess === false
        ? undefined
        : playbackAccess.read(reader, postId, now());
    if (cached !== undefined) {
      // A still-valid grant must not pause playback on a retry. Reuse the
      // element, or let the freshly rendered one resume on metadata.
      resumeAt = audio?.currentTime ?? 0;
      shouldResume = start;
      setWaiting(start);
      if (grant() !== cached) setGrant(cached);
      if (retrying && audio) {
        audio.load();
        return;
      }
      if (start && audio !== undefined && audio.readyState > 0) {
        shouldResume = false;
        void audio.play().catch(() => {
          if (!disposed) {
            setWaiting(false);
            setIssue("Press play to start the song.");
          }
        });
      }
      return;
    }
    setBusy(true);
    resumeAt = audio?.currentTime ?? 0;
    const previousSource = audio?.currentSrc || audio?.src;
    shouldResume = start;
    audio?.pause();
    setWaiting(start);
    try {
      const response = await reader(postId);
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
      // A late result can populate only the captured reader/post cache. A new
      // reader for the same post must independently obtain (or refuse) access.
      if (cacheAccess !== false) playbackAccess.publish(reader, postId, next);
      if (disposed) return;
      setGrant(next);
      // A public community endpoint has no rotating grant URL. Retrying a
      // failed element at the same URL must reload it before ready() resumes.
      if (audio && previousSource === next.playback_url) audio.load();
    } catch {
      if (!disposed) {
        shouldResume = false;
        setWaiting(false);
        setPlaying(false);
        setGrant(undefined);
        setIssue("This song could not be played. Try again.");
      }
    } finally {
      if (!disposed) setBusy(false);
    }
  };
  const schedule = () => {
    clearTimer();
    const current = grant();
    if (!current || disposed || current.renew_after === undefined) return;
    if (now() >= current.renew_after) {
      void renew(true);
      return;
    }
    timer = setTimeout(
      () => {
        if (audio && !audio.paused) void renew(true);
      },
      Math.max(1, (current.renew_after - now()) * 1000),
    );
  };
  const ready = () => {
    if (!audio || disposed) return;
    updateFacts();
    if (Number.isFinite(audio.duration))
      audio.currentTime = Math.min(resumeAt, Math.max(0, audio.duration));
    if (shouldResume) {
      shouldResume = false;
      void audio.play().catch(() => {
        if (!disposed) {
          setWaiting(false);
          setIssue("Press play to start the song.");
        }
      });
    }
  };
  const play = () => {
    if (!audio || disposed || busy()) return;
    const current = grant();
    if (
      !current ||
      issue() ||
      (current.renew_after !== undefined && current.renew_after <= now())
    ) {
      void renew(true);
      return;
    }
    void audio.play().catch(() => {
      if (!disposed) {
        setWaiting(false);
        setIssue("Press play to start the song.");
      }
    });
  };
  const seek = (ms: number) => {
    if (!audio || disposed) return;
    try {
      if (seekMedia(audio, ms)) {
        resumeAt = audio.currentTime;
        updateFacts();
      }
    } catch {
      setIssue("This position could not be reached. Try again.");
    }
  };
  return (
    <div
      class={props.compact ? "w-full min-w-0" : "flex min-w-0 flex-col gap-2"}
      data-song-player={postId}
    >
      <Show
        when={props.variant === "tile"}
        fallback={
          <SongPlaybackControls
            title={props.title}
            playing={playing()}
            buffering={buffering()}
            position={position()}
            duration={duration()}
            canSeek={canSeek()}
            onPlay={play}
            onPause={() => audio?.pause()}
            onSeek={seek}
          />
        }
      >
        <SongTileControls
          title={props.title}
          artist={props.artist}
          artworkSrc={props.artworkSrc}
          titleHref={props.titleHref}
          nativeNavigation={props.nativeNavigation}
          headingLevel={props.headingLevel}
          playing={playing()}
          buffering={buffering()}
          position={position()}
          duration={duration()}
          canSeek={canSeek()}
          active={playing() || buffering() || (position() !== undefined && position()! > 0)}
          issue={issue()}
          retryDisabled={busy()}
          onPlay={play}
          onPause={() => audio?.pause()}
          onSeek={seek}
          onRetry={() => void renew(true)}
        />
      </Show>
      <audio
        hidden
        aria-label={"Audio for " + props.title}
        crossorigin={props.crossOrigin}
        preload="metadata"
        ref={audio}
        src={grant()?.playback_url}
        onLoadedMetadata={ready}
        onDurationChange={updateFacts}
        onTimeUpdate={updateFacts}
        onPlaying={() => {
          if (!disposed) {
            setPlaying(true);
            setWaiting(false);
            updateFacts();
            schedule();
          }
        }}
        onPlay={(event) => {
          if (disposed) return;
          for (const media of document.querySelectorAll<HTMLMediaElement>(
            "audio, video",
          ))
            if (media !== event.currentTarget) media.pause();
        }}
        onWaiting={() => {
          if (!disposed && audio && !audio.paused) setWaiting(true);
        }}
        onStalled={() => {
          if (!disposed && audio && !audio.paused) setWaiting(true);
        }}
        onPause={() => {
          if (!disposed) {
            setPlaying(false);
            setWaiting(false);
            clearTimer();
            updateFacts();
          }
        }}
        onEnded={() => {
          if (!disposed) {
            setPlaying(false);
            setWaiting(false);
            clearTimer();
            updateFacts();
          }
        }}
        onSeeked={updateFacts}
        onEmptied={() => {
          if (!disposed) {
            setPlaying(false);
            setWaiting(shouldResume);
            setPosition(undefined);
            setDuration(undefined);
          }
        }}
        onError={() => {
          if (!disposed) {
            shouldResume = false;
            clearTimer();
            setPlaying(false);
            setWaiting(false);
            setIssue("Audio could not be loaded. Retry playback.");
          }
        }}
      />
      <Show when={props.variant !== "tile" && issue()}>
        {(message) => (
          <Type role="status" variant="caption">
            {message()}
          </Type>
        )}
      </Show>
      <Show when={props.variant !== "tile" && issue()}>
        <Button
          disabled={busy()}
          onClick={() => void renew(true)}
          size="sm"
          type="button"
          variant="outline"
        >
          Retry playback
        </Button>
      </Show>
    </div>
  );
}
