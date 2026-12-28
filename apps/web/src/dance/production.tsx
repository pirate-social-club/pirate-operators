import { memberFetch, publicService } from "../live/member-service.ts";
import { guideAudio } from "./member-playback.ts";
import { createMemo, createSignal, onCleanup, onSettled, Show } from "solid-js";
import type {
  DanceConsentPolicy,
  DanceVerdict,
} from "../../../../packages/dance/contracts.ts";
import { sameDanceTarget } from "../../../../packages/dance/production.ts";
import type { AnyDanceReview } from "./capture.ts";
import { DanceClientError, privateAccessLost } from "./client.ts";
import { songKeyOf } from "../../../../packages/protocol/records.ts";
import { ownerTransport } from "../live/early-read.ts";
import { DancePage, DancePageLoading } from "./dance-page.tsx";
import { DanceOperatorQueueView } from "./operator-queue.tsx";
import { DanceSongPage, type DanceDetails } from "./source/dance-song-page.tsx";
import { danceReferenceIdForMedia } from "../../../../packages/community-media/choreography.ts";
import { mediaClient } from "../media/client.ts";
import type { PublicSongView } from "../api-contract.ts";
import { fallbackUserName } from "../shell/fallback-name.ts";
import { memberSongArtworkSrc } from "../shell/playback-access.ts";
import type { ProfileClient } from "../shell/profiles/client.ts";
import { DanceReviewPage } from "./source/dance-review-page.tsx";
import { DanceResultPage } from "./source/dance-result-page.tsx";
import { createProductionDanceAccount, type DanceSessionProducer } from "./source/production-account.ts";
import { createProductionDanceApi } from "./source/production-api.ts";
import { createDancePrivateMediaPort } from "./source/media-adapter.ts";
import { createDancePlaybackPort } from "./source/playback-adapter.ts";
import { createDanceSourceServices } from "./source/services.ts";
import { createBrowserDanceRecordingStorage } from "./source/dance-recording-storage.ts";
import { assertCapture, captureTarget, danceScopeKey, type DanceScope, type DanceSourcePorts } from "./source/ports.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { CHAIN_WAIT_MS, chainWaitWords, waitsForChain } from "../live/chain-wait.ts";
import { accountRestrictedSentence, checkAccountRestricted, isAccountRestricted, isCheckingAccountRestricted } from "../live/account-restricted.ts";
import { wordsAttrs } from "../live-status-locale.ts";

/** What the community's public answer calls a song, if it has the song. */
export type DanceSongNames = (postId: string) =>
  { readonly chainId: number; readonly postsContract: string; readonly communityId: string } | undefined;

/** The community's public answers, for the words beside a dance's video. */
export interface DancePublicFacts {
  readonly songs: () => readonly PublicSongView[] | undefined;
  readonly profiles: () => Pick<ProfileClient, "public"> | undefined;
}
/** A dance of an older video goes without its dancer. */
const VIDEO_PAGES = 5;

/** The dancer is the author of the public video that the dance came from. */
export async function danceDetails(
  facts: DancePublicFacts,
  target: { communityId: string; songKey: string; reference: { id: string } | null },
  postId: string | null,
  signal: AbortSignal,
): Promise<DanceDetails> {
  const video = async () => {
    if (!target.reference) return undefined;
    // Not the client of Home: a second read there ends the one under way.
    const videos = mediaClient(() => "");
    let cursor: string | undefined;
    for (let page = 0; page < VIDEO_PAGES; page++) {
      const answer = await videos.feed(cursor, signal);
      const found = answer.items.find((item) => item.songKey === target.songKey &&
        danceReferenceIdForMedia({ communityId: target.communityId, songKey: target.songKey, resourceId: item.id }) === target.reference!.id);
      if (found || !answer.cursor) return found;
      cursor = answer.cursor;
    }
  };
  const shown = await video().catch(() => undefined);
  const songId = postId ?? shown?.songPostId;
  const song = facts.songs()?.find((item) => item.manifest.postId === songId);
  const author = shown?.authorId;
  const profile = author && await facts.profiles()?.public(author, signal).catch(() => undefined);
  return {
    artist: song?.artist ?? shown?.artist,
    artwork: song && memberSongArtworkSrc(song),
    dancer: author && ((profile && profile.displayName) || fallbackUserName(author)),
  };
}

