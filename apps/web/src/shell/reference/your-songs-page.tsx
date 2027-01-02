import { createMemberPicture } from "../../live/member-picture.ts";
// Independently owned presentation from src/features/songs/your-songs-page.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Updated to match Paper Screens/Songs/YourSongs (node A27-0).
// Exact extraction/adapter boundaries: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
// The live entry owns document.title; no new head-manager dependency.
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { StreakCount } from "./streak-count.tsx";
import {
  Button,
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
import { ErrorState } from "../../ui/error-state.tsx";
import { SignedOut } from "../../ui/page-states.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";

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
  /** The community's name or handle, shown under the title. */
  community?: string;
  artwork?: string;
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
  /** `not-yet-available`: no song history can be read, so only `trending` shows. */
  state?:
    | "ready"
    | "loading"
    | "unavailable"
    | "signed-out"
    | "not-yet-available";
  /** With `signed-out`: the visitor was signed in a moment ago. */
  sessionEnded?: boolean;
  navigate: (href: string) => void;
  onSignIn?: () => void;
  onLeaderboard?: (postId: string) => void;
  onRetry?: () => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
  trending?: readonly LibrarySong[];
  trendingState?: "ready" | "loading" | "unavailable";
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
          const picture = createMemberPicture(() => song.artwork);
          const visibleArtwork = () =>
            picture() && failedArtwork() !== picture()
              ? picture()
              : undefined;
          const subtitle = () => song.artist ?? song.community;
          const streak = () =>
            song.currentStreak !== undefined && song.currentStreak > 0
              ? song.currentStreak
              : undefined;
          return (
            <li>
              <button
                type="button"
                class="flex w-full items-center gap-3 rounded-lg bg-card p-3 text-start transition-colors hover:bg-card/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                onClick={(event) => props.onSelect(song, event.currentTarget)}
              >
                <div class="grid size-12 shrink-0 place-items-center overflow-hidden rounded-md bg-secondary">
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
                        crossorigin={src().startsWith("blob:") ? "anonymous" : undefined}
                        loading="lazy"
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

/** The search box above the list (Paper Screens/Songs/YourSongs). */
function SongSearch(props: {
  value?: string;
  onInput?: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div class="flex h-11 items-center gap-2 rounded-lg border border-input bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
      <IconMagnifyingGlass class="size-5 shrink-0 text-muted-foreground" />
      <Input
        aria-label="Find a song"
        placeholder="Find a song"
        value={props.value ?? ""}
        disabled={props.disabled}
        onInput={(event) => props.onInput?.(event.currentTarget.value)}
        class="h-full min-w-0 flex-1 border-0 bg-transparent px-0 text-base leading-6 shadow-none focus-visible:ring-0"
      />
    </div>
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
      `${song.title} ${song.artist ?? ""}`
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
    const activities = songActivities(song);
    const hasSheetContent =
      activities.length > 0 ||
      (song.currentStreak ?? 0) > 0 ||
      Boolean(props.onLeaderboard || song.leaderboardPath);
    if (!hasSheetContent && song.songPath) {
      props.navigate(song.songPath);
      return;
    }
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

  return (
    <main
      data-route-path="/songs"
      class="mx-auto flex w-full max-w-[560px] flex-col gap-4 px-4 pt-2 pb-8 md:pt-12 [--state-above:calc(var(--shell-above,0rem)_+_3.5rem)] [--state-below:calc(var(--shell-below,0rem)_+_2rem)] md:[--state-above:6rem]"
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
          <SongSearch disabled />
          <ListSkeleton label="Loading your songs" rows={5} />
        </Show>
        <Show when={props.state === "signed-out"}>
          {/* Compact, so the community's songs below stay in view. */}
          <SignedOut
            page="songs"
            ended={props.sessionEnded}
            compact={Boolean(props.trending?.length)}
            onSignIn={props.onSignIn ? () => props.onSignIn?.() : undefined}
          />
        </Show>
        <Show when={props.state === "not-yet-available" && !props.trending?.length}>
          <ErrorState page="whole" tone="calm" title="No songs yet" />
        </Show>
        <Show when={props.state === "unavailable"}>
          <ErrorState
            page="whole"
            error
            tone="failed"
            title="Couldn’t load your songs"
            primaryAction={{ label: "Try again", onClick: () => props.onRetry?.() }}
          />
        </Show>
        <Show when={ready()}>
          <Show
            when={props.songs.length > 0}
            fallback={
              <ErrorState
                page="whole"
                tone="calm"
                title="No songs yet"
              />
            }
          >
            <SongSearch value={query()} onInput={setQuery} />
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
              Couldn’t load more songs.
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
          <Type as="h2" variant="h3" id="songs-to-learn-heading">
            {discoveryHeading()}
          </Type>
          <Show when={props.trendingState === "loading"}>
            <ListSkeleton label="Loading songs" rows={3} />
          </Show>
          <Show when={props.trendingState === "unavailable"}>
            <Type>Couldn’t load songs.</Type>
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
              const subtitle = () => song().artist ?? song().community;
              const streak = () =>
                song().currentStreak !== undefined && song().currentStreak! > 0
                  ? song().currentStreak!
                  : undefined;
              const weekDays = () =>
                song().weekDays?.length === 7 ? song().weekDays! : undefined;
              const activities = () => songActivities(song());
              const hasBoard = () => Boolean(props.onLeaderboard || song().leaderboardPath);
              const openBoard = () => {
                const { id, leaderboardPath } = song();
                setSelectedId(undefined);
                if (props.onLeaderboard) props.onLeaderboard(id);
                else if (leaderboardPath) props.navigate(leaderboardPath);
              };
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
                    when={streak() !== undefined || hasBoard()}
                  >
                    <div class="flex h-11 shrink-0 items-center justify-between">
                      <Show
                        when={streak() !== undefined}
                        fallback={
                          <Show when={!activities().length && song().songPath} fallback={<span />}>
                            {(href) => (
                              <a
                                href={href()}
                                class="inline-flex h-11 items-center rounded text-sm font-semibold text-primary-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                onClick={(event) => {
                                  if (event.button !== 0 || event.metaKey || event.ctrlKey ||
                                      event.shiftKey || event.altKey) return;
                                  event.preventDefault();
                                  const path = href();
                                  setSelectedId(undefined);
                                  props.navigate(path);
                                }}
                              >
                                Open song
                              </a>
                            )}
                          </Show>
                        }
                      >
                        <span class="text-sm leading-5 text-muted-foreground">
                          Song streak
                        </span>
                      </Show>
                      <Show when={hasBoard()}>
                        <button
                          type="button"
                          class="inline-flex items-center gap-1 rounded text-sm leading-5 font-semibold text-primary-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          onClick={openBoard}
                        >
                          <span>Leaderboard</span>
                          <IconCaretRight class="size-4 shrink-0" />
                        </button>
                      </Show>
                    </div>
                  </Show>
                  <Show when={activities().length > 0}>
                    <div class="flex flex-col gap-1 pt-3">
                      <For each={activities()}>
                        {(activity) => (
                          <button
                            type="button"
                            class="flex w-full items-center gap-2.5 rounded-lg py-3 text-start transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:gap-3"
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
