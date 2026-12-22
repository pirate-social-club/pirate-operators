// Reference: pirate-web-solid c7cb8783, home-video-feed.tsx and the pinned
// VerticalFeed/MediaMore pure presentation components.
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  VerticalFeed,
  type VerticalFeedPlaceholderContext,
  MediaMore,
  Button,
  IconChatCircleDots,
  IconMicrophoneStage,
  IconMusicNote,
  IconShareNetwork,
  IconVideoCamera,
  Spinner,
  createMediaQuery,
} from "../design-system.ts";
import type { PublicLivePostView } from "../api-contract.ts";
import { livePostCard } from "../shell/live-post-card.tsx";
import {
  MediaHttpError,
  type MediaClient,
  type MediaFeedItem,
} from "./client.ts";
import { MEDIA_VERSION } from "../../../../packages/community-media/contracts.ts";
import type { KeptFeed, KeptPicture } from "./kept-feed.ts";
import { FeedVideoPlayer } from "./feed-video-player.tsx";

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

/** How many pages with nothing to show are read past without being asked. */
const PAGES = 5;

/** Full screen on a phone, a 9:16 card on a desktop. */
const frameClass =
  "relative h-full w-full overflow-hidden bg-background md:h-[90vh] md:max-h-[800px] md:w-[50.625vh] md:max-w-[450px] md:shrink-0 md:rounded-lg";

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
  picture?: HTMLCanvasElement;
  onSong: () => void;
  onRevoke?: () => void;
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
        <div class={frameClass}>
          <FeedVideoPlayer
            videoUrl={props.item.playbackUrl}
            isPlaying={playing()}
            isMuted={muted()}
            priorityLoad={props.near}
            picture={props.picture}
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
            actions={
              props.onRevoke
                ? [
                    {
                      id: "revoke",
                      label: "Remove video",
                      onSelect: props.onRevoke,
                    },
                  ]
                : undefined
            }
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

