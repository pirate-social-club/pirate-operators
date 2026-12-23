import { createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  Avatar,
  CommunityAvatar,
  IconArrowLeft,
  IconButton,
  IconCaretRight,
  IconChatCircleDots,
  IconGift,
  IconMicrophoneStage,
  IconVideoCamera,
  MobilePageHeader,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Skeleton,
  buttonVariants,
  cn,
} from "../design-system.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { ListSkeleton } from "../ui/list-skeleton.tsx";
import { SongPlayer } from "./reference/song-player.tsx";
import {
  ContentOverflowMenu,
  type ContentAction,
} from "./reference/content-overflow-menu.tsx";
import { compactRelativeTime } from "./reference/relative-time.ts";
import type { CommunityPost } from "./reference/community-model.ts";
import type {
  SongActivityKind,
  SongActivityReward,
  SongRewardKind,
} from "./reference/your-songs-page.tsx";

export interface SongDetailActivity {
  readonly id: SongActivityKind;
  readonly label: string;
  readonly href: string;
  readonly onClick: (href: string) => void;
}

/** Full terms behind a reward pill, one tap from the rewards sheet. */
export interface SongRewardTerms {
  readonly title: string;
  readonly content: () => JSX.Element;
}

export interface SongEarnActivity {
  readonly kind: SongActivityKind;
  readonly label: string;
  readonly href: string;
  readonly rewards: readonly (SongActivityReward & {
    readonly terms?: SongRewardTerms;
  })[];
  readonly onClick?: (href: string) => void;
}

export interface SongDetailScreenProps {
  readonly communityName: string;
  readonly communityHref?: string;
  readonly post?: CommunityPost;
  readonly language?: string;
  /** Optional relative age label override (used by stories; live derives from publishedAt). */
  readonly ageLabel?: string;
  readonly loading?: boolean;
  readonly error?: boolean;
  /** Plain activity links, for a visitor or a community without rewards. */
  readonly activities?: readonly SongDetailActivity[];
  /** Hold the row's place until the session decides which activity control shows. */
  readonly activitiesPending?: boolean;
  /** Activities behind the rewards button. Its number is how many there are. */
  readonly earnActivities?: readonly SongEarnActivity[];
  readonly discussion?: JSX.Element;
  readonly menuActions?: readonly ContentAction[];
  readonly cardActions?: JSX.Element;
  readonly crossOrigin?: "anonymous" | "use-credentials";
  readonly extraContent?: JSX.Element;
  /** Optional class override on `<main>` (e.g., mirror top offset adjustment). */
  readonly mainClass?: string;
  readonly onBack: () => void;
  readonly onOpenCommunity: () => void;
  readonly onRetry?: () => void;
}

function rewardToneClass(kind: SongRewardKind): string {
  if (kind === "lottery") return "text-warning";
  if (kind === "usdc") return "text-success";
  return "text-info";
}

function EarnActivityIcon(props: { kind: SongActivityKind }) {
  if (props.kind === "study") return <IconChatCircleDots class="size-6" />;
  if (props.kind === "karaoke") return <IconMicrophoneStage class="size-6" />;
  return <IconVideoCamera class="size-6" />;
}

