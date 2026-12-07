// Independently owned presentation from src/features/songs/your-songs-page.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Updated to match Paper Screens/Songs/YourSongs (node A27-0).
// Exact extraction/adapter boundaries: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
const leaderboardLibraryHref = (href: string) => href;
// The live entry owns document.title; no new head-manager dependency.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { StreakCount } from "./streak-count.tsx";
import { SongPlayer, type SongPlayerProps } from "./song-player.tsx";
import {
  Button,
  Card,
  CardContent,
  IconCaretRight,
  IconChatCircleDots,
  IconCheck,
  IconFire,
  IconMagnifyingGlass,
  IconMicrophoneStage,
  IconMusicNote,
  IconVideoCamera,
  Input,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Type,
  cn,
} from "../../design-system.ts";

export type SongRewardKind = "lottery" | "usdc" | "token";

export interface SongActivityReward {
  readonly label: string;
  readonly kind: SongRewardKind;
}

export type SongActivityKind = "study" | "karaoke" | "dance";

export interface LibrarySong {
  id: string;
  title: string;
  artist?: string;
  /** Community handle/domain shown under the title (e.g. `tide.pirate`). */
  community?: string;
  artwork?: string;
  /** Click-to-load playback reader for song-only sheets where no practice activities are offered. */
  readPlayback?: SongPlayerProps["readAccess"];
  songPath?: string;
  studyPath?: string;
  karaokePath?: string;
  dancePath?: string;
  /** Supplied by the song library when its server-backed progress read is available. */
  currentStreak?: number;
  /** Optional Monday-to-Sunday earned flags for this week's song streak. */
  weekDays?: readonly boolean[];
  leaderboardPath?: string;
  activities?: readonly SongActivityKind[];
  /** Optional per-activity reward pills keyed by activity kind. */
  activityRewards?: Readonly<
    Partial<Record<SongActivityKind, readonly SongActivityReward[]>>
  >;
}

export interface YourSongsPageProps {
  songs: readonly LibrarySong[];
  /** `not-yet-available`: the song-history read has not been released. */
  state?:
    | "ready"
    | "loading"
    | "unavailable"
    | "signed-out"
    | "not-yet-available";
  navigate: (href: string) => void;
  onSignIn?: () => void;
  signInDisabled?: boolean;
  onRetry?: () => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
  trending?: readonly LibrarySong[];
  trendingState?: "ready" | "loading" | "unavailable" | "not-yet-available";
  onTrendingRetry?: () => void;
  /** Optional initial song ID to open in the song sheet/dialog (used by stories). */
  initialSelectedId?: string;
}

interface ResolvedActivity {
  readonly kind: SongActivityKind;
  readonly label: string;
  readonly href: string;
  readonly rewards?: readonly SongActivityReward[];
}

const WEEK_DAY_LABELS = [
  { short: "M", full: "Monday" },
  { short: "T", full: "Tuesday" },
  { short: "W", full: "Wednesday" },
  { short: "T", full: "Thursday" },
  { short: "F", full: "Friday" },
  { short: "S", full: "Saturday" },
  { short: "S", full: "Sunday" },
] as const;

function songActivities(song: LibrarySong): ResolvedActivity[] {
  const allowed = song.activities ? new Set(song.activities) : null;
  const rows: ResolvedActivity[] = [];
  if (song.studyPath && (!allowed || allowed.has("study"))) {
    rows.push({
      kind: "study",
      label: "Study",
      href: song.studyPath,
      rewards: song.activityRewards?.study,
    });
  }
  if (song.karaokePath && (!allowed || allowed.has("karaoke"))) {
    rows.push({
      kind: "karaoke",
      label: "Karaoke",
      href: song.karaokePath,
      rewards: song.activityRewards?.karaoke,
    });
  }
  if (song.dancePath && (!allowed || allowed.has("dance"))) {
    rows.push({
      kind: "dance",
      label: "Dance",
      href: song.dancePath,
      rewards: song.activityRewards?.dance,
    });
  }
  return rows;
}

