import { createEffect, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import clip from "../../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4?url";
import { MEDIA_VERSION } from "../../../../../packages/community-media/contracts.ts";
import { songEarnActivities, songPostComment } from "../../../test/shell-composition-inputs.tsx";
import {
  cn, createMediaQuery, IconArrowLeft, IconButton, IconX,
} from "../../design-system.ts";
import { MediaFeed } from "../../media/MediaFeed.tsx";
import { NotificationsPage } from "../notifications-page.tsx";
import { publicPlaybackAccess } from "../playback-access.ts";
import type { CommunityPost } from "../reference/community-model.ts";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { AppSidebar } from "../reference/app-sidebar.tsx";
import { MobileFooterNav, type FooterNavItemId } from "../reference/mobile-footer-nav.tsx";
import { primaryNavigation } from "../reference/navigation-model.ts";
import { createDiscussion, PlannedSong, PostActions, type PostComment } from "../../../test/song-engagement.tsx";
import { YourSongsPage, type LibrarySong } from "../reference/your-songs-page.tsx";
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
} from "../../live-status-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { PlayPauseButton, TrackTimeline } from "./playback-controls.tsx";
import { SongPlaybackProvider, useSongPlayback } from "./playback-context.tsx";
import { createTrackSession, playbackMessage, type PersistentPlaybackTrack } from "./track-session.ts";

