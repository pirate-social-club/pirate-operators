import { createEffect, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import clip from "../../../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4?url";
import { MEDIA_VERSION } from "../../../../../packages/community-media/contracts.ts";
import { songEarnActivities, songPostComment } from "../../../test/shell-composition-inputs.tsx";
import {
  cn, IconArrowLeft, IconButton, IconPause, IconPlay, IconX, MediaControlButton,
} from "../../design-system.ts";
import { MediaFeed } from "../../media/MediaFeed.tsx";
import { NotificationsPage } from "../notifications-page.tsx";
import { publicPlaybackAccess } from "../playback-access.ts";
import { AppSidebar } from "../reference/app-sidebar.tsx";
import { MobileFooterNav, type FooterNavItemId } from "../reference/mobile-footer-nav.tsx";
import { primaryNavigation } from "../reference/navigation-model.ts";
import { SongDetailScreen, type PostComment } from "../song-detail-screen.tsx";
import { YourSongsPage, type LibrarySong } from "../reference/your-songs-page.tsx";
import { timeLabel } from "./media-state.ts";
import {
  SongPlaybackProvider, useSongPlayback, type PersistentPlaybackTrack,
} from "./playback-context.tsx";

const meta = {
  title: "Shell/Flows/NowPlayingBar (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    docs: { description: { component:
      "Paper Parts/Songs/NowPlayingBar. The app player runs a silent local recording. Open a song, switch to For You and come back to resume. The bar, artist credit, voting and comments are planned. Votes reset on leaving the post. New comments stay in this preview until reload.",
    } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const member = "harbor.8s28";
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
const readAudio = async () => publicPlaybackAccess("/storybook/player-silence.flac");
const tabs = primaryNavigation.map(({ id, label }) => ({ id, label, iconKind: id }));

function PlayerBar(props: {
  song: LibrarySong;
  track: PersistentPlaybackTrack;
  open: () => void;
  close: () => void;
}) {
  const playing = () => props.track.playing();
  const action = () => playing() ? "Pause" : "Play";
  const toggle = () => {
    if (playing()) props.track.pause();
    else props.track.play();
  };
  return (
    <section aria-label="Song player" class="flex h-17 shrink-0 items-center gap-3 border-t border-border bg-card ps-4 pe-1 text-card-foreground md:h-19 md:gap-6 md:ps-6 md:pe-4">
      <button type="button" class="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-w-48 md:flex-none md:basis-[28%]"
        onClick={props.open}>
        <span class="sr-only">Open </span>
        <Show when={props.song.artwork}>
          <img class="size-11 shrink-0 rounded-md object-cover md:size-12" src={props.song.artwork} alt="" />
        </Show>
        <span class="min-w-0">
          <span class="block truncate text-base font-semibold leading-snug">{props.song.title}</span>
          <Show when={props.song.artist}>
            <span class="block truncate text-sm text-muted-foreground">{props.song.artist}</span>
          </Show>
        </span>
      </button>
      <div class="hidden min-w-0 flex-1 items-center gap-3 text-sm text-muted-foreground tabular-nums md:flex">
        <span>{timeLabel(props.track.position())}</span>
        <div class="h-1 flex-1 overflow-hidden rounded-full bg-secondary">
          <div class="h-full bg-primary" style={{ width: `${100 * (props.track.position() ?? 0) / (props.track.duration() || 1)}%` }} />
        </div>
        <span>{timeLabel(props.track.duration())}</span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <MediaControlButton size="lg" aria-label={`${action()} ${props.song.title}`} onClick={toggle}>
          <Show when={playing()} fallback={<IconPlay aria-hidden="true" filled class="size-5" />}>
            <IconPause aria-hidden="true" class="size-5" />
          </Show>
        </MediaControlButton>
        <IconButton aria-label="Close player" variant="ghost" class="size-11 text-muted-foreground" onClick={props.close}>
          <IconX aria-hidden="true" class="size-5" />
        </IconButton>
      </div>
    </section>
  );
}

function ListeningSession() {
  const playback = useSongPlayback()!;
  const [tab, setTab] = createSignal<FooterNavItemId>("songs");
  const [pages, setPages] = createSignal<LibrarySong[]>([]);
  const detail = () => pages().at(-1);
  const [threads, setThreads] = createSignal<Record<string, readonly PostComment[]>>(
    Object.fromEntries(songs.map(song => [song.id, [songPostComment(song.title)]])),
  );
  const comment = (id: string, body: string) => setThreads(prev => ({
    ...prev,
    [id]: [{
      id: `comment-${id}-${prev[id].length}`, authorHandle: member, authorPersonaId: member,
      ageLabel: "now", body, voteCount: 0,
    }, ...prev[id]],
  }));
  const [outside, setOutside] = createSignal<string>();
  const onForYou = () => tab() === "home" && !detail();
  let content!: HTMLDivElement;
  const focusPage = () => requestAnimationFrame(() => {
    const main = content.querySelector("main");
    if (main) {
      main.tabIndex = -1;
      main.classList.add("outline-none");
      main.focus({ preventScroll: true });
    }
  });
  const currentSong = () => songs.find(song => song.id === playback.active()?.postId);
  const showBar = () => !outside() && !onForYou() && detail()?.id !== playback.active()?.postId;
  const open = (id: string) => {
    const song = songs.find(item => item.id === id);
    if (!song) return;
    content.scrollTop = 0;
    setPages(prev => [...prev, song]);
    focusPage();
  };
  const back = () => {
    if (outside()) setOutside(undefined);
    else setPages(prev => prev.slice(0, -1));
    focusPage();
  };
  const navigate = (next: FooterNavItemId) => {
    setOutside(undefined);
    setPages([]);
    setTab(next);
  };
  const previewOutside = (label: string) => {
    setOutside(label);
    focusPage();
  };
  const close = () => {
    playback.stop();
    focusPage();
  };

  // Enter the story mid-song. All subsequent actions use the same app session.
  onSettled(() => {
    const track = playback.activateAndPlay({
      postId: first.id, title: first.title, reader: readAudio, cacheAccess: false,
    });
    track.audio.muted = true;
    track.audio.addEventListener("playing", () => track.seek(42_000), { once: true });
  });
  // A stable handler keeps repeated visits during one load from queuing
  // multiple cancellations on the same element.
  function cancelPendingPlay(this: HTMLAudioElement, event: Event) {
    event.stopImmediatePropagation();
    this.pause();
  }
  // A song opened from a video still belongs to the Home tab. Pause on
  // entering the feed itself, including Back and a pending media start.
  createEffect(() => (onForYou() || outside()) && playback.active(), track => {
    if (!track) return;
    track.pause();
    if (track.audio.readyState !== HTMLMediaElement.HAVE_NOTHING) return;

    // The provider starts a pending song on loadedmetadata. Cancel that
    // one play before its media handler can pause the video, even if the
    // listener has already left For You. The next explicit Play can resume.
    track.audio.addEventListener("play", cancelPendingPlay, { capture: true, once: true });
  });
  createEffect(playback.active, track => {
    if (!track) return;
    const ended = () => playback.stop();
    track.audio.addEventListener("ended", ended);
    return () => track.audio.removeEventListener("ended", ended);
  });

  return (
    <div class="flex h-dvh overflow-hidden bg-background text-foreground">
      <AppSidebar class="hidden md:flex" primaryItems={tabs} activeItemId={tab()}
        onNavigate={id => navigate(id as FooterNavItemId)} />
      {/* The fixed phone composer replaces the tabs. Reserve its field, padding and divider below the player. */}
      <div class={cn(
        "flex min-w-0 flex-1 flex-col",
        detail() && !outside() && "pb-[calc(4.5rem+1px+env(safe-area-inset-bottom))] md:pb-0",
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
                const community = song.community ?? "Harbor Collective";
                const activities = songEarnActivities(song.id).map(activity => ({
                  ...activity, onClick: () => previewOutside(activity.label),
                }));
                return (
                  <SongDetailScreen
                    mainClass="pb-5"
                    communityName={community}
                    onOpenCommunity={() => previewOutside(community)}
                    onBack={back}
                    post={{
                      id: song.id, kind: "song", title: song.title, mediaTitle: song.title,
                      mediaArtist: song.artist, mediaSrc: song.artwork, readPlayback: readAudio,
                      authorHandle: "wavemaker", authorPersonaId: "wavemaker",
                      body: song.id === first.id ? "Recorded at first light." : song.id === "harbor" ? "Late-night loop, take two." : "",
                    }}
                    ageLabel="2h" voteCount={18} giftCount={activities.length} earnActivities={activities}
                    comments={threads()[song.id]} commentCount={threads()[song.id].length}
                    commentComposer={{
                      mode: "member", avatarFallback: "H", onSubmit: text => comment(song.id, text),
                      onSwitchProfile: () => previewOutside("Switch profile"),
                    }}
                  />
                );
              }}
            </Match>
            <Match when={tab() === "songs"}>
              <YourSongsPage songs={songs} navigate={open} />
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
                share={() => ({ label: "Copy song title", open: () => void navigator.clipboard.writeText("Midnight Waves") })}
              />
            </Match>
            <Match when={tab() === "wallet" || tab() === "profile"}>
              <main class="mx-auto max-w-[560px] p-4 md:pt-12">
                <h1 class="text-2xl font-semibold">{tab() === "wallet" ? "Wallet" : "Profile"}</h1>
                <p class="mt-2 text-muted-foreground">This page is outside the playback preview.</p>
              </main>
            </Match>
          </Switch>
        </div>
        <Show when={showBar() && currentSong()} keyed>
          {song => <PlayerBar song={song} track={playback.active()!}
            open={() => open(song.id)} close={close} />}
        </Show>
        <Show when={!detail()}>
          <MobileFooterNav class={onForYou() ? "" : "relative shrink-0"}
            signedIn activeItem={tab()} onHomeClick={() => navigate("home")}
            onSongsClick={() => navigate("songs")} onNotificationsClick={() => navigate("notifications")}
            onWalletClick={() => navigate("wallet")} onProfileClick={() => navigate("profile")} />
        </Show>
      </div>
    </div>
  );
}

const render = () => (
  <SongPlaybackProvider scopeKey="story:listen">
    <ListeningSession />
  </SongPlaybackProvider>
);

export const Browsing: Story = {
  name: "Keep listening",
  render,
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

export const ReturnFromVideo: Story = {
  name: "Return from For You",
  render,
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
