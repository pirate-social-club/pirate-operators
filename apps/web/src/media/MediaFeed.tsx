// Reference: pirate-web-solid c7cb8783, home-video-feed.tsx and the pinned
// VerticalFeed/MediaPost/VideoPlayer/MediaMore pure presentation components.
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  VerticalFeed,
  type VerticalFeedPlaceholderContext,
} from "@/patterns/engagement/vertical-feed/vertical-feed";
import { VideoPlayer } from "@/patterns/engagement/vertical-feed/video-player";
import { MediaMore } from "@/patterns/engagement/vertical-feed/media-more";
import type { MediaMoreAction } from "@/patterns/engagement/vertical-feed/types";
import {
  Button,
  IconChatCircleDots,
  IconMicrophoneStage,
  IconMusicNote,
  IconShareNetwork,
  IconVideoCamera,
  createMediaQuery,
} from "../design-system.ts";
import type { MediaClient, MediaFeedItem } from "./client.ts";
import { VerticalFeedSkeleton } from "./vertical-feed-skeleton.tsx";
export { VerticalFeedSkeleton } from "./vertical-feed-skeleton.tsx";

export interface MediaFeedActivityAction {
  readonly id: "study" | "karaoke" | "dance";
  readonly label: string;
  readonly onClick: () => void;
}

export interface MediaFeedCardMeta {
  readonly authorName?: string;
  readonly caption?: string;
  readonly artist?: string;
  readonly posterUrl?: string;
  readonly onAuthorClick?: () => void;
  readonly onShareClick?: () => void;
  readonly activities?: readonly MediaFeedActivityAction[];
}

function ActivityGlyph(props: { kind: MediaFeedActivityAction["id"] }) {
  if (props.kind === "karaoke") {
    return <IconMicrophoneStage class="size-8 text-foreground md:size-7" />;
  }
  if (props.kind === "dance") {
    return <IconVideoCamera class="size-8 text-foreground md:size-7" />;
  }
  return <IconChatCircleDots class="size-8 text-foreground md:size-7" />;
}

/** Reference frame/player/mute/song interaction matching Paper Screens/Posts/Feed
 * (8YJ-0: mobile 91B-0/95R-0, desktop 8YQ-0/931-0). Absent social/author fields
 * remain omitted without dummy data or preview badges on the product surface. */