const meta = {
  title: "Shell/Flows/NowPlayingBar (planned)",
  tags: ["flow", "planned"],
  parameters: {
    layout: "fullscreen",
    docs: { description: { component:
      "Paper Parts/Songs/NowPlayingBar. The app player runs a silent local recording. Scroll past the current song in a community or its comments. Select the player title to find it again. Drag the desktop timeline to seek. Pause also cancels a pending start. For You pauses playback. The bar, artist credit, voting and comments are planned. Votes, comments and replies follow the song until reload.",
    } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const artwork = "/storybook/karaoke-artwork.svg";
const first = { id: "dawn", title: "Signal at Dawn", artist: "The Tidewater", artwork };
const songs: LibrarySong[] = [
  { id: "waves", title: "Midnight Waves", community: "tide.pirate" },
  { id: "harbor", title: "Harbor Lights", community: "tidewater.pirate", artist: "The Tidewater" },
  { id: "low", title: "Low Tide", community: "saltline.pirate" },
  { id: "boats", title: "Paper Boats", community: "tide.pirate" },
  { id: "pier", title: "North Pier", community: "gull.pirate" },
  first,
  { ...first, id: "sessions", title: "Signal at Dawn (Live from the Harbor Sessions)" },
].map(song => ({ ...song, songPath: song.id }));
const communityOf = (song: LibrarySong) => song.community ?? "Harbor Collective";
const catalog: LibrarySong[] = [
  ...songs,
  ...["Breakwater", "In the Shallows", "The Crossing", "Beacon", "Homeward", "Last Ferry"].map(
    (title, i) => ({ id: "coast-" + i, title, artist: first.artist }),
  ),
];
const readAudio = async () => publicPlaybackAccess("/storybook/player-silence.flac");
const tabs = primaryNavigation.map(({ id, label }) => ({ id, label, iconKind: id }));

function songPost(song: LibrarySong, readPlayback: typeof readAudio): CommunityPost {
  return {
    id: song.id, kind: "song", title: song.title, mediaTitle: song.title,
    mediaArtist: song.artist, mediaSrc: song.artwork, readPlayback,
    authorHandle: "wavemaker", authorPersonaId: "wavemaker",
    body: song.id === first.id ? "Recorded at first light." : song.id === "harbor" ? "Late-night loop, take two." : "",
  };
}

function commentsFor(song: LibrarySong): PostComment[] {
  const comments = [songPostComment(song.title)];
  if (song.id !== first.id) return comments;
  return comments.concat([
    ["lowtide", "Is there a longer version of the intro?"],
    ["harbor.8s28", "I heard this on the first ferry out this morning."],
    ["daybreak", "That bass line at the end of the second verse!"],
    ["southwind", "The harmonies sound so good on headphones."],
    ["seaglass", "I keep coming back to the last chorus."],
  ].map(([authorHandle, body], i) => ({
    id: "dawn-" + i, authorHandle, authorPersonaId: authorHandle, body, ageLabel: "2h", voteCount: 0,
  })));
}

function PlayerBar(props: {
  song: LibrarySong;
  track: PersistentPlaybackTrack;
  open: () => void;
  close: () => void;
  locale?: LocaleCode;
}) {
  const desktop = createMediaQuery("(min-width: 48rem)");
  const locale = props.locale ?? liveStatusLocale();
  const issueAttrs = liveStatusLocaleAttrs(locale);
  const retry = () => !!props.track.issue() && props.track.issue() !== "blocked";
  const issueText = () => {
    const issue = props.track.issue();
    return issue && playbackMessage(issue, "short", locale);
  };
  const status = () => {
    if (props.track.stalled()) return "Still loading";
    return issueText();
  };
  const isLocalizedIssue = () => !props.track.stalled() && !!issueText();
  return (
    <section aria-label="Song player" class="flex h-17 shrink-0 items-center gap-3 border-t border-border bg-card ps-4 pe-1 text-card-foreground md:h-19 lg:gap-6 md:ps-6 md:pe-4">
      <button type="button" class="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-w-48 md:flex-none md:basis-[28%]"
        onClick={props.open}>
        <span class="sr-only">Open </span>
        <Show when={props.song.artwork}>
          <img class="size-11 shrink-0 rounded-md object-cover md:size-12" src={props.song.artwork} alt="" />
        </Show>
        <span class="min-w-0">
          <span class="block truncate text-base font-semibold leading-snug">{props.song.title}</span>
          <Show when={status() || props.song.artist}>
            <span
              aria-hidden={status() ? "true" : undefined}
              lang={isLocalizedIssue() ? issueAttrs.lang : undefined}
              dir={isLocalizedIssue() ? issueAttrs.dir : undefined}
              class="block truncate text-sm text-muted-foreground"
            >
              {status() || props.song.artist}
            </span>
          </Show>
        </span>
      </button>
      <span
        role="status"
        lang={isLocalizedIssue() ? issueAttrs.lang : undefined}
        dir={isLocalizedIssue() ? issueAttrs.dir : undefined}
        class="sr-only"
      >
        {status()}
      </span>
      <Show when={desktop()}>
        <TrackTimeline variant="bar" title={props.song.title}
          position={props.track.position()} duration={props.track.duration()}
          canSeek={props.track.canSeek()} onSeek={ms => props.track.seek(ms)} />
      </Show>
      <div class="flex shrink-0 items-center gap-1">
        <PlayPauseButton
          title={props.song.title}
          playing={props.track.playing()}
          buffering={props.track.waiting()}
          retry={retry()}
          onPlay={() => props.track.play()}
          onPause={() => props.track.pause()}
        />
        <IconButton aria-label="Close player" variant="ghost" class="size-11 text-muted-foreground" onClick={props.close}>
          <IconX aria-hidden="true" class="size-5" />
        </IconButton>
      </div>
    </section>
  );
}

type Page =
  | { kind: "song"; song: LibrarySong }
  | { kind: "community"; name: string }
  | { kind: "outside"; label: string };

function ListeningSession(props: { startInCommunity?: boolean; failFirst?: boolean }) {
  let failed = false;
  const reader = async () => {
    if (props.failFirst && !failed) {
      failed = true;
      throw new Error("Fixture playback unavailable");
    }
    return readAudio();
  };
  const playback = useSongPlayback()!;
  const [tab, setTab] = createSignal<FooterNavItemId>("songs");
  const [page, setPage] = createSignal<Page | undefined>(
    props.startInCommunity ? { kind: "community", name: communityOf(first) } : undefined,
  );
  const detail = () => { const p = page(); return p?.kind === "song" ? p.song : undefined; };
  const community = () => { const p = page(); return p?.kind === "community" ? p.name : undefined; };
  const outside = () => { const p = page(); return p?.kind === "outside" ? p.label : undefined; };
  const history: { page?: Page; top: number; opener: Element | null }[] = [];
  const threads = new Map(catalog.map(song => [song.id, createDiscussion(commentsFor(song))]));
  const replying = () => threads.get(detail()?.id ?? "")?.target();
  const onForYou = () => tab() === "home" && !page();
  const activeTab = () => community() ? "none" : tab();
  let content!: HTMLDivElement;
  const currentSong = () => catalog.find(song => song.id === playback.active()?.postId);
  const control = (id: string) =>
    content.querySelector<HTMLButtonElement>(`[data-song-player="${id}"] button[aria-busy]`);
  const [inline, setInline] = createSignal(false, { ownedWrite: true });
  const showBar = () => !outside() && !onForYou() && !inline();

  // Reserve the bar until the destination has its saved scroll position.
  // Otherwise a taller viewport can clamp Back near the end of a thread.
  let entryTop: number | undefined;
  const enter = (next?: Page, top = 0) => {
    entryTop = top;
    setInline(false);
    setPage(next);
  };

  // The fixed phone header masks part of the scroll area. Follow the actual
  // Play button, including when the feed switches between Feed and Songs.
  createEffect(() => [playback.active(), page()] as const, ([track, current]) => {
    if (entryTop !== undefined) {
      content.scrollTop = entryTop;
      entryTop = undefined;
    }
    if (!track || !current || current.kind === "outside") {
      setInline(false);
      return;
    }
    let wasVisible = false;
    const measure = () => {
      const button = control(track.postId);
      const bounds = button?.getBoundingClientRect();
      const header = content.querySelector("main header")?.getBoundingClientRect();
      const viewport = content.getBoundingClientRect();
      const center = bounds && bounds.top + bounds.height / 2;
      const visible = center !== undefined && center > Math.max(viewport.top, header?.bottom ?? 0)
        && center < viewport.bottom;
      if (visible && document.activeElement?.closest('[aria-label="Song player"]')) {
        button?.focus({ preventScroll: true });
      }
      // Keep the last reply in view when End or a fast scroll reveals the bar.
      const top = content.scrollTop;
      if (wasVisible && !visible && top > 0 && top + content.clientHeight >= content.scrollHeight - 1) {
        requestAnimationFrame(() => {
          if (content.scrollTop === top) content.scrollTop = content.scrollHeight;
        });
      }
      wasVisible = visible;
      setInline(visible);
    };
    const resize = new ResizeObserver(measure);
    resize.observe(content);
    const main = content.querySelector("main");
    if (main) resize.observe(main);
    content.addEventListener("scroll", measure);
    measure();
    return () => {
      resize.disconnect();
      content.removeEventListener("scroll", measure);
    };
  });

  const focusPage = (opener?: Element | null, songId?: string) => requestAnimationFrame(() => {
    const link = songId && community() ? content.querySelector(`a[href="/#song-${songId}"]`) : null;
    const target = opener && content.contains(opener) ? opener
      : opener instanceof HTMLButtonElement && opener.getAttribute("aria-label")?.startsWith("Comments,")
        ? link?.closest("article")?.querySelector('button[aria-label^="Comments,"]') ?? link
        : link;
    if (target instanceof HTMLElement && target.getClientRects().length) {
      target.focus({ preventScroll: true });
      return;
    }
    const region = Array.from(content.querySelectorAll<HTMLElement>("main, aside"))
      .find(element => element.getClientRects().length) ?? content;
    region.tabIndex = -1;
    region.classList.add("outline-none");
    region.focus({ preventScroll: true });
  });
  const visit = (next: Page) => {
    history.push({ page: page(), top: content.scrollTop, opener: document.activeElement });
    enter(next);
    focusPage();
  };
  const open = (id: string) => {
    const song = catalog.find(item => item.id === id);
    if (!song) return;
    if (detail()?.id === id) {
      content.scrollTop = 0;
      control(id)?.focus({ preventScroll: true });
    } else visit({ kind: "song", song });
  };
  const back = () => {
    const songId = detail()?.id;
    const previous = history.pop();
    enter(previous?.page, previous?.top);
    focusPage(previous?.opener, songId);
  };
  const navigate = (next: FooterNavItemId) => {
    history.length = 0;
    setPage(undefined);
    setTab(next);
    content.scrollTop = 0;
  };
  const previewOutside = (label: string) => visit({ kind: "outside", label });
  const activitiesFor = (id: string) => songEarnActivities(id).map(activity => ({
    ...activity, onClick: () => previewOutside(activity.label),
  }));
  const close = () => {
    playback.stop();
    focusPage();
  };

  // Enter the story mid-song. All subsequent actions use the same app session.
  onSettled(() => {
    const track = playback.activateAndPlay({
      postId: first.id, title: first.title, reader, cacheAccess: false,
    }, createTrackSession);
    track.audio.muted = true;
    track.audio.addEventListener("playing", () => track.seek(42_000), { once: true });
  });
  // Entering the video feed or an activity cancels even a pending start.
  createEffect(() => (onForYou() || outside()) && playback.active(), track => {
    if (track) track.pause();
  });
  createEffect(playback.active, track => {
    if (!track) return;
    const ended = () => {
      const focused = document.activeElement?.closest('[aria-label="Song player"]');
      playback.stop();
      if (focused) focusPage();
    };
    track.audio.addEventListener("ended", ended);
    return () => track.audio.removeEventListener("ended", ended);
  });

  return (
    <div class="flex h-dvh overflow-hidden bg-background text-foreground">
      <AppSidebar class="hidden md:flex" primaryItems={tabs} activeItemId={activeTab()}
        onNavigate={id => navigate(id as FooterNavItemId)} />
      {/* The fixed phone composer replaces the tabs. Reserve its field, padding and divider below the player. */}
      <div class={cn(
        "flex min-w-0 flex-1 flex-col",
        detail() && (replying()
          ? "pb-[calc(7.25rem+1px+env(safe-area-inset-bottom))] md:pb-0"
          : "pb-[calc(4.5rem+1px+env(safe-area-inset-bottom))] md:pb-0"),
      )}>
        <div ref={el => { content = el; }} class="min-h-0 flex-1 overflow-y-auto">
          <Switch>
            <Match when={outside()}>
              <main class="mx-auto w-full max-w-[640px] p-4">
                <IconButton variant="ghost" aria-label="Back" onClick={back}><IconArrowLeft class="size-5" /></IconButton>
                <h1 class="mt-4 text-2xl font-semibold">{outside()}</h1>
                <p class="mt-2 text-muted-foreground">This page is outside the playback preview.</p>
              </main>
            </Match>
            <Match when={detail()} keyed>
              {song => {
                const name = communityOf(song);
                return (
                  <PlannedSong
                    mainClass="pb-5"
                    communityName={name}
                    onOpenCommunity={() => visit({ kind: "community", name })}
                    onBack={back}
                    post={songPost(song, reader)}
                    ageLabel="2h" thread={threads.get(song.id)!} earnActivities={activitiesFor(song.id)}
                    onSwitchProfile={() => previewOutside("Switch profile")}
                  />
                );
              }}
            </Match>
            <Match when={community()} keyed>
              {name => (
                <div onClick={event => {
                  const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="/#song-"]');
                  if (!link) return;
                  event.preventDefault();
                  open(link.hash.slice("#song-".length));
                }}>
                  <CommunityPageShell
                    renderPost={(post, render) => render(
                      <PostActions title={post.title} thread={threads.get(post.id)!}
                        activities={activitiesFor(post.id)} onComment={() => {
                          open(post.id);
                          requestAnimationFrame(() => content.querySelector<HTMLInputElement>("form input")?.focus());
                        }} />,
                    )}
                    community={{
                      id: name, name, description: "New recordings and songs from the community.",
                      posts: catalog.filter(song => communityOf(song) === name).map(song => songPost(song, reader)),
                    }}
                    onBack={back}
                  />
                </div>
              )}
            </Match>
            <Match when={tab() === "notifications"}><NotificationsPage /></Match>
            <Match when={tab() === "home"}>
              <MediaFeed
                client={{ feed: async () => ({
                  version: MEDIA_VERSION, cursor: null, items: [{
                    id: "00000000-0000-4000-8000-000000000101", title: "Midnight Waves",
                    playbackUrl: clip, readyAt: 1796582400000, durationMs: 4000,
                    songKey: `0x${"0".repeat(64)}`, songRevision: 1,
                  }],
                }) }}
                onSong={() => open("waves")} onBrowse={() => navigate("songs")}
                onShare={() => void navigator.clipboard.writeText("Midnight Waves")}
              />
            </Match>
            <Match when={tab() === "wallet" || tab() === "profile"}>
              <main class="mx-auto max-w-[560px] p-4 md:pt-12">
                <h1 class="text-2xl font-semibold">{tab() === "wallet" ? "Wallet" : "Profile"}</h1>
                <p class="mt-2 text-muted-foreground">This page is outside the playback preview.</p>
              </main>
            </Match>
          </Switch>
          <Show when={tab() === "songs"}>
            <div hidden={!!page()}>
              <YourSongsPage songs={songs} navigate={open} />
            </div>
          </Show>
        </div>
        <Show when={showBar() && currentSong()} keyed>
          {song => <PlayerBar song={song} track={playback.active()!}
            open={() => open(song.id)} close={close} />}
        </Show>
        <Show when={!detail()}>
          <MobileFooterNav class={onForYou() ? "" : "relative shrink-0"}
            signedIn activeItem={activeTab()} onHomeClick={() => navigate("home")}
            onSongsClick={() => navigate("songs")} onNotificationsClick={() => navigate("notifications")}
            onWalletClick={() => navigate("wallet")} onProfileClick={() => navigate("profile")} />
        </Show>
      </div>
    </div>
  );
}

const renderSession = (startInCommunity = false, failFirst = false) => (
  <SongPlaybackProvider scopeKey="story:listen">
    <ListeningSession startInCommunity={startInCommunity} failFirst={failFirst} />
  </SongPlaybackProvider>
);

export const Browsing: Story = {
  name: "Keep listening",
  render: () => renderSession(),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const player = within(await page.findByRole("region", { name: "Song player" }));
    const button = await player.findByRole("button", { name: "Pause Signal at Dawn" });
    await userEvent.click(button);
    await expect(await player.findByRole("button", { name: "Play Signal at Dawn" })).toHaveFocus();
    await userEvent.click(button);
    await expect(await player.findByRole("button", { name: "Pause Signal at Dawn" })).toBeVisible();
  },
};

export const PlaybackFailure: Story = {
  name: "Retry playback",
  render: () => renderSession(false, true),
  play: async ({ canvasElement }) => {
    const player = within(await within(canvasElement).findByRole("region", { name: "Song player" }));
    await expect(await player.findByRole("button", { name: "Retry playback for Signal at Dawn" })).toBeEnabled();
    await expect(player.getByRole("status")).toHaveTextContent("Couldn’t play");
  },
};

export const ReturnFromVideo: Story = {
  name: "Return from For You",
  render: () => renderSession(),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await page.findByRole("button", { name: "Pause Signal at Dawn" });
    await userEvent.click(page.getByRole("button", { name: "For You" }));
    await expect(await page.findByRole("heading", { name: "For You" })).toBeInTheDocument();
    await expect(page.queryByRole("region", { name: "Song player" })).toBeNull();
    await userEvent.click(await page.findByRole("button", { name: "Open Midnight Waves" }));
    const player = within(await page.findByRole("region", { name: "Song player" }));
    await expect(await player.findByRole("button", { name: "Play Signal at Dawn" })).toBeVisible();
    const votes = within(await page.findByRole("group", { name: "Votes on Midnight Waves" }));
    await userEvent.click(votes.getByRole("button", { name: "Upvote" }));
    await expect(votes.getByRole("button", { name: "Upvote" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(votes.getByRole("button", { name: "Downvote" }));
    await expect(votes.getByRole("button", { name: "Downvote" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.type(page.getByRole("textbox", { name: "Add a comment" }), "Love the intro.");
    await userEvent.click(page.getByRole("button", { name: "Send comment" }));
    await expect(within(page.getByRole("region", { name: "Comments" })).getByText("Love the intro.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await userEvent.click(await page.findByRole("button", { name: "Notifications" }));
    await expect(await page.findByRole("button", { name: "Play Signal at Dawn" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^Open Signal at Dawn/ }));
    await waitFor(() => expect(page.getByRole("main")).toHaveFocus());
    await expect(page.queryByRole("region", { name: "Song player" })).toBeNull();
    await expect(await page.findByRole("button", { name: "Play Signal at Dawn" })).toBeVisible();
    await expect(page.getByRole("group", { name: "Votes on Signal at Dawn" })).toBeVisible();
    await expect(page.queryByText("Love the intro.")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Back" }));
    await expect(await page.findByRole("button", { name: "Close player" })).toBeVisible();
  },
};

export const CommunityFeed: Story = {
  name: "Scroll through a community",
  render: () => renderSession(true),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const feed = within(await page.findByRole("main", { name: "Community feed" }));
    const pause = await feed.findByRole("button", { name: "Pause Signal at Dawn" });
    pause.scrollIntoView({ block: "center" });
    const bar = () => page.queryByRole("region", { name: "Song player" });
    await waitFor(() => expect(bar()).toBeNull());
    feed.getByRole("link", { name: "Last Ferry" }).scrollIntoView({ block: "center" });
    const player = within(await page.findByRole("region", { name: "Song player" }));
    await userEvent.click(await player.findByRole("button", { name: "Pause Signal at Dawn" }));
    const play = await feed.findByRole("button", { name: "Play Signal at Dawn" });
    play.scrollIntoView({ block: "center" });
    await waitFor(() => expect(bar()).toBeNull());
    await userEvent.click(play);
    await expect(await feed.findByRole("button", { name: "Pause Signal at Dawn" })).toBeVisible();
  },
};
