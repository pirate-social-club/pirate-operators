// Independently owned copy of pirate-web-solid c7cb87835a1858a1955c820b03d566365e6d42db src/features/studying/studying-route-view.tsx.
import { triviaText } from "../shell/trivia-locale.ts";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";

import { Button, Type } from "../design-system.ts";

import {
  applyServerLesson,
  completeSurface,
  exerciseSurface,
  isStudyAttemptDivergence,
  lockedSurface,
  makeAttemptIdempotencyKey,
  STUDY_ATTEMPT_DIVERGENCE_RECOVERY_LIMIT,
  type StudyingLessonState,
  type StudyingMultipleChoiceExercise,
  type StudyingSurfaceState,
} from "./presentation/studying-model.ts";
import {
  attemptErrorStatus,
  errorMessage,
  isStudyingAuthError,
  lessonProgressOf,
  type StudyingAttemptRejection,
  type StudyingClient,
  type StudyingLessonPayload,
  type StudyingRecorder,
} from "./studying-route-model";
import {
  checkingAnswerWords,
  closedLessonWords,
  lessonIsClosed,
  songGoneWords,
  songIsGone,
} from "./closed-lesson.ts";
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted, recheckIfForbidden } from "../live/account-restricted.ts";
import { StudyingSurface } from "./presentation/studying-surface.tsx";
import { ActivityStatusShell } from "../ui/activity-status-shell.tsx";
import {
  STUDY_MIN_RECORDING_DURATION_MS,
  STUDY_PROVIDER_REVIEW_MESSAGE,
  STUDY_SHORT_RECORDING_MESSAGE,
  studyingRecordingFailure,
} from "./studying-recording-policy.ts";
import {
  StudyAuthRequiredState,
  StudyRouteLoadFailureState,
  StudyRouteLoadingState,
} from "./presentation/studying-route-states.tsx";
import { createStudyFeedbackAudio } from "./feedback-audio.ts";

/** How long a spoken card says Correct before the next one. */
const STUDY_CORRECT_SHOWN_MS = 1_000;

// Route-level view for the studying activity. All effectful work (payload
// load, attempt submission and mic capture) is injected; the view sequences
// the surface state machine. Choice feedback advances only on explicit Next;
// a correct spoken card goes on by itself.
// Mirrors the legacy `study-route.tsx` controller minus Telegram handoff.

/** Already accepted by the host for this lesson. No owner or grading data. */
export interface StudyTrivia {
  postId: string;
  lessonId: string;
  /** Opaque per song and quiz revision. Never an account identifier. */
  rotationKey: string;
  questions: readonly Pick<StudyingMultipleChoiceExercise, "id" | "prompt" | "options" | "correctOptionId">[];
}

export interface StudyingRouteViewProps {
  trivia?: StudyTrivia;
  rewardSlot?: JSX.Element;
  feedback?: ReturnType<typeof createStudyFeedbackAudio>;
  loadingSlot?: JSX.Element;
  renderComplete?: (
    state: Extract<StudyingSurfaceState, { kind: "complete" }>,
    actions: { studyAgain(): void; restartError?: string },
  ) => JSX.Element;
  postId: string;
  client: StudyingClient;
  /** Mic seam. Absent recorder => the say-it-back card explains it cannot record. */
  recorder?: StudyingRecorder;
  onExit?: () => void;
  onKaraoke?: () => void;
  onStudyAgain?: () => void;
  onConnect?: () => void;
  /** Invalidate the host's private actions before showing an auth hold. */
  onAuthRequired?: () => void;
}

type SayItBackSurfaceState = Extract<
  StudyingSurfaceState,
  { kind: "say_it_back" }
>;
type MultipleChoiceSurfaceState = Extract<
  StudyingSurfaceState,
  { kind: "multiple_choice" }
>;

