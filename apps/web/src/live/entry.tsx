import { createSavedStudyHistory } from "../study/saved-history.ts";
import { createSavedKaraokeHistory } from "../karaoke/saved-history.ts";
import { createCommunityProfileIntegration } from "../shell/profiles/integration.ts";
import { MountedCommunityProfiles } from "../shell/profiles/mounted-routes.tsx";
import { publicProfileAuthor } from "../shell/profiles/pages.tsx";
import { render } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Button } from "../design-system.ts";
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
import {
  CommunityComposerHost,
  CommunityPendingSongs,
  type CommunityHostContext,
} from "../media/community-host.tsx";
import { PublicVideoFeedSection } from "../media/public-video-feed-section.tsx";
import { createCommunityComposerScope } from "../media/community-composer-scope.ts";
import { LearningPageMount } from "./learning-pages.tsx";
import { DancePageMount } from "./dance-pages.tsx";
import type { DanceProductionRoute } from "../dance/production.tsx";
import { createLearningActionOwner } from "./learning-action-owner.ts";
import { StudyLoading } from "../study/screen.tsx";
import { KaraokeRouteLoadingState } from "../karaoke/route-states.tsx";
import { LiveRewardWallet } from "./rewards.tsx";
import { LiveRewardOperator } from "./reward-operator.tsx";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";
import type { KaraokeWallet, LearningActions } from "../karaoke/page.tsx";

