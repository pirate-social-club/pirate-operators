import { openingFailure, permanentRefusal, publicVideoSource } from "../live/member-service.ts";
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
  Avatar,
  toast,
  Button,
  IconChatCircleDots,
  IconMicrophoneStage,
  IconMusicNote,
  IconShareNetwork,
  IconVideoCamera,
  createMediaQuery,
} from "../design-system.ts";
import { ErrorState } from "../ui/error-state.tsx";
import type { PublicLivePostView } from "../api-contract.ts";
import { FeedLive } from "./feed-live.tsx";
import { FeedScroll, type FeedRowContext } from "./feed-scroll.tsx";
import { LazyMediaMore } from "./lazy-media-more.tsx";
import {
  MediaHttpError,
  type MediaClient,
  type MediaFeedItem,
} from "./client.ts";
import { MEDIA_VERSION } from "../../../../packages/community-media/contracts.ts";
import type { KeptFeed, KeptPage, KeptPicture } from "./kept-feed.ts";
import { FeedSkeleton, frameClass } from "./feed-skeleton.tsx";
import { FeedVideoPlayer } from "./feed-video-player.tsx";
import { songLine } from "./post-labels.tsx";

export type WhenSelected = (resume: () => void) => void;

export interface FeedActivity {
  readonly id: "study" | "karaoke" | "dance";
  readonly label: string;
  /** Returns a cancellation for a choice still waiting when this clip is left. */
  readonly open: (whenSelected: WhenSelected) => void | (() => void);
  /** What it can win now. */
  readonly rewards?: readonly { readonly label: string }[];
}

export interface FeedAuthor {
  readonly handle: string;
  readonly avatarSrc?: string;
  /** Opens their profile, for one who has a name. */
  readonly open?: () => void;
}

/** How many pages with nothing to show are read past without being asked. */
const PAGES = 5;

/** How long after a first list that failed it is asked for again. */
const RETRY_MS = 2_000;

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
 * on a desktop (Paper Screens/Posts/Feed, 8YJ-0). The artist
 * stands beside the title when the community names one. */
