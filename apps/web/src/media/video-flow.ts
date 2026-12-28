import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { isServer } from "@solidjs/web";
import { createActor } from "xstate";
import { mediaReason, type MediaClient } from "./client.ts";
import { videoPostText } from "./video-post-locale.ts";
import { ShownError } from "../ui/readable-error.ts";
import {
  type MediaDanceIntent,
  type PublishedMediaSong,
  type ReadyMedia,
} from "../../../../packages/community-media/contracts.ts";
import {
  MediaAttemptController,
  mediaCanParkHeld,
  mediaHeldByHost,
  mediaMaySendAnew,
  mediaMayStartOver,
  mediaNeedsConfirmation,
  mediaNeedsStartOver,
  type MediaAttemptStorage,
} from "./media-attempt.ts";
import { UnreadableCopy } from "./community-browser-storage.ts";
import { createMediaOwnerLifetime } from "./media-owner-lifetime.ts";
import {
  createVideoComposerMachine,
  type ComposerContext,
  type ComposerOperations,
} from "./reference/src/features/posts/video-submission/video-composer-machine.ts";
import {
  VideoComposerMedia,
  type ComposerMediaOptions,
  type GuideAudio,
} from "./reference/src/features/posts/video-submission/video-composer-media.ts";
import { playCameraPreview } from "./reference/src/features/posts/video-submission/camera-preview.ts";
import { useOwnedActor } from "./reference/src/features/posts/video-submission/solid-actor.ts";
import { createMemoryExcerptDraftStore } from "./reference/src/features/posts/post-composer/song-excerpt-draft.ts";
import type {
  SongSourceRead,
  SongSourceReader,
  SongSourceRequest,
} from "./reference/src/features/posts/post-composer/song-excerpt-source.ts";
import type { SongPickerSource } from "./reference/src/features/posts/post-composer/song-picker.tsx";
import type { SongIntervalPreflight } from "./reference/src/features/posts/video-submission/song-reference.ts";
import type { SongVideoSelection } from "./reference/src/features/posts/video-submission/contracts.ts";
import type { GuideSourcePreparation } from "./reference/src/features/posts/video-submission/buffered-guide.ts";
import {
  clipFitMessage,
  fitClipToExcerpt,
} from "./reference/src/features/posts/video-submission/clip-duration.ts";
import { VideoCaptureError } from "./reference/src/features/posts/video-submission/capture-failure.ts";

export interface VideoComposerPorts {
  readonly storage: MediaAttemptStorage;
  readonly currentAuthor?: () => string;
  readonly songReader: SongSourceReader;
  /** Single-proof mobile soundtrack read: proves the selected post once,
   * verifies and buffers the guide audio for HTTPS origins, and ties Blob URL
   * release to the pick signal (or owner disposal). The caller must abort
   * `signal` when the pick ends so the Blob URL is revoked. */
  readonly readMobileSong?: (
    request: SongSourceRequest,
    signal: AbortSignal,
  ) => Promise<SongSourceRead>;
  readonly songPicker: SongPickerSource;
  readonly songPreflight: SongIntervalPreflight;
  readonly prepareGuideSource: GuideSourcePreparation;
  /** Resolve a genuine selected Post to its published decentralized song.
   * Must bind songKey/revision/audio digest/community; no synthetic Post IDs. */
  readonly resolveSong: (
    selection: SongVideoSelection,
    signal: AbortSignal,
  ) => Promise<{
    readonly version: "pirate.video-song-resolution/1";
    readonly sourcePostId: string;
    readonly audioRevision: number;
    readonly song: PublishedMediaSong;
  }>;
  readonly device?: Partial<
    Pick<
      ComposerMediaOptions,
      | "openPreview"
      | "startCapture"
      | "createGuideAudio"
      | "alignTake"
      | "inspectFile"
      | "measureDuration"
    >
  >;
}
export interface VideoFlowProps {
  readonly accountId: string;
  readonly communityId: string;
  readonly client: MediaClient;
  readonly ports: VideoComposerPorts;
  readonly danceIntent?: MediaDanceIntent;
  readonly onExit: () => void;
  readonly onMediaReady?: (receipt: ReadyMedia) => void;
}

/** The pinned statechart is the sole video flow owner. This projection binds
 * its ComposerOperations seam to actual media HTTP and browser device ports. */
