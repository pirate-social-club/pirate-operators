import { createSavedStudyHistory } from "../study/saved-history.ts";
import { createSavedKaraokeHistory } from "../karaoke/saved-history.ts";
import { createCommunityProfileIntegration } from "../shell/profiles/integration.ts";
import { MountedCommunityProfiles } from "../shell/profiles/mounted-routes.tsx";
import { publicProfileAuthor } from "../shell/profiles/pages.tsx";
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
import { Button, toast } from "../design-system.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { SignInSheet, type SignInSheetState } from "./sign-in-sheet.tsx";
import { isWalletPage, WalletPage } from "./wallet-page.tsx";
import {
  createSignInAttemptGuard,
  SignInCancelledByUser,
} from "./sign-in-attempt.ts";
import type { ComposerUnavailableState } from "../media/community-host.tsx";
import {
  DeferredFeatureBoundary,
  DeferredFeatureError,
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
  type CommunityLivePosts,
  type CommunitySessionView,
} from "./api.ts";
import { openingFeed } from "./opening-feed.ts";
import "./style.css";
import type { CommunityHostContext } from "../media/community-contracts.ts";
import { DancePublicationAvailable } from "../dance/publication-context.ts";
import type { DanceProductionRoute } from "../dance/production.tsx";
import { createLearningActionState } from "./learning-action-owner.ts";
import { PracticeOpening } from "./practice-opening.tsx";
import { practiceReadSignal, readBudgetMs } from "./practice-read.ts";
import { StudyRouteLoadingState } from "../study/presentation/studying-route-states.tsx";
import { KaraokeRouteLoadingState } from "../karaoke/route-states.tsx";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";
import type { KaraokeWallet } from "../karaoke/page.tsx";

import { CommunityAppShell } from "./app-shell.tsx";
import { safeAccountHandle } from "../shell/reference/profile-avatar.tsx";
import { songArtworkSrc } from "../shell/song-artwork.ts";
import { renewFeed } from "../shell/renew-feed.ts";
import { createKeptFeed } from "../media/kept-feed.ts";
import { OwnerVideos } from "../media/owner-videos.tsx";
import { HomeWaiting } from "../media/home-waiting.tsx";
import type { FeedActivity } from "../media/MediaFeed.tsx";
import {
  appView,
  activityRoute,
  activityUrl,
  withoutActivity,
  fragmentNavigationHref,
  danceRoute,
  danceUrl,
} from "../shell/routing.ts";
import { CommunityPages } from "../shell/community-pages.tsx";
import {
  acceptedJoin, createCommunityMembership, type MembershipState,
} from "../shell/community-membership.ts";
import { createPirateNamesHttp } from "../shell/pirate-names.ts";
import {
  canGetHandle, createHandleStep, emptyHandleStep, needsHandle, type HandleStepState,
} from "../shell/handle-step.ts";
import { createHandleDisplayNameSync } from "../shell/profiles/handle-display-name.ts";
import type {
  ShellFeatureContext,
  ShellIntegrations,
} from "../shell/interfaces.ts";

const LazyLearningPageMount = lazy(() => import("./learning-pages.tsx"), {
  export: "LearningPageMount",
});
const LazyDancePageMount = lazy(() => import("./dance-pages.tsx"), {
  export: "DancePageMount",
});
const LazyChooseHandle = lazy(() => import("../shell/choose-handle.tsx"), {
  export: "ChooseHandle",
});
const LazyHomeFeed = lazy(() => import("../media/home-feed.tsx"), {
  export: "HomeFeed",
});
const LazyPublicVideoFeedSection = lazy(
  () => import("../media/public-video-feed-section.tsx"),
  { export: "PublicVideoFeedSection" },
);
const LazyLiveWatchPage = lazy(() => import("../media/live-watch.tsx"), {
  export: "LiveWatchPage",
});
const LazyLivePaymentPage = lazy(() => import("./live-payment-status.tsx"), {
  export: "LivePaymentPage",
});
const LazyLiveBroadcastMount = lazy(() => import("./live-broadcast-mount.tsx"), {
  export: "LiveBroadcastMount",
});

async function moss() {
  const { mega } = await import("@megaeth-labs/wallet-sdk");
  await mega.initialise({
    network: "testnet",
    logging: "error",
    debug: false,
    handshakeTimeoutMs: 45000,
  });
  return mega;
}
/** The learner's consent, signed by their MOSS account. */
const mossWallet: KaraokeWallet = {
  async signConsent(request) {
    const mega = await moss();
    await mega.connect();
    // MOSS validates typed data itself; the SDK README names the payload "value".
    const { message, domain, types, primaryType } = request;
    const typed = { domain, types, primaryType };
    let signed = await mega.signData({ data: { ...typed, message } });
    if (signed.status === "error")
      signed = await mega.signData({ data: { ...typed, value: message } });
    if (signed.status !== "success" || !signed.signature)
      throw new Error("Your score wasn't signed.");
    return signed.signature;
  },
};

function karaokeAvailable(caps: CommunityCapabilities | null) {
  return Boolean(caps && (caps.membership !== false || caps.learningServiceMode === "internal"));
}

export function App(props: { integrations?: ShellIntegrations } = {}) {
  const slug = /^\/posts\/([a-z0-9][a-z0-9-]{1,80})\/$/.exec(location.pathname)?.[1];
  if (slug) {
    return (
      <DeferredFeatureBoundary
        feature="Live watch"
        loadingFallback={null}
        exitLabel="Back to community"
        onExit={() => location.assign("/#/community")}
      >
        <LazyLiveWatchPage slug={slug} onBack={() => location.assign("/#/community")} />
      </DeferredFeatureBoundary>
    );
  }
  return <CommunityPage integrations={props.integrations} />;
}

