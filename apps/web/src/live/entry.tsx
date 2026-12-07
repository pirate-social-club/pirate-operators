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
  getOwner,
  lazy,
  onCleanup,
  runWithOwner,
  Show,
} from "solid-js";
import { Button, ErrorState, toast } from "../design-system.ts";
import { SignInSheet, type SignInSheetState } from "./sign-in-sheet.tsx";
import { VerticalFeedSkeleton } from "../media/vertical-feed-skeleton.tsx";
import type { MediaFeedActivityAction } from "../media/MediaFeed.tsx";
import { WalletPortfolioShell } from "../wallet/wallet-portfolio-shell.tsx";
import type { ComposerUnavailableState } from "../media/community-host.tsx";
import {
  DeferredFeatureBoundary,
  DeferredFeatureError,
} from "../ui/deferred-feature-boundary.tsx";
import {
  get,
  post,
  createDanceSessionOwner,
  selectedDanceCapability,
  type CommunityCapabilities,
  type CommunityClientConfig,
  type CommunityFeed,
  type CommunitySessionView,
} from "./api.ts";
import "./style.css";
import type { CommunityHostContext } from "../media/community-contracts.ts";
import type { DanceProductionRoute } from "../dance/production.tsx";
import { createLearningActionOwner } from "./learning-action-owner.ts";
import { StudyRouteLoadingState } from "../study/presentation/studying-route-states.tsx";
import { KaraokeRouteLoadingState } from "../karaoke/route-states.tsx";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";
import type { KaraokeWallet, LearningActions } from "../karaoke/page.tsx";

import { CommunityAppShell } from "./app-shell.tsx";
import { safeAccountHandle } from "../shell/reference/profile-avatar.tsx";
import {
  appView,
  activityRoute,
  activityUrl,
  withoutActivity,
  fragmentNavigationHref,
  danceRoute,
  danceUrl,
  memberJoinRoute,
  memberJoinUrl,
} from "../shell/routing.ts";
import { CommunityPages } from "../shell/community-pages.tsx";
import {
  acceptedJoin, createCommunityMembership, MemberActionError, type MembershipState,
} from "../shell/community-membership.ts";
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
const LazyRewardWallet = lazy(() => import("./rewards.tsx"), {
  export: "LiveRewardWallet",
});
const LazyRewardOperator = lazy(() => import("./reward-operator.tsx"), {
  export: "LiveRewardOperator",
});
const LazyChooseHandle = lazy(() => import("../shell/choose-handle.tsx"), {
  export: "ChooseHandle",
});
const LazyDanceHomeRoute = lazy(
  () => import("../media/dance-home-route.tsx"),
  { export: "DanceHomeRoute" },
);

const MOSS_HANDSHAKE_TIMEOUT_MS = 12_000;
const MOSS_PROVIDER_ORIGIN = "https://account.megaeth.com";
let mossInitPromise: Promise<
  (typeof import("@megaeth-labs/wallet-sdk"))["mega"]
