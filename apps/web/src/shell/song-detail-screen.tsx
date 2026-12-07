import { createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  Avatar,
  Button,
  Card,
  CardContent,
  CommunityAvatar,
  ErrorState,
  IconArrowDown,
  IconArrowLeft,
  IconArrowUp,
  IconCaretRight,
  IconChatCircle,
  IconChatCircleDots,
  IconDotsThree,
  IconGift,
  IconHeart,
  IconButton,
  IconMicrophoneStage,
  IconShareNetwork,
  IconVideoCamera,
  Input,
  MobilePageHeader,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Type,
  buttonVariants,
  cn,
} from "../design-system.ts";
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
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly onClick: (href: string) => void;
}

export interface SongEarnActivity {
  readonly kind: SongActivityKind;
  readonly label: string;
  readonly href: string;
  readonly rewards: readonly SongActivityReward[];
  readonly onClick?: (href: string) => void;
}

export interface PostCommentReply {
  readonly id: string;
  readonly authorHandle: string;
  readonly authorAvatarSrc?: string;
  readonly authorPersonaId?: string;
  readonly ageLabel: string;
  readonly replyingTo?: string;
  readonly body: string;
  readonly voteCount: number;
}

export interface PostComment {
  readonly id: string;
  readonly authorHandle: string;
  readonly authorAvatarSrc?: string;
  readonly authorPersonaId?: string;
  readonly ageLabel: string;
  readonly body: string;
  readonly voteCount: number;
  readonly replies?: readonly PostCommentReply[];
}

export type PostCommentComposer =
  | {
      readonly mode: "member";
      readonly avatarFallback: string;
      readonly avatarSeed?: string;
      readonly placeholder?: string;
      readonly onSubmit?: (text: string) => void;
      readonly onSwitchProfile?: () => void;
    }
  | {
      readonly mode: "visitor";
      readonly label?: string;
      readonly onJoin?: () => void;
    };

