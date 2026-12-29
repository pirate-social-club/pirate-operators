import { waitingToUpload } from "../../../../../upload-wait.ts";
import { createEffect, createSignal, Show, untrack } from "solid-js";
import {
  ActionFooterShell,
  Button,
  buttonVariants,
  cn,
  FormNote,
  IconVideoCamera,
  MobilePageHeader,
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  Spinner,
  Type,
} from "../../../../../../design-system.ts";
import { SongState, SongStateFrame } from "../song-submission/posted-song.tsx";
import { PostingSteps, postingWords } from "../song-submission/posting-steps.tsx";
import { SongExcerptComposer, type SongStep } from "../post-composer/song-excerpt-composer.tsx";
import {
  OriginalVideoCaptureSurface,
  OriginalVideoReviewSurface,
} from "../post-composer/video-original-audio-surface";
import { excerptLengthMs, formatExcerptTime } from "../post-composer/song-excerpt.ts";
import { songLengthForClip } from "./clip-duration.ts";
import { SongReviewPreview } from "./song-review-preview.tsx";
import { UnreadableVideo } from "../../../../../unreadable-video.tsx";
import { videoPostText } from "../../../../../video-post-locale.ts";
import { linkedVideo } from "../../../../../../shell/routing.ts";
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
  wordsAttrs,
} from "../../../../../../live-status-locale.ts";
import { holdLive, holdTab } from "../../../../../../live/live-hold.ts";
import { ErrorState } from "../../../../../../ui/error-state.tsx";
import type { VideoComposerSurfaceProps } from "../../../../../video-flow.ts";
import { VideoPostPage } from "../../../../../post-page.tsx";
import { createPhoneLayout } from "../../shell/composing-surface.tsx";