function initialSurface(payload: StudyingLessonPayload): StudyingSurfaceState {
  const first = payload.exercises[0];
  if (first === undefined)
    return completeSurface({
      correctCount: payload.correct_count ?? 0,
      totalCount: payload.served_count ?? 0,
    });
  const surface = exerciseSurface(first);
  const blocked = payload.spoken_submission;
  if (
    surface.kind === "say_it_back" &&
    blocked &&
    blocked.session_item_id === surface.exercise.id &&
    blocked.attempt_number === surface.attemptNumber
  ) {
    if (blocked.state === "checking")
      return { ...surface, phase: "awaiting_result" };
    if (blocked.state === "provider_outcome_unknown")
      return {
        ...surface,
        phase: "blocked",
        submitError: STUDY_PROVIDER_REVIEW_MESSAGE,
      };
  }
  return surface;
}

function lessonTrivia(props: StudyingRouteViewProps, payload: StudyingLessonPayload) {
  const quiz = props.trivia;
  if (!quiz || !quiz.rotationKey || !payload.session_id || quiz.lessonId !== payload.session_id ||
      quiz.postId !== props.postId || quiz.postId !== payload.post_id) return;
  let questions: StudyTrivia["questions"];
  try {
    questions = structuredClone(quiz.questions);
    if (!questions.length || new Set(questions.map(q => q.id)).size !== questions.length ||
        questions.some(q => !q.id || !q.prompt.trim() || q.options.length !== 4 ||
          q.options.some(o => !o.id || !o.text.trim()) ||
          new Set(q.options.map(o => o.id)).size !== 4 ||
          new Set(q.options.map(o => o.text.trim())).size !== 4 ||
          !q.options.some(o => o.id === q.correctOptionId))) return;
  } catch { return; }

  const key = "study-trivia/" + quiz.rotationKey;
  let cursor = 0;
  try {
    const saved = Number(sessionStorage.getItem(key));
    if (Number.isSafeInteger(saved) && saved >= 0 && saved < questions.length) cursor = saved;
  } catch { /* Storage is optional. */ }

  // Pin the set at lesson start. Withdrawal may remove a card, but a later
  // arrival cannot displace a live recording, a retry or a pending result.
  const [lastStep, setLastStep] = createSignal(-1);
  let remaining = questions.length;
  return {
    current: () => props.trivia === quiz && props.postId === quiz.postId,
    question: (step: number) => remaining && step > lastStep() ? questions[cursor] : undefined,
    advance(step: number) {
      remaining--;
      cursor = (cursor + 1) % questions.length;
      try { sessionStorage.setItem(key, String(cursor)); } catch { /* Memory only. */ }
      setLastStep(step);
    },
  };
}

