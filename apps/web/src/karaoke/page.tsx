// Independently owned Karaoke route: c7cb87835a1858a1955c820b03d566365e6d42db
// karaoke-route-view/scoring hook choreography over the existing decentralized
// capture controller, operator ticket transport and actual MOSS wallet.
// Preserves the owned LiveKaraoke adapter from base af714492; no central API,
// session/persona preparation or localStorage is imported.
// Live transport adapter for the centralized Karaoke presentation. Internal
// accounting uses one automatic terminal publication per take, permitted by
// standing enrollment or, in a V4 community, by the learner's sign-in alone.
// A reload resumes an open take or shows its canonical completion screen.
import { memberFetch, publicService } from "../live/member-service.ts";
import { readTrack } from "../media/track-read.ts";
import { songGoneWords, songIsGone } from "../study/closed-lesson.ts";
import { memberTake } from "./member-take.ts";
import { createStreakStep, type StudyCompletionCapability } from "../study/completion-flow.tsx";
import { StudyingSurface } from "../study/presentation/studying-surface.tsx";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import {
  karaokeStageLinesOf,
  type KaraokeTimedLine,
} from "../../../../packages/karaoke/manifest-lines.ts";
import { KaraokePracticeSurface } from "./practice-surface.tsx";
import type {
  KaraokeOperatorResult,
  KaraokeLineFeedback as LineFeedback,
} from "../api-contract.ts";
import { useKaraokeCapture } from "./use-karaoke-capture.ts";
import { hasBrowserMicCapture } from "./mic-capture-browser.ts";
import { ActivityStatusShell } from "../ui/activity-status-shell.tsx";
import { deriveKaraokeFeedback } from "./scoring-feedback.ts";
import { ScoringResponseWatch } from "./scoring-response-watch.ts";
import { positionPlaybackWhenReady } from "./playback-position.ts";
import {
  createOperatorKaraokePort,
  KARAOKE_START_UNKNOWN_MESSAGE,
  type OperatorKaraokePort,
  type KaraokeAttemptView,
  type KaraokeRecord,
} from "./operator-karaoke-adapter.ts";
import {
  isLearningAuthorityLoss,
  learningAuthorityMessage,
} from "./operator-learning-http.ts";
import { KaraokeCompletionStatus } from "./completion-status.tsx";
import { karaokeResultsCatalog } from "./results-locale.ts";
import { karaokeResultsSummary } from "./results-model.ts";
import {
  karaokeHistoryTicket,
  type KaraokeHistoryTicket,
} from "./saved-history.ts";

import type {
  KaraokeConsentRequest,
  KaraokeWallet,
} from "../live/learning-consent.ts";
import { enrollmentDisclosure } from "../live/learning-consent.ts";
import { readableError, ShownError } from "../ui/readable-error.ts";
import { CHAIN_WAIT_MS, chainWaitWords, waitsForChain } from "../live/chain-wait.ts";
import {
  createPreparePoller,
  isKaraokeComingTomorrow,
  isKaraokeUnavailable,
  isTransientPrepareError,
  songPrepareWords,
  waitsForKaraokeSong,
} from "../live/song-prepare-wait.ts";
import { liveStatusLocale, wordsAttrs } from "../live-status-locale.ts";
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted, recheckIfForbidden } from "../live/account-restricted.ts";
export type {
  KaraokeConsentRequest,
  KaraokeWallet,
} from "../live/learning-consent.ts";
export interface LearningActions {
  download: () => Promise<void>;
}
interface TimedSong {
  lines: KaraokeTimedLine[];
  segments: { segmentId: string; startMs: number; endMs: number }[];
}
interface OpenTake {
  ticketId: string;
  socketUrl: string;
  proof: string;
}
type Record_ = KaraokeRecord;
interface Finished {
  ticketId: string;
  result: KaraokeOperatorResult;
  record: Record_;
}
type AttemptView = KaraokeAttemptView;

/** The operator opens a line's purchase 15 s before it starts; buy inside that. */
export const PURCHASE_LEAD_MS = 12000;
/** A short, bounded wait for a just-made sign-in to be recorded. */
const AUTHORIZATION_RETRIES = 5,
  AUTHORIZATION_RETRY_MS = 2000;
