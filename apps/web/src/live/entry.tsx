import { createMemberPicture } from "./member-picture.ts";
import { communityOrigin, configureNamedMember, expectedCommunityId, forgetNamedSession, keepNamedSession, keepShareOrigin, loadShareOrigin, memberFetch, memberGeneration, openingFailure, permanentRefusal, publicService, resumeNamedSession } from "./member-service.ts";
import "../abort-signal-any.ts";
import { askBeforeLeaving, liveHolds } from "./live-hold.ts";
import { createUnreadNotifications } from "./notifications-seen.ts";
import { createDancesToReview } from "./dances-to-review.ts";
import { createOpenDraws, LOTTERY } from "../shell/open-draws.ts";
import { FeedWithLivestream } from "../shell/your-livestream.tsx";
import type { CreateSavedLearningHistory, SavedLearningHistory } from "./learning-pages.tsx";
import type { HandleRuntime } from "./handle-runtime.ts";
import { songSimulations } from "./song-entry.ts";
import type { CreateSongBoard } from "./song-actions.tsx";
import type { SongVerificationFixture } from "../shell/song-verification.tsx";
import { createCommunityProfileIntegration } from "../shell/profiles/integration.ts";
import {
  loadProfilePages,
  MountedCommunityProfiles,
} from "../shell/profiles/mounted-routes.tsx";
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted, setAccountRestricted, setRestrictedSessionCheck } from "./account-restricted.ts";
import type { ChatAuth } from "./live-chat-client.ts";
import { setSessionRecheck } from "./session-recheck.ts";
import { render } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  getOwner,
  lazy,
  onCleanup,
  runWithOwner,
  Show,
} from "solid-js";
import { Spinner, toast } from "../design-system.ts";
import { pauseMedia } from "../shell/player/media-state.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { CouldNotLoad, CouldNotRefresh, NotOpenYet } from "../ui/page-states.tsx";
import { sameValues } from "./same-values.ts";
import { liveUnavailable, UnavailablePage } from "./unavailable.tsx";
import { GateState } from "./gate-state.tsx";
import { pageGate, type PageRoute } from "./page-state.ts";
import { forgetNotOpen, watchForOpening } from "./open-watch.ts";
import { asksWhichAccount, forgetSignIn, rememberSession, rememberSignIn } from "./last-sign-in.ts";
import type { SignInSheetState } from "./sign-in-sheet.tsx";
import { loadOnce } from "./load-once.ts";
import {
  createSignInAttemptGuard,
  SignInCancelledByUser,
} from "./sign-in-attempt.ts";
import { watchHiddenMossFrame } from "./moss-frame-watch.ts";
import type { ComposerUnavailableState } from "../media/community-host.tsx";
import {
  createDelayedLoading,
  DeferredFeatureBoundary,
  DeferredFeatureError,
  restoreFocus,
} from "../ui/deferred-feature-boundary.tsx";
import {
  CommunityRequestError,
  switchDanceForSong,
  get,
  post,
  createDanceSessionOwner,
  selectedDanceCapability,
  type CommunityCapabilities,
  type CommunityClientConfig,
  type CommunityFeed,
  type CommunitySongPage,
  type CommunityLivePosts,
  type CommunitySessionView,
} from "./api.ts";
import { forgetEarlyReads } from "./early-read.ts";
import { homeVideoList } from "./home-video-list.ts";
import { openingFeed } from "./opening-feed.ts";
import "./style.css";
import type { CommunityHostContext } from "../media/community-contracts.ts";
import type { PostKinds } from "../media/post-page.tsx";
import type { DanceProductionRoute } from "../dance/production.tsx";
import { createLearningActionState } from "./learning-action-owner.ts";
import { practiceReadSignal, readBudgetMs } from "./practice-read.ts";
import { CHAIN_WAIT_MS, chainWaitWords, waitsForChain } from "./chain-wait.ts";
import { liveStatusLocale, wordsAttrs } from "../live-status-locale.ts";
import { ShownError } from "../ui/readable-error.ts";
import { holdWallet, WalletBusyError } from "../wallet/wallet-lock.ts";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";
import type { KaraokeWallet } from "../karaoke/page.tsx";

import { CommunityAppShell } from "./app-shell.tsx";
import { safeAccountHandle } from "../shell/reference/profile-avatar.tsx";
import { memberSongArtworkSrc } from "../shell/playback-access.ts";
import { renewFeed } from "../shell/renew-feed.ts";
import { createOlderSongs } from "../shell/older-songs.ts";
import {
  authorJoinResolver,
  createPostProjector,
  feedAuthorIds,
  songOffersStudy,
} from "../shell/decentralized-adapter.ts";
import { createKeptFeed } from "../media/kept-feed.ts";
import { HomeWaiting } from "../media/home-waiting.tsx";
import type { FeedActivity, WhenSelected } from "../media/MediaFeed.tsx";
import {
  appView,
  linkedVideo,
  publicProfileAuthor,
  activityRoute,
  activityUrl,
  withoutActivity,
  fragmentNavigationHref,
  danceRoute,
  danceUrl,
} from "../shell/routing.ts";
import {
  CommunityPages,
  loadCommunityPage,
  loadNotificationsPage,
  loadSongPage,
  loadSongsPage,
} from "../shell/community-pages.tsx";
import { SongPlaybackProvider } from "../shell/player/playback-context.tsx";
import { SongDetailLoading } from "../shell/song-detail-loading.tsx";
import {
  createPrefetchStep,
  mayPrefetchPages,
  prefetchPagesSequentially,
} from "./prefetch-pages.ts";
import {
  acceptedJoin, createCommunityMembership, type MembershipState,
} from "../shell/community-membership.ts";
import type { HandleStepState } from "../shell/handle-step.ts";
import type {
  ShellFeatureContext,
  ShellIntegrations,
  SongLeaderboardSource,
  ShellPublicVideo,
} from "../shell/interfaces.ts";

/** The server's code while a new community waits to open. */
const NOT_OPEN = "community_registration_confirming";
/** Limit for the sign-in requests before and after the wallet prompt. */
const SIGN_IN_REQUEST_TIMEOUT_MS = 20_000;
/** Wait before offering browser advice while reaching the wallet. */
const WALLET_OPEN_SLOW_MS = 8_000;

class WalletOpenError extends Error {
  constructor(cause?: unknown) {
    super("Couldn’t sign in. Try again.", cause === undefined ? undefined : { cause });
    this.name = "WalletOpenError";
  }
}

const learningPages = loadOnce(() => import("./learning-pages.tsx"), {
  keepFailure: true,
});
const dancePages = loadOnce(() => import("./dance-pages.tsx"));
const LazyLearningPageMount = lazy(learningPages, {
  export: "LearningPageMount",
});
const LazyDancePageMount = lazy(dancePages, {
  export: "DancePageMount",
});
const isWalletPage = (pathname: string) =>
  ["/wallet", "/verify/very", "/operator/rewards"].includes(pathname);
const EMPTY_HANDLE_STATE: HandleStepState = {
  owner: null, service: "unknown", tld: "pirate", claim: null, mode: null,
  phase: "suggesting", confirming: false, invalid: null, label: "", fallback: false,
};
function danceLoadingLabel(route: { readonly kind: string; readonly route?: { readonly kind: string } }) {
  const kind = route.route?.kind;
  if (kind === "queue") return "Loading the queue";
  return kind === "review" || kind === "result" ? "Loading your recording" : "Loading dances";
}
function PracticeLoadingStatus(props: { label: string }) {
  return (
    <div
      class="live-study-overlay flex items-center justify-center bg-background text-foreground"
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-atomic="true"
      aria-label={props.label}
    >
      <Spinner class="size-14 text-muted-foreground" decorative />
      <span class="sr-only">{props.label}</span>
    </div>
  );
}
const loadWalletPage = loadOnce(() => import("./wallet-page.tsx"));
const LazyWalletPage = lazy(loadWalletPage, { export: "WalletPage" });
const practiceOpening = loadOnce(() => import("./practice-opening.tsx"));
const LazyPracticeOpening = lazy(practiceOpening, { export: "PracticeOpening" });
const LazyPracticeAuth = lazy(practiceOpening, { export: "StudyAuthRequiredState" });
const loadHandleRuntime = loadOnce(() => import("./handle-runtime.ts"));
const loadChooseHandle = loadOnce(() => import("../shell/choose-handle.tsx"));
const LazyChooseHandle = lazy(loadChooseHandle, {
  export: "ChooseHandle",
});
const loadSignInSheet = loadOnce(() => import("./sign-in-sheet.tsx"));
const LazySignInSheet = lazy(loadSignInSheet, {
  export: "SignInSheet",
});
const loadSongBoard = loadOnce(() => import("./member-song-board.ts"));
const LazySongActions = lazy(() => import("./song-actions.tsx"), {
  export: "SongActions",
});
const LazyHomeFeed = lazy(() => import("../media/home-feed.tsx"), {
  export: "HomeFeed",
});
const LazyPublicVideoFeedSection = lazy(
  () => import("../media/public-video-feed-section.tsx"),
  { export: "PublicVideoFeedSection" },
);
const LazyLiveWatchPage = lazy(() => import("./live-chat-watch.tsx"), {
  export: "LiveChatWatchPage",
});
const LazyLivePayerPage = lazy(() => import("./live-payer.tsx"), {
  export: "LivePayerPage",
});
const LazyComposerHost = lazy(() => import("../media/community-host.tsx"), {
  export: "CommunityComposerHost",
});
const LazyReturnRelease = lazy(() => import("./return-release.tsx"), {
  export: "ReturnRelease",
});
const LazyLiveBroadcastMount = lazy(() => import("./live-broadcast-mount.tsx"), {
  export: "LiveBroadcastMount",
});

type MossWalletSdk = (typeof import("@megaeth-labs/wallet-sdk"))["mega"];
let mossPending: Promise<MossWalletSdk> | null = null;
function moss(): Promise<MossWalletSdk> {
  if (!mossPending) {
    const task = (async () => {
      const { mega } = await import("@megaeth-labs/wallet-sdk");
      await mega.initialise({
        network: "testnet",
        logging: "error",
        debug: false,
        handshakeTimeoutMs: 45000,
      });
      return mega;
    })();
    mossPending = task;
    const clear = () => {
      if (mossPending === task) mossPending = null;
    };
    void task.then(clear, clear);
  }
  return mossPending;
}
/** The learner's consent, signed by their MOSS account. */
const mossWallet: KaraokeWallet = {
  signConsent: (request) => holdWallet("shared", async () => {
    const mega = await moss();
    await mega.connect();
    // MOSS validates typed data itself; the SDK README names the payload "value".
    const { message, domain, types, primaryType } = request;
    const typed = { domain, types, primaryType };
    let signed = await mega.signData({ data: { ...typed, message } });
    if (signed.status === "error")
      signed = await mega.signData({ data: { ...typed, value: message } });
    if (signed.status !== "success" || !signed.signature)
      throw new ShownError("Your score wasn’t signed.");
    return signed.signature;
  }),
};

function karaokeAvailable(caps: CommunityCapabilities | null, postId?: string) {
  return Boolean(caps && (caps.membership !== false || caps.learningServiceMode === "internal") &&
    !(postId && caps.songsWithoutKaraoke?.includes(postId)));
}
function studyAvailable(
  caps: CommunityCapabilities | null,
  song?: CommunityFeed["posts"][number],
) {
  return Boolean(caps?.study === true && songOffersStudy(song));
}

interface CommunityIntegrations {
  integrations?: ShellIntegrations;
  songLeaderboardSource?: SongLeaderboardSource;
}

export function App(props: CommunityIntegrations & { songVerification?: SongVerificationFixture } = {}) {
  const slug = /^\/posts\/([a-z0-9][a-z0-9-]{1,80})\/?$/.exec(location.pathname)?.[1];
  if (slug) {
    if (publicService && !memberGeneration) return <UnavailablePage title={liveUnavailable} />;
    void loadShareOrigin().catch(() => undefined);
    // A shared watch link stays public. Only a tap mounts the session and
    // sign-in flow, alongside the player so it never has to start again.
    const [requested, request] = createSignal(false);
    const [connected, connect] = createSignal<ChatAuth>();
    const chatAuth: ChatAuth = {
      csrf: () => connected()?.csrf() ?? "",
      signingIn: () => requested() && (!connected() || !!connected()?.signingIn?.()),
      signIn: () => connected() ? connected()!.signIn() : request(true),
    };
    return <>
      <DeferredFeatureBoundary
        feature="Live watch"
        loadingFallback={null}
        exitLabel="Back to community"
        onExit={() => location.assign("/#/community")}
      >
        <LazyLiveWatchPage slug={slug} chatAuth={chatAuth} onBack={() => location.assign("/#/community")} />
      </DeferredFeatureBoundary>
      <Show when={requested()}>
        <CommunityPage integrations={props.integrations} onChatAuth={auth => connect(auth)} />
      </Show>
    </>;
  }
  const songVerification = props.songVerification;
  if (!songVerification && !props.songLeaderboardSource)
    return <CommunityPage integrations={props.integrations} memberBoard />;
  return (
    <DeferredFeatureBoundary feature="Song actions" asMain>
      <LazySongActions Page={CommunityPage} integrations={props.integrations}
        songVerification={songVerification} songLeaderboardSource={props.songLeaderboardSource} />
    </DeferredFeatureBoundary>
  );
}