export function SongDetailScreen(props: SongDetailScreenProps) {
  // Reading a JSX getter twice can create two forms with different focus targets.
  const discussion = createMemo(() => props.discussion);
  const cardActions = createMemo(() => props.cardActions);
  const [earnOpen, setEarnOpen] = createSignal(false);
  const [earnTerms, setEarnTerms] = createSignal<SongRewardTerms | null>(null);
  let earnSheetFocusTarget: HTMLDivElement | undefined;
  const setEarnSheet = (open: boolean) => {
    setEarnTerms(null);
    setEarnOpen(open);
  };
  // The tapped control leaves with its view, so keep focus inside the sheet.
  const showEarnTerms = (terms: SongRewardTerms | null) => {
    earnSheetFocusTarget?.focus({ preventScroll: true });
    setEarnTerms(terms);
  };
  const communityHref = () => props.communityHref ?? "/#/community";
  const state = () =>
    props.loading
      ? "loading"
      : props.post
        ? "content"
        : props.error
          ? "error"
          : "unavailable";
  const activities = () => props.activities ?? [];
  const earnActivities = () => props.earnActivities ?? [];
  const headerMenuActions = () =>
    props.post &&
    !props.loading &&
    !props.post.authorHandle?.trim() &&
    props.menuActions?.length
      ? props.menuActions
      : undefined;

  return (
    <div class="w-full md:px-8">
      <main
        class={cn(
          "mx-auto w-full min-w-0 max-w-[640px] px-5 pt-[calc(env(safe-area-inset-top)+4.5rem)] md:px-0 md:pt-6 md:pb-12",
          discussion() ? "pb-24" : "pb-12",
          props.mainClass,
        )}
        data-public-post-state={state()}
      >
        <MobilePageHeader
          class="md:hidden"
          density="compact"
          onBackClick={props.onBack}
          onTitleClick={props.onOpenCommunity}
          title={props.communityName}
          titleActionAriaLabel={`Open ${props.communityName}`}
          titleAvatarFallback={props.communityName}
          titleAvatarSeed={props.communityName}
          trailingAction={
            <Show when={headerMenuActions()}>
              {(actions) => (
                <ContentOverflowMenu
                  inline
                  label="Post options"
                  actions={actions()}
                />
              )}
            </Show>
          }
        />
        <div
          class="hidden h-14 items-center gap-2 md:flex"
          data-post-page-header
        >
          <IconButton
            aria-label="Back"
            class="size-10"
            onClick={props.onBack}
            variant="ghost"
          >
            <IconArrowLeft class="size-5" />
          </IconButton>
          <a
            class="flex min-w-0 items-center gap-2 rounded-full hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            href={communityHref()}
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              props.onOpenCommunity();
            }}
          >
            <Avatar
              class="text-xs leading-3"
              fallback={props.communityName}
              fallbackSeed={props.communityName}
              size="xs"
            />
            <span class="truncate text-base leading-6 font-semibold text-foreground">
              {props.communityName}
            </span>
          </a>
          <Show when={headerMenuActions()}>
            {(actions) => (
              <div class="ml-auto flex shrink-0 items-center">
                <ContentOverflowMenu
                  inline
                  label="Post options"
                  actions={actions()}
                />
              </div>
            )}
          </Show>
        </div>

        <Show
          when={!props.loading}
          fallback={
            <div role="status" aria-label="Loading song" class="flex flex-col gap-3">
              <h1 class="sr-only">Loading song…</h1>
              <div aria-hidden="true" class="flex flex-col gap-3">
                <Skeleton class="h-5 w-3/4" />
                <Skeleton class="h-3 w-full" />
                <Skeleton class="h-[72px] w-full rounded-lg" />
              </div>
              <ListSkeleton rows={3} />
            </div>
          }
        >
          <Show
            when={props.post}
            fallback={
              <Show
                when={props.error}
                fallback={
                  <ErrorState
                    page
                    headingLevel="h1"
                    title="This post is gone"
                    tone="calm"
                    primaryAction={{
                      label: "Go home",
                      href: communityHref(),
                    }}
                  />
                }
              >
                <ErrorState
                  page
                  error
                  headingLevel="h1"
                  title="Couldn’t load this post"
                  tone="failed"
                  primaryAction={
                    props.onRetry
                      ? { label: "Try again", onClick: props.onRetry }
                      : undefined
                  }
                  secondaryAction={{
                    label: "Go home",
                    href: communityHref(),
                  }}
                />
              </Show>
            }
          >
            {(song) => {
              const title = () => song().mediaTitle ?? song().title;
              const authorHandle = () => song().authorHandle?.trim() || undefined;
              const age = () =>
                props.ageLabel ?? compactRelativeTime(song().publishedAt ?? "");
              const caption = () => {
                const body = song().body.trim();
                return body && body !== title() ? body : undefined;
              };

              return (
                <div class="flex min-w-0 flex-col">
                  <article
                    class={cn(
                      "flex min-w-0 flex-col gap-3",
                      discussion() ? "border-b border-border-soft pb-5" : "pb-5",
                    )}
                    data-community-post={song().id}
                    lang={props.language}
                  >
                    <Show when={authorHandle()}>
                      {(handle) => (
                        <div class="flex items-center gap-2">
                          <CommunityAvatar
                            avatarSrc={song().authorAvatarSrc}
                            communityId={song().authorPersonaId ?? song().id}
                            displayName={handle()}
                            size="xs"
                          />
                          <span class="min-w-0 truncate text-sm leading-5 font-medium text-foreground">
                            <Show when={song().authorHref} fallback={handle()}>
                              {(href) => (
                                <a href={href()} class="hover:underline">
                                  {handle()}
                                </a>
                              )}
                            </Show>
                          </span>
                          <Show when={age()}>
                            {(ageText) => (
                              <span class="shrink-0 text-sm leading-5 text-muted-foreground">
                                <Show
                                  when={song().publishedAt}
                                  fallback={ageText()}
                                >
                                  <time
                                    datetime={song().publishedAt}
                                    title={new Date(
                                      song().publishedAt!,
                                    ).toUTCString()}
                                  >
                                    {ageText()}
                                  </time>
                                </Show>
                              </span>
                            )}
                          </Show>
                          <div class="ml-auto flex shrink-0 items-center">
                            <ContentOverflowMenu
                              inline
                              label="Post options"
                              actions={props.menuActions}
                            />
                          </div>
                        </div>
                      )}
                    </Show>

                    <Show when={caption()}>
                      {(text) => (
                        <p class="whitespace-pre-wrap break-words text-base leading-6 text-foreground">
                          {text()}
                        </p>
                      )}
                    </Show>

                    <SongPlayer
                      compact
                      variant="tile"
                      postId={song().id}
                      title={title()}
                      artist={song().mediaArtist}
                      artworkSrc={song().mediaSrc}
                      cacheAccess={false}
                      crossOrigin={props.crossOrigin}
                      readAccess={song().readPlayback}
                    />

                    <Show when={cardActions() || earnActivities().length > 0}>
                      <div
                        class="flex flex-wrap items-center gap-2 pt-1"
                        role="group"
                        aria-label="Post actions"
                      >
                        {cardActions()}
                        <Show when={earnActivities().length > 0}>
                          <button
                            type="button"
                            aria-haspopup="dialog"
                            aria-label={`Rewards, ${earnActivities().length} ${earnActivities().length === 1 ? "activity" : "activities"}`}
                            class="flex h-11 shrink-0 items-center gap-2 rounded-full border border-border-soft bg-background px-3.5 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                            onClick={() => setEarnSheet(true)}
                          >
                            <IconGift class="size-[22px] shrink-0 text-warning" />
                            <span class="text-base leading-6 font-semibold tabular-nums text-foreground">
                              {earnActivities().length}
                            </span>
                          </button>
                        </Show>
                      </div>
                    </Show>

                    <Show when={props.activitiesPending}>
                      <div aria-hidden="true" class="pt-1" data-song-activities-pending>
                        <div class="h-11 rounded-full bg-surface-skeleton" />
                      </div>
                    </Show>

                    <Show
                      when={
                        !props.activitiesPending &&
                        activities().length > 0 &&
                        earnActivities().length === 0
                      }
                    >
                      <nav
                        aria-label="Song activities"
                        class={
                          activities().length === 1
                            ? "grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2"
                            : "grid grid-cols-2 gap-3 pt-1"
                        }
                      >
                        <For each={activities()}>
                          {(activity) => (
                            <a
                              class={buttonVariants({
                                variant: "secondary",
                                class: "min-w-0 justify-center",
                              })}
                              href={activity.href}
                              onClick={(event) => {
                                event.preventDefault();
                                activity.onClick(event.currentTarget.href);
                              }}
                            >
                              {activity.label}
                            </a>
                          )}
                        </For>
                      </nav>
                    </Show>

                    {props.extraContent}
                  </article>

                  {discussion()}
                </div>
              );
            }}
          </Show>
        </Show>
      </main>

      <Modal open={earnOpen()} onOpenChange={setEarnSheet}>
        <ModalContent
          mobileSide="bottom"
          hideCloseButtonOnMobile
          class="gap-0 border-border-soft bg-background px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] md:w-[min(100%-2rem,544px)] md:rounded-xl md:border-border md:bg-background md:p-6"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const target =
              earnSheetFocusTarget ??
              (event.currentTarget instanceof HTMLElement
                ? event.currentTarget
                : null);
            target?.focus({ preventScroll: true });
          }}
        >
          <div
            ref={(el: HTMLDivElement) => {
              earnSheetFocusTarget = el;
            }}
            tabindex={-1}
            class="flex flex-col outline-none"
          >
            <div
              aria-hidden="true"
              class="mx-auto mb-3 h-1.5 w-12 rounded-full bg-border md:hidden"
            />
            <ModalHeader class="gap-1.5 space-y-0 pe-0 text-start md:pe-10">
              <div class="flex items-center gap-2">
                <Show when={earnTerms()}>
                  <IconButton
                    aria-label="Back to rewards"
                    variant="ghost"
                    class="-ms-2 shrink-0"
                    onClick={() => showEarnTerms(null)}
                  >
                    <IconArrowLeft class="size-5" />
                  </IconButton>
                </Show>
                <ModalTitle class="text-2xl leading-[30px] font-semibold tracking-tight text-foreground md:text-3xl md:leading-[37px]">
                  {earnTerms()?.title ?? "Rewards"}
                </ModalTitle>
              </div>
              <Show
                when={
                  !earnTerms() &&
                  earnActivities().length > 0 &&
                  earnActivities().every((item) => item.rewards.length > 0)
                }
              >
                <ModalDescription class="text-base leading-7 text-muted-foreground">
                  Each activity pays its own rewards.
                </ModalDescription>
              </Show>
            </ModalHeader>
            <Show when={earnTerms()}>{(terms) => terms().content()}</Show>
            <Show when={!earnTerms() && earnActivities().length > 0}>
              <nav
                aria-label="Song activities"
                class="flex flex-col gap-1 pt-3"
              >
                <For each={earnActivities()}>
                  {(activity) => (
                    // The link covers the row. A pill with terms sits above it.
                    <div class="relative flex w-full items-center gap-2.5 rounded-lg py-3 text-left transition-colors hover:bg-muted/40 sm:gap-3">
                      <span class="grid size-12 shrink-0 place-items-center rounded-lg bg-card text-foreground">
                        <EarnActivityIcon kind={activity.kind} />
                      </span>
                      <span class="flex min-w-0 flex-1 flex-col">
                        <a
                          href={activity.href}
                          class="text-base leading-6 font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-ring"
                          onClick={(event) => {
                            event.preventDefault();
                            const href = event.currentTarget.href;
                            setEarnSheet(false);
                            activity.onClick?.(href);
                          }}
                        >
                          {activity.label}
                        </a>
                        <Show when={activity.rewards.length}>
                          <span class="-mt-0.5 -mb-2 flex flex-nowrap items-center gap-1 overflow-x-auto py-2">
                            <For each={activity.rewards}>
                              {(reward) => {
                                const pill = cn(
                                  "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full bg-card px-1.5 text-[13px] leading-5 font-semibold sm:px-2 sm:text-sm",
                                  rewardToneClass(reward.kind),
                                );
                                return reward.terms ? (
                                  <button
                                    type="button"
                                    aria-label={`${reward.label} terms`}
                                    class={cn(
                                      pill,
                                      "relative z-10 before:absolute before:inset-x-0 before:-inset-y-2 hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                                    )}
                                    onClick={() => showEarnTerms(reward.terms!)}
                                  >
                                    {reward.label}
                                  </button>
                                ) : (
                                  <span class={pill}>{reward.label}</span>
                                );
                              }}
                            </For>
                          </span>
                        </Show>
                      </span>
                      <span class="flex h-12 w-5 shrink-0 items-center justify-center text-muted-foreground sm:w-6">
                        <IconCaretRight class="size-5" />
                      </span>
                    </div>
                  )}
                </For>
              </nav>
            </Show>
          </div>
        </ModalContent>
      </Modal>
    </div>
  );
}
