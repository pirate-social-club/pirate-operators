import { STUDY_SPEECH_BUSY_MESSAGE } from "./studying-recording-policy.ts";
import type { StudyAttempt } from "../../../../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../../../../packages/study/lesson.ts";
import { STUDY_MAX_TAKES } from "../../../../packages/study/lesson.ts";
import type { StudyClient } from "./client.ts";
import { songIsGone } from "./closed-lesson.ts";
import type {
  StudyingAttemptResult,
  StudyingServerExercise,
} from "./presentation/studying-model.ts";
import type {
  StudyingClient,
  StudyingLessonPayload,
} from "./studying-route-model.ts";

/** Maps facts, never grades, advances a queue, or manufactures qualification. */
export function operatorStudyPayload(
  value: StudyLesson,
): StudyingLessonPayload {
  const current = value.current;
  const checking =
    current &&
    current.takeNumber <= STUDY_MAX_TAKES &&
    (current.attempt?.state === "ready" ||
      current.attempt?.state === "assessing");
  const blocked =
    current &&
    !checking &&
    (current.attempt?.state === "uncertain" ||
      current.takeNumber > STUDY_MAX_TAKES);
  const exercises: StudyingServerExercise[] = current
    ? [
        {
          id: current.line.lineId,
          type: "say_it_back",
          // No source ordinal is provided by this protocol. This field is not rendered.
          line_index: -1,
          max_attempts: STUDY_MAX_TAKES,
          presentation_count: current.presentationNumber - 1,
          prompt_text: current.line.text,
          reference_text: current.line.text,
        },
      ]
    : [];
  if (value.status === "active" && !current)
    throw new Error(
      "The saved lesson has no current card. Check its status before recording.",
    );
  return {
    post_id: value.song.postId,
    session_id: value.lessonId,
    correct_count: value.progress.firstPassCorrect,
    resolved_count: value.progress.resolved,
    served_count: value.progress.total,
    expired: value.status === "expired" || value.status === "abandoned",
    exercises,
    spoken_submission: checking
      ? {
          state: "checking",
          session_item_id: current.line.lineId,
          attempt_number: current.presentationNumber,
          next_action: "check_again",
        }
      : blocked
        ? {
            state: "provider_outcome_unknown",
            session_item_id: current.line.lineId,
            attempt_number: current.presentationNumber,
            next_action: "operator_review",
          }
        : null,
  };
}

const checkingInProgress = () =>
  Object.assign(new Error("Still working. Try again in a moment."), {
    status: 409,
    details: {
      reason_code: "study_answer_checking",
      next_action: "check_again",
    },
  });
const reviewRequired = () =>
  Object.assign(new Error("Still working. Try again in a moment."), {
    status: 409,
    details: {
      reason_code: "study_provider_outcome_unknown",
      next_action: "operator_review",
    },
  });
/** The browser reports that a request never completed. Any answer from the
 * service, including a refusal, is a different error. */
const neverCompleted = (error: unknown) => error instanceof TypeError;
/** Nothing was reserved by an answer and no audio was sent, so nothing is in
 * doubt at the speech service. Not a status and not a provider outcome: the
 * card stays as it was and the learner may try again. */
const notSent = () =>
  Object.assign(new Error("Couldn’t save. Try again."), {
    code: "study_answer_not_sent",
  });
const refused = (message: string) =>
  Object.assign(new Error(message), {
    status: 409,
    details: {
      reason_code: "study_provider_refused",
      next_action: "record_again",
    },
  });