export function useCommunityVideoFlow(props: VideoFlowProps) {
  const owner = {
    accountId: props.accountId,
    communityId: props.communityId,
    client: props.client,
    ports: props.ports,
    onExit: props.onExit,
    onMediaReady: props.onMediaReady,
  };
  const lifetime = createMediaOwnerLifetime(
    owner.accountId,
    owner.communityId,
    () => props,
  );
  const notifyReady = lifetime.capture();
  const exit = () => {
    if (lifetime.current()) owner.onExit();
  };
  const mobile = Boolean(
    globalThis.matchMedia?.("(pointer: coarse) and (max-width: 767px)").matches,
  );
  const excerptStore = createMemoryExcerptDraftStore();
  const songPreflight: SongIntervalPreflight = async (input, signal) => {
    const minSamples =
      props.danceIntent === "new_choreography" ? 6 * 48000 : 3 * 48000;
    const response = await owner.ports.songPreflight(
      props.danceIntent === "new_choreography"
        ? {
            ...input,
            body: {
              ...input.body,
              dance_intent: "new_choreography",
            } as typeof input.body,
          }
        : input,
      signal,
    );
    if (response.song_post_id !== input.body.song_post_id)
      throw new ShownError(videoPostText("nothingUploaded"));
    if (response.state !== "ready") return response;
    const interval = input.body.interval;
    const policy = {
      ...response.interval_policy,
      min_clip_duration_samples: Math.max(
        minSamples,
        response.interval_policy.min_clip_duration_samples,
      ),
      max_clip_duration_samples: Math.min(
        15 * 48000,
        response.interval_policy.max_clip_duration_samples,
      ),
    };
    if (
      interval &&
      interval.clip_duration_samples < policy.min_clip_duration_samples
    )
      return {
        ...response,
        interval_policy: policy,
        interval: { accepted: false, reason: "interval_too_short" },
      };
    if (
      interval &&
      interval.clip_duration_samples > policy.max_clip_duration_samples
    )
      return {
        ...response,
        interval_policy: policy,
        interval: { accepted: false, reason: "interval_too_long" },
      };
    return { ...response, interval_policy: policy };
  };
  const [preview, setPreview] = createSignal<string | undefined>(undefined, {
    ownedWrite: true,
  });
  const [originalPreview, setOriginalPreview] = createSignal<
    string | undefined
  >(undefined, { ownedWrite: true });
  const [stream, setStream] = createSignal<MediaStream | null>(null, {
    ownedWrite: true,
  });
  // Why the last chosen file was refused, when recording cannot replace it.
  const [fileRefusal, setFileRefusal] = createSignal("", { ownedWrite: true });
  let recordingUnavailable = false;
  const [viewfinderStalled, setViewfinderStalled] = createSignal(false);
  const [stopping, setStopping] = createSignal(false, { ownedWrite: true });
  let disposed = false;
  let previewEligibility: boolean | undefined;
  let viewfinder: HTMLVideoElement | undefined;
  const clearPreviewUrls = () => {
    if (preview()) URL.revokeObjectURL(preview()!);
    if (originalPreview()) URL.revokeObjectURL(originalPreview()!);
    setPreview(undefined);
    setOriginalPreview(undefined);
  };
  const showFile = (file: File) => {
    if (disposed) return;
    if (preview()) URL.revokeObjectURL(preview()!);
    setPreview(URL.createObjectURL(file));
  };
  // The exact returned recording is used by the machine operation; no read of
  // a deferred Solid signal is used to decide which bytes to upload.
  const controller = new MediaAttemptController({
    client: props.client,
    storage: props.ports.storage,
    currentAuthor: props.ports.currentAuthor,
    accountId: props.accountId,
    communityId: props.communityId,
    onChange: (record, notificationCurrent) => {
      lifetime.queue(notificationCurrent, () =>
        actor.send({ type: "RECORD_CHANGED", record }),
      );
    },
    onReady: (receipt, notificationCurrent) => {
      if (notifyReady() && notificationCurrent()) owner.onMediaReady?.(receipt);
    },
    isCurrentOwner: lifetime.current,
  });
  const media = new VideoComposerMedia({
    ...props.ports.device,
    prepareGuideSource: props.ports.prepareGuideSource,
    getPreviewElement: () =>
      viewfinder && viewfinder.isConnected ? viewfinder : null,
    canCapture: () => operations.canCapture(actor.getSnapshot().context),
    onStream: (next) => {
      if (lifetime.current()) setStream(next);
    },
    onOriginalTake: (file) => {
      if (!lifetime.current()) return;
      if (originalPreview()) URL.revokeObjectURL(originalPreview()!);
      setOriginalPreview(URL.createObjectURL(file));
    },
    onFailure: (reason, issue) => {
      if (issue === "capability_unavailable") recordingUnavailable = true;
      send({ type: "CAPTURE_FAILURE", reason, issue });
    },
    onLimit: () => send({ type: "CAPTURE_LIMIT" }),
    onInterrupted: () => send({ type: "INTERRUPT" }),
  });
  const approvedFor = (context: ComposerContext) => {
    if (context.songPlan.kind !== "ready" || !context.selection)
      return undefined;
    const selected = context.songPlan.selection;
    return selected.songPostId === context.selection.songPostId &&
      selected.clipStartSamples === context.selection.bounds.startMs * 48 &&
      selected.clipDurationSamples ===
        (context.selection.bounds.endMs - context.selection.bounds.startMs) *
          48 &&
      selected.clipDurationSamples >= 3 * 48000 &&
      selected.clipDurationSamples <= 15 * 48000
      ? selected
      : undefined;
  };
  const clipProblemFor = (context: ComposerContext) => {
    const fit = fitClipToExcerpt(
      context.clipDurationMs,
      context.selection?.bounds,
    );
    return fit.kind === "too_short" || fit.kind === "too_long"
      ? clipFitMessage(fit)
      : undefined;
  };
  const mismatchFor = (context: ComposerContext) =>
    Boolean(
      context.takeSoundtrack &&
        context.selection &&
        (context.takeSoundtrack.songPostId !== context.selection.songPostId ||
          context.takeSoundtrack.bounds.startMs !==
            context.selection.bounds.startMs ||
          context.selection.bounds.endMs > context.takeSoundtrack.bounds.endMs),
    );
  const keepPreview = () =>
    !disposed &&
    previewEligibility === true &&
    document.visibilityState !== "hidden";
  const leaveAfterUpload = () =>
    mediaHeldByHost(controller.current) && !controller.current?.status?.steps?.length;
  const operations: ComposerOperations = {
    async restore(signal) {
      try {
        await controller.openNew();
      } catch (error) {
        if (error instanceof UnreadableCopy)
          return { record: null, released: false, resume: false, unreadable: true };
        if (!controller.current) throw error;
      }
      const record = controller.current;
      if (!signal.aborted && record) showFile(record.file);
      // Reconciliation retains the same identity; restoring never creates a
      // new attempt.
      return { record, released: false, resume: false };
    },
    checkPlayback: async (selection, signal) => {
      if (mobile) await media.checkPlayback(selection, signal);
    },
    inspectFile: async (file, signal) => {
      setFileRefusal("");
      // Only offer recording where it works: a phone whose browser can record.
      const take = await media
        .inspectFile(file, signal, mobile && !recordingUnavailable)
        .catch((error: unknown) => {
          if (!signal.aborted && error instanceof VideoCaptureError)
            setFileRefusal(error.message);
          throw error;
        });
      if (!signal.aborted) showFile(take.file);
      return take;
    },
    prepareGuide: (selection, signal) => media.prepareGuide(selection, signal),
    startCapture: (prepared, signal) => media.startCapture(prepared, signal),
    startGuide: (started, signal) => media.startGuide(started, signal),
    finishCapture: async (context, signal) => {
      const take = await media.finishCapture(context, signal);
      if (!signal.aborted) showFile(take.file);
      return take;
    },
    cancelCapture: () => media.cancelCapture(),
    async publish(context, signal) {
      const abort = () => controller.pause();
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        if (!controller.current) {
          const selection = approvedFor(context);
          if (
            !context.file ||
            !selection ||
            mismatchFor(context) ||
            clipProblemFor(context) ||
            context.takeAlignment === "unaligned"
          )
            throw new ShownError(videoPostText("otherPart"));
          const resolved = await owner.ports.resolveSong(selection, signal);
          if (
            resolved.version !== "pirate.video-song-resolution/1" ||
            resolved.sourcePostId !== selection.songPostId ||
            resolved.audioRevision !== selection.audioRevision ||
            resolved.song.communityId !== owner.communityId
          )
            throw new ShownError(
              videoPostText("songChangedChoose"),
            );
          await controller.begin({
            file: context.file,
            rating: context.rating,
            song: resolved.song,
            startSample: selection.clipStartSamples,
            durationSamples: selection.clipDurationSamples,
            // The review step publication action is the separate explicit
            // public-post consent. Selection, capture and inspection never consent.
            publicConsent: true,
            danceIntent: props.danceIntent,
          });
        }
        signal.throwIfAborted();
        if (stopping()) return { posted: false };
        await controller.submit();
        // Older hosts stop at upload. Keep a detailed receipt open for polling.
        return { posted: !controller.current || leaveAfterUpload() };
      } catch (error) {
        // Stop aborts the PUT and reconciles the durable copy separately.
        if (stopping()) return { posted: false };
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
    dropUnreadable: () => controller.dropUnreadable(),
    async startOver() {
      await controller.startOver();
      if (controller.current) throw new ShownError(videoPostText("uploaded"));
    },
    async parkHeld() {
      try {
        await controller.parkHeld();
      } catch (error) {
        if (error instanceof ShownError) throw error;
        throw new ShownError(videoPostText("tryAgain"));
      }
      if (controller.current) throw new ShownError(videoPostText("cannotParkHeld"));
    },
    recheckHeld: () => controller.recheckHeld(),
    async refresh() {
      await controller.refresh();
      return leaveAfterUpload();
    },
    canCapture: (context) =>
      Boolean(props.accountId && props.communityId && approvedFor(context)),
    canPublish: (context) =>
      Boolean(controller.current) ||
      Boolean(
        context.file &&
          approvedFor(context) &&
          !clipProblemFor(context) &&
          !mismatchFor(context) &&
          context.takeAlignment !== "unaligned",
      ),
    shouldRefresh: (context) =>
      Boolean(
        !stopping() && !context.record?.authenticationHold && !context.record?.missing &&
          (context.record?.pending ||
            context.record?.status?.state === "receiving" ||
            (mediaHeldByHost(context.record) && context.record?.status?.state !== "ready")),
      ),
    onPosted: exit,
    onExit: exit,
    onReset: () => {
      clearPreviewUrls();
      media.closePreview();
    },
    syncPreview: () => {
      if (mobile && previewEligibility)
        media.ensurePreview(keepPreview);
      else media.closePreview();
    },
    closePreview: () => media.closePreview(),
    discardPrepared: () => media.discardPrepared(),
  };
  const actor = createActor(
    createVideoComposerMachine(
      operations,
      isServer || document.visibilityState !== "hidden",
    ),
  );
  const { snapshot, send } = useOwnedActor(actor);
  createEffect(
    () => [props.accountId, props.communityId] as const,
    (identity) => {
      if (
        identity[0] !== owner.accountId ||
        identity[1] !== owner.communityId
      ) {
        lifetime.dispose();
        controller.dispose();
        media.dispose();
        clearPreviewUrls();
      }
    },
  );
  const model = () => snapshot().context;
  const inCapture = (phase: string) =>
    snapshot().matches({ capture: phase as "idle" });
  const record = () => model().record;
  const file = () => model().file;
  const busy = () =>
    stopping() ||
    ["restoring", "checkingPlayback", "submitting", "startingOver", "parkingHeld", "checkingHeld"].some(
      (state) => snapshot().value === state,
    ) ||
    ["preparingGuide", "startingCapture", "startingGuide", "inspecting"].some(
      inCapture,
    );
  const finalizing = () => inCapture("finalizing");
  const selection = () => model().selection;
  const uploading = () =>
    snapshot().matches("submitting") ||
    // A resumed upload reads its status first, which clears pending for a moment.
    // Keep one screen, or a press on Stop can land on a button that is gone.
    (snapshot().matches("restoring") &&
      !record()?.stopped &&
      (record()?.pending === "upload" || record()?.status?.state === "uploading"));
  const stopped = () => Boolean(record()?.stopped) && !busy();
  const failed = () => record()?.status?.state === "failed";
  const completedUpload = () =>
    mediaHeldByHost(record()) && !record()?.authenticationHold;
  const playLive = (element: HTMLVideoElement) => {
    const notify = lifetime.capture();
    const source = element.srcObject;
    const report = (stalled: boolean) => {
      if (notify() && viewfinder === element && element.srcObject === source)
        setViewfinderStalled(stalled);
    };
    void playCameraPreview(element).then(
      () => report(false),
      () => report(true),
    );
  };
  const syncViewfinder = (next: MediaStream | null) => {
    if (disposed || !viewfinder?.isConnected) return;
    const live = next?.getVideoTracks().some((t) => t.readyState === "live");
    const source = live ? next : null;
    if (viewfinder.srcObject === source) return;
    setViewfinderStalled(false);
    viewfinder.srcObject = source;
    if (source) playLive(viewfinder);
  };
  const bindViewfinder = (element: HTMLVideoElement) => {
    viewfinder = element;
    // Solid sets the ref before insertion. Retakes can still see the ended take.
    queueMicrotask(() => {
      if (!disposed && viewfinder === element) syncViewfinder(untrack(stream));
    });
  };
  createEffect(() => stream(), syncViewfinder);
  // Same preview-lifetime interaction as the pinned session controller.
  const previewWanted = () =>
    mobile &&
    (inCapture("idle") ||
      inCapture("preparingGuide") ||
      inCapture("startingCapture")) &&
    operations.canCapture(model()) &&
    model().visible &&
    !record() &&
    !file() &&
    model().issue === null;
  // An idle retry needs a fresh preview after the old stream was stopped.
  // Ignore repeated machine snapshots while waiting for that stream.
  let waitingForPreview = false;
  createEffect(
    () => [previewWanted(), inCapture("idle") && stream() === null] as const,
    ([wanted, idleWithoutStream]) => {
      const waiting = wanted && idleWithoutStream;
      const retry = waiting && !waitingForPreview;
      waitingForPreview = waiting;
      if (wanted === previewEligibility && !retry) return;
      previewEligibility = wanted;
      send({ type: "PREVIEW_CHECK" });
    },
  );
  const visibility = () =>
    send({
      type: "VISIBILITY",
      visible: document.visibilityState !== "hidden",
    });
  if (!isServer) document.addEventListener("visibilitychange", visibility);
  onCleanup(() => {
    disposed = true;
    lifetime.dispose();
    controller.dispose();
    media.dispose();
    clearPreviewUrls();
    if (!isServer) document.removeEventListener("visibilitychange", visibility);
  });
  // The original composition consumes accessors; no replacement UI statechart.
  const unreadable = () =>
    snapshot().matches("unreadable") || snapshot().matches("droppingUnreadable");
  const parkable = () =>
    mediaCanParkHeld(record()) && Boolean(owner.ports.storage.parkHeld);
  return {
    mobile,
    excerptStore,
    songPreflight,
    personasForDestination: () => [],
    chosenCommunityId: () => props.communityId,
    chosenPersonaId: () => props.accountId,
    preview,
    originalPreview,
    stream,
    viewfinderStalled,
    fileRefusal,
    bindViewfinder,
    playLive,
    record,
    file,
    recorded: () => model().takeSoundtrack !== null,
    submittedFromReview: () => model().submittedFromReview,
    busy,
    error: () => model().error,
    parkError: () => model().parkError,
    heldConfirmed: () => model().heldConfirmed,
    progress: () => model().progress,
    captureStatus: () =>
      inCapture("recording") || inCapture("startingGuide")
        ? ("recording" as const)
        : (model().issue ?? ("idle" as const)),
    selection,
    clipDurationMs: () => model().clipDurationMs,
    measuring: () => inCapture("inspecting"),
    finalizing,
    songPlan: () => model().songPlan,
    songSheetOpen: () =>
      snapshot().matches("choosingSong") ||
      snapshot().matches("checkingPlayback"),
    takeAlignment: () => model().takeAlignment,
    confirmingSound: () => model().confirmRequested,
    checkingPlayback: () => snapshot().matches("checkingPlayback"),
    playbackFailed: () => model().playbackFailed,
    panelShown: () => model().issue !== null,
    songActive: () => model().songChoice.kind !== "none",
    // Paper Flows/Posts/Video: Song until one is picked, then Start.
    songSheetTitle: () => (model().songChoice.kind === "none" ? "Song" : "Start"),
    songLabel: () => selection()?.title,
    approvedSelection: () => approvedFor(model()),
    clipProblem: () => clipProblemFor(model()),
    takeMismatch: () => mismatchFor(model()),
    profileReady: () => Boolean(props.accountId && props.communityId),
    interactionBusy: () => busy() || finalizing(),
    editing: () => !record() && !unreadable(),
    reservationExpired: () => record()?.status?.state === "expired",
    needsStartOver: () => mediaNeedsStartOver(record()),
    otherDestination: () => false,
    unreadable,
    droppingUnreadable: () => snapshot().matches("droppingUnreadable"),
    dropUnreadable: () => send({ type: "DROP_UNREADABLE" }),
    reviewVisible: () => file() !== null && !record(),
    uploadUnconfirmed: () => Boolean(record()?.pending || mediaNeedsConfirmation(record())),
    uploading,
    canPostAnother: () => snapshot().matches("retained"),
    canStartOver: () =>
      !busy() && mediaMayStartOver(record()),
    canParkHeld: () => !busy() && parkable(),
    // Keep the actions disabled through the post-abort status read.
    stopUpload: () => {
      if (stopping()) return;
      setStopping(true);
      void controller.stop().catch(() => {}).finally(() => setStopping(false));
    },
    completedUpload,
    /** A stopped or finished upload is a page of its own, with a heading. */
    statusPage: (): "stopped" | "uploaded" | undefined =>
      busy() || record()?.authenticationHold || record()?.pending === "withdraw"
        ? undefined
        : stopped()
          ? "stopped"
          : completedUpload() && !failed() && !record()?.rejection
            ? "uploaded"
            : undefined,
    statusText: () =>
      record()?.authenticationHold
        ? videoPostText("reconnect")
        : parkable()
          ? videoPostText("unconfirmedHeld")
        : mediaNeedsConfirmation(record())
          ? videoPostText("unconfirmed")
        : record()?.pending === "withdraw"
          ? videoPostText("withdrawing")
          : stopped()
            ? videoPostText("stopped")
          : record()?.pending
            ? snapshot().matches("submitting")
              ? videoPostText("uploading")
              : videoPostText("unconfirmed")
            : mediaMaySendAnew(record())
              ? videoPostText("notPosted")
            : ["withdrawn", "revoked", "expired"].includes(
                  record()?.status?.state ?? "",
                )
              ? videoPostText("gone")
              : record()?.rejection?.endsWith("song_revision_changed") && mediaNeedsStartOver(record())
                ? videoPostText("songChangedStartOver")
              : failed() || record()?.rejection
                ? (mediaReason(record()?.rejection ?? record()?.status?.error) ??
                  (mediaNeedsStartOver(record())
                    ? videoPostText("chooseAnother")
                    : videoPostText("tryAgain")))
                : completedUpload()
                  ? videoPostText("uploaded")
                  : busy()
                    ? videoPostText("uploading")
                    : videoPostText("tryAgain"),
    posted: exit,
    /** Takes the chosen file away, and its preview only with it. */
    dropFile: () => {
      send({ type: "BACK_FROM_REVIEW" });
      if (actor.getSnapshot().context.file === null) clearPreviewUrls();
    },
    openSongSheet: () => send({ type: "OPEN_SONG" }),
    confirmSound: () => send({ type: "CONTINUE" }),
    chooseFile: (file?: File) => {
      if (file) send({ type: "FILE", file });
    },
    toggleCapture: () =>
      send({
        type:
          inCapture("recording") || inCapture("startingGuide")
            ? "STOP"
            : "RECORD",
      }),
    flipCamera: () => media.flipPreview(keepPreview),
    publish: () => send({ type: "PUBLISH" }),
    send,
  };
}
export interface VideoComposerSurfaceProps {
  readonly flow: ReturnType<typeof useCommunityVideoFlow>;
  readonly communityId: string;
  readonly songReader: SongSourceReader;
  readonly songPicker: SongPickerSource;
  readonly onExit: () => void;
  readonly personaOptions?: readonly { id: string }[];
  readonly initialSong?: {
    readonly postId: string;
    readonly communityId?: string;
  };
  readonly freshVideo?: {
    readonly song?: {
      readonly postId: string;
      readonly communityId?: string;
    } | null;
  };
  readonly createGuideAudio?: (url: string) => GuideAudio;
}
