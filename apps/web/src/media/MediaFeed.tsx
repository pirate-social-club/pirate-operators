// Reference: pirate-web-solid c7cb8783, home-video-feed.tsx and the pinned
// VerticalFeed/MediaPost/VideoPlayer/MediaMore pure presentation components.
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import {
  VerticalFeed,
  type VerticalFeedPlaceholderContext,
} from "@/patterns/engagement/vertical-feed/vertical-feed";
import { VideoPlayer } from "@/patterns/engagement/vertical-feed/video-player";
import { MediaMore } from "@/patterns/engagement/vertical-feed/media-more";
import type { MediaMoreAction } from "@/patterns/engagement/vertical-feed/types";
import {
  Button,
  IconHeart,
  IconMusicNote,
  IconShareNetwork,
  Spinner,
} from "./reference-ui.ts";
import type { MediaClient, MediaFeedItem } from "./client.ts";

function formatClipDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Reference frame/player/mute/song interaction. No admitted social counts
 * or author profile exist in pirate.community-media/1; optional preview labels
 * explicitly identify unsupported interactions without fabricating data. */
export function MediaFeedCard(props: {
  item: MediaFeedItem;
  onSong: (key: string, revision: number) => void;
  onBrowseSongs?: () => void;
  onUnsupportedAction?: (message: string) => void;
  showUnsupportedLabels?: boolean;
  moreBelowHeader?: boolean;
  context?: VerticalFeedPlaceholderContext;
}) {
  const [paused, setPaused] = createSignal(false),
    [started, setStarted] = createSignal(false),
    [muted, setMuted] = createSignal(true);
  const playing = () =>
    (props.context?.active() ?? true) &&
    !paused() &&
    (props.context?.autoplay() ?? started());
  const moreActions = (): readonly MediaMoreAction[] => [
    {
      id: "open-song",
      label: "Open song",
      onSelect: () => props.onSong(props.item.songKey, props.item.songRevision),
    },
    ...(props.onBrowseSongs
      ? [
          {
            id: "browse-songs",
            label: "Browse songs",
            onSelect: () => props.onBrowseSongs?.(),
          },
        ]
      : []),
    ...(props.showUnsupportedLabels
      ? [
          {
            id: "report-unsupported",
            label: "Report (not wired yet)",
            onSelect: () =>
              props.onUnsupportedAction?.(
                "Reporting is not wired in the public media feed yet.",
              ),
          },
        ]
      : []),
  ];
  return (
    <article
      class="relative flex h-[100dvh] w-full snap-start items-center justify-center bg-background md:h-screen md:gap-5"
      data-media-post={props.item.id}
    >
      <div class="relative h-full w-full overflow-hidden bg-background md:h-[90vh] md:max-h-[800px] md:w-[50.625vh] md:max-w-[450px] md:shrink-0 md:rounded-lg">
        <VideoPlayer
          videoUrl={props.item.playbackUrl}
          isPlaying={playing()}
          isMuted={props.context?.muted() ?? muted()}
          priorityLoad={props.context?.active() ?? true}
          onTogglePlay={() => {
            const wasPlaying = playing();
            props.context?.markUserInteracted();
            setStarted(true);
            setPaused(wasPlaying);
          }}
          onPlayFailed={() => setPaused(true)}
        />
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 top-0 z-30 h-24 bg-gradient-to-b from-background/75 via-background/35 to-transparent"
        />
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 bottom-0 z-30 h-56 bg-gradient-to-t from-background/95 via-background/55 to-transparent"
        />
        <MediaMore
          isMuted={props.context?.muted() ?? muted()}
          belowHeader={props.moreBelowHeader ?? false}
          actions={moreActions()}
          onToggleMute={() => {
            props.context?.markUserInteracted();
            const next = !(props.context?.muted() ?? muted());
            setMuted(next);
            props.context?.reportMuteToggle(next);
          }}
        />
        <div class="pointer-events-none absolute bottom-[calc(5.25rem+env(safe-area-inset-bottom))] left-4 right-20 z-40 flex flex-col items-start gap-2 md:bottom-5">
          <button
            type="button"
            class="pointer-events-auto inline-flex max-w-full cursor-pointer items-center gap-2 rounded-full border border-border-soft bg-background/85 px-3.5 py-2 text-left text-sm font-semibold leading-5 text-foreground backdrop-blur-md transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-media-song-link={props.item.songKey}
            onClick={(event) => {
              event.stopPropagation();
              props.onSong(props.item.songKey, props.item.songRevision);
            }}
          >
            <IconMusicNote class="size-4 shrink-0 text-primary-text" />
            <span class="truncate">{props.item.title}</span>
            <span class="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
              {formatClipDuration(props.item.durationMs)}
            </span>
          </button>
          <Show when={props.showUnsupportedLabels}>
            <p
              class="rounded-md bg-background/80 px-2.5 py-1 text-xs leading-4 text-muted-foreground backdrop-blur-sm"
              data-media-preview-scope
            >
              Public video preview · creator profile, likes, and share not wired yet
            </p>
          </Show>
        </div>
        <div
          class="pointer-events-none absolute bottom-[calc(5.25rem+env(safe-area-inset-bottom))] right-3 z-40 flex flex-col items-center gap-3 md:bottom-5"
          data-media-action-rail
        >
          <Show when={props.showUnsupportedLabels}>
            <button
              type="button"
              aria-label="Like (not wired yet)"
              data-unsupported-action="like"
              class="pointer-events-auto flex cursor-pointer flex-col items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(event) => {
                event.stopPropagation();
                props.onUnsupportedAction?.(
                  "Likes are not wired in the public media feed yet.",
                );
              }}
            >
              <span class="flex size-11 items-center justify-center rounded-full border border-border-soft bg-background/80 text-muted-foreground backdrop-blur-md">
                <IconHeart class="size-5" />
              </span>
              <span class="rounded bg-background/80 px-1.5 py-0.5 text-[11px] font-medium leading-tight text-muted-foreground">
                Not wired
              </span>
            </button>
            <button
              type="button"
              aria-label="Share (not wired yet)"
              data-unsupported-action="share"
              class="pointer-events-auto flex cursor-pointer flex-col items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(event) => {
                event.stopPropagation();
                props.onUnsupportedAction?.(
                  "Sharing is not wired in the public media feed yet.",
                );
              }}
            >
              <span class="flex size-11 items-center justify-center rounded-full border border-border-soft bg-background/80 text-muted-foreground backdrop-blur-md">
                <IconShareNetwork class="size-5" />
              </span>
              <span class="rounded bg-background/80 px-1.5 py-0.5 text-[11px] font-medium leading-tight text-muted-foreground">
                Not wired
              </span>
            </button>
          </Show>
          <button
            type="button"
            aria-label={`Open song ${props.item.title}`}
            data-media-rail-song={props.item.songKey}
            class="pointer-events-auto flex cursor-pointer flex-col items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => {
              event.stopPropagation();
              props.onSong(props.item.songKey, props.item.songRevision);
            }}
          >
            <span class="flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm transition-colors hover:bg-primary-hover">
              <IconMusicNote class="size-6" />
            </span>
            <span class="rounded bg-background/80 px-1.5 py-0.5 text-[11px] font-semibold leading-tight text-foreground">
              Song
            </span>
          </button>
        </div>
      </div>
    </article>
  );
}