> | null = null;
let mossProviderFrame: HTMLIFrameElement | null = null;
let mossFrameStyleObserver: MutationObserver | null = null;
let suppressLateSignInShow = false;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function expectedMossOrigin(): string | null {
  try {
    const parsed = new URL(MOSS_PROVIDER_ORIGIN);
    if (parsed.origin === "https://account.megaeth.com") {
      return parsed.origin;
    }
    // Narrowly scoped loopback fixture support: only accept an http loopback
    // provider origin when the host document itself runs on loopback.
    if (
      typeof location !== "undefined" &&
      isLoopbackHost(location.hostname) &&
      parsed.protocol === "http:" &&
      isLoopbackHost(parsed.hostname)
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function isOwnedMossProviderFrame(frame: HTMLIFrameElement): boolean {
  if (typeof document === "undefined") return false;
  const expected = expectedMossOrigin();
  if (!expected || !frame.isConnected || frame.parentElement !== document.body) {
    return false;
  }
  try {
    const url = new URL(frame.src);
    return (
      url.origin === expected &&
      url.searchParams.get("network") === "testnet" &&
      (frame.getAttribute("allow") ?? "").includes("publickey-credentials-get")
    );
  } catch {
    return false;
  }
}

function ownedMossFrame(): HTMLIFrameElement | null {
  if (!mossProviderFrame) return null;
  if (!isOwnedMossProviderFrame(mossProviderFrame)) {
    mossProviderFrame = null;
    return null;
  }
  return mossProviderFrame;
}

function ensureMossFrameInteractive() {
  suppressLateSignInShow = false;
  const frame = ownedMossFrame();
  if (!frame) return;
  frame.setAttribute("data-kb-top-layer", "");
  frame.removeAttribute("inert");
  frame.removeAttribute("aria-hidden");
  frame.style.pointerEvents = "auto";
}

function hideMossFrame(suppressLateShow = false) {
  if (suppressLateShow) suppressLateSignInShow = true;
  const frame = ownedMossFrame();
  if (!frame) return;
  frame.style.display = "none";
}

function attachMossProviderFrame(frame: HTMLIFrameElement) {
  mossFrameStyleObserver?.disconnect();
  mossFrameStyleObserver = null;
  mossProviderFrame = frame;
  if (typeof MutationObserver !== "undefined") {
    mossFrameStyleObserver = new MutationObserver(() => {
      if (
        suppressLateSignInShow &&
        mossProviderFrame === frame &&
        frame.style.display !== "none"
      ) {
        frame.style.display = "none";
      }
    });
    mossFrameStyleObserver.observe(frame, {
      attributes: true,
      attributeFilter: ["style"],
    });
  }
}

async function moss() {
  if (!mossInitPromise) {
    mossInitPromise = (async () => {
      const { mega } = await import("@megaeth-labs/wallet-sdk");
      const existingFrames =
        typeof document !== "undefined" && document.body
          ? new Set(
              Array.from(document.body.children).filter(
                (el): el is HTMLIFrameElement => el instanceof HTMLIFrameElement,
              ),
            )
          : new Set<HTMLIFrameElement>();
      let capturedFrame: HTMLIFrameElement | null = null;
      const observer =
        typeof MutationObserver !== "undefined" &&
        typeof document !== "undefined" &&
        document.body
          ? new MutationObserver((records) => {
              for (const record of records) {
                for (const node of record.addedNodes) {
                  if (
                    node instanceof HTMLIFrameElement &&
                    !existingFrames.has(node) &&
                    isOwnedMossProviderFrame(node)
                  ) {
                    capturedFrame = node;
                  }
                }
              }
            })
          : null;
      if (observer && document.body) {
        observer.observe(document.body, { childList: true });
      }
      try {
        await mega.initialise({
          network: "testnet",
          logging: "error",
          debug: false,
          handshakeTimeoutMs: MOSS_HANDSHAKE_TIMEOUT_MS,
        });
      } finally {
        observer?.disconnect();
      }
      if (!capturedFrame && typeof document !== "undefined" && document.body) {
        for (const el of Array.from(document.body.children)) {
          if (
            el instanceof HTMLIFrameElement &&
            !existingFrames.has(el) &&
            isOwnedMossProviderFrame(el)
          ) {
            capturedFrame = el;
            break;
          }
        }
      }
      if (capturedFrame) {
        attachMossProviderFrame(capturedFrame);
        ensureMossFrameInteractive();
      }
      return mega;
    })().catch((err) => {
      mossInitPromise = null;
      mossFrameStyleObserver?.disconnect();
      mossFrameStyleObserver = null;
      mossProviderFrame = null;
      throw err;
    });
  }
  const mega = await mossInitPromise;
  ensureMossFrameInteractive();
  return mega;
}

function preloadMoss() {
  if (mossInitPromise) return;
  void moss().catch(() => {
    // Preload failure is surfaced cleanly when the user selects Continue.
  });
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
export function App(props: { integrations?: ShellIntegrations } = {}) {
  const walletPage = ["/wallet", "/verify/very", "/operator/rewards"].includes(
    location.pathname,
  );
  const initialPractice = activityRoute(new URL(location.href));
  const initialDance = danceRoute(new URL(location.href));
  const [name, setName] = createSignal(""),
    [description, setDescription] = createSignal(""),
    [view, setView] = createSignal(appView(location.hash)),
    [fragment, setFragment] = createSignal(location.hash),
    [dancing, setDancing] = createSignal(initialDance),
    [routeNotice, setRouteNotice] = createSignal(""),
    [boot, setBoot] = createSignal<CommunityClientConfig | null>(null),
    [session, setSession] = createSignal<CommunitySessionView | null>(null),
    [sessionReady, setSessionReady] = createSignal(false),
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
    [learningActions, setLearningActions] =
      createSignal<LearningActions | null>(null),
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
    initialPractice.kind !== "none" && initialDance.kind === "none",
  );
  const [studyLesson, setStudyLesson] = createSignal<string | undefined>();
  const [historyGeneration, setHistoryGeneration] = createSignal(0);
  // True while sign-in is settling its permission. The wallet pages and the
  // practice buttons wait, so nothing mounts with the first of two sessions.
  const [settling, setSettling] = createSignal(false);
  const [signInSheet, setSignInSheet] = createSignal<SignInSheetState | null>(
    null,
  );
  const [signInError, setSignInError] = createSignal<string | null>(null);
  let signInAttempt = 0;
  let cancelSignInWait: (() => void) | null = null;
  let runSerial = 0;
  let activeSignInRun: number | null = null;
  class SignInCancelledByUser extends Error {
    constructor() {
      super("Sign-in was cancelled.");
      this.name = "SignInCancelledByUser";
    }
  }
  function cancelSignIn() {
    if (signInSheet() === "working") return;
    signInAttempt++;
    const cancel = cancelSignInWait;
    cancelSignInWait = null;
    cancel?.();
    hideMossFrame(true);
    setSignInSheet(null);
    setSignInError(null);
    if (activeSignInRun !== null && activeSignInRun === runSerial) {
      activeSignInRun = null;
      runSerial++;
      setBusy(false);
    }
    if (settling()) {
      setSettling(false);
      membership.sync();
    }
  }
  function awaitWhileSignInActive<T>(
    attempt: number,
    task: Promise<T>,
  ): Promise<T> {
    if (attempt !== signInAttempt)
      return Promise.reject(new SignInCancelledByUser());
    return new Promise<T>((resolve, reject) => {
      const onCancel = () => reject(new SignInCancelledByUser());
      cancelSignInWait = onCancel;
      task.then(
        (value) => {
          if (cancelSignInWait === onCancel) cancelSignInWait = null;
          if (attempt !== signInAttempt) reject(new SignInCancelledByUser());
          else resolve(value);
        },
        (err) => {
          if (cancelSignInWait === onCancel) cancelSignInWait = null;
          if (attempt !== signInAttempt) reject(new SignInCancelledByUser());
          else reject(err);
        },
      );
    });
  }
  const actionOwner = createLearningActionOwner(setLearningActions);
  onCleanup(() => {
    signInAttempt++;
    cancelSignInWait?.();
    cancelSignInWait = null;
    actionOwner.clear();
  });
  let sessionRead = 0;
  let bootGeneration = 0;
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
  const learningRoute = createMemo(() => {
    const study = studying(),
      sing = singing();
    return study
      ? { kind: "study" as const, ...study, lessonId: studyLesson() }
      : sing
        ? { kind: "sing" as const, ...sing }
        : null;
  });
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
  const featureContext = (): ShellFeatureContext => ({
    version: 1,
    communityId: boot()?.communityId ?? "",
    session: settling() ? null : session(),
    songs: feed()?.posts ?? [],
  });
  const danceAvailable = () => Boolean(boot() && capabilities()?.dance);
  const danceNavigation = () => boot() && danceAvailable() ? {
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
  function openNewDanceComposer(postId: string) {
    const config = boot();
    if (!config || !session() || settling() || walletPage || !capabilities()?.publicVideo) return;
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
    const selected = {
      postId: song.manifest.postId,
      title: song.manifest.title,
    };
    if (requested.kind === "study") openStudy(selected, requested.lessonId);
    else openSing(selected);
  }
  const syncLocation = () => {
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
    const wasMemberRoute = fragment() === "#/join";
    memberClosing = false;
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
    if (boot() && feed()) syncActivity();
    else setDancing(danceRoute(new URL(location.href)));
    if (!practiceOpen() && !wasMemberRoute && !memberJoinRoute(new URL(location.href)))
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
    if (
      !song ||
      (requested.kind === "study" && !capabilities()?.study) ||
      settling()
    )
      return;
    if (session()) {
      const selected = {
        postId: song.manifest.postId,
        title: song.manifest.title,
      };
      if (requested.kind === "study") openStudy(selected, requested.lessonId);
      else openSing(selected);
      return;
    }
    if (!boot() || capabilities()?.signIn !== true || busy()) return;
    const next = activityUrl(
      new URL(location.href),
      requested.kind,
      requested.postId,
    );
    if (requested.kind === "study") {
      next.searchParams.delete("lesson");
      if (requested.lessonId)
        next.searchParams.set("lesson", requested.lessonId);
    }
    history.pushState(null, "", next);
    lastLocation = location.href;
    openSignIn();
  }
  function navigateInApp(href: string) {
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
  function backToCommunity() {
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
    try {
      next = await get<CommunitySessionView>("/api/session");
    } catch {
      next = null;
    }
    if (request !== sessionRead) return;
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
    setSessionReady(true);
    membership.sync();
    const posts = feed();
    if (!walletPage && posts && capabilitiesReady() && opening()) {
      syncActivity(posts, capabilities());
      setOpening(false);
    }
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
    readonly posts?: unknown;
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
          ((item as { artworkUrl?: unknown }).artworkUrl === undefined ||
            typeof (item as { artworkUrl?: unknown }).artworkUrl === "string"),
      )
    );
  }
  const CAPABILITIES_TIMEOUT_MS = 12_000;
  function clearScopedState(options: {
    clearPublic: boolean;
    clearCapabilities: boolean;
  }) {
    invalidateDance();
    composerRuntime.invalidate();
    actionOwner.clear();
    joinIntent++;
    membership.clear();
    profileIntegration.controller()?.clear();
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
      setDescription("");
      document.title = "Community";
    }
  }
  function commitCapabilities(
    gen: number,
    caps: CommunityCapabilities | null,
    currentPosts: CommunityFeed | null = feed(),
  ) {
    if (gen !== bootGeneration || committedGen !== gen) return;
    setCapabilities(caps);
    setCapabilitiesReady(true);
    if (caps?.publicVideo) setVideoFeedVersion((value) => value + 1);
    membership.sync();
    if (!walletPage && currentPosts && sessionReady() && opening()) {
      syncActivity(currentPosts, caps);
      setOpening(false);
    }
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
      const caps = await get<CommunityCapabilities>("/api/capabilities", {
        timeoutMs: CAPABILITIES_TIMEOUT_MS,
      });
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
      setOpening(false);
    }
  }
  async function loadPublicCommunity(gen: number) {
    const [config, community] = await Promise.all([
      get<CommunityClientConfig>("/.well-known/pirate-client.json"),
      get<PublicCommunityPayload>("/api/public/community"),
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
      posts = {
        schema: "pirate.community-feed/1",
        communityId: config.communityId,
        posts: community.posts,
      };
    } else {
      const rawFeed = await get<CommunityFeed>("/api/feed");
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
      posts = {
        schema: "pirate.community-feed/1",
        communityId: config.communityId,
        posts: rawFeed.posts,
      };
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
    setDescription(
      typeof community.description === "string" ? community.description : "",
    );
    document.title = community.name;
    setFeed(posts);
    setError(false);
    if (stagedReady) {
      commitCapabilities(gen, stagedCapabilities!.caps, posts);
    } else {
      membership.sync();
    }
    if (!walletPage) {
      const requested = activityRoute(new URL(location.href));
      const capsNow = stagedReady ? stagedCapabilities!.caps : capabilities();
      const capsReadyNow = stagedReady || capabilitiesReady();
      if (requested.kind === "none" || (capsReadyNow && sessionReady())) {
        syncActivity(posts, capsNow);
        setOpening(false);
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
        setOpening(false);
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
  async function run(
    action: () => Promise<void>,
    options?: { signIn?: boolean },
  ) {
    if (busy()) return;
    const serial = ++runSerial;
    if (options?.signIn) activeSignInRun = serial;
    setBusy(true);
    setStatusError(false);
    try {
      await action();
    } catch (failure) {
      if (serial !== runSerial) return;
      setStatusError(true);
      setStatus(
        failure instanceof Error
          ? failure.message
          : "This step could not complete.",
      );
    } finally {
      if (activeSignInRun === serial) activeSignInRun = null;
      if (serial === runSerial) setBusy(false);
    }
  }
  class SignInProviderCancelled extends Error {
    constructor() {
      super("Sign-in window cancelled.");
      this.name = "SignInProviderCancelled";
    }
  }
  function classifySignInError(failure: unknown): {
    readonly kind: "cancelled" | "blocked" | "failed";
    readonly message: string;
  } {
    if (
      failure instanceof SignInCancelledByUser ||
      failure instanceof SignInProviderCancelled
    ) {
      return { kind: "cancelled", message: "" };
    }
    const name = failure instanceof Error ? failure.name : "";
    const message = failure instanceof Error ? failure.message : String(failure ?? "");
    if (
      name === "AbortError" ||
      name === "NotAllowedError" ||
      /\bcancel(?:led|ed)?\b|\babort(?:ed)?\b|\bdismiss(?:ed)?\b|closed by user/i.test(
        message,
      )
    ) {
      return { kind: "cancelled", message: "" };
    }
    if (
      name === "MegaInitError" ||
      /popup|pop-up|blocked|did not respond|failed to establish a connection|window\.open/i.test(
        message,
      )
    ) {
      return {
        kind: "blocked",
        message:
          "The sign-in window was blocked or couldn’t open. Allow pop-ups for this site, then select Continue to try again.",
      };
    }
    return { kind: "failed", message: "Couldn’t sign in. Try again." };
  }
  function openSignIn() {
    if (signInSheet() === "working") return;
    if (!boot() || capabilities()?.signIn !== true) {
      setSignInError(null);
      setSignInSheet("unavailable");
      return;
    }
    void run(signIn, { signIn: true });
  }
  async function signInOnce(
    mega: Awaited<ReturnType<typeof moss>>,
    attempt: number,
  ) {
    if (attempt !== signInAttempt) throw new SignInCancelledByUser();
    setSignInSheet(null);
    const account = await awaitWhileSignInActive(attempt, mega.connect());
    if ((account as { status?: string } | null)?.status === "cancelled") {
      throw new SignInProviderCancelled();
    }
    if (!account?.address) throw new Error("Couldn’t sign in. Try again.");
    // Plain SIWE, or the V4 sign-in: one SIWE text that is both the sign-in
    // and the standing publication permission. Either is signed as text.
    const challenge = await awaitWhileSignInActive(
      attempt,
      post<{
        id: string;
        message: string;
        kind?: "sign-in-v4";
      }>("/api/auth/challenge", { address: account.address }),
    );
    const signed = await awaitWhileSignInActive(
      attempt,
      mega.signMessage(challenge.message),
    );
    if (signed.status === "cancelled") {
      throw new SignInProviderCancelled();
    }
    if (signed.status !== "success" || !signed.signature)
      throw new Error("Couldn’t sign in. Try again.");
    if (attempt !== signInAttempt) throw new SignInCancelledByUser();
    setSignInSheet("working");
    await post("/api/auth/verify", {
      id: challenge.id,
      signature: signed.signature,
    });
    if (attempt !== signInAttempt) throw new SignInCancelledByUser();
    // Only the session here: the page (and any Study link) opens once, after
    // the permission below is settled.
    await refreshSession();
  }
  async function signIn() {
    if (!boot() || capabilities()?.signIn !== true) {
      setSignInError(null);
      setSignInSheet("unavailable");
      return;
    }
    const previousCancel = cancelSignInWait;
    cancelSignInWait = null;
    const attempt = ++signInAttempt;
    previousCancel?.();
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    toast.clear();
    setSignInError(null);
    setSignInSheet(null);
    setSettling(true);
    membership.sync();
    const onEscape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        attempt === signInAttempt &&
        signInSheet() !== "working"
      ) {
        cancelSignIn();
      }
    };
    window.addEventListener("keydown", onEscape);
    try {
      await settleSignIn(attempt);
    } catch (failure) {
      if (failure instanceof SignInCancelledByUser || attempt !== signInAttempt)
        return;
      hideMossFrame(true);
      const classified = classifySignInError(failure);
      if (classified.kind === "cancelled") {
        setSignInError(null);
        setSignInSheet(null);
        return;
      }
      setSignInError(classified.message);
      setSignInSheet("failed");
    } finally {
      window.removeEventListener("keydown", onEscape);
      if (attempt === signInAttempt) {
        setSettling(false);
        membership.sync();
      }
    }
  }
  async function settleSignIn(attempt: number) {
    const mega = await awaitWhileSignInActive(attempt, moss());
    await signInOnce(mega, attempt);
    // Results are always public. A session still reads "off" when an old
    // withdrawal is on record, or when a slow check meant this sign-in was not
    // yet recorded as the publication permission. Either way, clear any old
    // withdrawal and sign the same text once more. If that check is still
    // unavailable, stay signed in; signing in again later completes it.
    const current = session();
    if (current?.publicResults === "off") {
      const cleared = await awaitWhileSignInActive(
        attempt,
        post("/api/learning/public-results/on", {}, current.csrf).then(
          () => true,
          () => false,
        ),
      );
      // Declining this second prompt leaves the first sign-in in place,
      // whereas explicit cancellation unwinds without reopening "working".
      if (cleared) {
        try {
          await signInOnce(mega, attempt);
        } catch (error) {
          if (
            error instanceof SignInCancelledByUser ||
            attempt !== signInAttempt
          ) {
            throw new SignInCancelledByUser();
          }
        }
      }
    }
    if (attempt !== signInAttempt) throw new SignInCancelledByUser();
    setSignInSheet("working");
    await refresh();
    if (attempt !== signInAttempt) return;
    setSignInSheet(null);
    setSignInError(null);
    if (session()) {
      toast.success("Signed in. Choose a song to study or sing.");
    }
  }
  // Owner-only publishing has no creator connection step. Preserved creator
  // connection routes stay on the server for the deferred integration.
  // Initial boot does not hold the user-action busy flag so startup never spins Post.
  void refresh({ clearStatusOnSuccess: true });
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
        capabilities()?.publicVideo === true,
    );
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
      caps?.publicVideo === true;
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
          capabilities()?.signIn === true ? () => openSignIn() : undefined,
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
              ? () => openSignIn()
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
              const posts = await get<CommunityFeed>("/api/feed");
              if (!owner.active()) return;
              if (
                posts.schema !== "pirate.community-feed/1" ||
                posts.communityId !== owner.owner.communityId ||
                !isValidFeedPosts(posts.posts)
              )
                throw new Error("The published feed changed community.");
              setFeed(posts);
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
  createEffect(
    () =>
      view() === "publish" ||
      Boolean(session()?.publisher) ||
      Boolean(capabilities()?.publicVideo),
    (needed) => {
      if (needed) ensureComposerLoaded();
    },
  );
  const [memberState, setMemberState] = createSignal<MembershipState>({
    ownerKey: null, join: null, name: null, joining: false, naming: false,
    nameOpen: false, joinUncertain: false, nameUncertain: false, error: null,
  }, { ownedWrite: true });
  let joinIntent = 0;
  let joinReturnFocus: HTMLElement | undefined;
  let memberClosing = false;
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
      profileIntegration.controller()?.clear(); savedKaraokeHistory.clear();
      setHistoryGeneration(value => value + 1);
      setSession(null); setStatus("Sign in again to check your membership or original name request.");
    },
    sign: async (prepared, assertCurrent) => {
      assertCurrent();
      if (prepared.consent.typedData.domain.chainId !== 6343)
        throw new MemberActionError("wallet_network", "This wallet cannot sign the prepared network. No consent was submitted.");
      const mega = await moss();
      assertCurrent();
      const connected = await mega.connect();
      assertCurrent();
      const matches = (value: { status: string; address?: string }) =>
        value.status === "connected" &&
        value.address?.toLowerCase() === prepared.recipient.toLowerCase();
      if (!matches(connected)) throw new MemberActionError("wallet_recipient",
        "Connect the wallet for the prepared recipient. No consent was submitted.");
      // This is the exact server SDK ClaimAcceptance, not a reconstructed claim.
      const result = await mega.signData({ data: prepared.consent.typedData });
      assertCurrent();
      const stillConnected = await mega.status();
      assertCurrent();
      if (!matches(stillConnected)) throw new MemberActionError("wallet_changed",
        "The connected wallet changed. Check the original request before signing again.");
      if (result.status === "cancelled") throw new MemberActionError("wallet_cancelled",
        "Signing was cancelled. Your original request is unchanged.");
      if (result.status !== "success" || !result.signature) throw new MemberActionError("wallet_signing_unavailable",
        "The wallet could not sign the original claim acceptance. No consent was submitted.");
      return result.signature;
    },
  });
  const memberView = () => {
    const current = memberState(), owner = memberIdentity();
    return current.ownerKey === owner?.key ? current : {
      ownerKey: owner?.key ?? null, join: null, name: null, joining: false,
      naming: false, nameOpen: false, joinUncertain: false, nameUncertain: false, error: null,
    };
  };
  function openMemberRoute() {
    if (!membershipSupported() || walletPage || practiceOpen()) return;
    memberClosing = false;
    if (document.activeElement instanceof HTMLElement) joinReturnFocus = document.activeElement;
    const previousHref = location.href, next = memberJoinUrl(new URL(previousHref));
    if (next.href !== previousHref) history.pushState({
      ...(history.state && typeof history.state === "object" ? history.state : {}),
      pirateMemberJoin: { version: 1, previousHref, href: next.href },
    }, "", next);
    lastLocation = location.href;
    setFragment(location.hash); setView(appView(location.hash));
  }
  function closeMemberRoute() {
    joinIntent++;
    memberClosing = true;
    membership.dismissName();
    if (!memberJoinRoute(new URL(location.href))) return;
    const marker = history.state?.pirateMemberJoin;
    if (marker?.version === 1 && marker.href === location.href &&
      typeof marker.previousHref === "string") {
      try {
        if (new URL(marker.previousHref).origin === location.origin) { history.back(); return; }
      } catch { /* Navigation history never grants ownership. */ }
    }
    const url = new URL(location.href); url.hash = "#/";
    history.replaceState(history.state, "", url);
    lastLocation = ""; syncLocation();
  }
  async function joinCommunity() {
    if (!membershipSupported() || walletPage || busy() || settling() || practiceOpen() || !boot()) return;
    const community = boot()!.communityId, intent = ++joinIntent;
    openMemberRoute();
    if (!session()) {
      if (capabilities()?.signIn !== true) { setStatus("Sign in is unavailable."); return; }
      await run(signIn, { signIn: true });
    }
    if (intent !== joinIntent || boot()?.communityId !== community || !session() ||
      !memberJoinRoute(new URL(location.href))) return;
    membership.sync();
    await membership.join();
    if (intent === joinIntent && memberJoinRoute(new URL(location.href)) &&
      acceptedJoin(membership.state())) await membership.openName();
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
      canChooseName: joined,
      join: () => {
        if (session() && (blocked || current.joinUncertain || !current.join))
          void membership.loadJoin();
        else void joinCommunity();
      },
      chooseName: () => { openMemberRoute(); void membership.openName(); },
    };
  };
  createEffect(
    () => memberIdentity()?.key ?? null,
    () => { membership.sync(); if (memberIdentity()) void membership.loadJoin(); },
  );
  createEffect(
    () => [fragment(), memberIdentity()?.key, acceptedJoin(memberView())] as const,
    () => {
      if (!memberJoinRoute(new URL(location.href))) {
        joinIntent++;
        if (memberState().nameOpen) membership.dismissName();
      } else if (!memberClosing && acceptedJoin(memberView())) void membership.openName();
    },
  );
  onCleanup(() => { joinIntent++; membership.dispose(); });

  const profileSignIn = async () => {
    openSignIn();
  };
  const profileLogout = async () => {
    const current = session();
    if (!current || busy() || settling())
      throw new Error("Sign out is unavailable.");
    setBusy(true);
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    joinIntent++; membership.clear();
    profileIntegration.controller()?.clear();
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
    if (!walletPage && (dancing().kind !== "none" || memberState().nameOpen) && boot() && !busy() &&
      !settling() && document.visibilityState !== "hidden") void refreshSession();
  };
  window.addEventListener("focus", recheckDanceSession);
  window.addEventListener("pageshow", recheckDanceSession);
  document.addEventListener("visibilitychange", recheckDanceSession);
  onCleanup(() => {
    window.removeEventListener("focus", recheckDanceSession);
    window.removeEventListener("pageshow", recheckDanceSession);
    document.removeEventListener("visibilitychange", recheckDanceSession);
  });
  const [chooseHandleLoaded, setChooseHandleLoaded] = createSignal(false);
  createEffect(
    () => memberView().nameOpen,
    (open) => {
      if (open) setChooseHandleLoaded(true);
    },
  );
  const accountHandle = () => {
    const current = session();
    if (!current || settling()) return undefined;
    const nameView = memberView().name;
    const claimed =
      nameView?.state === "consumed"
        ? safeAccountHandle(nameView.claim.name)
        : undefined;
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
  const homeIdentityFailed = () => error() && !boot();
  const showVerticalHome = () =>
    !walletPage &&
    !practiceOpen() &&
    !homeIdentityFailed() &&
    Boolean(boot()) &&
    ((view() === "dance-home" &&
      (!capabilitiesReady() || capabilities()?.publicVideo === true)) ||
      (view() === "home" &&
        capabilitiesReady() &&
        capabilities()?.publicVideo === true));
  const homeRoutePending = () =>
    !walletPage &&
    !practiceOpen() &&
    !homeIdentityFailed() &&
    !showVerticalHome() &&
    ((view() === "dance-home" && !boot() && bootPending()) ||
      (view() === "home" &&
        ((!boot() && bootPending()) ||
          (Boolean(boot()) && !capabilitiesReady()))));
  const walletPending = () =>
    !boot() || !sessionReady() || !capabilitiesReady() || settling();
  const walletEnabled = () => capabilities()?.rewards === true;
  const feedActivitiesForPost = (
    postId: string,
  ): readonly MediaFeedActivityAction[] => {
    const list: MediaFeedActivityAction[] = [];
    if (boot() && capabilities()?.study === true) {
      list.push({
        id: "study",
        label: "Study",
        onClick: () => navigateLearning(`/?study=${postId}`),
      });
    }
    if (
      boot() &&
      capabilities() !== null &&
      capabilities()?.membership !== false
    ) {
      list.push({
        id: "karaoke",
        label: "Karaoke",
        onClick: () => navigateLearning(`/?sing=${postId}`),
      });
    }
    const dance = danceNavigation();
    if (dance) {
      list.push({
        id: "dance",
        label: "Dance",
        onClick: () => dance.open(dance.postHref(postId)),
      });
    }
    return list;
  };
  return (
    <CommunityAppShell
      name={name()}
      communityId={boot()?.communityId ?? ""}
      publicProfileAuthor={publicProfileAuthor(fragment())}
      ownPublicProfile={publicProfileAuthor(fragment()) === session()?.authorId}
      view={view()}
      immersiveFeed={
        (showVerticalHome() &&
          (!capabilitiesReady() || capabilities()?.publicVideo === true)) ||
        homeRoutePending()
      }
      walletPage={walletPage}
      rewards={Boolean(boot() && capabilities()?.rewards === true)}
      practiceOpen={practiceOpen()}
      signedIn={!!session()}
      ready={!!boot()}
      busy={busy() || settling()}
      canSignIn={Boolean(boot() && capabilities()?.signIn === true)}
      accountHandle={accountHandle()}
      accountAvatarSrc={accountAvatarSrc()}
      composing={view() === "publish" && canOpenComposer()}
      onPrepareSignIn={preloadMoss}
      onSignIn={openSignIn}
    >
      <Show when={membershipSupported() && (memberView().nameOpen || chooseHandleLoaded())}>
        <DeferredFeatureBoundary
          feature="Name picker"
          loadingFallback={null}
          exitLabel="Close"
          onExit={() => {
            setChooseHandleLoaded(false);
            closeMemberRoute();
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazyChooseHandle
            communityName={name()}
            state={memberView()}
            returnFocus={() =>
              joinReturnFocus?.isConnected
                ? joinReturnFocus
                : document.querySelector<HTMLElement>(
                    "[data-community-name-entry]",
                  ) ?? undefined
            }
            onClose={closeMemberRoute}
            onPrepare={(label) => {
              void membership.prepareName(label);
            }}
            onConsent={() => {
              void membership.consent();
            }}
            onCheck={() => {
              void membership.checkName();
            }}
            onReconcile={() => {
              void membership.reconcile();
            }}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show
        when={
          walletPage &&
          !walletPending() &&
          walletEnabled() &&
          session() &&
          !settling()
        }
      >
        <DeferredFeatureBoundary
          feature={
            location.pathname === "/operator/rewards"
              ? "Reward controls"
              : "Wallet"
          }
          asMain
          loadingFallback={
            location.pathname === "/operator/rewards" ? (
              <main class="live-main">
                <p role="status">Loading reward controls…</p>
              </main>
            ) : (
              <WalletPortfolioShell
                state="loading"
                title={
                  location.pathname === "/verify/very"
                    ? "Claim your winnings"
                    : "Wallet"
                }
              />
            )
          }
          exitLabel={
            location.pathname === "/operator/rewards"
              ? "Back to wallet"
              : "Back to community"
          }
          exitHref={
            location.pathname === "/operator/rewards" ? "/wallet" : "/"
          }
          class="live-main"
        >
          <Show
            when={location.pathname === "/operator/rewards"}
            fallback={
              <LazyRewardWallet
                csrf={session()!.csrf}
                onExit={() => location.assign("/")}
              />
            }
          >
            <LazyRewardOperator
              csrf={session()!.csrf}
              onExit={() => location.assign("/wallet")}
            />
          </Show>
        </DeferredFeatureBoundary>
      </Show>
      <Show when={walletPage && walletPending()}>
        <WalletPortfolioShell
          state="loading"
          title={
            location.pathname === "/verify/very"
              ? "Claim your winnings"
              : "Wallet"
          }
        />
      </Show>
      <Show when={walletPage && !walletPending() && !walletEnabled()}>
        <WalletPortfolioShell
          state="rewards-off"
          rewardsEnabled={false}
          title={
            location.pathname === "/verify/very"
              ? "Claim your winnings"
              : "Wallet"
          }
        />
      </Show>
      <Show
        when={
          walletPage && !walletPending() && walletEnabled() && !session()
        }
      >
        <WalletPortfolioShell
          state="signed-out"
          rewardsEnabled
          title={
            location.pathname === "/verify/very"
              ? "Claim your winnings"
              : "Wallet"
          }
          canSignIn={Boolean(boot() && capabilities()?.signIn === true)}
          signInBusy={busy() || settling()}
          notice={status() || undefined}
          onSignIn={openSignIn}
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
              capabilities()?.publicVideo ? openNewDanceComposer : undefined
            }
            onOpenQueue={() => openDance({ kind: "queue" })}
            onBack={closeDance}
            onSignIn={openSignIn}
            onReview={(review) =>
              openDance({ kind: "review", reviewId: review.reviewId })
            }
            onManage={(reviewId) => openDance({ kind: "review", reviewId })}
            onAccessLost={danceAccessLost}
          />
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
            account={learningAccount()}
            csrf={session()?.csrf ?? ""}
            wallet={mossWallet}
            serviceMode={capabilities()?.learningServiceMode}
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
            onConnect={openSignIn}
            onLessonOpened={(lessonId) => {
              const current = studying();
              if (!current) return;
              savedKaraokeHistory.clear();
              savedStudyHistory.remember(lessonId, current.postId);
              if (studyLesson() === lessonId) return;
              const url = activityUrl(
                new URL(location.href),
                "study",
                current.postId,
              );
              url.searchParams.set("lesson", lessonId);
              if (activityRoute(url).kind !== "study") return;
              history.replaceState(null, "", url);
              lastLocation = location.href;
              setStudyLesson(lessonId);
            }}
          />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={opening() && !studying() && !singing()}>
        <div class="live-study-overlay">
          <Show
            when={initialPractice.kind === "sing"}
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
      </Show>
      <Show when={!walletPage && !practiceOpen()}>
        <Show when={status()}>
          <p
            class={`live-status${statusError() ? " live-error" : ""}`}
            role="status"
            aria-live="polite"
          >
            {status()}
          </p>
        </Show>
        <Show
          when={
            loadError() &&
            !(view() === "home" && !feed() && !bootPending()) &&
            !(view() === "dance-home" && homeIdentityFailed()) &&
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
          <p role="status" class="px-5 py-3 text-sm">
            {routeNotice()}{" "}
            <a href="/#/songs" onClick={closeStudy}>
              Browse songs
            </a>
          </p>
        </Show>
        <Show
          when={showVerticalHome()}
          fallback={
            <Show
              when={!(view() === "dance-home" && homeIdentityFailed())}
              fallback={
                <main class="mx-auto flex min-h-[70vh] w-full max-w-[640px] flex-col items-center justify-center px-5 py-12">
                  <ErrorState
                    error
                    centered
                    headingLevel="h1"
                    tone="blocked"
                    title="Couldn’t load this community"
                    description={
                      loadError() ||
                      "This is not the live community. Open its canonical address."
                    }
                  />
                </main>
              }
            >
              <Show
                when={!homeRoutePending()}
                fallback={
                  <main
                    class="relative h-[100dvh] bg-background text-foreground md:h-screen"
                    aria-label="Videos for you"
                  >
                    <h1 class="sr-only">For You</h1>
                    <VerticalFeedSkeleton />
                  </main>
                }
              >
                <div class="contents">
        <MountedCommunityProfiles
          integration={profileIntegration}
          view={view()}
          hash={fragment()}
          communityId={boot()?.communityId ?? ""}
          authorityKey={session()?.csrf ?? "anonymous"}
          authorIds={feed()?.posts.map((song) => song.manifest.authorId) ?? []}
          navigate={(href) =>
            location.assign(
              fragmentNavigationHref(href, new URL(location.href)),
            )
          }
          signIn={profileSignIn}
          logout={profileLogout}
          canSignIn={Boolean(boot() && capabilities()?.signIn === true)}
          canSignOut={!!session() && !settling()}
          walletAvailable={Boolean(boot() && capabilities()?.rewards === true)}
          canChooseName={shellMembership()?.canChooseName === true}
          chooseName={() => shellMembership()?.chooseName()}
          learningPolicy={capabilities()?.learningPolicy}
          services={{
            privateHistory: savedKaraokeHistory.available()
              ? savedKaraokeHistory.download
              : savedStudyHistory.available()
                ? savedStudyHistory.download
                : undefined,
            publicResults: props.integrations?.accountSettings
              ? () => props.integrations!.accountSettings!(featureContext())
              : undefined,
            // No default recording deletion or Telegram management port.
          }}
          privateDance={() =>
            session() && !settling()
              ? props.integrations?.privateDance?.(featureContext())
              : undefined
          }
        >
          {(authors) => (
            <CommunityPages
              view={view()}
              hash={fragment()}
              name={name()}
              description={description()}
              communityId={boot()?.communityId ?? ""}
              feed={feed()}
              session={session()}
              accountHandle={accountHandle()}
              accountAvatarSrc={accountAvatarSrc()}
              settling={settling()}
              busy={busy()}
              error={error()}
              feedErrorMessage={loadError()}
              study={Boolean(boot() && capabilities()?.study === true)}
              karaoke={Boolean(boot() && capabilities() !== null && capabilities()?.membership !== false)}
              publisher={canPublishSong()}
              canSignIn={Boolean(boot() && capabilities()?.signIn === true)}
              rewards={Boolean(boot() && capabilities()?.rewards === true)}
              offers={rewardOffers()}
              integrations={{
                ...props.integrations,
                version: 1,
                postAuthors: authors,
                danceNavigation: danceNavigation(),
                communityMembership: shellMembership(),
                ...(capabilities()?.publicVideo &&
                props.integrations?.publicPosting === undefined
                  ? {
                      publicPosting: "allowed" as const,
                      publicComposer: () => null,
                    }
                  : {}),
              }}
              context={featureContext}
              onBack={backToCommunity}
              onNavigate={navigateInApp}
              onLearningLink={navigateLearning}
              onSignIn={openSignIn}
              onSignOut={() =>
                void run(async () => {
                  const current = session();
                  if (!current) return;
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
                            onExit={() => navigateInApp("/#/")}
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
                        videoEnabled={capabilities()?.publicVideo === true}
                        initialVideo={composerInitialVideo()}
                        onMediaPosted={() => {
                          setComposerInitialVideo(undefined);
                          setVideoFeedVersion((value) => value + 1);
                        }}
                        onOpenChange={(open) => {
                          if (!open) {
                            setComposerInitialVideo(undefined);
                            navigateInApp("/#/");
                          }
                        }}
                      />
                    );
                  }}
                </Show>
              )}
            />
          )}
        </MountedCommunityProfiles>
                </div>
              </Show>
            </Show>
          }
        >
          <Show
            when={!capabilitiesReady() || capabilities()?.publicVideo === true}
            fallback={
              <main class="flex min-h-[100dvh] items-center justify-center bg-background px-6 py-12">
                <ErrorState
                  centered
                  headingLevel="h1"
                  tone="blocked"
                  title="Video feed is unavailable on this community"
                  description="Public video posts are not enabled here. Community songs remain available."
                  primaryAction={{
                    label: "Your songs",
                    onClick: () => navigateInApp("/#/songs"),
                  }}
                />
              </main>
            }
          >
            <DeferredFeatureBoundary
              feature="For You feed"
              loadingFallback={
                <main
                  class="relative h-[100dvh] bg-background text-foreground md:h-screen"
                  aria-label="Videos for you"
                >
                  <h1 class="sr-only">For You</h1>
                  <VerticalFeedSkeleton />
                </main>
              }
              exitLabel="Your songs"
              onExit={() => navigateInApp("/#/songs")}
            >
              <LazyDanceHomeRoute
                communityId={boot()?.communityId ?? ""}
                posts={feed()?.posts ?? []}
                catalogPending={bootPending()}
                csrf={() => session()?.csrf ?? ""}
                onOpenSong={(href) => navigateInApp(href)}
                onBrowseSongs={() => navigateInApp("/#/songs")}
                activitiesForPost={feedActivitiesForPost}
                refreshKey={videoFeedVersion()}
                moreBelowHeader={
                  !session() &&
                  Boolean(boot() && capabilities()?.signIn === true)
                }
              />
            </DeferredFeatureBoundary>
          </Show>
        </Show>
      </Show>
      <SignInSheet
        open={signInSheet() !== null}
        state={signInSheet() ?? "working"}
        busy={busy() || settling()}
        errorMessage={signInError()}
        onContinue={() => void run(signIn, { signIn: true })}
        onCancel={cancelSignIn}
        onOpenChange={(open) => {
          if (!open) cancelSignIn();
        }}
      />
    </CommunityAppShell>
  );
}
export const disposeApplication = render(() => <App />, document.getElementById("app")!);