/** Construct per Root owner generation; dispose on route-owner teardown. This
 * composes the existing machine/controllers/IDB original and command stores.
 * maximumBytes is the selected source3 policy, not inferred readiness. */
export function createProductionDanceProducer(input: {
  session: DanceSessionProducer;
  maximumBytes: number;
  fetcher?: typeof fetch;
  profile?: "private-v2";
  songNames?: DanceSongNames;
}) {
  const owner = createProductionDanceAccount({ session: input.session, fetcher: input.fetcher ?? ownerTransport(input.session.current) });
  // The profile and video clients already apply memberFetch themselves.
  const sendRequest: typeof fetch = (url, init) => {
    if (!publicService) return (input.fetcher ?? fetch)(url, init);
    if (url instanceof URL) return guideAudio(url, init);
    if (typeof url === "string" && url.startsWith("/api/")) return memberFetch(url, init, input.fetcher);
    throw Error("dance_request_refused");
  };
  const api = createProductionDanceApi({ owner, fetcher: sendRequest });
  const active = new Set<DanceSourcePorts>();
  let disposed = false;
  const check = (scope: DanceScope) => {
    const current = owner.currentOwner();
    if (disposed || !current || current.communityId !== scope.communityId ||
      current.accountId !== scope.accountId || current.sessionKey !== scope.sessionKey)
      throw new DanceClientError("dance_account_changed");
  };
  const playback = createDancePlaybackPort({
    songGrant: (c, signal) => api.guide(c, signal), reference: (target, signal) => api.reference(target, signal),
    fetcher: sendRequest,
  });
  function source(scope: DanceScope, consent: DanceConsentPolicy,
    current: () => DanceScope | null): DanceSourcePorts {
    check(scope);
    const lifetime = new AbortController();
    const currentScope = () => {
      try { check(scope); } catch { return null; }
      const fresh = current();
      return !lifetime.signal.aborted && fresh && danceScopeKey(fresh) === danceScopeKey(scope) ? fresh : null;
    };
    const checked = (transport: typeof fetch): typeof fetch => async (url, init = {}) => {
      if (!currentScope()) throw new DanceClientError("dance_account_changed");
      const response = await transport(url, { ...init,
        signal: init.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal });
      if (!currentScope()) throw new DanceClientError("dance_account_changed");
      if (response.status === 401 || response.status === 403) {
        owner.deny(response.status);
        throw new DanceClientError("dance_request_denied", false, response.status);
      }
      return response;
    };
    const send = checked(sendRequest);
    const sourcePlayback = createDancePlaybackPort({
      songGrant: async (c, signal) => { assertCapture(c, scope); return api.guide(c, signal); },
      reference: (target, signal) => api.reference(target, signal), fetcher: send,
      isCurrent: () => !!currentScope(),
    });
    const result = createDanceSourceServices({
      account: scope, target: scope, current: currentScope, consent,
      csrf: owner.currentOwner()!.csrf, fetcher: send,
      captureProfile: input.profile === "private-v2" ? {version:"pirate.dance-capture-request/2",
        target:{communityId:scope.communityId,songKey:scope.songKey,songRevision:scope.songRevision,audioSha256:scope.audioSha256,
          reference:scope.reference?{id:scope.reference.id,revision:scope.reference.revision}:null,offerId:scope.offerId},
        publication:{kind:"private"}} : undefined,
      media: createDancePrivateMediaPort({ scope, currentScope,
        csrf: () => owner.currentOwner()?.csrf ?? "", maximumBytes: input.maximumBytes, fetcher: checked(input.fetcher ?? fetch) }),
      playback: sourcePlayback,
      captureAccess: async (c, signal) => { assertCapture(c, scope); await api.captureAccess(c, signal); check(scope); },
    });
    const owned: DanceSourcePorts = { ...result,
      recordingStorage: createBrowserDanceRecordingStorage(scope.accountId),
      dispose() { lifetime.abort(); result.dispose?.(); active.delete(owned); } };
    active.add(owned);
    return owned;
  }
  const unsubscribe = owner.account.subscribe(() => { for (const value of [...active]) value.dispose?.(); });
  return { account: owner.account, catalogue: api.catalogue, playback, source,
    deniedStatus: owner.deniedStatus,
    checkRestricted: () => checkAccountRestricted(input.fetcher),
    async songKeyForPost(postId: string, signal: AbortSignal) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      // The key is a digest of these public names, so nobody has to be asked.
      const names = input.songNames?.(postId);
      if (names && /^0x[0-9a-f]{64}$/.test(postId) && /^0x[0-9a-f]{64}$/.test(names.communityId) &&
        /^0x[0-9a-fA-F]{40}$/.test(names.postsContract) && Number.isSafeInteger(names.chainId) && names.chainId > 0)
        return songKeyOf({ chainId: names.chainId, posts: names.postsContract.toLowerCase() as `0x${string}`,
          communityId: names.communityId as `0x${string}`, postId: postId as `0x${string}` });
      return api.songKeyForPost(postId, signal);
    },
    async queue(cursor: string | null, signal: AbortSignal) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      return api.queue(cursor, signal);
    },
    /** Whether this member may post a new dance to this song now: one question,
     * and a post is checked again. It writes nothing. */
    async mayPostDance(postId: string, signal: AbortSignal) {
      const asked = owner.currentOwner();
      if (disposed || !asked) return false;
      const revision = publicService
        ? await sendRequest("/api/media/songs/" + postId, { signal }).then(async reply =>
          reply.ok ? (await reply.json() as { songRevision: number }).songRevision : null) : null;
      if (publicService && (!revision || !Number.isSafeInteger(revision))) return false;
      const response = await sendRequest(
        `/api/media/songs/${encodeURIComponent(postId)}/preflight`,
        {
          method: "POST", credentials: "same-origin", cache: "no-store", signal,
          headers: { "content-type": "application/json", "x-csrf-token": asked.csrf, ...(revision ? { "x-pirate-song-revision": String(revision) } : { "x-media-account": asked.accountId }) },
          body: JSON.stringify({ song_post_id: postId, dance_intent: "new_choreography" }),
        },
      );
      if (!response.ok) return false;
      const answer = (await response.json()) as {
        state?: string; song_post_id?: string; canonical_duration_samples?: number;
      };
      return answer.state === "ready" && answer.song_post_id === postId &&
        Number.isSafeInteger(answer.canonical_duration_samples) &&
        answer.canonical_duration_samples! >= 6 * 48_000;
    },
    recordingUrl: (mediaId: string) => `/api/media/${encodeURIComponent(mediaId)}/playback`,
    async operatorReview(id: string, signal: AbortSignal) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      return api.operatorReview(id, signal);
    },
    async decide(
      id: string,
      revision: number,
      verdict: DanceVerdict,
      consentVersion: string | undefined,
      signal: AbortSignal,
      commandId?: string,
    ) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      return api.decide(id, revision, verdict, consentVersion, signal, commandId);
    },
    async reviewSource(id: string, signal: AbortSignal) {
      const account = await owner.account.load(signal);
      if (!account) throw new DanceClientError("dance_request_denied", false, 401);
      const review = await api.review(id, signal);
      const scope = { ...captureTarget(review.capture), ...account };
      const receipt = review.capture.consent;
      if (!receipt) throw Error("dance_consent_receipt_missing");
      // Historical review does not imply current permission to create a take.
      const provided = source(scope, { version: receipt.version, termsHash: receipt.termsHash,
        publicityPolicyHash: receipt.publicityPolicyHash, text: "", admission: "review_pending" },
        () => owner.account.current() ? { ...scope, ...owner.account.current()! } : null);
      const held = async (): Promise<never> => { throw Error("dance_fresh_capture_requires_catalogue"); };
      return { review, source: { ...provided, client: { ...provided.client,
        capture: held, prepareCapture: held } } };
    },
    async reviewSongLabel(review: AnyDanceReview, signal: AbortSignal): Promise<string | undefined> {
      const current = owner.currentOwner();
      if (disposed || !current) throw new DanceClientError("dance_account_changed");
      const target = captureTarget(review.capture);
      if (
        current.communityId !== target.communityId ||
        current.accountId !== target.accountId
      ) {
        throw new DanceClientError("dance_account_changed");
      }
      const page = await api.catalogue.options(
        { communityId: target.communityId, accountId: target.accountId, songKey: target.songKey },
        signal,
      );
      if (signal.aborted) return undefined;
      const matched = page.choices.find((choice) => sameDanceTarget(choice, target));
      const title = matched?.title.trim();
      return title ? title : undefined;
    },
    dispose() { if (disposed) return; disposed = true; unsubscribe();
      for (const value of [...active]) value.dispose?.(); api.dispose(); owner.dispose(); },
  };
}