export function operatorStudyResult(
  result: StudyLessonSubmission,
): StudyingAttemptResult {
  const { attempt, lesson } = result;
  if (attempt.state === "unavailable")
    throw refused(
      attempt.failure === "speech_member_daily_limit_reached" ||
        attempt.failure === "speech_budget_exhausted"
        ? "Practice is used up today. Try again tomorrow."
        : lesson.speechRetryAfter
        ? STUDY_SPEECH_BUSY_MESSAGE
        : "Couldn’t check that. Record it again.",
    );
  // The server reads an upload body before claiming assessing. A ready
  // readback can race that still-live upload; it proves no provider refusal.
  if (attempt.state === "ready" || attempt.state === "assessing")
    throw checkingInProgress();
  if (attempt.state !== "assessed" || !attempt.grade) throw reviewRequired();
  const grade = attempt.grade;
  const next = operatorStudyPayload(lesson);
  if (next.spoken_submission?.state === "checking") throw checkingInProgress();
  if (next.spoken_submission) throw reviewRequired();
  return {
    attempt_state: "spent",
    attempts_remaining: 0,
    outcome: grade.rerecordReason
      ? "ungraded_rerecord"
      : grade.correct
        ? "correct"
        : "incorrect",
    heard_transcript: grade.heardTranscript,
    match_kind: grade.matchKind,
    ...(grade.matched && grade.missing && grade.extra && grade.substituted
      ? {
          diff: {
            match_kind: grade.matchKind,
            matched: grade.matched,
            missing: grade.missing,
            extra: grade.extra,
            substituted: grade.substituted,
          },
        }
      : {}),
    next_lesson: {
      exercises: next.exercises,
      resolved_count: next.resolved_count,
      expired: next.expired,
    },
    session: {
      status: lesson.status,
      first_pass_correct_count: lesson.progress.firstPassCorrect,
    },
  };
}

/** Source controller seam over the owned decentralized lesson port. A failed
 * upload is reconciled on the SAME lesson/attempt. Admission remains server-owned.
 */
