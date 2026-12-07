import { createMemo, createSignal, onCleanup, onSettled, Show } from "solid-js";
import type {
  DanceConsentPolicy,
  DanceOperatorQueue,
  DanceOperatorReview,
  DanceVerdict,
} from "../../../../packages/dance/contracts.ts";
import { sameDanceTarget } from "../../../../packages/dance/production.ts";
import type { AnyDanceReview } from "./capture.ts";
import { DanceClientError, privateAccessLost } from "./client.ts";
import { DanceOwnerReviewSurface } from "./reference-owner-surface.tsx";
import { danceError } from "./presentation.ts";
import { DanceSongPage } from "./source/dance-song-page.tsx";
import { DanceReviewPage } from "./source/dance-review-page.tsx";
import { DanceResultPage } from "./source/dance-result-page.tsx";
import { VideoPlayer } from "./source/platform/video-player.tsx";
import { createProductionDanceAccount, type DanceSessionProducer } from "./source/production-account.ts";
import { createProductionDanceApi } from "./source/production-api.ts";
import { createDancePrivateMediaPort } from "./source/media-adapter.ts";
import { createDancePlaybackPort } from "./source/playback-adapter.ts";
import { createDanceSourceServices } from "./source/services.ts";
import { createBrowserDanceRecordingStorage } from "./source/dance-recording-storage.ts";
import { assertCapture, captureTarget, danceScopeKey, type DanceScope, type DanceSourcePorts } from "./source/ports.ts";
import { Button } from "./design-system.ts";

/** Construct per Root owner generation; dispose on route-owner teardown. This
 * composes the existing machine/controllers/IDB original and command stores.
 * maximumBytes is the selected source3 policy, not inferred readiness. */
