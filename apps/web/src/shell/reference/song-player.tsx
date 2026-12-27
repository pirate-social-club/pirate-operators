import { createMemberPicture } from "../../live/member-picture.ts";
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
import { Button, IconMusicNote, Type } from "../../design-system.ts";
import {
  PlayPauseButton,
  SongPlaybackControls,
  TrackTimeline,
} from "../player/playback-controls.tsx";
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
} from "../../live-status-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { createPlaybackAccessCache } from "../player/access-cache.ts";
import {
  createTrackSession,
  playbackMessage,
  type PersistentPlaybackTrack,
} from "../player/track-session.ts";
import { useSongPlayback, type SongPlaybackContextValue } from "../player/playback-context.tsx";
import type { SongPlaybackGrant } from "../playback-access.ts";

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
  /** Tile only: links the title, and the post around it opens the same page. */
  readonly titleHref?: string;
  readonly nativeNavigation?: boolean;
  /** Tile only: a post in a list, where the title is not the page's heading. */
  readonly listed?: boolean;
  /** Targeted private detail owns its grant for this mount only. */
  readonly cacheAccess?: boolean;
  /** Optional CORS attribute for cross-origin anonymous media mirrors. */
  readonly crossOrigin?: "anonymous" | "use-credentials";
  /** Optional explicit locale override for playback issue copy. */
  readonly locale?: LocaleCode;
}

function SongTileControls(props: {
  readonly title: string;
  readonly artist?: string;
  readonly artworkSrc?: string;
  readonly titleHref?: string;
  readonly nativeNavigation?: boolean;
  readonly listed?: boolean;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly position?: number;
  readonly duration?: number;
  readonly canSeek: boolean;
  readonly active: boolean;
  readonly issue?: string;
  readonly issueLang?: string;
  readonly issueDir?: "ltr" | "rtl";
  readonly stalled?: boolean;
  readonly retryDisabled?: boolean;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onSeek: (ms: number) => void;
  readonly onRetry: () => void;
}) {
  const [failedArtworkSrc, setFailedArtworkSrc] = createSignal<string>();
  const picture = createMemberPicture(() => props.artworkSrc);
  const visibleArtworkSrc = () =>
    picture() && failedArtworkSrc() !== picture()
      ? picture()
      : undefined;
  const showScrubber = () =>
    props.active &&
    (props.playing ||
      props.buffering ||
      (props.position !== undefined && props.position > 0));
  const title = () => (
    <Show when={props.titleHref} fallback={props.title}>
      {(href) => (
        <a
          href={href()}
          rel={props.nativeNavigation ? "external" : undefined}
          class="hover:underline after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {props.title}
        </a>
      )}
    </Show>
  );
  return (
    <div class="flex w-full min-w-0 flex-col rounded-xl border border-border-soft bg-muted p-3">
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
                crossorigin={src().startsWith("blob:") ? "anonymous" : undefined}
                loading={props.listed ? "lazy" : undefined}
                src={src()}
                onError={() => setFailedArtworkSrc(src())}
              />
            )}
          </Show>
        </div>
        <div class="flex min-w-0 flex-1 flex-col">
          <Show
            when={props.listed}
            fallback={
              <h1 class="break-words text-base leading-6 font-semibold text-foreground">{title()}</h1>
            }
          >
            <span class="truncate text-base leading-6 font-medium text-foreground">
              {title()}
            </span>
          </Show>
          <Show
            when={props.stalled}
            fallback={
              <Show when={props.artist}>
                {(artist) => (
                  <span class="truncate text-sm leading-5 text-muted-foreground">
                    {artist()}
                  </span>
                )}
              </Show>
            }
          >
            <span role="status" class="text-sm leading-5 text-muted-foreground">
              Still loading
            </span>
          </Show>
        </div>
        <div class="relative z-10 shrink-0">
          <PlayPauseButton
            title={props.title}
            playing={props.playing}
            buffering={props.buffering}
            onPlay={props.onPlay}
            onPause={props.onPause}
          />
        </div>
      </div>
      <Show when={showScrubber()}>
        <div
          dir="ltr"
          data-song-time
          class="relative z-10 mt-2.5 flex min-w-0 items-center gap-2 border-t border-border-soft pt-2.5"
        >
          <TrackTimeline
            variant="tile"
            title={props.title}
            position={props.position}
            duration={props.duration}
            canSeek={props.canSeek}
            onSeek={props.onSeek}
          />
        </div>
      </Show>
      <Show when={props.issue}>
        {(message) => (
          <div class="relative z-10 mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-2.5">
            <Type
              role="status"
              variant="caption"
              lang={props.issueLang}
              dir={props.issueDir}
            >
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
      {(scope) => (
        <SongPlayerInstance
          {...props}
          playback={shared}
          postId={scope.postId}
          readAccess={scope.reader}
          cacheAccess={scope.cache}
          crossOrigin={scope.crossOrigin}
        />
      )}
    </Show>
  );
}

