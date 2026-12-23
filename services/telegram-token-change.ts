import type {
  BotScope,
  ChatActor,
} from "../packages/telegram/contracts.ts";
import type { UpdateReceipt } from "./telegram-bot.ts";
import type { TelegramOutbound } from "./telegram-outbox.ts";
import type { TelegramJournal } from "./telegram-store.ts";

/** The same bot under a later token. Its rows belong to that connection. */
export const laterToken = (a: BotScope, b: BotScope) =>
  a.communityId === b.communityId &&
  a.botId === b.botId &&
  a.generation > b.generation;

const PAGE = 1000;

/** A new token for the same bot changes its generation, not its chats. Carries
 * the members' chats, lessons, buttons and unfinished work over to it. Another
 * bot has other chats, so nothing is carried there. */
export function keepTelegramChats(
  store: TelegramJournal,
  next: BotScope,
  now: number,
) {
  const each = <T>(prefix: string, change: (row: T) => T | undefined) => {
    let after: string | undefined;
    for (;;) {
      const rows = store.entries<T>(prefix, PAGE, after);
      for (const { key, value } of rows) {
        const changed = change(value);
        if (changed !== undefined) store.set(key, changed);
      }
      if (rows.length < PAGE) return;
      after = rows.at(-1)!.key;
    }
  };
  const moved = <A extends ChatActor>(actor: A): A | undefined =>
    laterToken(next, actor)
      ? { ...actor, generation: next.generation }
      : undefined;
  const owned = <T extends { actor: ChatActor }>(row: T): T | undefined => {
    const actor = moved(row.actor);
    return actor && { ...row, actor };
  };
  for (const prefix of ["chat:", "outbox-ready:"])
    each<ChatActor>(prefix, moved);
  for (const prefix of [
    "session:",
    "action:",
    "speech-job:",
    "trial-quota-debit:",
  ])
    each<{ actor: ChatActor }>(prefix, owned);
  each<UpdateReceipt>("update:", (row) => {
    const update = owned(row.update);
    return update && { ...row, update };
  });
  each<TelegramOutbound>("outbox:", (row) => {
    if (row.state === "sent" || row.state === "cancelled") return undefined;
    const moving = owned(row);
    const kept = moving && { ...moving, queuedBy: row.queuedBy ?? row.actor };
    // The old token's waiting time ends with it.
    return kept && row.state === "pending" ? { ...kept, nextAt: now } : kept;
  });
}