export function createProductionDanceProducer(input: {
  session: DanceSessionProducer;
  maximumBytes: number;
  fetcher?: typeof fetch;
  profile?: "private-v2";
}) {
  const owner = createProductionDanceAccount({ session: input.session, fetcher: input.fetcher });
  const api = createProductionDanceApi({ owner, fetcher: input.fetcher });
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
    fetcher: input.fetcher,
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
    const send: typeof fetch = async (url, init = {}) => {
      if (!currentScope()) throw new DanceClientError("dance_account_changed");
      const response = await (input.fetcher ?? fetch)(url, { ...init,
        signal: init.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal });
      if (!currentScope()) throw new DanceClientError("dance_account_changed");
      if (response.status === 401 || response.status === 403) {
        owner.deny();
        throw new DanceClientError("dance_request_denied", false, response.status);
      }
      return response;
    };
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
        csrf: () => owner.currentOwner()?.csrf ?? "", maximumBytes: input.maximumBytes, fetcher: send }),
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
    async songKeyForPost(postId: string, signal: AbortSignal) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      return api.songKeyForPost(postId, signal);
    },
    async queue(cursor: string | null, signal: AbortSignal) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      return api.queue(cursor, signal);
    },
    async operatorReview(id: string, signal: AbortSignal) {
      if (!await owner.account.load(signal)) throw new DanceClientError("dance_request_denied", false, 401);
      return api.operatorReview(id, signal);
    },
    async decide(
      id: string,
      revision: number,
      verdict: DanceVerdict,
      consentVersion: string,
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
  | { kind: "song"; songKey: string }
  | { kind: "post"; postId: string }
  | { kind: "review" | "result"; reviewId: string }
  | { kind: "queue" };

function DanceOperatorQueueView(props: {
  producer: ReturnType<typeof createProductionDanceProducer>;
  onBack(): void;
  onSignIn(): void;
  onAccessLost(): void;
}) {
  const [page, setPage] = createSignal<DanceOperatorQueue | null>(null);
  const [detail, setDetail] = createSignal<DanceOperatorReview | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [denied, setDenied] = createSignal(false);
  const [preview, setPreview] = createSignal(false);
  const verdictCommands = new Map<string, string>();
  let active = true;
  let request: AbortController | undefined;
  const clear = () => {
    request?.abort();
    request = undefined;
    setPreview(false);
    setPage(null);
    setDetail(null);
  };
  const unsubscribe = props.producer.account.subscribe(() => {
    clear();
    setDenied(true);
    setError("Sign in as an authorized reviewer to view dance reviews.");
    props.onAccessLost();
  });
  onCleanup(() => {
    active = false;
    unsubscribe();
    clear();
  });
  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (!active || busy()) return;
    request?.abort();
    const pending = new AbortController();
    request = pending;
    setBusy(true);
    setError("");
    setDenied(false);
    try {
      await work(pending.signal);
    } catch (e) {
      if (!active || pending.signal.aborted) return;
      if (privateAccessLost(e)) {
        clear();
        setDenied(true);
        setError(danceError(e));
        props.onAccessLost();
      } else {
        setError(danceError(e));
      }
    } finally {
      if (active && request === pending) setBusy(false);
    }
  }
  const load = (more = false) =>
    void run(async (signal) => {
      const next = await props.producer.queue(more ? (page()?.cursor ?? null) : null, signal);
      if (!active || signal.aborted) return;
      setPage(
        more && page()
          ? { ...next, items: [...page()!.items, ...next.items] }
          : next,
      );
      setDetail(null);
      setPreview(false);
    });
  const select = (r: DanceOperatorReview) =>
    void run(async (signal) => {
      const fresh = await props.producer.operatorReview(r.reviewId, signal);
      if (!active || signal.aborted) return;
      setDetail(fresh);
      setPreview(false);
    });
  const play = () =>
    void run(async (signal) => {
      const r = detail();
      if (!r) return;
      const fresh = await props.producer.operatorReview(r.reviewId, signal);
      if (!active || signal.aborted) return;
      setDetail(fresh);
      setPreview(true);
    });
  const decide = (verdict: DanceVerdict) =>
    void run(async (signal) => {
      const r = detail();
      const disclosure = r?.reviewDisclosure;
      if (!r || !disclosure) return;
      const key = `${r.reviewId}:${r.revision}:${verdict}:${disclosure.version}`;
      const commandId = verdictCommands.get(key) ?? crypto.randomUUID();
      verdictCommands.set(key, commandId);
      await props.producer.decide(
        r.reviewId,
        r.revision,
        verdict,
        disclosure.version,
        signal,
        commandId,
      );
      if (!active || signal.aborted) return;
      verdictCommands.delete(key);
      const next = await props.producer.queue(null, signal);
      if (!active || signal.aborted) return;
      setPage(next);
      setDetail(null);
      setPreview(false);
    });
  onSettled(() => {
    if (active) load(false);
  });
  return (
    <Show
      when={!denied()}
      fallback={
        <main class="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-8" data-dance-owner="denied">
          <p role="alert">{error() || "This review isn’t available to you."}</p>
          <div class="flex flex-wrap gap-3">
            <Button onClick={props.onSignIn}>Sign in</Button>
            <Button variant="secondary" onClick={props.onBack}>
              Back
            </Button>
          </div>
        </main>
      }
    >
      <DanceOwnerReviewSurface<DanceOperatorReview>
        loading={busy()}
        error={error()}
        page={page()}
        detail={detail()}
        privatePreview={
          detail() && preview() ? (
            <video
              ref={(element) => {
                onCleanup(() => {
                  element.pause();
                  element.removeAttribute("src");
                  element.load();
                });
              }}
              class="w-full max-h-[45dvh] rounded-xl bg-black"
              src={`/api/media/${encodeURIComponent(detail()!.mediaId)}/playback`}
              controls
              playsinline
              preload="metadata"
              aria-label="Submitted private dance recording"
              data-dance-operator-video
            />
          ) : null
        }
        referencePreview={
          detail()?.reference ? (
            <VideoPlayer
              postId={detail()!.reference!.id}
              state={{ playback: "ready", thumbnail: "unavailable" }}
              activation="manual"
              layout="card"
              posterPath={() => ""}
              mint={(_id, signal) =>
                props.producer.playback.reference(
                  {
                    communityId: detail()!.communityId,
                    songKey: detail()!.songKey,
                    songRevision: detail()!.songRevision,
                    audioSha256: detail()!.audioSha256,
                    reference: detail()!.reference,
                    offerId: detail()!.offerId,
                  },
                  signal,
                )
              }
              onAccessLost={() => {
                clear();
                setDenied(true);
                props.onAccessLost();
              }}
            />
          ) : null
        }
        previewReady={preview()}
        reviewDisclosure={detail()?.reviewDisclosure?.text ?? ""}
        canPreview={!!detail() && detail()!.state === "awaiting_review"}
        canDecide={
          !!detail() &&
          detail()!.state === "awaiting_review" &&
          !!detail()!.reviewDisclosure
        }
        status={detail() ? "Waiting for review." : ""}
        onBack={props.onBack}
        onPreview={play}
        onSelect={select}
        onMore={() => load(true)}
        onLoad={() => load(false)}
        onDecide={decide}
      />
    </Show>
  );
}

/** Root keys this composition by owner generation + route identity. It owns
 * normal App mounting/history/Back; this is the real feature composition. */
