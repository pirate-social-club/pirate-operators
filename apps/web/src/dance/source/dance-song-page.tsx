// c7 dance-song-page composition: original grid, selected-reference player,
// account-private latest attempt and recorder. Authenticated owner producer
// replaces central session/persona services; shared routing stays host-owned.
import { createDancePostingViewport, dancePostingAllowed } from "./dance-viewport.ts";
import { isServer } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import {
  Button,
  IconArrowLeft,
  IconMusicNote,
  IconPlus,
  IconButton,
  IconCaretRight,
  Type,
} from "../../design-system.ts";
import { deviceRunsVerifierApp } from "../../lib/verifier-device.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { CHAIN_WAIT_MS, chainWaitWords, waitsForChain } from "../../live/chain-wait.ts";
import { accountRestrictedSentence, isAccountRestricted } from "../../live/account-restricted.ts";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs } from "../../live-status-locale.ts";
import { createMemberPicture } from "../../live/member-picture.ts";
import { danceWatchText } from "../dance-watch-locale.ts";
import { privateAccessLost } from "../client.ts";
import { DANCE_PAGE, DanceGridSkeleton, DancePageHeader } from "../dance-page.tsx";
import { PhoneHandoff } from "../phone-handoff.tsx";
import type { AnyDanceReview } from "../capture.ts";
import type { DanceConsentPolicy } from "../../../../../packages/dance/contracts.ts";
import { DanceRecorderPanel } from "./dance-recorder-panel.tsx";
import type { createDanceRecorder } from "./dance-recorder.ts";
import { VideoPlayer } from "./platform/video-player.tsx";
import {
  assertDanceReview,
  danceResultPresentation,
  danceReviewPending,
  danceReviewPath,
  type DanceResult,
} from "./dance-review-api.ts";
import {
  danceScopeKey,
  type DanceAccount,
  type DanceAccountPort,
  type DanceCatalogue,
  type DancePlaybackPort,
  type DanceReferenceChoice,
  type DanceScope,
  type DanceSourcePorts,
} from "./ports.ts";

function danceVerdictToneClass(result: DanceResult): string {
  if (result.kind === "review" && result.review.canonical?.canonical) {
    return result.review.canonical.verdict === "pass"
      ? "text-success"
      : "text-destructive-text";
  }
  if (result.kind === "review" && result.review.state === "expired") {
    return "text-white/75";
  }
  return "text-white";
}

/** What the community shows about a dance beside its video on a computer. */
export interface DanceDetails {
  readonly artist?: string;
  readonly artwork?: string;
  readonly dancer?: string;
}

/** The song, the dancer and the reward beside the video (Paper 4BS-0). */
function DanceFacts(props: {
  readonly target: DanceReferenceChoice;
  readonly details: DanceDetails | null;
}) {
  const artwork = createMemberPicture(() => props.details?.artwork);
  return (
    <>
      <div class="flex flex-col gap-2">
        <p class="font-medium">{danceWatchText("song")}</p>
        <div class="flex items-center gap-3 rounded-2xl border border-border p-2">
          <span class="grid size-12 shrink-0 place-items-center overflow-hidden rounded-lg bg-secondary text-muted-foreground">
            <Show when={artwork()} fallback={<IconMusicNote aria-hidden="true" class="size-5" />}>
              {(src) => <img src={src()} alt="" class="size-full object-cover" />}
            </Show>
          </span>
          <div class="min-w-0">
            <p dir="auto" class="truncate font-medium">{props.target.title}</p>
            <Show when={props.details?.artist}>
              {(artist) => <p dir="auto" class="truncate text-sm text-muted-foreground">{artist()}</p>}
            </Show>
          </div>
        </div>
      </div>
      <Show when={props.details?.dancer}>
        {(dancer) => (
          <div class="flex flex-col gap-1.5">
            <p class="font-medium">{danceWatchText("danceBy")}</p>
            <p><bdi>{dancer()}</bdi></p>
          </div>
        )}
      </Show>
      <Show when={props.target.offerId}>
        <div class="flex flex-col items-start gap-1.5">
          <p class="font-medium">{danceWatchText("youGet")}</p>
          <span class="rounded-full bg-secondary px-2 py-1 text-sm font-medium text-success">
            {danceWatchText("reward")}
          </span>
        </div>
      </Show>
    </>
  );
}