function rewardToneClass(kind: SongRewardKind): string {
  if (kind === "lottery") return "text-warning";
  if (kind === "usdc") return "text-success";
  return "text-info";
}

function ActivityIcon(props: { kind: SongActivityKind }) {
  if (props.kind === "study") return <IconChatCircleDots class="size-6" />;
  if (props.kind === "karaoke") return <IconMicrophoneStage class="size-6" />;
  return <IconVideoCamera class="size-6" />;
}

function SongCollection(props: {
  label: string;
  songs: readonly LibrarySong[];
  onSelect: (song: LibrarySong, trigger: HTMLButtonElement) => void;
}) {
  return (
    <ul aria-label={props.label} class="flex flex-col gap-3">
      <For each={props.songs}>
        {(song) => {
          const [failedArtwork, setFailedArtwork] = createSignal<string>();
          const visibleArtwork = () =>
            song.artwork && failedArtwork() !== song.artwork
              ? song.artwork
              : undefined;
          const subtitle = () => song.community ?? song.artist;
          const streak = () =>
            song.currentStreak !== undefined && song.currentStreak > 0
              ? song.currentStreak
              : undefined;
          return (
            <li>
              <button
                type="button"
                class="flex w-full items-center gap-3 rounded-lg bg-card p-3 text-left transition-colors hover:bg-card/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                onClick={(event) => props.onSelect(song, event.currentTarget)}
              >
                <div class="grid size-12 shrink-0 place-items-center overflow-hidden rounded-md bg-muted">
                  <Show
                    when={visibleArtwork()}
                    fallback={
                      <IconMusicNote class="size-[22px] text-muted-foreground" />
                    }
                  >
                    {(src) => (
                      <img
                        alt=""
                        aria-hidden="true"
                        class="size-full object-cover"
                        src={src()}
                        onError={() => setFailedArtwork(src())}
                      />
                    )}
                  </Show>
                </div>
                <div class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate text-base leading-6 font-semibold text-foreground">
                    {song.title}
                  </span>
                  <Show when={subtitle()}>
                    {(line) => (
                      <span class="truncate text-sm leading-5 text-muted-foreground">
                        {line()}
                      </span>
                    )}
                  </Show>
                </div>
                <Show when={streak() !== undefined}>
                  <StreakCount count={streak()!} />
                </Show>
              </button>
            </li>
          );
        }}
      </For>
    </ul>
  );
}

