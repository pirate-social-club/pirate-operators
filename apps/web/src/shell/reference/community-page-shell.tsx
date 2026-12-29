// Independently owned presentation from src/features/community/page-shell/page-shell.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Exact extraction/adapter boundaries: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
import {
  For,
  Loading,
  Show,
  createEffect,
  createMemo,
  createSignal,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  Button,
  Card,
  CardContent,
  CommunityAvatar,
  FlatTabBar,
  FlatTabButton,
  IconArrowLeft,
  IconButton,
  Type,
  createMediaQuery,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import {
  CommunityMoreMenu,
  shareCommunityLink,
  type CommunityManageAuthority,
  type CommunityMoreAction,
} from "./community-more-menu.tsx";
import {
  CommunityPostCard,
  communityFeedListClass,
} from "./community-post-card.tsx";
import type { ContentAction } from "./content-overflow-menu.tsx";
import {
  orderedCommunityRules,
  orderedReferenceLinks,
  safeCommunityHref,
  type CommunityData,
  type CommunityFeed,
  type CommunityPost,
} from "./community-model.ts";
import { shareLink } from "../../live/member-service.ts";
export interface CommunityPageShellProps {
  community: CommunityData;
  following?: boolean;
  joined?: boolean;
  onFollowToggle?: () => void;
  onJoin?: () => void;
  followBusy?: boolean;
  joinBusy?: boolean;
  joinDisabled?: boolean;
  joinLabel?: string;
  /** What went wrong with the last action, said beside its button. */
  actionNotice?: string;
  onManage?: () => void;
  /** What waits for the manager, beside Manage. */
  manageCount?: string;
  /** For the wallet that pays the prizes. */
  onRewards?: () => void;
  /**
   * The viewer's profile for this community, drawn as a round button in the
   * banner beside More. The host owns what it opens.
   */
  profileControl?: JSX.Element;
  /** The web address of this site, beside the number of members. */
  address?: string;
  /** The community's public address for Share; the current page when absent. */
  shareUrl?: string;
  onCreatePost?: () => void;
  createPostBusy?: boolean;
  createPostLabel?: string;
  /** The way back on a phone. A computer has the sidebar. */
  onBack?: () => void;
  canJoin?: boolean;
  /**
   * The feed, read inside this shell's own loading boundary. Reading it may
   * suspend, which is why it is a function and not a value: the surrounding
   * chrome stays rendered while the region it belongs to waits.
   */
  feed?: () => CommunityFeed;
  /** Stands behind the last post of a list, to ask for the next ones. */
  feedEnd?: (list: "feed" | "songs") => JSX.Element;
  feedErrorDescription?: string;
  onRetry?: () => void;
  /**
   * True while the viewer's session or membership is still settling. Controls
   * that depend on it hold their space without claiming what they do not know.
   */
  authorityPending?: boolean;
  /**
   * True while the viewer's membership was read and the read failed. The
   * controls stay actionable so a retry is possible, but they say only that
   * the state needs checking, never that the viewer is or is not a member.
   */
  viewerUnknown?: boolean;
  /**
   * True while management authority alone is still settling. Separate from
   * authorityPending, because a slow moderation read must not hold the follow,
   * join, post or persona controls that no longer depend on anything.
   */
  managePending?: boolean;
  /**
   * The open text composer replaces the feed in the main content column.
   * It stays in the page flow at every width.
   */
  composer?: () => JSX.Element;
  /** The viewer's own posts still being delivered, shown above the feed. */
  feedLead?: () => JSX.Element;
  /** How many entries the lead holds, so an empty feed is not called empty.
   * Undefined while that is still being read. */
  feedLeadCount?: number;
  /** Server-backed activity summary supplied by the owning activity lane. */
  aboutLeaderboard?: () => JSX.Element;
  initialTab?: "feed" | "songs" | "about";
  /** What stands under a post, for one that has it. */
  postActions?: (post: CommunityPost) => JSX.Element;
  /** Feed posts kept first whatever the sort, newest pin first. */
  pinnedPostIds?: readonly string[];
  renderPost?: (
    post: CommunityPost,
    render: (
      actions?: JSX.Element,
      menuActions?: readonly ContentAction[],
    ) => JSX.Element,
  ) => JSX.Element;
}

type CommunityTab = "feed" | "songs" | "about";
const primaryShadowClass = "shadow-sm";
const formatCount = (value: number) => value.toLocaleString("en-US");
function FeedPending() {
  return <ListSkeleton tile label="Loading community posts…" rows={3} class="px-5 lg:px-0" />;
}

const aboutCardClass =
  "lg:rounded-[var(--radius-3xl)] lg:shadow-none max-lg:rounded-none max-lg:border-0 max-lg:bg-transparent max-lg:shadow-none";
const aboutHeadingClass = "leading-7 tracking-normal";

function CommunityAbout(props: {
  community: CommunityData;
  leaderboard?: () => JSX.Element;
}) {
  const community = () => props.community;
  return (
    <div class="flex flex-col gap-4 max-lg:gap-8">
      <Card class={aboutCardClass}>
        <CardContent class="flex flex-col gap-3 p-5 max-lg:p-0">
          <Type class={aboutHeadingClass} variant="h3">
            About
          </Type>
          <Type variant="body">{community().description}</Type>
        </CardContent>
      </Card>
      <Show when={props.leaderboard}>{(board) => board()()}</Show>
      <Show when={community().rules?.length}>
        <Card class={aboutCardClass}>
          <CardContent class="flex flex-col gap-4 p-5 max-lg:p-0">
            <Type class={aboutHeadingClass} variant="h3">
              Rules
            </Type>
            <ol class="flex flex-col gap-4">
              <For each={orderedCommunityRules(community().rules ?? [])}>
                {(rule, index) => (
                  <li class="flex gap-3">
                    <span class="grid size-6 shrink-0 place-items-center rounded-full bg-secondary text-xs font-semibold leading-4 text-foreground">
                      {index() + 1}
                    </span>
                    <div class="flex flex-col gap-0.5">
                      <Type variant="body-strong">{rule.title}</Type>
                      <Type class="text-sm" variant="caption">
                        {rule.body}
                      </Type>
                    </div>
                  </li>
                )}
              </For>
            </ol>
          </CardContent>
        </Card>
      </Show>
      <Show when={community().referenceLinks?.length}>
        <Card class={aboutCardClass}>
          <CardContent class="flex flex-col gap-3 p-5 max-lg:p-0">
            <Type class={aboutHeadingClass} variant="h3">
              Links
            </Type>
            <nav aria-label="Community reference links">
              <ul class="flex flex-col gap-2">
                <For
                  each={orderedReferenceLinks(community().referenceLinks ?? [])}
                >
                  {(link) => (
                    <Show when={safeCommunityHref(link.href)}>
                      {(href) => (
                        <li>
                          <a
                            aria-label={`Open ${link.label}`}
                            class="text-foreground underline underline-offset-4"
                            href={href()}
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            {link.label}
                          </a>
                        </li>
                      )}
                    </Show>
                  )}
                </For>
              </ul>
            </nav>
          </CardContent>
        </Card>
      </Show>
    </div>
  );
}

const bannerGradientClass =
  "bg-linear-120/oklab from-[oklab(27.8%_-0.024_-0.018)] via-[oklab(53.9%_-0.028_0.008)] via-45% to-[oklab(78%_0.0007_0.062)]";

function CommunityBanner(props: {
  community: CommunityData;
  /** Reported on the More triggers so a surface can read it without opening them. */
  manage: CommunityManageAuthority;
  moreActions: readonly CommunityMoreAction[];
  onBack?: () => void;
  /** Feed sort, rendered left of More when the shell has one. */
  sortControl?: JSX.Element;
  /** The viewer's profile here, rendered right of More. */
  profileControl?: JSX.Element;
}) {
  return (
    <div
      class={`relative h-36 overflow-hidden md:h-56 ${bannerGradientClass}`}
      data-community-banner
    >
      <Show when={props.community.bannerSrc}>
        {(src) => (
          <>
            <img alt="" class="size-full object-cover" crossorigin={src().startsWith("blob:") ? "anonymous" : undefined} src={src()} />
            {/* A photo can be light or busy, so only a photo cover darkens
              beneath the overlay controls. */}
            <div
              aria-hidden="true"
              class="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/5 via-transparent to-black/45"
              data-community-banner-scrim
            />
          </>
        )}
      </Show>
      <div class="absolute inset-x-0 top-0 flex items-center justify-between px-3 pb-3 pt-[calc(env(safe-area-inset-top)+0.75rem)] md:p-5">
        <div>
        <Show when={props.onBack}>
          {(onBack) => (
            <IconButton
              aria-label="Go back"
              class="size-10 bg-background/75 text-foreground backdrop-blur-sm md:hidden"
              onClick={() => onBack()()}
              variant="ghost"
            >
              <IconArrowLeft class="size-5 rtl:rotate-180" />
            </IconButton>
          )}
        </Show>
        </div>
        <div class="flex items-center gap-2" data-community-banner-actions>
          {props.sortControl}
          {/* More is there for every viewer; its rows follow the viewer:
              Share always, Unfollow for a follower, Manage for a manager. */}
          <CommunityMoreMenu
            actions={props.moreActions}
            manage={props.manage}
          />
          {props.profileControl}
        </div>
      </div>
    </div>
  );
}

export function CommunityPageShell(props: CommunityPageShellProps) {
  const [sort, setSort] = createSignal("Best");
  // ownedWrite: the width effect below returns a desktop viewer from About.
  const [tab, setTab] = createSignal<CommunityTab>(props.initialTab ?? "feed", {
    ownedWrite: true,
  });
  const community = () => props.community;
  /** "harbor.club · 1,204 members · Owner", of which only what is known is said. */
  const facts = () => {
    const { members, owned } = community();
    return [
      ...(props.address ? [props.address] : []),
      ...(members !== undefined ? [`${formatCount(members)} members`] : []),
      ...(owned ? ["Owner"] : []),
    ];
  };
  const hasAbout = () =>
    !!(
      community().description ||
      community().rules?.length ||
      community().referenceLinks?.length ||
      props.aboutLeaderboard
    );
  // At md the sidebar already takes 248px. Keep About in a tab until
  // the feed and the information column both fit at lg.
  const sideBySide = createMediaQuery("(min-width: 64rem)");
  createEffect(
    () => sideBySide() && tab() === "about",
    (aboutBesideFeed) => {
      if (aboutBesideFeed) setTab("feed");
    },
  );
  // Reading this is what suspends; a host that passes no feed has its posts
  // already in hand, so nothing waits.
  // Both header slots are this size in every state, so a label change cannot
  // resize them and a viewport change cannot make them wrap.
  const slotClass = "h-11 w-full min-w-0 lg:w-32";
  const settledViewer = () => !props.authorityPending && !props.viewerUnknown;
  const confirmedMember = () =>
    props.onCreatePost !== undefined && settledViewer();
  /**
   * A follower who has not joined has one thing left to do here, so Join takes
   * the whole row and Unfollow moves into More. An account that cannot join
   * keeps its follow control, which is then its only action.
   */
  const followerOnly = () =>
    props.following &&
    !props.joined &&
    settledViewer() &&
    props.canJoin !== false;
  const membershipSlotClass = () =>
    followerOnly() || props.onFollowToggle === undefined ? "col-span-2 h-11 w-full min-w-0" : slotClass;
  /**
   * More's rows for this viewer. Unfollow is offered only to a settled
   * follower who is not a member: a member may not unfollow (spec 016 §4.6).
   * Leave has no API endpoint yet, so it is not offered.
   */
  const moreActions = (): CommunityMoreAction[] => [
    {
      id: "share",
      label: "Share",
      run: () =>
        void shareCommunityLink(
          props.shareUrl ?? shareLink(window.location.href),
          community().name,
        ),
    },
    ...(props.following &&
    !props.joined &&
    settledViewer() &&
    !props.followBusy &&
    props.onFollowToggle !== undefined
      ? [
          {
            id: "unfollow" as const,
            label: "Unfollow",
            run: () => props.onFollowToggle?.(),
          },
        ]
      : []),
    ...(props.onManage !== undefined
      ? [
          {
            id: "manage" as const,
            label: "Manage",
            count: props.manageCount,
            run: () => props.onManage?.(),
          },
        ]
      : []),
    ...(props.onRewards !== undefined
      ? [{ id: "rewards" as const, label: "Rewards", run: () => props.onRewards?.() }]
      : []),
  ];
  const feed = (): CommunityFeed =>
    props.feed?.() ?? { kind: "ready", posts: community().posts };
  const hasAgeLocks = () => false;
  const agePrompt = () => undefined;
  /**
   * What each viewer control says, and what it says to a screen reader. A
   * pending control reports that it is checking; a control whose read failed
   * asks to check again. Neither reports a membership or a follow direction.
   */
  const followLabel = () => {
    if (props.followBusy)
      return { text: "Saving…", description: "Saving your follow" };
    if (props.authorityPending)
      return { text: "Checking…", description: "Checking your follow state" };
    if (props.viewerUnknown)
      return {
        text: "Check follow",
        description: "Check your follow state again",
      };
    return props.following
      ? { text: "Following", description: "Unfollow this community" }
      : { text: "Follow", description: "Follow this community" };
  };
  const joinLabel = () => {
    if (props.authorityPending || props.joinBusy) {
      return { text: "Checking…", description: "Checking your membership" };
    }
    if (props.viewerUnknown)
      return {
        text: "Check membership",
        description: "Check your membership again",
      };
    if (props.joined)
      return {
        text: "Joined",
        description: "You are a member of this community",
      };
    return {
      text: props.joinLabel ?? "Join",
      description: props.joinLabel ?? "Join this community",
    };
  };
  const feedPosts = () => {
    const current = feed();
    return current.kind === "ready" ? current.posts : [];
  };
  // Ordering is the authoritative community feed order; no invented score/time.
  const sortedPosts = createMemo(feedPosts);
  /** Nothing to list so far, and the lead has not said what it holds. */
  const videosPending = () =>
    props.feedLead !== undefined && props.feedLeadCount === undefined;
  const songs = createMemo(() =>
    sortedPosts().filter((post) => post.kind === "song"),
  );
  const renderPost = (post: CommunityPost) => {
    // The ID route redirects to the API-owned thread. Native navigation keeps
    // router preloading from starting a competing redirect.
    const render = (
      actions?: JSX.Element,
      menuActions?: readonly ContentAction[],
    ) => (
      <CommunityPostCard
        actions={actions ?? props.postActions?.(post)}
        menuActions={menuActions ?? post.menuActions}
        communityId={props.community.id}
        post={post}
        titleHref={post.live?.postUrl ?? (post.kind === "video" ? undefined : `/#song-${post.id}`)}
        nativeNavigation
      />
    );
    return props.renderPost?.(post, render) ?? render();
  };
  // Keep this owned subtree stable for SSR hydration key allocation.
  const sortControl = () => undefined;
  const unresolvedHeaderFailure = () =>
    !props.composer &&
    community().name.trim().length === 0 &&
    feed().kind === "error";

  return (
    <div
      class="group/page mx-auto w-full max-w-6xl bg-background"
      data-community-page
      data-composing={props.composer ? "true" : undefined}
    >
      <Show
        when={!unresolvedHeaderFailure()}
        fallback={
          <main
            aria-label="Community feed"
            class="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center px-5 py-12 md:px-8 [--state-above:calc(var(--shell-above,0rem)_+_3rem)] [--state-below:calc(var(--shell-below,0rem)_+_3rem)] md:[--state-above:3rem]"
          >
            <ErrorState
              page="whole"
              error
              headingLevel="h1"
              title="Couldn’t load the community"
              description={
                props.feedErrorDescription ??
                "Check your connection and try again."
              }
              tone="failed"
              primaryAction={
                props.onRetry
                  ? {
                      label: "Try again",
                      onClick: props.onRetry,
                    }
                  : undefined
              }
            />
          </main>
        }
      >
        {/* Writing has the page to itself: the banner and the community header
            give way to it. On a computer only the steps around a live keep them,
            not its camera. */}
        <div
          class={props.composer ? "hidden md:group-has-[.live-broadcast-surface:not([data-live-stage])]/page:block" : "contents"}
          data-community-chrome
        >
        <CommunityBanner
          community={community()}
          manage={
            props.onManage !== undefined
              ? "available"
              : (props.managePending ?? props.authorityPending)
                ? "pending"
                : "unavailable"
          }
          moreActions={moreActions()}
          onBack={props.onBack}
          profileControl={props.profileControl}
          sortControl={
            props.composer || tab() === "about" ? undefined : sortControl()
          }
        />

        <section
          aria-label="Community overview"
          class="relative bg-background px-5 pb-5 pt-5 md:px-8 md:pb-6 md:pt-6"
        >
          <div class="lg:flex lg:items-center lg:gap-4">
            <div class="min-w-0 md:flex-1">
              {/* The avatar sits below the banner rather than overlapping it, and
                the title and counts are centered against it. */}
              <div class="flex min-w-0 items-center gap-3 md:gap-4">
                <div class="shrink-0">
                  <Show
                    when={community().name.trim().length > 0}
                    fallback={
                      <div
                        aria-hidden="true"
                        class="size-20 animate-pulse rounded-full bg-muted md:size-24"
                        data-community-avatar-loading
                      />
                    }
                  >
                    {/* Initials are 0.85em of the disc's font size: 24px on a
                      phone and 28px on desktop, both semibold. */}
                    <Show
                      when={community().avatarSrc?.startsWith("blob:")}
                      fallback={
                        <CommunityAvatar
                          avatarSrc={community().avatarSrc}
                          class="size-20 border-0 text-[calc(24px/0.85)] md:size-24 md:text-[calc(28px/0.85)]"
                          communityId={community().id ?? community().handle}
                          displayName={community().name}
                          size="lg"
                        />
                      }
                    >
                      <img alt="" class="size-20 rounded-full object-cover md:size-24" crossorigin="anonymous" src={community().avatarSrc} />
                    </Show>
                  </Show>
                </div>
                <div class="min-w-0 flex-1">
                  <Show
                    when={community().name.trim().length > 0}
                    fallback={
                      <>
                        <h1 class="sr-only">Loading community</h1>
                        <div
                          aria-hidden="true"
                          class="h-8 w-40 animate-pulse rounded-md bg-muted md:h-9 md:w-52"
                        />
                      </>
                    }
                  >
                    <Type
                      as="h1"
                      class="line-clamp-2 text-2xl md:text-3xl"
                      variant="h1"
                    >
                      {community().name}
                    </Type>
                  </Show>
                  <Type class="mt-1 block truncate text-sm" variant="caption">
                    <For each={facts()}>
                      {(fact, index) => (
                        <>
                          {index() > 0 ? " · " : ""}
                          <bdi>{fact}</bdi>
                        </>
                      )}
                    </For>
                  </Type>
                </div>
              </div>
            </div>
            {/* The reserved group keeps its size while authority settles. A
              member gets one useful command spanning the two visitor slots. */}
            <Show
              when={props.onCreatePost || props.onFollowToggle || props.onJoin}
            >
              <div class={props.composer ? "hidden" : "mt-5 lg:mt-0 lg:w-[16.75rem] lg:shrink-0"}>
              <div
                aria-label="Community actions"
                class="grid h-11 grid-cols-2 gap-3"
                data-community-actions-reserved
                role="group"
              >
                <Show
                  when={confirmedMember()}
                  fallback={
                    <>
                      <Show when={!followerOnly() && props.onFollowToggle !== undefined}>
                        <Button
                          aria-label={followLabel().description}
                          class={slotClass}
                          data-community-follow-slot
                          disabled={props.followBusy || props.authorityPending}
                          loading={props.followBusy || props.authorityPending}
                          onClick={() => props.onFollowToggle?.()}
                          variant={props.following ? "secondary" : "outline"}
                        >
                          <span
                            class={
                              props.followBusy || props.authorityPending
                                ? "sr-only"
                                : "truncate"
                            }
                          >
                            {followLabel().text}
                          </span>
                        </Button>
                      </Show>
                      <Show
                        when={props.canJoin !== false}
                        fallback={<div class={slotClass} aria-hidden="true" />}
                      >
                        <Show
                          when={
                            props.joinDisabled &&
                            !props.authorityPending &&
                            !props.viewerUnknown &&
                            !props.joinBusy
                          }
                          fallback={
                            <Button
                              aria-label={joinLabel().description}
                              class={`${membershipSlotClass()} ${primaryShadowClass}`}
                              data-community-membership-slot
                              disabled={
                                props.authorityPending || props.joinBusy
                              }
                              loading={props.authorityPending || props.joinBusy}
                              onClick={() => props.onJoin?.()}
                            >
                              <span
                                class={
                                  props.authorityPending || props.joinBusy
                                    ? "sr-only"
                                    : "truncate"
                                }
                              >
                                {joinLabel().text}
                              </span>
                            </Button>
                          }
                        >
                          <div
                            class={`${membershipSlotClass()} flex items-center justify-center`}
                            data-community-membership-slot
                            role="status"
                          >
                            <Type variant="caption" class="truncate">
                              {props.joinLabel ?? "Unavailable"}
                            </Type>
                          </div>
                        </Show>
                      </Show>
                    </>
                  }
                >
                  <Button
                    class={`col-span-2 h-11 w-full min-w-0 ${primaryShadowClass}`}
                    data-community-post-slot
                    disabled={
                      props.createPostBusy || props.composer !== undefined
                    }
                    loading={props.createPostBusy}
                    onClick={() => {
                      setTab("feed");
                      props.onCreatePost?.();
                    }}
                  >
                    {props.createPostBusy
                      ? "Opening…"
                      : (props.createPostLabel ?? "Post")}
                  </Button>
                </Show>
              </div>
              <p
                class="mt-2 text-sm text-destructive-text empty:hidden"
                data-community-action-notice
                role="status"
              >
                {props.actionNotice}
              </p>
              </div>
            </Show>
          </div>
        </section>
      </div>

      <Show when={!props.composer}>
        <div data-community-tabs>
          {/* When About moves beside the feed, only Feed and Songs remain. */}
          <FlatTabBar class="px-5 md:px-8 [&>div]:gap-0 max-lg:[&>div]:flex-1 lg:[&>div]:gap-2">
            <FlatTabButton
              active={tab() === "feed"}
              class="max-lg:flex-1 lg:px-4"
              onClick={() => setTab("feed")}
            >
              Feed
            </FlatTabButton>
            <FlatTabButton
              active={tab() === "songs"}
              class="max-lg:flex-1 lg:px-4"
              onClick={() => setTab("songs")}
            >
              Songs
            </FlatTabButton>
            <Show when={hasAbout()}>
              <FlatTabButton
                active={tab() === "about"}
                class="max-lg:flex-1 lg:hidden"
                onClick={() => setTab("about")}
              >
                About
              </FlatTabButton>
            </Show>
          </FlatTabBar>
        </div>
      </Show>

      <div
        class={
          props.composer
            ? "group/composer grid gap-8 px-4 pb-6 max-md:has-[.live-broadcast-surface]:px-0 max-md:has-[.live-broadcast-surface]:pb-0 lg:grid-cols-[minmax(0,1fr)_20rem] lg:has-[[data-live-stage]]:grid-cols-1 lg:has-[[data-post-page]]:grid-cols-1 md:p-8"
            : tab() === "about"
              ? "grid gap-8 px-5 pb-8 pt-5 lg:grid-cols-[minmax(0,1fr)_20rem] md:p-8"
              : "grid gap-8 p-5 lg:grid-cols-[minmax(0,1fr)_20rem] md:p-8"
        }
      >
        <main
          class={!props.composer && tab() === "about" ? "hidden" : "min-w-0"}
          aria-label={props.composer ? "Create a post" : "Community feed"}
        >
          <Show
            when={props.composer}
            fallback={
              <>
                <Show when={tab() === "feed"}>
                  <Show when={props.feedLead}>
                    {(lead) => (
                      <div class="flex flex-col" data-community-feed-lead>
                        {lead()()}
                      </div>
                    )}
                  </Show>
                  <Loading fallback={<FeedPending />}>
                    <Show
                      when={feed().kind === "ready"}
                      fallback={
                        <Show
                          when={feed().kind === "loading"}
                          fallback={
                            <ErrorState
                              page
                              error
                              title="Couldn’t load posts"
                              description={
                                props.feedErrorDescription ??
                                "Check your connection and try again."
                              }
                              tone="failed"
                              primaryAction={
                                props.onRetry
                                  ? {
                                      label: "Try again",
                                      onClick: props.onRetry,
                                    }
                                  : undefined
                              }
                            />
                          }
                        >
                          <FeedPending />
                        </Show>
                      }
                    >
                      {agePrompt()}
                      <Show
                        when={
                          sortedPosts().length > 0 ||
                          hasAgeLocks() ||
                          (props.feedLeadCount ?? 0) > 0
                        }
                        fallback={
                          <Show when={videosPending()} fallback={
                            <ErrorState page tone="calm" title="No songs yet" />
                          }>
                            <FeedPending />
                          </Show>
                        }
                      >
                        <div
                          class={
                            (props.feedLeadCount ?? 0) > 0
                              ? `${communityFeedListClass} pt-5`
                              : communityFeedListClass
                          }
                        >
                          <For each={sortedPosts()}>
                            {(post) => renderPost(post)}
                          </For>
                        </div>
                        {props.feedEnd?.("feed")}
                      </Show>
                    </Show>
                  </Loading>
                </Show>
                <Show when={tab() === "songs"}>
                  <Loading fallback={<FeedPending />}>
                    {agePrompt()}
                    <Show
                      when={songs().length > 0 || hasAgeLocks()}
                      fallback={
                        <ErrorState page tone="calm" title="No songs yet" />
                      }
                    >
                      <div class={communityFeedListClass}>
                        <For each={songs()}>{(post) => renderPost(post)}</For>
                      </div>
                      {props.feedEnd?.("songs")}
                    </Show>
                  </Loading>
                </Show>
              </>
            }
          >
            {(composer) => composer()()}
          </Show>
        </main>

        {/* Community information occupies the selected tab or the side column. */}
        <aside
          aria-label="Community information"
          class={
            !props.composer && tab() === "about"
              ? "flex flex-col gap-4 lg:col-span-2 lg:max-w-3xl"
              // A live and a post have the page to themselves.
              : "max-lg:contents lg:flex lg:min-w-0 lg:flex-col lg:gap-4 lg:group-has-[[data-live-stage]]/composer:hidden lg:group-has-[[data-post-page]]/composer:hidden"
          }
        >
          <div
            class={
              !props.composer && tab() === "about"
                ? "contents"
                : "hidden lg:block"
            }
            data-community-about
          >
            <Show when={hasAbout()}>
              <CommunityAbout
                community={community()}
                leaderboard={props.aboutLeaderboard}
              />
            </Show>
          </div>
        </aside>
      </div>
      </Show>
    </div>
  );
}