function CommunityPage(props: {
  integrations?: ShellIntegrations;
  createBoard?: CreateSongBoard;
  /** The installed site's own board, loaded when a member opens a song. */
  memberBoard?: boolean;
  onChatAuth?: (auth: ChatAuth) => void;
}) {
  const walletPage = isWalletPage(location.pathname);
  const initialPractice = activityRoute(new URL(location.href));
  const initialDance = danceRoute(new URL(location.href));
  const [name, setName] = createSignal(""),
    [avatarPath, setCommunityAvatar] = createSignal<string>(),
    [coverPath, setCommunityCover] = createSignal<string>(),
    [description, setDescription] = createSignal(""),
    [reportUrl, setReportUrl] = createSignal<string>(),
    [telegramBot, setTelegramBot] = createSignal<string>(),
    [view, setView] = createSignal(appView(location.hash)),
    [fragment, setFragment] = createSignal(location.hash),
    [dancing, setDancing] = createSignal(initialDance),
    [routeNotice, setRouteNotice] = createSignal(""),
    [boot, setBoot] = createSignal<CommunityClientConfig | null>(null),
    [session, setSession] = createSignal<CommunitySessionView | null>(null),
    [sessionStatus, setSessionStatus] = createSignal<"pending" | "ready" | "unavailable">("pending"),
    [capabilities, setCapabilities] =
      createSignal<CommunityCapabilities | null>(null),
    [capabilitiesReady, setCapabilitiesReady] = createSignal(false),
    [openingCapabilities, setOpeningCapabilities] =
      createSignal<CommunityCapabilities | null>(null),
    [feed, setFeed] = createSignal<CommunityFeed | null>(null),
    [videoFeedVersion, setVideoFeedVersion] = createSignal(0),
    // Only the community page's list: Home would start again from its first video.
    [communityVideosVersion, setCommunityVideosVersion] = createSignal(0),
    [morePublicVideos, setMorePublicVideos] = createSignal<{ read: () => Promise<boolean> } | undefined>(
      undefined, { ownedWrite: true }),
    [publicVideos, setPublicVideos] = createSignal<readonly ShellPublicVideo[] | undefined>(
      undefined,
      // Leaving the page takes them back, from its cleanup.
      { ownedWrite: true },
    ),
    // Reads that nobody asked for and that failed, one after the other.
    [feedMisses, setFeedMisses] = createSignal(0),
    [composerInitialVideo, setComposerInitialVideo] = createSignal<{
      readonly song?: { readonly postId: string; readonly communityId: string };
      readonly danceIntent?: "new_choreography";
    } | undefined>(),
    [rewardOffers, setRewardOffers] =
      createSignal<RewardAvailableOffers | null>(null),
    [busy, setBusy] = createSignal(false),
    [publicRefreshing, setPublicRefreshing] = createSignal(false),
    [singing, setSinging] = createSignal<{
      postId: string;
      title: string;
    } | null>(null),
    [studying, setStudying] = createSignal<{
      postId: string;
      title: string;
    } | null>(null),
    [notOpen, setNotOpen] = createSignal(false),
    [notOpenSlow, setNotOpenSlow] = createSignal(false),
    [offline, setOffline] = createSignal(false),
    [identityProblem, setIdentityProblem] = createSignal<string>(),
    // Signed in a moment ago: the words differ, and an activity in progress stays.
    [sessionEnded, setSessionEnded] = createSignal(false),
    [loadError, setLoadError] = createSignal<string | null>(null),
    [error, setError] = createSignal(false),
    [bootPending, setBootPending] = createSignal(true);
  // Practice deep links hold their loading state until the community resolves
  // the song and permission. The requested activity stays in the address.
  const [opening, setOpening] = createSignal(
    !walletPage && initialPractice.kind !== "none" && initialDance.kind === "none",
  );
  /** For what a page shows and opens. The first full answer waits for the chain,
   * and until then a quick one stands in for it. Posting and rewards never use
   * this: the quick answer leaves them out. */
  const shownCapabilities = () =>
    capabilities() ?? (capabilitiesReady() ? null : openingCapabilities());
  const canShow = () => capabilitiesReady() || shownCapabilities() !== null;
  let firstRead = opening() ? { signal: practiceReadSignal() } : undefined;
  const [linkFailed, setLinkFailed] = createSignal(false);
  const openingFailed = () => linkFailed() || error() || sessionStatus() === "unavailable" ||
    (capabilitiesReady() && !capabilities());
  const [studyLesson, setStudyLesson] = createSignal<string | undefined>();
  const practiceOpen = () =>
    singing() !== null || studying() !== null || opening() || dancing().kind !== "none";
  /** A link to a broadcast, or to a song older than the feed lists. If it is a
   * song, it joins the feed and this lets it go. */
  const unlistedPostId = createMemo(() => {
    if (practiceOpen() || walletPage || routeNotice() || view() !== "song") return undefined;
    const postId = fragment().startsWith("#song-") ? fragment().slice(6) : "";
    const known = feed()?.posts;
    return /^0x[0-9a-f]{64}$/.test(postId) && known &&
      !known.some((post) => post.manifest.postId === postId)
      ? postId
      : undefined;
  });
  const liveWatchPostId = () => {
    const id = unlistedPostId();
    return !publicService || (memberGeneration && id && listedBroadcast(id)) ? id : undefined;
  };
  const listedBroadcast = (postId: string) =>
    feed()?.livePosts?.some((post) => post.postId === postId);
  /** The song a link asks for, until the server has said whether it exists. */
  const [songLookup, setSongLookup] = createSignal<
    { postId: string; state: "reading" | "failed" } | undefined
  >();
  const [historyGeneration, setHistoryGeneration] = createSignal(0);
  // True while sign-in is settling its permission. The wallet pages and the
  // practice buttons wait, so nothing mounts with the first of two sessions.
  const [settling, setSettling] = createSignal(false);
  const [signInSheet, setSignInSheet] = createSignal<SignInSheetState | null>(
    null,
  );
  /** The account the wallet remembers, while the sheet asks about it. */
  const [knownAccount, setKnownAccount] = createSignal("");
  let useKnownAccount: ((known: boolean) => void) | undefined;
  const signInGuard = createSignInAttemptGuard();
  let songRetry: ((retry: boolean) => void) | undefined;
  function abortSignIn() {
    songRetry?.(false);
    pendingVerification = undefined;
    pendingSignInLearning = undefined;
    signInGuard.cancel();
    setSignInSheet(null);
    if (settling()) {
      sessionRead++;
      setSettling(false);
      membership.sync();
    }
  }
  function cancelSignIn() {
    if (signInSheet() === "working") return;
    abortSignIn();
  }
  const { actions: learningActions, owner: actionOwner } = createLearningActionState();
  onCleanup(() => {
    clearPendingLearning();
    signInGuard.cancel();
    actionOwner.clear();
  });
  let sessionRead = 0;
  let bootGeneration = 0;
  const videos = homeVideoList();
  onCleanup(videos.dispose);
  function discardMemberReads() {
    forgetEarlyReads();
    videos.discard();
  }
  /** The settings and the community, asked for while the page was built. */
  let earlyPublic: ReturnType<typeof readPublic> | undefined;
  let committedGen = 0;
  // Reloading repeats both capability reads, even when a different part of
  // the opening failed. The address check consults this again before reload.
  let refusedPracticeGen: number | undefined;
  const practiceRefused = () => opening() && refusedPracticeGen === bootGeneration;
  function recoverOpening(failure: unknown, shown: () => boolean) {
    openingFailure(failure, () => !practiceRefused() && shown());
  }
  let capabilitiesRead: AbortController | undefined;
  let openingRead: AbortController | undefined;
  onCleanup(() => openingRead?.abort());
  let stagedCapabilities: {
    gen: number;
    caps: CommunityCapabilities | null;
    failure?: unknown;
    ready: boolean;
  } | null = null;
  interface PirateNavState {
    readonly version: 1;
    readonly origin: string;
    readonly index: number;
    readonly canBackInApp: boolean;
  }
  function readNavState(): PirateNavState | null {
    const raw = history.state?.pirateNav;
    if (
      raw &&
      typeof raw === "object" &&
      raw.version === 1 &&
      raw.origin === location.origin &&
      typeof raw.index === "number" &&
      typeof raw.canBackInApp === "boolean"
    )
      return raw as PirateNavState;
    return null;
  }
  function stampNavState(index: number, canBackInApp: boolean) {
    const base =
      history.state && typeof history.state === "object" ? history.state : {};
    history.replaceState(
      {
        ...base,
        pirateNav: {
          version: 1,
          origin: location.origin,
          index,
          canBackInApp,
        } satisfies PirateNavState,
      },
      "",
      location.href,
    );
  }
  const initialNav = readNavState();
  let navDepth = initialNav ? initialNav.index : 0;
  if (!initialNav) {
    stampNavState(0, false);
  }
  const [namedReady, setNamedReady] = createSignal(false);
  const danceAuthority = createDanceSessionOwner();
  const [danceRevision, setDanceRevision] = createSignal(0);
  const danceSession = {
    current: () => { danceRevision(); return danceAuthority.current(); },
    subscribe: danceAuthority.subscribe,
  };
  function invalidateDance() {
    setComposerInitialVideo(undefined);
    if (danceAuthority.clear()) setDanceRevision(value => value + 1);
  }
  // Signal writes commit after their setter returns. Publish from the settled
  // inputs instead of reading an earlier session/boot immediately after a write.
  // invalidateDance still masks the old owner before any account transition.
  createEffect(
    () => ({ current: session(), config: boot(), pending: settling(), approved: !publicService || namedReady() }),
    ({ current, config, pending, approved }) => {
      setAccountRestricted(!pending && current?.blocked === true);
      // A named session can sign out without the local marker required for Dance.
      if (danceAuthority.update(approved && !pending && current?.csrf && config ? {
        communityId: config.communityId, authorId: current.authorId, csrf: current.csrf,
      } : null)) setDanceRevision(value => value + 1);
    },
  );
  setRestrictedSessionCheck(async () => {
    await refreshSession({ keep: true });
    const blocked = !settling() && session()?.blocked === true;
    setAccountRestricted(blocked);
    return blocked;
  });
  setSessionRecheck(async () => {
    if (!session() || settling()) return;
    await refreshSession({ keep: true, timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS });
  });
  onCleanup(() => { setRestrictedSessionCheck(null); setSessionRecheck(null); setAccountRestricted(false); sessionRead++; bootGeneration++; capabilitiesRead?.abort(); danceAuthority.dispose(); });
  createEffect(
    () => {
      const postId = unlistedPostId();
      return { postId, broadcast: postId && listedBroadcast(postId) };
    },
    ({ postId, broadcast }) => {
      if (!postId) setSongLookup(undefined);
      else if (!broadcast) lookUpSong(postId);
    },
  );
  const learningRoute = createMemo(() => {
    const study = studying(),
      sing = singing();
    return study
      ? { kind: "study" as const, ...study, lessonId: studyLesson() }
      : sing
        ? { kind: "sing" as const, ...sing }
        : null;
  });
  const communityAvatar = createMemberPicture(avatarPath);
  const communityCover = createMemberPicture(coverPath);
  const learningArtwork = createMemberPicture(() => {
    const postId = learningRoute()?.postId;
    const song = feed()?.posts.find((post) => post.manifest.postId === postId);
    return song && memberSongArtworkSrc(song);
  });
  const learningAccount = createMemo(() =>
    settling() ? null : (session()?.mossAddress ?? null),
  );
  const learningPermission = createMemo(
    () =>
      !settling() &&
      ["on", "pending", "off"].includes(session()?.publicResults ?? ""),
  );
  /** What an open Study, Karaoke or Dance runs with. A full answer that fails
   * says nothing about it, so a take in progress keeps what it opened with. The
   * server still decides about every step. */
  const activity = createMemo<{ community: string | undefined; caps: CommunityCapabilities } | null>(
    (held) => {
      const community = boot()?.communityId, caps = shownCapabilities();
      if (caps) return { community, caps };
      return held && held.community === community && practiceOpen() ? held : null;
    },
    { equals: (before, after) => sameValues(before, after) },
  );
  const activityCapabilities = () => activity()?.caps ?? null;
  let lastLocation = location.href;
  let pendingLearning: { href: string; from: string } | undefined;
  let pendingSignInLearning: { href: string; from: string } | undefined;
  let whenSelected: WhenSelected | undefined;
  let learningLookup = 0;
  function clearPendingLearning() {
    pendingLearning = undefined;
    pendingSignInLearning = undefined;
    whenSelected = undefined;
    learningLookup++;
  }
  const sessionReady = () => sessionStatus() !== "pending";
  // A changed route disposes the old order and wallet listeners. Who is signed
  // in to the site does not matter here: the payer has a session of their own.
  const paymentPage = createMemo(() => {
    if (publicService && !namedReady()) return null;
    const route = fragment(), community = boot()?.communityId;
    return location.pathname === "/" && /^#\/live-(?:invite|payment)\/[a-f0-9]{64}$/.test(route) &&
      community && sessionReady() ? {route, community} : null;
  });
  const sessionRetryMessage = "Couldn’t check your sign-in";
  const featureContext = (): ShellFeatureContext => ({
    version: 1,
    communityId: boot()?.communityId ?? "",
    session: settling() ? null : session(),
    songs: feed()?.posts ?? [],
  });
  // Until /api/session answers, the visitor may already be signed in, and
  // starting sign-in would discard that answer. Capabilities may still load.
  // Only the community's own no takes the button away: a failed read of what it
  // offers is no answer, and without a button there is no way on.
  const signInPossible = () => sessionReady() && (publicService ? namedReady() : capabilities()?.signIn !== false);
  const signInAvailable = () => Boolean(boot()) && signInPossible();
  const [danceSwitchPending, setDanceSwitchPending] = createSignal<
    string | null
  >(null);
  const [danceSwitchStatus, setDanceSwitchStatus] = createSignal<{
    postId: string;
    kind: "ready" | "error";
    message: string;
  } | null>(null);
  let danceSwitchGeneration = 0;
  createEffect(
    () => ({
      communityId: boot()?.communityId ?? "",
      authorId: session()?.authorId ?? "",
      csrf: session()?.csrf ?? "",
      pending: settling(),
    }),
    () => {
      danceSwitchGeneration++;
      setDanceSwitchPending(null);
      setDanceSwitchStatus(null);
    },
  );
  const danceAvailable = () => Boolean(boot() && shownCapabilities()?.dance);
  const danceSongState = (postId: string) => {
    const songs = shownCapabilities()?.danceSongs;
    return songs?.off.includes(postId)
      ? ("off" as const)
      : songs?.unsupported.includes(postId)
        ? ("unsupported" as const)
        : ("on" as const);
  };
  function switchDanceSong(postId: string, enabled: boolean) {
    const config = boot();
    const current = settling() ? null : session();
    if (!config || !current || current.danceBootstrap !== true) return;
    if (danceSwitchPending() !== null) return;
    const gen = bootGeneration;
    const attempt = ++danceSwitchGeneration;
    setDanceSwitchPending(postId);
    setDanceSwitchStatus(null);
    void (async () => {
      try {
        await switchDanceForSong(postId, enabled, current.csrf);
        if (attempt !== danceSwitchGeneration || gen !== bootGeneration)
          return;
        await refreshCapabilities(gen);
        if (attempt !== danceSwitchGeneration || gen !== bootGeneration)
          return;
        const shown =
          capabilities() !== null &&
          (danceSongState(postId) === "on") === enabled;
        setDanceSwitchStatus(
          shown
            ? {
                postId,
                kind: "ready",
                message: enabled
                  ? "Dance is on for this song."
                  : "Dance is off for this song.",
              }
            : {
                postId,
                kind: "error",
                message: "The change was saved. Reload to see it.",
              },
        );
      } catch (caught) {
        if (attempt !== danceSwitchGeneration || gen !== bootGeneration)
          return;
        if (caught instanceof CommunityRequestError && caught.status === 401) {
          danceAccessLost();
          return;
        }
        const message =
          caught instanceof CommunityRequestError
            ? caught.message
            : "Could not change Dance for this song. Please try again.";
        setDanceSwitchStatus({ postId, kind: "error", message });
      } finally {
        if (attempt === danceSwitchGeneration)
          setDanceSwitchPending(null);
      }
    })();
  }
  const danceSongSwitch = () =>
    boot() && !settling() && session()?.danceBootstrap === true
      ? {
          state: danceSongState,
          pending: (postId: string) => danceSwitchPending() === postId,
          busy: () => danceSwitchPending() !== null,
          status: (postId: string) => {
            const current = danceSwitchStatus();
            return current && current.postId === postId
              ? { kind: current.kind, message: current.message }
              : null;
          },
          set: switchDanceSong,
        }
      : undefined;
  async function changeSong(postId: string, change: "title" | "withdraw", body: object) {
    const gen = bootGeneration;
    await post(`/api/operator/songs/${postId}/${change}`, body, session()?.csrf).catch((failure) => {
      // `post` words every 403 as a failed load.
      throw failure instanceof CommunityRequestError && failure.status === 403
        ? new Error("You can’t change this song. Reload and try again.")
        : failure;
    });
    if (gen !== bootGeneration) return;
    try {
      cancelLinkRead(postId);
      if (change === "withdraw") refuseSong(olderSongs.stamp(), postId);
      else if (olderSongs.retained(postId)) await sharedLinkRead(postId).read;
      if (gen !== bootGeneration) return;
      await olderSongs.observe(async read => {
        const next = await readFeed();
        if (gen === bootGeneration && next.communityId === boot()?.communityId && isValidFeedPosts(next.posts))
          showFeed(read, next);
      });
    } catch {
      toast.info("Saved. Reload to see it.");
    }
  }
  const songOperator = () =>
    boot() && !settling() && session()?.operator === true
      ? {
          retitle: (postId: string, title: string, artist?: string) =>
            changeSong(postId, "title", { title, ...(artist === undefined ? {} : { artist }) }),
          withdraw: (postId: string) => changeSong(postId, "withdraw", {}),
          videos: async (postId: string, signal: AbortSignal) => {
            const { videos } = await get<{ videos?: unknown }>(`/api/operator/songs/${postId}/withdraw`, { signal });
            if (typeof videos !== "number" || !Number.isSafeInteger(videos) || videos < 0) throw new Error("invalid_song_videos");
            return videos;
          },
        }
      : undefined;
  const danceNavigation = () => boot() && danceAvailable() ? {
    available: (postId: string) => danceSongState(postId) === "on",
    postHref: (postId: string) => danceUrl(
      new URL(location.href), boot()!.communityId, { kind: "post", postId },
    ).href,
    open: (href: string) => {
      const url = new URL(href, location.href), route = danceRoute(url);
      if (url.origin !== location.origin || route.kind !== "dance" ||
        (route.communityId !== undefined && route.communityId !== boot()?.communityId)) return;
      openDance(route.route);
    },
  } : undefined;
  function openDance(route: DanceProductionRoute) {
    const config = boot();
    if (!config || settling() || walletPage) return;
    clearPendingLearning();
    const previousHref = location.href;
    const next = danceUrl(new URL(previousHref), config.communityId, route);
    composerRuntime.viewClosed();
    actionOwner.clear();
    pauseFeed();
    setStudying(null); setSinging(null); setStudyLesson(undefined); setOpening(false);
    if (next.href !== previousHref) history.pushState({
      ...(history.state && typeof history.state === "object" ? history.state : {}),
      pirateDance: { version: 1, previousHref, href: next.href },
    }, "", next);
    lastLocation = location.href;
    setView(appView(location.hash)); setFragment(location.hash);
    // The address has no room for a chosen dance, so carry it beside the route.
    const opened = danceRoute(next);
    setDancing(
      opened.kind === "dance" && opened.route.kind === "song" && route.kind === "song"
        ? { ...opened, route: { ...opened.route, danceId: route.danceId } }
        : opened,
    );
  }
  const videoPublishing = () =>
    capabilities()?.publicVideo === true && capabilities()?.publicVideoPublishing !== false;
  /** New dance has an answer of its own: the server checks the song, the account
   * and the posting itself. So it waits for the full answer only to hear no. */
  const newDanceOffered = () =>
    capabilitiesReady() ? videoPublishing() : shownCapabilities()?.publicVideo === true;
  const openNewDanceComposer = (postId: string) => openVideoComposer(postId, "new_choreography");
  /** Post a video with this song: the composer opens past its song step. */
  function openVideoComposer(postId: string, danceIntent?: "new_choreography") {
    const config = boot();
    if (!config || !session() || settling() || walletPage ||
      !(danceIntent ? newDanceOffered() : videoPublishing())) return;
    clearPendingLearning();
    setComposerInitialVideo({
      song: { postId, communityId: config.communityId },
      danceIntent,
    });
    setDancing({ kind: "none" });
    actionOwner.clear();
    pauseFeed();
    setStudying(null); setSinging(null); setStudyLesson(undefined); setOpening(false);
    const next = withoutActivity(new URL(location.href));
    next.hash = "#/publish";
    navDepth += 1;
    history.pushState(
      {
        pirateNav: {
          version: 1,
          origin: location.origin,
          index: navDepth,
          canBackInApp: true,
        } satisfies PirateNavState,
      },
      "",
      next,
    );
    lastLocation = location.href;
    setFragment(location.hash);
    setView("publish");
  }
  function closeDance() {
    const marker = history.state?.pirateDance;
    if (marker?.version === 1 && marker.href === location.href &&
      typeof marker.previousHref === "string") {
      try {
        if (new URL(marker.previousHref).origin === location.origin) {
          history.back(); return;
        }
      } catch { /* A malformed public navigation marker grants no authority. */ }
    }
    history.replaceState(history.state, "", withoutActivity(new URL(location.href)));
    lastLocation = "";
    syncLocation();
  }
  function danceAccessLost() {
    // The mount filters planned teardown/stale callbacks before this boundary.
    if (!session() || session()?.blocked === true || isAccountRestricted()) return;
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    actionOwner.clear();
    setHistoryGeneration(value => value + 1);
    setSession(null);
    joinIntent++; membership.sync();
    sessionLost();
  }
  /** A personal page or an activity says so itself; elsewhere it is a toast. */
  function sessionLost() {
    discardMemberReads();
    setSessionEnded(true);
    queueMicrotask(() => {
      if (gate().kind !== "signed-out" && gateRoute() !== "songs" && !practiceOpen()) toast.info("You were signed out");
    });
  }
  function pauseFeed() {
    for (const media of document.querySelectorAll<HTMLMediaElement>(
      "audio, video",
    ))
      pauseMedia(media);
  }
  function openStudy(
    song: { postId: string; title: string },
    lessonId?: string,
  ) {
    setDancing({ kind: "none" });
    composerRuntime.viewClosed();
    actionOwner.clear();
    pauseFeed();
    const url = activityUrl(new URL(location.href), "study", song.postId);
    url.searchParams.delete("lesson");
    if (lessonId) url.searchParams.set("lesson", lessonId);
    if (url.href !== location.href) {
      navDepth += 1;
      history.pushState(
        {
          pirateNav: {
            version: 1,
            origin: location.origin,
            index: navDepth,
            canBackInApp: true,
          } satisfies PirateNavState,
        },
        "",
        url,
      );
    }
    lastLocation = location.href;
    setSinging(null);
    setStudyLesson(lessonId);
    setStudying(song);
  }
  function openSing(song: { postId: string; title: string }) {
    setDancing({ kind: "none" });
    composerRuntime.viewClosed();
    actionOwner.clear();
    pauseFeed();
    const url = activityUrl(new URL(location.href), "sing", song.postId);
    if (url.href !== location.href) {
      navDepth += 1;
      history.pushState(
        {
          pirateNav: {
            version: 1,
            origin: location.origin,
            index: navDepth,
            canBackInApp: true,
          } satisfies PirateNavState,
        },
        "",
        url,
      );
    }
    lastLocation = location.href;
    setStudying(null);
    setStudyLesson(undefined);
    setSinging(song);
  }
  function closeStudy() {
    // replaceState below does not dispatch a navigation event.
    beginSongVisit();
    setDancing({ kind: "none" });
    actionOwner.clear();
    setOpening(false);
    setStudying(null);
    setSinging(null);
    setStudyLesson(undefined);
    setRouteNotice("");
    history.replaceState(
      history.state,
      "",
      withoutActivity(new URL(location.href)),
    );
    lastLocation = location.href;
    requestAnimationFrame(() =>
      document.getElementById("app-content")?.focus(),
    );
  }
  /** The feed lists the newest songs. These stand behind them in every feed
   * shown after: from a link to an older one, or because somebody scrolled. */
  const olderSongs = createOlderSongs(async (after) => {
    const communityId = boot()?.communityId,
      page = await get<CommunitySongPage>(`/api/public/songs?after=${after}`, { timeoutMs: 20_000 });
    if (
      page.schema !== "pirate.community-songs/1" ||
      page.communityId !== communityId ||
      !isValidFeedPosts(page.posts) ||
      !(page.next === null || (typeof page.next === "string" && page.next !== after))
    )
      throw new Error("older_songs_invalid");
    return page;
  });
  // Moving a card can blur its title. A real revision can also replace
  // the title node. Restore only the same song in the same visit.
  function setSongFeed(shown: CommunityFeed) {
    const title = document.activeElement;
    const id = title instanceof HTMLAnchorElement
      ? title.closest("[data-community-post]")?.getAttribute("data-community-post") : null;
    const visit = songVisit;
    setFeed(shown);
    if (id && mayBeOlderSong(id) && title?.getAttribute("href") === `/#song-${id}`) {
      requestAnimationFrame(() => {
        if (visit !== songVisit || document.activeElement !== document.body) return;
        document.querySelector<HTMLAnchorElement>(
          `[data-community-post="${id}"] a[href="/#song-${id}"]`,
        )?.focus({ preventScroll: true });
      });
    }
  }
  /** Shows what was read. Says whether there is still more. */
  function showOlderSongs() {
    const before = feed();
    if (before) setSongFeed(renewFeed(before, withOlderSongs(before)));
    return olderSongs.next() !== null;
  }
  /** A failure is tried again by the end of the list that asks. */
  const loadOlderSongs = () => {
    const generation = olderSongs.pageGeneration();
    if (generation === undefined) return Promise.resolve(false);
    return olderSongs.load().then(read => {
      if (!read || generation !== olderSongs.pageGeneration()) return false;
      const more = showOlderSongs();
      // Check one unresolved link at the end of a scroll. A success may
      // already have arrived between pages under an older head.
      if (!more) {
        const id = pendingLink() ?? olderSongs.linkToCheck();
        if (id) checkLink(id);
      }
      return more;
    }, () => false);
  };
  /** How far back the songs on show go. One without a time is an old one. */
  const songsShown = () => {
    const shown = feed(), last = shown?.posts.at(-1);
    return last && {
      last: last.manifest.publishedAt ? last.manifest.publishedAt * 1000 : -Infinity,
      older: shown!.older !== undefined,
    };
  };
  // Route feedback only. New visits may always ask again. The ordering of
  // replies, including refusals for IDs that never had a card, lives in rows.
  const [notSongs, setNotSongs] = createSignal(new Set<string>());
  let homeSongs = new Set<string>();
  const mayBeOlderSong = (postId: string) => /^0x[0-9a-f]{64}$/.test(postId);
  let songVisit = 0;
  function beginSongVisit() {
    songVisit++;
    linkReading = undefined;
    setLinkFailed(false);
    setNotSongs(new Set<string>());
  }
  const linkReads = new Map<string, {
    at: number; visit: number; controller: AbortController; read: Promise<void>;
  }>();
  // A new check can finish before an earlier visit. Keep both cancellable
  // on community change, even after the new check leaves the sharing map.
  const songControllers = new Set<AbortController>();
  let checkedFeed = 0, checkedPending = false;
  function pendingLink(before = Infinity) {
    for (const [id, request] of linkReads)
      if (request.visit !== songVisit && request.at < before && olderSongs.unresolved(id, request.at)) return id;
  }
  function cancelLinkRead(postId: string) {
    linkReads.get(postId)?.controller.abort();
    linkReads.delete(postId);
  }
  function clearSongs() {
    for (const controller of songControllers) controller.abort();
    songControllers.clear();
    linkReads.clear();
    checkedPending = false;
    checkedFeed = 0;
    olderSongs.clear();
    homeSongs.clear();
    beginSongVisit();
    setSongLookup(undefined);
  }
  function sharedLinkRead(postId: string) {
    const pending = linkReads.get(postId);
    // Share within one visit, including successive choices on the same clip.
    // A previous visit may still contribute data, but cannot answer a new tap.
    if (pending?.visit === songVisit) return pending;
    const controller = new AbortController(), at = olderSongs.stamp(), visit = songVisit;
    songControllers.add(controller);
    const read = olderSongs.observe(() => requestLinkedSong(postId, at, controller.signal, visit), at, postId)
      .finally(() => {
        songControllers.delete(controller);
        if (linkReads.get(postId)?.at === at) linkReads.delete(postId);
      });
    const request = { at, visit, controller, read };
    linkReads.set(postId, request);
    return request;
  }
  /** A lookup is only one way a song can arrive. Resolve the current choice
   * against what is on show, even when that particular request failed. */
  async function readLinkedSong(postId: string, wanted: () => boolean) {
    const communityId = boot()?.communityId;
    for (;;) {
      const { controller, read } = sharedLinkRead(postId);
      try {
        await read;
      } catch (failure) {
        if (!controller.signal.aborted && !olderSongs.has(postId)) throw failure;
      }
      if (!wanted() || communityId !== boot()?.communityId) return;
      if (olderSongs.has(postId)) {
        showOlderSongs();
        return feed();
      }
      if (!controller.signal.aborted) return;
      // Only a still-active choice can retry an explicitly cancelled read.
    }
  }
  function noteMissing(postId: string) {
    setNotSongs(ids => new Set([...ids].filter(id => homeSongs.has(id))).add(postId));
  }
  function refuseSong(at: number, postId: string, visit = songVisit) {
    if (!olderSongs.record(at, postId)) return;
    // Visits own navigation feedback. A mounted clip follows the accepted row.
    if ((visit === songVisit && fragment() === `#song-${postId}`) ||
        (view() === "home" && homeSongs.has(postId)))
      noteMissing(postId);
    showOlderSongs();
  }
  async function requestLinkedSong(postId: string, at: number, signal: AbortSignal, visit: number) {
    let song: unknown;
    try {
      song = await get<unknown>(`/api/public/posts/${postId}`, { timeoutMs: 20_000, signal });
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof CommunityRequestError && failure.status === 404 && failure.code === "public_song_not_found")
        return refuseSong(at, postId, visit);
      throw failure;
    }
    if (signal.aborted) return;
    const found = [song];
    if (!isValidFeedPosts(found) || found[0]!.manifest.postId !== postId)
      throw new Error("linked_song_invalid");
    if (olderSongs.record(at, postId, found[0]!)) showOlderSongs();
  }
  function checkLink(id: string) {
    // Keep the last good song on a transport or validation failure.
    void sharedLinkRead(id).read.catch(() => undefined);
  }
  // Preserve the same-origin unknown-route screen without caching a refusal.
  const unknownRoute = (failure: unknown) => !publicService &&
    failure instanceof CommunityRequestError && failure.status === 404 && failure.code === "not_found";
  function lookUpSong(postId: string, again = false) {
    if (!again && notSongs().has(postId)) {
      setSongLookup(undefined);
      return;
    }
    if (!again && songLookup()?.postId === postId) return;
    if (again) window.pirateAddressRetry?.();
    const visit = { postId, state: "reading" as const };
    setSongLookup(visit);
    const current = () => songLookup() === visit && unlistedPostId() === postId;
    void readLinkedSong(postId, current).then(shown => {
      if (!current()) return;
      // A newer complete range may have ruled out a late direct success.
      if (!shown && !notSongs().has(postId)) noteMissing(postId);
      setSongLookup(undefined);
    }, failure => {
      if (!current()) return;
      if (unknownRoute(failure)) return setSongLookup(undefined);
      setSongLookup({ postId, state: "failed" });
      openingFailure(failure, () => unlistedPostId() === postId && songLookup()?.state === "failed");
    });
  }
  /** What the community's public answer calls this song in Study and Dance. */
  const songNames = (postId: string) => {
    const community = boot()?.communityId,
      known = feed()?.posts.find((song) => song.manifest.postId === postId)?.practice;
    return community && known
      ? { chainId: known.chainId, postsContract: known.postsContract, communityId: community, postId, lyricRevision: known.lyricRevision }
      : undefined;
  };
  const linkedSong = () => {
    const lookup = songLookup();
    return lookup && { state: lookup.state, retry: () => lookUpSong(lookup.postId, true) };
  };
  const publicLinkedSong = () => {
    const postId = publicService && unlistedPostId();
    if (!postId) return;
    if (songLookup()?.postId === postId) return linkedSong();
    // A new fragment can render before its lookup effect runs.
    return notSongs().has(postId) ? undefined : { state: "reading" as const };
  };
  function withOlderSongs({ older: _, ...shown }: CommunityFeed): CommunityFeed {
    const next = olderSongs.next();
    setNotSongs(ids => [...ids].some(olderSongs.has)
      ? new Set([...ids].filter(id => !olderSongs.has(id))) : ids);
    return { ...shown, posts: olderSongs.songs(), ...(next ? { older: next } : {}) };
  }
  let linkReading: { postId: string } | undefined;
  /** Holds the opening state of Study or Karaoke while the song is looked up. */
  function openLinkedSong(postId: string) {
    setOpening(true);
    if (linkReading?.postId === postId) return;
    const visit = linkReading = { postId };
    setLinkFailed(false);
    const current = () => linkReading === visit;
    void readLinkedSong(postId, current).then(
      (shown) => {
        if (!current()) return;
        linkReading = undefined;
        setOpening(false);
        if (shown) syncActivity(shown);
        else setRouteNotice("This isn’t here");
      },
      failure => {
        if (!current()) return;
        linkReading = undefined;
        if (unknownRoute(failure)) {
          setOpening(false);
          setRouteNotice("This isn’t here");
          return;
        }
        setLinkFailed(true);
        recoverOpening(failure, () => opening() && linkFailed());
      },
    );
  }
  function syncActivity(posts = feed(), caps = shownCapabilities()) {
    const requestedDance = danceRoute(new URL(location.href));
    const requested = activityRoute(new URL(location.href));
    setDancing(requestedDance);
    actionOwner.clear();
    setStudying(null);
    setSinging(null);
    setStudyLesson(undefined);
    setRouteNotice("");
    if (requestedDance.kind !== "none") {
      composerRuntime.viewClosed(); pauseFeed(); return;
    }
    if (requested.kind === "none") {
      setStudying(null);
      setSinging(null);
      if (location.hash.startsWith("#song-")) {
        const postId = location.hash.slice(6);
        // A song that is not there has its own page state.
        if (posts?.posts.some((song) => song.manifest.postId === postId))
          requestAnimationFrame(() => window.scrollTo({ top: 0, left: 0 }));
      }
      return;
    }
    if (requested.kind === "invalid") {
      setRouteNotice("This isn’t here");
      return;
    }
    const song = posts?.posts.find(
      (post) => post.manifest.postId === requested.postId,
    );
    if (!song) {
      if (mayBeOlderSong(requested.postId)) openLinkedSong(requested.postId);
      else setRouteNotice("This isn’t here");
      return;
    }
    if ((requested.kind === "study" && !studyAvailable(caps, song)) || (requested.kind === "sing" && !karaokeAvailable(caps, requested.postId))) {
      setRouteNotice("Not available here");
      return;
    }
    const selected = {
      postId: song.manifest.postId,
      title: song.manifest.title,
    };
    if (requested.kind === "study") openStudy(selected, requested.lessonId);
    else openSing(selected);
  }
  /** Where Back went while a broadcast held this page. */
  let heldAt: string | undefined;
  let givenBoard: ReturnType<CreateSongBoard> | undefined;
  const [loadedBoard, setLoadedBoard] = createSignal<ReturnType<CreateSongBoard>>();
  const songBoard = () => givenBoard ?? loadedBoard();
  const syncLocation = () => {
    songBoard()?.syncLocation();
    clearPendingLearning();
    // A fragment history traversal emits both events. Reconcile it once so a
    // resumed capture never mounts twice for one browser action.
    if (lastLocation === location.href) {
      heldAt = undefined;
      return;
    }
    // Back while live: return to the broadcast, and let the host decide there.
    if (liveHolds()) {
      if (heldAt === location.href) return;
      heldAt = location.href;
      const index = readNavState()?.index;
      history.go(index === undefined ? -1 : navDepth - index || 1);
      askBeforeLeaving();
      return;
    }
    heldAt = undefined;
    const existingNav = readNavState();
    if (existingNav) {
      navDepth = existingNav.index;
    } else {
      navDepth += 1;
      stampNavState(navDepth, true);
    }
    lastLocation = location.href;
    // Back or Forward closes a closable sign-in sheet just like Cancel/Close,
    // without cutting an open wallet prompt or an in-flight server check.
    if (signInSheet() !== null && signInSheet() !== "working") {
      cancelSignIn();
    }
    const nextView = appView(location.hash);
    if (view() === "publish" && nextView !== "publish") {
      setComposerInitialVideo(undefined);
      composerRuntime.viewClosed();
    }
    const detail = location.hash.startsWith("#song-") ? location.hash.slice(6) : "";
    // A different practice URL can replace one that was still opening.
    if (linkReading) setOpening(false);
    beginSongVisit();
    setView(nextView);
    setFragment(location.hash);
    if (detail) {
      refreshRewardOffers();
      if (olderSongs.retained(detail)) checkLink(detail);
    }
    actionOwner.clear();
    setStudying(null);
    setSinging(null);
    if (opening() && activityRoute(new URL(location.href)).kind === "none") setOpening(false);
    if (boot() && feed() && !opening()) syncActivity();
    else setDancing(danceRoute(new URL(location.href)));
    if (!practiceOpen())
      requestAnimationFrame(() =>
        document.getElementById("app-content")?.focus(),
      );
  };
  window.addEventListener("hashchange", syncLocation);
  window.addEventListener("popstate", syncLocation);
  onCleanup(() => {
    window.removeEventListener("hashchange", syncLocation);
    window.removeEventListener("popstate", syncLocation);
  });
  function navigateLearning(href: string, selected?: WhenSelected) {
    // One tap owns the choice through song lookup, session checks and sign-in.
    clearPendingLearning();
    const tap = learningLookup;
    whenSelected = selected;
    // A later Home tap shares the current sign-in. Check the song and its
    // availability when that account has settled, just like the first tap.
    if (selected && settling()) pendingSignInLearning = { href, from: location.href };
    else resumeLearning(href);
    return () => {
      if (tap === learningLookup) clearPendingLearning();
    };
  }
  function resumeLearning(href: string) {
    const requested = activityRoute(new URL(href, location.origin));
    if (requested.kind !== "study" && requested.kind !== "sing") {
      location.assign(fragmentNavigationHref(href, new URL(location.href)));
      return;
    }
    const song = feed()?.posts.find(
      (item) => item.manifest.postId === requested.postId,
    );
    if (!song && feed() && mayBeOlderSong(requested.postId)) {
      const tap = learningLookup;
      const from = location.href;
      const wanted = () => tap === learningLookup && from === location.href;
      void readLinkedSong(requested.postId, wanted).then(
        (shown) => {
          if (!wanted()) return;
          if (shown) resumeLearning(href);
          else toast.error("This song isn’t here.");
        },
        () => {
          if (wanted()) toast.error("Couldn’t open that song. Try again.");
        },
      );
      return;
    }
    const caps = shownCapabilities();
    if (!song) {
      toast.error("This song isn’t here.");
      return;
    }
    if (!(requested.kind === "study" ? studyAvailable(caps, song) : karaokeAvailable(caps, requested.postId))) {
      toast.error("Not available here.");
      return;
    }
    if (settling()) return;
    if (sessionStatus() !== "ready") {
      if (busy()) return;
      pendingLearning = { href, from: location.href };
      if (sessionStatus() === "unavailable") {
        setSessionStatus("pending");
        void refreshSession();
      }
      return;
    }
    if (session()) {
      const selected = {
        postId: song.manifest.postId,
        title: song.manifest.title,
      };
      if (requested.kind === "study") openStudy(selected, requested.lessonId);
      else openSing(selected);
      return;
    }
    if (!signInAvailable() || busy()) return;
    pendingSignInLearning = { href, from: location.href };
    void run(signIn);
  }
  createEffect(
    () => !walletPage && Boolean(boot() && feed() && canShow() && sessionReady()),
    (ready) => {
      if (!ready) return;
      // Resolve the initial URL once, after all parallel reads have committed.
      if (opening()) {
        if (openingFailed() || committedGen !== bootGeneration) return;
        syncActivity();
        if (linkReading === undefined) setOpening(false);
        return;
      }
      const pending = pendingLearning;
      pendingLearning = undefined;
      // The browser can change the address before its navigation event runs.
      if (pending?.from === location.href) resumeLearning(pending.href);
    },
  );
  function navigateInApp(href: string) {
    if (askBeforeLeaving()) return;
    clearPendingLearning();
    const target = fragmentNavigationHref(href, new URL(location.href));
    const current = new URL(location.href);
    const next = new URL(target, location.href);
    if (
      next.origin === current.origin &&
      next.pathname === current.pathname &&
      next.search === current.search
    ) {
      if (next.href !== current.href) {
        navDepth += 1;
        history.pushState(
          {
            pirateNav: {
              version: 1,
              origin: location.origin,
              index: navDepth,
              canBackInApp: true,
            } satisfies PirateNavState,
          },
          "",
          next,
        );
        syncLocation();
      }
      return;
    }
    location.assign(target);
  }
  function backFromSong() {
    clearPendingLearning();
    if (readNavState()?.canBackInApp === true && history.length > 1) {
      history.back();
      return;
    }
    navigateInApp("/#/");
  }
  // Bound the whole response, including its body and transports that ignore abort.
  async function limitedRequest<T>(
    send: (signal: AbortSignal, onRefusal: (status: number) => void) => Promise<T>,
    budget = SIGN_IN_REQUEST_TIMEOUT_MS,
    cancellation?: AbortSignal,
    deadline?: AbortSignal,
  ): Promise<T> {
    const parent = deadline && cancellation
      ? AbortSignal.any([deadline, cancellation])
      : cancellation ?? deadline;
    if (parent?.aborted) throw parent.reason;
    const limit = new AbortController();
    const cancel = () => limit.abort(parent?.reason);
    parent?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      limit.abort(new DOMException("The request timed out.", "TimeoutError"));
    }, budget);
    const stopped = new Promise<never>((_, reject) => {
      limit.signal.addEventListener("abort", () => reject(limit.signal.reason), { once: true });
    });
    let refused: number | undefined;
    try {
      return await Promise.race([send(limit.signal, status => { refused = status; }), stopped]);
    } catch (error) {
      // A deadline or a temporary failure of the other opening read must
      // not turn a known refusal into an automatic retry.
      if (refused && !cancellation?.aborted && !permanentRefusal(error))
        throw new CommunityRequestError("Couldn’t load the community.", refused);
      throw error;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    }
  }
  let newestRead: ReturnType<typeof readSession> | undefined;
  let appliedRead = 0;
  // An answer named another account, and no later one has said who it is.
  const [accountInDoubt, setAccountInDoubt] = createSignal(false);
  /** A later read takes the place of this one, so whoever waits, waits for it.
   * `keep: false` is for a sign-in that has just replaced the old session. */
  type SessionReadOptions = {
    keep?: boolean;
    timeoutMs?: number;
    retryOnTimeout?: boolean;
    signal?: AbortSignal;
  };
  async function refreshSession(options?: SessionReadOptions) {
    let read = (newestRead = readSession(options));
    let timedOut = await read;
    while (read !== newestRead) timedOut = await (read = newestRead);
    return timedOut;
  }
  async function readSession({
    keep = true,
    timeoutMs = settling() ? SIGN_IN_REQUEST_TIMEOUT_MS : undefined,
    retryOnTimeout = false,
    signal,
  }: SessionReadOptions = {}) {
    if (signal?.aborted) return;
    const request = ++sessionRead;
    const before = session();
    let next: CommunitySessionView | null = null;
    let confirmedAnonymous = false;
    // A read that could not be made says nothing about who is signed in.
    let unread = false;
    // An unanswered first read must not leave the page waiting. A practice link
    // brings its own signal, and a known session is never dropped for being slow.
    const limit = timeoutMs === undefined && !opening() && !before && sessionStatus() !== "ready"
      ? new AbortController() : undefined;
    const timer = limit && setTimeout(() => limit.abort(), readBudgetMs);
    const timedOut = (failure: unknown) => failure instanceof DOMException && failure.name === "TimeoutError";
    let expired = false;
    try {
      // A manual recheck can finish on its own deadline after dismissal.
      // The attempt signal still excludes its answer and any further retry.
      const parent = signInSheet() === "failed" ? undefined : signal;
      const readVerified = () => limitedRequest(
        (signal) => get<CommunitySessionView>("/api/session", { signal }), timeoutMs, parent,
      );
      const result = timeoutMs === undefined
        ? await get<CommunitySessionView>("/api/session", opening() ? firstRead : limit && { signal: limit.signal })
        : await readVerified().catch((failure) => {
            if (retryOnTimeout && timedOut(failure) && request === sessionRead && !signal?.aborted)
              return readVerified();
            throw failure;
          });
      if (result?.authenticated === true) next = result;
    } catch (failure) {
      if (signal?.aborted) return;
      expired = timedOut(failure);
      const status = failure instanceof CommunityRequestError ? failure.status : 0;
      // A refused session is a signed-out one. The refusal is decided from the
      // headers alone, so the body's code is never read.
      confirmedAnonymous = status === 401 || status === 403 || (!!publicService && status === 409);
      unread = !confirmedAnonymous;
    } finally {
      clearTimeout(timer);
    }
    if (signal?.aborted) return;
    if (request !== sessionRead) {
      if (next && before && request > appliedRead &&
        (next.authorId !== before.authorId || next.mossAddress !== before.mossAddress))
        setAccountInDoubt(true);
      return;
    }
    // The member stays as they were, so a draft or a camera is not torn down.
    // The server still checks every request made with the session we hold.
    if (keep && unread && before) return;
    appliedRead = request;
    setAccountInDoubt(false);
    const ready = next !== null || confirmedAnonymous;
    if (!ready) {
      const pending = pendingLearning;
      pendingLearning = undefined;
      if (pending?.from === location.href) toast.error(sessionRetryMessage);
    }
    if (
      before?.mossAddress !== next?.mossAddress ||
      before?.authorId !== next?.authorId ||
      before?.csrf !== next?.csrf
    ) {
      invalidateDance();
      composerRuntime.invalidate();
      actionOwner.clear();
      offersRequest++;
      setRewardOffers(null);
      setHistoryGeneration((value) => value + 1);
    }
    if (before && (before.mossAddress !== next?.mossAddress || before.csrf !== next?.csrf)) joinIntent++;
    if (next && publicService) {
      if (Array.isArray(next.sessionActions) && next.sessionActions.includes("owner-moderation")) {
        next.operator = true;
      } else {
        delete next.operator;
      }
    }
    setSession(next);
    if (!next) forgetEarlyReads();
    if (next) {
      if (!settling()) rememberSession(next.mossAddress);
      setSessionEnded(false);
    } else if (before && confirmedAnonymous) sessionLost();
    setSessionStatus(ready ? "ready" : "unavailable");
    membership.sync();
    if (next && capabilities()?.rewards && !walletPage) void loadRewardOffers();
    else if (!next) {
      offersRequest++;
      setRewardOffers(null);
    }
    return expired;
  }
  class IdentityValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "IdentityValidationError";
    }
  }
  interface PublicCommunityPayload {
    readonly communityId?: string;
    readonly name?: string;
    readonly description?: string;
    readonly reportUrl?: string;
    readonly telegramBot?: string;
    readonly avatarUrl?: string;
    readonly coverUrl?: string;
    readonly posts?: unknown;
    readonly livePosts?: unknown;
    readonly older?: unknown;
  }
  function isValidFeedPosts(value: unknown): value is CommunityFeed["posts"] {
    return (
      Array.isArray(value) &&
      value.every(
        (item) =>
          !!item &&
          typeof item === "object" &&
          !!(item as { manifest?: unknown }).manifest &&
          typeof (item as { manifest: Record<string, unknown> }).manifest ===
            "object" &&
          typeof (item as { manifest: Record<string, unknown> }).manifest
            .postId === "string" &&
          typeof (item as { manifest: Record<string, unknown> }).manifest
            .authorId === "string" &&
          typeof (item as { manifest: Record<string, unknown> }).manifest
            .title === "string" &&
          typeof (item as { audioUrl?: unknown }).audioUrl === "string" &&
          ["string", "undefined"].includes(
            typeof (item as { artworkUrl?: unknown }).artworkUrl,
          ) &&
          ["string", "undefined"].includes(typeof (item as { artist?: unknown }).artist),
      )
    );
  }
  function clearScopedState(options: {
    clearPublic: boolean;
    clearCapabilities: boolean;
  }) {
    clearPendingLearning();
    invalidateDance();
    composerRuntime.invalidate();
    actionOwner.clear();
    joinIntent++;
    membership.clear();
    profileIntegration.controller()?.clear();
    handleRuntime?.resetDisplayNameSync();
    savedLearningHistory()?.karaoke.clear();
    offersRequest++;
    setRewardOffers(null);
    setHistoryGeneration((value) => value + 1);
    if (options.clearCapabilities) {
      setOpeningCapabilities(null);
      setCapabilities(null);
      setCapabilitiesReady(false);
    }
    if (options.clearPublic) {
      committedGen = 0;
      if (publicService) {
        setNamedReady(false);
        forgetNamedSession();
      }
      setBoot(null);
      setFeed(null);
      clearSongs();
      setName("");
      setCommunityAvatar(undefined);
      setCommunityCover(undefined);
      setDescription("");
      setReportUrl(undefined);
      setTelegramBot(undefined);
      document.title = "Community";
    }
  }
  // Reads of the feed overlap. One that began before the one on show is the
  // older, and would bring back what that replaced. Songs and broadcasts are
  // also read apart, so each keeps its own place in the one count of reads.
  let feedShown = 0,
    liveShown = 0,
    liveReadOpen = false,
    liveDueAt = 0,
    liveMissingUntil = 0,
    feedReadsOpen = 0,
    feedDueAt = 0,
    /** When the songs on show arrived; a failed read leaves it. */
    songsShownAt = -Infinity;
  // Set while the songs are out of sight, so whoever comes back to them does
  // not wait for them to be due.
  let feedLeft = false;
  /** What is on show is read again once it is this old. */
  const FEED_FRESH_MS = 15_000;
  async function readFeed(): Promise<CommunityFeed> {
    feedReadsOpen++;
    try {
      // One that never answers must not stop every later read.
      const next = await get<CommunityFeed>("/api/feed", { timeoutMs: 30_000 });
      if (next.communityId === boot()?.communityId) setTelegramBot(next.telegramBot);
      return next;
    } finally {
      feedReadsOpen--;
      feedDueAt = performance.now() + FEED_FRESH_MS;
    }
  }
  // The head and its page share one direct read. A slow page may finish
  // after another head. Do not spend the newer poll's slot twice either.
  function checkRetained(pending?: string) {
    if (checkedFeed === feedShown) return false;
    const detail = fragment().startsWith("#song-") ? fragment().slice(6) : "";
    const id = pending && !checkedPending ? pending : olderSongs.linkToCheck(detail) ?? pending;
    if (!id) return false;
    checkedPending = id === pending;
    checkedFeed = feedShown;
    checkLink(id);
    return true;
  }
  function showFeed(read: number, next: CommunityFeed): CommunityFeed {
    const found = feed();
    const before = found?.communityId === next.communityId ? found : null;
    const songs = !before || read >= feedShown;
    // An answer without broadcasts could not read them, and says nothing.
    const live = !before || (!!next.livePosts && read >= liveShown);
    if (before && !songs && !live) return before;
    if (songs) {
      feedShown = read;
      songsShownAt = performance.now();
      feedDueAt = songsShownAt + FEED_FRESH_MS;
    }
    if (live) liveShown = read;
    const { livePosts, ...rest } = next;
    const broadcasts = live ? livePosts : before?.livePosts;
    const moved = songs && olderSongs.list(read, next);
    if (songs && !next.older && before) {
      // A complete head can also settle a tap before its first card arrives.
      // Only an absence recorded by this read rules out an unknown clip song.
      const missing = view() === "home"
        ? [...homeSongs].filter(id => olderSongs.missingAt(id, read))
        : before.posts.map(song => song.manifest.postId).filter(id =>
          !olderSongs.has(id) && fragment() === `#song-${id}`);
      if (missing.length) setNotSongs(ids => new Set([...ids, ...missing]));
    }
    const shown = renewFeed(found, withOlderSongs({
      ...rest,
      ...(broadcasts ? { livePosts: broadcasts } : {}),
    }));
    setSongFeed(shown);
    setFeedMisses(0);
    const generation = olderSongs.pageGeneration();
    if (songs && before && generation !== undefined) {
      const page = olderSongs.refresh();
      const checked = checkRetained(moved ? pendingLink(read) : undefined);
      void page.then(updated => {
        if (!updated || generation !== olderSongs.pageGeneration()) return;
        showOlderSongs();
        if (!checked) checkRetained();
      });
    }
    return shown;
  }
  /** Broadcasts alone: a small read that waits for no chain. */
  async function readLive() {
    const read = olderSongs.stamp();
    liveReadOpen = true;
    // A failed read waits as long as the songs do, which bring them as well.
    let wait = FEED_FRESH_MS;
    // A server from before this read refuses it, and reads the chain first.
    let missing = false;
    try {
      const response = await memberFetch("/api/live/posts", {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      missing = response.status === 404 || response.status === 405;
      if (!response.ok) return;
      const answer = (await response.json()) as CommunityLivePosts;
      // Due on the third tick of the timer below, however early that one is.
      wait = 2_500;
      const before = feed();
      if (
        !before || read < liveShown ||
        answer.schema !== "pirate.community-live-posts/1" ||
        answer.communityId !== before.communityId ||
        answer.communityId !== boot()?.communityId ||
        !Array.isArray(answer.livePosts)
      ) return;
      liveShown = read;
      setFeed(renewFeed(before, { ...before, livePosts: answer.livePosts }));
    } catch {
      // What is on show stays until the next read.
    } finally {
      // Counted from the end, so a slow answer is not followed at once.
      liveDueAt = performance.now() + (missing ? 60_000 : wait);
      if (missing) liveMissingUntil = liveDueAt;
      liveReadOpen = false;
    }
  }
  function commitCapabilities(
    gen: number,
    caps: CommunityCapabilities | null,
  ) {
    if (gen !== bootGeneration || committedGen !== gen) return;
    setCapabilities(caps);
    setCapabilitiesReady(true);
    // Only practice needs permissions to open. A late failure must leave
    // an activity that already opened with the quick answer alone.
    if (!caps && opening() && stagedCapabilities?.gen === gen && stagedCapabilities.failure !== undefined)
      recoverOpening(stagedCapabilities.failure, () =>
        gen === bootGeneration && opening() && !linkFailed() && !error() && capabilitiesReady() && !capabilities());
    // The videos are read without this answer, so it is no reason to read
    // them again under whoever is watching.
    membership.sync();
    if (session() && caps?.rewards && !walletPage) void loadRewardOffers();
    else {
      offersRequest++;
      setRewardOffers(null);
    }
  }
  /** The chain confirms slowly, or has not confirmed a change yet. */
  const [chainWaiting, setChainWaiting] = createSignal(false);
  /** Incremented whenever a slow-chain wait clears, so an in-flight sign-in
   * session check cannot miss a recovery that happened while settling. */
  let chainRecoveries = 0;
  let communityWaitsForChain = false;
  function updateChainWaiting(waiting: boolean) {
    if (chainWaiting() && !waiting) chainRecoveries++;
    setChainWaiting(waiting);
  }
  // What waits goes on without anybody asking: the page that could not load,
  // else what the page offers, and with it who may post.
  const chainTimer = setInterval(() => {
    if (!chainWaiting() || bootPending() || document.visibilityState === "hidden") return;
    if (error()) {
      if (communityWaitsForChain && !settling() && !practiceRefused()) void refresh();
      return;
    }
    // A slow answer still gets its full budget between chain checks.
    if (capabilitiesRead) return;
    void refreshCapabilities(bootGeneration).then(() => {
      if (!chainWaiting() && !settling()) return refreshSession();
    });
  }, CHAIN_WAIT_MS);
  onCleanup(() => clearInterval(chainTimer));
  function readCapabilities(
    gen: number, path: string, signal: AbortSignal, onRefusal?: (status: number) => void,
  ) {
    return get<CommunityCapabilities>(path, {
      signal,
      onRefusal(status) {
        if (signal.aborted || gen !== bootGeneration) return;
        if (memberGeneration && firstRead && opening()) refusedPracticeGen = gen;
        onRefusal?.(status);
      },
    }).then(keepShareOrigin);
  }
  async function refreshCapabilities(gen: number) {
    capabilitiesRead?.abort();
    const request = new AbortController();
    capabilitiesRead = request;
    const practice = opening() ? firstRead?.signal : undefined;
    let resolved: CommunityCapabilities | null = null;
    let reason: unknown;
    try {
      const caps = await limitedRequest(
        (signal, onRefusal) => readCapabilities(gen, "/api/capabilities", signal, onRefusal),
        readBudgetMs,
        request.signal,
        practice,
      );
      if (request !== capabilitiesRead || gen !== bootGeneration) return;
      resolved =
        caps &&
        typeof caps === "object" &&
        caps.schema === "pirate.community-capabilities/1"
          ? caps
          : null;
      updateChainWaiting(resolved?.waiting === true);
    } catch (failure) {
      if (request !== capabilitiesRead || gen !== bootGeneration) return;
      if (practiceRefused() && permanentRefusal(failure)) {
        if (!communityWaitsForChain) updateChainWaiting(false);
      } else if (waitsForChain(failure)) {
        updateChainWaiting(true);
        // The page stays as it is, or goes on loading, until the next answer.
        if (!error()) return;
      }
      // Unknown or failed capabilities fail closed without blocking public reads.
      reason = failure;
      resolved = null;
    } finally {
      if (request === capabilitiesRead) capabilitiesRead = undefined;
    }
    if (request.signal.aborted || gen !== bootGeneration) return;
    // The same answer again, while it waits, touches nothing that is open.
    if (resolved?.waiting && committedGen === gen && capabilitiesReady() &&
      JSON.stringify(resolved) === JSON.stringify(capabilities())) return;
    stagedCapabilities = { gen, caps: resolved, failure: reason, ready: true };
    if (committedGen === gen) {
      commitCapabilities(gen, resolved);
    } else if (error()) {
      setCapabilities(null);
      setCapabilitiesReady(true);
      offersRequest++;
      setRewardOffers(null);
    }
  }
  /** A quick refusal limits automatic retries but never vetoes a full answer. */
  async function readOpeningCapabilities(gen: number) {
    const request = new AbortController();
    openingRead = request;
    const practice = opening() ? firstRead?.signal : undefined;
    const signal = practice ? AbortSignal.any([practice, request.signal]) : request.signal;
    const caps = await readCapabilities(gen, "/api/capabilities/opening", signal).catch(() => null);
    if (openingRead === request) openingRead = undefined;
    if (!signal.aborted && gen === bootGeneration && !capabilitiesReady() && caps?.schema === "pirate.community-capabilities/1")
      setOpeningCapabilities(caps);
  }
  function readPublic() {
    // Bound every shared-link chat attempt and the first read on every named route.
    return props.onChatAuth || ((memberGeneration || (timedStartup && !opening())) && !boot() && !settling())
      ? limitedRequest(readCommunity, readBudgetMs)
      : readCommunity();
  }
  async function readCommunity(signal?: AbortSignal, onRefusal?: (status: number) => void) {
    // If either parallel read fails, stop its sibling before offering retry.
    const pair = new AbortController();
    const parent = signal ?? (!settling() && opening() ? firstRead?.signal : undefined);
    const current = parent ? AbortSignal.any([parent, pair.signal]) : pair.signal;
    function publicRead<T>(path: string) {
      current.throwIfAborted();
      return !signal && settling()
        ? limitedRequest((signal, onRefusal) => get<T>(path, { signal, onRefusal }), SIGN_IN_REQUEST_TIMEOUT_MS, current)
        : get<T>(path, { signal: current, onRefusal });
    }
    const [config, community] = await Promise.all([
      publicRead<CommunityClientConfig>("/.well-known/pirate-client.json"),
      publicRead<PublicCommunityPayload>("/api/public/community"),
    ]).catch(failure => {
      pair.abort();
      throw failure;
    });
    if (
      !config ||
      typeof config !== "object" ||
      config.schema !== "pirate.community-client-config/1" ||
      config.canonicalOrigin !== (communityOrigin || location.origin) ||
      (publicService && config.communityId !== expectedCommunityId) ||
      config.fixture === true ||
      typeof config.communityId !== "string" ||
      !config.communityId
    )
      throw new IdentityValidationError(
        "This is not the live community. Open its canonical address.",
      );
    if (
      !community ||
      typeof community !== "object" ||
      typeof community.communityId !== "string" ||
      community.communityId !== config.communityId ||
      typeof community.name !== "string" ||
      !community.name.trim()
    )
      throw new IdentityValidationError(
        "This is not the live community. Open its canonical address.",
      );
    let posts: CommunityFeed;
    if (community.posts !== undefined) {
      if (!isValidFeedPosts(community.posts))
        throw new IdentityValidationError(
          "This is not the live community. Open its canonical address.",
        );
      posts = openingFeed(config.communityId, community.posts, community);
    } else {
      const rawFeed = await publicRead<CommunityFeed>("/api/feed");
      if (
        !rawFeed ||
        typeof rawFeed !== "object" ||
        rawFeed.schema !== "pirate.community-feed/1" ||
        typeof rawFeed.communityId !== "string" ||
        rawFeed.communityId !== config.communityId ||
        !isValidFeedPosts(rawFeed.posts)
      )
        throw new IdentityValidationError(
          "The published feed does not match this community.",
        );
      posts = openingFeed(config.communityId, rawFeed.posts, rawFeed);
    }
    return { config, community, communityName: community.name, posts };
  }
  async function loadPublicCommunity(gen: number, read: number) {
    // The answers already on their way serve the first load only.
    const early = gen === 1 ? earlyPublic : undefined;
    earlyPublic = undefined;
    const { config, community, communityName, posts } = await (early ?? readPublic());
    if (gen !== bootGeneration) return;
    const switched =
      boot() !== null && boot()!.communityId !== config.communityId;
    const stagedReady =
      stagedCapabilities !== null &&
      stagedCapabilities.gen === gen &&
      stagedCapabilities.ready;
    if (switched) {
      clearSongs();
      clearScopedState({
        clearPublic: false,
        clearCapabilities: !stagedReady,
      });
    }
    committedGen = gen;
    if (publicService) {
      const approved = configureNamedMember(config, () => import("./member-actions.ts"));
      setNamedReady(approved);
      if (!approved && memberGeneration) {
        sessionRead++;
        setSession(null);
        setSessionStatus("unavailable");
      }
    }
    setBoot(config);
    setName(communityName);
    setReportUrl(typeof community.reportUrl === "string" ? community.reportUrl : undefined);
    setTelegramBot(community.telegramBot);
    setCommunityAvatar(
      community.avatarUrl === "/api/public/community/avatar.jpg" ? community.avatarUrl : undefined,
    );
    setCommunityCover(
      community.coverUrl === "/api/public/community/cover.jpg" ? community.coverUrl : undefined,
    );
    setDescription(
      typeof community.description === "string" ? community.description : "",
    );
    document.title = communityName;
    const shown = showFeed(read, posts);
    setError(false);
    if (stagedReady) {
      commitCapabilities(gen, stagedCapabilities!.caps);
    } else {
      membership.sync();
    }
    if (!walletPage && !opening()) {
      const requested = activityRoute(new URL(location.href));
      const capsNow = stagedReady ? stagedCapabilities!.caps : shownCapabilities();
      const capsReadyNow = stagedReady || canShow();
      if (requested.kind === "none" || (capsReadyNow && sessionReady())) {
        syncActivity(shown, capsNow);
      }
    }
  }
  function retryPage() {
    window.pirateAddressRetry?.();
    void refresh();
  }
  async function refresh() {
    const gen = ++bootGeneration;
    openingRead?.abort();
    communityWaitsForChain = false;
    // Cancel the unused first list before a retry can release both reads
    // from the same address check.
    if (gen > 1) videos.discard();
    stagedCapabilities = { gen, caps: null, ready: false };
    setBootPending(true);
    setPublicRefreshing(true);
    setError(false);
    setLoadError(null);
    if (!capabilities()) setCapabilitiesReady(false);
    // A named page cannot restore its tab until the service confirms the grant.
    let sessionTask = memberGeneration ? undefined : refreshSession(
      settling()
        ? { timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS, retryOnTimeout: true }
        : props.onChatAuth ? { timeoutMs: readBudgetMs } : undefined,
    );
    void refreshCapabilities(gen);
    if (!capabilities()) void readOpeningCapabilities(gen);
    try {
      await olderSongs.observe(read => loadPublicCommunity(gen, read));
      if (gen === bootGeneration) {
        if (memberGeneration && namedReady()) sessionTask = refreshSession({ timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS });
        setNotOpen(false);
        setOffline(false);
        setIdentityProblem(undefined);
        forgetNotOpen();
      }
    } catch (failure) {
      if (gen === bootGeneration) openingRead?.abort();
      if (gen === bootGeneration && !boot() && failure instanceof CommunityRequestError && failure.code === NOT_OPEN) {
        // Not a fault: one calm page, and the watch below asks again. The
        // opening deadline will have passed by the time it answers.
        firstRead = undefined;
        setNotOpen(true);
      } else if (gen === bootGeneration) {
        const waits = waitsForChain(failure) && !permanentRefusal(failure);
        communityWaitsForChain = waits;
        if (waits) updateChainWaiting(true);
        const capabilitiesAnswered = waits || (stagedCapabilities?.gen === gen && stagedCapabilities.ready);
        setNotOpen(false);
        setOffline(failure instanceof TypeError || (failure instanceof DOMException && failure.name === "TimeoutError"));
        setIdentityProblem(failure instanceof IdentityValidationError ? failure.message : undefined);
        if (failure instanceof IdentityValidationError) {
          stagedCapabilities = null;
          clearScopedState({ clearPublic: true, clearCapabilities: true });
        }
        setError(true);
        if (!boot() && !waits && !(failure instanceof IdentityValidationError))
          recoverOpening(failure, () => gen === bootGeneration && error() && !boot() && !unavailable());
        // An answer that came first waited for the community. Release it, as one
        // that comes after the failure is, or the wallet page loads for ever.
        if (capabilitiesAnswered) setCapabilitiesReady(true);
        setLoadError(
          waits
            ? `${chainWaitWords().title}. ${chainWaitWords().page}`
            : failure instanceof IdentityValidationError || failure instanceof CommunityRequestError
            ? failure.message
            : failure instanceof SyntaxError
              ? "Couldn’t read the community’s response. Try again."
              : failure instanceof TypeError || (failure instanceof DOMException && failure.name === "TimeoutError")
                ? "Check your connection and try again."
                : "",
        );
      }
    } finally {
      if (gen === bootGeneration) setBootPending(false);
      await sessionTask;
      if (gen === bootGeneration) setPublicRefreshing(false);
    }
  }
  let offersRequest = 0, offersReadAt = 0;
  async function loadRewardOffers() {
    const current = ++offersRequest;
    offersReadAt = Date.now();
    const offers = await get<RewardAvailableOffers>("/api/rewards/offers", {
      timeoutMs: 10000,
    }).catch(() => null);
    // A failed read keeps the draws already shown; each ends at its own time.
    if (current === offersRequest && offers) setRewardOffers(offers);
  }
  /** A song page was opened: new draws may have come since the last read. */
  function refreshRewardOffers() {
    if (session() && capabilities()?.rewards && !walletPage && Date.now() - offersReadAt >= 60_000)
      void loadRewardOffers();
  }
  async function run(action: () => Promise<void>, fallback = sessionRetryMessage) {
    if (busy()) return;
    setBusy(true);
    try {
      await action();
    } catch {
      toast.error(fallback);
    } finally {
      setBusy(false);
    }
  }
  async function walletStep<T>(attempt: number, task: Promise<T>): Promise<T> {
    try {
      return await signInGuard.awaitActive(attempt, task);
    } catch (failure) {
      if (
        failure instanceof SignInCancelledByUser ||
        failure instanceof WalletBusyError ||
        !signInGuard.isActive(attempt)
      ) {
        throw failure;
      }
      throw new WalletOpenError(failure);
    }
  }
  /** Keeps a cancellable waiting sheet while reaching the wallet and reading
   * its status, adding browser advice after 8 s without cutting a slow sign-in. */
  async function reachWallet(attempt: number) {
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    setSignInSheet("opening");
    const slowTimer = setTimeout(() => {
      if (signInGuard.isActive(attempt) && signInSheet() === "opening") {
        setSignInSheet("opening-slow");
      }
    }, WALLET_OPEN_SLOW_MS);
    try {
      const mega = await walletStep(attempt, moss());
      const status = await walletStep(
        attempt,
        Promise.resolve().then(() => mega.status()),
      );
      return { mega, status };
    } finally {
      clearTimeout(slowTimer);
    }
  }
  /** Runs an interactive wallet prompt (disconnect, connect, signMessage) with
   * our sheet hidden so MOSS owns pointer events once visible, surfacing
   * "opening-slow" only if the MOSS iframe stays hidden for 8 s in a row. */
  async function walletPrompt<T>(attempt: number, task: () => Promise<T>): Promise<T> {
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    setSignInSheet(null);
    const stopWatch = watchHiddenMossFrame({
      delayMs: WALLET_OPEN_SLOW_MS,
      onHiddenTooLong: () => {
        if (signInGuard.isActive(attempt) && signInSheet() === null) {
          setSignInSheet("opening-slow");
        }
      },
      onVisible: () => {
        if (signInGuard.isActive(attempt) && signInSheet() === "opening-slow") {
          setSignInSheet(null);
        }
      },
    });
    try {
      return await walletStep(attempt, Promise.resolve().then(task));
    } finally {
      stopWatch();
      if (signInGuard.isActive(attempt) && signInSheet() === "opening-slow") {
        setSignInSheet(null);
      }
    }
  }
  /**
   * The wallet remembers one account per site, also the one that paid a prize,
   * and can sign with it unasked. So when it is not the account that signed in
   * here last, or someone signed out, name it first and offer another.
   * Otherwise, and for anyone new here, nothing is asked.
   */
  async function accountForSignIn(
    mega: Awaited<ReturnType<typeof moss>>,
    known: Awaited<ReturnType<Awaited<ReturnType<typeof moss>>["status"]>>,
    attempt: number,
  ) {
    if (known.status !== "connected" || !known.address) return undefined;
    if (!asksWhichAccount(known.address)) return known.address;
    setKnownAccount(known.address);
    setSignInSheet("account");
    const keep = await signInGuard.awaitActive(
      attempt,
      new Promise<boolean>((resolve) => { useKnownAccount = resolve; }),
    );
    setSignInSheet(null);
    if (keep) return known.address;
    const ended = await holdWallet("shared", () =>
      walletPrompt(attempt, () => mega.disconnect()),
    );
    if (ended.status !== "disconnected") throw new SignInCancelledByUser();
    return undefined;
  }
  /** Asks again by itself while the chain has not confirmed; the member may
   * leave meanwhile. `sheet` is what shows while a question is on its way. */
  async function onceChainAnswers<T>(
    attempt: number,
    sheet: SignInSheetState | null,
    ask: () => Promise<T>,
    onWait?: () => void,
  ): Promise<T> {
    for (;;) {
      try {
        return await signInGuard.awaitActive(attempt, ask());
      } catch (failure) {
        if (!signInGuard.isActive(attempt) || !waitsForChain(failure)) throw failure;
      }
      onWait?.();
      setSignInSheet("waiting");
      await signInGuard.awaitActive(attempt, new Promise<void>((resolve) => setTimeout(resolve, CHAIN_WAIT_MS)));
      setSignInSheet(sheet);
    }
  }
  class SignInAccountChangedError extends Error {
    constructor() {
      super("Another account is signed in.");
      this.name = "SignInAccountChangedError";
    }
  }
  const otherAccountSignedIn = () =>
    liveStatusLocale() === "ar"
      ? "تم تسجيل الدخول بحساب آخر."
      : "Another account is signed in.";
  function postSignIn<T>(attempt: number, path: string, body: unknown, csrf?: string) {
    return limitedRequest(
      (signal) => post<T>(path, body, csrf, undefined, undefined, signal),
      SIGN_IN_REQUEST_TIMEOUT_MS,
      signInGuard.signal(attempt),
    );
  }
  // The server may already have changed the cookie when the session read fails.
  // Keep the wallet's answer only for a retry of that sign-in.
  type Verification = {
    address: string;
    waitedForChain: boolean;
    second: boolean;
    mega: MossWalletSdk;
    known?: `0x${string}`;
  };
  let pendingVerification: Verification | undefined;
  class SessionTimeout extends Error {}
  type SongSignIn = { address?: string; switched?: boolean; author?: string };
  function bindSongAccount(song: SongSignIn | undefined, address: string) {
    if (!song) return;
    const selected = address.toLowerCase();
    song.address ??= selected;
    if (song.address !== selected) song.switched = true;
  }
  async function signInOnce(
    mega: Awaited<ReturnType<typeof moss>>,
    attempt: number,
    known?: `0x${string}`,
    second = false,
    song?: SongSignIn,
  ) {
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    const account = await walletPrompt(attempt, () =>
      known ? mega.connect({ address: known }) : mega.connect(),
    );
    if (account?.status === "cancelled") throw new SignInCancelledByUser();
    if (!account?.address) throw new WalletOpenError();
    const connectedAddress = account.address;
    if (publicService && (second || (known && connectedAddress.toLowerCase() !== known.toLowerCase())))
      throw new SignInAccountChangedError();
    bindSongAccount(song, connectedAddress);
    let waitedForChain = false;
    const onWait = () => { waitedForChain = true; };
    // Plain SIWE, or the V4 sign-in: one SIWE text that is both the sign-in
    // and the standing publication permission. Either is signed as text.
    const challenge = await onceChainAnswers(attempt, null, () =>
      postSignIn<{
        id: string;
        message: string;
        kind?: "sign-in-v4";
      }>(attempt, "/api/auth/challenge", { address: account.address }),
      onWait,
    );
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    const confirmPage = async () => {
      const { checkNamedChallenge } = await signInGuard.awaitActive(attempt, import("./named-challenge.ts"));
      const current = await walletStep(attempt, mega.status());
      if (!namedReady() || current.status !== "connected" || !("network" in current) ||
          current.network !== "testnet" || current.address?.toLowerCase() !== connectedAddress.toLowerCase())
        throw new SignInAccountChangedError();
      checkNamedChallenge(challenge, connectedAddress);
    };
    if (publicService) await confirmPage();
    const signed = await walletPrompt(attempt, () =>
      mega.signMessage(challenge.message),
    );
    if (signed.status === "cancelled") throw new SignInCancelledByUser();
    if (signed.status !== "success" || !signed.signature)
      throw new WalletOpenError();
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    if (publicService) await confirmPage();
    setSignInSheet("working");
    await onceChainAnswers(attempt, "working", () =>
      postSignIn(attempt, "/api/auth/verify", {
        id: challenge.id,
        signature: signed.signature,
      }), onWait);
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    pendingVerification = { address: account.address, waitedForChain, mega, known, second };
    return checkVerification(attempt, pendingVerification);
  }
  async function checkVerification(attempt: number, verification: Verification) {
    // Only the session here: the page (and any Study link) opens once, after
    // the permission below is settled.
    const minAppliedRead = sessionRead + 1;
    const chainWaitingAtRead = chainWaiting();
    const chainRecoveriesAtRead = chainRecoveries;
    const expired = await signInGuard.awaitActive(
      attempt,
      refreshSession({
        keep: false,
        timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS,
        retryOnTimeout: true,
        signal: signInGuard.signal(attempt),
      }),
    );
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    if (expired) throw new SessionTimeout();
    const current = session();
    if (!current) {
      if (sessionStatus() === "ready") pendingVerification = undefined;
      throw new Error("Couldn’t sign in. Try again.");
    }
    if (current.mossAddress.toLowerCase() !== verification.address.toLowerCase())
      throw new SignInAccountChangedError();
    return { ...verification, minAppliedRead, chainWaitingAtRead, chainRecoveriesAtRead };
  }
  function openPendingSignInLearning() {
    const target = pendingSignInLearning;
    pendingSignInLearning = undefined;
    const tap = learningLookup, verified = session();
    const open = () => {
      if (tap === learningLookup && session() === verified && target?.from === location.href)
        resumeLearning(target.href);
    };
    if (whenSelected) whenSelected(open);
    else open();
  }
  function startFreshSignIn() {
    return run(async () => {
      clearPendingLearning();
      await signIn();
    });
  }
  async function signInForSong() {
    const song: SongSignIn = {};
    if (busy()) return;
    clearPendingLearning();
    // Keep this tap through the sheet's own retry only. Release the busy
    // state between attempts so dismissal and other routes still work.
    do {
      songRetry = undefined;
      await run(() => signIn(song));
      flush();
      if (song.author || !["failed", "busy", "open-failed"].includes(signInSheet() ?? "")) break;
    } while (await new Promise<boolean>(resolve => { songRetry = resolve; }));
    songRetry = undefined;
    return song.author;
  }
  async function signIn(song?: SongSignIn) {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
    ) {
      signInReturnFocus = document.activeElement;
    }
    if (!signInAvailable()) {
      // A session still loading is not a sign-in failure.
      if (boot() && !sessionReady()) return;
      pendingSignInLearning = undefined;
      setSignInSheet("unavailable");
      return;
    }
    const attempt = signInGuard.start();
    if (signInSheet() !== "failed") pendingVerification = undefined;
    sessionRead++;
    discardMemberReads();
    invalidateDance();
    composerRuntime.invalidate();
    toast.clear();
    setSettling(true);
    membership.sync();
    try {
      await settleSignIn(attempt, song);
      pendingVerification = undefined;
    } catch (failure) {
      if (failure instanceof SignInCancelledByUser || !signInGuard.isActive(attempt)) {
        pendingSignInLearning = undefined;
        return;
      }
      if (failure instanceof SignInAccountChangedError) {
        pendingVerification = undefined;
        joinIntent++;
        pendingSignInLearning = undefined;
        if (learningRoute()) closeStudy();
        signInGuard.cancel();
        setSettling(false);
        membership.sync();
        setSignInSheet(null);
        toast.error(otherAccountSignedIn());
        return;
      }
      signInGuard.cancel();
      setSettling(false);
      membership.sync();
      setSignInSheet(
        failure instanceof WalletBusyError
          ? failure.here ? "held" : "busy"
          : failure instanceof WalletOpenError
            ? "open-failed"
            : "failed",
      );
      return;
    } finally {
      if (signInGuard.isActive(attempt)) {
        setSettling(false);
        membership.sync();
      }
    }
    const settled = session();
    if (song && !song.switched && signInGuard.isActive(attempt) && settled &&
        song.address === settled.mossAddress.toLowerCase()) song.author = settled.authorId;
    if (signInGuard.isActive(attempt) && pendingSignInLearning) {
      // Navigation reads the committed settling state.
      flush();
      openPendingSignInLearning();
    }
  }
  async function startOrResume(attempt: number, song?: SongSignIn) {
    if (signInSheet() !== "failed" && (pendingVerification || sessionStatus() === "unavailable"))
      setSignInSheet("working");
    if (pendingVerification) {
      return checkVerification(attempt, pendingVerification);
    }
    if (sessionStatus() === "unavailable") {
      await signInGuard.awaitActive(attempt, refreshSession({
        timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS,
        signal: signInGuard.signal(attempt),
      }));
      if (sessionStatus() !== "ready") throw new Error(sessionRetryMessage);
      const existing = session();
      if (existing) {
        rememberSession(existing.mossAddress);
        setSignInSheet(null);
        return;
      }
    }
    const { mega, status } = await reachWallet(attempt);
    const known = await accountForSignIn(mega, status, attempt);
    // Continue accepts this address even if opening the wallet then fails.
    if (known) bindSongAccount(song, known);
    return holdWallet("shared", () => signInOnce(mega, attempt, known, false, song));
  }
  async function settleSignIn(attempt: number, song?: SongSignIn) {
    const firstAttempt = await startOrResume(attempt, song);
    if (!firstAttempt) return;
    setSignInSheet("working");
    // Results are always public. A session still reads "off" when an old
    // withdrawal is on record, or when a slow check meant this sign-in was not
    // yet recorded as the publication permission. Either way, clear any old
    // withdrawal and sign the same text once more. If that check is still
    // unavailable, stay signed in; signing in again later completes it.
    const current = session();
    let declined = false;
    let secondAttempt = firstAttempt.second;
    if (!publicService && !secondAttempt && current?.publicResults === "off") {
      secondAttempt = true;
      const cleared = await signInGuard.awaitActive(
        attempt,
        postSignIn(attempt, "/api/learning/public-results/on", {}, current.csrf).then(
          () => true,
          () => false,
        ),
      );
      // Declining this second prompt leaves the first sign-in in place, and
      // the page still opens below, without reopening "working". An attempt
      // that was itself cancelled or superseded unwinds instead.
      if (cleared) {
        setSignInSheet(null);
        try {
          await holdWallet("shared", () =>
            signInOnce(firstAttempt.mega, attempt, firstAttempt.known, true, song),
          );
        } catch (error) {
          if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
          if (error instanceof SignInAccountChangedError || error instanceof SessionTimeout) throw error;
          declined = error instanceof SignInCancelledByUser;
        }
      }
    }
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    const signedAddress = pendingVerification?.address ?? firstAttempt.address;
    const verified = session();
    const shownBoot = boot();
    const shownFeed = feed();
    const canSkipRefresh =
      !secondAttempt &&
      !firstAttempt.waitedForChain &&
      appliedRead >= firstAttempt.minAppliedRead &&
      appliedRead === sessionRead &&
      verified !== null &&
      verified.publicResults !== "off" &&
      verified.publicResults !== "pending" &&
      verified.mossAddress.toLowerCase() === signedAddress.toLowerCase() &&
      shownBoot !== null &&
      verified.communityId === shownBoot.communityId &&
      shownFeed !== null &&
      shownFeed.communityId === shownBoot.communityId &&
      committedGen === bootGeneration &&
      bootGeneration > 0 &&
      !bootPending() &&
      !publicRefreshing() &&
      !opening() &&
      !notOpen() &&
      !error() &&
      !firstAttempt.chainWaitingAtRead &&
      firstAttempt.chainRecoveriesAtRead === chainRecoveries &&
      !chainWaiting() &&
      !accountInDoubt() &&
      sessionStatus() === "ready";
    if (canSkipRefresh) {
      videos.discard();
      if (capabilitiesReady() && !capabilities()) {
        setCapabilitiesReady(false);
        void refreshCapabilities(bootGeneration);
      }
    } else {
      if (!declined) setSignInSheet("working");
      await signInGuard.awaitActive(attempt, refresh());
    }
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    const settled = session();
    if (!settled) {
      throw new Error("Couldn’t sign in. Try again.");
    }
    if (settled.mossAddress.toLowerCase() !== signedAddress.toLowerCase()) {
      throw new SignInAccountChangedError();
    }
    rememberSignIn(signedAddress);
    setSignInSheet(null);
    toast.success("Signed in");
  }
  // Owner-only publishing has no creator connection step. Preserved creator
  // connection routes stay on the server for the deferred integration.

  // Home and these sign-in prompts wait for the community to be verified.
  const timedStartup = !walletPage && !opening() && initialDance.kind === "none" &&
    location.pathname === "/" && (view() === "home" || view() === "publish" || view() === "notifications");
  // Home's list and its code are asked for beside the settings, not after
  // them. Nothing of the list is shown until the settings say it may be.
  const openingHome = timedStartup && view() === "home";
  if (openingHome) void import("../media/home-feed.tsx").catch(() => undefined);
  videos.preload(openingHome);
  // Home shows nothing until the settings and the community are in, so these
  // leave now too, not once the page is built. The first refresh awaits them
  // and reports a failure; the wallet page does not wait for them.
  if (!walletPage) {
    earlyPublic = readPublic();
    earlyPublic.catch(() => undefined);
  }
  // An address that names a practice, a dance or the wallet needs that page's
  // code, whatever the server answers.
  const early = (load: () => Promise<unknown>) => void load().catch(() => undefined);
  if (walletPage) {
    early(loadWalletPage);
    if (location.pathname === "/wallet")
      void loadWalletPage().then((mod) => mod.loadRewardWallet()).catch(() => undefined);
  } else if (initialDance.kind === "dance") {
    early(dancePages);
    early(practiceOpening);
  } else if (opening()) {
    early(learningPages);
    early(practiceOpening);
  }
  else if (location.pathname === "/") {
    if (
      ((!publicService || memberGeneration) && publicProfileAuthor(fragment())) ||
      view() === "account" ||
      view() === "settings"
    )
      early(loadProfilePages);
    else if (view() === "community" || view() === "publish")
      early(loadCommunityPage);
    else if (view() === "songs") early(loadSongsPage);
    else if (view() === "song") early(loadSongPage);
    else if (view() === "notifications") early(loadNotificationsPage);
  }
  // A shared link mounts this flow on the first chat tap. An existing session
  // can write as soon as it answers. Only a new sign-in needs the community.
  async function checkChatSession() {
    setSignInSheet(null);
    const checking = refresh(), generation = bootGeneration;
    await checking;
    // Leaving the page or a replacement refresh retires the original tap.
    if (generation !== bootGeneration || session()) return;
    if (!signInAvailable() || sessionStatus() !== "ready") {
      setSignInSheet("failed");
      return;
    }
    await signIn();
  }
  const needsChatSetup = () => !!props.onChatAuth && !signInAvailable();
  const chatAuth: ChatAuth = {
    csrf: () => session()?.csrf ?? "",
    signingIn: () => settling() || (!!props.onChatAuth && !session() && publicRefreshing()),
    signIn: () => void (needsChatSetup() ? run(checkChatSession) : startFreshSignIn()),
  };
  // Ordinary page startup does not hold the user-action busy flag.
  queueMicrotask(() => {
    if (!props.onChatAuth) return void refresh();
    props.onChatAuth(chatAuth);
    void run(checkChatSession);
  });
  createEffect(
    () => notOpen(),
    (closed) => {
      if (!closed) return;
      setNotOpenSlow(false);
      return watchForOpening({
        isOpen: () => get("/.well-known/pirate-client.json", { timeoutMs: 10_000 }).then(() => true, () => false),
        opened: () => refresh(),
        slow: () => setNotOpenSlow(true),
      });
    },
  );
  const viewer = () => (settling() ? null : session());
  const gateRoute = (): PageRoute => {
    if (walletPage) return "wallet";
    if (publicProfileAuthor(fragment())) return "author";
    if (/^#\/live-(?:invite|payment)\//.test(fragment())) return "order";
    switch (view()) {
      case "home": return "home";
      case "community": return "community";
      case "song": return "song";
      case "songs": return "songs";
      case "account": return "profile";
      case "settings": return "settings";
      case "notifications": return "notifications";
      case "publish": return "post";
      default: return "other";
    }
  };
  const gate = createMemo(() =>
    pageGate({
      notOpen: notOpen(),
      community: boot() ? "ready" : error() ? "failed" : "loading",
      route: gateRoute(),
      // Unlike an ordinary wallet, a named wallet needs the community
      // before it can even check the session. Let its retry action appear.
      session: memberGeneration && !boot() && error() ? "unavailable"
        : settling() && gateRoute() === "order" ? "pending" : sessionStatus(),
      signedIn: !!viewer(),
    }));
  const showsPage = () => gate().kind === "page";
  const feedRefreshTimer = setInterval(() => {
    if (props.onChatAuth || walletPage || !boot() || !feed()) return;
    if (
      practiceOpen() || document.visibilityState === "hidden" ||
      !["home", "community", "songs"].includes(view())
    ) {
      feedLeft = true;
      liveDueAt = liveMissingUntil;
      return;
    }
    // A packed page learns of the first broadcast with the ordinary feed.
    // Poll only while one is live, so Home has no extra opening requests.
    if ((!publicService || (namedReady() && feed()?.livePosts?.some(post => post.state === "live"))) &&
        !liveReadOpen && performance.now() >= liveDueAt) void readLive();
    if (
      feedReadsOpen > 0 ||
      (!feedLeft && (bootPending() || performance.now() < feedDueAt))
    ) return;
    feedLeft = false;
    void olderSongs.observe(async read => {
      const posts = await readFeed();
      if (
        posts.schema === "pirate.community-feed/1" &&
        posts.communityId === boot()?.communityId &&
        isValidFeedPosts(posts.posts)
      )
        showFeed(read, posts);
    }).catch(() => setFeedMisses((count) => count + 1));
  }, 1_000);
  onCleanup(() => clearInterval(feedRefreshTimer));
  const profileIntegration = createCommunityProfileIntegration({
    communityId: () => boot()?.communityId ?? "",
    identity: () =>
      !settling() && session()
        ? {
            authorId: session()!.authorId,
            csrf: session()!.csrf,
            scopeKey: session()!.csrf,
          }
        : null,
    ready: () => !walletPage && !!boot() && !settling(),
    skipAnonymousOwnerRead: true,
  });
  const historySession = () => {
    const current = settling() ? null : session(),
      config = boot();
    return current && config
      ? {
          communityId: config.communityId,
          wallet: current.mossAddress,
          authorId: current.authorId,
          csrf: current.csrf,
        }
      : null;
  };
  // One application Solid owner for lazily loaded controllers.
  const appOwner = getOwner();
  const [savedLearningHistory, setSavedLearningHistory] =
    createSignal<SavedLearningHistory | null>(null, { ownedWrite: true });
  let savedLearningHistoryFactory: CreateSavedLearningHistory | null = null;
  function ensureSavedLearningHistory() {
    const existing = savedLearningHistory();
    if (existing) return existing;
    if (!savedLearningHistoryFactory || !appOwner) return null;
    const create = savedLearningHistoryFactory;
    const created = runWithOwner(appOwner, () =>
      create(
        historySession,
        () => {
          const auth = historySession(),
            state = profileIntegration.state().view;
          return auth &&
            state.kind === "ready" &&
            state.owner.communityId === auth.communityId &&
            state.owner.profile.authorId === auth.authorId
            ? { ...auth, accountId: state.owner.accountId }
            : null;
        },
        () => {
          const auth = historySession(),
            state = profileIntegration.state().view;
          return auth
            ? {
                ...auth,
                generation: historyGeneration(),
                accountId:
                  state.kind === "ready" &&
                  state.owner.communityId === auth.communityId &&
                  state.owner.profile.authorId === auth.authorId
                    ? state.owner.accountId
                    : null,
              }
            : null;
        },
      ),
    );
    setSavedLearningHistory(created);
    return created;
  }
  const canPublishSong = () => {
    const config = boot(),
      caps = capabilities(),
      current = settling() ? null : session();
    return Boolean(
      config &&
        caps &&
        caps.upload === true &&
        caps.publication === true &&
        current?.publisher === true,
    );
  };
  const canOpenComposer = () =>
    canPublishSong() ||
    Boolean(
      boot() &&
        !settling() &&
        session() &&
        videoPublishing(),
    );
  type HostSession = CommunitySessionView & { livePaid?: true };
  // The broadcast is mounted here, never inside the composer, so nothing the
  // composer refuses or reloads can stop the camera. A host who can also post
  // chooses it from New post; one who cannot gets it straight away. Once up,
  // only closing it, leaving the page or a changed session takes it down.
  const [liveChosen, setLiveChosen] = createSignal(false);
  /** What the host typed for a live, while they look at another kind of post.
   * It belongs to their session: a replaced one starts empty. */
  const [liveTitle, setLiveTitle] = createSignal<{ csrf: string; text: string }>();
  createEffect(
    () => view() === "publish",
    (publishing) => {
      if (publishing) return;
      setLiveChosen(false);
      setLiveTitle(undefined);
    },
  );
  const broadcast = createMemo<{ host: HostSession; chosen: boolean } | null>((prior) => {
    const next: HostSession | null = session(),
      chosen = liveChosen();
    if (!next?.liveHost || settling() || view() !== "publish" || (prior?.chosen && !chosen)) return null;
    // Only the community and what it lets members post, both read, can say that
    // this host cannot post. A read that failed says nothing about that.
    if (!prior && !chosen && (!boot() || !capabilities() || canOpenComposer())) return null;
    // An unchanged read must not interrupt the camera. Changed authority must
    // dispose the old checkout, including its wallet listeners and pending reads.
    const host = prior?.host;
    return host && host.csrf === next.csrf && host.authorId === next.authorId &&
      host.mossAddress === next.mossAddress && host.livePaid === next.livePaid
      ? prior
      : { host: next, chosen: prior?.chosen ?? chosen };
  });
  const broadcastHost = () => broadcast()?.host ?? null;
  /** The host's own broadcast is still on, wherever it was started. */
  const [ownLive, setOwnLive] = createSignal(false);
  createEffect(
    () => {
      const host = !settling() && (view() === "home" || view() === "community") ? session() : null;
      if (!host?.liveHost) return "";
      // One that begins on another device shows in the feed, so it is read again.
      return host.authorId + (feed()?.livePosts ?? [])
        .filter((post) => post.state === "live" && post.authorId === host.authorId)
        .map((post) => post.postId).join();
    },
    (watched) => {
      if (!watched) {
        setOwnLive(false);
        return;
      }
      const stop = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        let again = true;
        try {
          const response = await memberFetch("/api/live/active", {
            credentials: "same-origin", cache: "no-store",
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4_000)]),
          });
          if (response.ok || [401, 403, 404].includes(response.status)) {
            again = response.ok && Boolean(((await response.json()) as { active?: unknown }).active);
            if (!stop.signal.aborted) setOwnLive(again);
          }
        } catch {
          // What is on show stays until a read is answered.
        }
        if (again && !stop.signal.aborted) timer = setTimeout(() => void read(), 5_000);
      };
      void read();
      return () => {
        stop.abort();
        clearTimeout(timer);
      };
    },
  );
  const resumeOwnLive = () => {
    navigateInApp("/#/publish");
    setLiveChosen(true);
  };
  const closeBroadcast = () => {
    setLiveTitle(undefined);
    // Back to New post for a host who came from it and can still post there.
    if (broadcast()?.chosen && canOpenComposer()) setLiveChosen(false);
    else navigateInApp("/#/community");
  };
  /** The kinds of post above the title of a live, for a host who can post others. */
  const liveKinds: PostKinds = {
    available: () =>
      broadcast()?.chosen && canOpenComposer()
        ? [
            ...(canPublishSong() ? (["song"] as const) : []),
            ...(videoPublishing() ? (["video"] as const) : []),
            "live",
          ]
        : [],
    choose: (kind) => {
      setComposerInitialVideo(kind === "video" ? {} : undefined);
      setLiveChosen(false);
      // The row is drawn again with the chosen form; the keyboard stays on it.
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`[data-post-kind="${kind}"]`)?.focus());
    },
    overStatus: () => false,
  };
  let composerScope = "",
    composerGeneration = "";
  const composerContext = (): CommunityHostContext | null => {
    const config = boot(),
      current = settling() ? null : session();
    const accountId = profileIntegration.ownerAccountId();
    const caps = capabilities(),
      songs = feed();
    const allowed =
      (Boolean(current?.publisher) &&
        caps?.upload === true &&
        caps?.publication === true) ||
      videoPublishing();
    if (!config || !current || current.blocked === true || isAccountRestricted() || !accountId || !caps || !songs || !allowed) {
      composerScope = "";
      return null;
    }
    const scope = JSON.stringify([
      config.communityId,
      accountId,
      current.authorId,
      current.csrf,
    ]);
    if (scope !== composerScope) {
      composerScope = scope;
      composerGeneration = crypto.randomUUID();
    }
    return {
      community: {
        id: config.communityId,
        name: name(),
        origin: config.canonicalOrigin,
      },
      language: config.defaultLanguage,
      session: current,
      owner: {
        accountId,
        authorId: current.authorId,
        communityId: config.communityId,
        generation: composerGeneration,
      },
      capabilities: caps,
      feed: songs,
      olderSongs: loadOlderSongs,
    };
  };
  const composerBootstrapFailed = () =>
    !bootPending() && error() && (!boot() || !feed());
  const composerUnavailable = (): ComposerUnavailableState | null => {
    if (composerBootstrapFailed()) {
      return {
        tone: "retryable",
        title: "Couldn’t load the community",
        description: loadError() ?? "",
        actionLabel: "Try again",
        actionDisabled: publicRefreshing() || bootPending(),
        onAction: () => {
          setLoadError(null);
          void refresh();
        },
      };
    }
    if (chainWaiting() && boot() && session() && !canOpenComposer())
      return { tone: "calm", title: chainWaitWords().title, description: chainWaitWords().posting };
    if (!bootPending() && sessionReady() && capabilitiesReady() && boot() && session() && (session()?.blocked === true || isAccountRestricted()))
      return { tone: "calm", title: accountRestrictedSentence(), description: "" };
    if (
      !bootPending() &&
      sessionReady() &&
      capabilitiesReady() &&
      boot() &&
      session() &&
      !canOpenComposer()
    ) {
      return {
        tone: capabilities() ? "blocked" : "retryable",
        title: capabilities() ? "Not available here" : "Couldn’t load posting permissions",
        description:
          capabilities()?.upload === true && capabilities()?.publication === true
            ? "Sign in with the owner’s wallet to post songs."
            : "",
        actionLabel: "Try again",
        actionDisabled: publicRefreshing() || bootPending(),
        onAction: () => void refresh(),
      };
    }
    if (
      !bootPending() &&
      sessionReady() &&
      capabilitiesReady() &&
      boot() &&
      session() &&
      canOpenComposer()
    ) {
      const profileView = profileIntegration.state().view;
      if (profileView.kind === "unavailable") {
        return {
          tone: "retryable",
          title: "Couldn’t load your profile",
          description: "",
          actionLabel: "Try again",
          actionDisabled: false,
          onAction: () => {
            void profileIntegration.controller()?.load();
          },
        };
      }
      if (profileView.kind === "anonymous") {
        return {
          tone: "calm",
          title: "You were signed out",
          description: "",
          actionLabel: capabilities()?.signIn === true ? "Sign in" : undefined,
          actionDisabled: busy() || settling(),
          onAction:
            capabilities()?.signIn === true
              ? () => void startFreshSignIn()
              : undefined,
        };
      }
    }
    return null;
  };
  type ComposerFeatureModule = typeof import("./composer-feature.tsx");
  const [composerModule, setComposerModule] =
    createSignal<ComposerFeatureModule | null>(null);
  const [composerScopeInstance, setComposerScopeInstance] = createSignal<
    import("./composer-feature.tsx").CommunityComposerScope | null
  >(null);
  const [composerLoadFailed, setComposerLoadFailed] = createSignal(false);
  let composerLoadStarted = false;
  let composerDisposed = false;
  onCleanup(() => {
    composerDisposed = true;
  });
  function ensureComposerLoaded() {
    if (composerLoadStarted || composerDisposed) return;
    composerLoadStarted = true;
    setComposerLoadFailed(false);
    void import("./composer-feature.tsx").then(
      (mod) => {
        if (composerDisposed || !appOwner) return;
        const scope = runWithOwner(appOwner, () =>
          mod.createCommunityComposerScope({
            current: composerContext,
            loading: () =>
              settling() ||
              bootPending() ||
              (!error() && !sessionReady()) ||
              (!error() && !capabilitiesReady()) ||
              (!error() &&
                session() !== null &&
                Boolean(boot()) &&
                !(session()?.blocked === true || isAccountRestricted()) &&
                (profileIntegration.state().view.kind === "loading" || (profileIntegration.state().view.kind === "unavailable" && isCheckingAccountRestricted()))),
            refreshFeed: async () => {
              const owner = scope.runtime();
              if (!owner) return;
              // Never joins a poll: one that is open may predate the post.
              await olderSongs.observe(async read => {
                const posts = await readFeed();
                if (!owner.active()) return;
                if (
                  posts.schema !== "pirate.community-feed/1" ||
                  posts.communityId !== owner.owner.communityId ||
                  !isValidFeedPosts(posts.posts)
                )
                  throw new Error("The published feed changed community.");
                showFeed(read, posts);
              });
            },
            videos: {
              listed: (id) => publicVideos()?.some((video) => video.id === id) === true,
              refresh: () => setCommunityVideosVersion((value) => value + 1),
            },
          }),
        );
        setComposerModule(() => mod);
        setComposerScopeInstance(() => scope);
      },
      () => {
        if (composerDisposed) return;
        // Opening Post again asks again.
        composerLoadStarted = false;
        setComposerLoadFailed(true);
      },
    );
  }
  const composerReady = createMemo(() => {
    const mod = composerModule(),
      scope = composerScopeInstance();
    return mod && scope ? { mod, scope } : null;
  });
  const composerRuntime = {
    invalidate: () => composerScopeInstance()?.invalidate(),
    viewClosed: () => composerScopeInstance()?.viewClosed(),
    count: () => composerScopeInstance()?.count() ?? 0,
  };
  const [homeShown, setHomeShown] = createSignal(false, { ownedWrite: true });
  // Ahead of its use the code is only fetched, and run once it is all here. A
  // browser may keep a failed import() until the page is loaded again, so a
  // download lost in the background must not be one.
  const prefetchComposer = createPrefetchStep("composer", async () => ensureComposerLoaded());
  const loadComposerAhead = () =>
    void prefetchComposer().then(ensureComposerLoaded, () => undefined);
  // It is large. Whoever opens it gets it at once. A member who may post gets
  // it ahead of that, once Home's first video shows and the page is idle, or
  // after 15 seconds if it never shows. A visitor never does.
  createEffect(
    () => {
      if (view() === "publish") return "now";
      if (walletPage || practiceOpen()) return "no";
      const mayPost = session() && (session()?.publisher || videoPublishing());
      const waiting =
        view() === "home" && boot()?.publicVideo === true && !homeShown();
      if (!boot() || !mayPost) return "no";
      return waiting ? "wait" : "idle";
    },
    (when) => {
      if (when === "now") ensureComposerLoaded();
      if (when === "wait") {
        const enough = setTimeout(() => setHomeShown(true), 15_000);
        return () => clearTimeout(enough);
      }
      if (when !== "idle") return;
      if (typeof requestIdleCallback === "function") {
        const idle = requestIdleCallback(loadComposerAhead);
        return () => cancelIdleCallback(idle);
      }
      const later = setTimeout(loadComposerAhead, 1_000);
      return () => clearTimeout(later);
    },
  );
  // Start the editor alongside pending-song recovery on direct Publish visits.
  // The route boundary owns retries for a failed import.
  createEffect(
    () => view() === "publish" && canOpenComposer(),
    (open) => {
      if (open) void LazyComposerHost.preload().catch(() => {});
    },
  );
  const [homeMoved, setHomeMoved] = createSignal(false, { ownedWrite: true });
  let pagesPrefetched = false;
  let prefetchDisposed = false;
  onCleanup(() => {
    prefetchDisposed = true;
  });
  const prefetchSignIn = createPrefetchStep("signin", loadSignInSheet);
  const prefetchCommunity = createPrefetchStep("community", loadCommunityPage);
  const prefetchSongs = createPrefetchStep("songs", loadSongsPage);
  const prefetchProfile = createPrefetchStep("profile", loadProfilePages);
  // Once Home's first video moves, or after 3 seconds of quiet, fetch the main
  // off-Home tabs one after another while the tab is visible and online.
  createEffect(
    () => {
      if (pagesPrefetched || walletPage || practiceOpen() || notOpen() || !boot())
        return "no";
      if (view() === "home" && videoHome() && homeMoved()) return "now";
      return "quiet";
    },
    (when) => {
      if (when === "no") return;
      const start = () => {
        if (prefetchDisposed || pagesPrefetched || !mayPrefetchPages()) return;
        pagesPrefetched = true;
        void prefetchPagesSequentially(
          [
            ...(!session() ? [prefetchSignIn] : []),
            prefetchCommunity,
            prefetchSongs,
            prefetchProfile,
          ],
          () => !prefetchDisposed && !walletPage && !practiceOpen(),
        );
      };
      if (when === "now") {
        start();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(start, 3_000);
      };
      const quietEvents = ["pointerdown", "keydown"] as const;
      for (const kind of quietEvents)
        window.addEventListener(kind, arm, { passive: true });
      arm();
      return () => {
        clearTimeout(timer);
        for (const kind of quietEvents)
          window.removeEventListener(kind, arm);
      };
    },
  );
  const closeComposer = () => {
    setComposerInitialVideo(undefined);
    navigateInApp("/#/community");
  };
  const [memberState, setMemberState] = createSignal<MembershipState>({
    ownerKey: null, join: null, joining: false, joinUncertain: false, error: null,
  }, { ownedWrite: true });
  let joinIntent = 0;
  // Most sites have no Join, so a read that failed does not offer it. Sign in stays.
  const membershipSupported = () =>
    Boolean(boot() && capabilitiesReady() && capabilities() && capabilities()!.membership !== false);
  const memberIdentity = () => {
    const config = boot(), current = settling() ? null : session();
    return membershipSupported() && !walletPage && config && current ? {
      key: JSON.stringify([config.communityId, current.authorId, current.csrf, current.mossAddress]),
      csrf: current.csrf, wallet: current.mossAddress,
    } : null;
  };
  const membership = createCommunityMembership({
    owner: memberIdentity,
    fetch: (input, init) => fetch(input, init),
    newKey: () => crypto.randomUUID(),
    changed: setMemberState,
    authLost: () => {
      joinIntent++; sessionRead++;
      invalidateDance(); composerRuntime.invalidate(); actionOwner.clear();
      profileIntegration.controller()?.clear(); handleRuntime?.resetDisplayNameSync(); savedLearningHistory()?.karaoke.clear();
      setHistoryGeneration(value => value + 1);
      setSession(null); sessionLost();
    },
  });
  const memberView = () => {
    const current = memberState(), owner = memberIdentity();
    return current.ownerKey === owner?.key ? current : {
      ownerKey: owner?.key ?? null, join: null, joining: false, joinUncertain: false, error: null,
    };
  };
  async function joinCommunity() {
    if (!membershipSupported() || walletPage || busy() || settling() || practiceOpen() || !boot()) return;
    const community = boot()!.communityId, intent = ++joinIntent;
    if (!session()) {
      if (!signInPossible()) return;
      await startFreshSignIn();
    }
    if (intent !== joinIntent || boot()?.communityId !== community || !session()) return;
    membership.sync();
    await membership.join();
  }
  const shellMembership = () => {
    // Without a way to sign in there is no Join to press.
    if (!membershipSupported() || (!session() && !signInPossible())) return undefined;
    const current = memberView(), joined = acceptedJoin(current);
    const blocked = current.join?.state === "blocked" ? current.join : undefined;
    return {
      joined,
      checking: current.joining || settling(),
      unknown: !joined && (current.joinUncertain || (!!session() && !current.join)),
      blocked: false,
      label: blocked || current.joinUncertain ? "Check membership" : "Join",
      notice: current.error ?? blocked?.correction,
      join: () => {
        if (session() && (blocked || current.joinUncertain || !current.join))
          void membership.loadJoin();
        else void joinCommunity();
      },
    };
  };
  createEffect(
    () => memberIdentity()?.key ?? null,
    () => { membership.sync(); if (memberIdentity()) void membership.loadJoin(); },
  );
  onCleanup(() => { joinIntent++; membership.dispose(); });

  // The .pirate handle step. It stays off until GET /api/pirate-names/mine
  // answers for this account, so nothing changes before that route exists.
  const handleOwner = () => {
    const config = boot(), current = settling() ? null : session();
    return !publicService && !walletPage && config && current
      ? JSON.stringify([config.communityId, current.authorId]) : null;
  };
  const [handleState, setHandleState] = createSignal<HandleStepState>(
    EMPTY_HANDLE_STATE, { ownedWrite: true });
  // Posting or going live (the composer), Study, Karaoke and a Dance take are
  // public. Entering one without a handle opens the sheet with no close.
  const publicFlow = () => {
    const dance = dancing();
    return view() === "publish" || studying() !== null || singing() !== null ||
      (dance.kind === "dance" && (dance.route.kind === "song" || dance.route.kind === "post"));
  };
  const [authorProfileRefresh, setAuthorProfileRefresh] = createSignal(0);
  let handleRuntime: HandleRuntime | null = null;
  let handleRuntimeLoading = false;
  let handleRuntimeDisposed = false;
  createEffect(
    () => handleOwner(),
    (owner) => {
      if (handleRuntime) {
        handleRuntime.sync();
        return;
      }
      if (!owner || handleRuntimeLoading) return;
      handleRuntimeLoading = true;
      void loadHandleRuntime().then(
        ({ createHandleRuntime }) => {
          handleRuntimeLoading = false;
          if (handleRuntimeDisposed || handleRuntime || !appOwner) return;
          handleRuntime = runWithOwner(appOwner, () =>
            createHandleRuntime({
              owner: handleOwner,
              csrf: () => session()?.csrf ?? null,
              changed: setHandleState,
              state: handleState,
              publicFlow,
              onDisplayNameSynced: () => setAuthorProfileRefresh((value) => value + 1),
              displayNameInput: () => ({
                communityId: boot()?.communityId ?? "",
                identity:
                  !settling() && session()
                    ? {
                        authorId: session()!.authorId,
                        csrf: session()!.csrf,
                        scopeKey: session()!.csrf,
                      }
                    : null,
                handleOwner: handleOwner(),
                handle: handleState(),
                profile: profileIntegration.state(),
              }),
              controller: () => profileIntegration.controller(),
            }),
          );
          handleRuntime.sync();
        },
        () => {
          handleRuntimeLoading = false;
        },
      );
    },
  );
  onCleanup(() => {
    handleRuntimeDisposed = true;
    handleRuntime?.dispose();
  });

  const profileSignIn = async () => {
    await startFreshSignIn();
    if (!session()) throw new Error("Sign in was not completed.");
    await profileIntegration.controller()?.load();
  };
  function signOut(csrf: string, everywhere = false) {
    if (everywhere) {
      return !publicService
        ? post("/api/logout-all", {}, csrf)
        : limitedRequest(signal => post("/api/logout-all", {}, csrf, undefined, undefined, signal));
    }
    // The reply can be lost even when the service signed out.
    pendingVerification = undefined;
    forgetSignIn();
    discardMemberReads();
    if (!publicService) return post("/api/logout", {}, csrf);
    setSession(null);
    return limitedRequest(signal => post("/api/logout", {}, csrf, undefined, undefined, signal));
  }
  const profileLogout = async (everywhere = false) => {
    const current = session();
    if (!current || busy() || settling())
      throw new Error("Sign out is unavailable.");
    const clearSignedOutState = () => {
      pendingVerification = undefined;
      forgetSignIn();
      discardMemberReads();
      clearPendingLearning();
      sessionRead++;
      invalidateDance();
      composerRuntime.invalidate();
      joinIntent++; membership.clear();
      profileIntegration.controller()?.clear();
      handleRuntime?.resetDisplayNameSync();
      savedLearningHistory()?.karaoke.clear();
    };
    setBusy(true);
    if (!everywhere) clearSignedOutState();
    let confirmed = !everywhere;
    try {
      toast.clear();
      await signOut(current.csrf, everywhere);
      if (everywhere) {
        clearSignedOutState();
        confirmed = true;
      }
      setSession(null);
      setSessionEnded(false);
      actionOwner.clear();
      toast.info("Signed out.");
    } finally {
      setBusy(false);
      // The private owner controller resolves a lost response on its next read;
      // no account/wallet is inferred from the transport outcome.
      if (confirmed) await profileIntegration.controller()?.load({ notifyUnauthorized: false });
    }
  };
  // The first answer about the session is no older than the page. Asking again
  // before it is there would only make the page wait for the second one.
  if (publicService) {
    createEffect(session, current => {
      if (!current || current.expiresInMs === undefined) return;
      return keepNamedSession(current.expiresInMs,
        () => refreshSession({ timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS }),
        () => {
          if (session() !== current) return;
          forgetNamedSession();
          sessionRead++;
          setSession(null);
          sessionLost();
        });
    });
    const resume = (event: PageTransitionEvent) => {
      if (event.persisted && namedReady()) {
        resumeNamedSession();
        void refreshSession({ timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS });
      }
    };
    window.addEventListener("pageshow", resume);
    onCleanup(() => window.removeEventListener("pageshow", resume));
  }
  const recheckDanceSession = () => {
    if (!walletPage && dancing().kind !== "none" && boot() && sessionReady() && !busy() &&
      !settling() && document.visibilityState !== "hidden") void refreshSession();
  };
  const recheckWalletSession = async () => {
    if (walletPage && session() && !busy() && !settling() &&
      document.visibilityState !== "hidden") await refreshSession();
  };
  /** A page also says that it is shown when it was only just opened. */
  const restored = (recheck: () => unknown) => (event: PageTransitionEvent) => {
    if (event.persisted) void recheck();
  };
  const recheckRestoredDance = restored(recheckDanceSession),
    recheckRestoredWallet = restored(recheckWalletSession);
  const recheckRestoredHost = (event: PageTransitionEvent) => {
    if (event.persisted && boot() && broadcastHost()) void refreshSession();
  };
  window.addEventListener("pageshow", recheckRestoredHost);
  window.addEventListener("focus", recheckDanceSession);
  window.addEventListener("pageshow", recheckRestoredDance);
  document.addEventListener("visibilitychange", recheckDanceSession);
  window.addEventListener("focus", recheckWalletSession);
  window.addEventListener("pageshow", recheckRestoredWallet);
  document.addEventListener("visibilitychange", recheckWalletSession);
  onCleanup(() => {
    window.removeEventListener("pageshow", recheckRestoredHost);
    window.removeEventListener("focus", recheckDanceSession);
    window.removeEventListener("pageshow", recheckRestoredDance);
    document.removeEventListener("visibilitychange", recheckDanceSession);
    window.removeEventListener("focus", recheckWalletSession);
    window.removeEventListener("pageshow", recheckRestoredWallet);
    document.removeEventListener("visibilitychange", recheckWalletSession);
  });
  const [chooseHandleLoaded, setChooseHandleLoaded] = createSignal(false);
  let handleReturnFocus: HTMLElement | undefined;
  createEffect(
    () => handleState().mode !== null,
    (open) => {
      if (!open) return;
      if (document.activeElement instanceof HTMLElement)
        handleReturnFocus = document.activeElement;
      if (chooseHandleLoaded()) return;
      let alive = true;
      void loadChooseHandle().then(
        () => {
          if (alive) setChooseHandleLoaded(true);
        },
        () => undefined,
      );
      return () => {
        alive = false;
      };
    },
  );
  const [signInSheetLoaded, setSignInSheetLoaded] = createSignal(false, {
    ownedWrite: true,
  });
  let signInReturnFocus: HTMLElement | undefined;
  createEffect(
    () => signInSheet() !== null,
    (open) => {
      if (!open) return;
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        document.activeElement.tagName !== "IFRAME"
      ) {
        signInReturnFocus = document.activeElement;
      }
      if (signInSheetLoaded()) return;
      let alive = true;
      void loadSignInSheet().then(
        () => {
          if (alive) setSignInSheetLoaded(true);
        },
        () => undefined,
      );
      return () => {
        alive = false;
      };
    },
  );
  const accountHandle = () => {
    const current = session();
    if (!current || settling()) return undefined;
    const handle = handleState().claim;
    const claimed =
      handle?.state === "consumed" ? safeAccountHandle(handle.name) : undefined;
    if (claimed) return claimed;
    const profileState = profileIntegration.state().view;
    if (
      profileState.kind === "ready" &&
      profileState.owner.communityId === boot()?.communityId &&
      profileState.owner.profile.authorId === current.authorId
    ) {
      return safeAccountHandle(profileState.owner.profile.displayName);
    }
    return undefined;
  };
  const accountAvatarSrc = createMemberPicture(() => {
    const current = session();
    if (!current || settling()) return undefined;
    const profileState = profileIntegration.state().view;
    if (
      profileState.kind === "ready" &&
      profileState.owner.communityId === boot()?.communityId &&
      profileState.owner.profile.authorId === current.authorId
    ) {
      return profileState.owner.profile.avatarRef ?? undefined;
    }
    return undefined;
  });
  const videoHome = () => boot()?.publicVideo === true;
  // Only the first answer is waited for here: a community that could not be
  // read shows its own page, which says so and can try again. The page is built
  // before the first read starts, so no read yet counts as waiting for it.
  const homeWaiting = () => !boot() && bootPending() && bootGeneration <= 1;
  const fullScreenHome = () =>
    !walletPage && !practiceOpen() && view() === "home" &&
    (videoHome() || homeWaiting());
  // Home opens on the video it was left on.
  let lastVideo: { id: string; linked?: string } | undefined;
  /** A shared link opens on its own video, until one was left on that link. */
  const openVideo = () => {
    const linked = linkedVideo(fragment());
    return linked && lastVideo?.linked !== linked ? linked : lastVideo?.id;
  };
  // One text, so that a further page by the same people asks for no names.
  const [homeAuthors, setHomeAuthors] = createSignal("", { ownedWrite: true });
  // Nobody is named until the session has answered, nor while one is changing.
  const keptVideos = createKeptFeed(() => {
    const communityId = boot()?.communityId;
    if (!communityId || settling() || sessionStatus() !== "ready")
      return undefined;
    const current = session();
    return JSON.stringify([
      communityId,
      current && [current.authorId, current.mossAddress, current.csrf],
    ]);
  });
  const showOwnerVideos = createMemo(() => Boolean(
    (shownCapabilities()?.publicVideo ?? boot()?.publicVideo) &&
    profileIntegration.ownerAccountId(),
  ));
  const videoModeration = createMemo(() => {
    if (settling()) return null;
    const current = session();
    const communityId = boot()?.communityId;
    return current && communityId
      ? {
          communityId,
          mossAddress: current.mossAddress,
          csrf: current.csrf,
          authorityKey: `${communityId}:${current.authorId}:${current.csrf}`,
          operator: current.operator === true,
        }
      : null;
  });
  const onVideoRemoved = (id: string) => {
    if (lastVideo?.id === id) lastVideo = undefined;
    keptVideos.drop(id);
    setVideoFeedVersion((value) => value + 1);
  };
  const projectPosts = createPostProjector();
  const ownerVideosAuthorityKey = createMemo(
    () => `${boot()?.communityId ?? ""}:${profileIntegration.authorityKey()}`,
  );
  const ownerVideosAccountId = createMemo(
    () => profileIntegration.ownerAccountId() ?? "",
  );
  const ownerVideosConfig = {
    show: showOwnerVideos,
    authorityKey: ownerVideosAuthorityKey,
    accountId: ownerVideosAccountId,
    csrf: () => session()?.csrf ?? "",
    onWithdrawn: onVideoRemoved,
  };
  const blockedAccountsKey = createMemo(() => {
    const current = boot() && !settling() ? session() : null;
    return current?.operator === true
      ? `${boot()?.communityId}:${current.authorId}:${current.csrf}`
      : undefined;
  });
  const settingsServices = {
    get returnRelease() {
      const current = boot() && !settling() && !publicService ? session() : null;
      return current?.operator === true
        ? () => (
            <DeferredFeatureBoundary
              feature="On hold"
              loadingFallback={<></>}
              exitLabel="Back to community"
              exitHref="/"
            >
              <LazyReturnRelease csrf={current.csrf} />
            </DeferredFeatureBoundary>
          )
        : undefined;
    },
    get privateHistory() {
      const history = savedLearningHistory();
      return history?.karaoke.available()
        ? history.karaoke.download
        : history?.study.available()
          ? history.study.download
          : undefined;
    },
    get publicResults() {
      return props.integrations?.accountSettings
        ? () => props.integrations!.accountSettings!(featureContext())
        : undefined;
    },
  };
  const openDraws = createOpenDraws(() => (session() && capabilities()?.rewards ? rewardOffers() : null));
  const feedActivities = (postId: string): readonly FeedActivity[] => {
    const dance = danceNavigation();
    const song = feed()?.posts.find((item) => item.manifest.postId === postId);
    if (!song && notSongs().has(postId)) return [];
    return [
      ...(studyAvailable(shownCapabilities(), song)
        ? [{ id: "study" as const, label: "Study", open: (selected: WhenSelected) => navigateLearning(`/?study=${postId}`, selected) }]
        : []),
      ...(karaokeAvailable(shownCapabilities(), postId)
        ? [{ id: "karaoke" as const, label: "Karaoke", open: (selected: WhenSelected) => navigateLearning(`/?sing=${postId}`, selected), rewards: openDraws(postId) && [LOTTERY] }]
        : []),
      ...(dance && dance.available(postId)
        ? [{ id: "dance" as const, label: "Dance", open: () => dance.open(dance.postHref(postId)) }]
        : []),
    ];
  };
  // The entry can be ready while Home's own module is still on the way.
  function LoadingHome() {
    const delayed = createDelayedLoading(() => true, 15_000);
    return (
      <Show when={delayed()} fallback={<HomeWaiting />}>
        <main class="mx-auto w-full max-w-[560px] px-4">
          <ErrorState page tone="retryable" title="This page is taking longer than usual."
            primaryAction={{ label: "Reload page", onClick: () => location.reload() }} />
        </main>
      </Show>
    );
  }
  const homePage = (authors?: ShellIntegrations["postAuthors"]) => (
    <Show
      when={videoHome() ? boot()?.communityId : undefined}
      keyed
      fallback={<HomeWaiting />}
    >
      {(communityId) => (
        <FeedWithLivestream onResume={ownLive() ? resumeOwnLive : undefined}>
        <DeferredFeatureBoundary
          feature="Videos"
          asMain
          loadingFallback={<LoadingHome />}
          exitLabel="Browse songs"
          onExit={() => navigateInApp("/#/community")}
        >
          <LazyHomeFeed
            communityId={communityId}
            songs={feed()?.posts ?? []}
            livePosts={feed()?.livePosts}
            authorOf={(authorId) => authorJoinResolver({ communityId }, authors?.())(authorId)}
            linked={linkedVideo(fragment())}
            onItems={(items) => {
              setHomeAuthors(feedAuthorIds(undefined, items).join());
              homeSongs = new Set(items.map(item => item.songPostId?.toLowerCase() ?? ""));
            }}
            communityName={name()}
            activities={feedActivities}
            navigate={navigateInApp}
            startAt={openVideo()}
            kept={keptVideos}
            transport={videos.transport}
            onShown={() => setHomeShown(true)}
            onMoving={() => setHomeMoved(true)}
            onVideo={(id) => {
              lastVideo = { id, linked: linkedVideo(fragment()) };
            }}
            moreBelowHeader={!session() && signInAvailable()}
            moderation={videoModeration()}
            onRevoked={onVideoRemoved}
            reportUrl={reportUrl()}
            refreshKey={videoFeedVersion()}
          />
        </DeferredFeatureBoundary>
        </FeedWithLivestream>
      )}
    </Show>
  );
  /** Study, Karaoke or Dance opened signed out: the song and one button. */
  const practiceSignIn = createMemo(() => {
    if (!boot() || !canShow() || sessionStatus() !== "ready" || viewer() || sessionEnded()) return null;
    const art = (postId: string) => {
      const song = feed()?.posts.find((post) => post.manifest.postId === postId);
      return song ? { title: song.manifest.title, src: memberSongArtworkSrc(song) } : undefined;
    };
    const learning = learningRoute();
    if (learning)
      return learning.kind === "sing"
        ? { heading: "Karaoke", exitLabel: "Exit karaoke", exit: closeStudy, title: learning.title, button: "Sign in to sing", art: art(learning.postId) ?? { title: learning.title, src: undefined } }
        : { heading: "Study", exitLabel: "Exit study", exit: closeStudy, title: learning.title, button: "Sign in to study", art: art(learning.postId) ?? { title: learning.title, src: undefined } };
    const dance = dancing();
    if (dance.kind !== "dance" || !selectedDanceCapability(shownCapabilities(), boot()!.communityId) ||
      (dance.communityId !== undefined && dance.communityId !== boot()!.communityId)) return null;
    const screen = { heading: "Dance", exitLabel: "Back to song", exit: closeDance };
    if (dance.route.kind === "post" || dance.route.kind === "song") {
      const song = dance.route.kind === "post" ? art(dance.route.postId) : undefined;
      return { ...screen, title: song?.title ?? "Dance", button: "Sign in to dance", art: song };
    }
    return {
      ...screen,
      title: dance.route.kind === "queue" ? "Sign in to review"
        : dance.route.kind === "result" ? "Sign in to see your result" : "Sign in to see your recording",
      button: "Sign in",
      art: undefined,
    };
  });
  const signInArtwork = createMemberPicture(() => practiceSignIn()?.art?.src);
  /** One function for as long as the app runs: the page mounts it once, so that
   * the videos keep their place while the songs around them change. */
  const publicFeed = () => (
    <DeferredFeatureBoundary
      feature="Community videos"
      loadingFallback={null}
      // It says so itself; the feed then waits for no videos.
      onError={() => queueMicrotask(() => setPublicVideos([]))}
    >
      <LazyPublicVideoFeedSection
        transport={videos.community}
        refreshKey={videoFeedVersion() + communityVideosVersion()}
        moderation={videoModeration()}
        onRevoked={onVideoRemoved}
        songs={songsShown()}
        onVideos={(videos, more) => {
          setPublicVideos(videos);
          setMorePublicVideos(more && { read: more });
        }}
        reportUrl={reportUrl()}
      />
    </DeferredFeatureBoundary>
  );
  /** One Sign in per page: where the page asks, or offers Try again, the shell stays quiet. */
  const pageAsksToSignIn = () =>
    gate().kind === "signed-out" || practiceSignIn() !== null ||
    (gate().kind === "failed" && sessionStatus() === "unavailable") ||
    // A page that could not load does not ask, so the shell does.
    (gate().kind !== "failed" && sessionStatus() === "ready" && !viewer() && (gateRoute() === "songs" || gateRoute() === "order"));
  const notificationsUnread = createUnreadNotifications({
    communityId: () => boot()?.communityId ?? "",
    authorId: () => session()?.authorId,
    open: () => !walletPage && view() === "notifications",
    covered: practiceOpen,
  });
  /** The controller reviews this community's dances. */
  const reviewsDances = createMemo(() =>
    boot() && !settling() && !publicService && session()?.operator === true &&
    selectedDanceCapability(shownCapabilities(), boot()!.communityId) !== null);
  const dancesToReview = createDancesToReview({
    reviewer: () => reviewsDances() ? session()?.csrf : undefined,
    shown: () => !walletPage && !practiceOpen() &&
      (view() === "community" || (view() === "home" && !fullScreenHome())),
  });
  // Only offer the ordinary check for a bounded session on this community.
  // The private song read still decides whether this viewer can participate.
  const songCheckReady = () => {
    if (publicService) return namedReady() && !!window.pirateAddressGuard;
    const current = session();
    return !!current?.communityId && current.communityId === boot()?.communityId &&
      !accountInDoubt() && (current.expiresInMs ?? 0) > 0;
  };
  type SongCheck = ReturnType<typeof import("../shell/song-verification.tsx").createSongVerification>;
  const [songCheck, setSongCheck] = createSignal<SongCheck>();
  const verifyMemberSong: NonNullable<ShellIntegrations["verifySongEngagement"]> = async scope => {
    const { createSongVerification } = await import("../shell/song-verification.tsx");
    if (!appOwner || scope.signal.aborted || !songCheckReady()) return false;
    const check = songCheck() ?? runWithOwner(appOwner, () => createSongVerification("member"));
    setSongCheck(check);
    return check.verify(scope);
  };
  const boardOf = (create: CreateSongBoard) => create(() => {
    if (view() !== "song" || walletPage || practiceOpen() || paymentPage() || !showsPage() ||
        routeNotice() || liveWatchPostId() || !boot() || notOpen()) return;
    return {
      fragment: fragment(), communityId: boot()!.communityId, feed: feed(),
      session: session(), sessionGeneration: historyGeneration(),
      pending: !!songLookup() || !!publicLinkedSong() || bootPending() || publicRefreshing() ||
        settling() || sessionStatus() === "pending" || isCheckingAccountRestricted(),
      unavailable: sessionStatus() === "unavailable" || accountInDoubt() || error() ||
        isAccountRestricted() || (!!publicService && !namedReady()),
    };
  }, {
    depth: () => navDepth, setDepth: value => { navDepth = value; },
    recheckSession: () => void refreshSession({ timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS }),
    signIn: () => void startFreshSignIn(),
  });
  if (props.createBoard) givenBoard = boardOf(props.createBoard);
  // The board is not part of the first download. A visitor has none, and a
  // failed download only leaves its row away until the next song is opened.
  let boardGone = false;
  onCleanup(() => { boardGone = true; });
  createEffect(() => props.memberBoard && view() === "song" && session() ? fragment() : undefined, opened => {
    if (!opened || songBoard()) return;
    void loadSongBoard().then(({ songBoard: create }) => {
      if (boardGone || songBoard() || !appOwner) return;
      const board = runWithOwner(appOwner, () => boardOf(create));
      setLoadedBoard(() => board);
    }).catch(() => undefined);
  });
  const appShell = () => (
    <CommunityAppShell
      storeComingSoon
      communityAvatarSrc={communityAvatar()}
      name={name()}
      communityId={boot()?.communityId ?? ""}
      publicProfileAuthor={publicProfileAuthor(fragment())}
      ownPublicProfile={publicProfileAuthor(fragment()) === session()?.authorId}
      view={!videoHome() && view() === "community" ? "home" : view()}
      routeKey={`${location.pathname}${fragment()}`}
      fullScreen={fullScreenHome()}
      walletPage={walletPage}
      practiceOpen={practiceOpen()}
      signedIn={!!session()}
      notificationsUnread={notificationsUnread()}
      // A failed load is a finished page: its own button must work.
      ready={!!boot() || gate().kind === "failed"}
      busy={busy() || settling()}
      // Also while the community could not load: the sheet then says so.
      canSignIn={(gate().kind === "failed" ? signInPossible() : signInAvailable()) &&
        !unlistedPostId() && !pageAsksToSignIn()}
      couldNotLoad={gate().kind === "failed"}
      accountHandle={accountHandle()}
      accountAvatarSrc={accountAvatarSrc()}
      composing={view() === "publish" && (gate().kind === "signed-out" || canOpenComposer() || Boolean(boot() && !settling() && session()?.liveHost === true))}
      onSignIn={() => void startFreshSignIn()}
      onPreloadSignIn={() => {
        if (mayPrefetchPages()) void prefetchSignIn().catch(() => {});
      }}
    >
      <SongPlaybackProvider scopeKey={boot()?.communityId || "anonymous"}>
      <Show when={handleState().mode !== null || chooseHandleLoaded()}>
        <DeferredFeatureBoundary
          feature="Handle picker"
          loadingFallback={null}
          exitLabel="Close"
          onError={() => queueMicrotask(() => setChooseHandleLoaded(false))}
          onExit={() => {
            setChooseHandleLoaded(false);
            handleRuntime?.close();
            restoreFocus(handleReturnFocus);
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazyChooseHandle
            state={handleState()}
            returnFocus={() => handleReturnFocus?.isConnected ? handleReturnFocus : undefined}
            onInput={(label) => handleRuntime?.input(label)}
            onSubmit={() => void handleRuntime?.submit()}
            onClose={() => handleRuntime?.close()}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={!practiceOpen() && !showsPage()}>
        <GateState
          gate={gate()}
          settings={gateRoute() === "settings"}
          offline={offline()}
          detail={identityProblem() ?? (chainWaiting() ? loadError() ?? undefined : undefined)}
          // A failed community read can be retried while its session is still
          // pending. The retry starts a new session read that supersedes it.
          busy={(error() && !boot() ? bootPending() : publicRefreshing()) || busy() || settling()}
          ended={sessionEnded()}
          titleInHeader={!walletPage || location.pathname === "/wallet"}
          onRetry={retryPage}
          // Also while the community could not load: the sheet then says so.
          onSignIn={signInPossible() ? () => void startFreshSignIn() : undefined}
          onSignOut={(gateRoute() === "settings" || gateRoute() === "profile") && viewer()
            ? () => void profileLogout().catch(() => toast.error("That didn’t work. Try again."))
            : undefined}
          onClose={() => navigateInApp("/#/community")}
          learningPolicy={shownCapabilities()?.learningPolicy}
        />
      </Show>
      <Show when={walletPage && showsPage()}>
        <DeferredFeatureBoundary
          feature={location.pathname === "/operator/rewards" ? "Reward controls" : "Wallet"}
          asMain
          loadingLabel="Loading wallet…"
          exitLabel={location.pathname === "/operator/rewards" ? "Back to wallet" : "Back to community"}
          exitHref={location.pathname === "/operator/rewards" ? "/wallet" : "/"}
          class="live-main"
        >
          <LazyWalletPage
            pathname={location.pathname}
            session={settling() ? null : session()}
            ready={sessionReady()}
            rewards={shownCapabilities()?.rewardsPage || capabilities()?.rewards || (capabilities() ? false : null)}
            rewardsReady={capabilitiesReady()}
            canSignIn={signInAvailable()}
            busy={busy() || settling()}
            onSignIn={() => void startFreshSignIn()}
            checkSession={recheckWalletSession}
            accountInDoubt={accountInDoubt()}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={practiceOpen() && chainWaiting() && !error() && !canShow()}>
        <p role="status" class="fixed inset-x-4 bottom-8 z-50 text-center text-sm text-muted-foreground"
          {...wordsAttrs(chainWaitWords().title)}>
          {`${chainWaitWords().title}. ${chainWaitWords().page}`}
        </p>
      </Show>
      <Show when={dancing().kind !== "none" && !boot() && error()}>
        <div class="live-study-overlay [--state-above:0rem] [--state-below:0rem]">
          <CouldNotLoad thing="this dance" detail={chainWaiting() ? loadError() ?? undefined : undefined} offline={offline()} busy={publicRefreshing()} onRetry={retryPage} />
        </div>
      </Show>
      <Show when={dancing().kind !== "none" && !practiceSignIn() && (boot() || !error())}>
        <DeferredFeatureBoundary
          feature="Dance"
          asMain
          loadingFallback={
            <PracticeLoadingStatus label={danceLoadingLabel(dancing())} />
          }
          exitLabel="Back to community"
          onExit={closeDance}
          class="live-study-overlay flex items-center justify-center px-5 py-8"
        >
          <LazyDancePageMount
            communityName={name}
            publicationAvailable={videoPublishing}
              communityId={boot()?.communityId ?? ""}
              route={dancing()}
              session={danceSession}
              capability={selectedDanceCapability(
                activityCapabilities(),
                boot()?.communityId ?? "",
              )}
              loading={!boot() || (!canShow() && !activityCapabilities()) || sessionStatus() === "pending"}
              songNames={songNames}
              facts={{ songs: () => feed()?.posts, profiles: profileIntegration.client }}
              postingConfirmed={videoPublishing()}
              onCreateDance={newDanceOffered() ? openNewDanceComposer : undefined}
              onOpenQueue={() => openDance({ kind: "queue" })}
              onBack={closeDance}
              onSignIn={() => void startFreshSignIn()}
              onReview={(review) =>
                openDance({ kind: "review", reviewId: review.reviewId })
              }
              onManage={(reviewId) => openDance({ kind: "review", reviewId })}
              onTryAgain={(review) =>
                openDance({
                  kind: "song",
                  songKey: review.capture.songKey,
                  danceId: review.capture.reference?.id ?? null,
                })
              }
            onAccessLost={danceAccessLost}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={practiceSignIn()}>
        {(screen) => (
          <DeferredFeatureBoundary
            feature={screen().heading}
            asMain
            exitLabel={screen().exitLabel}
            onExit={screen().exit}
            class="live-study-overlay flex items-center justify-center px-5 py-8"
            loadingFallback={
              <PracticeLoadingStatus label={`Loading ${screen().heading}`} />
            }
          >
            <div class="live-study-overlay">
              <LazyPracticeAuth
                heading={screen().heading}
                exitLabel={screen().exitLabel}
                onExit={screen().exit}
                art={screen().art !== undefined}
                artworkSrc={signInArtwork()}
                title={screen().title}
                ctaLabel={screen().button}
                busy={busy() || settling()}
                onConnect={signInAvailable() ? () => void startFreshSignIn() : undefined}
              />
            </div>
          </DeferredFeatureBoundary>
        )}
      </Show>
      <Show when={learningRoute() && !practiceSignIn()}>
        <DeferredFeatureBoundary
          feature={learningRoute()?.kind === "sing" ? "Karaoke" : "Study"}
          asMain
          exitLabel="Back to community"
          onExit={closeStudy}
          class="live-study-overlay flex items-center justify-center px-5 py-8"
          loadingFallback={
            <PracticeLoadingStatus
              label={learningRoute()?.kind === "sing" ? "Loading karaoke" : "Loading Study"}
            />
          }
        >
          <LazyLearningPageMount
            communityId={boot()?.communityId ?? ""}
            route={learningRoute()}
            artworkSrc={learningArtwork()}
            account={learningAccount()}
            sessionEnded={sessionEnded()}
            csrf={session()?.csrf ?? ""}
            wallet={mossWallet}
            serviceMode={activityCapabilities()?.learningServiceMode}
            privateKaraoke={
              activityCapabilities()?.membership === false &&
              activityCapabilities()?.learningServiceMode === "internal"
            }
            studyRuntime={activityCapabilities()?.studyRuntime}
            signInPermission={learningPermission()}
            actions={actionOwner}
            historyGeneration={historyGeneration()}
            onHistoryFactory={(create) => {
              savedLearningHistoryFactory = create;
            }}
            onKaraokeHistory={(ticket, generation) => {
              if (generation !== historyGeneration()) return;
              if (ticket) ensureSavedLearningHistory()?.karaoke.remember(ticket, generation);
              else savedLearningHistory()?.karaoke.clear();
            }}
            onExit={closeStudy}
            onConnect={() => void startFreshSignIn()}
            studySongAtMount={(postId) => {
              const known = songNames(postId);
              // Its lyrics may be revised, so only a list of the last minute counts.
              return known?.lyricRevision !== undefined && performance.now() - songsShownAt < 60_000
                ? { ...known, lyricRevision: known.lyricRevision } : undefined;
            }}
            studyLessonAtMount={(postId) => {
              const route = activityRoute(new URL(location.href));
              return route.kind === "study" && route.postId === postId ? route.lessonId : undefined;
            }}
            onLessonOpened={(lessonId, runtime) => {
              const current = studying();
              const previous = activityRoute(new URL(location.href));
              if (!current || previous.kind !== "study" || previous.postId !== current.postId) return;
              savedLearningHistory()?.karaoke.clear();
              ensureSavedLearningHistory()?.study.remember(lessonId, current.postId);
              if (previous.lessonId === lessonId) return;
              const url = activityUrl(
                new URL(location.href),
                "study",
                current.postId,
              );
              url.searchParams.set("lesson", lessonId);
              if (activityRoute(url).kind !== "study") return;
              history.replaceState(null, "", url);
              lastLocation = location.href;
              // An unlinked private page already owns this validated result.
              // Its next owner will read the URL. Navigation still goes through openStudy.
              if (!previous.lessonId && !studyLesson() && runtime === "private-v5") return;
              setStudyLesson(lessonId);
            }}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={opening() && !studying() && !singing()}>
        <DeferredFeatureBoundary
          feature={activityRoute(new URL(location.href)).kind === "sing" ? "Karaoke" : "Study"}
          asMain
          exitLabel="Back to community"
          onExit={closeStudy}
          class="live-study-overlay flex items-center justify-center px-5 py-8"
          loadingFallback={
            <PracticeLoadingStatus
              label={activityRoute(new URL(location.href)).kind === "sing" ? "Loading karaoke" : "Loading Study"}
            />
          }
        >
          <div class="live-study-overlay">
            <LazyPracticeOpening
              karaoke={activityRoute(new URL(location.href)).kind === "sing"}
              failed={openingFailed()}
              offline={offline()}
              onExit={closeStudy}
            />
          </div>
        </DeferredFeatureBoundary>
      </Show>
      <Show when={!walletPage && !practiceOpen() && showsPage() && paymentPage()} keyed>
        {page => <DeferredFeatureBoundary feature="Live storage" loadingFallback={null}
            exitLabel="Back to community" onExit={() => navigateInApp("/#/community")}>
          <LazyLivePayerPage route={page.route} community={page.community} leave={() => navigateInApp("/#/community")} />
        </DeferredFeatureBoundary>}
      </Show>
      {/* One missed read is made good by the next. A second one is said. */}
      <Show when={(error() || (feedMisses() > 1 && (["community", "songs"].includes(view()) || (view() === "home" && !videoHome())))) && boot() && !practiceOpen()}>
        <CouldNotRefresh busy={publicRefreshing() || busy()} onRetry={retryPage} />
      </Show>
      <Show when={!walletPage && !practiceOpen() && !paymentPage() && showsPage()}>
        <Show when={!routeNotice()} fallback={
          <main class="mx-auto w-full max-w-[560px] px-4">
            <ErrorState
              page="whole"
              tone="calm"
              headingLevel="h1"
              title={routeNotice()}
              primaryAction={{ label: "Browse songs", onClick: () => { closeStudy(); navigateInApp("/#/songs"); } }}
            />
          </main>
        }>
        <MountedCommunityProfiles
          integration={profileIntegration}
          session={settling() ? null : session()}
          view={view()}
          hash={fragment()}
          communityId={boot()?.communityId ?? ""}
          communityName={name()}
          authorityKey={
            authorProfileRefresh() > 0
              ? `${session()?.csrf ?? "anonymous"}:${authorProfileRefresh()}`
              : (session()?.csrf ?? "anonymous")
          }
          authorIds={feedAuthorIds(feed(), [
            ...(publicVideos() ?? []),
            ...homeAuthors().split(",").map((authorId) => ({ authorId })),
          ])}
          navigate={(href) =>
            location.assign(
              fragmentNavigationHref(href, new URL(location.href)),
            )
          }
          signIn={profileSignIn}
          logout={() => profileLogout(false)}
          logoutAll={session()?.sessionActions?.includes("logout-all") ? () => profileLogout(true) : undefined}
          canSignIn={signInAvailable()}
          publicVideo={boot()?.publicVideo === true}
          canSignOut={!!session() && !settling()}
          canGetHandle={
            handleState().owner !== null &&
            handleState().service === "on" &&
            handleState().claim?.state !== "consumed"
          }
          getHandle={() => void handleRuntime?.open("profile")}
          learningPolicy={shownCapabilities()?.learningPolicy}
          onProfileSaved={() => setAuthorProfileRefresh((value) => value + 1)}
          services={settingsServices}
          ownerVideos={ownerVideosConfig}
          blockedAccountsKey={blockedAccountsKey()}
          privateDance={() =>
            session() && !settling()
              ? props.integrations?.privateDance?.(featureContext())
              : undefined
          }
        >
          {(authors) => (
            <CommunityPages
              view={view()}
              home={fullScreenHome() ? () => homePage(authors) : undefined}
              hash={fragment()}
              name={name()}
              address={location.host}
              avatarSrc={communityAvatar()}
              bannerSrc={communityCover()}
              description={description()}
              reportUrl={reportUrl()}
              telegramBot={telegramBot()}
              communityId={boot()?.communityId ?? ""}
              feed={feed()}
              projectPosts={projectPosts}
              onSongsEnd={loadOlderSongs}
              liveWatch={liveWatchPostId() !== undefined}
              linkedSong={publicLinkedSong()}
              session={session()}
              sessionPending={!sessionReady()}
              sessionEnded={sessionEnded()}
              accountHandle={accountHandle()}
              accountAvatarSrc={accountAvatarSrc()}
              settling={settling()}
              busy={busy()}
              error={error()}
              feedErrorMessage={loadError()}
              study={Boolean(boot() && shownCapabilities()?.study === true)}
              karaoke={Boolean(boot() && karaokeAvailable(shownCapabilities()))}
              songsWithoutKaraoke={shownCapabilities()?.songsWithoutKaraoke}
              publisher={canPublishSong()}
              liveHost={Boolean(boot() && !settling() && session()?.liveHost === true)}
              canSignIn={signInAvailable()}
              rewards={Boolean(boot() && capabilities()?.rewards === true)}
              offers={rewardOffers()}
              onManage={reviewsDances() ? () => openDance({ kind: "queue" }) : undefined}
              manageCount={dancesToReview()}
              onRewards={boot() && !settling() && session()?.rewardsOperator === true
                ? () => location.assign("/operator/rewards")
                : undefined}
              integrations={{
                ...props.integrations,
                version: 1,
                postAuthors: authors,
                danceNavigation: danceNavigation(),
                mediaAccount: profileIntegration.ownerAccountId,
                refreshMediaAccount: async () => {
                  if (!session() || settling() || busy()) return;
                  await refreshSession({ keep: true, timeoutMs: SIGN_IN_REQUEST_TIMEOUT_MS });
                  // A block also refused the owner profile. The same session
                  // keeps its profile controller when the block is lifted.
                  if (session() && !session()?.blocked && !settling() &&
                    profileIntegration.state().view.kind === "unavailable")
                    await profileIntegration.controller()?.load();
                },
                danceSongSwitch: danceSongSwitch(),
                songOperator: songOperator(),
                verifySongEngagement: props.integrations?.verifySongEngagement ??
                  (props.memberBoard && songCheckReady() ? verifyMemberSong : undefined),
                songLeaderboard: songBoard()?.navigation,
                useSong: videoPublishing() ? (postId) => openVideoComposer(postId) : undefined,
                communityMembership: shellMembership(),
                ...(videoPublishing() &&
                props.integrations?.publicPosting === undefined
                  ? {
                      publicPosting: "allowed" as const,
                      publicComposer: () => null,
                    }
                  : {}),
                ...(capabilities()?.publicVideo &&
                props.integrations?.publicFeed === undefined
                  ? {
                      publicFeed,
                      publicVideos,
                      morePublicVideos: () => morePublicVideos()?.read,
                    }
                  : {}),
              }}
              context={featureContext}
              onBack={backFromSong}
              onHome={videoHome() ? () => navigateInApp("/#/") : undefined}
              onNavigate={navigateInApp}
              onLearningLink={navigateLearning}
              signInForSong={signInForSong}
              onSignIn={() => void startFreshSignIn()}
              onSignOut={() =>
                void run(async () => {
                  const current = session();
                  if (!current) return;
                  clearPendingLearning();
                  sessionRead++;
                  joinIntent++; membership.clear();
                  invalidateDance();
                  composerRuntime.invalidate();
                  offersRequest++;
                  setRewardOffers(null);
                  savedLearningHistory()?.karaoke.clear();
                  toast.clear();
                  await signOut(current.csrf);
                  setSession(null);
                  actionOwner.clear();
                  setSessionEnded(false);
                  toast.info("Signed out.");
                }, "Couldn’t confirm sign-out")
              }
              onRefresh={() => void refresh()}
              onDownload={
                learningActions()
                  ? () =>
                      void run(async () => {
                        const actions = learningActions();
                        if (!actions) return;
                        await actions.download();
                        if (actionOwner.current() === actions)
                          toast.success("Private history downloaded.");
                      }, "Couldn’t download your history")
                  : undefined
              }
              pendingSongs={() => (
                <Show when={composerReady()}>
                  {(ready) => {
                    const Pending = ready().mod.CommunityPendingSongs;
                    return (
                      <Pending
                        scope={ready().scope}
                        onOpenStatus={() => navigateInApp("/#/publish")}
                      />
                    );
                  }}
                </Show>
              )}
              pendingSongCount={composerRuntime.count()}
              hostLive={ownLive() ? resumeOwnLive : undefined}
              composer={() => (
                <Show
                  when={broadcastHost()}
                  keyed
                  fallback={
                    <Show
                      when={canOpenComposer() && composerReady()}
                      fallback={
                        <Show
                          when={composerUnavailable()}
                          fallback={
                            <Show
                              when={composerLoadFailed()}
                              fallback={
                                <div class="px-5 py-8" role="status">
                                  <p class="text-sm text-muted-foreground">
                                    Loading composer…
                                  </p>
                                </div>
                              }
                            >
                              <DeferredFeatureError
                                feature="Song composer"
                                exitLabel="Back to community"
                                onExit={() => navigateInApp("/#/community")}
                              />
                            </Show>
                          }
                        >
                          {(failure) => (
                            <div class="mx-auto max-w-xl px-5 py-8">
                              <ErrorState
                                error={failure().tone !== "calm"}
                                headingLevel="h1"
                                tone={failure().tone}
                                title={failure().title}
                                description={failure().description || undefined}
                                {...wordsAttrs(failure().title)}
                                primaryAction={
                                  failure().actionLabel && failure().onAction
                                    ? {
                                        label: failure().actionLabel!,
                                        onClick: failure().onAction,
                                        disabled: failure().actionDisabled,
                                      }
                                    : undefined
                                }
                              />
                            </div>
                          )}
                        </Show>
                      }
                    >
                      {(ready) => (
                        <DeferredFeatureBoundary
                          feature="Song composer"
                          loadingLabel="Loading composer…"
                          class="px-5 py-8"
                          exitLabel="Back to community"
                          onExit={closeComposer}
                        >
                          <LazyComposerHost
                            open={view() === "publish"}
                            scope={ready().scope}
                            onLive={() => setLiveChosen(true)}
                            unavailable={composerUnavailable}
                            videoEnabled={videoPublishing()}
                            initialVideo={composerInitialVideo()}
                            onMediaPosted={() => {
                              setComposerInitialVideo(undefined);
                              setVideoFeedVersion((value) => value + 1);
                            }}
                            onOpenChange={(open) => {
                              if (!open) closeComposer();
                            }}
                          />
                        </DeferredFeatureBoundary>
                      )}
                    </Show>
                  }
                >
                  {host => <DeferredFeatureBoundary
                    feature="Live broadcast"
                    loadingFallback={null}
                    exitLabel="Back to community"
                    onExit={() => navigateInApp("/#/community")}
                  >
                    <LazyLiveBroadcastMount
                      host={host}
                      onClose={closeBroadcast}
                      kinds={liveKinds}
                      typedTitle={{
                        read: () => (liveTitle()?.csrf === host.csrf ? liveTitle()!.text : ""),
                        keep: (text) => setLiveTitle({ csrf: host.csrf, text }),
                      }}
                      signIn={() => void startFreshSignIn()}
                      csrf={() => session()?.csrf ?? ""}
                    />
                  </DeferredFeatureBoundary>}
                </Show>
              )}
            />
          )}
        </MountedCommunityProfiles>
        </Show>
      </Show>
      {/* A direct switch between two live links must retire the previous
          player, chat subscription and draft together. */}
      <Show when={liveWatchPostId()} keyed>
        {(postId) => (
          <DeferredFeatureBoundary
            feature="Live watch"
            // The same wait as before the feed was there.
            loadingFallback={
              <SongDetailLoading
                communityName={name()}
                onBack={backFromSong}
                onOpenCommunity={() => navigateInApp("/#/community")}
              />
            }
            exitLabel="Back to community"
            onExit={() => navigateInApp("/#/community")}
          >
            <LazyLiveWatchPage
              chatAuth={chatAuth}
              besideSidebar
              postId={postId}
              song={linkedSong()?.state}
              ownerControls={
                boot() && !settling() && session()?.sessionActions?.includes("owner-moderation") === true
                  ? {
                      hideReplay: async (targetPostId: string) => {
                        await post(`/api/operator/live/${targetPostId}/hide`, {}, session()?.csrf);
                        void readLive();
                      },
                      setChatPaused: async (targetPostId: string, paused: boolean) => {
                        await post(`/api/operator/live/${targetPostId}/chat`, { paused }, session()?.csrf);
                      },
                    }
                  : undefined
              }
              onRetry={() => linkedSong()?.retry()}
              onNavigate={navigateInApp}
              onBack={() => navigateInApp("/#/community")}
            />
          </DeferredFeatureBoundary>
        )}
      </Show>
      {signInLayer()}
      </SongPlaybackProvider>
    </CommunityAppShell>
  );
  const signInLayer = () => (
      <Show when={signInSheet() !== null || signInSheetLoaded()}>
        <DeferredFeatureBoundary
          feature="Sign in"
          loadingFallback={null}
          suppressError={signInSheet() === "working" || signInSheet() === "opening"}
          exitLabel="Close"
          onError={() => queueMicrotask(() => setSignInSheetLoaded(false))}
          onExit={() => {
            setSignInSheetLoaded(false);
            cancelSignIn();
            restoreFocus(signInReturnFocus);
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazySignInSheet
            state={signInSheet()}
            rechecking={signInSheet() === "failed" && settling()}
            account={knownAccount()}
            returnFocus={() =>
              signInReturnFocus?.isConnected ? signInReturnFocus : undefined
            }
            onAccount={(known) => useKnownAccount?.(known)}
            onRetry={() => songRetry ? songRetry(true) : void run(needsChatSetup() ? checkChatSession : signIn)}
            onClose={cancelSignIn}
          />
        </DeferredFeatureBoundary>
      </Show>
  );
  if (props.onChatAuth) return signInLayer();
  // Older anonymous pages only support batched author labels.
  // Resolve unsupported links before mounting their pages, even during boot.
  const unavailable = () => {
    const route = gateRoute();
    if (route === "author" && !memberGeneration) return "Profiles are unavailable on this site";
    if (route === "order" && (!memberGeneration || (boot() && !namedReady()))) return liveUnavailable;
    const postId = unlistedPostId();
    if (!memberGeneration && postId && listedBroadcast(postId)) return liveUnavailable;
  };
  const community = () => (
    <Show when={!notOpen()} fallback={
      <NotOpenYet slow={notOpenSlow()} checking={publicRefreshing()} onCheck={() => void refresh()} />
    }>
      {/* The page stays mounted when its board arrives. */}
      <div class="contents" inert={!!songBoard()?.opened()}>{appShell()}</div>
      <Show when={songBoard()} keyed>{board => <board.Dialog />}</Show>
      <Show when={songCheck()} keyed>{check => <check.Sheet />}</Show>
    </Show>
  );
  return publicService ? (
    <Show when={unavailable()} fallback={community()}>
      {(title) => <UnavailablePage title={title()} />}
    </Show>
  ) : community();
}

// Keep the browser from requesting install icons before the service is known.
const install = document.querySelector<HTMLTemplateElement>("template#community-install");
if (install && !publicService) install.replaceWith(install.content);

const root = document.getElementById("app")!;
const songs = songSimulations.get(root);
songSimulations.delete(root);
export const disposeApplication = render(() => (
  <App songVerification={songs?.songVerification} songLeaderboardSource={songs?.songLeaderboardSource} />
), root);