function CommunityPage(props: { integrations?: ShellIntegrations }) {
  const walletPage = isWalletPage(location.pathname);
  const initialPractice = activityRoute(new URL(location.href));
  const initialDance = danceRoute(new URL(location.href));
  const [name, setName] = createSignal(""),
    [communityAvatar, setCommunityAvatar] = createSignal<string>(),
    [communityCover, setCommunityCover] = createSignal<string>(),
    [description, setDescription] = createSignal(""),
    [reportUrl, setReportUrl] = createSignal<string>(),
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
    [feed, setFeed] = createSignal<CommunityFeed | null>(null),
    [videoFeedVersion, setVideoFeedVersion] = createSignal(0),
    [composerInitialVideo, setComposerInitialVideo] = createSignal<{
      readonly song: { readonly postId: string; readonly communityId: string };
      readonly danceIntent: "new_choreography";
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
    [status, setStatus] = createSignal(""),
    [statusError, setStatusError] = createSignal(false),
    [loadError, setLoadError] = createSignal<string | null>(null),
    [error, setError] = createSignal(false),
    [bootPending, setBootPending] = createSignal(true);
  // Practice deep links hold their loading state until the community resolves
  // the song and permission. The requested activity stays in the address.
  const [opening, setOpening] = createSignal(
    !walletPage && initialPractice.kind !== "none" && initialDance.kind === "none",
  );
  const firstRead = opening() ? { signal: practiceReadSignal() } : undefined;
  const openingFailed = () => error() || sessionStatus() === "unavailable" ||
    (capabilitiesReady() && !capabilities());
  const [studyLesson, setStudyLesson] = createSignal<string | undefined>();
  const [liveWatchPostId, setLiveWatchPostId] = createSignal<string | undefined>();
  const [historyGeneration, setHistoryGeneration] = createSignal(0);
  // True while sign-in is settling its permission. The wallet pages and the
  // practice buttons wait, so nothing mounts with the first of two sessions.
  const [settling, setSettling] = createSignal(false);
  const [signInSheet, setSignInSheet] = createSignal<SignInSheetState | null>(
    null,
  );
  const [signInError, setSignInError] = createSignal<string | null>(null);
  const signInGuard = createSignInAttemptGuard();
  function cancelSignIn() {
    if (signInSheet() === "working") return;
    pendingSignInLearning = undefined;
    signInGuard.cancel();
    setSignInSheet(null);
    setSignInError(null);
    if (settling()) {
      setSettling(false);
      membership.sync();
    }
  }
  const { actions: learningActions, owner: actionOwner } = createLearningActionState();
  onCleanup(() => {
    clearPendingLearning();
    signInGuard.cancel();
    actionOwner.clear();
  });
  let sessionRead = 0;
  let bootGeneration = 0;
  let earlyVideos: { answer: Promise<Response>; at: number } | undefined;
  /** The first list may be on its way already. It is used once, soon, and
   * only for the community and the visitor the page opened with. */
  const videoTransport: typeof fetch = (input, init) => {
    if (input === "/api/media/feed") {
      const early = earlyVideos;
      earlyVideos = undefined;
      if (early && bootGeneration === 1 && performance.now() - early.at < 30_000)
        return early.answer;
    }
    return fetch(input, init);
  };
  let committedGen = 0;
  let capabilitiesRead = 0;
  let stagedCapabilities: {
    gen: number;
    caps: CommunityCapabilities | null;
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
    () => ({ current: session(), config: boot(), pending: settling() }),
    ({ current, config, pending }) => {
      if (danceAuthority.update(!pending && current && config ? {
        communityId: config.communityId, authorId: current.authorId, csrf: current.csrf,
      } : null)) setDanceRevision(value => value + 1);
    },
  );
  onCleanup(() => { sessionRead++; bootGeneration++; capabilitiesRead++; danceAuthority.dispose(); });
  createEffect(
    () => ({ hash: fragment(), currentFeed: feed() }),
    ({ hash, currentFeed }) => {
      const postId = hash.startsWith("#song-") ? hash.slice(6) : "";
      if (
        /^0x[0-9a-f]{64}$/.test(postId) &&
        currentFeed &&
        !currentFeed.posts.some((post) => post.manifest.postId === postId)
      ) {
        setLiveWatchPostId(postId);
        return;
      }
      setLiveWatchPostId(undefined);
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
  const learningArtwork = () => {
    const postId = learningRoute()?.postId;
    const song = feed()?.posts.find((post) => post.manifest.postId === postId);
    return song && songArtworkSrc(song);
  };
  const learningAccount = createMemo(() =>
    settling() ? null : (session()?.mossAddress ?? null),
  );
  const learningPermission = createMemo(
    () =>
      !settling() &&
      ["on", "pending", "off"].includes(session()?.publicResults ?? ""),
  );
  const practiceOpen = () =>
    singing() !== null || studying() !== null || opening() || dancing().kind !== "none";
  let lastLocation = location.href;
  let pendingLearning: { href: string; from: string } | undefined;
  let pendingSignInLearning: { href: string; from: string } | undefined;
  function clearPendingLearning() {
    pendingLearning = undefined;
    pendingSignInLearning = undefined;
  }
  const sessionReady = () => sessionStatus() !== "pending";
  // A changed route or sign-in disposes the old order and wallet listeners.
  const paymentPage = createMemo(() => {
    const route = fragment(), community = boot()?.communityId;
    return location.pathname === "/" && /^#\/live-(?:invite|payment)\/[a-f0-9]{64}$/.test(route) &&
      community && sessionReady() && !settling() ? {route, community, session: session()} : null;
  });
  const sessionRetryMessage = "Couldn’t check your sign-in. Please try again.";
  const featureContext = (): ShellFeatureContext => ({
    version: 1,
    communityId: boot()?.communityId ?? "",
    session: settling() ? null : session(),
    songs: feed()?.posts ?? [],
  });
  // Until /api/session answers, the visitor may already be signed in, and
  // starting sign-in would discard that answer. Capabilities may still load.
  const signInAvailable = () =>
    Boolean(
      boot() &&
        sessionReady() &&
        (!capabilitiesReady() || capabilities()?.signIn === true),
    );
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
  const danceAvailable = () => Boolean(boot() && capabilities()?.dance);
  const danceSongState = (postId: string) => {
    const songs = capabilities()?.danceSongs;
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
    setDancing(danceRoute(next));
  }
  const videoPublishing = () =>
    capabilities()?.publicVideo === true && capabilities()?.publicVideoPublishing !== false;
  function openNewDanceComposer(postId: string) {
    const config = boot();
    if (!config || !session() || settling() || walletPage || !videoPublishing()) return;
    clearPendingLearning();
    setComposerInitialVideo({
      song: { postId, communityId: config.communityId },
      danceIntent: "new_choreography",
    });
    setDancing({ kind: "none" });
    actionOwner.clear();
    pauseFeed();
    setStudying(null); setSinging(null); setStudyLesson(undefined); setOpening(false);
    const next = withoutActivity(new URL(location.href));
    next.hash = "#/publish";
    history.pushState(null, "", next);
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
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    actionOwner.clear();
    setHistoryGeneration(value => value + 1);
    setSession(null);
    joinIntent++; membership.sync();
    setStatusError(false);
    setStatus("Sign in to do this dance.");
  }
  function pauseFeed() {
    for (const media of document.querySelectorAll<HTMLMediaElement>(
      "audio, video",
    ))
      media.pause();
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
  function syncActivity(posts = feed(), caps = capabilities()) {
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
        if (!posts?.posts.some((song) => song.manifest.postId === postId))
          setRouteNotice(
            "This song is unavailable in this community. Choose another song.",
          );
        else requestAnimationFrame(() => window.scrollTo({ top: 0, left: 0 }));
      }
      return;
    }
    if (requested.kind === "invalid") {
      setRouteNotice(
        "This practice link is invalid. Choose a song to continue.",
      );
      return;
    }
    const song = posts?.posts.find(
      (post) => post.manifest.postId === requested.postId,
    );
    if (!song) {
      setRouteNotice(
        "This song is unavailable in this community. Choose another song.",
      );
      return;
    }
    if (requested.kind === "study" && !caps?.study) {
      setRouteNotice(
        "Study is unavailable in this community. You can still play this song.",
      );
      return;
    }
    if (requested.kind === "sing" && !karaokeAvailable(caps)) {
      setRouteNotice(
        "Karaoke is unavailable in this community. You can still play this song.",
      );
      return;
    }
    const selected = {
      postId: song.manifest.postId,
      title: song.manifest.title,
    };
    if (requested.kind === "study") openStudy(selected, requested.lessonId);
    else openSing(selected);
  }
  const syncLocation = () => {
    clearPendingLearning();
    // A fragment history traversal emits both events. Reconcile it once so a
    // resumed capture never mounts twice for one browser action.
    if (lastLocation === location.href) return;
    const existingNav = readNavState();
    if (existingNav) {
      navDepth = existingNav.index;
    } else {
      navDepth += 1;
      stampNavState(navDepth, true);
    }
    lastLocation = location.href;
    const nextView = appView(location.hash);
    if (view() === "publish" && nextView !== "publish") {
      setComposerInitialVideo(undefined);
      composerRuntime.viewClosed();
    }
    setView(nextView);
    setFragment(location.hash);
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
  function navigateLearning(href: string) {
    const requested = activityRoute(new URL(href, location.origin));
    if (requested.kind !== "study" && requested.kind !== "sing") {
      location.assign(fragmentNavigationHref(href, new URL(location.href)));
      return;
    }
    const song = feed()?.posts.find(
      (item) => item.manifest.postId === requested.postId,
    );
    const caps = capabilities();
    if (
      !song ||
      !(requested.kind === "study" ? caps?.study : karaokeAvailable(caps)) ||
      settling()
    )
      return;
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
    () => !walletPage && Boolean(boot() && feed() && capabilitiesReady() && sessionReady()),
    (ready) => {
      if (!ready) return;
      // Resolve the initial URL once, after all parallel reads have committed.
      if (opening()) {
        if (openingFailed() || committedGen !== bootGeneration) return;
        syncActivity();
        setOpening(false);
        return;
      }
      const pending = pendingLearning;
      pendingLearning = undefined;
      // The browser can change the address before its navigation event runs.
      if (pending?.from === location.href) navigateLearning(pending.href);
    },
  );
  function navigateInApp(href: string) {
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
  async function refreshSession() {
    const request = ++sessionRead;
    const before = session();
    let next: CommunitySessionView | null = null;
    let confirmedAnonymous = false;
    // An unanswered first read must not leave the page waiting. A practice link
    // brings its own signal, and a known session is never dropped for being slow.
    const limit = !opening() && !before && sessionStatus() !== "ready"
      ? new AbortController() : undefined;
    const timer = limit && setTimeout(() => limit.abort(), readBudgetMs);
    try {
      const result = await get<CommunitySessionView>("/api/session",
        opening() ? firstRead : limit && { signal: limit.signal });
      if (result?.authenticated === true) next = result;
    } catch (failure) {
      confirmedAnonymous = failure instanceof CommunityRequestError && failure.status === 401;
    } finally {
      clearTimeout(timer);
    }
    if (request !== sessionRead) return;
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
    setSession(next);
    setSessionStatus(ready ? "ready" : "unavailable");
    membership.sync();
    if (next && capabilities()?.rewards && !walletPage) void loadRewardOffers();
    else if (!next) {
      offersRequest++;
      setRewardOffers(null);
    }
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
    readonly avatarUrl?: string;
    readonly coverUrl?: string;
    readonly posts?: unknown;
    readonly livePosts?: unknown;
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
          ),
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
    handleDisplayNameSync.reset();
    savedKaraokeHistory.clear();
    offersRequest++;
    setRewardOffers(null);
    setHistoryGeneration((value) => value + 1);
    if (options.clearCapabilities) {
      setCapabilities(null);
      setCapabilitiesReady(false);
    }
    if (options.clearPublic) {
      committedGen = 0;
      setBoot(null);
      setFeed(null);
      setName("");
      setCommunityAvatar(undefined);
      setCommunityCover(undefined);
      setDescription("");
      setReportUrl(undefined);
      document.title = "Community";
    }
  }
  // Reads of the feed overlap. One that began before the one on show is the
  // older, and would bring back what that replaced. Songs and broadcasts are
  // also read apart, so each keeps its own place in the one count of reads.
  let feedReads = 0,
    feedShown = 0,
    liveShown = 0,
    liveReadOpen = false,
    liveDueAt = 0,
    liveMissingUntil = 0,
    feedReadsOpen = 0,
    feedDueAt = 0;
  // Set while the songs are out of sight, so whoever comes back to them does
  // not wait for them to be due.
  let feedLeft = false;
  /** What is on show is read again once it is this old. */
  const FEED_FRESH_MS = 15_000;
  async function readFeed(): Promise<CommunityFeed> {
    feedReadsOpen++;
    try {
      // One that never answers must not stop every later read.
      return await get<CommunityFeed>("/api/feed", { timeoutMs: 30_000 });
    } finally {
      feedReadsOpen--;
      feedDueAt = performance.now() + FEED_FRESH_MS;
    }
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
      feedDueAt = performance.now() + FEED_FRESH_MS;
    }
    if (live) liveShown = read;
    const { livePosts, ...rest } = next;
    const broadcasts = live ? livePosts : before?.livePosts;
    const shown = renewFeed(found, {
      ...rest,
      posts: songs || !before ? next.posts : before.posts,
      ...(broadcasts ? { livePosts: broadcasts } : {}),
    });
    setFeed(shown);
    return shown;
  }
  /** Broadcasts alone: a small read that waits for no chain. */
  async function readLive() {
    const read = ++feedReads;
    liveReadOpen = true;
    // A failed read waits as long as the songs do, which bring them as well.
    let wait = FEED_FRESH_MS;
    // A server from before this read refuses it, and reads the chain first.
    let missing = false;
    try {
      const response = await fetch("/api/live/posts", {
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
    // The videos are read without this answer, so it is no reason to read
    // them again under whoever is watching.
    membership.sync();
    if (session() && caps?.rewards && !walletPage) void loadRewardOffers();
    else {
      offersRequest++;
      setRewardOffers(null);
    }
  }
  async function refreshCapabilities(gen: number) {
    const request = ++capabilitiesRead;
    let resolved: CommunityCapabilities | null = null;
    try {
      const caps = await get<CommunityCapabilities>("/api/capabilities", opening() ? firstRead : undefined);
      if (request !== capabilitiesRead || gen !== bootGeneration) return;
      resolved =
        caps &&
        typeof caps === "object" &&
        caps.schema === "pirate.community-capabilities/1"
          ? caps
          : null;
    } catch {
      if (request !== capabilitiesRead || gen !== bootGeneration) return;
      // Unknown or failed capabilities fail closed without blocking public reads.
      resolved = null;
    }
    if (request !== capabilitiesRead || gen !== bootGeneration) return;
    stagedCapabilities = { gen, caps: resolved, ready: true };
    if (committedGen === gen) {
      commitCapabilities(gen, resolved);
    } else if (error()) {
      setCapabilities(null);
      setCapabilitiesReady(true);
      offersRequest++;
      setRewardOffers(null);
    }
  }
  async function loadPublicCommunity(gen: number) {
    const read = ++feedReads;
    const [config, community] = await Promise.all([
      get<CommunityClientConfig>("/.well-known/pirate-client.json", opening() ? firstRead : undefined),
      get<PublicCommunityPayload>("/api/public/community", opening() ? firstRead : undefined),
    ]);
    if (
      !config ||
      typeof config !== "object" ||
      config.schema !== "pirate.community-client-config/1" ||
      config.canonicalOrigin !== location.origin ||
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
      const rawFeed = await get<CommunityFeed>("/api/feed", opening() ? firstRead : undefined);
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
    if (gen !== bootGeneration) return;
    const switched =
      boot() !== null && boot()!.communityId !== config.communityId;
    const stagedReady =
      stagedCapabilities !== null &&
      stagedCapabilities.gen === gen &&
      stagedCapabilities.ready;
    if (switched) {
      clearScopedState({
        clearPublic: false,
        clearCapabilities: !stagedReady,
      });
    }
    committedGen = gen;
    setBoot(config);
    setName(community.name);
    setReportUrl(typeof community.reportUrl === "string" ? community.reportUrl : undefined);
    setCommunityAvatar(
      community.avatarUrl === "/api/public/community/avatar.jpg" ? community.avatarUrl : undefined,
    );
    setCommunityCover(
      community.coverUrl === "/api/public/community/cover.jpg" ? community.coverUrl : undefined,
    );
    setDescription(
      typeof community.description === "string" ? community.description : "",
    );
    document.title = community.name;
    const shown = showFeed(read, posts);
    setError(false);
    if (stagedReady) {
      commitCapabilities(gen, stagedCapabilities!.caps);
    } else {
      membership.sync();
    }
    if (!walletPage && !opening()) {
      const requested = activityRoute(new URL(location.href));
      const capsNow = stagedReady ? stagedCapabilities!.caps : capabilities();
      const capsReadyNow = stagedReady || capabilitiesReady();
      if (requested.kind === "none" || (capsReadyNow && sessionReady())) {
        syncActivity(shown, capsNow);
      }
    }
  }
  async function refresh(options: { clearStatusOnSuccess?: boolean } = {}) {
    const gen = ++bootGeneration;
    stagedCapabilities = { gen, caps: null, ready: false };
    setBootPending(true);
    setPublicRefreshing(true);
    setError(false);
    setLoadError(null);
    const sessionTask = refreshSession();
    void refreshCapabilities(gen);
    try {
      await loadPublicCommunity(gen);
      if (gen === bootGeneration && options.clearStatusOnSuccess) {
        setStatus("");
        setStatusError(false);
      }
    } catch (failure) {
      if (gen === bootGeneration) {
        if (failure instanceof IdentityValidationError) {
          stagedCapabilities = null;
          clearScopedState({ clearPublic: true, clearCapabilities: true });
        }
        setError(true);
        setLoadError(
          failure instanceof Error
            ? failure.message
            : "The community is temporarily unavailable. Please try again.",
        );
      }
    } finally {
      if (gen === bootGeneration) setBootPending(false);
      await sessionTask;
      if (gen === bootGeneration) setPublicRefreshing(false);
    }
  }
  let offersRequest = 0;
  async function loadRewardOffers() {
    const current = ++offersRequest;
    const offers = await get<RewardAvailableOffers>("/api/rewards/offers", {
      timeoutMs: 10000,
    }).catch(() => null);
    if (current === offersRequest) setRewardOffers(offers);
  }
  async function run(action: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setStatusError(false);
    try {
      await action();
    } catch (failure) {
      setStatusError(true);
      setStatus(
        failure instanceof Error
          ? failure.message
          : "This step could not complete.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function signInOnce(
    mega: Awaited<ReturnType<typeof moss>>,
    attempt: number,
  ) {
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    setSignInSheet(null);
    const account = await signInGuard.awaitActive(attempt, mega.connect());
    if (account?.status === "cancelled") throw new SignInCancelledByUser();
    if (!account?.address) throw new Error("Couldn’t sign in. Try again.");
    // Plain SIWE, or the V4 sign-in: one SIWE text that is both the sign-in
    // and the standing publication permission. Either is signed as text.
    const challenge = await signInGuard.awaitActive(
      attempt,
      post<{
        id: string;
        message: string;
        kind?: "sign-in-v4";
      }>("/api/auth/challenge", { address: account.address }),
    );
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    setSignInSheet(null);
    const signed = await signInGuard.awaitActive(
      attempt,
      mega.signMessage(challenge.message),
    );
    if (signed.status === "cancelled") throw new SignInCancelledByUser();
    if (signed.status !== "success" || !signed.signature)
      throw new Error("Couldn’t sign in. Try again.");
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    setSignInSheet("working");
    await post("/api/auth/verify", {
      id: challenge.id,
      signature: signed.signature,
    });
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    // Only the session here: the page (and any Study link) opens once, after
    // the permission below is settled.
    await refreshSession();
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    if (!session()) throw new Error("Couldn’t sign in. Try again.");
  }
  function openPendingSignInLearning() {
    const target = pendingSignInLearning;
    pendingSignInLearning = undefined;
    if (target?.from === location.href) navigateLearning(target.href);
  }
  function startFreshSignIn() {
    return run(async () => {
      pendingSignInLearning = undefined;
      await signIn();
    });
  }
  async function signIn() {
    if (!signInAvailable()) {
      // A session still loading is not a sign-in failure.
      if (boot() && !sessionReady()) return;
      pendingSignInLearning = undefined;
      setSignInError(null);
      setSignInSheet("unavailable");
      return;
    }
    const attempt = signInGuard.start();
    if (sessionStatus() === "unavailable") {
      try {
        await signInGuard.awaitActive(attempt, refreshSession());
      } catch (failure) {
        if (failure instanceof SignInCancelledByUser) return;
        throw failure;
      }
      if (sessionStatus() !== "ready") throw new Error(sessionRetryMessage);
      if (session()) {
        setSignInSheet(null);
        setSignInError(null);
        openPendingSignInLearning();
        return;
      }
    }
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    toast.clear();
    setSignInError(null);
    setSignInSheet(null);
    setSettling(true);
    membership.sync();
    try {
      await settleSignIn(attempt);
    } catch (failure) {
      if (failure instanceof SignInCancelledByUser || !signInGuard.isActive(attempt)) {
        pendingSignInLearning = undefined;
        return;
      }
      setSignInError("Couldn’t sign in. Try again.");
      setSignInSheet("failed");
      return;
    } finally {
      if (signInGuard.isActive(attempt)) {
        setSettling(false);
        membership.sync();
      }
    }
    if (signInGuard.isActive(attempt) && pendingSignInLearning) {
      // Navigation reads the committed settling state.
      flush();
      openPendingSignInLearning();
    }
  }
  async function settleSignIn(attempt: number) {
    setSignInSheet(null);
    const mega = await signInGuard.awaitActive(attempt, moss());
    await signInOnce(mega, attempt);
    // Results are always public. A session still reads "off" when an old
    // withdrawal is on record, or when a slow check meant this sign-in was not
    // yet recorded as the publication permission. Either way, clear any old
    // withdrawal and sign the same text once more. If that check is still
    // unavailable, stay signed in; signing in again later completes it.
    const current = session();
    let declined = false;
    if (current?.publicResults === "off") {
      const cleared = await signInGuard.awaitActive(
        attempt,
        post("/api/learning/public-results/on", {}, current.csrf).then(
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
          await signInOnce(mega, attempt);
        } catch (error) {
          if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
          declined = error instanceof SignInCancelledByUser;
        }
      }
    }
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    if (!declined) setSignInSheet("working");
    await refresh();
    if (!signInGuard.isActive(attempt)) throw new SignInCancelledByUser();
    if (!session()) {
      throw new Error("Couldn’t sign in. Try again.");
    }
    setSignInSheet(null);
    setSignInError(null);
    toast.success("Signed in. Choose a song to study or sing.");
  }
  // Owner-only publishing has no creator connection step. Preserved creator
  // connection routes stay on the server for the deferred integration.

  // Home's list and its code are asked for beside the settings, not after
  // them. Nothing of the list is shown until the settings say it may be.
  if (
    !walletPage && !opening() && initialDance.kind === "none" &&
    location.pathname === "/" && view() === "home"
  ) {
    void import("../media/home-feed.tsx").catch(() => undefined);
    const answer = fetch("/api/media/feed", { credentials: "same-origin" });
    answer.catch(() => undefined);
    earlyVideos = { answer, at: performance.now() };
  }
  // Initial boot does not hold the user-action busy flag so startup never spins Post.
  void refresh({ clearStatusOnSuccess: true });
  const feedRefreshTimer = setInterval(() => {
    if (walletPage || !boot() || !feed()) return;
    if (
      opening() || learningRoute() || document.visibilityState === "hidden" ||
      !["home", "community", "songs"].includes(view())
    ) {
      feedLeft = true;
      liveDueAt = liveMissingUntil;
      return;
    }
    if (!liveReadOpen && performance.now() >= liveDueAt) void readLive();
    if (
      feedReadsOpen > 0 ||
      (!feedLeft && (bootPending() || performance.now() < feedDueAt))
    ) return;
    feedLeft = false;
    const read = ++feedReads;
    void readFeed().then((posts) => {
      if (
        posts.schema === "pirate.community-feed/1" &&
        posts.communityId === boot()?.communityId
      )
        showFeed(read, posts);
    }).catch(() => undefined);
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
  const savedStudyHistory = createSavedStudyHistory(historySession, () => {
    const auth = historySession(),
      state = profileIntegration.state().view;
    return auth &&
      state.kind === "ready" &&
      state.owner.communityId === auth.communityId &&
      state.owner.profile.authorId === auth.authorId
      ? { ...auth, accountId: state.owner.accountId }
      : null;
  });
  const savedKaraokeHistory = createSavedKaraokeHistory(() => {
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
  });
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
  const hostOnly = createMemo<HostSession | null>((prior) => {
    const next: HostSession | null = session();
    if (!next?.liveHost || settling() || view() !== "publish" || canOpenComposer()) return null;
    // An unchanged read must not interrupt the camera. Changed authority must
    // dispose the old checkout, including its wallet listeners and pending reads.
    return prior && prior.csrf === next.csrf && prior.authorId === next.authorId &&
      prior.mossAddress === next.mossAddress && prior.livePaid === next.livePaid ? prior : next;
  });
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
    if (!config || !current || !accountId || !caps || !songs || !allowed) {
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
    };
  };
  const composerBootstrapFailed = () =>
    !bootPending() && error() && (!boot() || !feed());
  const composerUnavailable = (): ComposerUnavailableState | null => {
    if (composerBootstrapFailed()) {
      return {
        tone: "retryable",
        title: "Couldn’t load this community",
        description:
          loadError() ||
          status() ||
          "The community is temporarily unavailable. Please try again.",
        actionLabel: "Try again",
        actionDisabled: publicRefreshing() || bootPending(),
        onAction: () => {
          setLoadError(null);
          setStatus("");
          setStatusError(false);
          void refresh({ clearStatusOnSuccess: true });
        },
      };
    }
    if (
      !bootPending() &&
      sessionReady() &&
      capabilitiesReady() &&
      boot() &&
      !session()
    ) {
      return {
        tone: "blocked",
        title: "Sign in to post a song",
        description: "Sign in to open the song composer.",
        actionLabel: capabilities()?.signIn === true ? "Sign in" : undefined,
        actionDisabled: busy() || settling(),
        onAction:
          capabilities()?.signIn === true ? () => void startFreshSignIn() : undefined,
      };
    }
    if (
      !bootPending() &&
      sessionReady() &&
      capabilitiesReady() &&
      boot() &&
      session() &&
      !canOpenComposer()
    ) {
      return {
        tone: "blocked",
        title: "Publishing isn’t available",
        description:
          "Song publishing is currently unavailable in this community.",
        actionLabel: "Try again",
        actionDisabled: publicRefreshing() || bootPending(),
        onAction: () => {
          setStatus("");
          void refresh({ clearStatusOnSuccess: true });
        },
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
          description:
            "Your community profile is temporarily unavailable. Try again.",
          actionLabel: "Try again",
          actionDisabled: false,
          onAction: () => {
            void profileIntegration.controller()?.load();
          },
        };
      }
      if (profileView.kind === "anonymous") {
        return {
          tone: "blocked",
          title: "Sign in required",
          description: "Sign in again to open the song composer.",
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
  // One application Solid owner, lazily loaded when publishing is needed.
  const appOwner = getOwner();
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
                profileIntegration.state().view.kind === "loading"),
            refreshFeed: async () => {
              const owner = scope.runtime();
              if (!owner) return;
              // Never joins a poll: one that is open may predate the post.
              const read = ++feedReads;
              const posts = await readFeed();
              if (!owner.active()) return;
              if (
                posts.schema !== "pirate.community-feed/1" ||
                posts.communityId !== owner.owner.communityId ||
                !isValidFeedPosts(posts.posts)
              )
                throw new Error("The published feed changed community.");
              showFeed(read, posts);
            },
          }),
        );
        setComposerModule(() => mod);
        setComposerScopeInstance(() => scope);
      },
      () => {
        if (composerDisposed) return;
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
  // It is large. Whoever opens it gets it at once. A member who may post gets
  // it ahead of that, once Home's first video shows and the page is idle, or
  // after 15 seconds if it never shows. A visitor never does.
  createEffect(
    () => {
      if (view() === "publish") return "now";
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
        const idle = requestIdleCallback(() => ensureComposerLoaded());
        return () => cancelIdleCallback(idle);
      }
      const later = setTimeout(ensureComposerLoaded, 1_000);
      return () => clearTimeout(later);
    },
  );
  const [memberState, setMemberState] = createSignal<MembershipState>({
    ownerKey: null, join: null, joining: false, joinUncertain: false, error: null,
  }, { ownedWrite: true });
  let joinIntent = 0;
  const membershipSupported = () =>
    Boolean(boot() && capabilities() !== null && capabilities()?.membership !== false);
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
      profileIntegration.controller()?.clear(); handleDisplayNameSync.reset(); savedKaraokeHistory.clear();
      setHistoryGeneration(value => value + 1);
      setSession(null); setStatus("Sign in again to check your membership.");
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
      if (capabilities()?.signIn !== true) { setStatus("Sign in is unavailable."); return; }
      await startFreshSignIn();
    }
    if (intent !== joinIntent || boot()?.communityId !== community || !session()) return;
    membership.sync();
    await membership.join();
  }
  const shellMembership = () => {
    if (!membershipSupported()) return undefined;
    const current = memberView(), joined = acceptedJoin(current);
    const blocked = current.join?.state === "blocked" ? current.join : undefined;
    return {
      joined,
      checking: current.joining || settling(),
      unknown: !joined && (current.joinUncertain || (!!session() && !current.join)),
      blocked: !session() && capabilities()?.signIn !== true,
      label: !session() && capabilities()?.signIn !== true ? "Unavailable" :
        blocked || current.joinUncertain ? "Check membership" : "Join",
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
    return !walletPage && config && current
      ? JSON.stringify([config.communityId, current.authorId]) : null;
  };
  const [handleState, setHandleState] = createSignal<HandleStepState>(
    emptyHandleStep(null), { ownedWrite: true });
  const handleOfferedKey = (owner: string) => "pirate.handle-offered/1:" + owner;
  const handleStep = createHandleStep({
    owner: handleOwner,
    names: createPirateNamesHttp({
      fetch: (input, init) => fetch(input, init),
      csrf: () => session()?.csrf ?? null,
    }),
    newKey: () => crypto.randomUUID(),
    changed: setHandleState,
    offered: (owner) => {
      try { return localStorage.getItem(handleOfferedKey(owner)) !== null; } catch { return true; }
    },
    markOffered: (owner) => {
      try { localStorage.setItem(handleOfferedKey(owner), "1"); } catch { /* offer stays once per load */ }
    },
  });
  createEffect(() => handleOwner(), () => handleStep.sync());
  // Posting or going live (the composer), Study, Karaoke and a Dance take are
  // public. Entering one without a handle opens the sheet with no close.
  const publicFlow = () => {
    const dance = dancing();
    return view() === "publish" || studying() !== null || singing() !== null ||
      (dance.kind === "dance" && (dance.route.kind === "song" || dance.route.kind === "post"));
  };
  createEffect(
    () => [publicFlow(), needsHandle(handleState())] as const,
    ([flow, needed]) => {
      if (flow && needed) void handleStep.open("required");
      else if (!flow) handleStep.release();
    },
  );
  onCleanup(() => handleStep.dispose());

  const [authorProfileRefresh, setAuthorProfileRefresh] = createSignal(0);
  const handleDisplayNameSync = createHandleDisplayNameSync({
    onSynced: () => setAuthorProfileRefresh((value) => value + 1),
  });
  createEffect(
    () => ({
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
    (input) => {
      void handleDisplayNameSync.sync({
        ...input,
        controller: profileIntegration.controller(),
      });
    },
  );
  onCleanup(() => handleDisplayNameSync.reset());

  const profileSignIn = async () => {
    await startFreshSignIn();
    if (!session()) throw new Error("Sign in was not completed.");
    await profileIntegration.controller()?.load();
  };
  const profileLogout = async () => {
    const current = session();
    if (!current || busy() || settling())
      throw new Error("Sign out is unavailable.");
    clearPendingLearning();
    setBusy(true);
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    joinIntent++; membership.clear();
    profileIntegration.controller()?.clear();
    handleDisplayNameSync.reset();
    savedKaraokeHistory.clear();
    try {
      toast.clear();
      await post("/api/logout", {}, current.csrf);
      setSession(null);
      actionOwner.clear();
      toast.info("Signed out.");
    } finally {
      setBusy(false);
      // The private owner controller resolves a lost response on its next read;
      // no account/wallet is inferred from the transport outcome.
      await profileIntegration.controller()?.load();
    }
  };
  const recheckDanceSession = () => {
    if (!walletPage && dancing().kind !== "none" && boot() && !busy() &&
      !settling() && document.visibilityState !== "hidden") void refreshSession();
  };
  const recheckRestoredHost = (event: PageTransitionEvent) => {
    if (event.persisted && boot() && hostOnly()) void refreshSession();
  };
  window.addEventListener("pageshow", recheckRestoredHost);
  window.addEventListener("focus", recheckDanceSession);
  window.addEventListener("pageshow", recheckDanceSession);
  document.addEventListener("visibilitychange", recheckDanceSession);
  onCleanup(() => {
    window.removeEventListener("pageshow", recheckRestoredHost);
    window.removeEventListener("focus", recheckDanceSession);
    window.removeEventListener("pageshow", recheckDanceSession);
    document.removeEventListener("visibilitychange", recheckDanceSession);
  });
  const [chooseHandleLoaded, setChooseHandleLoaded] = createSignal(false);
  let handleReturnFocus: HTMLElement | undefined;
  createEffect(
    () => handleState().mode !== null,
    (open) => {
      if (!open) return;
      if (document.activeElement instanceof HTMLElement) handleReturnFocus = document.activeElement;
      setChooseHandleLoaded(true);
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
  const accountAvatarSrc = () => {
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
  };
  const videoHome = () => boot()?.publicVideo === true;
  // Only the first answer is waited for here: a community that could not be
  // read shows its own page, which says so and can try again.
  const homeWaiting = () => !boot() && bootPending() && bootGeneration === 1;
  const fullScreenHome = () =>
    !walletPage && !practiceOpen() && view() === "home" &&
    (videoHome() || homeWaiting());
  // Home opens on the video it was left on.
  let lastVideo: string | undefined;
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
    (capabilities()?.publicVideo ?? boot()?.publicVideo) &&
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
        }
      : null;
  });
  const onVideoRemoved = (id: string) => {
    if (lastVideo === id) lastVideo = undefined;
    keptVideos.drop(id);
    setVideoFeedVersion((value) => value + 1);
  };
  const ownerVideos = () => (
    <OwnerVideos
      authorityKey={`${boot()?.communityId}:${profileIntegration.authorityKey()}`}
      accountId={profileIntegration.ownerAccountId() ?? ""}
      csrf={() => session()?.csrf ?? ""}
      onWithdrawn={onVideoRemoved}
    />
  );
  const settingsServices = {
    get privateHistory() {
      return savedKaraokeHistory.available()
        ? savedKaraokeHistory.download
        : savedStudyHistory.available()
          ? savedStudyHistory.download
          : undefined;
    },
    get publicResults() {
      return props.integrations?.accountSettings
        ? () => props.integrations!.accountSettings!(featureContext())
        : undefined;
    },
    get recordings() {
      return showOwnerVideos() ? ownerVideos : undefined;
    },
  };
  const feedActivities = (postId: string): readonly FeedActivity[] => {
    const dance = danceNavigation();
    return [
      ...(capabilities()?.study === true
        ? [{ id: "study" as const, label: "Study", open: () => navigateLearning(`/?study=${postId}`) }]
        : []),
      ...(karaokeAvailable(capabilities())
        ? [{ id: "karaoke" as const, label: "Karaoke", open: () => navigateLearning(`/?sing=${postId}`) }]
        : []),
      ...(dance && dance.available(postId)
        ? [{ id: "dance" as const, label: "Dance", open: () => dance.open(dance.postHref(postId)) }]
        : []),
    ];
  };
  const homePage = () => (
    <Show
      when={videoHome() ? boot()?.communityId : undefined}
      keyed
      fallback={<HomeWaiting />}
    >
      {(communityId) => (
        <DeferredFeatureBoundary
          feature="Videos"
          asMain
          loadingFallback={<HomeWaiting />}
          exitLabel="Browse songs"
          onExit={() => navigateInApp("/#/community")}
        >
          <LazyHomeFeed
            communityId={communityId}
            songs={feed()?.posts ?? []}
            livePosts={feed()?.livePosts}
            activities={feedActivities}
            navigate={navigateInApp}
            startAt={lastVideo}
            kept={keptVideos}
            transport={videoTransport}
            onShown={() => setHomeShown(true)}
            onVideo={(id) => { lastVideo = id; }}
            moreBelowHeader={!session() && signInAvailable()}
            moderation={videoModeration()}
            onRevoked={onVideoRemoved}
            refreshKey={videoFeedVersion()}
          />
        </DeferredFeatureBoundary>
      )}
    </Show>
  );
  return (
    <CommunityAppShell
      storeComingSoon
      communityAvatarSrc={communityAvatar()}
      name={name()}
      communityId={boot()?.communityId ?? ""}
      publicProfileAuthor={publicProfileAuthor(fragment())}
      ownPublicProfile={publicProfileAuthor(fragment()) === session()?.authorId}
      view={!videoHome() && view() === "community" ? "home" : view()}
      fullScreen={fullScreenHome()}
      walletPage={walletPage}
      practiceOpen={practiceOpen()}
      signedIn={!!session()}
      ready={!!boot()}
      busy={busy() || settling()}
      canSignIn={signInAvailable() && !liveWatchPostId()}
      accountHandle={accountHandle()}
      accountAvatarSrc={accountAvatarSrc()}
      composing={view() === "publish" && (canOpenComposer() || Boolean(boot() && !settling() && session()?.liveHost === true))}
      onSignIn={() => void startFreshSignIn()}
    >
      <Show when={handleState().mode !== null || chooseHandleLoaded()}>
        <DeferredFeatureBoundary
          feature="Handle picker"
          loadingFallback={null}
          exitLabel="Close"
          onExit={() => {
            setChooseHandleLoaded(false);
            handleStep.close();
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazyChooseHandle
            state={handleState()}
            returnFocus={() => handleReturnFocus?.isConnected ? handleReturnFocus : undefined}
            onInput={(label) => handleStep.input(label)}
            onSubmit={() => void handleStep.submit()}
            onClose={() => handleStep.close()}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={walletPage}>
        <WalletPage
          pathname={location.pathname}
          session={settling() ? null : session()}
          ready={sessionReady()}
          rewards={capabilities()?.rewards ?? (capabilities() ? false : null)}
          rewardsReady={capabilitiesReady()}
          status={status()}
          canSignIn={signInAvailable()}
          busy={busy() || settling()}
          onSignIn={() => void startFreshSignIn()}
        />
      </Show>
      <Show when={dancing().kind !== "none"}>
        <DeferredFeatureBoundary
          feature="Dance"
          asMain
          loadingLabel="Loading Dance…"
          exitLabel="Back to community"
          onExit={closeDance}
        >
          <DancePublicationAvailable value={videoPublishing}>
            <LazyDancePageMount
              communityId={boot()?.communityId ?? ""}
              route={dancing()}
              session={danceSession}
              capability={selectedDanceCapability(
                capabilities(),
                boot()?.communityId ?? "",
              )}
              loading={!boot() || !capabilitiesReady()}
              onCreateDance={
                videoPublishing() ? openNewDanceComposer : undefined
              }
              onOpenQueue={() => openDance({ kind: "queue" })}
              onBack={closeDance}
              onSignIn={() => void startFreshSignIn()}
              onReview={(review) =>
                openDance({ kind: "review", reviewId: review.reviewId })
              }
              onManage={(reviewId) => openDance({ kind: "review", reviewId })}
              onAccessLost={danceAccessLost}
            />
          </DancePublicationAvailable>
        </DeferredFeatureBoundary>
      </Show>
      <Show when={learningRoute()}>
        <DeferredFeatureBoundary
          feature={learningRoute()?.kind === "sing" ? "Karaoke" : "Study"}
          asMain
          exitLabel="Back to community"
          onExit={closeStudy}
          class="live-study-overlay flex items-center justify-center px-5 py-8"
          loadingFallback={
            <div class="live-study-overlay">
              <Show
                when={learningRoute()?.kind === "sing"}
                fallback={
                  <StudyRouteLoadingState
                    label="Loading Study"
                    onExit={closeStudy}
                  />
                }
              >
                <KaraokeRouteLoadingState
                  label="Loading karaoke"
                  onExit={closeStudy}
                />
              </Show>
            </div>
          }
        >
          <LazyLearningPageMount
            communityId={boot()?.communityId ?? ""}
            route={learningRoute()}
            artworkSrc={learningArtwork()}
            account={learningAccount()}
            csrf={session()?.csrf ?? ""}
            wallet={mossWallet}
            serviceMode={capabilities()?.learningServiceMode}
            privateKaraoke={
              capabilities()?.membership === false &&
              capabilities()?.learningServiceMode === "internal"
            }
            studyRuntime={capabilities()?.studyRuntime}
            signInPermission={learningPermission()}
            actions={actionOwner}
            historyGeneration={historyGeneration()}
            onKaraokeHistory={(ticket, generation) => {
              if (generation !== historyGeneration()) return;
              if (ticket) savedKaraokeHistory.remember(ticket, generation);
              else savedKaraokeHistory.clear();
            }}
            onExit={closeStudy}
            onConnect={() => void startFreshSignIn()}
            studyLessonAtMount={(postId) => {
              const route = activityRoute(new URL(location.href));
              return route.kind === "study" && route.postId === postId ? route.lessonId : undefined;
            }}
            onLessonOpened={(lessonId, runtime) => {
              const current = studying();
              const previous = activityRoute(new URL(location.href));
              if (!current || previous.kind !== "study" || previous.postId !== current.postId) return;
              savedKaraokeHistory.clear();
              savedStudyHistory.remember(lessonId, current.postId);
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
        <div class="live-study-overlay">
          <PracticeOpening
            karaoke={initialPractice.kind === "sing"}
            failed={openingFailed()}
            onExit={closeStudy}
          />
        </div>
      </Show>
      <Show when={!walletPage && !practiceOpen() && paymentPage()} keyed>
        {page => <DeferredFeatureBoundary feature="Live storage" loadingFallback={null}
            exitLabel="Back to community" onExit={() => navigateInApp("/#/community")}>
          <LazyLivePaymentPage route={page.route} community={page.community} session={session()}
            signIn={() => void startFreshSignIn()} leave={() => navigateInApp("/#/community")} />
        </DeferredFeatureBoundary>}
      </Show>
      <Show when={!walletPage && !practiceOpen() && !paymentPage()}>
        <Show when={status()}>
          <p
            class={`live-status${statusError() ? " live-error" : ""}${fullScreenHome() ? " live-status-over" : ""}`}
            role="status"
            aria-live="polite"
          >
            {status()}
          </p>
        </Show>
        <Show
          when={
            loadError() &&
            !fullScreenHome() &&
            !(["home", "community"].includes(view()) && !feed() && !bootPending()) &&
            !(view() === "publish" && composerBootstrapFailed())
          }
        >
          <p
            class="live-status live-error"
            role="status"
            aria-live="polite"
          >
            {loadError()}
          </p>
          <Show when={feed()}>
            <Button
              variant="outline"
              disabled={publicRefreshing() || busy()}
              onClick={() => void refresh({ clearStatusOnSuccess: true })}
            >
              Try again
            </Button>
          </Show>
        </Show>
        <Show when={routeNotice()}>
          <p
            role="status"
            class={`px-5 py-3 text-sm${fullScreenHome() ? " live-status-over" : ""}`}
          >
            {routeNotice()}{" "}
            <a href="/#/songs" onClick={closeStudy}>
              Browse songs
            </a>
          </p>
        </Show>
        <MountedCommunityProfiles
          integration={profileIntegration}
          session={settling() ? null : session()}
          view={view()}
          hash={fragment()}
          communityId={boot()?.communityId ?? ""}
          authorityKey={
            authorProfileRefresh() > 0
              ? `${session()?.csrf ?? "anonymous"}:${authorProfileRefresh()}`
              : (session()?.csrf ?? "anonymous")
          }
          authorIds={feed()?.posts.map((song) => song.manifest.authorId) ?? []}
          navigate={(href) =>
            location.assign(
              fragmentNavigationHref(href, new URL(location.href)),
            )
          }
          signIn={profileSignIn}
          logout={profileLogout}
          canSignIn={signInAvailable()}
          canSignOut={!!session() && !settling()}
          canGetHandle={canGetHandle(handleState())}
          getHandle={() => void handleStep.open("profile")}
          learningPolicy={capabilities()?.learningPolicy}
          onProfileSaved={() => setAuthorProfileRefresh((value) => value + 1)}
          services={settingsServices}
          privateDance={() =>
            session() && !settling()
              ? props.integrations?.privateDance?.(featureContext())
              : undefined
          }
        >
          {(authors) => (
            <CommunityPages
              view={view()}
              home={fullScreenHome() ? homePage : undefined}
              hash={fragment()}
              name={name()}
              avatarSrc={communityAvatar()}
              bannerSrc={communityCover()}
              description={description()}
              reportUrl={reportUrl()}
              communityId={boot()?.communityId ?? ""}
              feed={feed()}
              session={session()}
              sessionPending={!sessionReady()}
              accountHandle={accountHandle()}
              accountAvatarSrc={accountAvatarSrc()}
              settling={settling()}
              busy={busy()}
              error={error()}
              feedErrorMessage={loadError()}
              study={Boolean(boot() && capabilities()?.study === true)}
              karaoke={Boolean(boot() && karaokeAvailable(capabilities()))}
              publisher={canPublishSong()}
              liveHost={Boolean(boot() && !settling() && session()?.liveHost === true)}
              canSignIn={signInAvailable()}
              rewards={Boolean(boot() && capabilities()?.rewards === true)}
              offers={rewardOffers()}
              integrations={{
                ...props.integrations,
                version: 1,
                postAuthors: authors,
                danceNavigation: danceNavigation(),
                danceSongSwitch: danceSongSwitch(),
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
                      publicFeed: () => (
                        <DeferredFeatureBoundary
                          feature="Community videos"
                          loadingFallback={null}
                        >
                          <LazyPublicVideoFeedSection
                            refreshKey={videoFeedVersion()}
                            moderation={videoModeration()}
                            onRevoked={onVideoRemoved}
                          />
                        </DeferredFeatureBoundary>
                      ),
                    }
                  : {}),
              }}
              context={featureContext}
              onBack={backFromSong}
              onNavigate={navigateInApp}
              onLearningLink={navigateLearning}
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
                  savedKaraokeHistory.clear();
                  toast.clear();
                  await post("/api/logout", {}, current.csrf);
                  setSession(null);
                  actionOwner.clear();
                  toast.info("Signed out.");
                })
              }
              onRefresh={() => void refresh({ clearStatusOnSuccess: true })}
              onDownload={
                learningActions()
                  ? () =>
                      void run(async () => {
                        const actions = learningActions();
                        if (!actions) return;
                        await actions.download();
                        if (actionOwner.current() === actions)
                          setStatus("Private history downloaded.");
                      })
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
              composer={() => (
                <Show
                  when={hostOnly()}
                  keyed
                  fallback={
                    <Show
                      when={composerReady()}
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
                                error
                                headingLevel="h1"
                                tone={failure().tone}
                                title={failure().title}
                                description={failure().description}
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
                      {(ready) => {
                        const Host = ready().mod.CommunityComposerHost;
                        return (
                          <Host
                            open={view() === "publish"}
                            scope={ready().scope}
                            unavailable={composerUnavailable}
                            videoEnabled={videoPublishing()}
                            initialVideo={composerInitialVideo()}
                            onMediaPosted={() => {
                              setComposerInitialVideo(undefined);
                              setVideoFeedVersion((value) => value + 1);
                            }}
                            onOpenChange={(open) => {
                              if (!open) {
                                setComposerInitialVideo(undefined);
                                navigateInApp("/#/community");
                              }
                            }}
                          />
                        );
                      }}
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
                      onClose={() => navigateInApp("/#/community")}
                      csrf={() => session()?.csrf ?? ""}
                    />
                  </DeferredFeatureBoundary>}
                </Show>
              )}
            />
          )}
        </MountedCommunityProfiles>
      </Show>
      <Show when={liveWatchPostId()}>
        {(postId) => (
          <DeferredFeatureBoundary
            feature="Live watch"
            loadingFallback={null}
            exitLabel="Back to community"
            onExit={() => navigateInApp("/#/community")}
          >
            <LazyLiveWatchPage
              postId={postId()}
              onBack={() => navigateInApp("/#/community")}
            />
          </DeferredFeatureBoundary>
        )}
      </Show>
      <SignInSheet
        open={signInSheet() !== null}
        state={signInSheet() ?? "choose"}
        errorMessage={signInError()}
        onContinue={() => void run(signIn)}
        onCancel={cancelSignIn}
        onOpenChange={(open) => {
          if (!open) cancelSignIn();
        }}
      />
    </CommunityAppShell>
  );
}
export const disposeApplication = render(() => <App />, document.getElementById("app")!);