export interface OperatorStudyingClient extends StudyingClient {
  dispose(): void;
}
export function createOperatorStudyingClient(
  client: StudyClient,
  onLesson?: (lesson: StudyLesson) => void,
  options: { isActive?: () => boolean; onLoading?: () => void } = {},
): OperatorStudyingClient {
  let lesson: StudyLesson | undefined;
  let pending: Promise<StudyingAttemptResult> | undefined;
  let pendingInput: Parameters<StudyingClient["submitAttempt"]>[0] | undefined;
  let reconciliationRequired = false;
  let active = true,
    generation = 0;
  let unresolvedUpload:
    | {
        lessonId: string;
        attemptId: string;
        input: Parameters<StudyingClient["submitAttempt"]>[0];
      }
    | undefined;
  /** A ready attempt the service reserved for this adapter's request whose
   * answer never arrived, before any audio was sent. Only this adapter knows
   * no upload was started, so only it may open that attempt again; a fresh
   * adapter still holds any ready attempt it finds. */
  let reservedUnanswered: { lessonId: string; attemptId: string } | undefined;
  const ownReservation = (value: StudyLesson) =>
    !!reservedUnanswered &&
    !unresolvedUpload &&
    value.status === "active" &&
    value.lessonId === reservedUnanswered.lessonId &&
    value.current?.attempt?.state === "ready" &&
    value.current.attempt.attemptId === reservedUnanswered.attemptId;
  const ensureCurrent = (revision = generation) => {
    if (!active || options.isActive?.() === false || revision !== generation)
      throw Object.assign(new Error("This changed. Reload to continue."), {
        code: "study_view_closed",
      });
  };
  const remember = (value: StudyLesson, revision = generation) => {
    ensureCurrent(revision);
    lesson = value;
    if (unresolvedUpload?.lessonId === value.lessonId) {
      const known =
        value.lastAttempt?.attemptId === unresolvedUpload.attemptId
          ? value.lastAttempt
          : value.current?.attempt?.attemptId === unresolvedUpload.attemptId
            ? value.current.attempt
            : null;
      if (
        value.status !== "active" ||
        known?.state === "unavailable" ||
        (known?.state === "assessed" && known.grade)
      )
        unresolvedUpload = undefined;
    }
    if (!ownReservation(value)) reservedUnanswered = undefined;
    onLesson?.(value);
    ensureCurrent(revision);
    const payload = operatorStudyPayload(value);
    if (ownReservation(value)) payload.spoken_submission = null;
    // Retain the original audio/attempt marker across reloads. Never enable
    // replacement audio merely because this read still says ready or omits it.
    if (
      unresolvedUpload &&
      payload.exercises[0] &&
      value.status === "active" &&
      payload.spoken_submission?.state !== "checking"
    )
      payload.spoken_submission = {
        state: "provider_outcome_unknown",
        session_item_id: payload.exercises[0].id,
        attempt_number: value.current!.presentationNumber,
        next_action: "operator_review",
      };
    return payload;
  };
  async function reconcile(
    attemptId: string | undefined,
    revision: number,
    /** Set only when the request that reserves the attempt itself failed:
     * its error, and the card it tried to reserve. */
    reservation?: { error: unknown; card: StudyLesson },
  ): Promise<StudyingAttemptResult> {
    let saved: StudyLesson;
    try {
      saved = await client.refresh();
    } catch (error) {
      ensureCurrent(revision);
      if (
        (error as { status?: number }).status === 401 ||
        (error as { status?: number }).status === 403 ||
        (error as { code?: string }).code === "study_account_changed" ||
        songIsGone(error)
      )
        throw error;
      // Offline from the first request: the reservation never completed, no
      // audio left this device, and the read-back never completed either.
      // An upload that was started is never excused this way.
      if (neverCompleted(reservation?.error) && neverCompleted(error))
        throw notSent();
      reconciliationRequired = true;
      throw reviewRequired();
    }
    ensureCurrent(revision);
    // The reservation's answer was lost, but the read-back shows the same card
    // with no attempt or with a ready one: the service may have reserved, and
    // no audio left this adapter. The learner may try again; the service
    // returns the same attempt for the same card and take. An attempt the
    // service is assessing, or has assessed, keeps the existing hold.
    const card = reservation?.card.current;
    const found = saved.current;
    if (
      reservation &&
      neverCompleted(reservation.error) &&
      !unresolvedUpload &&
      card &&
      found &&
      saved.status === "active" &&
      saved.lessonId === reservation.card.lessonId &&
      found.line.lineId === card.line.lineId &&
      found.presentationNumber === card.presentationNumber &&
      found.takeNumber === card.takeNumber &&
      (!found.attempt || found.attempt.state === "ready")
    ) {
      reservedUnanswered = found.attempt
        ? { lessonId: saved.lessonId, attemptId: found.attempt.attemptId }
        : undefined;
      remember(saved, revision);
      throw notSent();
    }
    remember(saved, revision);
    const prior =
      attemptId &&
      (saved.lastAttempt?.attemptId === attemptId
        ? saved.lastAttempt
        : saved.current?.attempt?.attemptId === attemptId
          ? saved.current.attempt
          : null);
    if (prior) return operatorStudyResult({ lesson: saved, attempt: prior });
    // Readback proved queue state, not this dispatch's outcome. Reload without
    // inventing a grade or reserving another attempt.
    throw Object.assign(new Error("Your saved lesson was refreshed."), {
      status: 409,
    });
  }
  return {
    dispose() {
      active = false;
      generation += 1;
      lesson = undefined;
      unresolvedUpload = undefined;
      reservedUnanswered = undefined;
      pendingInput = undefined;
    },
    async loadLesson() {
      ensureCurrent();
      const revision = ++generation;
      options.onLoading?.();
      ensureCurrent(revision);
      const value =
        lesson || reconciliationRequired
          ? await client.refresh()
          : await client.load();
      reconciliationRequired = false;
      return remember(value, revision);
    },
    async restartLesson() {
      ensureCurrent();
      if (
        pending ||
        (lesson?.status === "active" &&
          !ownReservation(lesson) &&
          (lesson.current?.attempt?.state === "ready" ||
            lesson.current?.attempt?.state === "assessing"))
      )
        throw checkingInProgress();
      const revision = ++generation;
      options.onLoading?.();
      ensureCurrent(revision);
      try {
        const value = await client.restart();
        ensureCurrent(revision);
        // restart() has authoritatively closed the old lesson before creating
        // this one. Only that explicit action may leave an unresolved lesson.
        if (
          unresolvedUpload?.lessonId === value.lessonId &&
          value.status === "active"
        )
          throw reviewRequired();
        unresolvedUpload = undefined;
        reservedUnanswered = undefined;
        reconciliationRequired = false;
        return remember(value, revision);
      } catch (error) {
        ensureCurrent(revision);
        if (!songIsGone(error)) reconciliationRequired = true;
        throw error;
      }
    },
    submitAttempt(input) {
      try {
        ensureCurrent();
      } catch (error) {
        return Promise.reject(error);
      }
      if (pending)
        return pendingInput === input
          ? pending
          : Promise.reject(reviewRequired());
      if (reconciliationRequired || unresolvedUpload)
        return Promise.reject(
          lesson?.current?.attempt?.state === "ready" ||
            lesson?.current?.attempt?.state === "assessing"
            ? checkingInProgress()
            : reviewRequired(),
        );
      if (input.type !== "say_it_back")
        return Promise.reject(
          Object.assign(
            new Error(
              "Not available here.",
            ),
            { code: "study_translation_unavailable" },
          ),
        );
      const current = lesson;
      if (
        !current?.current ||
        input.session_id !== current.lessonId ||
        input.exercise_id !== current.current.line.lineId ||
        input.attempt_number !== current.current.presentationNumber
      )
        return Promise.reject(
          Object.assign(
            new Error("This changed. Reload to continue."),
            { status: 409 },
          ),
        );
      if (
        (current.current.attempt?.state === "ready" &&
          !ownReservation(current)) ||
        current.current.attempt?.state === "assessing"
      )
        return Promise.reject(checkingInProgress());
      if (
        current.current.attempt?.state === "uncertain" ||
        current.current.takeNumber > STUDY_MAX_TAKES
      )
        return Promise.reject(reviewRequired());
      const run = async () => {
        const revision = generation;
        let opened: StudyAttempt | undefined;
        let result: StudyLessonSubmission;
        try {
          opened = (await client.open(current)).attempt;
          ensureCurrent(revision);
          if (opened.state === "assessing")
            return reconcile(opened.attemptId, revision);
          if (opened.state === "uncertain")
            throw reviewRequired();
          if (opened.state === "assessed")
            return reconcile(opened.attemptId, revision);
          reservedUnanswered = undefined;
          unresolvedUpload = {
            lessonId: current.lessonId,
            attemptId: opened.attemptId,
            input,
          };
          result = await client.submit(
            current.lessonId,
            opened.attemptId,
            input.audio,
            input.audio_duration_ms,
          );
        } catch (error) {
          ensureCurrent(revision);
          if (
            (error as { status?: number }).status === 401 ||
            (error as { status?: number }).status === 403 ||
            (error as { code?: string }).code === "study_account_changed" ||
            songIsGone(error)
          )
            throw error;
          // The service says so before it reserves anything, and no audio was
          // sent: the card stays as it was, with these words on it.
          const refusal = (error as { code?: string }).code;
          if (!opened && (refusal === "study_recording_unavailable" || refusal === "study_speech_retry_later"))
            throw Object.assign(new Error((error as Error).message), { code: refusal });
          return reconcile(
            opened?.attemptId,
            revision,
            opened ? undefined : { error, card: current },
          );
        }
        ensureCurrent(revision);
        if (
          result.lesson.lessonId !== current.lessonId ||
          result.attempt.attemptId !== opened!.attemptId
        )
          throw reviewRequired();
        if (
          result.attempt.state === "unavailable" ||
          (result.attempt.state === "assessed" && result.attempt.grade)
        )
          unresolvedUpload = undefined;
        remember(result.lesson, revision);
        return operatorStudyResult(result);
      };
      pendingInput = input;
      pending = run().finally(() => {
        pending = undefined;
        pendingInput = undefined;
      });
      return pending;
    },
  };
}