import { CommunityAppShell } from "./app-shell.tsx";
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
import { ChooseHandle } from "../shell/choose-handle.tsx";
import {
  acceptedJoin, createCommunityMembership, MemberActionError, type MembershipState,
} from "../shell/community-membership.ts";
import type {
  ShellFeatureContext,
  ShellIntegrations,
} from "../shell/interfaces.ts";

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
export function App(props: { integrations?: ShellIntegrations } = {}) {
  const walletPage = ["/wallet", "/verify/very", "/operator/rewards"].includes(
    location.pathname,
  );
  const initialPractice = activityRoute(new URL(location.href));
  const initialDance = danceRoute(new URL(location.href));
  const [name, setName] = createSignal(""),
    [view, setView] = createSignal(appView(location.hash)),
    [fragment, setFragment] = createSignal(location.hash),
    [dancing, setDancing] = createSignal(initialDance),
    [routeNotice, setRouteNotice] = createSignal(""),
    [boot, setBoot] = createSignal<CommunityClientConfig | null>(null),
    [session, setSession] = createSignal<CommunitySessionView | null>(null),
    [capabilities, setCapabilities] =
      createSignal<CommunityCapabilities | null>(null),
    [feed, setFeed] = createSignal<CommunityFeed | null>(null),
    [videoFeedVersion, setVideoFeedVersion] = createSignal(0),
    [composerInitialVideo, setComposerInitialVideo] = createSignal<{
      readonly song: { readonly postId: string; readonly communityId: string };
      readonly danceIntent: "new_choreography";
    } | undefined>(),
    [rewardOffers, setRewardOffers] =
      createSignal<RewardAvailableOffers | null>(null),
    [busy, setBusy] = createSignal(false),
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
  const actionOwner = createLearningActionOwner(setLearningActions);
  onCleanup(actionOwner.clear);
  let sessionRead = 0;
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
  onCleanup(() => { sessionRead++; danceAuthority.dispose(); });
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
  const danceNavigation = () => boot() ? {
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
    if (url.href !== location.href) history.pushState(null, "", url);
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
    if (url.href !== location.href) history.pushState(null, "", url);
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
    history.replaceState(null, "", withoutActivity(new URL(location.href)));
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
    void run(signIn);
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
      setHistoryGeneration((value) => value + 1);
    }
    if (before && (before.mossAddress !== next?.mossAddress || before.csrf !== next?.csrf)) joinIntent++;
    setSession(next);
    membership.sync();
  }
  async function refresh() {
    setBootPending(true);
    try {
      await refreshSession();
      const [config, community, caps, posts] = await Promise.all([
        get<CommunityClientConfig>("/.well-known/pirate-client.json"),
        get<{ name: string }>("/api/public/community"),
        get<CommunityCapabilities>("/api/capabilities"),
        get<CommunityFeed>("/api/feed"),
      ]);
      if (
        config.schema !== "pirate.community-client-config/1" ||
        config.canonicalOrigin !== location.origin ||
        config.fixture === true
      )
        throw new Error(
          "This is not the live community. Open its canonical address.",
        );
      if (boot()?.communityId !== config.communityId) {
        invalidateDance();
        setHistoryGeneration((value) => value + 1);
      }
      setBoot(config);
      membership.sync();
      setName(community.name);
      document.title = `${community.name} · Pirate`;
      setCapabilities(caps);
      setFeed(posts);
      if (caps.publicVideo) setVideoFeedVersion((value) => value + 1);
      if (!walletPage) syncActivity(posts, caps);
      // Reward offers are optional. Study must never wait for them.
      if (session() && caps.rewards && !walletPage) void loadRewardOffers();
      else {
        offersRequest++;
        setRewardOffers(null);
      }
    } finally {
      setBootPending(false);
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
    setError(false);
    try {
      await action();
    } catch (failure) {
      setError(true);
      setStatus(
        failure instanceof Error
          ? failure.message
          : "This step could not complete.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function signInOnce(mega: Awaited<ReturnType<typeof moss>>) {
    setStatus("Continue in MOSS to sign in.");
    const account = await mega.connect();
    if (!account?.address) throw new Error("MOSS sign-in was cancelled.");
    // Plain SIWE, or the V4 sign-in: one SIWE text that is both the sign-in
    // and the standing publication permission. Either is signed as text.
    const challenge = await post<{
      id: string;
      message: string;
      kind?: "sign-in-v4";
    }>("/api/auth/challenge", { address: account.address });
    const signed = await mega.signMessage(challenge.message);
    if (signed.status !== "success" || !signed.signature)
      throw new Error("The sign-in message was not signed.");
    await post("/api/auth/verify", {
      id: challenge.id,
      signature: signed.signature,
    });
    // Only the session here: the page (and any Study link) opens once, after
    // the permission below is settled.
    await refreshSession();
  }
  async function signIn() {
    sessionRead++;
    invalidateDance();
    composerRuntime.invalidate();
    setSettling(true);
    membership.sync();
    try {
      await settleSignIn();
    } finally {
      setSettling(false);
      membership.sync();
      }
  }
  async function settleSignIn() {
    setStatus("Opening MOSS…");
    const mega = await moss();
    await signInOnce(mega);
    // Results are always public. A session still reads "off" when an old
    // withdrawal is on record, or when a slow check meant this sign-in was not
    // yet recorded as the publication permission. Either way, clear any old
    // withdrawal and sign the same text once more. If that check is still
    // unavailable, stay signed in; signing in again later completes it.
    const current = session();
    if (current?.publicResults === "off") {
      const cleared = await post(
        "/api/learning/public-results/on",
        {},
        current.csrf,
      ).then(
        () => true,
        () => false,
      );
      // Declining this second prompt leaves the first sign-in in place.
      if (cleared) await signInOnce(mega).catch(() => undefined);
    }
    await refresh();
    setStatus(session() ? "Signed in. Choose a song to study or sing." : "");
  }
  // Owner-only publishing has no creator connection step. Preserved creator
  // connection routes stay on the server for the deferred integration.
  void run(async () => {
    try {
      await refresh();
    } finally {
      setOpening(false);
    }
    setStatus("");
  });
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
  let composerScope = "",
    composerGeneration = "";
  const composerContext = (): CommunityHostContext | null => {
    const config = boot(),
      current = settling() ? null : session();
    const accountId = profileIntegration.ownerAccountId();
    const caps = capabilities(),
      songs = feed();
    if (!config || !current || !accountId || !caps || !songs) {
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
    !bootPending() && error() && (!boot() || !capabilities() || !feed());
  // One application Solid owner. No route/renderer/getter constructs a scope.
  const composerRuntime = createCommunityComposerScope({
    current: composerContext,
    loading: () =>
      settling() ||
      bootPending() ||
      (!error() &&
        session() !== null &&
        Boolean(boot()) &&
        profileIntegration.state().view.kind === "loading"),
    refreshFeed: async () => {
      const owner = composerRuntime.runtime();
      if (!owner) return;
      const posts = await get<CommunityFeed>("/api/feed");
      if (!owner.active()) return;
      if (
        posts.schema !== "pirate.community-feed/1" ||
        posts.communityId !== owner.owner.communityId
      )
        throw new Error("The published feed changed community.");
      setFeed(posts);
    },
  });
  const [memberState, setMemberState] = createSignal<MembershipState>({
    ownerKey: null, join: null, name: null, joining: false, naming: false,
    nameOpen: false, joinUncertain: false, nameUncertain: false, error: null,
  }, { ownedWrite: true });
  let joinIntent = 0;
  let joinReturnFocus: HTMLElement | undefined;
  let memberClosing = false;
  const membershipSupported = () => capabilities() !== null && capabilities()?.membership !== false;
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
      await run(signIn);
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
    await run(signIn);
    if (!session()) throw new Error("Sign in was not completed.");
    await profileIntegration.controller()?.load();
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
      await post("/api/logout", {}, current.csrf);
      setSession(null);
      actionOwner.clear();
      setStatus("Signed out.");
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
  return (
    <CommunityAppShell
      name={name()}
      communityId={boot()?.communityId ?? ""}
      publicProfileAuthor={publicProfileAuthor(fragment())}
      ownPublicProfile={publicProfileAuthor(fragment()) === session()?.authorId}
      view={view()}
      walletPage={walletPage}
      rewards={capabilities()?.rewards === true}
      practiceOpen={practiceOpen()}
      signedIn={!!session()}
      ready={!!boot()}
      busy={busy() || settling()}
      canSignIn={capabilities()?.signIn === true}
      accountSeed={session()?.mossAddress}
      composing={
        view() === "publish" &&
        !!session() &&
        (session()?.publisher === true || capabilities()?.publicVideo === true)
      }
      onSignIn={() => void run(signIn)}
    >
      <Show when={membershipSupported()}><ChooseHandle
        communityName={name()}
        state={memberView()}
        returnFocus={() => joinReturnFocus?.isConnected ? joinReturnFocus :
          document.querySelector<HTMLElement>("[data-community-name-entry]") ?? undefined}
        onClose={closeMemberRoute}
        onPrepare={(label) => { void membership.prepareName(label); }}
        onConsent={() => { void membership.consent(); }}
        onCheck={() => { void membership.checkName(); }}
        onReconcile={() => { void membership.reconcile(); }}
      /></Show>
      <Show when={walletPage && session() && !settling()}>
        <Show
          when={location.pathname === "/operator/rewards"}
          fallback={
            <LiveRewardWallet
              csrf={session()!.csrf}
              onExit={() => location.assign("/")}
            />
          }
        >
          <LiveRewardOperator
            csrf={session()!.csrf}
            onExit={() => location.assign("/wallet")}
          />
        </Show>
      </Show>
      <Show when={walletPage && (!session() || settling())}>
        <main class="live-main">
          <h1>Sign in to view your wallet</h1>
          <p role="status">{status()}</p>
        </main>
      </Show>
      <DancePageMount
        communityId={boot()?.communityId ?? ""}
        route={dancing()}
        session={danceSession}
        capability={selectedDanceCapability(capabilities(), boot()?.communityId ?? "")}
        loading={!boot() || !capabilities()}
        onCreateDance={capabilities()?.publicVideo ? openNewDanceComposer : undefined}
        onOpenQueue={() => openDance({ kind: "queue" })}
        onBack={closeDance}
        onSignIn={() => void run(signIn)}
        onReview={review => openDance({ kind: "review", reviewId: review.reviewId })}
        onManage={reviewId => openDance({ kind: "review", reviewId })}
        onAccessLost={danceAccessLost}
      />
      <LearningPageMount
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
        onConnect={() => void run(signIn)}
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
      <Show when={opening() && !studying() && !singing()}>
        <div class="live-study-overlay">
          <Show
            when={initialPractice.kind === "sing"}
            fallback={<StudyLoading onExit={closeStudy} />}
          >
            <KaraokeRouteLoadingState label="Loading karaoke" onExit={closeStudy} />
          </Show>
        </div>
      </Show>
      <Show when={!walletPage && !practiceOpen()}>
        <Show
          when={
            status() && !(view() === "publish" && composerBootstrapFailed())
          }
        >
          <p
            class={`live-status${error() ? " live-error" : ""}`}
            role="status"
            aria-live="polite"
          >
            {status()}
          </p>
        </Show>
        <Show when={error() && feed()}>
          <Button
            variant="outline"
            disabled={busy()}
            onClick={() =>
              void run(async () => {
                await refresh();
                setStatus("");
              })
            }
          >
            Try again
          </Button>
        </Show>
        <Show when={routeNotice()}>
          <p role="status" class="px-5 py-3 text-sm">
            {routeNotice()}{" "}
            <a href="/#/songs" onClick={closeStudy}>
              Browse songs
            </a>
          </p>
        </Show>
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
          canSignIn={capabilities()?.signIn === true}
          canSignOut={!!session() && !settling()}
          walletAvailable={capabilities()?.rewards === true}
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
              communityId={boot()?.communityId ?? ""}
              feed={feed()}
              session={session()}
              settling={settling()}
              busy={busy()}
              error={error()}
              study={capabilities()?.study === true}
              publisher={session()?.publisher === true}
              canSignIn={capabilities()?.signIn === true}
              rewards={capabilities()?.rewards === true}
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
                ...(capabilities()?.publicVideo &&
                props.integrations?.publicFeed === undefined
                  ? {
                      publicFeed: () => (
                        <PublicVideoFeedSection
                          refreshKey={videoFeedVersion()}
                        />
                      ),
                    }
                  : {}),
              }}
              context={featureContext}
              onNavigate={(href) =>
                location.assign(
                  fragmentNavigationHref(href, new URL(location.href)),
                )
              }
              onLearningLink={navigateLearning}
              onSignIn={() => void run(signIn)}
              onSignOut={() =>
                void run(async () => {
                  const current = session();
                  if (!current) return;
                  sessionRead++;
                  joinIntent++; membership.clear();
                  invalidateDance();
                  composerRuntime.invalidate();
                  savedKaraokeHistory.clear();
                  await post("/api/logout", {}, current.csrf);
                  setSession(null);
                  actionOwner.clear();
                  setStatus("Signed out.");
                })
              }
              onRefresh={() => void run(refresh)}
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
                <CommunityPendingSongs
                  scope={composerRuntime}
                  onOpenStatus={() => location.assign("/#/publish")}
                />
              )}
              pendingSongCount={composerRuntime.count()}
              composer={() => (
                <CommunityComposerHost
                  open={view() === "publish"}
                  scope={composerRuntime}
                  unavailable={() =>
                    composerBootstrapFailed()
                      ? {
                          message:
                            status() ||
                            "The community is temporarily unavailable. Please try again.",
                          retrying: busy(),
                          onRetry: () =>
                            void run(async () => {
                              setStatus("");
                              await refresh();
                            }),
                        }
                      : null
                  }
                  videoEnabled={capabilities()?.publicVideo === true}
                  initialVideo={composerInitialVideo()}
                  onMediaPosted={() => {
                    setComposerInitialVideo(undefined);
                    setVideoFeedVersion((value) => value + 1);
                  }}
                  onOpenChange={(open) => {
                    if (!open) {
                      setComposerInitialVideo(undefined);
                      location.assign("/#/");
                    }
                  }}
                />
              )}
            />
          )}
        </MountedCommunityProfiles>
      </Show>
    </CommunityAppShell>
  );
}
export const disposeApplication = render(() => <App />, document.getElementById("app")!);