export function DanceProductionPage(props: {
  producer: ReturnType<typeof createProductionDanceProducer>;
  communityId: string;
  route: DanceProductionRoute;
  fetcher?: typeof fetch;
  resolveSongPostId?(songKey: string): string | null;
  onCreateDance?(postId: string): void;
  onOpenQueue?(): void;
  onBack(): void;
  onSignIn(): void;
  onReview(review: AnyDanceReview): void;
  onManage(reviewId: string): void;
  onAccessLost(): void;
}) {
  const route = props.route;
  const [loaded, setLoaded] = createSignal<{ source: DanceSourcePorts; review: AnyDanceReview }>();
  const [songLabel, setSongLabel] = createSignal<string | undefined>(undefined);
  const [songKey, setSongKey] = createSignal(route.kind === "song" ? route.songKey : "");
  const [status, setStatus] = createSignal(route.kind === "post" ? "Loading dance…" : "Loading your recording…");
  const [denied, setDenied] = createSignal(false);
  const request = new AbortController();
  const clear = () => {
    loaded()?.source.dispose?.();
    setLoaded(undefined);
    setSongLabel(undefined);
    setSongKey("");
  };
  const unsubscribe = props.producer.account.subscribe(() => {
    request.abort(); clear(); setDenied(true); setStatus("Sign in to view your recording."); props.onAccessLost();
  });
  onSettled(() => {
    if (route.kind === "song" || route.kind === "queue") return;
    if (route.kind === "post") {
      void props.producer.songKeyForPost(route.postId, request.signal).then(key => {
        if (!request.signal.aborted) setSongKey(key);
      }).catch(error => {
        if (request.signal.aborted) return;
        if (privateAccessLost(error)) { setDenied(true); setStatus("Sign in to view this dance."); props.onAccessLost(); }
        else setStatus("This dance could not be loaded. Go back and try again.");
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
        if (privateAccessLost(error)) {
          clear();
          setDenied(true);
          setStatus("Sign in to view your recording.");
          props.onAccessLost();
        }
      });
    }).catch(error => {
      if (request.signal.aborted) return;
      clear();
      if (privateAccessLost(error)) { setDenied(true); setStatus("Sign in to view your recording."); props.onAccessLost(); }
      else setStatus("Your recording could not be loaded. Go back and try again.");
    });
  });
  onCleanup(() => { unsubscribe(); request.abort(); clear(); });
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
      if (!postId || !props.onCreateDance) return false;
      const send = props.fetcher ?? fetch;
      const factsRes = await send(
        `/api/media/songs/${encodeURIComponent(postId)}`,
        { signal },
      );
      if (!factsRes.ok) return false;
      const facts = (await factsRes.json()) as {
        version?: string;
        communityId?: string;
        postId?: string;
        songKey?: string;
        songRevision?: number;
        durationSamples?: number;
        allowsDerivatives?: boolean;
      };
      if (
        facts.version !== "pirate.community-video-song-facts/1" ||
        facts.communityId !== props.communityId ||
        facts.postId !== postId ||
        facts.songKey !== key ||
        !Number.isSafeInteger(facts.songRevision) ||
        !Number.isSafeInteger(facts.durationSamples) ||
        facts.durationSamples! < 6 * 48_000 ||
        facts.allowsDerivatives === false
      )
        return false;
      const capRes = await send(
        `/api/media/capability?songKey=${encodeURIComponent(key)}&songRevision=${facts.songRevision}`,
        { signal },
      );
      if (!capRes.ok) return false;
      const cap = (await capRes.json()) as {
        publicPosting?: { allowed?: boolean };
      };
      return cap.publicPosting?.allowed === true;
    };
    return <Show when={songKey()}
      fallback={<main><p role="status">{status()}</p><Show when={denied()}><Button onClick={props.onSignIn}>Sign in</Button></Show><Button onClick={props.onBack}>Back to song</Button></main>}>
      <DanceSongPage communityId={props.communityId} songKey={songKey()}
      account={props.producer.account} catalogue={props.producer.catalogue} playback={props.producer.playback}
      source={props.producer.source}
      canCreateDance={props.onCreateDance ? canCreateDance : undefined}
      onCreateDance={props.onCreateDance ? () => {
        const postId = postIdForSong();
        if (postId) props.onCreateDance!(postId);
      } : undefined}
      onOpenQueue={props.onOpenQueue}
      onBack={props.onBack} onSignIn={props.onSignIn} onReview={props.onReview} /></Show>;
  }
  return <Show when={loaded()} fallback={<main><p role="status">{status()}</p><Show when={denied()}><Button onClick={props.onSignIn}>Sign in</Button></Show><Button onClick={props.onBack}>Back to song</Button></main>} keyed>
    {value => route.kind === "result" ? <DanceResultPage source={value.source} songLabel={songLabel()} reviewId={route.reviewId}
      onBack={props.onBack} onManage={() => props.onManage(route.reviewId)} onSignIn={props.onSignIn} onAccessLost={props.onAccessLost} /> :
      <DanceReviewPage source={value.source} songLabel={songLabel()} reviewId={route.reviewId} onBack={props.onBack}
        onSignIn={props.onSignIn} onAccessLost={props.onAccessLost} />}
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
  onCreateDance?(postId: string): void;
  onOpenQueue?(): void;
  onBack(): void;
  onSignIn(): void;
  onReview(review: AnyDanceReview): void;
  onManage(reviewId: string): void;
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
    const producer = createProductionDanceProducer({ session: props.session, maximumBytes: owner.maximumBytes, profile: owner.profile });
    onCleanup(producer.dispose);
    return <DanceProductionPage producer={producer} communityId={owner.communityId} route={owner.route}
      resolveSongPostId={props.resolveSongPostId} onCreateDance={props.onCreateDance}
      onOpenQueue={props.onOpenQueue}
      onBack={props.onBack} onSignIn={props.onSignIn} onReview={props.onReview}
      onManage={props.onManage} onAccessLost={props.onAccessLost} />;
  }}</Show>;
}