/** Collection presentation shared by the route and Storybook. */
export function YourSongsPage(props: YourSongsPageProps) {
  const [query, setQuery] = createSignal("");
  const [selectedId, setSelectedId] = createSignal<string | undefined>(
    props.initialSelectedId,
  );
  let returnFocus: HTMLButtonElement | undefined;
  let sheetFocusTarget: HTMLDivElement | undefined;

  createEffect(
    () => props.initialSelectedId,
    (next) => {
      setSelectedId(next);
    },
  );

  const ready = () => (props.state ?? "ready") === "ready";
  const songs = createMemo(() =>
    props.songs.filter((song) =>
      `${song.title} ${song.community ?? ""} ${song.artist ?? ""}`
        .toLocaleLowerCase()
        .includes(query().trim().toLocaleLowerCase()),
    ),
  );
  const selected = createMemo(() => {
    const id = selectedId();
    if (!id) return undefined;
    return (
      props.songs.find((song) => song.id === id) ??
      props.trending?.find((song) => song.id === id)
    );
  });

  const handleSelectSong = (song: LibrarySong, trigger: HTMLButtonElement) => {
    returnFocus = trigger;
    setSelectedId(song.id);
  };

  const hasLearningActions = () =>
    (props.trending ?? []).some(
      (song) => Boolean(song.studyPath || song.karaokePath || song.dancePath),
    );
  const discoveryHeading = () =>
    (props.trending?.length ?? 0) > 0 && !hasLearningActions()
      ? "Community songs"
      : "Songs to learn";
  const discoverySubtitle = () =>
    (props.trending?.length ?? 0) > 0 && !hasLearningActions()
      ? "Songs released in this community."
      : "Find something new to study or sing.";

  return (
    <main
      data-route-path="/songs"
      class="mx-auto flex w-full max-w-[560px] flex-col gap-4 px-4 pt-2 pb-8 md:pt-12"
    >
      <Type
        as="h1"
        variant="h2"
        class="text-2xl leading-8 font-semibold tracking-tight text-foreground"
      >
        Your songs
      </Type>
      <section aria-label="Your songs" class="flex flex-col gap-4">
        <Show when={props.state === "loading"}>
          <Type role="status">Loading your songs…</Type>
        </Show>
        <Show when={props.state === "signed-out"}>
          <Card>
            <CardContent class="flex flex-col items-start gap-4 p-6">
              <Type as="p">Sign in to see your songs.</Type>
              <Button disabled={props.signInDisabled} onClick={props.onSignIn}>
                Sign in
              </Button>
            </CardContent>
          </Card>
        </Show>
        <Show when={props.state === "not-yet-available"}>
          <Card>
            <CardContent class="space-y-4 p-6">
              <Type as="h2" variant="h3">
                Song history is coming soon
              </Type>
              <Type>
                For now, open a song post and choose Study or Karaoke to
                practise it.
              </Type>
              <Button onClick={() => props.navigate("/")}>
                Browse For You
              </Button>
            </CardContent>
          </Card>
        </Show>
        <Show when={props.state === "unavailable"}>
          <Card>
            <CardContent class="space-y-4 p-6">
              <Type>Your songs could not be loaded.</Type>
              <Button variant="outline" onClick={props.onRetry}>
                Try again
              </Button>
            </CardContent>
          </Card>
        </Show>
        <Show when={ready()}>
          <Show
            when={props.songs.length > 0}
            fallback={
              <Card>
                <CardContent class="space-y-4 p-6">
                  <Type as="h2" variant="h3">
                    No songs yet
                  </Type>
                  <Type>
                    Start studying, singing, or dancing to a song and it will
                    appear here.
                  </Type>
                  <Button onClick={() => props.navigate("/")}>
                    Browse For You
                  </Button>
                </CardContent>
              </Card>
            }
          >
            <div class="flex h-11 items-center gap-2 rounded-lg border border-input bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
              <IconMagnifyingGlass class="size-5 shrink-0 text-muted-foreground" />
              <Input
                aria-label="Find a song"
                placeholder="Find a song"
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
                class="h-full min-w-0 flex-1 border-0 bg-transparent px-0 text-base leading-6 shadow-none focus-visible:ring-0"
              />
            </div>
            <SongCollection
              label="Your songs"
              songs={songs()}
              onSelect={handleSelectSong}
            />
            <Show when={songs().length === 0}>
              <Type>No matching songs.</Type>
            </Show>
          </Show>
          <Show when={props.loadMoreFailed}>
            <Type role="alert">
              More songs could not be loaded. Try Load more again.
            </Type>
          </Show>
          <Show when={props.onLoadMore}>
            <Button
              variant="outline"
              onClick={props.onLoadMore}
              disabled={props.loadingMore}
            >
              {props.loadingMore ? "Loading…" : "Load more"}
            </Button>
          </Show>
        </Show>
      </section>
      <Show
        when={
          props.trending?.length ||
          props.trendingState === "loading" ||
          props.trendingState === "unavailable"
        }
      >
        <section
          aria-labelledby="songs-to-learn-heading"
          class="flex flex-col gap-4 pt-2"
        >
          <div class="space-y-1">
            <Type as="h2" variant="h3" id="songs-to-learn-heading">
              {discoveryHeading()}
            </Type>
            <Type class="text-sm text-muted-foreground">
              {discoverySubtitle()}
            </Type>
          </div>
          <Show when={props.trendingState === "not-yet-available"}>
            <Type>
              For now, find a song post in For You and choose Study or Karaoke.
            </Type>
            <Button variant="outline" onClick={() => props.navigate("/")}>
              Browse For You
            </Button>
          </Show>
          <Show when={props.trendingState === "loading"}>
            <Type role="status">Loading songs…</Type>
          </Show>
          <Show when={props.trendingState === "unavailable"}>
            <Type>Songs to learn could not be loaded.</Type>
            <Button variant="outline" onClick={props.onTrendingRetry}>
              Try again
            </Button>
          </Show>
          <Show when={(props.trendingState ?? "ready") === "ready"}>
            <Show
              when={props.trending?.length}
              fallback={
                <Type class="text-muted-foreground">
                  No songs to learn yet.
                </Type>
              }
            >
              <SongCollection
                label={discoveryHeading()}
                songs={props.trending ?? []}
                onSelect={handleSelectSong}
              />
            </Show>
          </Show>
        </section>
      </Show>
      <Modal
        open={selected() !== undefined}
        onOpenChange={(open) => {
          if (!open) setSelectedId(undefined);
        }}
      >
        <ModalContent
          mobileSide="bottom"
          hideCloseButtonOnMobile
          class="gap-0 border-border-soft bg-background px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] md:w-[min(100%-2rem,440px)] md:rounded-xl md:border-border md:bg-background md:p-6"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const target =
              sheetFocusTarget ??
              (event.currentTarget instanceof HTMLElement
                ? event.currentTarget
                : null);
            target?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            if (returnFocus?.isConnected) {
              event.preventDefault();
              returnFocus.focus();
            }
          }}
        >
          <Show when={selected()}>
            {(song) => {
              const subtitle = () => song().community ?? song().artist;
              const streak = () =>
                song().currentStreak !== undefined && song().currentStreak! > 0
                  ? song().currentStreak!
                  : undefined;
              const weekDays = () =>
                song().weekDays?.length === 7 ? song().weekDays! : undefined;
              const activities = () => songActivities(song());
              return (
                <div
                  ref={(el: HTMLDivElement) => {
                    sheetFocusTarget = el;
                  }}
                  tabindex={-1}
                  class="flex flex-col outline-none"
                >
                  <div
                    aria-hidden="true"
                    class="mx-auto mb-3 h-1.5 w-12 rounded-full bg-border md:hidden"
                  />
                  <ModalHeader class="gap-1 space-y-0 pe-0 text-start md:pe-10">
                    <ModalTitle class="text-2xl leading-[30px] font-semibold tracking-tight text-foreground">
                      {song().title}
                    </ModalTitle>
                    <Show when={subtitle()}>
                      {(line) => (
                        <ModalDescription class="text-base leading-6 text-muted-foreground">
                          {line()}
                        </ModalDescription>
                      )}
                    </Show>
                  </ModalHeader>
                  <Show when={streak() !== undefined}>
                    <div class="flex items-center justify-between gap-4 pt-5">
                      <div
                        class="flex items-center gap-1.5 text-warning"
                        aria-label={`${streak()} day streak`}
                      >
                        <IconFire filled class="size-9 shrink-0" />
                        <span class="text-4xl leading-10 font-bold tabular-nums">
                          {streak()}
                        </span>
                      </div>
                      <Show when={weekDays()}>
                        {(days) => (
                          <div
                            class="flex gap-1.5"
                            role="list"
                            aria-label="This week's streak days"
                          >
                            <For each={WEEK_DAY_LABELS}>
                              {(day, index) => {
                                const earned = () => days()[index()] === true;
                                return (
                                  <div
                                    role="listitem"
                                    class="flex w-6 shrink-0 flex-col items-center gap-1"
                                    aria-label={`${day.full}: ${earned() ? "earned" : "not earned"}`}
                                  >
                                    <Show
                                      when={earned()}
                                      fallback={
                                        <span class="size-6 shrink-0 rounded-full border-2 border-border" />
                                      }
                                    >
                                      <span class="grid size-6 shrink-0 place-items-center rounded-full bg-warning text-background">
                                        <IconCheck class="size-3.5" />
                                      </span>
                                    </Show>
                                    <span
                                      aria-hidden="true"
                                      class="text-xs leading-4 text-muted-foreground"
                                    >
                                      {day.short}
                                    </span>
                                  </div>
                                );
                              }}
                            </For>
                          </div>
                        )}
                      </Show>
                    </div>
                  </Show>
                  <Show
                    when={streak() !== undefined || Boolean(song().leaderboardPath)}
                  >
                    <div class="flex h-11 shrink-0 items-center justify-between">
                      <Show when={streak() !== undefined} fallback={<span />}>
                        <span class="text-sm leading-5 text-muted-foreground">
                          Song streak
                        </span>
                      </Show>
                      <Show when={song().leaderboardPath}>
                        {(href) => (
                          <button
                            type="button"
                            class="inline-flex items-center gap-1 rounded text-sm leading-5 font-semibold text-primary-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                            onClick={() => {
                              setSelectedId(undefined);
                              props.navigate(leaderboardLibraryHref(href()));
                            }}
                          >
                            <span>Leaderboard</span>
                            <IconCaretRight class="size-4 shrink-0" />
                          </button>
                        )}
                      </Show>
                    </div>
                  </Show>
                  <Show
                    when={activities().length > 0}
                    fallback={
                      <Show
                        when={Boolean(song().readPlayback || song().songPath)}
                      >
                        <div class="flex flex-col gap-3 pt-4">
                          <Show when={song().readPlayback}>
                            {(readPlayback) => (
                              <SongPlayer
                                compact
                                variant="tile"
                                headingLevel="span"
                                postId={song().id}
                                title={song().title}
                                artist={song().artist}
                                artworkSrc={song().artwork}
                                cacheAccess={false}
                                readAccess={readPlayback()}
                              />
                            )}
                          </Show>
                          <Show when={song().songPath}>
                            {(href) => (
                              <button
                                type="button"
                                class="flex w-full items-center gap-2.5 rounded-lg py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:gap-3"
                                onClick={() => {
                                  setSelectedId(undefined);
                                  props.navigate(href());
                                }}
                              >
                                <span class="grid size-12 shrink-0 place-items-center rounded-lg bg-card text-foreground">
                                  <IconMusicNote class="size-6" />
                                </span>
                                <span class="flex min-w-0 flex-1 flex-col">
                                  <span class="text-base leading-6 font-medium text-foreground">
                                    Open song post
                                  </span>
                                </span>
                                <span class="flex h-12 w-5 shrink-0 items-center justify-center text-muted-foreground sm:w-6">
                                  <IconCaretRight class="size-5" />
                                </span>
                              </button>
                            )}
                          </Show>
                        </div>
                      </Show>
                    }
                  >
                    <div class="flex flex-col gap-1 pt-3">
                      <For each={activities()}>
                        {(activity) => (
                          <button
                            type="button"
                            class="flex w-full items-center gap-2.5 rounded-lg py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:gap-3"
                            onClick={() => {
                              setSelectedId(undefined);
                              props.navigate(activity.href);
                            }}
                          >
                            <span class="grid size-12 shrink-0 place-items-center rounded-lg bg-card text-foreground">
                              <ActivityIcon kind={activity.kind} />
                            </span>
                            <span class="flex min-w-0 flex-1 flex-col">
                              <span class="text-base leading-6 font-medium text-foreground">
                                {activity.label}
                              </span>
                              <Show when={activity.rewards?.length}>
                                <span class="flex flex-nowrap items-center gap-1 overflow-x-auto pt-1.5">
                                  <For each={activity.rewards}>
                                    {(reward) => (
                                      <span
                                        class={cn(
                                          "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full bg-card px-1.5 text-[13px] leading-5 font-semibold sm:px-2 sm:text-sm",
                                          rewardToneClass(reward.kind),
                                        )}
                                      >
                                        {reward.label}
                                      </span>
                                    )}
                                  </For>
                                </span>
                              </Show>
                            </span>
                            <span class="flex h-12 w-5 shrink-0 items-center justify-center text-muted-foreground sm:w-6">
                              <IconCaretRight class="size-5" />
                            </span>
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              );
            }}
          </Show>
        </ModalContent>
      </Modal>
    </main>
  );
}
