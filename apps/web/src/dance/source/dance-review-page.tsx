// Independently adapted c7 review controller/machine on Paper media-first layout:
// explicit submission, retained preview, bounded GET observation and cancel
// dialog. Public visibility/publication is held; canonical receipt truth differs.
import { DanceCommunityName, DancePublicationAvailable } from "../publication-context.ts";
import { RecordingVideo } from "../recording-video.tsx";
import { isServer } from "@solidjs/web";
import {
  createEffect,
  createSignal,
  useContext,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { CommunityCoinCapability } from "../../api-contract.ts";
import { createActivityCoinFlow } from "../../ui/coin-activity-flow.ts";
import {
  ActivityCoinsScreen,
  ActivityStreakScreen,
} from "../../ui/coin-activity-reward.tsx";
import {
  Button,
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  Type,
  IconPlay,
} from "../../design-system.ts";
import { ErrorState, StatusGlyph, type StatusGlyphKind } from "../../ui/error-state.tsx";
import type { AnyDanceReview } from "../capture.ts";
import { DanceMediaHeader, DanceStatusHeader } from "./dance-media-header.tsx";
import { createDancePostingViewport, dancePostingAllowed } from "./dance-viewport.ts";
import { isDefiniteCaptureRefusal, privateAccessLost } from "../client.ts";
import { accountRestrictedSentence, isAccountRestricted } from "../../live/account-restricted.ts";
import { wordsAttrs } from "../../live-status-locale.ts";
import { assertRequestedReview, originalHoldCopy } from "./command-ordering.ts";
import {
  createDanceJourneyActor,
  type DanceJourneyActor,
} from "./dance-recorder-machine.ts";
import {
  createDanceReviewController,
  type DanceReviewView,
} from "./dance-review-controller.ts";
import {
  dancePublicationPending,
  danceAwaitingReview,
  danceCanTryAgain,
  danceResultPresentation,
  danceReviewEditable,
  danceReviewPending,
  type DanceResult,
} from "./dance-review-api.ts";
import {
  assertCurrent,
  danceScopeKey,
  type DanceSourcePorts,
} from "./ports.ts";

export interface DanceSubmittedReward {
  readonly title: string;
  readonly description?: string;
  readonly tone?: "warning" | "success";
}

const SEND_UNKNOWN = "Your submission needs confirmation. Resume to continue.";

function danceReviewStatusIcon(result: DanceResult): StatusGlyphKind | "clock" {
  if (result.kind === "review" && result.review.canonical?.canonical) {
    return result.review.canonical.verdict === "pass" ? "done" : "calm";
  }
  if (
    (result.kind === "review" &&
      (result.review.state === "expired" ||
        result.review.localDenied ||
        result.review.state === "withdrawal_pending")) ||
    (result.kind === "receipt" && result.state === "withdrawal_pending")
  ) {
    return "held";
  }
  return "clock";
}

export function formatSubmittedDay(timestampMs: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      day: "numeric",
      month: "short",
    }).format(new Date(timestampMs));
  } catch {
    return new Date(timestampMs).toLocaleDateString();
  }
}