const DAY_LIMIT_NOTICE = "Practice is used up today. Try again tomorrow.";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface KaraokePageProps {
  communityId?: string;
  onHistoryTicket?: (ticket: KaraokeHistoryTicket | null) => void;
  account: string | null;
  /** The visitor was signed in a moment ago. */
  sessionEnded?: boolean;
  onConnect?: () => void;
  rewardSlot?: JSX.Element;
  port?: OperatorKaraokePort;
  createCapture?: typeof useKaraokeCapture;
  postId: string;
  title: string;
  artworkSrc?: string;
  csrf: string;
  wallet?: KaraokeWallet;
  serviceMode?: "internal";
  /** V4: signing in is the publication permission; no enrollment step. */
  signInPermission?: boolean;
  /** Web2 private Karaoke uses the community session to authorize tickets. */
  privateKaraoke?: boolean;
  /** Whether a finished take earned today's day. Without it no streak follows. */
  completionCapability?: StudyCompletionCapability;
  onExit: () => void;
  onLearningActions?: (actions: LearningActions | null) => void;
}
export function KaraokePage(props: KaraokePageProps) {
  return (
    <Show
      when={
        props.account
          ? `${props.account}\u0000${props.postId}\u0000${props.csrf}`
          : null
      }
      keyed
      fallback={
        <ActivityStatusShell
          title={props.sessionEnded ? "You were signed out" : "Sign in to sing"}
          exitIcon="close"
          exitLabel="Back"
          onExit={props.onExit}
          asMain
          mainLabel={`Karaoke: ${props.title}`}
          primaryAction={
            props.onConnect ? { label: "Sign in", onClick: props.onConnect } : undefined
          }
        />
      }
    >
      {(_identity: string) => (
        <OwnedKaraokePage {...props} account={props.account!} />
      )}
    </Show>
  );
}
function OwnedKaraokePage(props: KaraokePageProps & { account: string }) {
  const learningActions = untrack(() => props.onLearningActions);
  // Capture the keyed route identity once. Late work compares it with live props.
  const owner = untrack(() => ({
    account: props.account,
    postId: props.postId,
    csrf: props.csrf,
  }));
  const port =
    untrack(() => props.port) ??
    createOperatorKaraokePort({
      postId: owner.postId,
      account: owner.account,
      csrf: () => owner.csrf,
      onAuthorityLoss: loseAuthority,
    });
  const request = async <T,>(path: string, body?: unknown) => {
    if (!isCurrentOwner()) throw new Error("Karaoke was closed.");
    try {
      const value = await port.request<T>(path, body);
      if (!isCurrentOwner()) throw new Error("Karaoke was closed.");
      return value;
    } catch (error) {
      if (isLearningAuthorityLoss(error)) loseAuthority(error);
      throw error;
    }
  };
  const get = <T,>(path: string) => request<T>(path);
  const post = <T,>(path: string, body: unknown, _csrf?: string) =>
    request<T>(path, body);
  const [authRequired, setAuthRequired] = createSignal(false);
  const [authMessage, setAuthMessage] = createSignal(
    "You were signed out. Sign in again.",
  );
  const [song, setSong] = createSignal<TimedSong | null>(null),
    [loaded, setLoaded] = createSignal(false),
    [take, setTake] = createSignal<OpenTake | null>(null),
    [finished, setFinished] = createSignal<Finished | null>(null),
    [notice, setNotice] = createSignal<string | null>(null),
    [startError, setStartError] = createSignal<string | null>(null),
    // The microphone was refused before a note was sung: the words stay.
    [microphoneError, setMicrophoneError] = createSignal<string | null>(null),
    [resultPhase, setResultPhase] = createSignal<"checking" | "unavailable" | null>(null),
    [resultError, setResultError] = createSignal<string | null>(null),
    [startPhase, setStartPhase] = createSignal<"idle" | "checking" | "unknown">("idle"),
    [restoredRatingKey, setRestoredRatingKey] = createSignal<string | null>(
      null,
    ),
    [feedback, setFeedback] = createSignal<{
      lineScores: readonly LineFeedback[];
      latestLineId: string | null;
    } | null>(null),
    [starting, setStarting] = createSignal(false),
    /** The reopened take that Resume was pressed for. */
    [resumedTake, setResumedTake] = createSignal<string | null>(null),
    [retrying, setRetrying] = createSignal(false),
    [playingOutro, setPlayingOutro] = createSignal(false),
    [resume, setResume] = createSignal<{
      elapsedMs: number;
      at: number;
    } | null>(null);
  // A prop expression is re-read on every clock tick; mapping the song there
  // rebuilt every word span twenty times a second. Map it once per song.
  const stageLines = createMemo(() => karaokeStageLinesOf(song()?.lines ?? []));
  const bought = new Set<string>();
  let sung = false;
  let attemptStart: unknown = null,
    playback: HTMLAudioElement | null = null,
    buying = false,
    songMs = 0,
    disposed = false;
  const scoringResponses = new ScoringResponseWatch();
  let scoringRecoveryUsed = false;
  let finishing: Promise<void> | undefined;
  let cancelPlaybackPosition: (() => void) | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let container: HTMLDivElement | undefined;
  let wasWaiting = false;
  let focusOnReady = false;
  let portRetired = false;
  const [chainWaits, setChainWaits] = createSignal(false);
  const [waitState, setWaitState] = createSignal<
    "preparing" | "slow" | "tomorrow" | "unavailable" | null
  >(null);
  const [readyAnnouncement, setReadyAnnouncement] = createSignal("");
  const preparePoller = createPreparePoller({
    onRetry: () => {
      if (isCurrentOwner()) void loadSong(true);
    },
    onTimeout: () => {
      if (!isCurrentOwner()) return;
      setWaitState("slow");
      setLoaded(true);
    },
  });
  let backing: string | undefined;
  const media = new AbortController();
  function retirePort() {
    media.abort();
    if (backing) URL.revokeObjectURL(backing);
    backing = undefined;
    if (portRetired) return;
    portRetired = true;
    port.dispose();
  }
  onCleanup(() => {
    disposed = true;
    clearTimeout(reloadTimer);
    preparePoller.dispose();
    retirePort();
    cancelPlaybackPosition?.();
    learningActions?.(null);
  });
  const isCurrentOwner = () =>
    !disposed &&
    props.account === owner.account &&
    props.postId === owner.postId &&
    props.csrf === owner.csrf;
  function loseAuthority(error: unknown) {
    if (!isCurrentOwner()) return;
    // Abort queued dispatch immediately. Port disposal preserves the original
    // unknown-start evidence; it does not prove that any earlier POST refused.
    disposed = true;
    clearTimeout(reloadTimer);
    preparePoller.dispose();
    retirePort();
    setAuthMessage(learningAuthorityMessage(error));
    setAuthRequired(true);
    cancelPlaybackPosition?.();
    scoringResponses.reset();
    setPlayingOutro(false);
    setStarting(false);
    setStartError(null);
    capture.controls.abort("karaoke_authority_lost");
    playback?.pause();
    setTake(null);
    setFinished(null);
    setFeedback(null);
    setResume(null);
    learningActions?.(null);
    props.onHistoryTicket?.(null);
    recheckIfForbidden(error);
  }
  const validateEnrollment = (request: KaraokeConsentRequest) => {
    // The disclosure bound by the signature must be the expected one.
    enrollmentDisclosure(request);
    const activities = String(request.message.activities);
    if (
      !["1", "2", "3"].includes(activities) ||
      (activities !== "1" && request.target?.version !== 3)
    )
      throw new ShownError(
        "This changed. Reload to continue.",
      );
  };

  const attemptView = async (opening?: boolean): Promise<AttemptView> => {
    if (!isCurrentOwner()) throw new Error("Karaoke was closed.");
    try {
      const value = await port.attempt(opening);
      if (!isCurrentOwner()) throw new Error("Karaoke was closed.");
      return value;
    } catch (error) {
      if (isLearningAuthorityLoss(error)) loseAuthority(error);
      throw error;
    }
  };
  const takeNotSavedMessage = () =>
    karaokeResultsCatalog(liveStatusLocale()).takeNotSaved;
  const unsupportedBrowserMessage = () =>
    karaokeResultsCatalog(liveStatusLocale()).unsupportedBrowser;
  const calmNotice = () =>
    notice() === DAY_LIMIT_NOTICE || notice() === unsupportedBrowserMessage();
  function returnToStart(message?: string) {
    if (!isCurrentOwner()) return;
    finishing = undefined;
    songMs = 0;
    if (playback) playback.currentTime = 0;
    setPlayingOutro(false);
    setStartPhase("idle");
    setStarting(false);
    setTake(null);
    setFinished(null);
    setFeedback(null);
    setResume(null);
    setNotice(null);
    setResultError(null);
    setResultPhase(null);
    setStartError(message ?? null);
  }
  async function recoverUnknownStart() {
    if (!isCurrentOwner()) return;
    setStartPhase("checking");
    setNotice(null);
    setStartError(null);
    const deadline = performance.now() + 10_000;
    let last: AttemptView | "error" = "error";
    while (isCurrentOwner() && performance.now() < deadline) {
      try {
        const value = await attemptView();
        if (!isCurrentOwner()) return;
        last = value;
        if (value.state === "open" || value.state === "finished") {
          apply(value);
          setStartPhase("idle");
          setNotice(null);
          return;
        }
      } catch {
        if (!isCurrentOwner()) return;
        last = "error";
      }
      await sleep(250);
    }
    if (!isCurrentOwner()) return;
    if (last !== "error" && last.state === "none") {
      returnToStart("That didn’t work. Try again.");
      return;
    }
    setStartPhase("unknown");
  }
  const retainHistoryDownload = (
    result: Extract<AttemptView, { state: "finished" }>["result"]["body"],
  ) => {
    if (!isCurrentOwner()) return;
    const metadata = karaokeHistoryTicket(result, {
      communityId: props.communityId ?? "",
      postId: owner.postId,
      wallet: owner.account,
    });
    if (metadata) props.onHistoryTicket?.(metadata);
    learningActions?.({ download: () => downloadHistory(result.ticketId) });
  };
  function apply(view: AttemptView, at = performance.now()) {
    if (!isCurrentOwner()) return;
    if (view.state === "open") {
      setResultError(null);
      setTake({
        ticketId: view.ticket.body.ticketId,
        socketUrl: view.socketUrl,
        proof: view.proof,
      });
      // Line purchases run on the operator's clock, so a resumed take picks
      // up where the song now is, measured on the server.
      if (view.elapsedMs !== null)
        setResume({ elapsedMs: view.elapsedMs, at });
    } else if (view.state === "finished") {
      setResultError(null);
      setResultPhase(null);
      setNotice(null);
      setResume(null);
      setStarting(false);
      setTake(null);
      setFinished({
        ticketId: view.result.body.ticketId,
        result: {
          ...view.result.body,
          presentation:
            view.result.body.presentation ?? view.result.presentation,
        },
        record: view.record,
      });
      retainHistoryDownload(view.result.body);
    }
  }
  createEffect(
    () => Boolean(song()),
    (ready) => {
      if (!ready || !focusOnReady) return;
      focusOnReady = false;
      queueMicrotask(() => {
        if (!isCurrentOwner() || !song()) return;
        container?.querySelector<HTMLElement>("main")?.focus();
      });
    },
  );
  let loads = 0;
  async function loadSong(quiet = false) {
    if (!isCurrentOwner()) return;
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
    const mine = ++loads;
    setChainWaits(false);
    if (!quiet) {
      preparePoller.reset();
      setWaitState(null);
      setLoaded(false);
    } else {
      preparePoller.cancel();
    }
    setNotice(null);
    setStartError(null);
    setResultError(null);
    setResultPhase(null);
    setStartPhase("idle");
    try {
      // Check the song's readiness first, then ask for an existing attempt only
      // once the song is ready so waiting members never hit /api/karaoke/attempt.
      const loaded = await port.song();
      if (!isCurrentOwner() || mine !== loads) return;
      if (!loaded.lines.length)
        throw new ShownError("This song does not have scorable lyrics yet.");
      if (publicService) {
        const file = await readTrack("instrumental", media.signal, (signal) =>
          memberFetch("/api/karaoke/posts/" + owner.postId + "/instrumental", {
            signal, headers: { "x-csrf-token": owner.csrf },
          }),
        );
        if (!isCurrentOwner() || mine !== loads) return;
        if (backing) URL.revokeObjectURL(backing);
        backing = URL.createObjectURL(file);
      }
      let previous: AttemptView = { state: "none" };
      let at = performance.now();
      try {
        previous = await attemptView(true);
        at = performance.now();
      } catch (error) {
        if (isLearningAuthorityLoss(error)) {
          preparePoller.cancel();
          setWaitState(null);
          loseAuthority(error);
          return;
        }
        if (!isCurrentOwner() || mine !== loads) return;
        // A late refusal of /api/karaoke/attempt never hides a ready song.
      }
      if (!isCurrentOwner() || mine !== loads) return;
      preparePoller.reset();
      setWaitState(null);
      if (wasWaiting) {
        wasWaiting = false;
        focusOnReady = true;
        setReadyAnnouncement(songPrepareWords().karaokeReady);
      }
      setSong(loaded);
      // A new visit offers a new take. Keep the retained history downloadable;
      // only an open take resumes here. Current-run completion still uses apply.
      if (previous.state === "finished")
        retainHistoryDownload(previous.result.body);
      else apply(previous, at);
    } catch (error) {
      if (!isCurrentOwner() || mine !== loads) return;
      if (isLearningAuthorityLoss(error)) {
        preparePoller.cancel();
        setWaitState(null);
        loseAuthority(error);
        return;
      }
      if (
        waitsForKaraokeSong(error) ||
        (quiet && wasWaiting && isTransientPrepareError(error))
      ) {
        wasWaiting = true;
        setWaitState("preparing");
        setSong(null);
        preparePoller.schedule();
      } else if (isKaraokeComingTomorrow(error)) {
        preparePoller.reset();
        wasWaiting = false;
        setWaitState("tomorrow");
        setSong(null);
      } else if (isKaraokeUnavailable(error)) {
        preparePoller.reset();
        wasWaiting = false;
        setWaitState("unavailable");
        setSong(null);
      } else {
        preparePoller.reset();
        wasWaiting = false;
        setWaitState(null);
        setNotice(songIsGone(error) ? songGoneWords().title : readableError(error, "Couldn’t load Karaoke."));
        setSong(null);
        if (waitsForChain(error)) {
          setChainWaits(true);
          reloadTimer = setTimeout(() => {
            if (isCurrentOwner() && mine === loads) void loadSong();
          }, CHAIN_WAIT_MS);
        }
      }
    }
    if (isCurrentOwner() && mine === loads) setLoaded(true);
  }
  if (typeof window !== "undefined")
    queueMicrotask(() => {
      if (isCurrentOwner()) void loadSong();
    });

  const capture = (props.createCapture ?? useKaraokeCapture)({
    get enabled() {
      return take() !== null;
    },
    get ticketId() {
      return take()?.ticketId ?? "";
    },
    openSocket: () => {
      const current = take()!;
      if (publicService) return memberTake(current.ticketId, async () => {
        const fresh = await attemptView(true);
        if (fresh.state !== "open" || fresh.ticket.body.ticketId !== current.ticketId ||
          take()?.ticketId !== current.ticketId) throw Error("Karaoke was closed.");
        return fresh.proof;
      });
      const url = new URL(current.socketUrl);
      url.searchParams.set("ticketId", current.ticketId);
      url.searchParams.set("proof", current.proof);
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      return socket;
    },
    onMessage: (message) => {
      if (!isCurrentOwner()) return;
      if (message.type === "ready") {
        attemptStart = message.attemptStart;
        if (message.feedback)
          acceptFeedback(message.feedback as Record<string, unknown>, true);
        void buyAhead();
      } else if (message.type === "line_scores") acceptFeedback(message);
      else if (message.type === "error") {
        // The operator's deadline can precede the media element's final event.
        // Late tail frames then mean completion, not a failed connection.
        if (message.code === "attempt_closed") {
          if (capture.state()?.status === "active") {
            const lastEndMs = song()?.lines.at(-1)?.endMs;
            // The scoring deadline ends capture, not the instrumental outro.
            // An early closure must still stop playback normally.
            setPlayingOutro(
              lastEndMs !== undefined &&
                songMs >= lastEndMs &&
                !!playback &&
                !playback.ended &&
                playback.currentTime < playback.duration,
            );
            void finish(songMs);
          }
        } else
          stopFailedScoring(
            message.code === "speech_member_daily_limit_reached" ||
              message.code === "speech_budget_exhausted"
              ? DAY_LIMIT_NOTICE
              : "Scoring stopped. Start again.",
          );
      }
    },
  });

  function stopFailedScoring(message: string) {
    setPlayingOutro(false);
    cancelPlaybackPosition?.();
    scoringResponses.reset();
    setStarting(false);
    setNotice(message);
    capture.controls.abort("karaoke_scoring_unavailable");
  }
  const captureFailure = () => {
    if (!isCurrentOwner()) return null;
    const state = capture.state();
    if (
      state?.status !== "error" ||
      state.error?.code === "karaoke_scoring_unavailable"
    )
      return null;
    const microphone = state.micError?.code === "permission_denied"
      ? "Microphone is off. Allow it, then try again."
      : state.micError?.code === "no_device"
        ? "No microphone found"
        : state.micError?.code === "unsupported_browser"
          ? unsupportedBrowserMessage()
          : state.micError
            ? "Couldn’t use the microphone. Try again."
            : null;
    return {
      microphone: microphone !== null,
      text: microphone ??
        (state.error?.code === "karaoke_audio_closed"
          ? "Playback stopped"
          : "That didn’t work. Try again."),
    };
  };
  type CaptureFailure = NonNullable<ReturnType<typeof captureFailure>>;
  function sayFailure(message: CaptureFailure) {
    if (message.microphone && !sung) setMicrophoneError(message.text);
    else setNotice(message.text);
  }
  createEffect(
    captureFailure,
    (message) => {
      if (!message || retrying()) return;
      const ticketId = untrack(refusedTake);
      if (ticketId) {
        void resumeWhenAccepted(ticketId);
        return;
      }
      setStarting(false);
      sayFailure(message);
    },
  );
  createEffect(
    () => capture.state()?.status === "active",
    (active) => {
      if (active) {
        sung = true;
        setResumedTake(null);
      }
    },
  );
  function refusedTake() {
    const ticketId = resumedTake();
    return ticketId !== null && ticketId === take()?.ticketId &&
      capture.state()?.error?.code === "karaoke_socket_closed_before_open"
      ? ticketId
      : null;
  }
  /** For some 40 seconds after Stop the host still calls the take open, and
   * turns it away. Ask until it is accepted or settled; never buy another. */
  async function resumeWhenAccepted(ticketId: string) {
    setRetrying(true);
    const mine = () => isCurrentOwner() && take()?.ticketId === ticketId;
    const deadline = performance.now() + 60_000;
    try {
      while (performance.now() < deadline) {
        await sleep(2000);
        if (!mine() || capture.state()?.status === "active") return;
        const view = await attemptView().catch(() => null);
        if (!mine()) return;
        if (!view) continue;
        if (view.state === "none") return returnToStart();
        apply(view);
        if (view.state === "finished" || !mine()) return;
        await openCapture(ticketId, 0);
        await until(() => !mine() || ["active", "error"].includes(capture.state()?.status ?? ""));
        if (!mine() || capture.state()?.status === "active") return;
        const refused = captureFailure();
        if (refused?.microphone) return sayFailure(refused);
      }
      setNotice("That didn’t work. Try again.");
    } catch (failure) {
      if (mine()) setNotice(readableError(failure, "That didn’t work. Try again."));
    } finally {
      if (isCurrentOwner()) {
        setStarting(false);
        setResumedTake(null);
        setRetrying(false);
      }
    }
  }

  function watchScoringResponses(ms: number) {
    const expected =
      song()?.lines.filter((line) => line.endMs <= ms).length ?? 0;
    if (
      scoringResponses.expired({
        playing:
          capture.state()?.status === "active" &&
          !!playback &&
          !playback.paused &&
          !playback.seeking &&
          !capture.playbackInterrupted(),
        expected,
        received: feedback()?.lineScores.length ?? 0,
        now: performance.now(),
      })
    ) {
      if (!scoringRecoveryUsed) {
        scoringRecoveryUsed = true;
        if (capture.controls.reconnect()) {
          scoringResponses.reset();
          return;
        }
      }
      stopFailedScoring(
        "Scoring stopped. Start again.",
      );
    }
  }

  function acceptFeedback(message: Record<string, unknown>, restored = false) {
    if (!Array.isArray(message.lineScores)) return;
    const lines = message.lineScores as LineFeedback[];
    if (
      !lines.every(
        (line) =>
          Number.isFinite(line.score) &&
          line.score >= 0 &&
          line.score <= 1 &&
          typeof line.uncertain === "boolean" &&
          song()?.lines[line.scoredLineIndex]?.lineId === line.lineId,
      )
    )
      return;
    const next = {
      lineScores: lines,
      latestLineId:
        typeof message.latestLineId === "string" ? message.latestLineId : null,
    };
    if (restored)
      setRestoredRatingKey(deriveKaraokeFeedback(next).rating?.key ?? null);
    setFeedback(next);
  }
  const currentFeedback = () => deriveKaraokeFeedback(feedback());

  /** Buys every line whose purchase window has opened and not yet closed. */
  async function buyAhead() {
    const current = take(),
      timed = song();
    if (
      disposed ||
      !current ||
      !timed ||
      props.serviceMode === "internal" ||
      !attemptStart ||
      buying
    )
      return;
    buying = true;
    try {
      for (const segment of timed.segments) {
        if (
          bought.has(segment.segmentId) ||
          segment.endMs <= songMs ||
          segment.startMs - PURCHASE_LEAD_MS > songMs
        )
          continue;
        try {
          const signed = await post<Record<string, unknown>>(
            "/api/karaoke/purchases",
            {
              ticketId: current.ticketId,
              segmentId: segment.segmentId,
              take: 0,
              attemptStart,
            },
            props.csrf,
          );
          if (!isCurrentOwner() || take()?.ticketId !== current.ticketId)
            return;
          if (capture.controls.send({ type: "purchase", ...signed }))
            bought.add(segment.segmentId);
        } catch {
          if (!isCurrentOwner()) return;
          // A refused purchase leaves that line unpaid; never retry it.
          bought.add(segment.segmentId);
        }
      }
    } finally {
      buying = false;
    }
  }

  /**
   * The take's ticket. A just-made sign-in may still be being recorded; the
   * same request is retried briefly while the screen keeps its starting state.
   */
  async function ticket() {
    for (let retry = 0; ; retry++) {
      try {
        return await port.ticket();
      } catch (error) {
        if (isLearningAuthorityLoss(error)) {
          loseAuthority(error);
          throw error;
        }
        if (
          (error as { code?: string }).code !==
            "karaoke_authorization_pending" ||
          retry + 1 >= AUTHORIZATION_RETRIES
        )
          throw error;
        await sleep(AUTHORIZATION_RETRY_MS);
        if (!isCurrentOwner()) return null;
      }
    }
  }
  async function until(ready: () => boolean) {
    for (let i = 0; i < 150 && isCurrentOwner() && !ready(); i++)
      await sleep(20);
  }
  async function start(fromMs: number) {
    if (!isCurrentOwner() || starting()) return;
    setStartError(null);
    setMicrophoneError(null);
    setNotice(null);
    setResultError(null);
    setResultPhase(null);
    setPlayingOutro(false);
    finishing = undefined;
    cancelPlaybackPosition?.();
    scoringResponses.reset();
    scoringRecoveryUsed = false;
    setStarting(true);
    setStartPhase("idle");
    if (!props.createCapture && !hasBrowserMicCapture()) {
      setStarting(false);
      setMicrophoneError(unsupportedBrowserMessage());
      return;
    }
    try {
      let currentTake = take();
      let reused = currentTake !== null;
      if (currentTake && capture.state()?.status === "error") {
        const current = await attemptView();
        if (!isCurrentOwner()) return;
        const recoveredId =
          current.state === "open"
            ? current.ticket.body.ticketId
            : current.state === "finished"
              ? current.result.body.ticketId
              : null;
        if (recoveredId && recoveredId !== currentTake.ticketId)
          throw new ShownError(
            "This changed. Reload to continue.",
          );
        if (current.state === "open") {
          apply(current);
          currentTake = {
            ticketId: current.ticket.body.ticketId,
            socketUrl: current.socketUrl,
            proof: current.proof,
          };
        } else {
          if (current.state === "finished") {
            // A lost finish acknowledgement is a recovered result, not
            // permission to silently replace this take with another charge.
            apply(current);
            setNotice(null);
            return;
          }
          setTake(null);
          currentTake = null;
          reused = false;
          setFinished(null);
          setFeedback(null);
          setResume(null);
          fromMs = 0;
          if (playback) playback.currentTime = 0;
        }
      }
      setNotice(null);
      if (!currentTake) {
        if (props.serviceMode === "internal" && !props.signInPermission && !props.privateKaraoke) {
          const enrollment = await post<
            KaraokeConsentRequest & { active?: boolean; pending?: boolean }
          >("/api/karaoke/enrollment", {}, props.csrf);
          if (!isCurrentOwner()) return;
          if (enrollment.pending)
            throw new ShownError(
              "Still working. Try again in a moment.",
            );
          if (!enrollment.active) {
            validateEnrollment(enrollment);
            if (!props.wallet)
              throw new ShownError("Sign in to continue Karaoke.");
            const signature = await props.wallet.signConsent(enrollment);
            if (!isCurrentOwner()) return;
            const accepted = await post<{ state: string }>(
              "/api/karaoke/enrollment",
              {
                enrollment: enrollment.message,
                signature,
                target: enrollment.target,
              },
              props.csrf,
            );
            if (!isCurrentOwner()) return;
            if (accepted.state !== "success")
              throw new ShownError(
                "Still working. Try again in a moment.",
              );
          }
        }
        if (!isCurrentOwner()) return;
        const issued = await ticket();
        if (!isCurrentOwner() || !issued) return;
        bought.clear();
        attemptStart = null;
        sung = false;
        setResume(null);
        setFinished(null);
        setFeedback(null);
        setRestoredRatingKey(null);
        currentTake = {
          ticketId: issued.ticketId,
          socketUrl: issued.socketUrl,
          proof: issued.proof,
        };
        setTake(currentTake);
      }
      setResumedTake(reused || resume() ? currentTake.ticketId : null);
      await openCapture(currentTake.ticketId, fromMs);
    } catch (failure) {
      if (!isCurrentOwner()) return;
      if (isLearningAuthorityLoss(failure)) {
        loseAuthority(failure);
        return;
      }
      cancelPlaybackPosition?.();
      setStarting(false);
      if (failure instanceof Error && failure.message === KARAOKE_START_UNKNOWN_MESSAGE) {
        void recoverUnknownStart();
      } else {
        const message = readableError(failure, "That didn’t work. Try again.");
        setStartPhase("idle");
        if (take() || finished()) setNotice(message);
        else setStartError(message);
      }
    } finally {
      if (isCurrentOwner()) setStarting(false);
    }
  }
  async function openCapture(ticketId: string, fromMs: number) {
    await until(() => capture.readyFor(ticketId));
    if (!isCurrentOwner()) return;
    if (!capture.readyFor(ticketId))
      throw new ShownError(
        "Couldn’t use the microphone. Try again.",
      );
    const resumed = resume();
    if (resumed) {
      const position = () =>
        resumed.elapsedMs + (performance.now() - resumed.at);
      fromMs = position();
      if (playback)
        cancelPlaybackPosition = positionPlaybackWhenReady(
          playback,
          position,
        );
      setResume(null);
    }
    songMs = fromMs;
    await capture.controls.start(fromMs);
  }
  /**
   * The surface arms playback on the start tap and cancels it on "idle". The
   * ticket and capture controller are created after that tap, so until
   * capture leaves "idle" the take reads as connecting.
   */
  const singingStatus = () => {
    if (playingOutro()) return "active" as const;
    if (finished()) return "ended" as const;
    if (!take()) return starting() ? ("connecting" as const) : ("idle" as const);
    const status = capture.state()?.status ?? "idle";
    if (status === "ended") return "finishing" as const;
    return (starting() || retrying() || refusedTake() !== null) && (status === "idle" || status === "error")
      ? ("connecting" as const)
      : status;
  };
  async function refreshUntil(
    done: (view: AttemptView) => boolean,
    expectedTicketId: string,
  ): Promise<"done" | "none" | "timeout"> {
    for (let i = 0; i < 90 && isCurrentOwner(); i++) {
      const view = await attemptView().catch(() => null);
      if (!isCurrentOwner()) return "timeout";
      if (view) {
        if (view.state === "none") return "none";
        const actual =
          view.state === "open"
            ? view.ticket.body.ticketId
            : view.result.body.ticketId;
        if (actual !== expectedTicketId) return "timeout";
        apply(view);
        if (done(view)) return "done";
      }
      await sleep(1000);
    }
    return "timeout";
  }
  function finish(atMs: number): Promise<void> {
    return (finishing ??= (async () => {
      if (!isCurrentOwner()) return;
      const ticketId = take()?.ticketId;
      if (!ticketId) return;
      cancelPlaybackPosition?.();
      await capture.controls.noteFinish(atMs);
      if (isCurrentOwner()) setResultPhase("checking");
      const outcome = await refreshUntil(
        (view) => view.state === "finished",
        ticketId,
      );
      if (!isCurrentOwner()) return;
      if (outcome === "none") {
        returnToStart(takeNotSavedMessage());
        return;
      }
      setResultPhase(outcome === "done" ? null : "unavailable");
    })());
  }
  async function downloadHistory(ticketId: string) {
    const history = await post(
      "/api/karaoke/history",
      { ticketId },
      props.csrf,
    );
    if (!isCurrentOwner()) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(history, null, 2)], {
        type: "application/json",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `learning-history-${ticketId}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }
  const capability = untrack(() => props.completionCapability) ??
    ({ state: "unavailable", reason: "streaks_not_supplied" } as const);
  const streak = createStreakStep({
    capability,
    get target() {
      const lessonId = finished()?.ticketId, communityId = props.communityId;
      return lessonId && communityId
        ? { account: owner.account, communityId, postId: owner.postId, lessonId } : undefined;
    },
  });
  let checkingResult = false;
  async function checkResult() {
    if (checkingResult) return;
    checkingResult = true;
    const expected = finished()?.ticketId ?? take()?.ticketId;
    if (!finished()) setResultPhase("checking");
    try {
      const value = await attemptView();
      if (!isCurrentOwner()) return;
      if (!finished() && value.state === "none") {
        returnToStart(takeNotSavedMessage());
        return;
      }
      const actual =
        value.state === "open"
          ? value.ticket.body.ticketId
          : value.state === "finished"
            ? value.result.body.ticketId
            : null;
      if (expected && actual !== expected) {
        if (finished()) setResultError("Couldn’t check right now.");
        else setResultPhase("unavailable");
        return;
      }
      apply(value);
      setStartPhase("idle");
      if (value.state === "finished") {
        setResultPhase(null);
        setResultError(null);
        setNotice(null);
      } else if (!finished() && resultPhase() !== null) {
        setResultPhase("unavailable");
      } else {
        setResultError(null);
      }
    } catch (error) {
      if (isCurrentOwner()) {
        if (isLearningAuthorityLoss(error)) loseAuthority(error);
        else if (finished()) setResultError("Couldn’t check right now.");
        else setResultPhase("unavailable");
      }
    } finally {
      checkingResult = false;
    }
  }
  return (
    <Show
      when={!authRequired()}
      fallback={isCheckingAccountRestricted() ? (
        <ActivityStatusShell title="Loading karaoke…" loading exitIcon="close" exitLabel="Back" onExit={props.onExit} asMain mainLabel="Loading karaoke" />
      ) : (
        <ActivityStatusShell
          title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to sing"}
          description={isAccountRestricted() ? undefined : authMessage()}
          exitIcon="close"
          exitLabel="Back"
          onExit={props.onExit}
          asMain
          mainLabel={`Karaoke: ${props.title}`}
          primaryAction={
            !isAccountRestricted() && props.onConnect ? { label: "Sign in", onClick: props.onConnect } : undefined
          }
        />
      )}
    >
      <div class="live-karaoke" ref={container}>
        <Show
          when={loaded() && !streak.shown()}
          fallback={
            <Show
              when={streak.shown()}
              fallback={
                <ActivityStatusShell
                  title="Loading karaoke…"
                  loading
                  exitIcon="close"
                  exitLabel="Back"
                  onExit={props.onExit}
                  asMain
                  mainLabel="Loading karaoke"
                />
              }
            >
              {(earned) => (
                <main class="live-karaoke" aria-label={`Karaoke: ${props.title}`}>
                  <h1 class="sr-only">{props.title}</h1>
                  <StudyingSurface
                    state={{
                      kind: "complete", correctCount: 0, totalCount: 0, scorePercent: 0,
                      streak: { currentStreak: earned().count, qualifiedToday: true },
                      streakWeek: earned().week,
                    }}
                    onExit={() => streak.next(props.onExit)}
                  />
                </main>
              )}
            </Show>
          }
        >
          <Show
            when={song()}
            fallback={
              <Show
                when={waitState()}
                fallback={
                  <ActivityStatusShell
                    title={chainWaits() ? chainWaitWords().title : notice() === songGoneWords().title ? songGoneWords().title : "Couldn’t load Karaoke"}
                    description={chainWaits() ? chainWaitWords().page : undefined}
                    tone="retryable"
                    error
                    exitIcon="close"
                    exitLabel="Back"
                    onExit={props.onExit}
                    asMain
                    mainLabel={`Karaoke: ${props.title}`}
                    primaryAction={{ label: "Try again", onClick: () => void loadSong() }}
                  />
                }
              >
                {(state) => (
                  <ActivityStatusShell
                    title={
                      state() === "preparing"
                        ? songPrepareWords().karaoke
                        : state() === "slow"
                          ? songPrepareWords().takesLonger
                          : state() === "tomorrow"
                            ? songPrepareWords().karaokeLater
                            : songPrepareWords().karaokeUnavailable
                    }
                    description={
                      state() === "preparing"
                        ? songPrepareWords().page
                        : undefined
                    }
                    tone={
                      state() === "preparing"
                        ? "waiting"
                        : state() === "slow"
                          ? "retryable"
                          : "calm"
                    }
                    exitIcon="close"
                    exitLabel="Back"
                    onExit={props.onExit}
                    asMain
                    mainLabel={`Karaoke: ${props.title}`}
                    primaryAction={
                      state() === "slow"
                        ? {
                            label: songPrepareWords().tryAgain,
                            onClick: () => void loadSong(),
                          }
                        : undefined
                    }
                  />
                )}
              </Show>
            }
          >
            {(timed) => (
              <Show
                when={startPhase() === "idle"}
                fallback={
                  <main class="live-karaoke" aria-label={`Karaoke: ${props.title}`}>
                    <h1 class="sr-only">{props.title}</h1>
                    <Show
                      when={startPhase() === "checking"}
                      fallback={
                        <ActivityStatusShell
                          title="Couldn’t check if Karaoke started"
                          tone="uncertain"
                          error
                          exitIcon="close"
                          exitLabel="Exit karaoke"
                          onExit={props.onExit}
                          primaryAction={{ label: "Check again", onClick: () => void recoverUnknownStart() }}
                          secondaryAction={{ label: "Back", onClick: () => returnToStart() }}
                        />
                      }
                    >
                      <ActivityStatusShell
                        title="Starting karaoke…"
                        loading
                        exitIcon="close"
                        exitLabel="Exit karaoke"
                        onExit={props.onExit}
                      />
                    </Show>
                  </main>
                }
              >
                <KaraokePracticeSurface
                  title={props.title}
                  artworkSrc={props.artworkSrc}
                  rewardSlot={
                    <>
                      <KaraokeCompletionStatus
                        publication={finished()?.record.publication ?? null}
                        error={finished() ? resultError() : null}
                        onCheck={() => void checkResult()}
                      />
                      {props.rewardSlot}
                    </>
                  }
                  instrumentalAudioUrl={publicService ? backing : port.playbackUrl()}
                  lines={stageLines()}
                  initialTimeMs={resume()?.elapsedMs ?? 0}
                  openTake={resume() !== null}
                  singingStatus={singingStatus()}
                  summary={karaokeResultsSummary(finished()?.result)}
                  startError={startError() ?? undefined}
                  microphoneError={microphoneError() ?? undefined}
                  restarting={Boolean(finished()) && starting()}
                  statusSlot={
                    // The results stay on screen until the next take is
                    // issued, so a failed "Sing again" is reported here; the
                    // centered status is for a take in progress.
                    finished() && notice() ? (
                      <div role="alert" class="rounded-lg bg-card p-4 text-center">
                        <p>{notice()}</p>
                      </div>
                    ) : undefined
                  }
                  centeredStatus={
                    retrying()
                      ? { title: "Checking your last take…", loading: true }
                      : resultPhase() === "checking"
                      ? { title: "Checking your result…", loading: true }
                      : resultPhase() === "unavailable"
                        ? { title: "Couldn’t load your result", tone: "failed", error: true }
                        : notice() && !finished() && take()
                          ? {
                              title: notice()!,
                              tone: calmNotice() ? "calm" : "retryable",
                              error: !calmNotice(),
                            }
                          : startError() === DAY_LIMIT_NOTICE && !finished()
                            ? { title: DAY_LIMIT_NOTICE, tone: "calm", error: false }
                            : undefined
                  }
                  centeredStatusAction={
                    resultPhase() === "unavailable"
                      ? { label: "Check again", onClick: () => void checkResult() }
                      : notice() && !finished() && take() && !calmNotice()
                        ? { label: "Try again", armsPlayback: true }
                        : undefined
                  }
                  bestCombo={
                    finished()?.result.presentation?.bestCombo ??
                    currentFeedback().bestCombo
                  }
                  rating={
                    singingStatus() === "active" &&
                    currentFeedback().rating?.key !== restoredRatingKey()
                      ? currentFeedback().rating
                      : null
                  }
                  onExit={() => streak.next(props.onExit)}
                  onStartSinging={(ms) => void start(ms)}
                  onPlaybackElement={(element) => {
                    if (playback !== element) cancelPlaybackPosition?.();
                    playback = element;
                    capture.controls.attachPlaybackElement(element);
                  }}
                  playbackInterrupted={capture.playbackInterrupted()}
                  onResumePlayback={() => capture.controls.resumePlayback()}
                  onTimeChange={(ms) => {
                    songMs = ms;
                    capture.controls.noteTime(ms);
                    watchScoringResponses(ms);
                    void buyAhead();
                  }}
                  onPlay={(ms) => capture.controls.notePlay(ms)}
                  onPause={(ms) => {
                    // Once capture is complete, an interrupted outro can show the
                    // result without reopening the microphone or trapping the UI.
                    setPlayingOutro(false);
                    scoringResponses.reset();
                    return capture.controls.notePause(ms);
                  }}
                  onSeek={(ms) => {
                    scoringResponses.reset();
                    capture.controls.noteSeek(ms);
                  }}
                  onFinish={(ms) => {
                    setPlayingOutro(false);
                    void finish(ms);
                  }}
                />
              </Show>
            )}
          </Show>
        </Show>
        <p
          class="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          {...wordsAttrs(readyAnnouncement())}
        >
          {readyAnnouncement()}
        </p>
      </div>
    </Show>
  );
}