export interface DanceSongPageProps {
  /** A host may explicitly present reference browsing without posting. */
  readonly browseOnly?: boolean;
  readonly communityId: string;
  readonly songKey: string;
  readonly account: DanceAccountPort;
  readonly catalogue: DanceCatalogue;
  readonly playback: DancePlaybackPort;
  readonly source: (
    scope: DanceScope,
    consent: DanceConsentPolicy,
    current: () => DanceScope | null,
  ) => DanceSourcePorts;
  readonly recorder?: typeof createDanceRecorder;
  /** Read only on a computer. What it cannot tell stays off the page. */
  readonly details?: (
    target: DanceReferenceChoice,
    signal: AbortSignal,
  ) => Promise<DanceDetails>;
  readonly canCreateDance?: (
    songKey: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly onCreateDance?: () => void;
  /** False while nobody has confirmed yet that members may post here. */
  readonly postingConfirmed?: boolean;
  readonly onOpenQueue?: () => void;
  /** Opens this dance once the list is read; null is the song's own dance. */
  readonly openDanceId?: string | null;
  readonly onBack: () => void;
  readonly onSignIn: () => void;
  readonly onReview?: (review: AnyDanceReview) => void;
}
type Ready = {
  account: DanceAccount;
  choices: readonly DanceReferenceChoice[];
  consent: DanceConsentPolicy;
  owner: boolean;
  cursor: string | null;
};
export function DanceSongPage(props: DanceSongPageProps) {
  const viewportAllowsPosting = createDancePostingViewport();
  const postingAllowed = () => !props.browseOnly && viewportAllowsPosting();
  const confirmed = () => !!props.onCreateDance && props.postingConfirmed !== false;
  const [phase, setPhase] = createSignal<
    "loading" | "anonymous" | "error" | "ready"
  >("loading");
  const [value, setValue] = createSignal<Ready | null>(null);
  // Apart from the list: a new list would mount an open recorder again.
  const [canCreate, setCanCreate] = createSignal(false);
  const [selected, setSelected] = createSignal<DanceReferenceChoice | null>(
    null,
  );
  const [detail, setDetail] = createSignal<{
    latest: AnyDanceReview | null;
  } | null>(null);
  const [recording, setRecording] = createSignal<DanceSourcePorts | null>(null);
  const computer = () => !viewportAllowsPosting();
  const [details, setDetails] = createSignal<DanceDetails | null>(null);
  createEffect(
    () => (computer() ? selected() : null),
    (target) => {
      setDetails(null);
      if (!target || !props.details) return;
      const request = new AbortController();
      void props.details(target, request.signal).then(
        (value) => { if (!request.signal.aborted) setDetails(value); },
        () => {},
      );
      return () => request.abort();
    },
  );
  const [busy, setBusy] = createSignal(false),
    [message, setMessage] = createSignal("");
  let alive = true,
    generation = 0,
    selection = 0,
    question = 0,
    asking = false,
    request: AbortController | undefined,
    detailRequest: AbortController | undefined;
  let unsubscribeAccount: (() => void) | undefined;
  const releaseSelection = () => {
    generation++;
    selection++;
    request?.abort();
    detailRequest?.abort();
    untrack(recording)?.dispose?.();
  };
  const clear = () => {
    releaseSelection();
    question++;
    asking = false;
    setCanCreate(false);
    setValue(null);
    setSelected(null);
    setDetail(null);
    setRecording(null);
    setBusy(false);
    setMessage("");
    setPhase("loading");
  };
  const scope = (
    target: DanceReferenceChoice,
    account: DanceAccount,
  ): DanceScope => ({ ...target, ...account });
  const current = () => {
    const target = selected(),
      account = props.account.current(),
      shown = value();
    return alive &&
      target &&
      account &&
      shown &&
      account.accountId === shown.account.accountId &&
      account.sessionKey === shown.account.sessionKey
      ? scope(target, account)
      : null;
  };
  /** The last question counts, whichever answer comes first. */
  async function askToCreate(signal: AbortSignal) {
    const asked = ++question,
      before = untrack(confirmed);
    asking = true;
    const allowed = props.canCreateDance
      ? await props.canCreateDance(props.songKey, signal).catch(() => false)
      : false;
    if (!alive || asked !== question || signal.aborted) return;
    asking = false;
    setCanCreate(allowed);
    // Posting became possible while this was asked, so a refusal may be old.
    if (!allowed && !before && untrack(confirmed))
      await askToCreate(signal);
  }
  const [chainWaits, setChainWaits] = createSignal(false);
  async function load() {
    clear();
    const attempt = generation,
      community = props.communityId,
      song = props.songKey,
      pending = new AbortController();
    request = pending;
    const owns = () =>
      alive &&
      !pending.signal.aborted &&
      generation === attempt &&
      props.communityId === community &&
      props.songKey === song;
    try {
      const account = await props.account.load(pending.signal);
      if (!owns()) return;
      if (!account) {
        setPhase("anonymous");
        return;
      }
      if (!account.accountId || !account.sessionKey || !account.profileLabel)
        throw Error("dance_owner_account_required");
      // The dances do not wait for it. New dance joins them when it is allowed.
      void askToCreate(pending.signal);
      const options = await props.catalogue.options(
        { communityId: community, songKey: song, accountId: account.accountId },
        pending.signal,
      );
      if (!owns()) return;
      const fresh = props.account.current();
      if (
        !fresh ||
        fresh.accountId !== account.accountId ||
        fresh.sessionKey !== account.sessionKey
      )
        return;
      if (
        options.choices.some(
          (c) =>
            c.communityId !== community ||
            c.songKey !== song ||
            !Number.isSafeInteger(c.songRevision) ||
            !Number.isSafeInteger(c.durationMs) ||
            c.durationMs < 6000 ||
            c.durationMs > 30000,
        )
      )
        throw Error("dance_preparation_target_changed");
      setValue({
        account,
        choices: options.choices,
        consent: options.consent,
        owner: options.owner,
        cursor: options.cursor,
      });
      setPhase("ready");
      const wanted = untrack(() => props.openDanceId);
      const target =
        wanted === undefined
          ? undefined
          : options.choices.find((c) => (c.reference?.id ?? null) === wanted);
      if (target) {
        flush();
        void choose(target);
      }
    } catch (error) {
      if (owns()) {
        setValue(null);
        setPhase(privateAccessLost(error) ? "anonymous" : "error");
        const waits = waitsForChain(error);
        setChainWaits(waits);
        if (waits) setTimeout(() => { if (owns()) void load(); }, CHAIN_WAIT_MS);
      }
    }
  }
  async function choose(target: DanceReferenceChoice) {
    const shown = value();
    if (!shown) return;
    const attempt = generation,
      chosen = ++selection,
      pending = new AbortController();
    detailRequest?.abort();
    detailRequest = pending;
    setSelected(target);
    setDetail(null);
    setRecording(null);
    setMessage("");
    setBusy(true);
    try {
      const latest = await props.catalogue.latest(
        scope(target, shown.account),
        pending.signal,
      );
      if (
        !alive ||
        pending.signal.aborted ||
        generation !== attempt ||
        selection !== chosen
      )
        return;
      const actual = current();
      if (
        !actual ||
        danceScopeKey(actual) !== danceScopeKey(scope(target, shown.account))
      )
        return;
      if (latest) assertDanceReview(latest, actual);
      if (
        latest &&
        (latest.capture.learner.accountId !== shown.account.accountId ||
          latest.capture.communityId !== target.communityId ||
          latest.capture.songKey !== target.songKey ||
          latest.capture.songRevision !== target.songRevision ||
          latest.capture.audioSha256 !== target.audioSha256 ||
          (latest.capture.reference?.id ?? null) !==
            (target.reference?.id ?? null) ||
          (latest.capture.reference?.revision ?? null) !==
            (target.reference?.revision ?? null))
      )
        throw Error("dance_preparation_target_changed");
      setDetail({ latest });
    } catch (error) {
      if (
        alive &&
        generation === attempt &&
        selection === chosen &&
        !pending.signal.aborted
      ) {
        if (privateAccessLost(error)) {
          clear();
          setPhase("anonymous");
        } else setMessage("Couldn’t load this dance. Try again.");
      }
    } finally {
      if (
        alive &&
        generation === attempt &&
        selection === chosen &&
        !pending.signal.aborted
      )
        setBusy(false);
    }
  }
  const back = () => {
    selection++;
    detailRequest?.abort();
    recording()?.dispose?.();
    setRecording(null);
    setSelected(null);
    setDetail(null);
    setBusy(false);
    setMessage("");
  };
  const begin = () => {
    if (props.browseOnly || !dancePostingAllowed()) return;
    const shown = value(),
      target = selected(),
      chosen = detail(),
      actual = current();
    if (
      !shown ||
      !target ||
      !chosen ||
      !actual ||
      busy() ||
      shown.owner ||
      !target.recordingAllowed ||
      shown.consent.admission !== "admitted" ||
      (chosen.latest &&
        danceReviewPending({
          kind: "review",
          state: chosen.latest.state,
          review: chosen.latest,
        }))
    )
      return;
    try {
      const source = props.source(actual, shown.consent, current);
      if (danceScopeKey(source.scope) !== danceScopeKey(actual)) {
        source.dispose?.();
        throw Error("dance_source_target_changed");
      }
      setRecording(source);
    } catch {
      setMessage("Not available here.");
    }
  };
  async function more() {
    const shown = value(),
      pending = request;
    if (!shown?.cursor || !pending || busy()) return;
    const attempt = generation;
    setBusy(true);
    try {
      const next = await props.catalogue.options(
        {
          communityId: props.communityId,
          songKey: props.songKey,
          accountId: shown.account.accountId,
          cursor: shown.cursor,
        },
        pending.signal,
      );
      if (!alive || attempt !== generation || pending.signal.aborted) return;
      const actual = props.account.current();
      if (
        !actual ||
        actual.accountId !== shown.account.accountId ||
        actual.sessionKey !== shown.account.sessionKey
      )
        return;
      if (
        next.consent.termsHash !== shown.consent.termsHash ||
        next.choices.some(
          (c) =>
            c.communityId !== props.communityId || c.songKey !== props.songKey,
        )
      )
        throw Error("dance_options_changed");
      const choices = [...shown.choices];
      for (const item of next.choices)
        if (
          !choices.some(
            (c) =>
              c.reference?.id === item.reference?.id &&
              c.reference?.revision === item.reference?.revision &&
              c.offerId === item.offerId &&
              c.songRevision === item.songRevision,
          )
        )
          choices.push(item);
      setValue({ ...shown, choices, cursor: next.cursor });
    } catch (error) {
      if (alive && attempt === generation && !pending.signal.aborted) {
        if (privateAccessLost(error)) {
          clear();
          setPhase("anonymous");
        } else setMessage("Couldn’t load more dances. Try again.");
      }
    } finally {
      if (alive && attempt === generation && !pending.signal.aborted)
        setBusy(false);
    }
  }
  const latest = (): DanceResult | null => {
    const review = detail()?.latest;
    return review ? { kind: "review", state: review.state, review } : null;
  };
  createEffect(
    () => [props.communityId, props.songKey] as const,
    () => {
      clear();
      const attempt = generation;
      if (!isServer)
        queueMicrotask(() => {
          if (alive && generation === attempt) void load();
        });
    },
  );
  // The right to post can come or go while the page is open. Before the first
  // load there is nothing to ask again. New dance also waits for onCreateDance.
  const asks = createMemo(() => Boolean(props.canCreateDance));
  createEffect(
    asks,
    () => {
      if (request && !request.signal.aborted) void askToCreate(request.signal);
    },
  );
  // Asked again when the community can take a new dance after a refusal.
  const mayPost = createMemo(confirmed);
  createEffect(
    mayPost,
    (possible) => {
      if (possible && !asking && !untrack(canCreate) && request && !request.signal.aborted)
        void askToCreate(request.signal);
    },
  );
  onSettled(() => {
    if (!alive) return;
    unsubscribeAccount = props.account.subscribe(() => {
      clear();
      void load();
    });
  });
  onCleanup(() => {
    alive = false;
    unsubscribeAccount?.();
    releaseSelection();
  });
  return (
    <div
      role={recording() ? undefined : "main"}
      class={DANCE_PAGE}
      data-dance-song={phase()}
    >
      <Show when={!recording()}>
        <DancePageHeader title="Dances" backLabel="Back to song" onBack={props.onBack} />
      </Show>
      <Show when={phase() === "loading"}>
        <DanceGridSkeleton />
      </Show>
      <Show when={phase() === "anonymous"}>
        <ErrorState
          page="whole"
          tone="calm"
          title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to do this dance"}
          {...(isAccountRestricted() ? wordsAttrs(accountRestrictedSentence()) : {})}
          primaryAction={isAccountRestricted() ? undefined : { label: "Sign in", onClick: props.onSignIn }}
        />
      </Show>
      <Show when={phase() === "error"}>
        <ErrorState
          page="whole"
          error
          tone="failed"
          title={chainWaits() ? chainWaitWords().title : "Couldn’t load dances"}
          description={chainWaits() ? chainWaitWords().page : undefined}
          primaryAction={{ label: "Try again", onClick: () => void load() }}
        />
      </Show>
      <Show when={value()} keyed>
        {(shown) => (
          <>
            <Show when={!recording()}>
              <Show when={shown.owner && props.onOpenQueue}>
                <div class="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-3">
                  <p class="text-sm text-foreground">
                    You review recordings for this community.
                  </p>
                  <Button
                    variant="secondary"
                    data-dance-open-queue
                    onClick={() => props.onOpenQueue?.()}
                  >
                    Review recordings
                  </Button>
                </div>
              </Show>
              <Show
                when={
                  shown.choices.length > 0 ||
                  (canCreate() && !!props.onCreateDance && postingAllowed())
                }
                fallback={<p>No dances are available for this song yet.</p>}
              >
                <div
                  class="grid grid-cols-2 gap-1 md:grid-cols-4"
                  role="group"
                  aria-label="Dances for this song"
                >
                  <Show
                    when={
                      canCreate() &&
                      !!props.onCreateDance &&
                      postingAllowed()
                    }
                  >
                    <button
                      type="button"
                      class="relative flex aspect-[177/300] items-center flex-col justify-center gap-2 overflow-hidden rounded-lg border border-dashed border-input p-3 text-center font-medium text-foreground"
                      onClick={() => props.onCreateDance?.()}
                      aria-label="New dance"
                      data-dance-new
                    >
                      <IconPlus aria-hidden="true" class="size-7" />
                      New dance
                    </button>
                  </Show>
                  <For each={shown.choices}>
                    {(target, index) => (
                      <button
                        type="button"
                        class="relative aspect-[177/300] overflow-hidden rounded-lg bg-[#171B1F] text-foreground"
                        onClick={() => void choose(target)}
                        aria-label={`Open Dance ${index() + 1} · ${target.durationMs / 1000} s`}
                      >
                        <Show when={target.posterUrl}>
                          <img
                            class="h-full w-full object-cover"
                            src={target.posterUrl}
                            alt=""
                            loading="lazy"
                          />
                        </Show>
                        <Show when={target.offerId}>
                          <span
                            data-dance-offer-pill
                            class="absolute left-2 top-2 rounded-full bg-black/75 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-sm"
                          >
                            Reward
                          </span>
                        </Show>
                        {/* The picture tells dances apart; without one, the number does. */}
                        <Show when={!target.posterUrl}>
                          <span class="absolute inset-x-0 bottom-0 p-2 text-sm text-white">Dance {index() + 1}</span>
                        </Show>
                      </button>
                    )}
                  </For>
                </div>
                <Show when={shown.choices.length === 0}>
                  <p>No dances are available for this song yet.</p>
                </Show>
              </Show>
              <Show when={shown.cursor}>
                <Button
                  variant="secondary"
                  disabled={busy()}
                  onClick={() => void more()}
                >
                  More dances
                </Button>
              </Show>
              <Show when={selected()} keyed>
                {(target) => (
                  <section
                    class="fixed inset-0 z-30 flex flex-col overflow-y-auto bg-black text-white md:bg-background md:text-foreground"
                    aria-label="Selected dance"
                    {...liveStatusLocaleAttrs(liveStatusLocale())}
                    data-dance-selection={busy() ? "loading" : detail() ? "ready" : "error"}
                  >
                    <div class="contents md:mx-auto md:grid md:w-full md:max-w-[800px] md:grid-cols-[270px_minmax(0,1fr)] md:gap-x-8 md:gap-y-9 md:px-5 md:py-9">
                    <Show when={computer()}>
                      <Type as="h1" variant="h1" class="col-span-2">{danceWatchText("title")}</Type>
                    </Show>
                    <div class="absolute inset-0 md:relative md:inset-auto md:aspect-[9/16] md:w-full md:self-start md:overflow-hidden md:rounded-2xl md:border md:border-border-soft">
                      <VideoPlayer
                        postId={target.reference?.id ?? target.songKey}
                        state={{
                          playback: target.playback,
                          thumbnail: target.posterUrl ? "ready" : "unavailable",
                        }}
                        activation="manual"
                        layout="card"
                        posterPath={() => target.posterUrl ?? ""}
                        mint={(_id, signal) =>
                          props.playback.reference(target, signal)
                        }
                        onAccessLost={() => {
                          clear();
                          setPhase("anonymous");
                        }}
                      />
                    </div>
                    <div class="pointer-events-none relative z-10 flex min-h-dvh flex-col justify-between px-4 pb-4 pt-2 md:min-h-0 md:justify-start md:p-0">
                      <Show when={!computer()}>
                      <header class="flex h-14 items-center">
                      <IconButton
                        class="pointer-events-auto size-11 bg-transparent"
                        aria-label={danceWatchText("backToDances")}
                        variant="secondary"
                        onClick={back}
                      >
                        <IconArrowLeft class="size-[22px] rtl:rotate-180" />
                      </IconButton>
                      </header>
                      </Show>
                      <div class="pointer-events-auto mx-auto flex w-full max-w-md flex-col gap-3 md:mx-0 md:max-w-none md:gap-7">
                        <Show
                          when={computer()}
                          fallback={<Type as="h2" variant="h3" class="sr-only">{danceWatchText("title")}</Type>}
                        >
                          <DanceFacts target={target} details={details()} />
                        </Show>
                        <Show when={busy()}>
                          <p aria-busy="true">{danceWatchText("checking")}</p>
                        </Show>
                        <Show when={detail()} keyed>
                          {(_entry) => (
                            <>
                              <Show when={latest()} keyed>
                                {(result) => (
                                  <a
                                    data-dance-verdict-pill
                                    class="flex h-12 items-center justify-between rounded-lg bg-black/55 px-4 text-sm no-underline backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:outline-2 focus-visible:outline-white"
                                    href={danceReviewPath(
                                      props.communityId,
                                      detail()!.latest!.reviewId,
                                    )}
                                    onClick={(e) => {
                                      if (props.onReview) {
                                        e.preventDefault();
                                        props.onReview(detail()!.latest!);
                                      }
                                    }}
                                  >
                                    <span class="text-white/75">
                                      {danceWatchText("yourVideo")}
                                    </span>
                                    <span class="inline-flex items-center gap-1 font-semibold">
                                      <span
                                        class={danceVerdictToneClass(result)}
                                      >
                                        {danceResultPresentation(result).title}
                                      </span>
                                      <IconCaretRight
                                        aria-hidden="true"
                                        class="size-4 text-white/70 rtl:rotate-180"
                                      />
                                    </span>
                                  </a>
                                )}
                              </Show>
                              <Show
                                when={shown.owner}
                                fallback={
                                  <>
                                    <Show
                                      when={
                                        !target.recordingAllowed ||
                                        shown.consent.admission !== "admitted"
                                      }
                                    >
                                      <p>
                                        {danceWatchText("unavailable")}
                                      </p>
                                    </Show>
                                    <Show
                                      when={
                                        !postingAllowed() &&
                                        !deviceRunsVerifierApp() &&
                                        target.recordingAllowed &&
                                        shown.consent.admission === "admitted" &&
                                        (!latest() ||
                                        !danceReviewPending(latest()!))
                                      }
                                    >
                                      <PhoneHandoff />
                                    </Show>
                                    <Show
                                      when={
                                        postingAllowed() && (!latest() ||
                                        !danceReviewPending(latest()!))
                                      }
                                    >
                                      <Button
                                        disabled={
                                          busy() ||
                                          !target.recordingAllowed ||
                                          shown.consent.admission !== "admitted"
                                        }
                                        onClick={begin}
                                      >
                                        Do this dance
                                      </Button>
                                    </Show>
                                  </>
                                }
                              >
                                <p>You review recordings for this community.</p>
                                <Show
                                  when={props.onOpenQueue}
                                  fallback={
                                    <a class="underline" href="/operator">
                                      Review recordings
                                    </a>
                                  }
                                >
                                  <Button
                                    variant="secondary"
                                    onClick={() => props.onOpenQueue?.()}
                                  >
                                    Review recordings
                                  </Button>
                                </Show>
                              </Show>
                            </>
                          )}
                        </Show>
                        <Show when={message()}>
                          <p role="alert">{message()}</p>
                          <Button
                            variant="secondary"
                            disabled={busy()}
                            onClick={() => void choose(target)}
                          >
                            Check dance
                          </Button>
                        </Show>
                      </div>
                    </div>
                    <Show when={computer()}>
                      <footer class="col-span-2 flex justify-end border-t border-border-soft pt-5">
                        <Button
                          aria-label={danceWatchText("backToDances")}
                          size="lg"
                          variant="outline"
                          onClick={back}
                        >
                          {danceWatchText("back")}
                        </Button>
                      </footer>
                    </Show>
                    </div>
                  </section>
                )}
              </Show>
              <Show when={!selected() && message()}>
                <p role="alert">{message()}</p>
              </Show>
            </Show>
            <Show when={recording()} keyed>
              {(source) => (
                <DanceRecorderPanel
                  source={source}
                  assertFreshPosting={() => {
                    if (props.browseOnly || !dancePostingAllowed())
                      throw Error("dance_posting_unavailable");
                  }}
                  songLabel={selected()?.title}
                  recorder={props.recorder}
                  onSignIn={props.onSignIn}
                  onAccessLost={() => {
                    clear();
                    setPhase("anonymous");
                  }}
                  onBack={() => {
                    source.dispose?.();
                    setRecording(null);
                    const target = selected();
                    if (target) void choose(target);
                  }}
                />
              )}
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}