export interface SongDetailScreenProps {
  readonly communityName: string;
  readonly communityHref?: string;
  readonly post?: CommunityPost;
  readonly language?: string;
  /** Optional relative age label override (used by stories; live derives from publishedAt). */
  readonly ageLabel?: string;
  readonly loading?: boolean;
  readonly error?: boolean;
  /** Live community activity links (rendered when gift/earnSheet is absent). */
  readonly activities?: readonly SongDetailActivity[];
  /** Optional engagement pills and earn sheet. Standard heart/comment pills take precedence when likeCount is set. */
  readonly likeCount?: number;
  readonly liked?: boolean;
  readonly onLike?: () => void;
  readonly voteCount?: number;
  readonly commentCount?: number;
  readonly giftCount?: number;
  readonly onShare?: () => void;
  readonly earnActivities?: readonly SongEarnActivity[];
  readonly comments?: readonly PostComment[];
  readonly commentComposer?: PostCommentComposer;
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

function VotePill(props: { count: number; label: string }) {
  const [delta, setDelta] = createSignal<-1 | 0 | 1>(0);
  const total = () => props.count + delta();
  return (
    <div
      class="flex h-11 shrink-0 items-center rounded-full border border-border-soft bg-background px-1"
      role="group"
      aria-label={`Votes on ${props.label}`}
    >
      <button
        type="button"
        aria-label="Upvote"
        aria-pressed={delta() === 1 ? "true" : "false"}
        class={cn(
          "flex size-10 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring",
          delta() === 1 ? "text-primary-text" : "text-muted-foreground",
        )}
        onClick={() => setDelta((cur) => (cur === 1 ? 0 : 1))}
      >
        <IconArrowUp class="size-[22px]" />
      </button>
      <span class="w-8 shrink-0 text-center text-base leading-6 font-semibold tabular-nums text-muted-foreground">
        {total()}
      </span>
      <button
        type="button"
        aria-label="Downvote"
        aria-pressed={delta() === -1 ? "true" : "false"}
        class={cn(
          "flex size-10 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring",
          delta() === -1 ? "text-destructive-text" : "text-muted-foreground",
        )}
        onClick={() => setDelta((cur) => (cur === -1 ? 0 : -1))}
      >
        <IconArrowDown class="size-[22px]" />
      </button>
    </div>
  );
}

function CommentComposerBar(props: {
  composer: PostCommentComposer;
  class?: string;
}) {
  const [draft, setDraft] = createSignal("");
  const canSend = () => draft().trim().length > 0;
  return (
    <Show
      when={props.composer.mode === "member"}
      fallback={
        <div class={cn("flex w-full", props.class)}>
          <Button
            class="h-11 w-full rounded-lg text-base font-semibold"
            onClick={() =>
              props.composer.mode === "visitor"
                ? props.composer.onJoin?.()
                : undefined
            }
          >
            {props.composer.mode === "visitor"
              ? (props.composer.label ?? "Join to comment")
              : "Join to comment"}
          </Button>
        </div>
      }
    >
      <form
        class={cn("flex w-full items-center gap-2", props.class)}
        onSubmit={(event) => {
          event.preventDefault();
          const text = draft().trim();
          if (!text || props.composer.mode !== "member") return;
          props.composer.onSubmit?.(text);
          setDraft("");
        }}
      >
        <button
          type="button"
          aria-label="Switch profile"
          class="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface-skeleton text-base leading-6 font-semibold text-secondary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          onClick={() =>
            props.composer.mode === "member"
              ? props.composer.onSwitchProfile?.()
              : undefined
          }
        >
          {props.composer.mode === "member"
            ? props.composer.avatarFallback
            : ""}
        </button>
        <div class="flex h-11 min-w-0 flex-1 items-center rounded-lg border border-input bg-card px-4 focus-within:ring-2 focus-within:ring-ring">
          <Input
            aria-label="Add a comment"
            placeholder={
              props.composer.mode === "member"
                ? (props.composer.placeholder ?? "Add a comment")
                : "Add a comment"
            }
            value={draft()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            class="h-full min-w-0 flex-1 border-0 bg-transparent px-0 text-base leading-6 shadow-none focus-visible:ring-0"
          />
        </div>
        <button
          type="submit"
          aria-label="Send comment"
          disabled={!canSend()}
          class={cn(
            "flex size-11 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            canSend() ? "opacity-100" : "opacity-50",
          )}
        >
          <IconArrowUp class="size-5" />
        </button>
      </form>
    </Show>
  );
}

/**
 * Reusable post screen driven by plain data and callbacks, matching Paper
 * `Screens/Posts/Post` (`BWD-0`, `BYM-0`, `C3G-0`) and `Parts/Rewards/SongEarnSheet`
 * (`DG9-0`). Keeps no live-app or session dependency so standalone mirrors can
 * adopt it directly.
 */
export function SongDetailScreen(props: SongDetailScreenProps) {
  const [earnOpen, setEarnOpen] = createSignal(false);
  let earnSheetFocusTarget: HTMLDivElement | undefined;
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
  const hasPills = () =>
    props.likeCount !== undefined ||
    props.voteCount !== undefined ||
    props.commentCount !== undefined ||
    props.giftCount !== undefined ||
    Boolean(props.onShare);
  const hasFooterBar = () => Boolean(props.commentComposer);
  const hasDivider = () =>
    Boolean(props.comments?.length || props.commentComposer);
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
          hasFooterBar() ? "pb-24" : "pb-12",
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
            <Card>
              <CardContent class="p-6">
                <Type aria-live="polite" role="status" variant="body">
                  Loading song…
                </Type>
              </CardContent>
            </Card>
          }
        >
          <Show
            when={props.post}
            fallback={
              <Card>
                <CardContent class="p-6">
                  <Show
                    when={props.error}
                    fallback={
                      <ErrorState
                        headingLevel="h1"
                        title="Post unavailable"
                        description="This song is not in this community right now."
                        tone="blocked"
                        primaryAction={{
                          label: "Go home",
                          href: communityHref(),
                        }}
                      />
                    }
                  >
                    <ErrorState
                      error
                      headingLevel="h1"
                      title="Song temporarily unavailable"
                      description="The community could not be reached. Try again in a moment."
                      tone="retryable"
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
                </CardContent>
              </Card>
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
                      hasDivider() ? "border-b border-border-soft pb-5" : "pb-5",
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

                    <Show when={hasPills()}>
                      <div
                        class="flex flex-wrap items-center gap-2 pt-1"
                        role="group"
                        aria-label="Post actions"
                      >
                        <Show
                          when={props.likeCount !== undefined}
                          fallback={
                            <Show when={props.voteCount !== undefined}>
                              <VotePill count={props.voteCount!} label={title()} />
                            </Show>
                          }
                        >
                          <button
                            type="button"
                            aria-label={`Likes, ${props.likeCount}`}
                            aria-pressed={props.liked ? "true" : "false"}
                            disabled={!props.onLike}
                            class={cn(
                              "flex h-11 shrink-0 items-center gap-2 rounded-full border border-border-soft bg-background px-4 text-muted-foreground transition-colors",
                              props.onLike
                                ? "cursor-pointer hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                : "cursor-default",
                            )}
                            onClick={() => props.onLike?.()}
                          >
                            <IconHeart
                              class={cn(
                                "size-[22px] shrink-0",
                                props.liked ? "text-destructive-text" : "",
                              )}
                            />
                            <span class="text-base leading-6 font-medium tabular-nums">
                              {props.likeCount}
                            </span>
                          </button>
                        </Show>
                        <Show when={props.commentCount !== undefined}>
                          <div class="flex h-11 shrink-0 items-center gap-2 rounded-full border border-border-soft bg-background px-4 text-muted-foreground">
                            <IconChatCircle class="size-[22px] shrink-0" />
                            <span class="text-base leading-6 font-medium tabular-nums">
                              {props.commentCount}
                            </span>
                          </div>
                        </Show>
                        <Show when={props.giftCount !== undefined}>
                          <button
                            type="button"
                            aria-label={`${props.giftCount} rewards`}
                            class="flex h-11 shrink-0 items-center gap-2 rounded-full border border-border-soft bg-background px-3.5 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                            onClick={() => {
                              if (props.earnActivities?.length) setEarnOpen(true);
                            }}
                          >
                            <IconGift class="size-[22px] shrink-0 text-warning" />
                            <span class="text-base leading-6 font-semibold tabular-nums text-foreground">
                              {props.giftCount}
                            </span>
                          </button>
                        </Show>
                        <Show when={props.onShare}>
                          {(onShare) => (
                            <button
                              type="button"
                              aria-label="Share song"
                              class="flex h-11 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-border-soft bg-background px-4 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              onClick={() => onShare()()}
                            >
                              <IconShareNetwork class="size-[22px] shrink-0" />
                              <span class="text-base leading-6 font-medium">
                                Share
                              </span>
                            </button>
                          )}
                        </Show>
                      </div>
                    </Show>

                    <Show when={props.cardActions}>
                      <div
                        class="flex flex-wrap items-center gap-2 pt-1"
                        role="group"
                        aria-label="Post actions"
                      >
                        {props.cardActions}
                      </div>
                    </Show>

                    <Show
                      when={
                        activities().length > 0 && props.giftCount === undefined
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

                  <Show when={props.commentComposer}>
                    {(composer) => (
                      <div class="hidden pt-4 pb-1 md:flex">
                        <CommentComposerBar composer={composer()} />
                      </div>
                    )}
                  </Show>

                  <Show when={props.comments?.length}>
                    <section
                      aria-label="Comments"
                      class="flex flex-col gap-5 pt-5"
                    >
                      <For each={props.comments}>
                        {(comment) => (
                          <div class="flex flex-col gap-4">
                            <div class="flex flex-col gap-2">
                              <div class="flex items-center gap-2">
                                <CommunityAvatar
                                  avatarSrc={comment.authorAvatarSrc}
                                  communityId={
                                    comment.authorPersonaId ?? comment.id
                                  }
                                  displayName={comment.authorHandle}
                                  size="xs"
                                />
                                <span class="text-sm leading-5 font-medium text-foreground">
                                  {comment.authorHandle}
                                </span>
                                <span class="text-sm leading-5 text-muted-foreground">
                                  {comment.ageLabel}
                                </span>
                                <span class="ml-auto flex size-8 shrink-0 items-center justify-center text-muted-foreground">
                                  <IconDotsThree class="size-5" />
                                </span>
                              </div>
                              <p class="text-base leading-6 text-foreground">
                                {comment.body}
                              </p>
                              <div class="flex items-center gap-2">
                                <VotePill
                                  count={comment.voteCount}
                                  label={`comment by ${comment.authorHandle}`}
                                />
                                <button
                                  type="button"
                                  class="flex h-11 shrink-0 items-center gap-2 rounded-full border border-border-soft bg-background px-4 text-muted-foreground transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                                >
                                  <IconChatCircle class="size-[22px] shrink-0" />
                                  <span class="text-base leading-6 font-medium">
                                    Reply
                                  </span>
                                </button>
                              </div>
                            </div>

                            <Show when={comment.replies?.length}>
                              <For each={comment.replies}>
                                {(reply) => (
                                  <div class="flex flex-col gap-2 border-l-2 border-border-soft pl-4">
                                    <div class="flex items-center gap-2">
                                      <CommunityAvatar
                                        avatarSrc={reply.authorAvatarSrc}
                                        communityId={
                                          reply.authorPersonaId ?? reply.id
                                        }
                                        displayName={reply.authorHandle}
                                        size="xs"
                                      />
                                      <span class="text-sm leading-5 font-medium text-foreground">
                                        {reply.authorHandle}
                                      </span>
                                      <span class="text-sm leading-5 text-muted-foreground">
                                        {reply.ageLabel}
                                      </span>
                                      <span class="ml-auto flex size-8 shrink-0 items-center justify-center text-muted-foreground">
                                        <IconDotsThree class="size-5" />
                                      </span>
                                    </div>
                                    <Show when={reply.replyingTo}>
                                      {(target) => (
                                        <span class="text-xs leading-4 text-muted-foreground">
                                          Replying to {target()}
                                        </span>
                                      )}
                                    </Show>
                                    <p class="text-base leading-6 text-foreground">
                                      {reply.body}
                                    </p>
                                    <div class="flex items-center gap-2">
                                      <VotePill
                                        count={reply.voteCount}
                                        label={`reply by ${reply.authorHandle}`}
                                      />
                                    </div>
                                  </div>
                                )}
                              </For>
                            </Show>
                          </div>
                        )}
                      </For>
                    </section>
                  </Show>
                </div>
              );
            }}
          </Show>
        </Show>
      </main>

      <Show when={props.post && !props.loading ? props.commentComposer : undefined}>
        {(composer) => (
          <div class="fixed inset-x-0 bottom-0 z-30 border-t border-border-soft bg-background px-5 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] md:hidden">
            <CommentComposerBar composer={composer()} />
          </div>
        )}
      </Show>

      <Modal open={earnOpen()} onOpenChange={setEarnOpen}>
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
              <ModalTitle class="text-2xl leading-[30px] font-semibold tracking-tight text-foreground md:text-3xl md:leading-[37px]">
                Rewards
              </ModalTitle>
              <ModalDescription class="text-base leading-7 text-muted-foreground">
                Each activity pays its own rewards.
              </ModalDescription>
            </ModalHeader>
            <Show when={props.earnActivities?.length}>
              <div class="flex flex-col gap-1 pt-3">
                <For each={props.earnActivities}>
                  {(activity) => (
                    <button
                      type="button"
                      class="flex w-full items-center gap-2.5 rounded-lg py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:gap-3"
                      onClick={() => {
                        setEarnOpen(false);
                        activity.onClick?.(activity.href);
                      }}
                    >
                      <span class="grid size-12 shrink-0 place-items-center rounded-lg bg-card text-foreground">
                        <EarnActivityIcon kind={activity.kind} />
                      </span>
                      <span class="flex min-w-0 flex-1 flex-col">
                        <span class="text-base leading-6 font-medium text-foreground">
                          {activity.label}
                        </span>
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
        </ModalContent>
      </Modal>
    </div>
  );
}
