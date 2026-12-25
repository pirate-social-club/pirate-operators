// Adopted from pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db. Adapted to show partial line coverage.
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import {
  Button,
  IconArrowCounterClockwise,
  IconMicrophone,
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  Spinner,
  Type,
} from "../design-system.ts";
import { ActivityProgressHeader } from "../ui/activity-progress-header.tsx";
import { ActivityResults } from "./activity-results.tsx";
import { ActivityFooter } from "../ui/activity-footer.tsx";
import { LearningActivityFrame } from "../ui/learning-activity-frame.tsx";
import { ErrorState, type ErrorStateTone } from "../ui/error-state.tsx";
import { karaokeResultsView, type KaraokeResultsSummary } from "./results-model.ts";
import { getLyricDurationMs } from "../../../../packages/karaoke/karaoke-timing.ts";
import { KaraokeLyricStage } from "./lyric-stage.tsx";
import type { KaraokeLineRating, KaraokeStageLine } from "./lyric-stage.tsx";
import { createKaraokePlaybackRenewal, type KaraokePlaybackAccess } from "./playback-renewal.ts";
import { positionPlaybackWhenReady } from "./playback-position.ts";

export interface KaraokeCenteredStatus {
  title: string;
  tone?: ErrorStateTone;
  error?: boolean;
  loading?: boolean;
  icon?: JSX.Element;
}

export interface KaraokeCenteredStatusAction {
  label: string;
  onClick?: () => void;
  armsPlayback?: boolean;
  disabled?: boolean;
  loading?: boolean;
}

export interface KaraokePracticeSurfaceProps {
  title: string;
  artworkSrc?: string;
  instrumentalAudioUrl?: string;
  playbackAccess?: KaraokePlaybackAccess;
  lines: readonly KaraokeStageLine[];
  rewardLabel?: string;
  rewardSlot?: JSX.Element;
  rating?: KaraokeLineRating | null;
  /** Seeds an offline/story render at a known point in the lyric timeline. */
  initialTimeMs?: number;
  /** A take left open: singing goes on where the song now is. */
  openTake?: boolean;
  /** Seeds the progress scale for deterministic story renders without audio. */
  initialDurationMs?: number;
  /** Keeps scoring feedback visible in deterministic story renders. */
  ratingPersistent?: boolean;
  onExit?: () => void;
  onStartSinging?: (songMs: number) => void;
  singingStatus?: "idle" | "requesting-mic" | "connecting" | "reconnecting" | "active" | "finishing" | "ended" | "error";
  onTimeChange?: (songMs: number) => void;
  /** Internal playback lifecycle notifications for scoring; no visible controls. */
  onPlaybackElement?: (element: HTMLAudioElement | null) => void;
  playbackInterrupted?: boolean;
  onResumePlayback?: () => Promise<boolean>;
  onPlay?: (songMs: number) => void;
  onPause?: (songMs: number) => void | Promise<void>;
  onSeek?: (songMs: number) => void;
  onFinish?: (songMs: number) => void;
  /** The server's summary for the finished take; null when none arrived. */
  summary?: KaraokeResultsSummary | null;
  /** Longest run of well-sung lines, from the client's live feedback. */
  bestCombo?: number;
  /** Start-screen feedback; result recovery notices belong to the page overlay. */
  startError?: string;
  /** Said above Start, with the words still on screen. */
  microphoneError?: string;
  /** Route-owned recovery status rendered above the activity actions. */
  statusSlot?: JSX.Element;
  /** The results screen stays up while the next take is requested, so
   * "Sing again" carries the pending state the singing status cannot. */
  restarting?: boolean;
  centeredStatus?: KaraokeCenteredStatus;
  centeredStatusAction?: KaraokeCenteredStatusAction;
}

interface AudioElementRef {
  current?: HTMLAudioElement;
}