export function MediaFeed(props: {
  client: MediaClient;
  onSong: (key: string, revision: number) => void;
  onBrowseSongs?: () => void;
  showUnsupportedLabels?: boolean;
  moreBelowHeader?: boolean;
}) {
  const [items, setItems] = createSignal<MediaFeedItem[]>([]),
    [cursor, setCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false),
    [loaded, setLoaded] = createSignal(false),
    [error, setError] = createSignal(false),
    [muted, setMuted] = createSignal(true),
    [notice, setNotice] = createSignal<string | null>(null);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  async function load(more = false) {
    if (loading() || (more && !cursor())) return;
    setLoading(true);
    setError(false);
    try {
      let page = await props.client.feed(
          more ? (cursor() ?? undefined) : undefined,
        ),
        scanned = 1;
      while (!page.items.length && page.cursor && scanned++ < 4)
        page = await props.client.feed(page.cursor);
      if (disposed) return;
      setItems((previous) =>
        Array.from(
          new Map(
            [...(more ? previous : []), ...page.items].map((item) => [
              item.id,
              item,
            ]),
          ).values(),
        ),
      );
      setCursor(page.cursor);
      setLoaded(true);
    } catch {
      if (!disposed) setError(true);
    } finally {
      if (!disposed) setLoading(false);
    }
  }
  createEffect(
    () => props.client,
    () => {
      void load();
    },
  );
  return (
    <main
      class="relative h-[100dvh] bg-background text-foreground md:h-screen"
      aria-label="Videos for you"
      data-video-feed-state={
        loading() && !loaded() ? "loading" : error() ? "error" : "ready"
      }
    >
      <h1 class="sr-only">Dance home feed</h1>
      <Show when={props.onBrowseSongs}>
        <nav
          aria-label="Feed switcher"
          class="pointer-events-none absolute left-4 right-16 top-[calc(env(safe-area-inset-top,0px)+0.75rem)] z-50 flex items-center gap-2"
        >
          <div class="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border-soft bg-background/85 p-1 backdrop-blur-md">
            <span
              aria-current="page"
              class="rounded-full bg-primary px-3 py-1 text-xs font-semibold leading-4 text-primary-foreground"
            >
              Dance
            </span>
            <button
              type="button"
              class="cursor-pointer rounded-full px-3 py-1 text-xs font-semibold leading-4 text-foreground transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => props.onBrowseSongs?.()}
            >
              Songs
            </button>
          </div>
          <Show when={props.showUnsupportedLabels}>
            <span class="rounded-full border border-border-soft bg-background/85 px-2.5 py-1 text-[11px] font-medium leading-4 text-muted-foreground backdrop-blur-md">
              Preview
            </span>
          </Show>
        </nav>
      </Show>
      <Show when={notice()}>
        {(message) => (
          <div
            role="status"
            aria-live="polite"
            data-media-unsupported-notice
            class="absolute inset-x-4 top-[calc(env(safe-area-inset-top,0px)+4.25rem)] z-50 mx-auto flex max-w-sm items-center justify-between gap-3 rounded-xl border border-border bg-card/95 px-3.5 py-2.5 text-xs leading-4 text-foreground shadow-lg backdrop-blur-md"
          >
            <span>{message()}</span>
            <button
              type="button"
              class="shrink-0 cursor-pointer font-semibold text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}
      </Show>
      <Show
        when={loaded() || error()}
        fallback={
          <div class="grid h-full place-items-center">
            <Spinner label="Loading videos" />
          </div>
        }
      >
        <Show
          when={!error()}
          fallback={
            <div class="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
              <p class="text-base font-medium text-foreground">
                Couldn't load the video feed.
              </p>
              <div class="flex flex-wrap items-center justify-center gap-2">
                <Button variant="secondary" onClick={() => void load()}>
                  Try again
                </Button>
                <Show when={props.onBrowseSongs}>
                  <Button variant="outline" onClick={() => props.onBrowseSongs?.()}>
                    Browse songs
                  </Button>
                </Show>
              </div>
            </div>
          }
        >
          <Show
            when={items().length}
            fallback={
              <div class="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
                <p class="text-lg font-semibold text-foreground">
                  No dance videos yet
                </p>
                <p class="max-w-xs text-sm text-muted-foreground">
                  Public dance videos appear here once published. Community songs remain available.
                </p>
                <div class="flex flex-wrap items-center justify-center gap-2">
                  <Show when={cursor()}>
                    <Button disabled={loading()} onClick={() => void load(true)}>
                      Load more
                    </Button>
                  </Show>
                  <Show when={props.onBrowseSongs}>
                    <Button
                      variant="secondary"
                      onClick={() => props.onBrowseSongs?.()}
                    >
                      Browse songs
                    </Button>
                  </Show>
                </div>
              </div>
            }
          >
            <VerticalFeed
              posts={items().map((item) => ({
                id: item.id,
                placeholder: true as const,
              }))}
              autoplay
              forceAutoplay
              muted={muted()}
              onMuteToggle={(_id, value) => setMuted(value)}
              hasMore={cursor() !== null}
              loading={loading()}
              onEndReached={() => void load(true)}
              feedLabel="Videos for you"
              hasMobileFooter
              renderPlaceholder={(id, context) => {
                const item = items().find((candidate) => candidate.id === id);
                return (
                  <Show when={item}>
                    {(value) => (
                      <MediaFeedCard
                        item={value()}
                        context={context}
                        onSong={props.onSong}
                        onBrowseSongs={props.onBrowseSongs}
                        onUnsupportedAction={setNotice}
                        showUnsupportedLabels={props.showUnsupportedLabels}
                        moreBelowHeader={props.moreBelowHeader}
                      />
                    )}
                  </Show>
                );
              }}
            />
          </Show>
        </Show>
      </Show>
    </main>
  );
}
