// Reference: pirate-web-solid c7cb8783, home-video-feed.tsx and the pinned
// VerticalFeed/VideoPlayer/MediaMore pure presentation components.
import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  type Accessor,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  VerticalFeed,
  type VerticalFeedPlaceholderContext,
} from "@/patterns/engagement/vertical-feed/vertical-feed";
import { VideoPlayer } from "@/patterns/engagement/vertical-feed/video-player";
import { MediaMore } from "@/patterns/engagement/vertical-feed/media-more";
import {
  Button,
  IconChatCircleDots,
  IconMicrophoneStage,
  IconMusicNote,
  IconShareNetwork,
  IconVideoCamera,
  Spinner,
  createMediaQuery,
} from "./reference-ui.ts";
import type { MediaClient, MediaFeedItem } from "./client.ts";

export interface FeedActivity {
  readonly id: "study" | "karaoke" | "dance";
  readonly label: string;
  readonly open: () => void;
}

/** A video has no address of its own, so this says what a link to it opens. */
export interface FeedShare {
  readonly label: string;
  readonly open: () => void;
}

const activityIcon = {
  study: IconChatCircleDots,
  karaoke: IconMicrophoneStage,
  dance: IconVideoCamera,
};

function RailButton(props: {
  label: string;
  text?: string;
  id?: string;
  onClick: () => void;
  children: JSX.Element;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      data-feed-action={props.id}
      class="flex cursor-pointer flex-col items-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => props.onClick()}
    >
      <span class="flex items-center justify-center rounded-full p-3 transition-colors md:bg-black/30 md:hover:bg-black/40">
        {props.children}
      </span>
      <Show when={props.text}>
        <span class="text-sm font-semibold leading-5 text-foreground">
          {props.text}
        </span>
      </Show>
    </button>
  );
}

/** One video: full screen on a phone, a 9:16 card with its actions beside it
 * on a desktop (Paper Screens/Posts/Feed, 8YJ-0). Nothing on the server says
 * who made a video or what they wrote, so neither is shown. */
function FeedVideo(props: {
  item: MediaFeedItem;
  context: VerticalFeedPlaceholderContext;
  /** Loaded ahead of the swipe that reaches it. */
  near: boolean;
  activities: readonly FeedActivity[];
  share: FeedShare;
  onSong: () => void;
  moreBelowHeader: boolean;
}) {
  // ownedWrite: the effect below writes it from its apply phase.
  const [paused, setPaused] = createSignal(false, { ownedWrite: true });
  const desktop = createMediaQuery("(min-width: 768px)");
  const playing = () => props.context.autoplay() && !paused();
  // Swiping back to a video plays it, whoever paused it before.
  createEffect(
    () => props.context.active(),
    (active) => {
      if (!active) setPaused(false);
    },
  );
  const muted = () => props.context.muted() ?? true;

  const rail = () => (
    <div class="flex flex-col items-center gap-2 md:gap-6" data-feed-rail>
      <RailButton
        label={props.share.label}
        id="share"
        onClick={() => props.share.open()}
      >
        <IconShareNetwork class="size-8 text-foreground md:size-7" />
      </RailButton>
      <For each={props.activities}>
        {(activity) => {
          const Icon = activityIcon[activity.id];
          return (
            <RailButton
              label={activity.label}
              text={activity.label}
              id={activity.id}
              onClick={activity.open}
            >
              <Icon class="size-8 text-foreground md:size-7" />
            </RailButton>
          );
        }}
      </For>
      <button
        type="button"
        aria-label={`Open ${props.item.title}`}
        data-feed-action="song"
        class="flex size-12 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => props.onSong()}
      >
        <IconMusicNote class="size-6" />
      </button>
    </div>
  );

  return (
    <article
      class="relative flex h-full w-full items-center justify-center bg-background"
      aria-label={props.item.title}
      data-media-post={props.item.id}
    >
      <div class="relative flex h-full w-full md:h-auto md:w-auto md:items-end md:gap-5">
        <div class="relative h-full w-full overflow-hidden bg-background md:h-[90vh] md:max-h-[800px] md:w-[50.625vh] md:max-w-[450px] md:shrink-0 md:rounded-lg">
          <VideoPlayer
            videoUrl={props.item.playbackUrl}
            isPlaying={playing()}
            isMuted={muted()}
            priorityLoad={props.near}
            onTogglePlay={() => {
              props.context.markUserInteracted();
              setPaused(playing());
            }}
            onPlayFailed={() => setPaused(true)}
          />
          {/* What is written over a video stays readable on a bright one. */}
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 top-0 z-30 h-36 bg-gradient-to-b from-background/70 to-transparent md:hidden"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0 z-30 h-48 bg-gradient-to-t from-background/85 via-background/40 to-transparent"
          />
          <MediaMore
            isMuted={muted()}
            belowHeader={props.moreBelowHeader}
            onToggleMute={() => {
              props.context.markUserInteracted();
              props.context.reportMuteToggle(!muted());
            }}
          />
          {/* Both corners clear the phone's 4rem tabs. */}
          <div class="pointer-events-none absolute bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] left-0 right-0 z-40 flex py-6 pl-6 pr-20 md:bottom-4 md:left-6 md:right-6 md:p-0">
            <button
              type="button"
              class="pointer-events-auto block max-w-full cursor-pointer truncate text-left text-base leading-6 text-primary-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-feed-song={props.item.songKey}
              onClick={() => props.onSong()}
            >
              {props.item.title}
            </button>
          </div>
          <Show when={!desktop()}>
            <div class="absolute bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] right-4 z-40">
              {rail()}
            </div>
          </Show>
        </div>
        <Show when={desktop()}>
          <div class="shrink-0 pb-4">{rail()}</div>
        </Show>
      </div>
    </article>
  );
}

