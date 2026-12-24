// What the bot no longer needs goes once a day, also while it is disconnected.
import {
  type BotRegistration,
  type ChatActor,
} from "../packages/telegram/contracts.ts";
import type { TelegramCatalogPort } from "../packages/telegram/study-contracts.ts";
import { digest } from "../packages/protocol/index.ts";
import {
  telegramAlarmScheduler,
  type TelegramAlarmStorage,
} from "./telegram-alarm.ts";
import type { UpdateReceipt } from "./telegram-bot.ts";
import { TelegramGrants } from "./telegram-grants.ts";
import { isTerminalOutboxRow, type TelegramOutbound } from "./telegram-outbox.ts";
import type { TelegramSpeechJob } from "./telegram-speech.ts";
import { telegramTrialRetention } from "./telegram-retention.ts";
import { hasWaitingTelegramWork } from "./telegram-runtime.ts";
import { TelegramSqlJournal, type TelegramJournal } from "./telegram-store.ts";
import { TelegramTrialLessons } from "./telegram-trial.ts";

const DAY_MS = 86_400_000;
/** Telegram repeats an update for a day at most. */
const FINISHED_MS = 7 * DAY_MS;
const PAGE = 100;
/** Lessons that go at one alarm. Each part asks the chain about the clock anew. */
const STEP = 20;
const NEXT_STEP_MS = 60_000;
const ASK_AGAIN_MS = 300_000;
const NEXT = "cleanup-at";

/** Lets a member's message in between two pages. */
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function each<T>(
  store: TelegramJournal,
  prefix: string,
  visit: (key: string, value: T) => void,
) {
  for (let after: string | undefined; ; await pause()) {
    const rows = store.entries<T>(prefix, PAGE, after);
    store.transaction(() => {
      for (const { key, value } of rows) visit(key, value);
    });
    if (rows.length < PAGE) return;
    after = rows.at(-1)!.key;
  }
}

async function deleteFinished(store: TelegramJournal, now: number) {
  const before = now - FINISHED_MS;
  await each<UpdateReceipt>(store, "update:", (key, row) => {
    if (
      (row.state === "complete" || row.state === "failed") &&
      row.createdAt <= before
    )
      store.delete(key);
  });
  await each<TelegramOutbound>(store, "outbox:", (key, row) => {
    const [, owner, sequence] = key.split(":");
    if (
      !isTerminalOutboxRow(row) ||
      Math.max(row.nextAt, row.resolvedAt ?? 0) > before ||
      // A pin that still waits looks its message up, and the queue its next row.
      store.get(`outbox-ready:${owner}`) ||
      row.sequence >= (store.get<number>(`outbox-head:${owner}`) ?? 1) ||
      // The member can still answer a line of the lesson at hand.
      (row.sessionId &&
        store.get(`active-session:${owner}`) === row.sessionId)
    )
      return;
    const id = digest([owner, row.effectId]);
    store.delete(key);
    store.delete(`outbox-effect:${id}`);
    store.delete(`outbox-escalated:${owner}:${sequence}`);
    store.delete(`delivered:${owner}:${row.effectId}`);
    if (row.sessionId)
      store.delete(`lesson-delivery:${owner}:${row.sessionId}:${id}`);
    if (row.messageId !== null)
      store.delete(`prompt-delivery:${owner}:${row.messageId}`);
  });
  await each<{ actor: ChatActor; expiresAt: number }>(store, "action:", (key, row) => {
    if (row.expiresAt > now) return;
    store.delete(key);
    store.delete(key.replace("action:", "button-message:"));
  });
  // The buttons a message shows now. Without a working one it says nothing.
  await each<string[]>(store, "button-current:", (key, tokens) => {
    const owner = key.split(":")[1];
    if (!tokens.some((token) => store.get(`action:${owner}:${token}`)))
      store.delete(key);
  });
}

/** Recordings that the bot could grade now. */
const gradable = (store: TelegramJournal) =>
  store.entries<string>("job-ready:", 10_000).filter(({ value }) => {
    const job = store.get<TelegramSpeechJob>(`speech-job:${value}`);
    return job?.voice && job.nextAt <= Date.now();
  }).length;

/** Call at every alarm. It works once a day and always leaves the next alarm.
 * What goes here cannot be brought back, so `clockConfirmed` has to hold the
 * server's clock against the chain first. While it throws, nothing goes.
 * `work` is one round of the bot's own work, when it is connected. */
export async function telegramCleanup(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync"> &
    TelegramAlarmStorage,
  clockConfirmed: () => Promise<unknown>,
  work?: () => Promise<unknown>,
) {
  const store = new TelegramSqlJournal(storage),
    schedule = telegramAlarmScheduler(storage),
    [bot] = store.entries<BotRegistration>("bot:", 1);
  if (!bot) return;
  const due = store.get<number>(NEXT) ?? 0;
  if (Date.now() < due) return schedule(due);
  // After a long absence more can wait than one round takes. An old recording
  // goes below, so first grade what can be graded.
  if (work)
    for (let left = gradable(store), before = Infinity; left && left < before; ) {
      before = left;
      await work();
      left = gradable(store);
    }
  try {
    await clockConfirmed();
  } catch {
    // The site's minute job asks the same and tells the operator.
    return schedule(Date.now() + ASK_AGAIN_MS);
  }
  const now = Date.now();
  const unavailable = async (): Promise<never> => {
    throw new Error("telegram_cleanup_reads_nothing");
  };
  const trial = new TelegramTrialLessons(
    new TelegramGrants(store, { current: unavailable }, () => now),
    {} as TelegramCatalogPort,
    { perUserDailySpeech: 1, maxOpenLessons: 1 },
  );
  let left = STEP;
  for (;;) {
    const page = telegramTrialRetention(trial, bot.value.communityId, PAGE, left);
    left -= page.erased;
    if (left <= 0 || page.scanned < PAGE) break;
    await pause();
  }
  if (left > 0) await deleteFinished(store, now);
  const next = now + (left > 0 ? DAY_MS : NEXT_STEP_MS);
  store.set(NEXT, next);
  await schedule(next);
  // An expired recording gives its reserved speech back.
  if (hasWaitingTelegramWork(storage)) await schedule(now + 1000);
}