export function MediaFeedCard(props: {
  item: MediaFeedItem;
  meta?: MediaFeedCardMeta;
  onSong: (key: string, revision: number) => void;
  moreBelowHeader?: boolean;
  context?: VerticalFeedPlaceholderContext;
}) {
  const [paused, setPaused] = createSignal(false),
    [started, setStarted] = createSignal(false),
    [muted, setMuted] = createSignal(true);
  const desktop = createMediaQuery("(min-width: 768px)");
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
  ];
  const soundtrackLabel = () =>
    props.meta?.artist
      ? `${props.item.title} - ${props.meta.artist}`
      : props.item.title;

  const railIconButtonClass =
    "flex items-center justify-center rounded-full p-3 transition-colors max-md:bg-transparent md:bg-black/30 md:hover:bg-black/40";

  const actionRail = () => (
    <div
      class="flex flex-col items-center gap-2 md:gap-6"
      data-media-action-rail
    >
      <Show when={props.meta?.authorName}>
        {(author) => (
          <button
            type="button"
            aria-label={`View ${author()}'s profile`}
            class="flex size-12 cursor-pointer items-center justify-center rounded-full border border-border-soft bg-surface-skeleton text-base font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => {
              event.stopPropagation();
              props.meta?.onAuthorClick?.();
            }}
          >
            {author().slice(0, 1).toUpperCase()}
          </button>
        )}
      </Show>
      <Show when={props.meta?.onShareClick}>
        {(onShare) => (
          <button
            type="button"
            aria-label="Share video"
            class="flex cursor-pointer flex-col items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => {
              event.stopPropagation();
              onShare()();
            }}
          >
            <span class={railIconButtonClass}>
              <IconShareNetwork class="size-8 text-foreground md:size-7" />
            </span>
          </button>
        )}
      </Show>
      <For each={props.meta?.activities ?? []}>
        {(activity) => (
          <button
            type="button"
            aria-label={activity.label}
            data-media-activity={activity.id}
            class="flex cursor-pointer flex-col items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => {
              event.stopPropagation();
              activity.onClick();
            }}
          >
            <span class={railIconButtonClass}>
              <ActivityGlyph kind={activity.id} />
            </span>
            <span class="text-sm font-semibold leading-5 text-foreground">
              {activity.label}
            </span>
          </button>
        )}
      </For>
      <button
        type="button"
        aria-label={`Open song ${props.item.title}`}
        data-media-rail-song={props.item.songKey}
        class="flex size-12 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(event) => {
          event.stopPropagation();
          props.onSong(props.item.songKey, props.item.songRevision);
        }}
      >
        <IconMusicNote class="size-6" />
      </button>
    </div>
  );

  const infoOverlay = () => (
    <div class="flex flex-col items-start gap-1">
      <Show when={props.meta?.authorName}>
        {(author) => (
          <Show
            when={props.meta?.onAuthorClick}
            fallback={
              <span class="text-lg font-semibold leading-7 text-primary-foreground">
                @{author()}
              </span>
            }
          >
            {(onAuthor) => (
              <button
                type="button"
                class="pointer-events-auto cursor-pointer text-lg font-semibold leading-7 text-primary-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={(event) => {
                  event.stopPropagation();
                  onAuthor()();
                }}
              >
                @{author()}
              </button>
            )}
          </Show>
        )}
      </Show>
      <Show when={props.meta?.caption}>
        {(caption) => (
          <p class="line-clamp-2 text-base leading-5 text-primary-foreground/90">
            {caption()}
          </p>
        )}
      </Show>
      <button
        type="button"
        class="pointer-events-auto block max-w-full cursor-pointer truncate text-left text-base leading-5 text-primary-foreground/70 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-media-song-link={props.item.songKey}
        onClick={(event) => {
          event.stopPropagation();
          props.onSong(props.item.songKey, props.item.songRevision);
        }}
      >
        {soundtrackLabel()}
      </button>
    </div>
  );

  return (
    <article
      class="relative flex h-[100dvh] w-full snap-start items-center justify-center bg-background md:h-screen"
      data-media-post={props.item.id}
    >
      <div class="relative flex h-full w-full items-center justify-center md:h-[90vh] md:max-h-[800px] md:w-auto md:items-end md:gap-5">
        <div class="relative h-full w-full overflow-hidden bg-background md:h-[90vh] md:max-h-[800px] md:w-[50.625vh] md:max-w-[450px] md:shrink-0 md:rounded-lg">
          <VideoPlayer
            videoUrl={props.item.playbackUrl}
            posterUrl={props.meta?.posterUrl}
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
            class="pointer-events-none absolute inset-x-0 top-0 z-30 h-24 bg-gradient-to-b from-background/50 to-transparent md:hidden"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0 z-30 h-48 bg-gradient-to-t from-background/85 via-background/40 to-transparent"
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
          {/* Post info bottom-left: clears 64px footer nav on mobile, bottom-4 inside 9:16 card on desktop */}
          <div class="pointer-events-none absolute bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] left-0 right-0 z-40 py-6 pl-6 pr-20 md:bottom-4 md:left-6 md:right-20 md:p-0">
            {infoOverlay()}
          </div>
          {/* Mobile: action rail at bottom-right clearing the 64px footer nav */}
          <Show when={!desktop()}>
            <div class="pointer-events-none absolute bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] right-4 z-40">
              <div class="pointer-events-auto">{actionRail()}</div>
            </div>
          </Show>
        </div>
        {/* Desktop: action column aligned with the bottom-right of the centered 9:16 card (Paper 8YQ-0) */}
        <Show when={desktop()}>
          <div class="flex shrink-0 pb-4">{actionRail()}</div>
        </Show>
      </div>
    </article>
  );
}

export function MediaFeed(props: {
  client: MediaClient;
  onSong: (key: string, revision: number) => void;
  onBrowseSongs?: () => void;
  moreBelowHeader?: boolean;
  refreshKey?: number;
  metaForItem?: (item: MediaFeedItem) => MediaFeedCardMeta | undefined;
}) {
  const [items, setItems] = createSignal<MediaFeedItem[]>([]),
    [cursor, setCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false),
    [loaded, setLoaded] = createSignal(false),
    [error, setError] = createSignal(false),
    [muted, setMuted] = createSignal(true);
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
    () => [props.client, props.refreshKey] as const,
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
      <h1 class="sr-only">For You</h1>
      <Show
        when={loaded() || error()}
        fallback={<VerticalFeedSkeleton />}
      >
        <Show
          when={!error()}
          fallback={
            <div class="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
              <p class="text-base font-medium text-foreground">
                Couldn't load the feed.
              </p>
              <div class="flex flex-wrap items-center justify-center gap-2">
                <Button variant="secondary" onClick={() => void load()}>
                  Try again
                </Button>
                <Show when={props.onBrowseSongs}>
                  <Button variant="outline" onClick={() => props.onBrowseSongs?.()}>
                    Your songs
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
                  Nothing here yet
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
                      Your songs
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
                        meta={props.metaForItem?.(value())}
                        context={context}
                        onSong={props.onSong}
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
