import type { StudyLinePractice } from "../packages/study/line-selection.ts";
import {
  TELEGRAM_HISTORY_MS,
  TELEGRAM_OPEN_MS,
  actorKey,
  sameActor,
  telegramCheck,
} from "../packages/telegram/contracts.ts";
import type { TelegramTrialRecord } from "../packages/telegram/study-contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import type { TelegramJournal } from "./telegram-store.ts";
import type { TelegramTrialLessons } from "./telegram-trial.ts";
import { TelegramOutbox, type TelegramOutbound } from "./telegram-outbox.ts";
import { hasTelegramReservationIntent } from "./telegram-speech.ts";
import { readTelegramSpeechJob } from "./telegram-job-privacy.ts";
import {
  refundUnsentTrialDebit,
  trialDebitKey,
  type TelegramTrialDebit,
} from "./telegram-trial-quota.ts";
import {
  telegramCopyRetention,
  TELEGRAM_VOICE_HANDLE_MS,
} from "./telegram-copy-retention.ts";

export { TELEGRAM_VOICE_HANDLE_MS } from "./telegram-copy-retention.ts";

const PRACTICE_CURSOR = "retention-practice-cursor";

/** Deletes expired guest `trial-practice:` rows in one bounded step, advancing
 * a persisted keyset cursor so the first clean-up on an old site holds nothing up. */
export function telegramTrialPracticeRetention(
  store: TelegramJournal,
  now: number,
  limit = 50,
  most = limit,
) {
  telegramCheck(
    Number.isSafeInteger(limit) && limit > 0 && limit <= 100 &&
      Number.isSafeInteger(most) && most > 0,
    "telegram_retention_limit_invalid",
  );
  const cursor = store.get<string>(PRACTICE_CURSOR);
  const rows = store.entries<StudyLinePractice>("trial-practice:", limit, cursor);
  let scanned = 0,
    erased = 0;
  let more = false;
  store.transaction(() => {
    for (const row of rows) {
      if (erased === most) break;
      scanned++;
      const at = row.value?.lastPractisedAt;
      if (typeof at === "number" && now <= at + TELEGRAM_HISTORY_MS) continue;
      store.delete(row.key);
      erased++;
    }
    more = rows.length === limit || scanned < rows.length;
    if (more && scanned > 0) store.set(PRACTICE_CURSOR, rows[scanned - 1]!.key);
    else store.delete(PRACTICE_CURSOR);
  });
  return { scanned, erased, more };
}

/** No raw audio bytes are persisted. File handles expire after application or
 * 24h; status recovery retains frozen context/digests. Open lessons close at
 * 30d. A member whose recording expired before it was sent for grading is asked
 * for it again. History is eligible completion/closure +30d, subject to recovery holds.
 * This cannot erase messages retained by Telegram itself. */