function SongPlayerInstance(
  props: SongPlayerProps & { playback: SongPlaybackContextValue | null },
) {
  const playback = untrack(() => props.playback);
  const postId = untrack(() => props.postId);
  const reader = untrack(() => props.readAccess);
  const cacheAccess = untrack(() => props.cacheAccess);
  const crossOrigin = untrack(() => props.crossOrigin);
  // Standalone players keep their own element and access cache. In a feed,
  // only the selected card owns an active session, parked between pages.
  const local = playback
    ? undefined
    : untrack(() =>
        createTrackSession(
          {
            postId,
            title: props.title,
            reader,
            cacheAccess,
            crossOrigin,
            now: props.now,
          },
          playbackAccess,
        ),
      );
  if (local) onCleanup(local.dispose);
  let slot: HTMLDivElement | undefined;
  let attached: PersistentPlaybackTrack | null = null;

  const active = createMemo(
    () => local?.track ?? playback?.match(postId, reader),
  );
  const locale = untrack(() => props.locale) ?? liveStatusLocale();
  const issueAttrs = liveStatusLocaleAttrs(locale);
  const message = () => {
    const issue = active()?.issue();
    return issue && playbackMessage(issue, "detail", locale);
  };
  const buffering = () => active()?.waiting() ?? false;

  createEffect(
    () => active(),
    (track) => {
      if (!playback) return;
      if (attached && attached !== track && slot) {
        playback.park(attached, slot);
        attached = null;
      }
      if (track && slot) {
        playback.attach(track, slot);
        attached = track;
      }
    },
  );

  onCleanup(() => {
    if (attached && slot) {
      playback?.park(attached, slot);
      attached = null;
    }
  });

  const play = () => {
    const existing = active();
    if (existing) {
      if (slot) playback?.attach(existing, slot);
      existing.play();
      return;
    }
    if (!playback) return;
    const started = playback.activateAndPlay({
      postId,
      title: props.title,
      reader,
      cacheAccess,
      now: props.now,
      crossOrigin,
      host: slot,
    }, createTrackSession);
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
            <Show when={active()?.stalled()}>
              <Type role="status" variant="caption">
                Still loading
              </Type>
            </Show>
            <Show when={message()}>
              {(message) => (
                <Type
                  role="status"
                  variant="caption"
                  lang={issueAttrs.lang}
                  dir={issueAttrs.dir}
                >
                  {message()}
                </Type>
              )}
            </Show>
            <Show when={message()}>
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
          listed={props.listed}
          playing={active()?.playing() ?? false}
          buffering={buffering()}
          position={active()?.position()}
          duration={active()?.duration()}
          canSeek={active()?.canSeek() ?? false}
          active={!!active()}
          stalled={active()?.stalled()}
          issue={message()}
          issueLang={issueAttrs.lang}
          issueDir={issueAttrs.dir}
          retryDisabled={active()?.busy() ?? false}
          onPlay={play}
          onPause={() => active()?.pause()}
          onSeek={(ms) => active()?.seek(ms)}
          onRetry={() => active()?.retry()}
        />
      </Show>
      {local ? (
        local.track.audio
      ) : (
        <div
          ref={(el) => {
            slot = el;
          }}
          class="contents"
        />
      )}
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