function FeedVideo(props: {
  item: MediaFeedItem;
  context: FeedRowContext;
  /** Loaded ahead of the swipe that reaches it. */
  near: boolean;
  /** Whether its video is asked for, or held. */
  load: boolean;
  activities: readonly FeedActivity[];
  onActivity: (activity: FeedActivity) => void;
  onLeave: () => void;
  /** Not known for a video from before authors were recorded. */
  author?: FeedAuthor;
  onShare: () => void;
  picture?: HTMLCanvasElement;
  onSong: () => void;
  onRevoke?: () => void;
  onReport?: () => void;
  moreBelowHeader: boolean;
}) {
  // ownedWrite: the effect below writes it from its apply phase.
  const [paused, setPaused] = createSignal(false, { ownedWrite: true });
  const desktop = createMediaQuery("(min-width: 768px)");
  const playing = () => props.context.autoplay() && !paused();
  // A browser may refuse sound for one video. That one plays muted and says so;
  // the person's choice stays, and it is asked for again on the next video.
  const [refused, setRefused] = createSignal(false, { ownedWrite: true });
  // A broadcast deactivates this row. Removal can dispose it while still active.
  onCleanup(() => props.onLeave());
  // Swiping back to a video plays it, whoever paused it before.
  createEffect(
    () => props.context.active(),
    (active) => {
      if (active) return;
      props.onLeave();
      setPaused(false);
      setRefused(false);
    },
  );
  const rewards = () => props.activities.flatMap((activity) => activity.rewards ?? []);
  const muted = () => refused() || (props.context.muted() ?? true);
  // The menu runs an action only after it has closed. Safari blocks a page that
  // opens that late, so Report acts on the event that the menu itself acts on:
  // a click in the sheet of a phone, the release or a key in a wide menu.
  const reportRow = () => `report-${props.item.id}`;
  let tapped = false;
  const onTap = (event: MouseEvent | KeyboardEvent) => {
    const row = (event.target as Element | null)?.closest?.("[data-media-more-row]");
    if (row?.getAttribute("data-media-more-row") !== reportRow()) return;
    const acts = row.tagName === "BUTTON"
      ? event.type === "click"
      : event instanceof KeyboardEvent
        ? !event.repeat && (event.key === "Enter" || event.key === " ")
        : event.type === "pointerup" && event.button === 0;
    if (!acts) return;
    tapped = true;
    props.onReport?.();
  };
  const taps = ["click", "pointerup", "keydown"] as const;
  for (const tap of taps) document.addEventListener(tap, onTap, true);
  onCleanup(() => {
    for (const tap of taps) document.removeEventListener(tap, onTap, true);
  });
  const report = () => {
    if (!tapped) props.onReport?.();
    tapped = false;
  };

  const rail = () => (
    <div class="flex flex-col items-center gap-2 md:gap-6" data-feed-rail>
      <Show when={props.author}>
        {(author) => {
          const avatar = () => <Avatar fallback={author().handle} src={author().avatarSrc} size="md" />;
          return (
            <Show when={author().open} fallback={<span aria-hidden="true">{avatar()}</span>}>
              <button
                type="button"
                aria-label={`Open ${author().handle}`}
                data-feed-action="author"
                class="cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => author().open?.()}
              >
                {avatar()}
              </button>
            </Show>
          );
        }}
      </Show>
      <RailButton label="Share video" id="share" onClick={() => props.onShare()}>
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
              onClick={() => props.onActivity(activity)}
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
          <Show
            when={props.load}
            fallback={<div class="h-full w-full bg-black" />}
          >
            <FeedVideoPlayer
              videoUrl={publicVideoSource(props.item)}
              isPlaying={playing()}
              isMuted={muted()}
              priorityLoad={props.near}
              picture={props.picture}
              onTogglePlay={() => {
                props.context.markUserInteracted();
                setPaused(playing());
              }}
              onPlayFailed={() => setPaused(true)}
              onMutedFallback={() => setRefused(true)}
            />
          </Show>
          {/* What is written over a video stays readable on a bright one. */}
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 top-0 z-30 h-36 bg-gradient-to-b from-background/70 to-transparent md:hidden"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0 z-30 h-48 bg-gradient-to-t from-background/85 via-background/40 to-transparent"
          />
          <LazyMediaMore
            active={props.context.active()}
            isMuted={muted()}
            belowHeader={props.moreBelowHeader}
            actions={[
              ...(props.onReport
                ? [{ id: reportRow(), label: "Report", onSelect: report }]
                : []),
              ...(props.onRevoke
                ? [{ id: "revoke", label: "Remove video", onSelect: props.onRevoke }]
                : []),
            ]}
            onToggleMute={() => {
              props.context.markUserInteracted();
              // On a refused video the choice is already sound: a tap only has
              // to turn it on here.
              if (refused()) setRefused(false);
              else props.context.reportMuteToggle(!muted());
            }}
          />
          {/* Both corners clear the phone's 4rem tabs. */}
          <div class="pointer-events-none absolute bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] left-0 right-0 z-40 flex flex-col items-start gap-1 py-6 pl-6 pr-20 md:bottom-4 md:left-6 md:right-6 md:p-0">
            <Show when={props.author}>
              {(author) => (
                <Show
                  when={author().open}
                  fallback={
                    <span class="max-w-full truncate text-lg font-semibold leading-7 text-white" data-feed-author>
                      {author().handle}
                    </span>
                  }
                >
                  <button
                    type="button"
                    class="pointer-events-auto max-w-full cursor-pointer truncate text-left text-lg font-semibold leading-7 text-white hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-feed-author
                    onClick={() => author().open?.()}
                  >
                    {author().handle}
                  </button>
                </Show>
              )}
            </Show>
            <button
              type="button"
              class="pointer-events-auto block max-w-full cursor-pointer truncate text-left text-base leading-5 text-white/70 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-feed-song={props.item.songKey}
              onClick={() => props.onSong()}
            >
              {songLine(props.item)}
            </button>
            <Show when={rewards().length > 0}>
              <button
                type="button"
                aria-label={`Rewards for ${props.item.title}`}
                class="pointer-events-auto flex cursor-pointer gap-1 rounded-full pt-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-feed-rewards
                onClick={() => props.onSong()}
              >
                <For each={rewards()}>
                  {(reward) => (
                    <span class="inline-flex h-7 items-center rounded-full bg-black/60 px-2 text-sm font-semibold leading-5 text-warning">
                      {reward.label}
                    </span>
                  )}
                </For>
              </button>
            </Show>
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

/** The server said no, which is not the same as not being reached. */
const refused = (error: unknown) =>
  error instanceof MediaHttpError &&
  [401, 403, 404, 410].includes(error.status);

// A configuration change invalidates this read. Check again under the new
// configuration, unless the other request in the pair was refused.
const configurationChanged = (error: unknown) =>
  error instanceof MediaHttpError && error.status === 409 && error.code === "dance_private_configuration_changed";
const permanentFeedRefusal = (error: unknown) => permanentRefusal(error) && !configurationChanged(error);

export function MediaFeed(props: {
  client: Pick<MediaClient, "feed"> & Partial<Pick<MediaClient, "linked">>;
  /** The video a shared link names. It comes first, before the newest. */
  linked?: string;
  /** The videos as they were left, for coming back to. */
  kept?: KeptFeed;
  /** The broadcast that is on now, if there is one. */
  live?: PublicLivePostView;
  /** Who broadcasts it, and where. */
  liveHost?: string;
  community?: string;
  /** The video to open on, when it is still among the first ones. */
  startAt?: string;
  onVideo?: (id: string) => void;
  /** The first video has a frame to show, or there is none to wait for. */
  onShown?: () => void;
  /** The first active video has started advancing frames. */
  onMoving?: () => void;
  activities?: (item: MediaFeedItem) => readonly FeedActivity[];
  authorOf?: (item: MediaFeedItem) => FeedAuthor | undefined;
  onShare: (item: MediaFeedItem) => void;
  /** The videos on show, once read and whenever there are more. */
  onItems?: (items: readonly MediaFeedItem[]) => void;
  onSong: (item: MediaFeedItem) => void;
  onRevoke?: (item: MediaFeedItem) => void;
  /** Only where the community has a place for reports. */
  onReport?: (item: MediaFeedItem) => void;
  onBrowse: () => void;
  moreBelowHeader?: boolean;
  refreshKey?: number;
}) {
  const kept = untrack(() => (props.linked ? undefined : props.kept?.take()));
  const [items, setItems] = createSignal<readonly MediaFeedItem[]>(
      kept?.items ?? [],
    ),
    [picture, setPicture] = createSignal<KeptPicture | undefined>(
      kept?.picture,
      { ownedWrite: true },
    ),
    [hasMore, setHasMore] = createSignal(kept?.cursor !== null),
    [reading, setReading] = createSignal<"now" | "stopped" | "failed">("now"),
    /** What was kept is on show, and reading it again failed. */
    [stale, setStale] = createSignal(false),
    [active, setActive] = createSignal<string | undefined>(undefined, {
      ownedWrite: true,
    }),
    [muted, setMuted] = createSignal(true),
    /** The video on screen, once it has a frame to show or has failed. */
    [begun, setBegun] = createSignal<string | undefined>(undefined, {
      ownedWrite: true,
    });
  /** Where to read on from: undefined before the first page, null after the
   * last. Each page moves it, so a failed one is all that is read again. */
  let cursor: string | null | undefined = kept?.cursor;
  // A restored row can reach the end on mount, before renew starts.
  // Reserve the first read for refreshing the page that owns the cursor.
  let busy = kept !== undefined,
    retried = false,
    /** A stale page can repeat this video until the next fresh lookup. */
    missingLink: string | undefined,
    /** The linked video still has to be read. */
    unlinked = true,
    /** It was here, so its viewer is not told that it never was. */
    linkSeen = false;
  let reads = new AbortController();
  let root: HTMLElement | undefined;
  let mounted = false;
  /** Read once: the first video on screen already counts as the one left. */
  let openAt = untrack(() => props.startAt);
  /** Set while what is on show has not been read again since it was kept. */
  let unread: ReturnType<typeof setTimeout> | undefined;
  let keptUntil = 0;
  // The account change clears retained rows immediately. Keep only the tap
  // until the fresh page confirms which clip is actually on screen.
  let choice: { id: string; cancel: () => void; restoring?: boolean; resume?: () => void } | undefined;
  function cancelChoice() {
    choice?.cancel();
    choice = undefined;
  }
  function choose(id: string, activity: FeedActivity) {
    const cancel = activity.open((resume) => {
      if (choice?.restoring) choice.resume = resume;
      else resume();
    });
    // A rejected Dance tap has no cancellation of its own.
    if (cancel) choice = { id, cancel };
  }
  function settled() {
    clearTimeout(unread);
    unread = undefined;
  }
  onCleanup(() => {
    reads.abort();
    cancelChoice();
    settled();
    root?.removeEventListener("timeupdate", onMoving, true);
    leavePicture();
  });
  /** One small frame of the video being left. */
  function leavePicture() {
    const id = untrack(active);
    const video = id ? videoOf(id) : undefined;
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
    const { signal } = reads;
    let failure: unknown;
    const first = reset || !items().length;
    // A link can be playing when the first ordinary page is retried.
    let asked = first || cursor === undefined ? props.kept?.reading() : undefined;
    busy = true;
    setReading("now");
    const seen = reset ? new Set<string>() : new Set(items().map(({ id }) => id));
    let ordinary: KeptPage | undefined,
      found: readonly MediaFeedItem[] = [],
      linked: MediaFeedItem | undefined,
      placed: MediaFeedItem | undefined,
      feedDone = false,
      end: "stopped" | "failed" = "stopped";
    // Both leave at once; the list alone does not stand in for a lost answer.
    const linkId = first && unlinked ? untrack(() => props.linked) : undefined;
    const link = linkId ? readLinked(linkId, signal) : undefined;
    const earlyLink = Boolean(link && (!openAt || openAt === linkId));
    link?.then(
      (got) => {
        const one = got[0];
        if (!earlyLink || !one || signal.aborted || feedDone) return;
        placed = one;
        seen.add(one.id);
        unlinked = false;
        linkSeen = true;
        setItems([one]);
      },
      () => undefined,
    );
    try {
      for (let n = 0; n < PAGES && cursor !== null && !found.length; n++) {
        const page = await props.client.feed(cursor, signal);
        // Resolve a conflicting row before deciding whether this page is empty.
        if (link && page.items.some(({ id }) => id === linkId)) await link;
        if (signal.aborted) return;
        cursor = page.cursor;
        const listed = missingLink ? page.items.filter(({ id }) => id !== missingLink) : page.items;
        found = listed.filter(({ id }) => !seen.has(id));
        if (asked) {
          ordinary = { items: listed, cursor };
          // The only listed video is already playing. Save its page once,
          // before reading ahead for another video to show.
          if (listed.length && !found.length && cursor !== null) {
            props.kept?.keep(asked, ordinary);
            asked = undefined;
          }
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      failure = error;
      end = "failed";
    }
    feedDone = true;
    try {
      linked = (await link)?.[0];
      if (signal.aborted) return;
      if (link) unlinked = false;
      if (linked) linkSeen = true;
    } catch (error) {
      if (signal.aborted) return;
      // Retrying the pair would repeat a refused list, even if the link failed temporarily.
      if (!permanentFeedRefusal(failure)) failure = error;
      end = "failed";
      found = [];
      cursor = undefined;
    }
    if (end === "failed" && !linked) {
      if (signal.aborted) return;
      // The first list is tried once more by itself. A broadcast is on show
      // without it, and does not wait for that.
      if (first && !retried && !props.live && !permanentFeedRefusal(failure) &&
          !(failure instanceof DOMException && failure.name === "TimeoutError")) {
        retried = true;
        await new Promise((done) => setTimeout(done, RETRY_MS));
        if (signal.aborted) return;
        busy = false;
        return read(reset);
      }
    }
    busy = false;
    if (placed) {
      if (found.length) setItems((before) => [...before, ...found]);
    } else {
      const next = linked ? [linked, ...found.filter(({ id }) => id !== linked.id)] : found;
      setItems((before) => (reset ? next : [...before, ...next]));
    }
    setHasMore(cursor !== null);
    setReading(end);
    if (first && end === "failed" && !linked && !props.live)
      openingFailure(failure, () => !signal.aborted && state() === "failed" && !shown());
    if (choice?.restoring && !linked && !found.length) cancelChoice();
    if (asked && end !== "failed" && ordinary) props.kept?.keep(asked, ordinary);
  }
  /** The linked video, or nothing if it cannot be watched: then this says so,
   * and the others are there. Any other failure is thrown. */
  async function readLinked(id: string, signal: AbortSignal) {
    const missing = () => {
      if (!signal.aborted && id === props.linked) {
        missingLink = id;
        props.kept?.drop(id);
        if (!linkSeen) toast.info("This video isn’t here.");
      }
      return [];
    };
    try {
      const { items } = await props.client.linked!(id, signal);
      return items.length ? items : missing();
    } catch (error) {
      if (error instanceof MediaHttpError) {
        if (configurationChanged(error)) throw error;
        if ([403, 404, 409, 410].includes(error.status)) return missing();
      }
      throw error;
    }
  }
  /** Reads what was kept again, behind it. The video on screen stays where it
   * is: whatever is new comes after it. */
  async function renew(msLeft: number) {
    const { signal } = reads;
    const asked = props.kept!.reading();
    busy = true;
    setReading("now");
    setStale(false);
    keptUntil = performance.now() + msLeft;
    // However this read goes, nothing outlives the time it was kept for.
    unread = setTimeout(reload, msLeft);
    let page;
    try {
      page = await props.client.feed(undefined, signal);
      if (signal.aborted) return;
    } catch (error) {
      if (signal.aborted) return;
      busy = false;
      if (refused(error)) empty();
      else setStale(true);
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
      if (signal.aborted) return;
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
  function retry() {
    window.pirateAddressRetry?.();
    if (!stale()) return void read();
    const msLeft = keptUntil - performance.now();
    if (msLeft <= 0) return reload();
    settled();
    void renew(msLeft);
  }
  function restartReads() {
    reads.abort();
    reads = new AbortController();
  }
  /** Takes everything off the screen and out of memory. */
  function empty() {
    settled();
    restartReads();
    cursor = undefined;
    busy = false;
    setPicture(undefined);
    setItems([]);
    setHasMore(true);
    props.kept?.clear();
  }
  function reload(restore = false) {
    if (restore && choice) choice.restoring = true;
    else cancelChoice();
    settled();
    setPicture(undefined);
    restartReads();
    cursor = undefined;
    missingLink = undefined;
    unlinked = true;
    retried = false;
    setStale(false);
    setItems([]);
    setHasMore(true);
    busy = false;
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
      if (prev !== undefined && next !== prev && unread !== undefined) reload(true);
    },
  );
  // Another link opened on the same page, or the way back to Home from one.
  createEffect(
    () => props.linked,
    (next, prev) => {
      if (!mounted) return void (mounted = true);
      if (next === prev) return;
      linkSeen = false;
      openAt = next;
      setActive(undefined);
      reload();
    },
  );
  createEffect(items, (now) => {
    if (now.length) props.onItems?.(now);
  });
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
  const linkedShown = () => (index(props.linked) >= 0 ? props.linked : undefined);
  /** The linked video stands in for one that is not among the first. */
  const startAt = () =>
    props.linked && index(openAt) < 0 ? linkedShown() : openAt;
  /** Which video the broadcast comes after; none puts it first. It is chosen
   * once, so nobody further down is moved off the video they are watching. */
  const livePlace = createMemo<{ id: string; after?: string } | undefined>(
    (before) => {
      const id = props.live?.postId;
      if (!id || !items().length) return undefined;
      if (before?.id === id) return before;
      const watching = untrack(active) ?? untrack(startAt);
      if (watching && watching === untrack(linkedShown)) return { id, after: watching };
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
    props.live && !livePlace()?.after ? props.live.postId : startAt();
  // A broadcast waits for the first videos, which settle where it goes.
  const shown = () =>
    items().length > 0 || (!!props.live && reading() !== "now");
  // A stale page must refresh before its cursor can be used.
  const readsOn = () => items().length > 0 && hasMore() && !stale();
  // Counted in rows, so the videos on both sides of a broadcast load ahead.
  const place = (id: string | undefined) =>
    posts().findIndex((post) => post.id === id);
  const near = (id: string) =>
    Math.abs(place(id) - Math.max(0, place(active()))) <= 1;
  /** The videos that are asked for or held: the one on screen, the two after
   * it once it shows, and the one before it if it was there already. All
   * others are let go, so a long list costs no more than a short one. */
  const held = createMemo<ReadonlySet<string>>((before) => {
    const rows = posts(),
      now = Math.max(0, place(active() ?? openOn())),
      current = rows[now]?.id;
    // A broadcast has no video of its own to wait for.
    const shows =
      !!current && (begun() === current || current === props.live?.postId);
    return new Set(
      rows
        .filter(
          ({ id }, at) =>
            at === now ||
            (at > now && at <= now + 2 && shows) ||
            (at >= now - 1 && at <= now + 2 && !!before?.has(id)),
        )
        .map(({ id }) => id),
    );
  });
  const videoOf = (id: string) =>
    [...(root?.querySelectorAll<HTMLElement>("[data-media-post]") ?? [])]
      .find((post) => post.dataset.mediaPost === id)
      ?.querySelector("video");
  /** One that failed has nothing more to wait for either. */
  const hasFrame = (id: string) => {
    const video = videoOf(id);
    return !!video && (video.readyState >= 2 || !!video.error);
  };
  let moved = false;
  function onMoving(event: Event) {
    if (moved || !(event.target instanceof HTMLVideoElement) || event.target.currentTime <= 0)
      return;
    const id = event.target.closest<HTMLElement>("[data-media-post]")?.dataset
      .mediaPost;
    if (id && id === active()) {
      moved = true;
      root?.removeEventListener("timeupdate", onMoving, true);
      props.onMoving?.();
    }
  }
  function onFirstFrame(event: Event) {
    if (!(event.target instanceof HTMLVideoElement)) return;
    const id = event.target.closest<HTMLElement>("[data-media-post]")?.dataset
      .mediaPost;
    if (id && id === active()) setBegun(id);
  }
  createEffect(
    () =>
      begun() !== undefined ||
      (!!props.live && active() === props.live.postId) ||
      (!items().length && reading() !== "now"),
    (shows) => {
      if (shows) props.onShown?.();
    },
  );
  // On any other video, a swipe reads on.
  const stuck = () =>
    reading() !== "now" &&
    hasMore() &&
    shown() &&
    active() === posts().at(-1)?.id;
  const row = (id: string, context: FeedRowContext) => (
    <Show
      when={items().find((item) => item.id === id)}
      fallback={
        <Show when={props.live?.postId === id ? props.live : undefined}>
          {(live) => <FeedLive live={live()} host={props.liveHost} community={props.community} />}
        </Show>
      }
    >
      {(item: Accessor<MediaFeedItem>) => (
        <FeedVideo
          item={item()}
          context={context}
          near={near(id)}
          load={held().has(id)}
          picture={picture()?.id === id ? picture()?.canvas : undefined}
          activities={props.activities?.(item()) ?? []}
          onActivity={(activity) => choose(id, activity)}
          onLeave={() => {
            if (choice?.id === id && !choice.restoring) cancelChoice();
          }}
          author={props.authorOf?.(item())}
          onShare={() => props.onShare(item())}
          onSong={() => props.onSong(item())}
          onRevoke={
            props.onRevoke ? () => props.onRevoke!(item()) : undefined
          }
          onReport={
            props.onReport ? () => props.onReport!(item()) : undefined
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
        // Neither of these bubbles.
        for (const kind of ["loadeddata", "error"])
          element.addEventListener(kind, onFirstFrame, true);
        element.addEventListener("timeupdate", onMoving, true);
      }}
      class="relative h-[100dvh] bg-background text-foreground md:h-[var(--feed-height,100vh)]"
      data-video-feed={state()}
    >
      <h1 class="sr-only">For You</h1>
      <Show when={state() === "loading"}>
        <FeedSkeleton />
      </Show>
      <Show when={state() === "failed" && !shown()}>
        <div class="flex h-full items-center">
          <ErrorState
            page
            error
            tone="failed"
            title="Couldn’t load the feed"
            primaryAction={{ label: "Try again", onClick: retry }}
          />
        </div>
      </Show>
      <Show when={state() === "ready" && !shown()}>
        <div class="flex h-full items-center">
          <ErrorState
            page
            tone="calm"
            title="Nothing here yet"
            primaryAction={{
              label: hasMore() ? "Load more" : "Browse songs",
              onClick: () => (hasMore() ? void read() : props.onBrowse()),
            }}
          />
        </div>
      </Show>
      <Show when={shown()}>
        <FeedScroll
          posts={posts()}
          initialPostId={openOn()}
          autoplay
          muted={muted()}
          onMuteToggle={(_id, next) => setMuted(next)}
          hasMore={readsOn()}
          onEndReached={(fromSwipe) => {
            if (reading() !== "failed" || (fromSwipe && cursor !== undefined)) void read();
          }}
          onActivePostChange={(id, row) => {
            setActive(id);
            setBegun(hasFrame(id) ? id : undefined);
            if (index(id) >= 0) props.onVideo?.(id);
            if (!choice?.restoring) return;
            // FeedScroll reports zero before scrolling to a remembered row.
            // Zero is final when the opening clip is gone or Live comes first.
            if (row === 0 && place(openOn()) > 0) return;
            if (choice.id !== id) return cancelChoice();
            const { resume } = choice;
            choice.restoring = false;
            choice.resume = undefined;
            resume?.();
          }}
          feedLabel="Videos"
          class="md:h-full md:[&>div]:h-full"
          renderPlaceholder={row}
        />
      </Show>
      {/* Below the header: further down it would lie under the video's buttons. */}
      <Show when={stale() ? shown() : stuck()}>
        <div data-refresh-notice={stale() ? "" : undefined} class="pointer-events-none absolute inset-x-0 top-[calc(env(safe-area-inset-top,0px)+4rem)] z-50 flex justify-center">
          <div class="pointer-events-auto flex items-center gap-3 rounded-full bg-card p-2">
            <Show when={reading() === "failed"}>
              <p class="pl-2 text-sm text-foreground" role="status">
                {stale() ? "Couldn’t refresh" : "Couldn’t load more."}
              </p>
            </Show>
            <Button
              size="sm"
              variant="secondary"
              onClick={retry}
            >
              {reading() === "failed" ? "Try again" : "Load more"}
            </Button>
          </div>
        </div>
      </Show>
    </main>
  );
}