function LoadedStudyingLesson(
  props: StudyingRouteViewProps & {
    onAuthHold: (rejection: StudyingAttemptRejection) => void;
    onSongGone: (rejection: StudyingAttemptRejection) => void;
    onReload: () => void;
    restartError?: string;
    payload: StudyingLessonPayload;
  },
) {
  const sounds = props.feedback ?? createStudyFeedbackAudio();
  const [lesson, setLesson] = createSignal<StudyingLessonState>({
    correctCount: props.payload.correct_count ?? 0,
    exercises: props.payload.exercises,
    previousStreak: props.payload.previous_streak,
    resolvedCount: props.payload.resolved_count,
    servedCount: props.payload.served_count,
    surface: initialSurface(props.payload),
  });
  let active = true;
  // Signal writes can batch within one gesture. Claim this presentation now,
  // and retain the claim through feedback until Next or an error permits retry.
  let multipleChoiceSubmissionLocked = false;
  let divergenceRecoveries = 0;
  let correctTimer: ReturnType<typeof setTimeout> | undefined;
  const idempotencyKeys = new Map<string, string>();

  const attemptIdempotencyKey = (
    exerciseId: string,
    attemptNumber: number,
  ): string => {
    const logical = `${props.payload.session_id}:${exerciseId}:${attemptNumber}`;
    const existing = idempotencyKeys.get(logical);
    if (existing) return existing;
    const created = makeAttemptIdempotencyKey(
      props.payload.session_id ?? "",
      exerciseId,
      attemptNumber,
    );
    idempotencyKeys.set(logical, created);
    return created;
  };

  /**
   * A new recording is a new payload. The cached key belongs to the audio it
   * was minted with, so rotating it here keeps a replay of one submission on
   * one key while ensuring different audio never reuses a key bound to
   * another digest. The server reclaims the same logical attempt on retry.
   */
  const rotateAttemptIdempotencyKey = (
    exerciseId: string,
    attemptNumber: number,
  ): void => {
    idempotencyKeys.delete(
      `${props.payload.session_id}:${exerciseId}:${attemptNumber}`,
    );
  };

  const recoverFromDivergence = (): boolean => {
    if (divergenceRecoveries >= STUDY_ATTEMPT_DIVERGENCE_RECOVERY_LIMIT)
      return false;
    divergenceRecoveries += 1;
    props.onReload();
    return true;
  };

  /** Narrowed surface updaters: the guard runs once, the update sees a typed card. */
  const updateSayItBack = (
    exerciseId: string,
    update: (
      surface: SayItBackSurfaceState,
      current: StudyingLessonState,
    ) => StudyingLessonState,
  ) => {
    setLesson((current) =>
      current.surface.kind === "say_it_back" &&
      current.surface.exercise.id === exerciseId
        ? update(current.surface, current)
        : current,
    );
  };

  const updateMultipleChoice = (
    exerciseId: string,
    update: (
      surface: MultipleChoiceSurfaceState,
      current: StudyingLessonState,
    ) => StudyingLessonState,
  ) => {
    setLesson((current) =>
      current.surface.kind === "multiple_choice" &&
      current.surface.exercise.id === exerciseId
        ? update(current.surface, current)
        : current,
    );
  };

  const submitAttempt = (
    input: Parameters<StudyingClient["submitAttempt"]>[0],
  ) => {
    const exerciseId = input.exercise_id;
    void props.client
      .submitAttempt(input)
      .then((result) => {
        if (!active) return;
        if (result.next_lesson?.expired) {
          props.onReload();
          return;
        }
        // A landed attempt proves we are back in step with the server; spend the
        // recovery budget again only if we drift a second time.
        divergenceRecoveries = 0;
        if (result.outcome === "correct" || result.outcome === "incorrect") {
          sounds.play(result.outcome === "correct" ? "correct" : "incorrect");
        }
        if (result.outcome === "ungraded_rerecord") {
          if (input.type !== "say_it_back") {
            props.onReload();
            return;
          }
          updateSayItBack(exerciseId, (surface, current) => ({
            ...current,
            lastAttemptResult: result,
            surface: {
              ...surface,
              phase: "idle" as const,
              submitError:
                "Couldn’t check that. Record it again.",
            },
          }));
          return;
        }
        if (input.type === "translation_choice") {
          updateMultipleChoice(exerciseId, (surface, current) => {
            // A retryable miss keeps the server-selected current card — the same
            // item at its next attempt number; only its queue ordinal moved.
            const retryExercise = result.next_lesson?.exercises[0];
            const retryable =
              result.outcome === "incorrect" &&
              (result.attempts_remaining ?? 0) > 0 &&
              retryExercise?.id === exerciseId;
            return {
              ...current,
              lastAttemptResult: result,
              surface: {
                ...surface,
                exercise: {
                  ...surface.exercise,
                  correctOptionId:
                    result.correct_option_id ??
                    surface.exercise.correctOptionId,
                },
                attemptNumber: retryable
                  ? Number(
                      retryExercise?.presentation_count ??
                        surface.attemptNumber - 1,
                    ) + 1
                  : surface.attemptNumber,
                canRetry: retryable,
                result:
                  result.outcome === "correct"
                    ? ("correct" as const)
                    : ("wrong" as const),
                submitting: false,
              },
            };
          });
          return;
        }
        updateSayItBack(exerciseId, (surface, current) => {
          if (result.outcome === "correct") {
            clearTimeout(correctTimer);
            correctTimer = setTimeout(() => {
              if (!active) return;
              updateSayItBack(exerciseId, (latest, shown) =>
                latest.phase === "correct" ? applyServerLesson(shown, result) : shown);
            }, STUDY_CORRECT_SHOWN_MS);
            return {
              ...current,
              lastAttemptResult: result,
              surface: { ...surface, phase: "correct" as const, submitError: undefined },
            };
          }
          // Every graded spoken presentation is spent server-side: the miss is
          // final for this appearance, the diff explains it, and an unresolved
          // card returns later in the lesson at the server's choosing.
          const resolved =
            result.next_lesson?.resolved_count ?? current.resolvedCount ?? 0;
          const total = current.servedCount ?? current.exercises.length;
          return {
            ...current,
            lastAttemptResult: result,
            surface: {
              ...surface,
              diff: result.diff,
              heardTranscript: result.heard_transcript,
              phase: "wrong" as const,
              revealReference: true,
              willReturn: resolved < total,
            },
          };
        });
      })
      .catch((rejection: StudyingAttemptRejection) => {
        if (!active) return;
        if (isStudyingAuthError(rejection)) {
          props.onAuthHold(rejection);
          return;
        }
        if (songIsGone(rejection)) {
          props.onSongGone(rejection);
          return;
        }
        const recordingFailure =
          input.type === "say_it_back"
            ? studyingRecordingFailure(rejection)
            : undefined;
        if (recordingFailure !== undefined) {
          updateSayItBack(exerciseId, (surface, current) => ({
            ...current,
            surface: {
              ...surface,
              phase:
                recordingFailure === "checking"
                  ? "awaiting_result"
                  : recordingFailure === "provider_unknown"
                    ? "blocked"
                    : "idle",
              submitError:
                recordingFailure === "checking"
                  ? undefined
                  : recordingFailure === "provider_unknown"
                    ? STUDY_PROVIDER_REVIEW_MESSAGE
                    : recordingFailure === "too_short"
                      ? STUDY_SHORT_RECORDING_MESSAGE
                      : errorMessage(
                          rejection,
                          "Couldn’t check that. Record it again.",
                        ),
            },
          }));
          return;
        }
        if (
          isStudyAttemptDivergence(attemptErrorStatus(rejection)) &&
          recoverFromDivergence()
        ) {
          return;
        }
        if (input.type === "translation_choice") {
          multipleChoiceSubmissionLocked = false;
          updateMultipleChoice(exerciseId, (surface, current) => ({
            ...current,
            surface: {
              ...surface,
              selectedOptionId: undefined,
              submitError: errorMessage(
                rejection,
                "Couldn’t save. Try again.",
              ),
              submitting: false,
            },
          }));
          return;
        }
        updateSayItBack(exerciseId, (surface, current) => ({
          ...current,
          surface: {
            ...surface,
            phase: "idle" as const,
            submitError: errorMessage(
              rejection,
              "Couldn’t check that. Record it again.",
            ),
          },
        }));
      });
  };

  const submitMultipleChoice = (
    surface: MultipleChoiceSurfaceState,
    selectedOptionId: string,
  ) => {
    if (!active || multipleChoiceSubmissionLocked) return;
    multipleChoiceSubmissionLocked = true;
    updateMultipleChoice(surface.exercise.id, (latest, current) => ({
      ...current,
      surface: { ...latest, submitError: undefined, submitting: true },
    }));
    submitAttempt({
      attempt_number: surface.attemptNumber,
      exercise_id: surface.exercise.id,
      idempotency_key: attemptIdempotencyKey(
        surface.exercise.id,
        surface.attemptNumber,
      ),
      selected_option_id: selectedOptionId,
      session_id: props.payload.session_id,
      type: "translation_choice",
    });
  };

  const beginCapture = (card: SayItBackSurfaceState) => {
    sounds.unlock();
    rotateAttemptIdempotencyKey(card.exercise.id, card.attemptNumber);
    const recorder = props.recorder;
    if (!recorder) {
      updateSayItBack(card.exercise.id, (latest, current) => ({
        ...current,
        surface: {
          ...latest,
          phase: "idle" as const,
          submitError: "This browser can’t record. Try another browser.",
        },
      }));
      return;
    }
    updateSayItBack(card.exercise.id, (latest, current) => ({
      ...current,
      surface: {
        ...latest,
        diff: undefined,
        heardTranscript: undefined,
        phase: "acquiring" as const,
        submitError: undefined,
        willReturn: undefined,
      },
    }));
    void recorder
      .start({
        onInterrupted: (message) => {
          if (!active) return;
          updateSayItBack(card.exercise.id, (latest, current) =>
            latest.phase === "listening" || latest.phase === "acquiring"
              ? {
                  ...current,
                  surface: {
                    ...latest,
                    phase: "idle" as const,
                    submitError: message,
                  },
                }
              : current,
          );
        },
      })
      .then(() => {
        if (!active) return;
        updateSayItBack(card.exercise.id, (latest, current) =>
          latest.phase === "acquiring"
            ? { ...current, surface: { ...latest, phase: "listening" } }
            : current,
        );
      })
      .catch((rejection: StudyingAttemptRejection) => {
        if (!active) return;
        updateSayItBack(card.exercise.id, (latest, current) => ({
          ...current,
          surface: {
            ...latest,
            phase: "idle" as const,
            submitError: errorMessage(
              rejection,
              "This browser can’t record. Try another browser.",
            ),
          },
        }));
      });
  };

  const handlePrimaryAction = () => {
    const surface = lesson().surface;
    if (surface.kind === "multiple_choice") {
      if (surface.result) {
        multipleChoiceSubmissionLocked = false;
        if (surface.result === "wrong" && surface.canRetry) {
          updateMultipleChoice(surface.exercise.id, (latest, current) => ({
            ...current,
            surface: {
              ...latest,
              canRetry: false,
              result: undefined,
              selectedOptionId: undefined,
            },
          }));
          return;
        }
        setLesson((current) =>
          applyServerLesson(current, current.lastAttemptResult ?? {}),
        );
        return;
      }
      if (surface.selectedOptionId && !surface.submitting) {
        submitMultipleChoice(surface, surface.selectedOptionId);
      }
      return;
    }

    if (surface.kind !== "say_it_back") return;
    const card = surface;

    if (card.phase === "wrong" && card.revealReference) {
      // The spent miss is final for this appearance: continue to the
      // server's next card (or completion) from the stored server lesson.
      setLesson((current) =>
        applyServerLesson(current, current.lastAttemptResult ?? {}),
      );
      return;
    }

    if (
      card.phase === "idle" ||
      (card.phase === "wrong" && !card.revealReference)
    ) {
      // A retryable miss behaves exactly like idle: the footer already reads
      // "Record", so pressing it starts the recording rather than costing the
      // learner an extra tap to clear the banner first. Recording terms live
      // in the Privacy Policy accepted at sign-in, so capture starts at once.
      beginCapture(card);
      return;
    }

    if (card.phase === "listening" && props.recorder) {
      const recorder = props.recorder;
      updateSayItBack(card.exercise.id, (latest, current) => ({
        ...current,
        surface: { ...latest, phase: "checking" as const },
      }));
      void recorder
        .stop()
        .then(({ audio, contentType, durationMs }) => {
          if (!active) return;
          if (
            !Number.isSafeInteger(durationMs) ||
            durationMs < STUDY_MIN_RECORDING_DURATION_MS
          ) {
            updateSayItBack(card.exercise.id, (latest, current) => ({
              ...current,
              surface: {
                ...latest,
                phase: "idle",
                submitError: STUDY_SHORT_RECORDING_MESSAGE,
              },
            }));
            return;
          }
          submitAttempt({
            audio,
            audio_duration_ms: durationMs,
            attempt_number: card.attemptNumber,
            content_type: contentType,
            exercise_id: card.exercise.id,
            idempotency_key: attemptIdempotencyKey(
              card.exercise.id,
              card.attemptNumber,
            ),
            session_id: props.payload.session_id,
            type: "say_it_back",
          });
        })
        .catch((rejection: StudyingAttemptRejection) => {
          if (!active) return;
          updateSayItBack(card.exercise.id, (latest, current) => ({
            ...current,
            surface: {
              ...latest,
              phase: "idle" as const,
              submitError: errorMessage(
                rejection,
                "Couldn’t check that. Record it again.",
              ),
            },
          }));
        });
    }
  };

  const handleOptionSelect = (optionId: string) => {
    const surface = lesson().surface;
    if (
      !active ||
      multipleChoiceSubmissionLocked ||
      surface.kind !== "multiple_choice" ||
      surface.result ||
      surface.submitting
    )
      return;
    // Selecting an answer submits immediately, matching the legacy flow where
    // the tap unlocks feedback and records the attempt in one gesture.
    sounds.unlock();
    updateMultipleChoice(surface.exercise.id, (latest, current) => ({
      ...current,
      surface: {
        ...latest,
        selectedOptionId: optionId,
        submitError: undefined,
      },
    }));
    submitMultipleChoice({ ...surface, selectedOptionId: optionId }, optionId);
  };

  // Capture cannot outlive this surface: disposal stops any live recording
  // and invalidates permission still being granted.
  onCleanup(() => {
    active = false;
    clearTimeout(correctTimer);
    void props.recorder?.cancel?.();
    if (!props.feedback) sounds.dispose();
  });

  const trivia = lessonTrivia(props, props.payload);
  const question = createMemo(() => {
    if (!trivia?.current()) return;
    const state = lesson();
    if (state.surface.kind === "say_it_back" && state.surface.phase === "idle")
      return trivia.question(lessonProgressOf(state).resolvedCount);
  });

  // Separate controls keep a stale Skip or Next from becoming Record.
  function renderTrivia(card: StudyTrivia["questions"][number]) {
    const [choice, select] = createSignal<string>();
    let dismissed = false;
    const state = (): MultipleChoiceSurfaceState => ({
      kind: "multiple_choice", trivia: true, attemptNumber: 1,
      exercise: {
        id: card.id, lineNumber: 0, maxAttempts: 1, question: triviaText("question"),
        prompt: card.prompt, options: card.options, correctOptionId: card.correctOptionId,
      },
      selectedOptionId: choice(),
      result: choice() ? (choice() === card.correctOptionId ? "correct" : "wrong") : undefined,
    });
    return (
      <StudyingSurface
        lessonProgress={lessonProgressOf(lesson())}
        onExit={props.onExit}
        rewardLabel={props.payload.reward_label}
        state={state()}
        onOptionSelect={id => select(previous => previous ?? id)}
        onPrimaryAction={() => {
          if (!active || dismissed || question() !== card) return;
          dismissed = true;
          trivia?.advance(lessonProgressOf(lesson()).resolvedCount);
        }}
      />
    );
  }

  const completed = () => {
    const surface = lesson().surface;
    return props.renderComplete && surface.kind === "complete"
      ? surface
      : undefined;
  };

  const answerBeingChecked = () => {
    const surface = lesson().surface;
    return surface.kind === "say_it_back" && surface.phase === "awaiting_result";
  };

  const recordingUnknown = () => {
    const surface = lesson().surface;
    return surface.kind === "say_it_back" && surface.phase === "blocked";
  };

  const checkingWords = () => checkingAnswerWords();

  return (
    <>
      <Show
        when={answerBeingChecked()}
        fallback={
          <Show
            when={recordingUnknown()}
            fallback={
              <Show
                when={completed()}
                fallback={
                  <Show when={question()} keyed fallback={
                    <StudyingSurface
                      lessonProgress={lessonProgressOf(lesson())}
                      onExit={props.onExit}
                      onKaraoke={props.onKaraoke}
                      onOptionSelect={handleOptionSelect}
                      onPrimaryAction={handlePrimaryAction}
                      onStudyAgain={props.onStudyAgain}
                      rewardLabel={props.payload.reward_label}
                      rewardSlot={
                        <>
                          <Show when={props.restartError}>
                            <Type
                              as="p"
                              class="text-destructive-text"
                              role="alert"
                              variant="caption"
                            >
                              {props.restartError}
                            </Type>
                          </Show>
                          {props.rewardSlot}
                        </>
                      }
                      state={lesson().surface}
                    />
                  }>
                    {renderTrivia}
                  </Show>
                }
              >
                {(result) =>
                  props.renderComplete!(result(), {
                    studyAgain: () => props.onStudyAgain?.(),
                    get restartError() {
                      return props.restartError;
                    },
                  })
                }
              </Show>
            }
          >
            <ActivityStatusShell
              title="Couldn’t load your result"
              description={STUDY_PROVIDER_REVIEW_MESSAGE}
              tone="blocked"
              error
              exitIcon="close"
              exitLabel="Exit study"
              onExit={props.onExit}
              progressMax={lessonProgressOf(lesson()).totalCount}
              progressValue={lessonProgressOf(lesson()).resolvedCount}
              progressTone="success"
              rewardLabel={props.payload.reward_label}
              rewardPresentation="badge"
              primaryAction={
                props.onStudyAgain
                  ? { label: "New lesson", onClick: props.onStudyAgain }
                  : undefined
              }
              notice={props.restartError}
            />
          </Show>
        }
      >
        <ActivityStatusShell
          title={checkingWords().title}
          description={checkingWords().page}
          tone="waiting"
          exitIcon="close"
          exitLabel="Exit study"
          onExit={props.onExit}
          progressMax={lessonProgressOf(lesson()).totalCount}
          progressValue={lessonProgressOf(lesson()).resolvedCount}
          progressTone="success"
          rewardLabel={props.payload.reward_label}
          rewardPresentation="badge"
          primaryAction={{
            label: checkingWords().action,
            onClick: props.onReload,
          }}
        />
      </Show>
    </>
  );
}