export function telegramTrialRetention(
  trial: TelegramTrialLessons,
  communityId: string,
  limit = 50,
  /** Stops after this many lessons. The next call goes on behind them. */
  most = limit,
  includePractice = true,
) {
  telegramCheck(
    Number.isSafeInteger(limit) && limit > 0 && limit <= 100 &&
      Number.isSafeInteger(most) && most > 0,
    "telegram_retention_limit_invalid",
  );
  const grants = trial.grants,
    store = grants.store,
    now = grants.now();
  const outbox = new TelegramOutbox(grants, {
    async send() {
      throw new Error("telegram_retention_sends_nothing");
    },
  });
  const cursorKey = `retention-cursor:${communityId}`,
    cursor = store.get<string>(cursorKey);
  const rows = store.entries<TelegramTrialRecord>("trial:", limit, cursor);
  let scanned = 0,
    erased = 0,
    recoveryHeld = 0,
    handlesErased = 0;
  for (const row of rows) {
    if (erased === most) break;
    scanned++;
    if (
      row.value.historyDeletedAt !== null ||
      row.value.actor.communityId !== communityId
    )
      continue;
    const record = trial.reconcile(row.value),
      jobPrefix = `lesson-job:${actorKey(record.actor)}:${record.id}:`;
    const indexedJobs = store.entries<string>(jobPrefix, 10_000);
    if (indexedJobs.length === 10_000) {
      recoveryHeld++;
      continue;
    }
    const jobs = indexedJobs.flatMap((index) => {
      const value = readTelegramSpeechJob<TelegramStudyWork>(
        store,
        `speech-job:${index.value}`,
      );
      return value ? [{ key: `speech-job:${index.value}`, value }] : [];
    });
    for (const job of jobs)
      if (
        job.value.voice &&
        (job.value.state === "applied" ||
          now >= job.value.acceptedAt + TELEGRAM_VOICE_HANDLE_MS)
      ) {
        const undispatched =
          ["queued", "retry_wait"].includes(job.value.state) ||
          (["dispatching", "uncertain"].includes(job.value.state) &&
            job.value.submissionStarted === false);
        const release = undispatched && hasTelegramReservationIntent(job.value);
        store.transaction(() => {
          if (undispatched) refundUnsentTrialDebit(store, job.value);
          const current = store.get<TelegramTrialRecord>(row.key)!;
          if (
            undispatched &&
            current.state.status === "active" &&
            current.state.currentAttemptId === job.value.id
          ) {
            store.set(row.key, {
              ...current,
              state: { ...current.state, currentAttemptId: null },
            });
          }
          store.set(job.key, {
            ...job.value,
            voice: null,
            ...(undispatched
              ? {
                  state: release ? "releasing" : "cancelled",
                  releaseTo: "cancelled",
                  failure: "telegram_recording_expired",
                }
              : {}),
          });
          if (release) store.set(`job-ready:${job.value.id}`, job.value.id);
          // It waits here while the bot is away. Without a lesson of its own it
          // also outlives the lesson, which may end before the bot is back.
          if (undispatched)
            outbox.enqueue(
              job.value.actor,
              `expired:${job.value.id}`,
              {
                kind: "text",
                text: "Your last answer waited too long and was not checked. It didn’t count. Please record the line again, or use /songs to pick a song.",
              },
              { longPauses: true },
            );
        });
        handlesErased++;
      }
    if (
      record.state.completedAt === null ||
      now <= record.state.completedAt + TELEGRAM_HISTORY_MS
    )
      continue;
    const pending = jobs.some(({ key }) => {
      const job = store.get<TelegramStudyWork>(key)!;
      if (job.state === "applied" || job.state === "cancelled") return false;
      // The grade can no longer be applied. Only the receipt is outstanding.
      if (job.state === "settling" && record.closedReceiptAttemptId === job.id) {
        const debit = store.get<TelegramTrialDebit>(trialDebitKey(job.id));
        return (
          record.state.status !== "abandoned" || job.mode !== "trial" ||
          job.lessonId !== record.id || key !== `speech-job:${job.id}` ||
          actorKey(job.actor) !== actorKey(record.actor) || job.actor.chatId !== record.actor.chatId ||
          job.resolution?.state !== "succeeded" || !job.grade || !job.reservation?.started ||
          !job.reservation.keyGeneration || !job.audioDigest || !Number.isSafeInteger(job.retry) || job.retry < 0 ||
          !debit?.actor || !sameActor(debit.actor, job.actor) ||
          debit.lessonId !== record.id || debit.day !== job.reservedDay ||
          store.get(`return-assessed:${job.id}`) !== row.key ||
          store.get(`lesson-pending:${actorKey(record.actor)}:${record.id}`) !== job.id ||
          store.get(`job-ready:${job.id}`) !== undefined
        );
      }
      // A refusal is finished only if return released this lesson's exact
      // attempt. Closure alone can also clear currentAttemptId.
      if (job.state !== "refused" || store.get(`return-refused:${job.id}`) !== row.key)
        return true;
      return (
        job.mode !== "trial" || job.lessonId !== record.id || key !== `speech-job:${job.id}` ||
        actorKey(job.actor) !== actorKey(record.actor) || job.actor.chatId !== record.actor.chatId ||
        job.grade !== null || !job.failure || !Number.isSafeInteger(job.finishedAt) ||
        (job.resolution !== undefined && job.resolution?.state !== "refused") ||
        store.get(`lesson-pending:${actorKey(record.actor)}:${record.id}`) === job.id ||
        store.get(trialDebitKey(job.id)) !== undefined || store.get(`job-ready:${job.id}`) !== undefined
      );
    });
    const indexedDeliveries = store.entries<string>(
      `lesson-delivery:${actorKey(record.actor)}:${record.id}:`,
      10_000,
    );
    if (indexedDeliveries.length === 10_000) {
      recoveryHeld++;
      continue;
    }
    const deliveries = indexedDeliveries.flatMap((index) => {
      const value = store.get<TelegramOutbound>(index.value);
      return value ? [{ key: index.value, value }] : [];
    });
    if (
      pending ||
      deliveries.some(
        (item) =>
          item.value.state === "sending" ||
          (item.value.state === "unknown" && !item.value.unrecoverable),
      )
    ) {
      recoveryHeld++;
      continue;
    }
    store.transaction(() => {
      store.set(row.key, {
        id: record.id,
        historyDeletedAt: now,
        actorHash: actorKey(record.actor),
        communityId,
      });
      store.delete(`session:${actorKey(record.actor)}:${record.id}`);
      store.delete(`lesson-pending:${actorKey(record.actor)}:${record.id}`);
      if (store.get(`active-session:${actorKey(record.actor)}`) === record.id)
        store.delete(`active-session:${actorKey(record.actor)}`);
      for (const job of jobs) {
        store.set(`job-tombstone:${job.value.id}`, {
          id: job.value.id,
          lessonId: record.id,
          voiceFingerprint: job.value.voiceFingerprint,
          audioDigest: job.value.audioDigest,
          state: job.value.state,
          ...(job.value.state === "refused" ? { failure: job.value.failure } : {}),
          // The retry number is part of the original budget request ID.
          ...(job.value.state === "settling" ? { retry: job.value.retry, finishedAt: job.value.finishedAt } : {}),
          reservation: job.value.reservation ?? null,
          resolution: job.value.resolution ?? null,
        });
        store.delete(job.key);
        if (job.value.state === "refused") store.delete(`return-refused:${job.value.id}`);
        if (job.value.state === "settling") store.delete(`return-assessed:${job.value.id}`);
        else store.delete(trialDebitKey(job.value.id));
        store.delete(`job-ready:${job.value.id}`);
      }
      for (const index of indexedJobs) store.delete(index.key);
      for (const delivery of deliveries)
        store.set(delivery.key, {
          ...delivery.value,
          payload: { kind: "text", text: "Private history expired." },
          state:
            delivery.value.state === "pending"
              ? "cancelled"
              : delivery.value.state,
        });
      for (const index of indexedDeliveries) store.delete(index.key);
      erased++;
    });
  }
  if (rows.length === limit || scanned < rows.length)
    store.set(cursorKey, rows[scanned - 1]!.key);
  else store.delete(cursorKey);
  const copies = telegramCopyRetention(grants, communityId, limit);
  const practice = includePractice
    ? telegramTrialPracticeRetention(store, now, limit, most)
    : { scanned: 0, erased: 0, more: false };
  return {
    scanned,
    erased: erased + copies.linkedErased,
    recoveryHeld,
    handlesErased: handlesErased + copies.handlesErased,
    exportsScrubbed: copies.exportsScrubbed,
    linkedJobsErased: copies.jobsErased,
    practiceErased: practice.erased,
    practiceMore: practice.more,
    openMs: TELEGRAM_OPEN_MS,
    completedHistoryMs: TELEGRAM_HISTORY_MS,
  };
}