export function KaraokePracticeSurface(props: KaraokePracticeSurfaceProps) {
  const audioRef: AudioElementRef = {};
  const [currentTimeMs, setCurrentTimeMs] = createSignal(
    untrack(() => Math.max(0, props.initialTimeMs ?? 0)),
  );
  const [durationMs, setDurationMs] = createSignal(
    untrack(() => props.initialDurationMs ?? getLyricDurationMs(props.lines)),
  );
  const [isPlaying, setIsPlaying] = createSignal(false);
  const [isLoading, setIsLoading] = createSignal(
    untrack(() => Boolean(props.instrumentalAudioUrl)),
  );
  let pendingPlay = false;
  let priming = false;
  let disposed = false;
  let playRequest = 0;
  const [playbackIssue, setPlaybackIssue] = createSignal(false);
  // The system can pause the element (a call, unplugged headphones) while the
  // AudioContext keeps running, so no interruption is reported.
  const [mediaPaused, setMediaPaused] = createSignal(false);
  // Access belongs to this mounted payload; renewal preserves its scored take.
  const initialPlaybackAccess = untrack(() => props.playbackAccess);
  const playbackRenewal = initialPlaybackAccess ? createKaraokePlaybackRenewal({
    access: initialPlaybackAccess,
    audio: () => audioRef.current,
    canResume: () => untrack(() => props.singingStatus === "active" && !props.playbackInterrupted),
    onPause: (songMs) => {
      setIsPlaying(false);
      setCurrentTimeMs(songMs);
      return props.onPause?.(songMs);
    },
    onIssue: setPlaybackIssue,
  }) : undefined;
  const [resuming, setResuming] = createSignal(false);
  let recoveryRequest = 0;
  // Safari lifts the element's autoplay gate only while a tap is active.
  // Play muted and pause synchronously so nothing is heard and time stays put.
  const primePlayback = () => {
    const audio = audioRef.current;
    if (!audio || !audio.paused) return;
    const prevMuted = audio.muted;
    const heldTime = audio.currentTime;
    const reloaded = !playbackRenewal && Boolean(audio.error);
    priming = true;
    if (reloaded) {
      audio.load();
      if (heldTime > 0) positionPlaybackWhenReady(audio, () => heldTime * 1000);
    }
    audio.muted = true;
    let attempt: Promise<void> | undefined;
    try {
      attempt = audio.play();
      audio.pause();
    } catch {
      // Real playback reports any persistent refusal when singing starts.
    } finally {
      audio.muted = prevMuted;
      if (!reloaded && audio.currentTime !== heldTime) audio.currentTime = heldTime;
    }
    void Promise.resolve(attempt).catch(() => {});
  };
  const resumeInterruptedPlayback = () => {
    primePlayback();
    const request = ++recoveryRequest;
    setResuming(true);
    // Invoke synchronously from the click; awaiting first loses user activation.
    const resume = props.onResumePlayback?.() ?? Promise.resolve(false);
    void resume.then((running) => {
      if (disposed || request !== recoveryRequest || props.singingStatus !== "active") return;
      setResuming(false);
      if (running) playBackingTrack();
    }, () => {
      if (!disposed && request === recoveryRequest) setResuming(false);
    });
  };
  const playBackingTrack = () => {
    priming = false;
    if (playbackRenewal) { playbackRenewal.play(); return; }
    const audio = audioRef.current;
    if (!audio) return;
    const request = ++playRequest;
    setPlaybackIssue(false);
    setMediaPaused(false);
    // play() never asks for a failed file again; load() does, from the top.
    if (audio.error) {
      const heldMs = audio.currentTime * 1000;
      audio.load();
      if (heldMs > 0) positionPlaybackWhenReady(audio, () => heldMs);
    }
    void audio.play().catch(() => {
      if (disposed || request !== playRequest || props.singingStatus !== "active") return;
      setIsPlaying(false);
      setPlaybackIssue(true);
      props.onPause?.(currentTimeMs());
    });
  };
  const firstLineStartMs = () => props.lines[0]?.startMs ?? Number.POSITIVE_INFINITY;
  const ended = () => props.singingStatus === "ended";
  const audioPaused = () => props.singingStatus === "active" && Boolean(props.playbackInterrupted || mediaPaused());
  const busy = () => props.singingStatus === "requesting-mic" || props.singingStatus === "connecting" || props.singingStatus === "reconnecting";

  const syncTime = () => {
    const songMs = (playbackRenewal?.positionSeconds() ?? audioRef.current?.currentTime ?? 0) * 1000;
    setCurrentTimeMs(songMs);
    props.onTimeChange?.(songMs);
    return songMs;
  };
  createEffect(
    () => props.instrumentalAudioUrl,
    (instrumentalAudioUrl) => {
      if (!instrumentalAudioUrl) setIsLoading(false);
    },
  );
  createEffect(
    () => props.singingStatus,
    (singingStatus) => {
      if (singingStatus !== "active") {
        recoveryRequest += 1;
        setResuming(false);
        if (singingStatus === "idle" || singingStatus === "finishing" || singingStatus === "ended" || singingStatus === "error") {
          playbackRenewal?.cancel();
          pendingPlay = false;
          playRequest += 1;
          audioRef.current?.pause();
        }
        return;
      }
      if (!pendingPlay) { playbackRenewal?.resume(); return; }
      pendingPlay = false;
      const audio = audioRef.current;
      if (audio && !untrack(isPlaying)) playBackingTrack();
    },
  );
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  createEffect(() => props.singingStatus, (status) => {
    clearInterval(clockTimer);
    clockTimer = status === "active" ? setInterval(syncTime, 50) : undefined;
  });
  createEffect(() => props.playbackInterrupted, (interrupted) => {
    if (!interrupted) return;
    playbackRenewal?.interrupt();
    playRequest += 1;
    setPlaybackIssue(false);
    setIsPlaying(false);
  });
  onCleanup(() => { clearInterval(clockTimer); playbackRenewal?.dispose(); props.onPlaybackElement?.(null); disposed = true; playRequest += 1; audioRef.current?.pause(); });

  const centeredStatus = createMemo((): KaraokeCenteredStatus | undefined => {
    if (ended()) return undefined;
    if (props.centeredStatus) return props.centeredStatus;
    if (audioPaused())
      return {
        title: "Playback stopped",
        tone: "resumable",
        error: false,
      };
    if (playbackIssue() && !props.playbackInterrupted && props.singingStatus === "active")
      return { title: "Couldn’t play audio", tone: "failed", error: true };
    if (
      props.startError &&
      (props.singingStatus === undefined || props.singingStatus === "idle" || props.singingStatus === "error")
    )
      return { title: props.startError, tone: "retryable", error: true };
    return undefined;
  });
  const footerKind = createMemo(() => props.centeredStatus
    ? props.centeredStatusAction ? "status" : undefined
    : audioPaused()
      ? "interrupted"
      : playbackIssue() && !props.playbackInterrupted && props.singingStatus === "active"
        ? "issue"
        : props.onStartSinging && props.singingStatus !== "active"
          ? "start"
          : undefined);
  const startAction = () => {
    pendingPlay = true;
    if (!ended()) {
      primePlayback();
      props.onStartSinging?.(currentTimeMs());
      return;
    }
    // A finished take leaves the track at its end; another take starts from the top.
    if (audioRef.current) audioRef.current.currentTime = 0;
    setCurrentTimeMs(0);
    primePlayback();
    props.onStartSinging?.(0);
  };
  const startLabel = () => ended() ? "Sing again" : props.startError && !busy() ? "Try again" : props.openTake ? "Resume" : "Start";
  const resultsFooter = () => Boolean(ended() && props.onExit);
  // Paper Flows/Karaoke/Practice: closing while singing asks first; before Start
  // and after the song it leaves at once.
  const singing = () => props.singingStatus === "active" || props.singingStatus === "reconnecting";
  const [askingToStop, setAskingToStop] = createSignal(false);
  // The end of a take answers the question, so the next take starts without it.
  createEffect(singing, (still) => {
    if (!still) setAskingToStop(false);
  });
  const exit = () => (singing() ? setAskingToStop(true) : props.onExit?.());
  const showHeader = createMemo(() => !ended());
  const [failedArtworkSrc, setFailedArtworkSrc] = createSignal<string>();
  const artworkSrc = () => props.artworkSrc && props.artworkSrc !== failedArtworkSrc() ? props.artworkSrc : undefined;
  const primaryFooterAction = () => {
    const kind = footerKind();
    if (kind === "status") {
      const action = props.centeredStatusAction;
      if (action?.armsPlayback) return startAction();
      return action?.onClick?.();
    }
    if (kind === "interrupted") return props.playbackInterrupted ? resumeInterruptedPlayback() : playBackingTrack();
    if (kind === "issue") {
      // Resume the sound engine synchronously inside the tap before retrying audio.
      void Promise.resolve(props.onResumePlayback?.()).catch(() => {});
      return playBackingTrack();
    }
    if (resultsFooter()) return props.onExit?.();
    startAction();
  };

  return (
    <LearningActivityFrame
      as="main"
      ariaLabel={props.title}
      background={ended() ? undefined : artworkSrc() ? (
        <>
          <img alt="" aria-hidden="true" class="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-20 blur-2xl" onError={() => setFailedArtworkSrc(props.artworkSrc)} src={artworkSrc()} />
          <div aria-hidden="true" class="absolute inset-0 bg-gradient-to-b from-background/50 via-background/70 to-background" />
        </>
      ) : (
        <div aria-hidden="true" class="absolute inset-0 bg-gradient-to-b from-[color-mix(in_oklab,var(--primary)_8%,var(--card))] to-background" data-karaoke-backdrop />
      )}
      contentLabel={ended() ? "Results" : undefined}
      footer={footerKind() || props.statusSlot ? (
        <ActivityFooter
          onPrimaryAction={primaryFooterAction}
          onSecondaryAction={startAction}
          primaryDisabled={footerKind() === "status"
            ? props.centeredStatusAction?.disabled
            : footerKind() === "interrupted"
              ? resuming()
              : !resultsFooter() && (busy() || Boolean(props.restarting))}
          primaryIcon={footerKind() === "start" && !resultsFooter() && !props.startError ? <IconMicrophone class="size-5" /> : undefined}
          primaryLabel={footerKind() ? (footerKind() === "status"
            ? props.centeredStatusAction?.label
            : footerKind() === "interrupted"
              ? "Resume"
              : footerKind() === "issue"
                ? "Try again"
                : resultsFooter()
                  ? "Continue"
                  : startLabel()) : undefined}
          primaryLoading={footerKind() === "status"
            ? props.centeredStatusAction?.loading
            : footerKind() === "interrupted"
              ? resuming()
              : !resultsFooter() && (busy() || Boolean(props.restarting))}
          primaryVariant="default"
          results={footerKind() === "start" && resultsFooter()}
          secondaryDisabled={resultsFooter() && (busy() || Boolean(props.restarting))}
          secondaryIcon={resultsFooter() ? <IconArrowCounterClockwise class="size-5" /> : undefined}
          secondaryLabel={footerKind() === "start" && resultsFooter() ? "Sing again" : undefined}
          secondaryLoading={resultsFooter() && (busy() || Boolean(props.restarting))}
          topSlot={props.statusSlot ?? (footerKind() === "start" && !ended() && !busy() && props.microphoneError ? (
            <p role="alert" class="rounded-lg bg-card p-4 text-center">{props.microphoneError}</p>
          ) : undefined)}
        />
      ) : undefined}
      header={showHeader() ? (
        <ActivityProgressHeader
          exitIcon="close"
          exitLabel="Exit karaoke"
          onExit={props.onExit ? exit : undefined}
          progressMax={durationMs()}
          progressValue={currentTimeMs()}
          rewardLabel={props.rewardLabel}
        />
      ) : undefined}
    >
      {/* A finished take needs no exit arrow or progress bar; Continue leaves. */}
      <h1 class="sr-only">{props.title}</h1>
      <div class="relative z-10 flex min-h-full w-full min-w-0 flex-1 flex-col">
        <Show when={ended()}>
          {(_) => {
            const view = () => karaokeResultsView(props.summary ?? null, props.bestCombo ?? 0);
            return (
              <div class="flex min-h-full flex-1 flex-col">
                <ActivityResults
                  heading={view().heading}
                  note={view().note}
                  scoreDetail={view().scoreDetail}
                  scoreLabel="Score"
                  scorePercent={view().scorePercent}
                  stats={view().stats}
                />
                <div class="mx-auto w-full max-w-md px-4 pb-6 empty:hidden">{props.rewardSlot}</div>
              </div>
            );
          }}
        </Show>
        <Show when={!ended() && (!isLoading() || Boolean(centeredStatus()))} fallback={<Show when={!ended()}><div class="grid flex-1 place-items-center"><Spinner class="size-14" /></div></Show>}>
          <Show
            when={centeredStatus()}
            fallback={
              <Show when={props.lines.length > 0}>
                <div class="min-h-0 flex-1">
                  <KaraokeLyricStage
                    currentTimeMs={currentTimeMs()}
                    lines={props.lines}
                    primed={!isPlaying() && currentTimeMs() <= firstLineStartMs()}
                    rating={props.rating}
                    ratingPersistent={props.ratingPersistent}
                  />
                </div>
              </Show>
            }
          >
            {(status) => (
              <div class="flex min-h-full flex-1 items-center justify-center px-4 py-8">
                <Show
                  when={status().loading}
                  fallback={
                    <ErrorState
                      page
                      error={status().error}
                      headingLevel="h2"
                      icon={status().icon}
                      title={status().title}
                      tone={status().tone}
                    />
                  }
                >
                  <div role="status">
                    <Spinner class="size-14" decorative />
                    <h2 class="sr-only">{status().title}</h2>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </div>
      <audio
        ref={(element) => { audioRef.current = element; props.onPlaybackElement?.(element); }}
        crossorigin="anonymous"
        preload="auto"
        src={props.instrumentalAudioUrl}
        onLoadedMetadata={() => playbackRenewal?.metadata()}
        onCanPlay={() => setIsLoading(false)}
        onDurationChange={(event) => {
          const nextDurationMs = event.currentTarget.duration * 1000;
          if (Number.isFinite(nextDurationMs) && nextDurationMs > 0) {
            setDurationMs(Math.round(nextDurationMs));
          }
        }}
        onEnded={() => { setIsPlaying(false); props.onFinish?.(syncTime()); }}
        onError={() => {
          setIsLoading(false);
          if (playbackRenewal) { playbackRenewal.error(); return; }
          // While scoring reconnects the song plays on, so it can fail then too.
          if (props.singingStatus !== "active" && props.singingStatus !== "reconnecting") return;
          playRequest += 1;
          setIsPlaying(false);
          setMediaPaused(false);
          setPlaybackIssue(true);
          props.onPause?.(currentTimeMs());
        }}
        onPause={(event) => {
          if (priming) { priming = false; return; }
          if (!event.currentTarget.paused && !event.currentTarget.ended && !event.currentTarget.error) return;
          setIsPlaying(false);
          // The track's end and a failed file also fire pause, and access renewal
          // owns its pauses.
          setMediaPaused(!playbackRenewal && !playbackIssue() && !event.currentTarget.ended && !event.currentTarget.error);
          props.onPause?.(syncTime());
        }}
        onPlay={(event) => {
          if (priming || event.currentTarget.paused) return;
          setIsPlaying(true); setMediaPaused(false);
        }}
        onPlaying={() => {
          if (priming) return;
          if (playbackRenewal && !playbackRenewal.playing()) return;
          setIsPlaying(true); props.onPlay?.(syncTime());
        }}
        onWaiting={() => { if (!priming) props.onPause?.(syncTime()); }}
        onStalled={(event) => {
          if (priming) return;
          const songMs = syncTime();
          // A stalled download can leave enough buffered audio to keep playing.
          if (event.currentTarget.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) props.onPause?.(songMs);
        }}
        onTimeUpdate={() => { if (!priming) syncTime(); }}
      />
      {/* The song plays on behind the question, and its end answers it. */}
      <Modal open={askingToStop() && singing()} onOpenChange={setAskingToStop}>
        <ModalContent class="flex flex-col gap-4 md:max-w-sm" hideCloseButton mobileSide="bottom">
          <div aria-hidden="true" class="mx-auto h-1 w-12 shrink-0 rounded-full bg-muted md:hidden" />
          <ModalHeader class="pe-0 text-center">
            <ModalTitle>Stop singing?</ModalTitle>
          </ModalHeader>
          {/* Cancel comes first, so opening this never puts focus on Stop. */}
          <div class="flex flex-col-reverse gap-3">
            <Button class="w-full" size="lg" variant="outline" onClick={() => setAskingToStop(false)}>
              Cancel
            </Button>
            <Button
              class="w-full"
              size="lg"
              variant="destructive"
              onClick={() => {
                setAskingToStop(false);
                props.onExit?.();
              }}
            >
              Stop
            </Button>
          </div>
        </ModalContent>
      </Modal>
    </LearningActivityFrame>
  );
}
