import { privateHeaders } from "../packages/telegram/security.ts";
import type { TelegramBot, UpdateReceipt } from "./telegram-bot.ts";
import {
  isTerminalOutboxRow,
  LOST_REPLY,
  LOST_REPLY_SCAN_LIMIT,
  type TelegramOutbound,
} from "./telegram-outbox.ts";
import { TelegramManagedPublication } from "./telegram-managed-publication.ts";
import {
  actorKey,
  sameScope,
  telegramCheck,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import type { TelegramTransition } from "../packages/telegram/transitions.ts";
import { TelegramSqlJournal } from "./telegram-store.ts";
import { laterToken } from "./telegram-token-change.ts";
import { transitionKey } from "./telegram-transition-store.ts";

const MIN_ALARM_DELAY_MS = 1000;
const RECOVERY_ALARM_DELAY_MS = 15_000;
const MAX_ALARM_DELAY_MS = 3600_000;
const OVERFLOW_ALARM_CAP_MS = 5_000;
const DUE_SCAN_LIMIT = 1000;
const NEW_TOKEN_CHECK_MS = 300_000;

/** Whether anything here waits for the bot to be connected again. */
export function hasWaitingTelegramWork(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
) {
  const store = new TelegramSqlJournal(storage);
  return ["update-ready:", "job-ready:", "outbox-ready:", LOST_REPLY].some(
    (prefix) => store.entries(prefix, 1).length > 0,
  );
}

/** The coordinator supplies a durable earliest-deadline alarm/queue. An in-memory
 * timer or waitUntil alone does not meet this contract. No paid work runs in ACK. */
export function telegramRuntime(
  bot: TelegramBot,
  scheduleWork: (atMs: number) => Promise<void>,
  now: () => number,
  publication?: TelegramManagedPublication,
) {
  const ready = async () => {
    const grants = bot.views.linking.grants;
    telegramCheck(
      !grants.store.get(`bot-publication-managed:${bot.scope.communityId}`) ||
        (publication instanceof TelegramManagedPublication &&
          publication.grants === grants),
      "telegram_managed_publication_required",
      503,
    );
    await publication?.ready();
  };
  const nextDueAt = (): number | null => {
    const store = bot.views.linking.grants.store;
    const currentNow = now();
    let earliest: number | null = null;
    const consider = (at: number) => {
      const normalized = Number.isFinite(at) ? Math.floor(at) : currentNow;
      if (earliest === null || normalized < earliest) earliest = normalized;
    };

    if (publication?.pending()) {
      if (publication.needsInitialization()) {
        return currentNow;
      }
      const pubPrefix = `publication-ready:${bot.scope.communityId}:`;
      const pubEntries = store.entries<string>(pubPrefix, DUE_SCAN_LIMIT);
      if (!pubEntries.length) {
        // Needs initialization or pending scope transition.
        return currentNow;
      }
      for (const entry of pubEntries) {
        const op = store.get<TelegramTransition>(transitionKey(entry.value));
        consider(op ? op.nextAt : currentNow);
        if (earliest !== null && earliest <= currentNow) return currentNow;
      }
      if (pubEntries.length === DUE_SCAN_LIMIT) {
        consider(currentNow + OVERFLOW_ALARM_CAP_MS);
      }
    }

    const updateEntries = store.entries<string>("update-ready:", DUE_SCAN_LIMIT);
    for (const entry of updateEntries) {
      const receipt = store.get<UpdateReceipt>(entry.value);
      if (
        !receipt ||
        receipt.state === "complete" ||
        receipt.state === "failed" ||
        !sameScope(receipt.update.actor, bot.scope)
      ) {
        return currentNow;
      }
      consider(receipt.retryAt);
      if (earliest !== null && earliest <= currentNow) return currentNow;
    }
    if (updateEntries.length === DUE_SCAN_LIMIT) {
      consider(currentNow + OVERFLOW_ALARM_CAP_MS);
    }

    const jobEntries = store.entries<string>("job-ready:", DUE_SCAN_LIMIT);
    for (const entry of jobEntries) {
      const job = store.get<TelegramStudyWork>(`speech-job:${entry.value}`);
      if (
        !job ||
        job.actor.communityId !== bot.scope.communityId ||
        job.state === "assessed" ||
        job.state === "refused" ||
        job.state === "applied" ||
        job.state === "cancelled"
      ) {
        return currentNow;
      }
      consider(job.nextAt);
      if (earliest !== null && earliest <= currentNow) return currentNow;
    }
    if (jobEntries.length === DUE_SCAN_LIMIT) {
      consider(currentNow + OVERFLOW_ALARM_CAP_MS);
    }

    // Only the worker advances the durable cursor. If more rows exist,
    // keep a slow wake even when every visible chat belongs to another bot.
    const lost = store.entries<ChatActor>(LOST_REPLY, LOST_REPLY_SCAN_LIMIT + 1);
    if (lost.length > LOST_REPLY_SCAN_LIMIT) consider(currentNow + NEW_TOKEN_CHECK_MS);
    for (const { value } of lost) {
      if (laterToken(bot.scope, value)) return currentNow;
      // Look now and then whether the bot has a new token.
      if (sameScope(value, bot.scope)) consider(currentNow + NEW_TOKEN_CHECK_MS);
    }

    const outboxEntries = store.entries<ChatActor>(
      "outbox-ready:",
      DUE_SCAN_LIMIT,
    );
    for (const entry of outboxEntries) {
      if (!sameScope(entry.value, bot.scope)) {
        return currentNow;
      }
      const head =
        store.get<number>(`outbox-head:${actorKey(entry.value)}`) ?? 1;
      const row = store.get<TelegramOutbound>(
        `outbox:${actorKey(entry.value)}:${String(head).padStart(16, "0")}`,
      );
      if (
        !row ||
        isTerminalOutboxRow(row) ||
        !sameScope(row.actor, bot.scope)
      ) {
        return currentNow;
      }
      consider(row.nextAt);
      if (earliest !== null && earliest <= currentNow) return currentNow;
    }
    if (outboxEntries.length === DUE_SCAN_LIMIT) {
      consider(currentNow + OVERFLOW_ALARM_CAP_MS);
    }

    return earliest;
  };
  const clampAlarm = (due: number, minDelayMs: number) => {
    const currentNow = now();
    return Math.min(
      currentNow + MAX_ALARM_DELAY_MS,
      Math.max(currentNow + minDelayMs, due),
    );
  };
  return {
    async wake() {
      const due = nextDueAt();
      if (due !== null) await scheduleWork(clampAlarm(due, 0));
    },
    async webhook(request: Request) {
      try {
        await ready();
      } catch {
        return Response.json(
          { error: "telegram_publication_pending" },
          { status: 503, headers: privateHeaders() },
        );
      }
      const response = await bot.webhook(request);
      if (!response.ok) return response;
      try {
        const due = nextDueAt();
        if (due !== null) await scheduleWork(clampAlarm(due, 0));
        return response;
      } catch {
        // Receipt stays durable; Telegram retries the same update and schedules
        // it again. It cannot create a second attempt or provider request.
        return Response.json(
          { error: "telegram_wake_unavailable" },
          { status: 503, headers: privateHeaders() },
        );
      }
    },
    async tick() {
      // Arm recovery before doing external work, including after an alarm was
      // consumed. The scheduler must preserve an earlier existing deadline.
      const beforeDue = nextDueAt();
      if (beforeDue !== null) {
        await scheduleWork(clampAlarm(beforeDue, RECOVERY_ALARM_DELAY_MS));
      }
      try {
        // ready() always recovers invalidations before checking ordinary work.
        await ready();
        return await bot.tick();
      } finally {
        const afterDue = nextDueAt();
        if (afterDue !== null) {
          await scheduleWork(clampAlarm(afterDue, MIN_ALARM_DELAY_MS));
        }
      }
    },
  };
}