/** The broadcast that is on, in a video's place, with the Community card. */
function FeedLive(props: { live: PublicLivePostView }) {
  return (
    <article
      class="relative flex h-full w-full items-center justify-center bg-background"
      aria-label={props.live.title}
      data-live-post={props.live.postId}
    >
      <div class={frameClass}>{livePostCard(props.live)}</div>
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

/** The server said no, which is not the same as not being reached. */
const refused = (error: unknown) =>
  error instanceof MediaHttpError &&
  [401, 403, 404, 410].includes(error.status);

export function MediaFeed(props: {
  client: Pick<MediaClient, "feed">;
  /** The videos as they were left, for coming back to. */
  kept?: KeptFeed;
  /** The broadcast that is on now, if there is one. */
  live?: PublicLivePostView;
  /** The video to open on, when it is still among the first ones. */
  startAt?: string;
  onVideo?: (id: string) => void;
  activities?: (item: MediaFeedItem) => readonly FeedActivity[];
  share: (item: MediaFeedItem) => FeedShare;
  onSong: (item: MediaFeedItem) => void;
  onRevoke?: (item: MediaFeedItem) => void;
  onBrowse: () => void;
  moreBelowHeader?: boolean;
  refreshKey?: number;
}) {
  const kept = untrack(() => props.kept?.take());
  const [items, setItems] = createSignal<readonly MediaFeedItem[]>(
      kept?.items ?? [],
    ),
    [picture, setPicture] = createSignal<KeptPicture | undefined>(
      kept?.picture,
      { ownedWrite: true },
    ),
    [hasMore, setHasMore] = createSignal(kept?.cursor !== null),
    [reading, setReading] = createSignal<"now" | "stopped" | "failed">("now"),
    [active, setActive] = createSignal<string | undefined>(undefined, {
      ownedWrite: true,
    }),
    [muted, setMuted] = createSignal(true);
  /** Where to read on from: undefined before the first page, null after the
   * last. Each page moves it, so a failed one is all that is read again. */
  let cursor: string | null | undefined = kept?.cursor;
  let busy = false,
    gone = false,
    generation = 0;
  let root: HTMLElement | undefined;
  /** Set while what is on show has not been read again since it was kept. */
  let unread: ReturnType<typeof setTimeout> | undefined;
  function settled() {
    clearTimeout(unread);
    unread = undefined;
  }
  onCleanup(() => {
    gone = true;
    settled();
    leavePicture();
  });
  /** One small frame of the video being left. */
  function leavePicture() {
    const id = untrack(active);
    const video = [
      ...(root?.querySelectorAll<HTMLElement>("[data-media-post]") ?? []),
    ]
      .find((post) => post.dataset.mediaPost === id)
      ?.querySelector("video");
    if (!id || !props.kept || !video?.videoWidth || video.readyState < 2)
      return;
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(540, video.videoWidth);
    canvas.height = Math.round(
      (canvas.width * video.videoHeight) / video.videoWidth,
    );
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    props.kept.picture({ id, canvas });
  }
  /** Reads on to the next page with a new video on it. Videos that can no
   * longer be shown are left out of their page, so one can be empty before the
   * last. After a few of those it stops, and its viewer can have it go on. */
  async function read(reset = false) {
    if (busy || (!reset && cursor === null)) return;
    const readGen = generation;
    const first = reset || !items().length;
    const asked = props.kept?.reading();
    busy = true;
    setReading("now");
    const seen = reset ? new Set<string>() : new Set(items().map(({ id }) => id));
    let found: readonly MediaFeedItem[] = [],
      end: "stopped" | "failed" = "stopped";
    try {
      for (let n = 0; n < PAGES && cursor !== null && !found.length; n++) {
        const page = await props.client.feed(cursor);
        if (gone || readGen !== generation) return;
        cursor = page.cursor;
        found = page.items.filter(({ id }) => !seen.has(id));
      }
    } catch {
      if (gone || readGen !== generation) return;
      end = "failed";
    }
    if (readGen !== generation) return;
    busy = false;
    setItems((before) => (reset ? found : [...before, ...found]));
    setHasMore(cursor !== null);
    setReading(end);
    if (first && asked && end !== "failed" && cursor !== undefined)
      props.kept?.keep(asked, { items: found, cursor });
  }
  /** Reads what was kept again, behind it. The video on screen stays where it
   * is: whatever is new comes after it. */
  async function renew(msLeft: number) {
    const readGen = generation;
    const asked = props.kept!.reading();
    const stale = () => gone || readGen !== generation;
    busy = true;
    // However this read goes, nothing outlives the time it was kept for.
    unread = setTimeout(reload, msLeft);
    let page;
    try {
      page = await props.client.feed();
      if (stale()) return;
    } catch (error) {
      if (stale()) return;
      busy = false;
      if (refused(error)) empty();
      setReading("failed");
      return;
    }
    if (page.version !== MEDIA_VERSION) {
      empty();
      setReading("failed");
      return;
    }
    // Nothing on this page can be shown, and there are more: start over.
    if (!page.items.length && page.cursor !== null) return reload();
    settled();
    const next = page.items;
    props.kept!.keep(asked, { items: next, cursor: page.cursor });
    const watching =
      active() === props.live?.postId
        ? livePlace()?.after
        : (active() ?? items()[0]?.id);
    const listed = new Map(next.map((item) => [item.id, item]));
    if (watching && !listed.has(watching)) {
      // It is gone, so the list starts again without it.
      setPicture(undefined);
      setItems([]);
      await new Promise((done) => setTimeout(done));
      if (stale()) return;
      setItems(next);
    } else {
      const above = items()
        .slice(0, index(watching) + 1)
        .flatMap(({ id }) => listed.get(id) ?? []);
      const placed = new Set(above.map(({ id }) => id));
      setItems([...above, ...next.filter(({ id }) => !placed.has(id))]);
    }
    cursor = page.cursor;
    busy = false;
    setHasMore(cursor !== null);
    setReading("stopped");
  }
  /** Takes everything off the screen and out of memory. */
  function empty() {
    settled();
    generation++;
    cursor = undefined;
    busy = false;
    setPicture(undefined);
    setItems([]);
    setHasMore(true);
    props.kept?.clear();
  }
  function reload() {
    settled();
    setPicture(undefined);
    generation++;
    cursor = undefined;
    busy = false;
    setItems([]);
    setHasMore(true);
    void read(true);
  }
  onSettled(() => {
    if (kept) void renew(kept.msLeft);
    else void read();
  });
  // Whoever it was kept for has changed: it is not shown to anybody else.
  createEffect(
    () => props.kept?.version(),
    (next, prev) => {
      if (prev !== undefined && next !== prev && unread !== undefined) reload();
    },
  );
  createEffect(
    () => props.refreshKey ?? 0,
    (next, prev) => {
      if (prev !== undefined && next !== prev) reload();
    },
  );
  const state = () =>
    items().length || reading() === "stopped"
      ? "ready"
      : reading() === "now"
        ? "loading"
        : "failed";
  const index = (id: string | undefined) =>
    items().findIndex((item) => item.id === id);
  /** Which video the broadcast comes after; none puts it first. It is chosen
   * once, so nobody further down is moved off the video they are watching. */
  const livePlace = createMemo<{ id: string; after?: string } | undefined>(
    (before) => {
      const id = props.live?.postId;
      if (!id || !items().length) return undefined;
      if (before?.id === id) return before;
      const watching = untrack(active) ?? untrack(() => props.startAt);
      return { id, after: index(watching) > 0 ? watching : undefined };
    },
  );
  const posts = createMemo(() => {
    const rows = items().map(({ id }) => ({ id, placeholder: true as const }));
    const id = props.live?.postId;
    if (id)
      rows.splice(index(livePlace()?.after) + 1, 0, { id, placeholder: true });
    return rows;
  });
  /** Where to open: a broadcast that comes first is not scrolled past. */
  const openOn = () =>
    props.live && !livePlace()?.after ? props.live.postId : props.startAt;
  // A broadcast waits for the first videos, which settle where it goes.
  const shown = () =>
    items().length > 0 || (!!props.live && reading() !== "now");
  // Beside a broadcast alone, a failed read is only tried again when asked.
  const readsOn = () => items().length > 0 && hasMore();
  // Counted in rows, so the videos on both sides of a broadcast load ahead.
  const place = (id: string | undefined) =>
    posts().findIndex((post) => post.id === id);
  const near = (id: string) =>
    Math.abs(place(id) - Math.max(0, place(active()))) <= 1;
  // On any other video, a swipe reads on.
  const stuck = () =>
    reading() !== "now" &&
    hasMore() &&
    shown() &&
    active() === posts().at(-1)?.id;
  const row = (id: string, context: VerticalFeedPlaceholderContext) => (
    <Show
      when={items().find((item) => item.id === id)}
      fallback={
        <Show when={props.live?.postId === id ? props.live : undefined}>
          {(live) => <FeedLive live={live()} />}
        </Show>
      }
    >
      {(item: Accessor<MediaFeedItem>) => (
        <FeedVideo
          item={item()}
          context={context}
          near={near(id)}
          picture={picture()?.id === id ? picture()?.canvas : undefined}
          activities={props.activities?.(item()) ?? []}
          share={props.share(item())}
          onSong={() => props.onSong(item())}
          onRevoke={
            props.onRevoke ? () => props.onRevoke!(item()) : undefined
          }
          moreBelowHeader={props.moreBelowHeader ?? false}
        />
      )}
    </Show>
  );
  return (
    <main
      ref={(element) => {
        root = element;
      }}
      class="relative h-[100dvh] bg-background text-foreground md:h-screen"
      data-video-feed={state()}
    >
      <h1 class="sr-only">For You</h1>
      <Show when={state() === "loading"}>
        <div class="flex h-full items-center justify-center">
          <Spinner size="lg" label="Loading" />
        </div>
      </Show>
      <Show when={state() === "failed" && !shown()}>
        <FeedMessage
          text="Couldn’t load the feed."
          action="Try again"
          onAction={() => void read()}
        />
      </Show>
      <Show when={state() === "ready" && !shown()}>
        <FeedMessage
          text="Nothing here yet"
          action={hasMore() ? "Load more" : "Browse songs"}
          onAction={() => (hasMore() ? void read() : props.onBrowse())}
        />
      </Show>
      <Show when={shown()}>
        <VerticalFeed
          posts={posts()}
          initialPostId={openOn()}
          autoplay
          muted={muted()}
          onMuteToggle={(_id, next) => setMuted(next)}
          hasMore={readsOn()}
          onEndReached={() => void read()}
          onActivePostChange={(id) => {
            setActive(id);
            if (index(id) >= 0) props.onVideo?.(id);
          }}
          feedLabel="Videos"
          hasMobileFooter
          renderPlaceholder={row}
        />
      </Show>
      <Show when={stuck()}>
        <div class="pointer-events-none absolute inset-x-0 top-[calc(env(safe-area-inset-top,0px)+4rem)] z-50 flex justify-center">
          <div class="pointer-events-auto flex items-center gap-3 rounded-full bg-card p-2">
            <Show when={reading() === "failed"}>
              <p class="pl-2 text-sm text-foreground" role="status">
                Couldn’t load more.
              </p>
            </Show>
            <Button size="sm" variant="secondary" onClick={() => void read()}>
              {reading() === "failed" ? "Try again" : "Load more"}
            </Button>
          </div>
        </div>
      </Show>
    </main>
  );
}
