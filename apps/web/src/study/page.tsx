import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, Show, untrack } from "solid-js";
import type {
  StudyLesson,
  StudySong,
} from "../../../../packages/study/lesson.ts";
import { createStudyClient, type StudyClient, type StudyStartHandoff } from "./client.ts";
import { songGoneWords, songIsGone } from "./closed-lesson.ts";
import { StudyScreen, StudyLoading } from "./screen.tsx";
import { readSongQuestions, type SongQuestions } from "./song-trivia.ts";
import {
  StudyAuthRequiredState,
  StudyRouteLoadFailureState,
} from "./presentation/studying-route-states.tsx";
import type { LearningPublicationView } from "./publication-status.tsx";
import type { StudyCompletionCapability } from "./completion-flow.tsx";
import {
  learningRequest,
  isLearningAuthorityLoss,
  learningAuthorityMessage,
} from "../karaoke/operator-learning-http.ts";
import type { KaraokeWallet } from "../live/learning-consent.ts";
import {
  ensureStudyEnrollment,
  type StudyEnrollmentView,
} from "../live/study-enrollment.ts";
import { readableError } from "../ui/readable-error.ts";
import { ActivityStatusShell } from "../ui/activity-status-shell.tsx";
import { CHAIN_WAIT_MS, chainWaitWords, waitsForChain } from "../live/chain-wait.ts";
import {
  createPreparePoller,
  isTransientPrepareError,
  songPrepareWords,
  waitsForStudySong,
} from "../live/song-prepare-wait.ts";
import { wordsAttrs } from "../live-status-locale.ts";
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted, recheckIfForbidden } from "../live/account-restricted.ts";

export interface StudyPageProps {
  postId: string;
  title: string;
  account: string | null;
  /** The visitor was signed in a moment ago. */
  sessionEnded?: boolean;
  csrf: string;
  wallet?: KaraokeWallet;
  signInPermission?: boolean;
  /** Explicit selected runtime, independent of V4 public sign-in permission. */
  studyRuntime?: "private-v5";
  startHandoff?: StudyStartHandoff;
  /** The song from the community's public answer of a moment ago. Without it
   * the page asks the server. */
  song?: StudySong;
  lessonId?: string;
  onExit(): void;
  onConnect?(): void;
  onLessonOpened?(lessonId: string): void;
  onLearningActions?(actions: { download(): Promise<void> } | null): void;
  rewardSlot?: JSX.Element;
  completionCapability?: StudyCompletionCapability;
}

/** Source route composition with the community's account/lesson service port.
 * Shell keys this page by account+post and owns every URL transition.
 */
export function StudyPage(props: StudyPageProps) {
  return (
    <Show
      when={
        props.account
          ? `${props.account}\u0000${props.postId}\u0000${props.lessonId ?? ""}\u0000${props.csrf}\u0000${props.studyRuntime ?? ""}`
          : null
      }
      keyed
      fallback={
        <StudyAuthRequiredState
          title={props.sessionEnded ? "You were signed out" : "Sign in to study"}
          onConnect={props.onConnect}
          onExit={props.onExit}
        />
      }
    >
      {(_identity: string) => (
        <OwnedStudyPage {...props} account={props.account!} />
      )}
    </Show>
  );
}

