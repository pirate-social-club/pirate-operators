import { RecordingVideo } from "../recording-video.tsx";
import { createDancePostingViewport, dancePostingAllowed } from "./dance-viewport.ts";
import { isServer } from "@solidjs/web";
import {
  createEffect,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import type { SnapshotFrom } from "xstate";
import { Button, Modal, ModalContent, ModalTitle, Spinner } from "../../design-system.ts";
import {
  assertCurrent,
  danceScopeKey,
  type DanceSourcePorts,
} from "./ports.ts";
import { DanceClientError, isDefiniteCaptureRefusal, privateAccessLost } from "../client.ts";
import { mediaErrorText, MediaHttpError } from "../../media/client.ts";
import { DanceOriginalHeldError, originalHoldCopy } from "./command-ordering.ts";
import { createDanceRecorder } from "./dance-recorder.ts";
import {
  createDanceJourneyActor,
  type DanceJourneyActor,
  DanceDiscardError,
  type createDanceRecorderMachine,
} from "./dance-recorder-machine.ts";
import { OriginalVideoCaptureSurface } from "./video-original-audio-surface.tsx";
import { VideoCaptureError } from "./platform/capture-failure.ts";
import { DanceStatusHeader } from "./dance-media-header.tsx";
import { DanceReviewPage } from "./dance-review-page.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { accountRestrictedSentence, isAccountRestricted } from "../../live/account-restricted.ts";
import { liveStatusLocale, wordsAttrs } from "../../live-status-locale.ts";

type DanceFailure = {
  tone: "recoverable" | "calm";
  title: string;
  line: string;
  action: string;
  /** Trying again here cannot help, so the button leaves. */
  leaves?: true;
  /** Puts away the failed take and opens the camera for a new one. */
  discards?: true;
};
const CONNECTION_LOST: DanceFailure = {
  tone: "recoverable",
  title: "Connection lost",
  line: "Reconnect, then try again.",
  action: "Try again",
};

/** One of the few things that still hold a dance: a camera or a recording of
 * another song that was not sent. */
const OTHER_DANCE: DanceFailure = {
  tone: "recoverable",
  title: "Another dance isn’t finished",
  line: "Open that song and finish it first.",
  action: "Back to dance",
  leaves: true,
};

/** No answer came at all. Reads and uploads fail with the browser's own
 * TypeError, whose words differ per browser; the Dance client names its own. */
const offline = (error: unknown): boolean =>
  (error instanceof DanceOriginalHeldError && offline(error.cause)) ||
  (error instanceof DanceClientError &&
    error.status === undefined &&
    (error.unknown || error.code === "dance_read_unavailable")) ||
  (error instanceof TypeError && /fetch|network|load failed|connection/i.test(error.message));

/** The browser ran out of space while saving the original. Reads the name off
 * any object: a DOMException from another realm is not always an instance of
 * this realm's Error. */
const outOfSpace = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  error.name === "QuotaExceededError";

export function DanceRecorderPanel(props: {
  readonly source: DanceSourcePorts;
  readonly songLabel?: string;
  readonly onBack: () => void;
  readonly onAccessLost: () => void;
  readonly onSignIn?: () => void;
  readonly recorder?: typeof createDanceRecorder;
  readonly assertFreshPosting?: () => void;
}) {
  const postingAllowed = createDancePostingViewport();
  const assertFreshPosting = () => {
    props.assertFreshPosting?.();
    if (!dancePostingAllowed()) throw Error("dance_posting_unavailable");
  };
  const options = untrack(() => ({
    ...props,
    scope: { ...props.source.scope },
    termsHash: props.source.consent.termsHash,
    profileLabel: props.source.scope.profileLabel,
  }));
  const [state, setState] = createSignal<SnapshotFrom<
    ReturnType<typeof createDanceRecorderMachine>
  > | null>(null, { ownedWrite: true });
  const [preview, setPreview] = createSignal<string | undefined>(undefined, {
    ownedWrite: true,
  });
  const [denied, setDenied] = createSignal(false);
  let alive = true,
    recorder: ReturnType<typeof createDanceRecorder> | undefined,
    journey: DanceJourneyActor | undefined;
  let localVideo: HTMLVideoElement | undefined;
  let video: HTMLVideoElement | undefined,
    previewTimer: ReturnType<typeof setTimeout> | undefined;
  const clearCamera = () => {
    if (video) {
      video.pause();
      video.srcObject = null;
    }
  };
  const clearPreview = () => {
    if (localVideo) {
      localVideo.pause();
      localVideo.removeAttribute("src");
      localVideo.load();
    }
    clearTimeout(previewTimer);
    const url = preview();
    if (url) URL.revokeObjectURL(url);
    setPreview(undefined);
  };
  const showPreview = (blob: Blob, expiresAtMs: number) => {
    if (
      !alive ||
      denied() ||
      !options.source.currentScope() ||
      danceScopeKey(options.source.currentScope()!) !==
        danceScopeKey(options.scope) ||
      document.visibilityState === "hidden" ||
      expiresAtMs <= Date.now()
    )
      return;
    clearCamera();
    clearPreview();
    setPreview(URL.createObjectURL(blob));
    previewTimer = setTimeout(clearPreview, expiresAtMs - Date.now());
  };
  const visibility = () => {
    if (document.visibilityState === "hidden")
      journey?.send({ type: "BACKGROUND" });
    else journey?.send({ type: "FOREGROUND" });
  };
  // The network can come back while the phone is still locked. Resuming then
  // would prepare the camera behind a hidden tab; the visibility handler
  // resumes the journey when the dancer returns.
  const online = () => {
    if (document.visibilityState !== "hidden")
      journey?.send({ type: "FOREGROUND" });
  };
  const back = () => {
    if (state()?.value === "camera" && recorder) {
      void recorder
        .cancelBeforeTake(new AbortController().signal)
        .catch(() => {})
        .finally(() => {
          if (alive) options.onBack();
        });
    } else options.onBack();
  };
  onSettled(() => {
    if (!alive || denied() || !dancePostingAllowed()) return;
    recorder = (options.recorder ?? createDanceRecorder)({
      ...options.source,
      currentScope: () =>
        alive && !denied() ? options.source.currentScope() : null,
      assertFreshPosting,
    });
    journey = createDanceJourneyActor({
      recorder,
      termsHash: options.termsHash,
      preview: showPreview,
      pause: () => {
        recorder?.pause();
        clearCamera();
        clearPreview();
      },
    });
    journey.subscribe((snapshot) => {
      if (alive && !denied()) {
        if (privateAccessLost(snapshot.context.error)) {
          deny();
          return;
        }
        setState(snapshot);
      }
    });
    journey.start();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", online);
  });
  onCleanup(() => {
    alive = false;
    journey?.stop();
    recorder?.dispose();
    clearCamera();
    clearPreview();
    if (!isServer) {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", online);
    }
  });
  const matches = (value: string) => state()?.value === value;
  const view = () => state()?.context.view;
  const camera = () => {
    const value = view();
    return value?.kind === "camera" &&
      (matches("camera") ||
        matches("flipping") ||
        (matches("capturing") &&
          ["preparing_audio", "recording"].includes(state()!.context.stage)))
      ? value
      : undefined;
  };
  const session = () => {
    const value = view();
    return value?.kind === "camera"
      ? value.ready.session
      : value?.kind === "upload"
        ? value.upload.session
        : value?.session;
  };
  const review = () => (state()?.matches("review") ? session() : undefined);
  const processing = () => state()?.matches("processing") ?? false;
  const finished = () => {
    const value = view();
    return (
      value?.kind === "expired" ||
      value?.kind === "terminal" ||
      (value?.kind === "upload" && value.upload.kind === "expired")
    );
  };
  const tooShort = () => {
    const value = view();
    const error = state()?.context.error;
    return (
      (value?.kind === "upload" &&
        value.upload.kind === "unavailable" &&
        value.upload.error === "media_video_too_short") ||
      (error instanceof MediaHttpError &&
        error.code === "media_video_too_short")
    );
  };
  const missingOriginal = () => {
    const value = view();
    return (
      value?.kind === "upload" &&
      ["missing_recording", "original_command_missing", "unavailable"].includes(
        value.upload.kind,
      ) &&
      !tooShort()
    );
  };
  const errorMessage = () => {
    const value = view();
    if (value?.kind === "upload") {
      if (value.upload.kind === "missing_recording")
        return "The original recording isn’t on this device.";
      if (value.upload.kind === "original_command_missing")
        return "The original upload details aren’t on this device. No new upload has been started.";
      if (value.upload.kind === "unavailable")
        return "This isn’t here.";
    }
    const error = state()?.context.error;
    const held = originalHoldCopy(error);
    if (held) return "This recording needs confirmation. Resume to continue.";
    if (finished() && !error) return "This take expired.";
    if (isDefiniteCaptureRefusal(error) && error.code === "dance_offer_closed")
      return "Offer closed.";
    if (
      error instanceof Error &&
      (error.message === "dance_recorder_funded_unavailable" ||
        error.message === "dance_terms_admission_held")
    )
      return "Not available here.";
    return "Your recording was interrupted. Resume to continue with the saved recording, if one exists.";
  };
  // Paper Flows/Dance/Take: the failures a dancer can put right carry an amber
  // mark, the ones they cannot a calm one. The buttons do what they did before.
  const captureFailure = (error: unknown): DanceFailure | undefined => {
    if (outOfSpace(error))
      // The recorder keeps the take, and the button saves that same take again
      // (dance-recorder.ts recover).
      return { tone: "recoverable", title: "Phone is out of space", line: "Free some space, then save again.", action: "Save again" };
    // The take broke off or could not be used, for example because the
    // microphone started too late. Nothing was saved, so there is nothing to
    // resume.
    if (
      error instanceof Error &&
      (error.message === "dance_capture_incomplete" ||
        error.message === "dance_guide_start_missed")
    ) {
      const ar = liveStatusLocale() === "ar";
      return {
        tone: "recoverable",
        title: ar ? "تعذّر استخدام التسجيل" : "Couldn’t use the recording",
        line: ar ? "سجّل مرة أخرى." : "Record again.",
        action: ar ? "سجّل مرة أخرى" : "Record again",
      };
    }
    if (!(error instanceof VideoCaptureError)) return;
    const retake = (title: string, line: string): DanceFailure =>
      ({ tone: "recoverable", title, line, action: "Record again" });
    switch (error.reason) {
      case "camera_denied":
        return { tone: "recoverable", title: "Camera is off", line: "Allow camera and microphone in your browser.", action: "Try again" };
      case "camera_missing":
        return { tone: "calm", title: "No camera found", line: "You need a camera and microphone to dance.", action: "Back to dance", leaves: true };
      case "camera_unavailable":
        return { tone: "recoverable", title: "Couldn’t start the camera", line: "Close other apps using it.", action: "Try again" };
      case "capability_unavailable":
        return { tone: "calm", title: "Can’t record here", line: "Try another browser.", action: "Back to dance", leaves: true };
      // A take that failed while recording: there is no take, and the cause is
      // known. The capture layer's own messages are not shown, because some are
      // written for a chosen file rather than a recording.
      case "encoder_failed": return retake("Recording stopped", "Record again.");
      case "orientation_lost": return retake("Phone turned", "Hold it upright and record again.");
      case "interrupted": return retake("Recording stopped", "You left the page. Record again.");
      case "invalid_media": return retake("Couldn’t use the recording", "Record again.");
      default: return;
    }
  };
  /** The failure on screen: only where the one button answers it. */
  const failure = (): DanceFailure | undefined => {
    if (postingAllowed() && matches("alreadySent"))
      return { tone: "calm", title: "That dance was already sent", line: "", action: "Continue" };
    if (!postingAllowed() || !matches("recovery")) return;
    const error = state()?.context.error;
    if (error instanceof DanceDiscardError)
      return {
        tone: "recoverable",
        title: "Couldn’t discard this dance",
        line:
          error.cause instanceof Error && error.cause.message === "dance_open_elsewhere"
            ? "It’s open in another tab."
            : offline(error.cause)
              ? CONNECTION_LOST.line
              : "It’s still here. Try again.",
        action: "Try again",
      };
    if (missingOriginal()) return;
    if (tooShort()) {
      const ar = liveStatusLocale() === "ar";
      return {
        tone: "recoverable",
        title: ar ? "قصير جدًا. سجّل مرة أخرى." : "Too short. Record again.",
        line: "",
        action: ar ? "سجّل مرة أخرى" : "Record again",
        discards: true,
      };
    }
    if (offline(error)) return CONNECTION_LOST;
    if (error instanceof MediaHttpError && error.code.startsWith("media_capacity_full"))
      return {
        tone: "recoverable",
        title: "Couldn’t save your dance",
        line: mediaErrorText(
          error.code === "media_capacity_full_today" ? "media_capacity_full_dances_today" : error.code,
        ),
        action: "Try again",
      };
    if (finished()) return;
    const kind = view()?.kind;
    if (kind === "recovery" || kind === "upload_recovery") return;
    if (error instanceof DanceOriginalHeldError) return OTHER_DANCE;
    return originalHoldCopy(error) ? undefined : captureFailure(error);
  };
  const discardFailed = () =>
    matches("recovery") && state()?.context.error instanceof DanceDiscardError;
  /** A dance is in the way: one of another song, or this song's own that
   * cannot simply go on. */
  const canDiscard = () => {
    if (!postingAllowed() || !matches("recovery") || discardFailed() || tooShort()) return false;
    const error = state()?.context.error, kind = view()?.kind;
    return (
      error instanceof DanceOriginalHeldError ||
      kind === "recovery" ||
      kind === "upload_recovery" ||
      (kind === "upload" && !finished()) ||
      (finished() && !!error)
    );
  };
  const [asking, setAsking] = createSignal(false, { ownedWrite: true });
  const connectionLost = () => !!state()?.matches({ processing: "interrupted" });
  const status = () => {
    if (state()?.matches({ processing: "resting" }))
      return "Still working. You can leave and come back.";
    if (processing()) return "Your recording is being prepared.";
    if (matches("capturing"))
      return {
        preparing_audio: "Starting…",
        recording: "Recording",
        saving: "Saving your recording…",
        uploading: "Uploading your recording…",
      }[state()!.context.stage];
    if (matches("discarding")) return "Discarding…";
    if (matches("resuming")) return "Resuming your upload…";
    if (matches("recovery")) return errorMessage();
    if (matches("paused"))
      return "Keep this screen open while recording.";
    return "Preparing your camera and song…";
  };
  function deny() {
    if (denied()) return;
    setDenied(true);
    journey?.send({ type: "ACCESS_LOST" });
    journey?.stop();
    recorder?.dispose();
    clearCamera();
    clearPreview();
    setState(null);
    options.onAccessLost();
  }
  const unsubscribeDenial = options.source.client.onAccessLost?.(() => {
    if (alive) deny();
  });
  onCleanup(() => unsubscribeDenial?.());
  createEffect(
    () => props.source.currentScope(),
    (value) => {
      if (!value || danceScopeKey(value) !== danceScopeKey(options.scope))
        deny();
    },
  );
  return (
    <Show
      when={!denied()}
      fallback={
        <p role="alert" {...(isAccountRestricted() ? wordsAttrs(accountRestrictedSentence()) : {})}>
          {isAccountRestricted() ? accountRestrictedSentence() : "This isn’t here."}
        </p>
      }
    >
      <section
        role={review() ? undefined : "main"}
        class="fixed inset-0 z-40 bg-background text-foreground"
        data-dance-recorder={
          processing()
            ? "processing"
            : state()?.matches("review")
              ? "review"
              : (state()?.value.toString() ?? "preparing")
        }
      >
        <Show
          when={review()}
          keyed
          fallback={
            <>
              <Show when={!camera()}>
                <h1 class="sr-only">Dance</h1>
                <div class="absolute inset-x-0 top-0 pt-[env(safe-area-inset-top)]">
                  <DanceStatusHeader title={options.songLabel} onBack={back} />
                </div>
              </Show>
              <Show
                when={camera()}
                keyed
                fallback={
                  <div class="flex h-dvh flex-col gap-4 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[calc(4rem+env(safe-area-inset-top))]">
                    <Show when={preview()}>
                      {(url) => (
                        <RecordingVideo bind={(element) => { localVideo = element; }}
                          class="min-h-0 flex-1 bg-black object-contain"
                          src={url()}
                          controls
                          playsinline
                          aria-label="Your local recording"
                        />
                      )}
                    </Show>
                    <Show
                      when={failure() ?? (connectionLost() && postingAllowed() ? CONNECTION_LOST : undefined)}
                      fallback={
                        <p role="status" aria-live="polite">
                          {postingAllowed() ? status() : "Recording is available on mobile."}
                        </p>
                      }
                      keyed
                    >
                      {(shown) => (
                        <div class="grid flex-1 place-items-center">
                          <ErrorState
                            centered
                            error
                            tone={shown.tone}
                            title={shown.title}
                            description={shown.line || undefined}
                            {...wordsAttrs(shown.title)}
                          />
                        </div>
                      )}
                    </Show>
                    <Show
                      when={
                        processing() &&
                        !state()?.matches({
                          processing: "interrupted",
                        }) &&
                        !state()?.matches({ processing: "resting" })
                      }
                    >
                      <Spinner label="Preparing recording" />
                    </Show>
                    <Show when={matches("discarding")}>
                      <Spinner label="Discarding" />
                    </Show>
                    <Show when={failure() && (discardFailed() || matches("alreadySent"))}>
                      <Button
                        onClick={() =>
                          journey?.send({ type: discardFailed() ? "DISCARD" : "RETRY" })
                        }
                      >
                        {failure()!.action}
                      </Button>
                    </Show>
                    <Show when={matches("recovery") && !discardFailed()}>
                      <Show
                        when={
                          (view()?.kind === "recovery" ||
                            view()?.kind === "upload_recovery") &&
                          !tooShort()
                        }
                        fallback={
                          <Show
                            when={finished()}
                            fallback={
                              <Show when={!missingOriginal()}>
                                <Button
                                  disabled={!postingAllowed()}
                                  onClick={() => {
                                    if (failure()?.leaves) back();
                                    else if (failure()?.discards && dancePostingAllowed())
                                      journey?.send({ type: "DISCARD" });
                                    else if (dancePostingAllowed()) journey?.send({ type: "RETRY" });
                                  }}
                                  {...(failure() ? wordsAttrs(failure()!.action) : {})}
                                >
                                  {failure()?.action ?? "Resume recording"}
                                </Button>
                              </Show>
                            }
                          >
                            <Button
                              disabled={!postingAllowed()}
                              onClick={() =>
                                dancePostingAllowed() && journey?.send({ type: "NEW_ATTEMPT" })
                              }
                            >
                              Record again
                            </Button>
                          </Show>
                        }
                      >
                        <Show when={!failure()}>
                          <p>Your saved recording is ready to upload.</p>
                        </Show>
                        <Button
                          onClick={() =>
                            journey?.send({ type: "RESUME" })
                          }
                        >
                          Resume upload
                        </Button>
                      </Show>
                    </Show>
                    <Show when={canDiscard()}>
                      <Button variant="outline" onClick={() => setAsking(true)}>
                        Discard this dance
                      </Button>
                    </Show>
                    <Modal open={asking() && canDiscard()} onOpenChange={setAsking}>
                      <ModalContent class="flex max-w-[440px] flex-col gap-3" hideCloseButton>
                        <ModalTitle>Discard this dance?</ModalTitle>
                        <Button
                          onClick={() => {
                            setAsking(false);
                            journey?.send({ type: "DISCARD" });
                          }}
                        >
                          Discard
                        </Button>
                        <Button variant="outline" onClick={() => setAsking(false)}>
                          Cancel
                        </Button>
                      </ModalContent>
                    </Modal>
                    <Show
                      when={state()?.matches({
                        processing: "interrupted",
                      })}
                    >
                      <Button onClick={() => journey?.send({ type: "RETRY" })}>
                        Try again
                      </Button>
                    </Show>
                  </div>
                }
              >
                {(value) => (
                  <OriginalVideoCaptureSurface
                    title="Dance"
                    allowUpload={false}
                    onClose={back}
                    songLabel={options.songLabel}
                    status={
                      matches("capturing") &&
                      state()?.context.stage === "recording"
                        ? "recording"
                        : "idle"
                    }
                    elapsedLabel={
                      matches("capturing")
                        ? `${Math.floor(state()!.context.elapsed / 60000)}:${String(Math.floor(state()!.context.elapsed / 1000) % 60).padStart(2, "0")}`
                        : "0:00"
                    }
                    durationLabel={`${value.ready.session.body_end_ms / 1000} s`}
                    timerElapsedOnly
                    timerClass="rounded-none bg-transparent px-0 py-0 text-base font-semibold leading-6 backdrop-blur-none"
                    recordDisabled={!matches("camera") || !postingAllowed()}
                    recordActionLabel={
                      matches("camera")
                        ? "Record"
                        : state()?.context.stage === "preparing_audio"
                          ? "Starting recording"
                          : "Recording in progress"
                    }
                    onRecordToggle={() => { if (dancePostingAllowed()) journey?.send({ type: "RECORD" }); }}
                    onFlipCamera={
                      matches("camera") || matches("flipping")
                        ? () => journey?.send({ type: "FLIP" })
                        : undefined
                    }
                    preview={
                      <video
                        ref={(element) => {
                          video = element;
                          element.srcObject = value.stream;
                          void element.play().catch(() => {});
                        }}
                        class="absolute inset-0 h-full w-full object-cover"
                        muted
                        autoplay
                        playsinline
                        aria-label="Camera preview"
                      />
                    }
                  />
                )}
              </Show>
            </>
          }
        >
          {(value) => (
            <DanceReviewPage
              source={options.source}
              assertFreshPosting={assertFreshPosting}
              songLabel={options.songLabel}
              localPreview={preview()}
              journey={journey}
              onBack={options.onBack}
              onTryAgain={options.onBack}
              onAccessLost={deny}
              onSignIn={options.onSignIn}
            />
          )}
        </Show>
      </section>
    </Show>
  );
}
