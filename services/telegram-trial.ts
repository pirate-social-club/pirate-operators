import { canonical, digest } from "../packages/protocol/index.ts";
import {
  STUDY_POLICY,
  type StudyAttempt,
} from "../packages/study/contracts.ts";
import {
  closeStudyLesson,
  consumeLessonGrade,
  newLesson,
} from "../packages/study/lesson.ts";
import {
  normalizeStudyLineText,
  selectStudyLessonLines,
  type StudyLinePractice,
} from "../packages/study/line-selection.ts";
import type { TelegramSpeechJob } from "./telegram-speech.ts";
import {
  TELEGRAM_HISTORY_MS,
  TELEGRAM_OPEN_MS,
  actorKey,
  sameActor,
  telegramCheck,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import type {
  TelegramCatalogPort,
  TelegramEndedLesson,
  TelegramLessonView,
  TelegramTrialRecord,
} from "../packages/telegram/study-contracts.ts";
import { TelegramGrants } from "./telegram-grants.ts";
import {
  releasedTelegramGrading,
  type TelegramGrade,
  type TelegramTrialGradingPort,
} from "../packages/telegram/grading.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { readTelegramSpeechJob } from "./telegram-job-privacy.ts";
import { type TelegramTrialDebit, trialDebitKey, trialExhaustedKey, trialQuotaKey } from "./telegram-trial-quota.ts";

const practiceFresh = (row: StudyLinePractice | undefined, now: number) =>
  typeof row?.lastPractisedAt === "number" &&
  now <= row.lastPractisedAt + TELEGRAM_HISTORY_MS;

/** What an installed site allows one guest. */
export const TELEGRAM_GUEST_LIMITS = {
  perUserDailySpeech: 30,
  maxOpenLessons: 1,
} as const;

/** Guest lessons have their own table namespace and never call an account,
 * publication, qualification or reward writer. The established queue and
 * published-line selector remain independently owned packages/study imports. */
export class TelegramTrialLessons {
  readonly grants: TelegramGrants;
  readonly catalog: TelegramCatalogPort;
  readonly limits: { perUserDailySpeech: number; maxOpenLessons: number };
  readonly grading: TelegramTrialGradingPort;
  constructor(
    grants: TelegramGrants,
    catalog: TelegramCatalogPort,
    limits: { perUserDailySpeech: number; maxOpenLessons: number },
    grading = releasedTelegramGrading,
  ) {
    this.grants = grants;
    this.catalog = catalog;
    this.limits = limits;
    this.grading = grading;
    telegramCheck(
      Number.isSafeInteger(limits.perUserDailySpeech) &&
        limits.perUserDailySpeech > 0 &&
        limits.perUserDailySpeech <= 100 &&
        Number.isSafeInteger(limits.maxOpenLessons) &&
        limits.maxOpenLessons > 0 &&
        limits.maxOpenLessons <= 10,
      "telegram_trial_limits_required",
    );
  }
  private key(actor: ChatActor, id: string) {
    return `trial:${actorKey(actor)}:${id}`;
  }
  record(actor: ChatActor, id: string) {
    this.grants.binding(actor);
    const record = this.grants.store.get<TelegramTrialRecord>(
      this.key(actor, id),
    );
    telegramCheck(record, "telegram_lesson_not_found", 404);
    telegramCheck(
      record.historyDeletedAt === null,
      "telegram_history_expired",
      410,
    );
    telegramCheck(
      record.actor.communityId === actor.communityId &&
        record.actor.botId === actor.botId &&
        record.actor.userId === actor.userId,
      "telegram_lesson_not_found",
      404,
    );
    return record;
  }
  view(record: TelegramTrialRecord): TelegramLessonView {
    const state = record.state,
      current =
        state.currentIndex === null ? null : state.items[state.currentIndex];
    return {
      id: record.id,
      mode: "trial",
      songKey: record.songKey,
      status: state.status,
      revision: record.revision,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      prompt: current
        ? {
            key: digest([
              record.id,
              record.revision,
              current.line.lineId,
              state.presentationCount + 1,
              state.takeNumber,
            ]),
            line: current.line,
            presentation: state.presentationCount + 1,
            take: state.takeNumber,
          }
        : null,
      progress: {
        total: state.items.length,
        resolved: state.items.filter((i) => i.resolved).length,
      },
      score:
        state.status === "completed"
          ? Math.round(
              (100 *
                state.items.filter((i) => i.firstPassOutcome === "correct")
                  .length) /
                state.items.length,
            )
          : null,
    };
  }
  /** Match a returned result while the original prompt and attempt still
   * exist. Closing can retire a final result but must never award it. */
  returnedGrade(record: TelegramTrialRecord) {
    const { actor, id: lesson, state } = record;
    const id = state.currentAttemptId, store = this.grants.store;
    if (!id || state.status !== "active" ||
        store.get(`return-assessed:${id}`) !== this.key(actor, lesson) ||
        store.get(`lesson-pending:${actorKey(actor)}:${lesson}`) !== id)
      return;
    const view = this.view(record);
    const key = `speech-job:${id}`;
    const job = readTelegramSpeechJob<TelegramStudyWork>(store, key);
    const debit = store.get<TelegramTrialDebit>(trialDebitKey(id));
    if (
      !job || (job.state !== "assessed" && job.state !== "settling") || job.id !== id || job.lessonId !== lesson ||
      job.mode !== "trial" || job.grant !== null || job.retryOnRefusal ||
      job.actor?.communityId !== actor.communityId || job.actor.botId !== actor.botId ||
      job.actor.userId !== actor.userId || job.actor.chatId !== actor.chatId ||
      !debit?.actor || !sameActor(debit.actor, job.actor) || debit.lessonId !== lesson ||
      !Number.isSafeInteger(debit.day) || debit.day !== job.reservedDay
    ) return;

    // The job reader validates the stored grade. A state label on its own
    // says nothing about the submission or its result.
    const { grade, resolution, acceptedAt, finishedAt } = job;
    if (
      !grade || grade.correct !== (grade.matchKind !== "none") ||
      grade.policyRevision !== record.policy || job.policy !== record.policy ||
      job.submissionStarted !== true || !job.reservation?.started || job.failure !== null ||
      resolution?.state !== "succeeded" || !/^0x[0-9a-f]{64}$/.test(resolution.evidenceDigest) ||
      !Number.isSafeInteger(acceptedAt) || acceptedAt < view.startedAt ||
      finishedAt === null || !Number.isSafeInteger(finishedAt) ||
      finishedAt < acceptedAt || finishedAt > this.grants.now() ||
      finishedAt >= view.startedAt + TELEGRAM_OPEN_MS
    ) return;

    const prompt = view.prompt;
    if (
      !prompt || job.songKey !== view.songKey || job.promptKey !== prompt.key ||
      job.presentation !== prompt.presentation || job.take !== prompt.take ||
      canonical(job.expected ?? null) !== canonical(prompt) ||
      canonical(job.line ?? null) !== canonical(prompt.line)
    ) return;
    return job;
  }
  reconcile(record: TelegramTrialRecord): TelegramTrialRecord {
    return this.grants.store.transaction(() => {
      const actor = record.actor,
        id = record.id;
      if (record.state.currentAttemptId) {
        const pending = this.grants.store.get<TelegramSpeechJob>(
          `speech-job:${record.state.currentAttemptId}`,
        );
        if (pending?.state === "cancelled") {
          record = {
            ...record,
            state: { ...record.state, currentAttemptId: null },
          };
          this.grants.store.set(this.key(actor, id), record);
        }
      }
      if (
        record.state.status === "active" &&
        this.grants.now() >= record.state.startedAt + TELEGRAM_OPEN_MS
      ) {
        record = this.close(
          record,
          record.state.startedAt + TELEGRAM_OPEN_MS,
          "open_limit",
        );
      }
      return record;
    });
  }
  private close(
    record: TelegramTrialRecord,
    at: number,
    reason: "left" | "open_limit",
  ): TelegramTrialRecord {
    const closed: TelegramTrialRecord = {
      ...record,
      revision: record.revision + 1,
      state: closeStudyLesson(
        record.state,
        "abandoned",
        at,
        new Set(
          record.state.currentAttemptId
            ? [record.state.items[record.state.currentIndex!].line.lineId]
            : [],
        ),
        reason,
      ),
    };
    const saved = this.returnedGrade(record);
    if (saved?.state === "assessed") {
      // Cancel only application, preserving the outcome, finish time and debit until expiry.
      this.grants.store.set(`speech-job:${saved.id}`, {
        ...saved, state: "cancelled", voice: null,
      });
      this.grants.store.delete(`return-assessed:${saved.id}`);
    } else if (saved?.state === "settling") {
      // Only here can we still match the original prompt and attempt.
      // Leave the job and its return marker intact across further copies.
      closed.closedReceiptAttemptId = saved.id;
    }
    this.grants.store.set(this.key(record.actor, record.id), closed);
    return closed;
  }
  /** Ends an open lesson. An answer still waiting for its grade is cancelled by
   * its own next step, which finds the lesson closed or no longer current. */
  end(actor: ChatActor, id: string): TelegramEndedLesson | null {
    return this.grants.store.transaction(() => {
      const record = this.reconcile(this.record(actor, id));
      if (record.state.status !== "active") return null;
      this.close(record, this.grants.now(), "left");
      return { answerWaiting: record.state.currentAttemptId !== null };
    });
  }
  /** What the lesson this request started has ended. A repeated request gets
   * the same answer. */
  replaced(actor: ChatActor, requestId: string) {
    const id = this.grants.store.get<string>(
      `trial-request:${actorKey(actor)}:${requestId}`,
    );
    if (!id) return null;
    const record = this.record(actor, id);
    // A selection that finished this lesson did not replace another one.
    return record.state.status === "completed" ? null : (record.replaced ?? null);
  }
  get(actor: ChatActor, id: string) {
    return this.view(this.reconcile(this.record(actor, id)));
  }
  /** Starts a lesson, or goes on with the open one of the same song. At the
   * limit the oldest open lesson of another song ends. `commit` runs in the
   * same transaction, so if it throws, no lesson has ended or started. */
  async start(
    actor: ChatActor,
    songKey: string,
    requestId: string,
    commit: (view: TelegramLessonView) => TelegramLessonView = (view) => view,
  ) {
    this.grants.binding(actor);
    const song = await this.catalog.song(actor, songKey, null);
    telegramCheck(
      song.song.communityId === actor.communityId,
      "telegram_wrong_community",
      403,
    );
    // Guest practice history mirrors the web selection input: every assessed
    // attempt counts once per line, so later lessons prefer unpractised lines.
    // Rows older than 30 days without practice are not read.
    const now = this.grants.now();
    const history = this.grants.store
      .entries<StudyLinePractice>(
        `trial-practice:${actorKey(actor)}:${digest([songKey])}:`,
      )
      .map((row) => row.value)
      .filter((row) => practiceFresh(row, now));
    const lines = selectStudyLessonLines(
      song.song,
      await this.catalog.lines(song.song),
      history,
    );
    const requestKey = `trial-request:${actorKey(actor)}:${requestId}`;
    return this.grants.store.transaction(() => {
      this.grants.binding(actor);
      telegramCheck(
        this.grants.read(actor)?.revokedAt !== null,
        "telegram_use_connected_study",
        409,
      );
      const previousId = this.grants.store.get<string>(requestKey);
      if (previousId) {
        const previous = this.record(actor, previousId);
        telegramCheck(
          previous.songKey === songKey,
          "telegram_request_conflict",
          409,
        );
        return commit(this.get(actor, previousId));
      }
      const rows = this.grants.store.entries<TelegramTrialRecord>(
        `trial:${actorKey(actor)}:`,
      );
      for (const row of rows) {
        if (
          row.value.historyDeletedAt === null &&
          row.value.state.status === "active"
        ) {
          const existing = this.get(actor, row.value.id);
          if (existing.songKey === songKey && existing.status === "active")
            return commit(existing);
        }
      }
      const open = rows
        .map((row) => this.grants.store.get<TelegramTrialRecord>(row.key)!)
        .filter(
          (record) =>
            record.historyDeletedAt === null &&
            record.state.status === "active",
        )
        .sort((a, b) => a.state.startedAt - b.state.startedAt);
      const ended = open
        .slice(0, Math.max(0, open.length - this.limits.maxOpenLessons + 1))
        .map((record) => this.end(actor, record.id));
      const id = "trial_" + crypto.randomUUID();
      const record: TelegramTrialRecord = {
        id,
        actor,
        songKey,
        state: newLesson(song.song, lines, this.grants.now()),
        revision: 1,
        policy: this.grading.policyAt(this.grants.now()),
        historyDeletedAt: null,
        ...(ended.length
          ? {
              replaced: {
                answerWaiting: ended.some((lesson) => lesson?.answerWaiting),
              },
            }
          : {}),
      };
      this.grants.store.set(this.key(actor, id), record);
      this.grants.store.set(requestKey, id);
      return commit(this.view(record));
    });
  }
  reserve(actor: ChatActor, id: string, promptKey: string, attemptId: string) {
    return this.grants.store.transaction(() => {
      const view = this.get(actor, id),
        record = this.record(actor, id);
      telegramCheck(
        view.status === "active" && view.prompt?.key === promptKey,
        "telegram_prompt_changed",
        409,
      );
      telegramCheck(
        record.state.currentAttemptId === null,
        "telegram_answer_pending",
        409,
      );
      const day = Math.floor(this.grants.now() / 86400_000),
        quotaKey = trialQuotaKey(actor, day);
      const used = this.grants.store.get<number>(quotaKey) ?? 0;
      telegramCheck(
        used < this.limits.perUserDailySpeech &&
          !this.grants.store.get<boolean>(trialExhaustedKey(actor, day)),
        "telegram_trial_budget_exhausted",
        429,
      );
      this.grants.store.set(quotaKey, used + 1);
      this.grants.store.set(trialDebitKey(attemptId), {
        actor,
        lessonId: id,
        day,
      });
      const next = {
        ...record,
        state: { ...record.state, currentAttemptId: attemptId },
      };
      this.grants.store.set(this.key(actor, id), next);
      return day;
    });
  }
  refuse(job: TelegramSpeechJob) {
    const { actor, lessonId: id, id: attemptId } = job;
    return this.grants.store.transaction(() => {
      const record = this.record(actor, id);
      if (record.state.currentAttemptId !== attemptId)
        return this.get(actor, id);
      this.grants.store.set(this.key(actor, id), {
        ...record,
        state: { ...record.state, currentAttemptId: null },
      });
      return this.get(actor, id);
    });
  }
  apply(job: TelegramSpeechJob, songRequestId?: string) {
    const {
      actor,
      lessonId: id,
      id: attemptId,
      grade,
      durationMs,
      finishedAt,
    } = job;
    return this.grants.store.transaction(() => {
      const record = this.record(actor, id),
        view = this.view(record);
      if (record.state.lastAttemptId === attemptId) return view;
      telegramCheck(
        view.status === "active" &&
          view.prompt?.key === job.promptKey &&
          record.state.currentAttemptId === attemptId &&
          grade &&
          finishedAt !== null &&
          finishedAt < record.state.startedAt + TELEGRAM_OPEN_MS,
        "telegram_lesson_closed",
        410,
      );
      const next = this.consume(
        record,
        attemptId,
        grade,
        durationMs,
        finishedAt,
      );
      // If the reply is interrupted, the same tap must find this ending
      // even though there is no longer an open lesson to resume.
      if (songRequestId !== undefined && next.state.status === "completed") {
        const key = `trial-request:${actorKey(actor)}:${songRequestId}`;
        const previous = this.grants.store.get<string>(key);
        telegramCheck(previous === undefined || previous === id, "telegram_request_conflict", 409);
        this.grants.store.set(key, id);
      }
      this.grants.store.set(this.key(actor, id), next);
      return this.view(this.reconcile(next));
    });
  }
  history(actor: ChatActor, id: string) {
    const view = this.get(actor, id),
      record = this.record(actor, id);
    telegramCheck(
      view.completedAt === null ||
        this.grants.now() <= view.completedAt + TELEGRAM_HISTORY_MS,
      "telegram_history_expired",
      410,
    );
    return {
      schema: "pirate.telegram.private-trial-history/1",
      lesson: view,
      lines: record.state.items.map((item) => ({
        lineId: item.line.lineId,
        text: item.line.text,
        firstPassOutcome: item.firstPassOutcome,
        presentations: item.presentations,
      })),
      publication: "never",
      rewards: "none",
    };
  }
  private consume(
    record: TelegramTrialRecord,
    attemptId: string,
    grade: TelegramGrade,
    durationMs: number,
    finishedAt: number,
  ) {
    const view = this.view(record),
      line = view.prompt!.line;
    telegramCheck(
      grade.policyRevision === record.policy,
      "telegram_grading_policy_changed",
      409,
    );
    const attempt: StudyAttempt = {
      schema: "pirate.study.attempt/1",
      kind: "say-it-back",
      attemptId,
      line,
      policy: record.policy as typeof STUDY_POLICY,
      startedAt: finishedAt,
      completedAt: finishedAt,
      state: "assessed",
      // The shared queue consumes the verdict and policy only.
      grade: {
        ...grade,
        heardTranscript: "",
        matched: [],
        missing: [],
        extra: [],
        substituted: [],
      },
      failure: null,
      lesson: {
        lessonId: record.id,
        presentationNumber: view.prompt!.presentation,
        takeNumber: view.prompt!.take,
      },
      recordingDurationMs: durationMs,
      qualification: "not_evaluated",
    };
    const consumed = consumeLessonGrade(record.state, attempt, finishedAt);
    if (!grade.correct) {
      const index = record.state.currentIndex!;
      consumed.items[index]!.resolved = false;
      consumed.status = "active";
      consumed.completedAt = null;
      consumed.completionReason = null;
      consumed.currentIndex = index;
    }
    const practiceKey = `trial-practice:${actorKey(record.actor)}:${digest([record.songKey])}:${digest([normalizeStudyLineText(line.text), line.language])}`,
      previousPractice = this.grants.store.get<StudyLinePractice>(practiceKey),
      priorPresentations = practiceFresh(previousPractice, finishedAt)
        ? previousPractice!.presentations
        : 0;
    this.grants.store.set(practiceKey, {
      text: line.text,
      language: line.language,
      presentations: priorPresentations + 1,
      lastPractisedAt: finishedAt,
    });
    return {
      ...record,
      revision: record.revision + 1,
      state: consumed,
    };
  }
}