export type DanceProductionRoute =
  /** `danceId` opens that dance at once; null is the song's own dance. It is
   * never part of the address, so a reload shows the song's dances. */
  | { kind: "song"; songKey: string; danceId?: string | null }
  | { kind: "post"; postId: string }
  | { kind: "review" | "result"; reviewId: string }
  | { kind: "queue" };

/** Root keys this composition by owner generation + route identity. It owns
 * normal App mounting/history/Back; this is the real feature composition. */
export function DanceProductionPage(props: {
  producer: ReturnType<typeof createProductionDanceProducer>;
  communityId: string;
  route: DanceProductionRoute;
  fetcher?: typeof fetch;
  resolveSongPostId?(songKey: string): string | null;
  facts?: DancePublicFacts;
  /** False while only the quick answer says that members post videos here. */
  postingConfirmed?: boolean;
  onCreateDance?(postId: string): void;
  onOpenQueue?(): void;
  onBack(): void;
  onSignIn(): void;
  onReview(review: AnyDanceReview): void;
  onManage(reviewId: string): void;
  onTryAgain?(review: AnyDanceReview): void;
  onAccessLost(): void;
}) {
  const route = props.route;
  const [loaded, setLoaded] = createSignal<{ source: DanceSourcePorts; review: AnyDanceReview }>();
  const [songLabel, setSongLabel] = createSignal<string | undefined>(undefined);
  const [songKey, setSongKey] = createSignal(route.kind === "song" ? route.songKey : "");
  /** Why there is nothing to show; empty while it loads. */
  const [problem, setProblem] = createSignal("");
  const [denied, setDenied] = createSignal(false);
  const [chainWaits, setChainWaits] = createSignal(false);
  const request = new AbortController();
  const clear = () => {
    loaded()?.source.dispose?.();
    setLoaded(undefined);
    setSongLabel(undefined);
    setSongKey("");
  };
  let alive = true, lost = false;
  const deniedTitle = route.kind === "post" || route.kind === "song" ? "Sign in to view this dance." : "Sign in to view your recording.";
  const loseAccess = (title: string, status?: number) => {
    if (lost) return;
    lost = true;
    request.abort(); clear(); setDenied(true); setProblem(title);
    if (status === 403) void props.producer.checkRestricted().then((blocked) => { if (alive && !blocked) props.onAccessLost(); });
    else props.onAccessLost();
  };
  const unsubscribe = route.kind === "queue" ? () => {} : props.producer.account.subscribe(() => loseAccess(deniedTitle, props.producer.deniedStatus() ?? undefined));
  let again: ReturnType<typeof setTimeout> | undefined;
  /** One that waits for the chain asks again by itself. */
  const failed = (error: unknown, title: string) => {
    const waits = waitsForChain(error);
    setChainWaits(waits);
    setProblem(waits ? chainWaitWords().title : title);
    clearTimeout(again);
    if (waits) again = setTimeout(load, CHAIN_WAIT_MS);
  };
  const load = () => {
    if (route.kind === "song" || route.kind === "queue") return;
    clearTimeout(again);
    setProblem("");
    if (route.kind === "post") {
      void props.producer.songKeyForPost(route.postId, request.signal).then(key => {
        if (!request.signal.aborted) setSongKey(key);
      }).catch(error => {
        if (request.signal.aborted) return;
        if (privateAccessLost(error)) loseAccess("Sign in to view this dance.", (error as { status?: number })?.status ?? props.producer.deniedStatus() ?? undefined);
        else failed(error, "Couldn’t load this dance");
      });
      return;
    }
    void props.producer.reviewSource(route.reviewId, request.signal).then(value => {
      if (request.signal.aborted) { value.source.dispose?.(); return; }
      setLoaded(value);
      // Optional song title read never blocks rendering the authenticated review or trusted sent date.
      void props.producer.reviewSongLabel(value.review, request.signal).then(label => {
        if (request.signal.aborted || loaded()?.review !== value.review) return;
        setSongLabel(label);
      }).catch(error => {
        if (request.signal.aborted) return;
        if (privateAccessLost(error)) loseAccess("Sign in to view your recording.", (error as { status?: number })?.status ?? props.producer.deniedStatus() ?? undefined);
      });
    }).catch(error => {
      if (request.signal.aborted) return;
      clear();
      if (privateAccessLost(error)) loseAccess("Sign in to view your recording.", (error as { status?: number })?.status ?? props.producer.deniedStatus() ?? undefined);
      else failed(error, "Couldn’t load your recording");
    });
  };
  onSettled(load);
  onCleanup(() => { alive = false; clearTimeout(again); unsubscribe(); request.abort(); loaded()?.source.dispose?.(); });
  const waiting = () => (
    <Show
      when={problem() && !(denied() && isCheckingAccountRestricted())}
      fallback={
        <DancePageLoading
          kind={route.kind === "post" || route.kind === "song" ? "song" : "recording"}
          onBack={props.onBack}
        />
      }
    >
      <DancePage title="Dance" backLabel="Back to song" onBack={props.onBack}>
        <Show
          when={denied()}
          fallback={
            <ErrorState page="whole" error tone="failed" title={problem()}
              description={chainWaits() ? chainWaitWords().page : undefined}
              primaryAction={{ label: "Try again", onClick: load }} />
          }
        >
          <ErrorState
            page="whole"
            tone="calm"
            title={isAccountRestricted() ? accountRestrictedSentence() : problem()}
            {...(isAccountRestricted() ? wordsAttrs(accountRestrictedSentence()) : {})}
            primaryAction={isAccountRestricted() ? undefined : { label: "Sign in", onClick: props.onSignIn }}
          />
        </Show>
      </DancePage>
    </Show>
  );
  if (route.kind === "queue") {
    return (
      <DanceOperatorQueueView
        producer={props.producer}
        onBack={props.onBack}
        onSignIn={props.onSignIn}
        onAccessLost={props.onAccessLost}
      />
    );
  }
  if (route.kind === "song" || route.kind === "post") {
    const postIdForSong = () =>
      route.kind === "post"
        ? route.postId
        : songKey()
          ? (props.resolveSongPostId?.(songKey()) ?? null)
          : null;
    const canCreateDance = async (key: string, signal: AbortSignal) => {
      const postId = postIdForSong();
      return !!postId && key === songKey() &&
        await props.producer.mayPostDance(postId, signal);
    };
    return <Show when={songKey()}
      fallback={waiting()}>
      <DanceSongPage communityId={props.communityId} songKey={songKey()}
      openDanceId={route.kind === "song" ? route.danceId : undefined}
      account={props.producer.account} catalogue={props.producer.catalogue} playback={props.producer.playback}
      source={props.producer.source}
      details={(target, signal) => props.facts
        ? danceDetails(props.facts, target, postIdForSong(), signal) : Promise.resolve({})}
      canCreateDance={props.onCreateDance ? canCreateDance : undefined}
      postingConfirmed={props.postingConfirmed}
      onCreateDance={props.onCreateDance ? () => {
        const postId = postIdForSong();
        if (postId) props.onCreateDance!(postId);
      } : undefined}
      onOpenQueue={props.onOpenQueue}
      onBack={props.onBack} onSignIn={props.onSignIn} onReview={props.onReview} /></Show>;
  }
  const childAccessLost = () => loseAccess("Sign in to view your recording.", props.producer.deniedStatus() ?? undefined);
  return <Show when={loaded()} fallback={waiting()} keyed>
    {value => route.kind === "result" ? <DanceResultPage source={value.source} songLabel={songLabel()} reviewId={route.reviewId}
      onBack={props.onBack} onManage={() => props.onManage(route.reviewId)} onTryAgain={props.onTryAgain} onSignIn={props.onSignIn} onAccessLost={childAccessLost} /> :
      <DanceReviewPage source={value.source} songLabel={songLabel()} reviewId={route.reviewId} onBack={props.onBack} onTryAgain={props.onTryAgain}
        onSignIn={props.onSignIn} onAccessLost={childAccessLost} />}
  </Show>;
}