export function StudyingRouteView(props: StudyingRouteViewProps) {
  let active = true;
  let generation = 0;
  onCleanup(() => {
    active = false;
    generation += 1;
  });
  const [payload, setPayload] = createSignal<StudyingLessonPayload>();
  const [loadError, setLoadError] =
    createSignal<StudyingAttemptRejection | null>(null);
  const [loading, setLoading] = createSignal(true);
  /** Only a new lesson goes on from here, also after a failed start of one. */
  const [lessonClosed, setLessonClosed] = createSignal(false);
  const [authRequired, setAuthRequired] = createSignal(false);
  const restartError = () =>
    loadError() && !loading()
      ? "That didn’t work. Try again."
      : undefined;
  const [authDescription, setAuthDescription] = createSignal<string>();
  const holdForAuth = (rejection: StudyingAttemptRejection) => {
    // Carry only an allowlisted nonprivate reason across the authority mask.
    // Never preserve a response message, lesson body or disposed page action.
    setAuthDescription(
      rejection.code === "study_account_changed"
        ? "This changed. Reload to continue."
        : undefined,
    );
    setAuthRequired(true);
    setPayload(undefined);
    setLoadError(null);
    void props.recorder?.cancel?.();
    props.onAuthRequired?.();
    recheckIfForbidden(rejection);
    const refine = rejection.afterAuthMask,
      revision = generation;
    if (refine) {
      // The private view, capture and actions are already invalidated. Defer
      // decoding until the next task so body latency can never gate the mask.
      setTimeout(() => {
        if (!active || !authRequired() || revision !== generation) return;
        void refine()
          .then((code) => {
            if (
              active &&
              authRequired() &&
              revision === generation &&
              code === "study_account_changed"
            )
              setAuthDescription(
                "This changed. Reload to continue.",
              );
          })
          .catch(() => {});
      }, 0);
    }
  };
  let requestPending = false;
  const markSongGone = (rejection: StudyingAttemptRejection) => {
    generation += 1;
    requestPending = false;
    setPayload(undefined);
    setLoading(false);
    setLessonClosed(false);
    setLoadError(rejection);
    void props.recorder?.cancel?.();
  };
  const load = (restart = false) => {
    if (requestPending) return;
    requestPending = true;
    if (restart) props.onStudyAgain?.();
    const revision = ++generation;
    setLoading(true);
    setLoadError(null);
    // Keep the original completed/expired surface while an explicit restart
    // is pending. Only an accepted replacement may replace its identity.
    if (!restart) setPayload(undefined);
    void (
      restart && props.client.restartLesson
        ? props.client.restartLesson()
        : props.client.loadLesson(props.postId)
    )
      .then((next) => {
        if (!active || revision !== generation) return;
        setLessonClosed(false);
        setPayload(next);
      })
      .catch((rejection: StudyingAttemptRejection) => {
        if (!active || revision !== generation) return;
        if (isStudyingAuthError(rejection)) {
          holdForAuth(rejection);
          return;
        }
        if (songIsGone(rejection)) {
          markSongGone(rejection);
          return;
        }
        if (lessonIsClosed(rejection)) setLessonClosed(true);
        setLoadError(rejection);
      })
      .finally(() => {
        if (active && revision === generation) {
          requestPending = false;
          setLoading(false);
        }
      });
  };
  if (typeof window !== "undefined")
    queueMicrotask(() => {
      if (active) load();
    });

  return (
    <main class="min-h-dvh bg-background text-foreground focus:outline-none" tabindex={-1}>
      <h1 class="sr-only">Study session</h1>
      <Show
        when={!authRequired()}
        fallback={isCheckingAccountRestricted() ? (props.loadingSlot ?? <StudyRouteLoadingState label="Loading study" onExit={props.onExit} />) : (
          <StudyAuthRequiredState
            ctaLabel="Sign in"
            description={isAccountRestricted() ? undefined : authDescription()}
            onConnect={isAccountRestricted() ? undefined : props.onConnect}
            onExit={props.onExit}
            title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to study"}
          />
        )}
      >
      <Show
        when={payload()}
        keyed
        fallback={
          <Show
            when={!loading()}
            fallback={
              props.loadingSlot ?? (
                <StudyRouteLoadingState label="Loading study" onExit={props.onExit} />
              )
            }
          >
            <Show
              when={!songIsGone(loadError())}
              fallback={
                <ActivityStatusShell
                  title={songGoneWords().title}
                  tone="calm"
                  exitIcon="close"
                  exitLabel="Exit study"
                  onExit={props.onExit}
                  primaryAction={
                    props.onExit
                      ? { label: songGoneWords().action, onClick: props.onExit }
                      : undefined
                  }
                />
              }
            >
              <StudyRouteLoadFailureState
                description={
                  lessonIsClosed(loadError())
                    ? closedLessonWords().page
                    : errorMessage(
                        loadError(),
                        (loadError() as unknown) instanceof TypeError
                          ? "Check your connection."
                          : "",
                      )
                }
                onGoHome={props.onExit}
                onRetry={() => load(lessonClosed())}
                retryLabel={lessonClosed() ? closedLessonWords().action : undefined}
                title={
                  lessonIsClosed(loadError())
                    ? closedLessonWords().title
                    : "Couldn’t load this lesson"
                }
              />
            </Show>
          </Show>
        }
      >
        {(loaded) => (
          <Show
            when={!loaded.locked}
            fallback={
              <StudyingSurface
                onExit={props.onExit}
                onPrimaryAction={props.onExit}
                rewardLabel={loaded.reward_label}
                state={lockedSurface(loaded.price_label)}
              />
            }
          >
            <Show
              when={!loaded.expired}
              fallback={
                <ActivityStatusShell
                  title="This lesson has ended"
                  label="Expired Study session"
                  description={
                    loaded.resolved_count !== undefined &&
                    loaded.served_count !== undefined
                      ? `You finished ${loaded.resolved_count} of ${loaded.served_count} cards.`
                      : "This isn’t here."
                  }
                  tone="blocked"
                  exitIcon="close"
                  exitLabel="Exit study"
                  onExit={props.onExit}
                  progressMax={loaded.served_count}
                  progressValue={loaded.resolved_count}
                  progressTone="success"
                  rewardLabel={loaded.reward_label}
                  rewardPresentation="badge"
                  primaryAction={{ label: "New lesson", onClick: () => load(true) }}
                  notice={restartError()}
                />
              }
            >
              <LoadedStudyingLesson
                {...props}
                onAuthHold={holdForAuth}
                onSongGone={markSongGone}
                restartError={restartError()}
                onStudyAgain={() => load(true)}
                onReload={() => load()}
                payload={loaded}
              />
            </Show>
          </Show>
        )}
      </Show>
    </Show>
    </main>
  );
}
