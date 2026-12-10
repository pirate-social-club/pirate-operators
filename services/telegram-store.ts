import { telegramCheck } from "../packages/telegram/contracts.ts";

export interface TelegramJournal {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  entries<T>(
    prefix: string,
    limit?: number,
    after?: string,
  ): { key: string; value: T }[];
  transaction<T>(operation: () => T): T;
}
/** Own SQLite table, suitable for a coordinator-mounted community Durable Object.
 * Values leave no process-local authoritative cache; restart reads the journal. */
export class TelegramSqlJournal implements TelegramJournal {
  private readonly storage: Pick<
    DurableObjectStorage,
    "sql" | "transactionSync"
  >;
  constructor(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
    this.storage = storage;
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS telegram_journal (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
  }
  get<T>(key: string): T | undefined {
    const row = this.storage.sql
      .exec<{
        value: string;
      }>("SELECT value FROM telegram_journal WHERE key=?", key)
      .toArray()[0];
    return row ? (JSON.parse(row.value) as T) : undefined;
  }
  set(key: string, value: unknown) {
    const json = JSON.stringify(value);
    telegramCheck(typeof json === "string", "telegram_storage_invalid");
    this.storage.sql.exec(
      "INSERT INTO telegram_journal VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      key,
      json,
    );
  }
  delete(key: string) {
    this.storage.sql.exec("DELETE FROM telegram_journal WHERE key=?", key);
  }
  entries<T>(prefix: string, limit = 1000, after = prefix) {
    telegramCheck(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 10_000,
      "telegram_scan_invalid",
    );
    return this.storage.sql
      .exec<{ key: string; value: string }>(
        "SELECT key,value FROM telegram_journal WHERE key>=? AND key<? AND key>? ORDER BY key LIMIT ?",
        prefix,
        prefix + "\uffff",
        after,
        limit,
      )
      .toArray()
      .map((row) => ({ key: row.key, value: JSON.parse(row.value) as T }));
  }
  transaction<T>(operation: () => T): T {
    return this.storage.transactionSync(() => {
      const value = operation();
      telegramCheck(
        !(value && typeof value === "object" && "then" in value),
        "telegram_async_transaction_refused",
      );
      return value;
    });
  }
}
/** Bounded fair scan: one uncertain operation cannot permanently hide later
 * actors behind a fixed prefix page. The cursor itself is journaled. */
export function telegramScan<T>(
  store: TelegramJournal,
  prefix: string,
  limit: number,
) {
  const cursorKey = `scan:${prefix}`,
    after = store.get<string>(cursorKey);
  let rows = store.entries<T>(prefix, limit, after);
  if (!rows.length && after) rows = store.entries<T>(prefix, limit);
  if (rows.length) store.set(cursorKey, rows.at(-1)!.key);
  else store.delete(cursorKey);
  return rows;
}

/** Bounded fair scan that skips future-delayed entries across pages so
 * delayed keys at the front of a prefix cannot starve due keys further down. */
export function telegramScanDue<T>(
  store: TelegramJournal,
  prefix: string,
  limit: number,
  isDue: (item: { key: string; value: T }) => boolean,
  maxScan = Math.max(limit * 10, 200),
) {
  const cursorKey = `scan:${prefix}`;
  let after = store.get<string>(cursorKey);
  let wrapped = !after;
  let scanned = 0;
  let lastKey: string | undefined;
  const due: { key: string; value: T }[] = [];
  const seen = new Set<string>();
  const pageSize = Math.min(Math.max(limit, 50), 200);

  while (due.length < limit && scanned < maxScan) {
    const rows = store.entries<T>(prefix, pageSize, after);
    if (!rows.length) {
      if (wrapped) break;
      wrapped = true;
      after = undefined;
      continue;
    }
    let stoppedOnSeen = false;
    for (const row of rows) {
      if (seen.has(row.key)) {
        stoppedOnSeen = true;
        break;
      }
      seen.add(row.key);
      lastKey = row.key;
      scanned++;
      if (isDue(row)) {
        due.push(row);
        if (due.length >= limit) break;
      }
      if (scanned >= maxScan) break;
    }
    if (stoppedOnSeen || due.length >= limit || scanned >= maxScan) break;
    if (rows.length < pageSize) {
      if (wrapped) break;
      wrapped = true;
      after = undefined;
    } else {
      after = rows.at(-1)!.key;
    }
  }
  if (lastKey) store.set(cursorKey, lastKey);
  else store.delete(cursorKey);
  return due;
}