export function VideoComposerSurface(props: VideoComposerSurfaceProps) {
  const flow = props.flow;
  const {
    mobile,
    excerptStore,
    songPreflight,
    personasForDestination,
    chosenCommunityId,
    chosenPersonaId,
    preview,
    originalPreview,
    stream,
    viewfinderStalled,
    fileRefusal,
    bindViewfinder,
    playLive,
    record,
    file,
    recorded,
    submittedFromReview,
    busy,
    error,
    progress,
    captureStatus,
    selection,
    clipDurationMs,
    measuring,
    finalizing,
    songPlan,
    songSheetOpen,
    takeAlignment,
    confirmingSound,
    checkingPlayback,
    playbackFailed,
    panelShown,
    songActive,
    songLabel,
    songArtist,
    approvedSelection,
    clipProblem,
    takeMismatch,
    profileReady,
    interactionBusy,
    editing,
    reservationExpired,
    otherDestination,
    reviewVisible,
    needsStartOver,
    uploadUnconfirmed,
    completedUpload,
    uploading,
    canStartOver,
    canParkHeld,
    stopUpload,
    statusPage,
    statusText,
    posted,
    dropFile,
    openSongSheet,
    confirmSound,
    chooseFile,
    toggleCapture,
    flipCamera,
    publish,
    send,
  } = flow;
  // Decided once: turning the page over halfway would drop the chosen song.
  const phone = createPhoneLayout();
  const page = !mobile && !untrack(phone);
  const words = postingWords();
  const following = () => !busy() && completedUpload() && !!record()?.status?.steps?.length;
  const ready = () => record()?.status?.state === "ready";
  const parkNotice = () => flow.parkError() || (flow.heldConfirmed() ? videoPostText("heldConfirmed") : "");
  const videoLink = () => linkedVideo(`#video-${record()?.status?.id}`);
  let picker: HTMLInputElement | undefined;
  let viewfinder: HTMLVideoElement | undefined;
  // Counts the chosen part of the song down. The take itself runs a moment
  // longer, which is cut again, so the count rests at zero until it stops.
  const [elapsedMs, setElapsedMs] = createSignal(0);
  const [discardAction, setDiscardAction] = createSignal<"back" | "exit" | null>(null);
  let leaving = false;
  // Stop starts finalization. The file only arrives when Review opens.
  const recordedTake = () => !leaving && recorded() && (finalizing() || file() !== null) && !record();
  createEffect(
    () => recordedTake() && !busy(),
    (canAsk) => {
      if (!canAsk) setDiscardAction(null);
    },
  );
  createEffect(recordedTake, (held) => (held ? holdTab() : undefined));
  createEffect(recordedTake, (held) =>
    held
      ? holdLive(() => {
          if (!busy()) setDiscardAction("exit");
        }, recordedTake)
      : undefined,
  );
  createEffect(
    () => captureStatus() === "recording",
    (recording) => {
      setElapsedMs(0);
      if (!recording) return;
      const startedAt = performance.now();
      const timer = setInterval(
        () => setElapsedMs(performance.now() - startedAt),
        200,
      );
      return () => clearInterval(timer);
    },
  );
  const remainingLabel = () => {
    const bounds = selection()?.bounds;
    if (!bounds) return undefined;
    const left = Math.max(0, excerptLengthMs(bounds) - elapsedMs());
    return formatExcerptTime(Math.ceil(left / 1_000) * 1_000);
  };
  /** The states the author must know about before recording, shown over the
   * capture view. Pending checks are machinery, not information: they say
   * nothing here and surface only on the sound sheet's confirm action. */
  const captureNotice = () => {
    if (file()) return undefined;
    if (busy() && progress())
      return (
        <div class="flex justify-center">
          <Spinner label={progress().replace(/…$/, "")} />
        </div>
      );
    if (finalizing())
      return (
        <div class="flex justify-center">
          <Spinner label="Finishing video" />
        </div>
      );
    if (!panelShown() && error())
      return (
        <FormNote
          class="rounded-[var(--radius-lg)] bg-black/70 px-3 py-2"
          tone="warning"
        >
          <span class="block" {...wordsAttrs(error())}>{error()}</span>
        </FormNote>
      );
    if (
      props.personaOptions !== undefined &&
      personasForDestination().length === 0
    ) {
      return (
        <p
          class="rounded-[var(--radius-lg)] bg-black/60 px-3 py-2 text-center text-sm text-white"
          role="status"
        >
          Choose a posting profile for this community.
        </p>
      );
    }
    if (chosenPersonaId() === "")
      return (
        <p
          class="rounded-[var(--radius-lg)] bg-black/60 px-3 py-2 text-center text-sm text-white"
          role="status"
        >
          Choose a profile before recording.
        </p>
      );
    return undefined;
  };
  // The page starts on the song: while a saved video is looked for there is none yet.
  const choosing = () => songSheetOpen() || (page && !selection());
  const songReady = () =>
    Boolean(selection()) && ["ready", "checking", "measuring"].includes(songPlan().kind);
  // Paper Flows/Posts/Video: Song, where one is ticked, then Start.
  const [songStep, setSongStep] = createSignal<SongStep>({ kind: "list" });
  const songSheetTitle = () => (songStep().kind === "list" ? "Song" : "Start");
  const showStep = (step: SongStep) => {
    // A Next still being checked must not leave the list behind the author's back.
    if (step.kind === "list" && songStep().kind === "start") send({ type: "LIST_SONGS" });
    setSongStep(step);
  };
  /** Where Next leads from here, once it can. */
  const next = () => {
    const step = songStep();
    return step.kind === "list" ? step.next : songReady() ? confirmSound : undefined;
  };
  const nextButton = (width: string, size?: "lg") => (
    <Button
      class={width}
      disabled={
        !next() || confirmingSound() || checkingPlayback() || !profileReady()
      }
      loading={confirmingSound() || checkingPlayback()}
      onClick={() => next()?.()}
      size={size}
      type="button"
    >
      {playbackFailed() ? "Try again" : "Next"}
    </Button>
  );
  const songFields = () => (
    <>
      <Show when={!profileReady()}>
        <FormNote tone="warning">
          Choose your active community profile before creating a video.
        </FormNote>
      </Show>
      <Show when={songSheetOpen() && error()}>
        {(message) => (
          <FormNote tone="warning">
            <span class="block" {...wordsAttrs(message())}>{message()}</span>
          </FormNote>
        )}
      </Show>
      <fieldset
        class="contents"
        disabled={captureStatus() === "recording" || finalizing()}
      >
        <section aria-label="Soundtrack" class="min-w-0">
          <SongExcerptComposer
            store={excerptStore}
            read={props.songReader}
            communityId={chosenCommunityId() || undefined}
            personaId={chosenPersonaId() || undefined}
            disabled={captureStatus() === "recording" || finalizing()}
            clipLengthMs={songLengthForClip(clipDurationMs())}
            preflight={songPreflight}
            initialSong={
              props.freshVideo === undefined
                ? props.initialSong
                : (props.freshVideo.song ?? undefined)
            }
            songs={props.songPicker}
            changeButton={page}
            onStep={showStep}
            onPlan={(plan) => send({ type: "SONG_PLAN", plan })}
            onChoice={(choice) => send({ type: "SONG_CHOICE", choice })}
            onSource={(source) => send({ type: "SONG_SOURCE", source })}
            onSelection={(next) =>
              send({ type: "SELECTION", selection: next })
            }
          />
        </section>
      </fieldset>
    </>
  );
  return (
    <section class="relative grid gap-3" aria-label="Video composer">
      {/* The song choice is a screen of its own and names itself. */}
      <Show when={!following() && (page ? !editing() && !reviewVisible() : !(editing() && songSheetOpen()))}>
        <h1 class="sr-only">
          {reviewVisible() ? "Review" : record() || flow.unreadable() || !mobile ? "Video" : "New video"}
        </h1>
      </Show>
      <input
        ref={(element) => {
          picker = element;
        }}
        hidden
        type="file"
        accept="video/mp4,video/quicktime,.mp4,.mov"
        onChange={(event) => {
          void chooseFile(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
      />

      <Show when={editing()}>
        {/* Capture carries the chosen song and a way to change it. */}
        <Show when={!file() && !choosing()}>
          <div inert={interactionBusy()}>
            <Show when={captureStatus() === "recording"}>
              <p role="status" class="sr-only">
                {selection()
                  ? `Recording to ${selection()!.title}. Recording ends with the song.`
                  : "Recording."}
              </p>
            </Show>
            <OriginalVideoCaptureSurface
              page={page}
              channel={mobile ? "camera" : "upload"}
              status={captureStatus()}
              unavailableReason={fileRefusal()}
              songLabel={songLabel()}
              songArtist={songArtist()}
              onSongTap={openSongSheet}
              onClose={props.onExit}
              onBack={openSongSheet}
              onUpload={() => picker?.click()}
              uploadDisabled={!profileReady() || approvedSelection() === undefined}
              onRecordToggle={() => {
                void toggleCapture();
              }}
              onRetake={() => send({ type: "RETAKE" })}
              onFlipCamera={stream() ? flipCamera : undefined}
              remainingLabel={remainingLabel()}
              notice={captureNotice()}
              preview={
                <>
                  {/* WebKit can stall if display changes from none as the stream attaches. */}
                  <video
                    ref={(element) => {
                      viewfinder = element;
                      bindViewfinder(element);
                    }}
                    autoplay
                    muted
                    playsinline
                    class="h-full w-full object-cover"
                  />
                  <Show when={stream() && viewfinderStalled()}>
                    <button
                      type="button"
                      data-video-viewfinder-resume
                      class="absolute inset-x-0 top-1/2 z-10 mx-auto w-fit -translate-y-1/2 rounded-[var(--radius-lg)] bg-black/70 px-4 py-2 text-sm text-white"
                      onClick={() => {
                        if (viewfinder) playLive(viewfinder);
                      }}
                    >
                      Resume camera preview
                    </button>
                  </Show>
                </>
              }
            />
          </div>
        </Show>
        {/* Full-screen song choice stays mounted while hidden so a draft and its
          current eligibility verdict remain available at review. */}
        <div
          aria-hidden={choosing() ? undefined : "true"}
          aria-label={songSheetTitle()}
          aria-modal={page ? undefined : "true"}
          inert={!songSheetOpen()}
          class={cn(
            page ? "min-w-0" : "fixed inset-0 z-50 overflow-hidden bg-background",
            choosing()
              ? ""
              : cn("pointer-events-none invisible", page && "absolute inset-x-0 top-0 h-0 overflow-hidden"),
          )}
          data-song-choice-screen
          role={page ? "group" : "dialog"}
        >
          {page ? (
            <VideoPostPage
              frame={
                <div class="grid justify-items-center gap-3 px-4 text-center text-muted-foreground">
                  <IconVideoCamera aria-hidden="true" class="size-7" />
                  <Show when={!selection()}>Pick a song first</Show>
                </div>
              }
              only={Boolean(file())}
              footer={
                <>
                  <Button onClick={() => props.onExit()} size="lg" type="button" variant="outline">
                    Cancel
                  </Button>
                  {nextButton("min-w-[120px]", "lg")}
                </>
              }
            >
              {songFields()}
            </VideoPostPage>
          ) : (
            <ActionFooterShell
              fullViewport
              header={
                <MobilePageHeader
                  class="relative z-10"
                  title={songSheetTitle()}
                  onBackClick={() => {
                    const step = songStep();
                    if (step.kind === "start") step.back();
                  }}
                  onCloseClick={
                    songStep().kind === "list"
                      ? () => {
                          const step = songStep();
                          if (step.kind === "list") step.close?.();
                          send({ type: "BACK_FROM_SONG" });
                        }
                      : undefined
                  }
                />
              }
              footerClass={next() ? undefined : "hidden"}
              footer={
                <Show when={next()}>
                  <div class="mx-auto w-full max-w-md">
                    {nextButton("w-full")}
                  </div>
                </Show>
              }
            >
              <div class="mx-auto grid min-w-0 w-full max-w-md grid-cols-1 gap-5 p-4">
                <h1 class="sr-only">{songSheetTitle()}</h1>
                {songFields()}
              </div>
            </ActionFooterShell>
          )}
        </div>
      </Show>
      {/* On a phone the song step covers the review; on a computer it takes its place. */}
      <Show when={reviewVisible() && !(page && songSheetOpen())}>
        <OriginalVideoReviewSurface
          page={page}
          onClose={props.onExit}
          onAnother={
            record()
              ? undefined
              : dropFile
          }
          submitting={busy()}
          submitLabel={
            busy() && submittedFromReview()
              ? waitingToUpload() ? "Waiting to upload…" : progress().replace("video…", "video") || "Uploading video"
              : submittedFromReview() && record()
                ? "Try upload again"
                : "Post"
          }
          publishDisabled={
            !record() &&
            (!profileReady() ||
              approvedSelection() === undefined ||
              measuring() ||
              finalizing() ||
              takeMismatch() ||
              takeAlignment() === "unaligned" ||
              clipProblem() !== undefined)
          }
          notice={
            (uploadUnconfirmed()
              ? statusText()
              : error() && record()
                ? videoPostText("notUploaded")
                : error()) ||
            clipProblem() ||
            (takeMismatch()
              ? videoPostText("songChangedRecord")
              : undefined) ||
            (takeAlignment() === "unaligned"
              ? videoPostText("notInTime")
              : undefined)
          }
          onPublish={() => {
            void publish();
          }}
          onBack={() => {
            if (record()) props.onExit();
            else if (busy()) return;
            else if (recordedTake()) setDiscardAction("back");
            else dropFile();
          }}
          preview={
            songActive() &&
            songPlan().kind === "ready" &&
            selection() &&
            takeAlignment() !== "unaligned" ? (
              <SongReviewPreview
                audioUrl={selection()!.audioUrl}
                bounds={selection()!.bounds}
                videoUrl={preview()}
                createAudio={props.createGuideAudio}
                disabled={busy()}
              />
            ) : (
              <video
                src={originalPreview() ?? preview()}
                controls={!songActive()}
                playsinline
                class="h-full w-full object-contain"
              />
            )
          }
          songLabel={songLabel()}
          songArtist={songArtist()}
          onSongTap={record() ? undefined : openSongSheet}
          details={
            <div class="grid gap-3">
              <Show when={finalizing()}>
                <Spinner label="Preparing video" />
              </Show>
            </div>
          }
        />
      </Show>
      <Show when={flow.unreadable()}>
        <UnreadableVideo
          dropping={flow.droppingUnreadable()}
          error={error()}
          onDrop={flow.dropUnreadable}
          onExit={props.onExit}
        />
      </Show>
      <Show when={following()}>
        <SongStateFrame video closeLabel={words.closeVideo} onClose={props.onExit}
          reserveAction={!ready()}
          action={ready() ? (
            <Show when={videoLink()} fallback={<Button class="w-full" size="lg" onClick={posted}>{words.home}</Button>}>
              {(id) => (
                <a class={cn(buttonVariants({ size: "lg" }), "w-full")} href={`/#video-${id()}`}>
                  {words.viewVideo}
                </a>
              )}
            </Show>
          ) : (
            <Button class="w-full" size="lg" variant="outline" disabled={!flow.canPostAnother()}
              onClick={() => send({ type: "START_OVER" })}>
              {words.anotherVideo}
            </Button>
          )}>
          <Show when={ready()} fallback={
            <PostingSteps video steps={record()!.status!.steps!} observedAt={record()!.status!.observedAt}
              reason={record()!.status!.error} />
          }>
            <SongState mark="done" title={words.posted} detail={record()!.song.title} />
          </Show>
        </SongStateFrame>
      </Show>
      <Show when={record() && !reviewVisible() && !following()}>
        <ActionFooterShell
          class="bg-background text-foreground"
          bodyClass={uploading() || statusPage() ? "flex flex-col" : undefined}
          fullViewport
          header={
            <MobilePageHeader
              class="relative z-10"
              title="Video"
              onBackClick={props.onExit}
              onCloseClick={statusPage() ? props.onExit : undefined}
            />
          }
          footer={
            <div class="mx-auto grid w-full max-w-md gap-2">
              <Show
                when={otherDestination()}
                fallback={
                  <Show
                    when={!uploading()}
                    fallback={
                      <Button class="w-full" variant="outline" onClick={stopUpload}>
                        Stop
                      </Button>
                    }
                  >
                    <Button
                      class="w-full"
                      disabled={busy()}
                      loading={busy()}
                      onClick={() => {
                        if (completedUpload()) posted();
                        else if (needsStartOver()) send({ type: "START_OVER" });
                        else void publish();
                      }}
                    >
                      {completedUpload()
                        ? "Home"
                        : needsStartOver()
                          ? "Start over"
                          : "Try again"}
                    </Button>
                    <Show when={canStartOver()}>
                      <Button
                        class="w-full"
                        variant="outline"
                        onClick={() => send({ type: "START_OVER" })}
                      >
                        Start over
                      </Button>
                    </Show>
                    <Show when={canParkHeld()}>
                      <Button
                        class="w-full"
                        disabled={!flow.canPostAnother()}
                        variant="outline"
                        {...wordsAttrs(videoPostText("postAnotherVideo"))}
                        onClick={() => send({ type: "PARK_HELD" })}
                      >
                        {videoPostText("postAnotherVideo")}
                      </Button>
                      <Show when={flow.parkError()}>
                        <Button
                          class="w-full"
                          disabled={!flow.canPostAnother()}
                          variant="outline"
                          {...wordsAttrs(videoPostText("checkHeld"))}
                          onClick={() => send({ type: "CHECK_HELD" })}
                        >
                          {videoPostText("checkHeld")}
                        </Button>
                      </Show>
                    </Show>
                  </Show>
                }
              >
                <a
                  class={cn(buttonVariants(), "w-full")}
                  href={`/c/${encodeURIComponent(props.communityId)}`}
                >
                  Open community
                </a>
              </Show>
            </div>
          }
        >
          <Show
            when={uploading()}
            fallback={
              <Show
                when={statusPage()}
                fallback={
                  <div class="mx-auto grid w-full max-w-md gap-4 p-4">
                    <Show when={busy()}>
                      <Spinner label="Checking your video" />
                    </Show>
                    <Show when={!busy()}>
                      <p role={(record()?.rejection && !canParkHeld()) || flow.parkError() === statusText() ? "alert" : "status"} {...wordsAttrs(statusText())}>
                        {statusText()}
                      </p>
                    </Show>
                  </div>
                }
              >
                {(page) => {
                  const title = () => videoPostText(page() === "stopped" ? "stoppedTitle" : "uploadedTitle");
                  return (
                    <div class="flex flex-1 flex-col justify-center">
                      <ErrorState
                        page
                        tone={page() === "stopped" ? "held" : "done"}
                        title={title()}
                        description={page() === "stopped" ? statusText() : undefined}
                        {...wordsAttrs(title())}
                      />
                    </div>
                  );
                }}
              </Show>
            }
          >
            <div
              aria-busy="true"
              class="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12"
              data-video-uploading
              role="status"
            >
              <Spinner class="size-14 text-primary" decorative size="lg" />
              <Type as="h2" variant="h3">
                {waitingToUpload() ? "Waiting to upload…" : "Uploading"}
              </Type>
            </div>
          </Show>
          <Show when={!busy() && parkNotice() && parkNotice() !== statusText()}>
            <p
              class="mx-auto w-full max-w-md px-6 pb-4 text-center"
              role={flow.parkError() ? "alert" : "status"}
              {...wordsAttrs(parkNotice())}
            >
              {parkNotice()}
            </p>
          </Show>
        </ActionFooterShell>
      </Show>
      <Modal
        open={discardAction() !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardAction(null);
        }}
      >
        <ModalContent
          aria-label={videoPostText("discardVideoTitle")}
          dir={liveStatusLocaleAttrs(liveStatusLocale()).dir}
          hideCloseButton
          class="rounded-t-[var(--radius-sheet)] p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] sm:max-w-[440px] sm:rounded-[var(--radius-xl)]"
        >
          <div class="grid gap-5" lang={liveStatusLocale()}>
            <ModalHeader class="max-sm:pe-0 max-sm:text-center">
              <ModalTitle>{videoPostText("discardVideoTitle")}</ModalTitle>
            </ModalHeader>
            {/* Keep comes first, so opening this never puts focus on Discard. */}
            <div class="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <Button
                class="max-sm:w-full"
                size="lg"
                type="button"
                variant="outline"
                onClick={() => setDiscardAction(null)}
              >
                {videoPostText("discardVideoKeep")}
              </Button>
              <Button
                class="max-sm:w-full sm:min-w-[120px]"
                size="lg"
                type="button"
                variant="destructive"
                disabled={busy()}
                onClick={() => {
                  const action = discardAction();
                  setDiscardAction(null);
                  if (action === "exit") {
                    leaving = true;
                    try {
                      if (songSheetOpen()) send({ type: "BACK_FROM_SONG" });
                      dropFile();
                      props.onExit();
                    } finally {
                      leaving = false;
                    }
                  } else {
                    dropFile();
                  }
                }}
              >
                {videoPostText("discardVideoConfirm")}
              </Button>
            </div>
          </div>
        </ModalContent>
      </Modal>
    </section>
  );
}