function FeedMessage(props: {
  text: string;
  action: string;
  onAction: () => void;
}) {
  return (
    <div class="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
      <p class="text-lg font-semibold text-foreground" role="status">
        {props.text}
      </p>
      <Button variant="secondary" onClick={() => props.onAction()}>
        {props.action}
      </Button>
    </div>
  );
}

export function MediaFeed(props: {
  client: Pick<MediaClient, "feed">;
  /** The video to open on, when it is still among the first ones. */
  startAt?: string;
  onVideo?: (id: string) => void;
  activities?: (item: MediaFeedItem) => readonly FeedActivity[];
  share: (item: MediaFeedItem) => FeedShare;
  onSong: (item: MediaFeedItem) => void;
  onBrowse: () => void;
  moreBelowHeader?: boolean;
}) {
  const [items, setItems] = createSignal<readonly MediaFeedItem[]>([]),
    [cursor, setCursor] = createSignal<string | null>(null),
    [state, setState] = createSignal<"loading" | "ready" | "failed">("loading"),
    [loadingMore, setLoadingMore] = createSignal(false),
    [moreFailed, setMoreFailed] = createSignal(false),
    [active, setActive] = createSignal<string | undefined>(undefined, {
      ownedWrite: true,
    }),
    [muted, setMuted] = createSignal(true);
  let run = 0;
  onCleanup(() => {
    run++;
  });
  /** The next page with a video on it. Videos that can no longer be shown are
   * left out of their page, so one can be empty before the last. */
  async function page(from?: string) {
    let next = await props.client.feed(from);
    while (!next.items.length && next.cursor) {
      if (next.cursor === from) throw new Error("The feed repeats a page.");
      from = next.cursor;
      next = await props.client.feed(from);
    }
    return next;
  }
  async function load() {
    const current = ++run;
    try {
      const first = await page();
      if (current !== run) return;
      setItems(first.items);
      setCursor(first.cursor);
      setState("ready");
    } catch {
      if (current === run) setState("failed");
    }
  }
  /** A failure keeps what is already on screen. The next swipe tries again,
   * and on the last video, where there is none, its viewer can. */
  async function loadMore() {
    const from = cursor();
    if (!from || loadingMore()) return;
    const current = run;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const next = await page(from);
      if (current !== run) return;
      setItems((seen) => [
        ...seen,
        ...next.items.filter((item) => !seen.some(({ id }) => id === item.id)),
      ]);
      setCursor(next.cursor);
    } catch {
      if (current === run) setMoreFailed(true);
    } finally {
      if (current === run) setLoadingMore(false);
    }
  }
  onSettled(() => {
    void load();
  });
  const posts = () =>
    items().map(({ id }) => ({ id, placeholder: true as const }));
  const index = (id: string | undefined) =>
    items().findIndex((item) => item.id === id);
  const near = (id: string) =>
    Math.abs(index(id) - Math.max(0, index(active()))) <= 1;
  const stuck = () => moreFailed() && index(active()) === items().length - 1;
  const row = (id: string, context: VerticalFeedPlaceholderContext) => (
    <Show when={items().find((item) => item.id === id)}>
      {(item: Accessor<MediaFeedItem>) => (
        <FeedVideo
          item={item()}
          context={context}
          near={near(id)}
          activities={props.activities?.(item()) ?? []}
          share={props.share(item())}
          onSong={() => props.onSong(item())}
          moreBelowHeader={props.moreBelowHeader ?? false}
        />
      )}
    </Show>
  );
  return (
    <main
      class="relative h-[100dvh] bg-background text-foreground md:h-screen"
      data-video-feed={state()}
    >
      <h1 class="sr-only">For You</h1>
      <Show when={state() === "loading"}>
        <div class="flex h-full items-center justify-center">
          <Spinner size="lg" label="Loading" />
        </div>
      </Show>
      <Show when={state() === "failed"}>
        <FeedMessage
          text="Couldn’t load the feed."
          action="Try again"
          onAction={() => {
            setState("loading");
            void load();
          }}
        />
      </Show>
      <Show when={state() === "ready" && !items().length}>
        <FeedMessage
          text="Nothing here yet"
          action="Browse songs"
          onAction={props.onBrowse}
        />
      </Show>
      <Show when={state() === "ready" && items().length}>
        <VerticalFeed
          posts={posts()}
          initialPostId={props.startAt}
          autoplay
          muted={muted()}
          onMuteToggle={(_id, next) => setMuted(next)}
          hasMore={cursor() !== null}
          onEndReached={() => void loadMore()}
          onActivePostChange={(id) => {
            setActive(id);
            props.onVideo?.(id);
          }}
          feedLabel="Videos"
          hasMobileFooter
          renderPlaceholder={row}
        />
      </Show>
      <Show when={stuck()}>
        <div class="pointer-events-none absolute inset-x-0 top-[calc(env(safe-area-inset-top,0px)+4rem)] z-50 flex justify-center">
          <div class="pointer-events-auto flex items-center gap-3 rounded-full bg-card py-2 pl-4 pr-2">
            <p class="text-sm text-foreground" role="status">
              Couldn’t load more.
            </p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void loadMore()}
            >
              Try again
            </Button>
          </div>
        </div>
      </Show>
    </main>
  );
}