function OwnedStudyPage(props: StudyPageProps & { account: string }) {
  // Capture the keyed route identity once. Late work compares it with live props.
  const owner = untrack(() => ({
    account: props.account,
    postId: props.postId,
    lessonId: props.lessonId,
    csrf: props.csrf,
    studyRuntime: props.studyRuntime,
    startHandoff: props.startHandoff,
    signInPermission: props.signInPermission,
    song: props.studyRuntime === "private-v5" ? props.song : undefined,
  }));
  const actions = untrack(() => props.onLearningActions);
  const [client, setClient] = createSignal<StudyClient>();
  const [error, setError] = createSignal("");
  const [chainWaits, setChainWaits] = createSignal(false);
  const [waitState, setWaitState] = createSignal<"preparing" | "slow" | "gone" | null>(
    null,
  );
  const [readyAnnouncement, setReadyAnnouncement] = createSignal("");
  const [auth, setAuth] = createSignal(false);
  const [authMessage, setAuthMessage] = createSignal(
    "You were signed out. Sign in again.",
  );
  const [publication, setPublication] =
    createSignal<LearningPublicationView | null>(null);
  const [checking, setChecking] = createSignal(false);
  const [questions, setQuestions] = createSignal<SongQuestions>();
  const reading = new AbortController();
  let terminalId: string | undefined,
    polls = 0,
    timer: ReturnType<typeof setTimeout> | undefined,
    loadTimer: ReturnType<typeof setTimeout> | undefined,
    container: HTMLDivElement | undefined,
    wasWaiting = false;
  let active = true,
    generation = 0;
  const owned = () =>
    active &&
    props.account === owner.account &&
    props.postId === owner.postId &&
    props.lessonId === owner.lessonId &&
    props.csrf === owner.csrf &&
    props.studyRuntime === owner.studyRuntime &&
    props.startHandoff === owner.startHandoff;
  const current = () => owned() && !auth();
  const clearActions = () => actions?.(null);
  const preparePoller = createPreparePoller({
    onRetry: () => {
      if (current()) void load(true);
    },
    onTimeout: () => {
      if (!current()) return;
      setWaitState("slow");
    },
  });
  onCleanup(() => {
    active = false;
    reading.abort();
    generation += 1;
    clearTimeout(timer);
    clearTimeout(loadTimer);
    preparePoller.dispose();
    clearActions();
  });
  /** Read beside the lesson, once for each. What comes too late is for the next. */
  const readQuestions = () => void readSongQuestions(owner.postId, reading.signal).then((next) => {
    if (active) setQuestions(next);
  });
  readQuestions();
  const request = async <T,>(path: string, body?: unknown, opening?: boolean) => {
    if (!current()) throw new Error("This Study was closed or replaced.");
    try {
      const value = await learningRequest<T>(path, {
        account: owner.account,
        csrf: owner.csrf,
        body,
        opening,
      });
      if (!current()) throw new Error("This Study was closed or replaced.");
      return value;
    } catch (error) {
      if (isLearningAuthorityLoss(error)) loseAuthority(error);
      throw error;
    }
  };
  function loseAuthority(error: unknown) {
    if (!owned() || auth()) return;
    generation += 1;
    terminalId = undefined;
    clearTimeout(timer);
    clearTimeout(loadTimer);
    preparePoller.cancel();
    setWaitState(null);
    setAuthMessage(learningAuthorityMessage(error));
    setAuth(true);
    // Unmount the actual Screen so its owned adapter and recorder clean up.
    // The client/command closure is not restarted or assigned a new request ID.
    setClient(undefined);
    setPublication(null);
    setChecking(false);
    clearActions();
    recheckIfForbidden(error);
  }
  const enroll = () => {
    if (!props.wallet)
      return Promise.reject(
        new Error("Sign in to continue Study."),
      );
    return ensureStudyEnrollment({
      active: current,
      wallet: props.wallet,
      request: () =>
        request<StudyEnrollmentView>("/api/karaoke/enrollment", {
          activity: "study",
        }),
      submit: (value, signature) =>
        request<{ state: string }>("/api/karaoke/enrollment", {
          enrollment: value.message,
          target: value.target,
          signature,
        }),
    });
  };
  async function load(quiet = false) {
    if (!current()) return;
    clearTimeout(loadTimer);
    loadTimer = undefined;
    const revision = ++generation;
    clearActions();
    if (!quiet) {
      preparePoller.reset();
      setWaitState(null);
      setError("");
      setChainWaits(false);
    } else {
      preparePoller.cancel();
    }
    setClient(undefined);
    try {
      const known = revision === 1 ? owner.song : undefined;
      const song = known ?? await request<StudySong>(
        `/api/study/song?postId=${encodeURIComponent(props.postId)}`,
        undefined,
        true,
      );
      if (!current() || generation !== revision) return;
      preparePoller.reset();
      setWaitState(null);
      setError("");
      setChainWaits(false);
      setClient(
        createStudyClient(
          song,
          () => owner.csrf,
          props.lessonId,
          (id) => {
            if (current() && generation === revision)
              props.onLessonOpened?.(id);
          },
          owner.studyRuntime === "private-v5" || owner.signInPermission ? undefined : enroll,
          () => current() && generation === revision,
          owner.account,
          owner.studyRuntime === "private-v5" ? { kind: "private" } : undefined,
          owner.startHandoff,
        ),
      );
    } catch (error) {
      if (!current() || generation !== revision) return;
      if (
        waitsForStudySong(error) ||
        (quiet && wasWaiting && isTransientPrepareError(error))
      ) {
        wasWaiting = true;
        setWaitState("preparing");
        setError("");
        setChainWaits(false);
        preparePoller.schedule();
        return;
      }
      preparePoller.reset();
      wasWaiting = false;
      if (songIsGone(error)) {
        setWaitState("gone");
        setError("");
        setChainWaits(false);
        return;
      }
      setWaitState(null);
      if (waitsForChain(error)) {
        setChainWaits(true);
        setError(chainWaitWords().page);
        loadTimer = setTimeout(() => {
          if (current() && generation === revision) void load();
        }, CHAIN_WAIT_MS);
        return;
      }
      setChainWaits(false);
      // Opening only reads, so there is nothing to confirm.
      setError(
        (error as { code?: string }).code === "learning_response_uncertain"
          ? "Check your connection."
          : readableError(error, "Try again."),
      );
    }
  }
  function observe(lesson: StudyLesson) {
    if (!current()) return;
    if (wasWaiting) {
      wasWaiting = false;
      setReadyAnnouncement(songPrepareWords().studyReady);
      queueMicrotask(() => {
        if (!current() || !client()) return;
        container?.querySelector<HTMLElement>("main")?.focus();
      });
    }
    const revision = generation;
    actions?.({
      download: async () => {
        if (!current() || revision !== generation)
          throw new Error("This Study was closed.");
        const history = await request(
          `/api/study/lessons/${encodeURIComponent(lesson.lessonId)}/history`,
          {},
        );
        if (!current() || revision !== generation) return;
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(history, null, 2)], {
            type: "application/json",
          }),
        );
        const link = document.createElement("a");
        link.href = url;
        link.download = `study-history-${lesson.lessonId}.json`;
        link.click();
        URL.revokeObjectURL(url);
      },
    });
    if (lesson.status === "active") {
      terminalId = undefined;
      clearTimeout(timer);
      setPublication(null);
      return;
    }
    if (terminalId !== lesson.lessonId) {
      terminalId = lesson.lessonId;
      polls = 0;
      setPublication(null);
      void checkPublication();
      readQuestions();
    }
  }
  async function checkPublication() {
    const id = terminalId;
    if (!current() || !id || checking()) return;
    const revision = generation;
    clearTimeout(timer);
    setChecking(true);
    let received: LearningPublicationView | undefined;
    try {
      await request(`/api/study/lessons/${encodeURIComponent(id)}`);
      if (!current() || generation !== revision || id !== terminalId) return;
      const result = await request<LearningPublicationView>(
        `/api/study/lessons/${encodeURIComponent(id)}/publication`,
        {},
      );
      if (current() && generation === revision && id === terminalId) {
        received = result;
        setPublication(result);
      }
    } catch {
      /* A lost receipt never replaces the saved grade or implies success. */
    } finally {
      if (current() && generation === revision) setChecking(false);
      // Solid2 may not commit the signal write until after this finally block.
      // The owned response is authoritative for scheduling this next poll.
      const value = received === undefined ? publication() : received;
      if (
        current() &&
        generation === revision &&
        id === terminalId &&
        ++polls < 20 &&
        value?.state !== "private" &&
        value?.state !== "failed" &&
        !(value?.state === "published" && value.receipt?.confirmed)
      )
        timer = setTimeout(() => void checkPublication(), 3000);
    }
  }
  if (typeof window !== "undefined")
    queueMicrotask(() => {
      if (!!active) void load();
    });
  return (
    <div class="contents" ref={container}>
      <Show
        when={!auth()}
        fallback={isCheckingAccountRestricted() ? <StudyLoading onExit={props.onExit} /> : (
          <StudyAuthRequiredState
            title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to study"}
            description={isAccountRestricted() ? undefined : authMessage()}
            onConnect={isAccountRestricted() ? undefined : props.onConnect}
            onExit={props.onExit}
          />
        )}
      >
        <Show
          when={client()}
          fallback={
            <Show
              when={waitState()}
              fallback={
                <Show
                  when={error()}
                  fallback={<StudyLoading onExit={props.onExit} />}
                >
                  <StudyRouteLoadFailureState
                    title={chainWaits() ? chainWaitWords().title : "Couldn’t load this lesson"}
                    description={error()}
                    onRetry={() => void load()}
                    onGoHome={props.onExit}
                  />
                </Show>
              }
            >
              {(state) => (
                <ActivityStatusShell
                  title={
                    state() === "preparing"
                      ? songPrepareWords().study
                      : state() === "gone"
                        ? songGoneWords().title
                        : songPrepareWords().takesLonger
                  }
                  description={
                    state() === "preparing"
                      ? songPrepareWords().page
                      : undefined
                  }
                  tone={
                    state() === "preparing"
                      ? "waiting"
                      : state() === "gone"
                        ? "calm"
                        : "retryable"
                  }
                  exitIcon="close"
                  exitLabel="Exit study"
                  onExit={props.onExit}
                  asMain
                  mainLabel={`Study: ${props.title}`}
                  primaryAction={
                    state() === "slow"
                      ? {
                          label: songPrepareWords().tryAgain,
                          onClick: () => void load(),
                        }
                      : state() === "gone"
                        ? {
                            label: songGoneWords().action,
                            onClick: props.onExit,
                          }
                        : undefined
                  }
                />
              )}
            </Show>
          }
        >
          {(value) => (
            <StudyScreen
              client={value()}
              account={props.account}
              questions={questions()}
              postId={owner.postId}
              lessonId={owner.lessonId}
              completionCapability={props.completionCapability}
              onLesson={observe}
              onLessonCleared={clearActions}
              onExit={props.onExit}
              onConnect={props.onConnect}
              rewardSlot={props.rewardSlot}
            />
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
  );
}