/** Normal-entry adapter. Root supplies reactive route/session getters and real
 * invalidation notifications. A keyed owner disposes every private controller
 * on navigation/session change while durable command/original bytes remain. */
export function DanceProductionMount(props: {
  session: DanceSessionProducer;
  communityId: string;
  route: DanceProductionRoute | null;
  maximumBytes: number;
  profile?: "private-v2";
  resolveSongPostId?(songKey: string): string | null;
  songNames?: DanceSongNames;
  facts?: DancePublicFacts;
  postingConfirmed?: boolean;
  onCreateDance?(postId: string): void;
  onOpenQueue?(): void;
  onBack(): void;
  onSignIn(): void;
  onReview(review: AnyDanceReview): void;
  onManage(reviewId: string): void;
  onTryAgain?(review: AnyDanceReview): void;
  onAccessLost(): void;
}) {
  const snapshot = createMemo(() => {
    const route = props.route, session = props.session.current();
    if (!route || !props.communityId || (session && session.communityId !== props.communityId)) return null;
    // Read every owner-lifetime signal before freezing the route owner.
    return { route: { ...route }, communityId: props.communityId, sessionKey: session ?
      JSON.stringify([session.generation, session.csrf, session.authorId]) : "anonymous",
      maximumBytes: props.maximumBytes, profile:props.profile };
  });
  return <Show when={snapshot()} keyed>{owner => {
    const producer = createProductionDanceProducer({ session: props.session, maximumBytes: owner.maximumBytes, profile: owner.profile,
      songNames: postId => props.songNames?.(postId) });
    onCleanup(producer.dispose);
    return <DanceProductionPage producer={producer} communityId={owner.communityId} route={owner.route}
      resolveSongPostId={props.resolveSongPostId} facts={props.facts} postingConfirmed={props.postingConfirmed} onCreateDance={props.onCreateDance}
      onOpenQueue={props.onOpenQueue}
      onBack={props.onBack} onSignIn={props.onSignIn} onReview={props.onReview}
      onManage={props.onManage} onTryAgain={props.onTryAgain} onAccessLost={props.onAccessLost} />;
  }}</Show>;
}