export function DanceReviewPage(props: {
  readonly source: DanceSourcePorts;
  readonly songLabel?: string;
  readonly reviewId?: string;
  readonly localPreview?: string;
  readonly rewards?: readonly DanceSubmittedReward[];
  readonly journey?: DanceJourneyActor;
  readonly onBack: () => void;
  /** Opens the same dance for a new take; a settled take without a pass offers it. */
  readonly onTryAgain?: (review: AnyDanceReview) => void;
  readonly onAccessLost: () => void;
  readonly onSignIn?: () => void;
  readonly assertFreshPosting?: () => void;
  readonly coin?: CommunityCoinCapability | null;
  readonly coinAccount?: string | null;
  readonly coinFetcher?: typeof fetch;
}) {
  const postingAllowed = createDancePostingViewport();
  const publicationAvailable = useContext(DancePublicationAvailable);
  const communityName = useContext(DanceCommunityName);
  const [playing, setPlaying] = createSignal(false);
  const provided = untrack(() => ({ ...props }));
  const journey =
    provided.journey ??
    createDanceJourneyActor({ initialReview: true }).start();
  const [snapshot, setSnapshot] = createSignal(journey.getSnapshot());
  const subscription = journey.subscribe(setSnapshot);
  const [phase, setPhase] = createSignal<
    "loading" | "ready" | "anonymous" | "error"
  >("loading");
  const [confirmCancel, setConfirmCancel] = createSignal(false);
  const [showPubliclyIfPassed, setShowPubliclyIfPassed] = createSignal(true);
  const [notice, setNotice] = createSignal("");
  // True only when a failed first read found a request whose answer never
  // arrived. Nothing else gives "Resume submission" anything to resume.
  const [resumable, setResumable] = createSignal(false);
  const [expired, setExpired] = createSignal(false);
  const [privateTerminal, setPrivateTerminal] = createSignal(false);
  const [closingPrivate, setClosingPrivate] = createSignal(false);
  const [retainedConfirmed, setRetainedConfirmed] = createSignal(false);
  const [preview, setPreview] = createSignal<string>();
  const [failedLocalPreview, setFailedLocalPreview] = createSignal<string>();
  const [previewStatus, setPreviewStatus] = createSignal<
    "idle" | "loading" | "unavailable"
  >("idle");
  let active = true,
    revision = 0,
    request: AbortController | undefined,
    // A submit, cancel, visibility change or private close in flight. Its
    // outcome is unknown once sent, so only real loss of access may abort it.
    write: AbortController | undefined,
    previewRequest: AbortController | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined,
    observationTimer: ReturnType<typeof setTimeout> | undefined;
  let video: HTMLVideoElement | undefined,
    observations = 0;
  let ownedPreview: string | undefined;
  const controller = createDanceReviewController({
    ...provided.source,
    reviewId: provided.reviewId,
    assertFreshPosting: () => {
      props.assertFreshPosting?.();
      if (!dancePostingAllowed()) throw Error("dance_posting_unavailable");
    },
  });
  const ready = () =>
    phase() === "ready" ? (snapshot().context.review ?? undefined) : undefined;
  const busy = () => snapshot().matches({ review: "submitting" });
  const writeBlocked = () => busy() || snapshot().matches({ review: "error" });
  const releasePreview = () => {
    previewRequest?.abort();
    previewRequest = undefined;
    clearTimeout(previewTimer);
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    if (ownedPreview) URL.revokeObjectURL(ownedPreview);
    ownedPreview = undefined;
  };
  const stopPreview = () => {
    releasePreview();
    setPlaying(false);
    setPreview(undefined);
    setPreviewStatus("idle");
  };
  const stopObservation = () => {
    clearTimeout(observationTimer);
    observationTimer = undefined;
  };
  const reset = () => {
    revision++;
    request?.abort();
    write = undefined;
    stopObservation();
    stopPreview();
    setConfirmCancel(false);
    setNotice("");
    setFailedLocalPreview(undefined);
    setPhase("loading");
  };
  // Only a real denial clears the journey. The recorder panel may own it and
  // outlive this page, so unmounting must not report lost access.
  const clear = () => {
    reset();
    journey.send({ type: "ACCESS_LOST" });
  };
  const current = (attempt: number, signal: AbortSignal) => {
    if (
      !active ||
      signal.aborted ||
      attempt !== revision ||
      props.reviewId !== provided.reviewId
    )
      return false;
    try {
      assertCurrent(provided.source, signal);
      return true;
    } catch {
      return false;
    }
  };
  function failure(error: unknown) {
    if (privateAccessLost(error)) {
      clear();
      controller.dispose();
      setPhase("anonymous");
      provided.onAccessLost();
    } else {
      journey.send({ type: "REVIEW_ERROR", error });
      setPhase(ready() ? "ready" : "error");
    }
  }
  function apply(view: DanceReviewView) {
    assertRequestedReview(view.result, provided.reviewId);
    journey.send({ type: "REVIEW_FACT", view });
    setPhase("ready");
    if (!danceReviewEditable(view.result)) stopPreview();
  }
  // Takes the fact that was just applied. Reading it back through `ready()` or
  // `snapshot()` in the same tick returns the value from before the write, so
  // a submit that had just succeeded never started observing its verdict.
  function schedule(view: DanceReviewView) {
    stopObservation();
    if (
      !active ||
      (!danceReviewPending(view.result) &&
        !dancePublicationPending(view.result)) ||
      journey.getSnapshot().matches({ review: "error" }) ||
      document.visibilityState === "hidden"
    )
      return;
    if (++observations > 90) {
      setNotice(
        "You can leave this screen. Check for updates when you return.",
      );
      return;
    }
    observationTimer = setTimeout(() => {
      void load(false);
    }, 2000);
  }
  /** This recording's own submission may have gone out. A cancel or sharing
   * change without an answer belongs to a video that was already sent. */
  const sendUnknown = () =>
    notice() === SEND_UNKNOWN &&
    !expired() &&
    (phase() === "ready"
      ? ready()?.result.kind === "local_recording"
      : resumable());
  const footerNotice = () => (phase() !== "error" && !sendUnknown() ? notice() : "");
  /** A take that waits keeps saying what was sent; its notice stays by the buttons. */
  const waits = () => {
    const view = shown();
    return !!view && danceAwaitingReview(view.result);
  };
  const resultLine = (result: DanceResult) =>
    result.kind === "local_recording" && expired() && !retainedConfirmed()
      ? "This recording was not submitted for review."
      : danceAwaitingReview(result) ? (communityName() ? `${communityName()}’s owner checks your dance.` : "") : danceResultPresentation(result).detail;
  /** What the page shows, unless the question of the send comes first. */
  const shown = () => (sendUnknown() ? undefined : ready());
  const submittedCoinId = () => {
    if (provided.reviewId) return null;
    const view = shown();
    if (!view || view.result.kind !== "review") return null;
    if (
      view.result.review.localDenied ||
      view.result.state === "withdrawn" ||
      view.result.state === "withdrawal_pending" ||
      view.result.state === "expired"
    ) {
      return null;
    }
    return view.result.review.receipt.submissionId;
  };
  const coinFlow = createActivityCoinFlow({
    activity: "dance",
    coin: () => props.coin,
    account: () => props.coinAccount ?? provided.source.scope.accountId,
    id: submittedCoinId,
    fetcher: props.coinFetcher,
  });

  async function load(recover = false) {
    // A write in flight applies its own result; a read must not replace it.
    if (!active || phase() === "anonymous" || write || (!recover && expired()))
      return;
    stopObservation();
    request?.abort();
    const attempt = ++revision,
      pending = new AbortController();
    request = pending;
    try {
      const view = await (recover
        ? controller.load(pending.signal)
        : controller.observe(pending.signal));
      if (!current(attempt, pending.signal)) return;
      apply(view);
      const outstanding = await controller.hasOutstanding(pending.signal);
      if (!current(attempt, pending.signal)) return;
      if (outstanding) {
        journey.send({
          type: "REVIEW_ERROR",
          error: Error("dance_review_original_pending"),
        });
        setNotice(
          SEND_UNKNOWN,
        );
      } else {
        setNotice("");
        schedule(view);
      }
    } catch (error) {
      if (!current(attempt, pending.signal)) return;
      if (privateAccessLost(error)) {
        failure(error);
        return;
      }
      // A failed read is only a failed read. It becomes "needs confirmation"
      // when a request really is waiting for its answer: another recording's
      const existingSubmission =
        Boolean(props.reviewId) ||
        ready()?.result.kind === "review" ||
        controller.hasExistingSubmission();
      if (!existingSubmission && isDefiniteCaptureRefusal(error)) {
        setExpired(true);
        setResumable(false);
        setRetainedConfirmed(error.keptPrivately === true);
        setPrivateTerminal(controller.canFinishPrivate());
        if (ready()) journey.send({ type: "REVIEW_ERROR", error });
        else setPhase("error");
        setNotice(
          error.code === "dance_offer_closed"
            ? "Offer closed. Your dance wasn’t submitted."
            : error.keptPrivately === true
              ? "Session finished. Your dance was not submitted and stays private."
              : "This recording session has finished.",
        );
        return;
      }
      // original, or this one's submission.
      let otherOriginal = !!originalHoldCopy(error),
        held = otherOriginal;
      if (!held)
        try {
          held = await controller.hasOutstanding(pending.signal);
        } catch (inner) {
          if (!current(attempt, pending.signal)) return;
          if (privateAccessLost(inner)) {
            failure(inner);
            return;
          }
          otherOriginal = !!originalHoldCopy(inner);
          // The dancer asked to resume and the journal can't be read: keep
          // the resume offer rather than guess that nothing is waiting.
          held = otherOriginal || recover;
        }
      if (!current(attempt, pending.signal)) return;
      const view = ready();
      if (held) {
        if (view) journey.send({ type: "REVIEW_ERROR", error });
        else {
          setResumable(true);
          setPhase("error");
        }
        setNotice(
          otherOriginal
            ? "This recording needs confirmation. Resume to continue."
            : SEND_UNKNOWN,
        );
      } else if (view) {
        // Keep what is showing, leave its actions alone and keep asking.
        setNotice("Couldn’t check your dance");
        schedule(view);
      } else {
        setResumable(false);
        setPhase("error");
        setNotice("");
      }
    }
  }
  async function finishPrivate() {
    if ((!privatePractice() && !privateTerminal()) || busy() || closingPrivate())
      return;
    setClosingPrivate(true);
    stopObservation();stopPreview();journey.send({type:"REVIEW_WRITE"});
    request?.abort();const pending=new AbortController(),attempt=++revision;request=pending;write=pending;
    try {
      await controller.finishPrivate(pending.signal);
      if(current(attempt,pending.signal))provided.onBack();
    } catch(error) {
      if(!current(attempt,pending.signal))return;
      if(privateAccessLost(error)){failure(error);return;}
      journey.send({type:"REVIEW_ERROR",error});
      setNotice(
        !expired() || retainedConfirmed()
          ? "Still private. Try Keep private again."
          : "That didn’t work. Try again.",
      );
    } finally {
      if(write===pending)write=undefined;
      setClosingPrivate(false);
    }
  }
  async function act(
    operation: "submit" | "withdraw" | "visibility",
    nextVisibility?: boolean,
  ) {
    const view = ready();
    if (!view || writeBlocked() || (operation === "submit" && !dancePostingAllowed())) return;
    stopObservation();
    stopPreview();
    journey.send({ type: "REVIEW_WRITE" });
    setConfirmCancel(false);
    request?.abort();
    const pending = new AbortController(),
      attempt = ++revision;
    request = pending;
    write = pending;
    try {
      const next = await controller.act(
        view.result,
        operation === "submit"
          ? {
              operation: "submit",
              ...(privatePractice()
                ? { showPubliclyIfPassed: publicationAvailable() && showPubliclyIfPassed() }
                : {}),
            }
          : operation === "visibility"
            ? {
                operation: "visibility",
                showPubliclyIfPassed: Boolean(nextVisibility),
              }
            : { operation: "withdraw" },
        pending.signal,
      );
      if (!current(attempt, pending.signal)) return;
      apply(next);
      schedule(next);
    } catch (error) {
      if (!current(attempt, pending.signal)) return;
      if (privateAccessLost(error)) failure(error);
      else {
        journey.send({ type: "REVIEW_ERROR", error });
        if (operation === "submit" && isDefiniteCaptureRefusal(error)) {
          setExpired(true);
          setRetainedConfirmed(error.keptPrivately === true);
          setNotice(
            error.code === "dance_offer_closed"
              ? "Offer closed. Your dance wasn’t submitted."
              : error.keptPrivately === true
                ? "Session finished. Your dance was not submitted and stays private."
                : "This recording session has finished.",
          );
        } else if (
          error instanceof Error &&
          error.message === "publication_choice_closed"
        ) {
          setNotice("You can’t do this.");
          if (write === pending) write = undefined;
          void load(false);
        } else
          setNotice(
            (originalHoldCopy(error) ? "This recording needs confirmation. Resume to continue." : null) ??
              SEND_UNKNOWN,
          );
      }
    } finally {
      if (write === pending) write = undefined;
    }
  }
  async function play() {
    const view = ready();
    if (!view || !danceReviewEditable(view.result)) return;
    stopPreview();
    setPreviewStatus("loading");
    const pending = new AbortController();
    previewRequest = pending;
    const attempt = revision;
    try {
      if (view.result.kind === "local_recording") {
        const original = await controller.localPreview(pending.signal);
        if (!current(attempt, pending.signal)) return;
        if (
          !Number.isSafeInteger(original.expiresAtMs) ||
          original.expiresAtMs <= Date.now()
        )
          throw Error("dance_local_preview_unavailable");
        ownedPreview = URL.createObjectURL(original.blob);
        setPreview(ownedPreview);
        setPreviewStatus("idle");
        previewTimer = setTimeout(
          stopPreview,
          original.expiresAtMs - Date.now(),
        );
        return;
      }
      if (view.result.kind !== "review")
        throw Error("dance_local_preview_unavailable");
      const review = view.result.review;
      const grant = await provided.source.media.playback(
        review,
        pending.signal,
      );
      if (!current(attempt, pending.signal)) return;
      // The admitted private progressive endpoint enforces current reviewer or
      // uploader permission for every GET, HEAD and range, not just this read.
      const path = `/api/media/${encodeURIComponent(review.receipt.mediaId)}/playback`;
      const expiry = Math.min(
        grant.expiresAtMs,
        review.receipt.reviewDeadlineMs,
      );
      if (
        grant.url !== path ||
        !Number.isSafeInteger(expiry) ||
        expiry <= Date.now()
      )
        throw Error("dance_review_media_unavailable");
      setPreview(grant.url);
      setPreviewStatus("idle");
      previewTimer = setTimeout(stopPreview, expiry - Date.now());
    } catch (error) {
      if (!current(attempt, pending.signal)) return;
      if (privateAccessLost(error)) failure(error);
      else {
        stopPreview();
        setPreviewStatus("unavailable");
      }
    }
  }
  const visibility = () => {
    if (document.visibilityState === "hidden") {
      // Locking the phone must not cancel a write already on its way.
      if (!write) request?.abort();
      stopObservation();
      stopPreview();
    } else {
      observations = 0;
      void load(false);
    }
  };
  const online = () => {
    observations = 0;
    void load(false);
  };
  const unsubscribeDenial = provided.source.client.onAccessLost?.((error) => {
    if (active) failure(error);
  });
  onSettled(() => {
    if (!active) return;
    void load(false);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", online);
  });
  createEffect(
    () => [props.source.currentScope(), props.reviewId] as const,
    ([scope, id]) => {
      if (
        !scope ||
        id !== provided.reviewId ||
        danceScopeKey(scope) !== danceScopeKey(provided.source.scope)
      ) {
        clear();
        controller.dispose();
        setPhase("anonymous");
      }
    },
  );
  onCleanup(() => {
    active = false;
    unsubscribeDenial?.();
    request?.abort();
    stopObservation();
    releasePreview();
    controller.dispose();
    subscription.unsubscribe();
    if (!provided.journey) journey.stop();
    if (!isServer) {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", online);
    }
  });
  const localPreview = () =>
    !expired() &&
    ready() &&
    ready()!.result.kind === "local_recording" &&
    danceReviewEditable(ready()!.result) &&
    props.localPreview !== failedLocalPreview()
      ? props.localPreview
      : undefined;
  const privatePractice = () => {
    const result=ready()?.result;
    return result?.kind === "local_recording" && result.capture.version === "pirate.dance/2" && result.capture.publication.kind === "private";
  };
  const editable = () => !!ready() && !expired() && danceReviewEditable(ready()!.result);
  const fullMedia = () => editable() && !sendUnknown() && (ready()!.result.kind === "local_recording" || !!preview());
  async function togglePlayback() {
    if (!video || !editable()) return;
    if (!video.paused) { video.pause(); return; }
    const selectedVideo = video, selectedUrl = localPreview() || preview(), attempt = revision;
    previewRequest?.abort();
    const pending = new AbortController(); previewRequest = pending;
    try {
      const fresh = await controller.observe(pending.signal);
      if (!current(attempt, pending.signal)) return;
      assertRequestedReview(fresh.result, provided.reviewId);
      if (!danceReviewEditable(fresh.result)) { apply(fresh); return; }
      if (fresh.result.kind === "local_recording") {
        if (Date.now() >= fresh.result.capture.expiresAtMs) throw Error("dance_local_preview_unavailable");
        await provided.source.captureAccess(fresh.result.capture, pending.signal);
      }
      else if (fresh.result.kind === "review") {
        const grant = await provided.source.media.playback(fresh.result.review, pending.signal);
        const path = `/api/media/${encodeURIComponent(fresh.result.review.receipt.mediaId)}/playback`;
        if (grant.url !== path || (selectedUrl?.startsWith("/api/media/") && selectedUrl !== path) || !Number.isSafeInteger(grant.expiresAtMs) || grant.expiresAtMs <= Date.now() || fresh.result.review.receipt.reviewDeadlineMs <= Date.now()) throw Error("dance_review_media_unavailable");
        clearTimeout(previewTimer);
        previewTimer = setTimeout(stopPreview, Math.min(grant.expiresAtMs, fresh.result.review.receipt.reviewDeadlineMs) - Date.now());
      }
      if (!current(attempt, pending.signal) || video !== selectedVideo || (localPreview() || preview()) !== selectedUrl || !selectedVideo.getAttribute("src")) return;
      await selectedVideo.play();
      if (!current(attempt, pending.signal)) selectedVideo.pause();
    } catch (error) {
      if (!current(attempt, pending.signal)) return;
      if (privateAccessLost(error)) failure(error);
      else { stopPreview(); setPreviewStatus("unavailable"); }
    }
  }
  return (
    <Switch
      fallback={
        <main
          class={
            fullMedia()
              ? "relative flex h-dvh min-h-0 flex-col overflow-hidden bg-background"
              : "relative flex min-h-dvh flex-col bg-background md:items-center md:justify-center md:px-6 md:py-10"
          }
          data-dance-review={phase()}
        >
      <h1 class="sr-only">Your recording</h1>
      <Show when={fullMedia()}>
        <div class="absolute inset-0 bg-[#171B1F]" />
        <DanceMediaHeader songLabel={props.songLabel} onBack={provided.onBack} />
      </Show>
      <div
        class={
          fullMedia()
            ? "contents"
            : "flex min-h-dvh w-full flex-1 flex-col md:min-h-0 md:max-w-[544px] md:flex-none md:rounded-3xl md:border md:border-border-soft md:bg-card md:p-8"
        }
      >
        <Show when={!fullMedia()}>
          <DanceStatusHeader title={phase() === "error" || sendUnknown() ? props.songLabel : undefined} onBack={provided.onBack} />
        </Show>
        <div class={fullMedia() ? "contents" : "relative flex min-h-0 flex-1 flex-col"}>
          <Show when={phase() === "loading"}>
            <div class="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-12 text-center">
              <StatusGlyph kind="waiting" />
              <p aria-busy="true">Checking your recording…</p>
            </div>
          </Show>
          <Show when={phase() === "anonymous"}>
            <div class="flex flex-1 flex-col items-center justify-center px-4 py-12">
              <ErrorState
                centered
                title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to view your recording."}
                {...(isAccountRestricted() ? wordsAttrs(accountRestrictedSentence()) : {})}
                primaryAction={
                  !isAccountRestricted() && props.onSignIn
                    ? { label: "Sign in", onClick: () => props.onSignIn?.() }
                    : undefined
                }
              />
            </div>
          </Show>
          <Show when={phase() === "error" || sendUnknown()}>
            <div class={expired() ? "flex flex-1 flex-col items-center justify-center gap-4 px-4 py-12 text-center" : "flex flex-1 flex-col"}>
              <Show
                when={!expired()}
                fallback={
                  <>
                    <p role="status" class="rounded-xl bg-background/95 p-3 text-sm">{notice()}</p>
                    <div class="flex w-full max-w-xs flex-col gap-2">
                      <Button
                        variant={privateTerminal() ? "secondary" : "default"}
                        disabled={
                          privateTerminal() && (busy() || closingPrivate())
                        }
                        onClick={() =>
                          privateTerminal()
                            ? void finishPrivate()
                            : provided.onBack()
                        }
                      >
                        {privateTerminal() ? "Keep private" : "Done"}
                      </Button>
                    </div>
                  </>
                }
              >
                <div class="flex flex-1 flex-col items-center justify-center px-4 py-12">
                <ErrorState
                  title={sendUnknown() ? "Couldn’t confirm it was sent" : "Couldn’t check your dance"}
                  description={
                    sendUnknown()
                      ? "Continue to check the same video."
                      : notice() || "Nothing was lost."
                  }
                  tone="uncertain"
                  error
                  centered
                />
                </div>
                <div class="flex flex-col gap-3 border-t border-border-soft px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 md:px-0 md:pb-0 md:pt-5">
                  <Show
                    when={!sendUnknown()}
                    fallback={<Button class="h-12 w-full rounded-xl" onClick={() => void load(true)}>Continue</Button>}
                  >
                    <Button class="h-12 w-full rounded-xl" variant={resumable() ? "secondary" : "default"} onClick={() => void load(false)}>Check again</Button>
                    <Show when={resumable()}><Button class="h-12 w-full rounded-xl" onClick={() => void load(true)}>Resume submission</Button></Show>
                    <Button class="h-12 w-full rounded-xl" variant="secondary" onClick={provided.onBack}>Back to dance</Button>
                  </Show>
                </div>
              </Show>
            </div>
          </Show>
          <Show when={shown()}>{(view) => <>
            <Show when={!fullMedia()}>
              <section class="flex flex-col items-center gap-4 px-4 pb-10 pt-12 text-center md:px-0" aria-live="polite">
                {(() => {
                  const iconKind = danceReviewStatusIcon(view().result);
                  return iconKind === "clock" ? (
                    <svg aria-hidden="true" width="56" height="56" viewBox="0 0 56 56" class="text-muted-foreground"><circle cx="28" cy="28" r="24" fill="none" stroke="currentColor" stroke-width="4" /><path d="M28 15V28H38" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" /></svg>
                  ) : (
                    <StatusGlyph kind={iconKind} size="page" />
                  );
                })()}
                <div class="flex flex-col items-center gap-1">
                  <Type as="h2" variant="h3">
                    {view().result.state === "awaiting_review"
                      ? "Submitted"
                      : view().result.kind === "local_recording" &&
                          expired() &&
                          !retainedConfirmed()
                        ? "Not submitted"
                        : danceResultPresentation(view().result).title}
                  </Type>
                  {/* One line: what just happened, else the result, else what was sent. */}
                  <Show
                    when={waits() ? "" : footerNotice() || resultLine(view().result)}
                    fallback={
                      <Show
                        when={(() => {
                          const res = view().result;
                          return res.kind === "review" ? res.review : null;
                        })()}
                      >
                        {(submittedReview) => (
                          <p class="text-muted-foreground" data-dance-submitted-meta>
                            <Show
                              when={props.songLabel}
                              fallback={
                                <>
                                  Sent{" "}
                                  <time
                                    datetime={new Date(
                                      submittedReview().receipt.trustedSubmittedAtMs,
                                    ).toISOString()}
                                  >
                                    {formatSubmittedDay(
                                      submittedReview().receipt.trustedSubmittedAtMs,
                                    )}
                                  </time>
                                </>
                              }
                            >
                              {(label) => (
                                <>
                                  {label()} · sent{" "}
                                  <time
                                    datetime={new Date(
                                      submittedReview().receipt.trustedSubmittedAtMs,
                                    ).toISOString()}
                                  >
                                    {formatSubmittedDay(
                                      submittedReview().receipt.trustedSubmittedAtMs,
                                    )}
                                  </time>
                                </>
                              )}
                            </Show>
                          </p>
                        )}
                      </Show>
                    }
                  >
                    {(line) => (
                      <p role={footerNotice() ? "status" : undefined} class="max-w-md text-muted-foreground">
                        {line()}
                      </p>
                    )}
                  </Show>
                  <Show when={coinFlow.resultNote()}>
                    {(note) => (
                      <p
                        class="mt-1 max-w-md text-center text-sm text-muted-foreground"
                        role="status"
                        {...wordsAttrs(note())}
                      >
                        {note()}
                      </p>
                    )}
                  </Show>
                </div>
              </section>
              <Show
                when={
                  danceReviewPending(view().result) &&
                  props.rewards &&
                  props.rewards.length > 0
                }
              >
                <section
                  class="flex flex-col gap-2 px-4 pb-6 md:px-0"
                  aria-label="Possible rewards"
                >
                  <Type as="p" variant="label">
                    If your dance passes, you get
                  </Type>
                  <For each={props.rewards}>
                    {(reward) => (
                      <div class="flex flex-col gap-0.5 rounded-lg bg-card p-4 md:bg-background">
                        <span
                          class={`text-lg font-semibold leading-7 ${reward.tone === "warning" ? "text-warning" : "text-success"}`}
                        >
                          {reward.title}
                        </span>
                        <Show when={reward.description}>
                          <span class="text-sm text-muted-foreground">
                            {reward.description}
                          </span>
                        </Show>
                      </div>
                    )}
                  </For>
                </section>
              </Show>
            </Show>
            <Show when={fullMedia()}>
              <section class="absolute inset-0" aria-label="Recording preview">
                <Show when={localPreview() || preview()} fallback={
                  <button type="button" class="absolute left-1/2 top-1/2 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white focus-visible:outline-2 focus-visible:outline-white" disabled={busy() || previewStatus() === "loading"} onClick={() => void play()}>
                    <IconPlay aria-hidden="true" class="size-[26px]" /><span class="sr-only">{previewStatus() === "loading" ? "Loading recording…" : "Preview recording"}</span>
                  </button>
                }>{(url) => <>
                  <RecordingVideo bind={(element) => { video = element; }} class="absolute inset-0 h-full w-full bg-[#171B1F] object-cover" src={url()} playsinline preload="metadata" aria-label="Your private recording"
                    onPlay={() => { if (ready()) setPlaying(true); else video?.pause(); }} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
                    onError={() => { setFailedLocalPreview(props.localPreview); stopPreview(); setPreviewStatus("unavailable"); }} />
                  <button type="button" class="absolute left-1/2 top-1/2 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white focus-visible:outline-2 focus-visible:outline-white" onClick={() => void togglePlayback()}>
                    <Show when={playing()} fallback={<IconPlay aria-hidden="true" class="size-[26px]" />}><svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26" fill="currentColor"><rect x="6" y="4" width="5" height="18" rx="1" /><rect x="15" y="4" width="5" height="18" rx="1" /></svg></Show>
                    <span class="sr-only">{playing() ? "Pause recording" : "Play recording"}</span>
                  </button>
                </>}</Show>
                <Show when={previewStatus() === "unavailable"}><p role="status" class="absolute inset-x-4 top-20 rounded-xl bg-black/70 p-4 text-center text-white">Couldn’t load the preview.</p></Show>
              </section>
            </Show>
          </>}</Show>
        </div>
        <footer
          class={
            fullMedia()
              ? "relative z-20 mt-auto flex flex-col gap-3 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3"
              : !shown() && !footerNotice()
                ? "hidden"
                : "relative z-20 mt-auto flex flex-col gap-3 border-t border-border-soft px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 md:px-0 md:pb-0 md:pt-5"
          }
        >
          <Show when={(fullMedia() || !shown() || waits()) && footerNotice()}><p role="status" class="rounded-xl bg-background/95 p-3 text-sm">{notice()}</p></Show>
          <Show when={shown()}>{(view) => <>
            <Show when={!expired() && view().result.state === "uploaded" && postingAllowed() && privatePractice() && publicationAvailable()}>
              <label class="flex items-center justify-between gap-3 rounded-xl bg-background/95 p-3 text-sm text-foreground">
                <span>Post if it passes</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={showPubliclyIfPassed() ? "true" : "false"}
                  aria-label="Post if it passes"
                  data-dance-video-switch
                  disabled={writeBlocked()}
                  onClick={() => setShowPubliclyIfPassed((v) => !v)}
                  class={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border border-border transition-colors ${showPubliclyIfPassed() ? "bg-primary" : "bg-muted"}`}
                >
                  <span
                    class={`inline-block size-5 rounded-full bg-foreground transition-transform ${showPubliclyIfPassed() ? "translate-x-6" : "translate-x-1"}`}
                  />
                </button>
              </label>
            </Show>
            <Show when={!expired() && view().result.state === "uploaded" && postingAllowed()}>
              <Button class="h-12 w-full rounded-xl" disabled={writeBlocked()} onClick={() => void act("submit")}>{busy() ? "Submitting…" : "Submit for review"}</Button>
            </Show>
            <Show
              when={
                !expired() &&
                (() => {
                  const res = view().result;
                  return res.kind === "review" &&
                    res.state === "awaiting_review" &&
                    !res.review.localDenied &&
                    res.review.capture.version === "pirate.dance/2" &&
                    res.review.capture.publication.kind === "private" &&
                    !res.review.publicationChoice?.closed
                    ? res.review
                    : null;
                })()
              }
            >
              {(pendingReview) => {
                const currentChoice = () =>
                  pendingReview().publicationChoice?.showPubliclyIfPassed ??
                  Boolean(pendingReview().receipt.showPubliclyIfPassed);
                return (
                  <label class="flex items-center justify-between gap-3 rounded-xl border border-border bg-background/95 p-3 text-sm text-foreground">
                    <span>Post if it passes</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={currentChoice() ? "true" : "false"}
                      aria-label="Post if it passes"
                      data-dance-pending-video-switch
                      disabled={writeBlocked() || (!currentChoice() && !publicationAvailable())}
                      onClick={() => void act("visibility", !currentChoice())}
                      class={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border border-border transition-colors ${currentChoice() ? "bg-primary" : "bg-muted"}`}
                    >
                      <span
                        class={`inline-block size-5 rounded-full bg-foreground transition-transform ${currentChoice() ? "translate-x-6" : "translate-x-1"}`}
                      />
                    </button>
                  </label>
                );
              }}
            </Show>
            <Show when={!expired() && snapshot().matches({ review: "error" })}><Button class="h-12 w-full rounded-xl" disabled={busy()} onClick={() => void load(true)}>Resume submission</Button></Show>
            <Show when={!postingAllowed() && view().result.state === "uploaded" && !privatePractice()}><p class={`text-sm ${fullMedia() ? "text-white" : ""}`}>Recording is available on mobile.</p><Button variant="secondary" onClick={provided.onBack}>Back to dance</Button></Show>
            <div
              class={
                fullMedia()
                  ? "flex flex-col gap-3"
                  : "flex flex-col gap-3 md:flex-row md:flex-wrap md:justify-end"
              }
            >
              <Show when={editable() && !fullMedia()}><Button variant="secondary" class="h-12 w-full rounded-xl md:w-auto md:px-5" disabled={previewStatus() === "loading"} onClick={() => void play()}>Preview recording</Button></Show>
              <Show when={view().result.kind === "review" && danceReviewEditable(view().result)}>
                <Button variant="secondary" class="h-12 w-full rounded-xl md:w-auto md:px-5" disabled={writeBlocked()} onClick={() => setConfirmCancel(true)}>Cancel</Button>
              </Show>
              <Show when={provided.onTryAgain && danceCanTryAgain(view().result)}>
                <Button class="h-12 w-full rounded-xl md:w-auto md:px-6" onClick={() => {
                  const settled = view().result;
                  if (settled.kind === "review") provided.onTryAgain?.(settled.review);
                }}>Try again</Button>
              </Show>
              <Show when={(expired() || view().result.state !== "uploaded" || privatePractice()) && !(provided.onTryAgain && danceCanTryAgain(view().result))}>
                <Button
                  data-dance-submitted-done={privatePractice() ? undefined : ""}
                  class={
                    fullMedia() || privatePractice()
                      ? "h-12 w-full rounded-xl"
                      : "h-12 w-full rounded-xl max-md:order-first md:w-auto md:px-6"
                  }
                  variant={fullMedia() || privatePractice() ? "secondary" : "default"}
                  disabled={privatePractice() && busy()}
                  onClick={() => {
                    if (privatePractice()) {
                      void finishPrivate();
                      return;
                    }
                    if (coinFlow.advanceFromResult()) return;
                    provided.onBack();
                  }}
                >
                  {privatePractice()
                    ? "Keep private"
                    : (coinFlow.resultExitLabel() ?? "Done")}
                </Button>
              </Show>
            </div>
          </>}</Show>
        </footer>
      </div>
      <Modal open={confirmCancel()} onOpenChange={setConfirmCancel}>
        <ModalContent><ModalHeader><ModalTitle>Cancel review of this video?</ModalTitle></ModalHeader>
          <p>This video won’t be reviewed. You can record another.</p>
          <Button disabled={writeBlocked()} onClick={() => void act("withdraw")}>Cancel</Button>
          <Button variant="secondary" onClick={() => setConfirmCancel(false)}>Keep waiting</Button>
        </ModalContent>
      </Modal>
    </main>
      }
    >
      <Match when={coinFlow.step() === "streak" ? coinFlow.result() : null}>
        {(reward) => (
          <ActivityStreakScreen
            bonusToday={reward().bonus > 0 ? reward().bonus : undefined}
            locale={coinFlow.locale()}
            nextBonus={
              reward().bonus > 0 ? undefined : (reward().nextBonus ?? undefined)
            }
            onContinue={coinFlow.advanceFromStreak}
            streakDays={reward().streak}
            symbol={coinFlow.symbol()}
            week={reward().week}
          />
        )}
      </Match>
      <Match when={coinFlow.step() === "coins" ? coinFlow.result() : null}>
        {(reward) => (
          <ActivityCoinsScreen
            coinImageSrc={coinFlow.pictureUrl()}
            coinsEarned={reward().total}
            emptyToday={reward().empty}
            locale={coinFlow.locale()}
            onDone={provided.onBack}
            streakEnabled={coinFlow.streakEnabled()}
            symbol={coinFlow.symbol()}
            tomorrowCoins={coinFlow.tomorrowCoins()}
          />
        )}
      </Match>
    </Switch>
  );
}
