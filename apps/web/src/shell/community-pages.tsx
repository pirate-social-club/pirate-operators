import { lazy, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { CommunityFeed, CommunitySessionView } from "../api-contract.ts";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";
import { Spinner, Type, buttonVariants } from "../design-system.ts";
import { loadOnce } from "../live/load-once.ts";
import { DeferredFeatureBoundary } from "../ui/deferred-feature-boundary.tsx";
import { createPostProjector } from "./decentralized-adapter.ts";
import type { ShellFeatureContext, ShellIntegrations } from "./interfaces.ts";
import type { OwnerProviders } from "./management/provider-access.ts";
import {
  SongPlaybackProvider,
  useSongPlayback,
} from "./player/playback-context.tsx";
import type { AppView } from "./routing.ts";
import { SongDetailLoading } from "./song-detail-loading.tsx";

export const loadCommunityPage = loadOnce(
  () => import("./community-feed-page.tsx"),
);
export const loadSongsPage = loadOnce(() => import("./songs-page.tsx"));
export const loadSongPage = loadOnce(() => import("./song-page.tsx"));
export const loadNotificationsPage = loadOnce(
  () => import("./live-notifications-page.tsx"),
);
const loadFallbackAccountPage = loadOnce(
  () => import("./fallback-account-page.tsx"),
);

const LazyCommunityFeedPage = lazy(loadCommunityPage, {
  export: "CommunityFeedPage",
});
const LazySongsPage = lazy(loadSongsPage, { export: "SongsPage" });
const LazySongPage = lazy(loadSongPage, { export: "SongPage" });
const LazyLiveNotificationsPage = lazy(loadNotificationsPage, {
  export: "LiveNotificationsPage",
});
const LazyTriviaManagement = lazy(
  loadOnce(() => import("./management/trivia-management.tsx")),
  { export: "TriviaManagement" },
);
const LazyFallbackAccountPage = lazy(loadFallbackAccountPage, {
  export: "FallbackAccountPage",
});

export interface CommunityPagesProps {
  view: AppView;
  hash: string;
  name: string;
  description?: string;
  reportUrl?: string;
  /** The @name of the connected Telegram bot. */
  telegramBot?: string;
  /** The web address of this site. */
  address?: string;
  avatarSrc?: string;
  bannerSrc?: string;
  communityId: string;
  feed: CommunityFeed | null;
  /** Optional shared post projector so playback reader identity survives shell remounts. */
  projectPosts?: ReturnType<typeof createPostProjector>;
  /** Reads the songs behind the ones in `feed`. Says whether there are more. */
  onSongsEnd?: () => Promise<boolean>;
  /** The link names no song of `feed`. The Live page shows it instead of the song page. */
  liveWatch?: boolean;
  linkedSong?: { state: "reading" | "failed"; retry?: () => void };
  session: CommunitySessionView | null;
  /** True until the first session read settles; `session` is not yet known. */
  sessionPending?: boolean;
  /** The visitor was signed in a moment ago. */
  sessionEnded?: boolean;
  accountHandle?: string | null;
  accountAvatarSrc?: string | null;
  settling: boolean;
  busy: boolean;
  error: boolean;
  feedErrorMessage?: string | null;
  study: boolean;
  karaoke?: boolean;
  /** Songs that Karaoke can never be made for. */
  songsWithoutKaraoke?: readonly string[];
  publisher: boolean;
  /** Designated live host: may open the post form for Live only. */
  liveHost?: boolean;
  canSignIn: boolean;
  rewards: boolean;
  offers: RewardAvailableOffers | null;
  integrations?: ShellIntegrations;
  context: () => ShellFeatureContext;
  /** Home, where that is not the community's own page. */
  home?: () => JSX.Element;
  composer?: () => JSX.Element;
  pendingSongs?: () => JSX.Element;
  pendingSongCount?: number;
  /** Set while this host's own broadcast is on: back to its controls. */
  hostLive?: () => void;
  /** For the controller: the dances that wait for a review, and how many. */
  onManage?: () => void;
  manageCount?: string;
  /** The owner's Management pages. "pending" until the server has said whether there are any. */
  management?: "pending" | OwnerProviders;
  /** The dance queue, where this account reviews dances. */
  onQueue?: () => void;
  /** For the wallet that pays the prizes: who won, and the payments. */
  onRewards?: () => void;
  onBack?: () => void;
  /** Set where the community's page is not Home itself. */
  onHome?: () => void;
  onSignIn: () => void;
  /** Only the attempt opened by this tap can return a viewer. */
  signInForSong?: () => Promise<string | undefined>;
  onSignOut: () => void;
  onRefresh: () => void;
  onNavigate: (href: string) => void;
  onLearningLink: (href: string) => void;
  onDownload?: () => void;
}

const back = () =>
  history.length > 1 ? history.back() : location.assign("/#/");

function MaybePlaybackProvider(props: {
  readonly scopeKey: string;
  readonly children: JSX.Element;
}) {
  if (useSongPlayback()) return <>{props.children}</>;
  return (
    <SongPlaybackProvider scopeKey={props.scopeKey}>
      {props.children}
    </SongPlaybackProvider>
  );
}

/** Pure page assembly. Home renders directly; off-Home pages lazy-load behind
 * DeferredFeatureBoundary while sharing one SongPlaybackProvider and projector. */
export function CommunityPages(props: CommunityPagesProps) {
  const projectPosts = props.projectPosts ?? createPostProjector();
  const posts = () => {
    if (!props.feed) return [];
    const authors = props.integrations?.postAuthors?.();
    return projectPosts(
      props.feed,
      authors && authors.communityId === props.communityId
        ? authors
        : undefined,
      props.integrations?.publicVideos?.(),
    );
  };
  const goBack = () => (props.onBack ? props.onBack() : back());

  return (
    <MaybePlaybackProvider scopeKey={props.communityId || "anonymous"}>
      <Show when={props.view === "home" && props.home}>{props.home?.()}</Show>
      <Show
        when={
          props.view === "community" ||
          props.view === "publish" ||
          (props.view === "home" && !props.home)
        }
      >
        <DeferredFeatureBoundary
          feature="Community"
          asMain
          exitLabel={props.onHome ? "Go home" : undefined}
          onExit={props.onHome}
        >
          <LazyCommunityFeedPage {...props} posts={posts} />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={props.view === "songs"}>
        <DeferredFeatureBoundary
          feature="Your songs"
          asMain
          exitLabel="Go home"
          onExit={() => props.onNavigate("/#/")}
        >
          <LazySongsPage {...props} />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={props.view === "notifications"}>
        <DeferredFeatureBoundary
          feature="Notifications"
          asMain
          exitLabel="Go home"
          onExit={() => props.onNavigate("/#/")}
        >
          <LazyLiveNotificationsPage {...props} />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={props.view === "song" && !props.liveWatch}>
        <DeferredFeatureBoundary
          feature="Song"
          asMain
          loadingFallback={
            <SongDetailLoading
              communityName={props.name}
              onBack={goBack}
              onOpenCommunity={() => props.onNavigate("/#/community")}
            />
          }
          exitLabel="Back to community"
          onExit={() => props.onNavigate("/#/community")}
        >
          <LazySongPage {...props} posts={posts} goBack={goBack} />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={props.view === "account" || props.view === "settings"}>
        <DeferredFeatureBoundary
          feature={props.view === "settings" ? "Settings" : "Profile"}
          asMain
          exitLabel="Go home"
          onExit={() => props.onNavigate("/#/")}
        >
          <LazyFallbackAccountPage {...props} />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={props.view === "manage" && typeof props.management === "object" && props.management} keyed>
        {(providers) => (
          <DeferredFeatureBoundary
            feature="Management"
            asMain
            exitLabel="Back to community"
            onExit={() => props.onNavigate("/#/community")}
          >
            <LazyTriviaManagement
              communityId={props.communityId}
              communityName={props.name}
              communityAvatarSrc={props.avatarSrc}
              providers={providers}
              hash={props.hash}
              onQueue={props.onQueue}
              queueCount={props.manageCount}
              onNavigate={props.onNavigate}
            />
          </DeferredFeatureBoundary>
        )}
      </Show>
      <Show when={props.view === "manage" && props.management === "pending"}>
        <main class="grid min-h-dvh place-items-center"><Spinner /></main>
      </Show>
      <Show when={props.view === "missing" || (props.view === "manage" && !props.management)}>
        <main class="mx-auto w-full max-w-3xl px-4 py-8">
          <Type as="h1" variant="h2">
            This isn’t here
          </Type>
          <a class={buttonVariants({ variant: "secondary" })} href="/#/">
            Go home
          </a>
        </main>
      </Show>
    </MaybePlaybackProvider>
  );
}
