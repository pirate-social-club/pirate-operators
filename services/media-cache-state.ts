/** Unified protection deadlines ("not before"), clock anchors, persisted drop
 * refusals, song audio durations, and staging-trim notes for the server's
 * published-media cache. Stored in karaoke_state (installed by 0008_karaoke.sql
 * on every community) so no SQL migration is added and batch 30 still opens the DB. */
import type { Hex } from "viem";
import { MEDIA_CACHE_MIN_AGE_MS } from "../packages/community-media/room.ts";
import { publicIpfsCacheKey } from "./public-ipfs-cache.ts";

/** Persist "not before" to D1 immediately when it advances by at least a day,
 * so a restart loses at most one day of a seven-day window while keeping RAM
 * exact immediately. */
export const NOT_BEFORE_WRITE_INTERVAL_MS = 24 * 60 * 60_000;

/** Persist the monotonic cache clock at most every 15 minutes during steady state. */
export const CLOCK_WRITE_INTERVAL_MS = 15 * 60_000;

/** A single forward step beyond this without intervening sweeps is treated as
 * an unexpected clock jump (or long outage): nothing is dropped and every
 * file's "not before" date is reset to seven days ahead. */
export const CLOCK_FORWARD_JUMP_MS = 6 * 60 * 60_000;

/** Small NTP adjustments up to one minute do not trigger a backward-jump reset;
 * anything larger resets every file's "not before" date and drops nothing. */
export const CLOCK_BACKWARD_TOLERANCE_MS = 60_000;

/** Exponential backoff bounds for refused drops: 1d, 2d, 4d, 8d, capped at 14d. */
export const REFUSAL_BASE_MS = 24 * 60 * 60_000;
export const REFUSAL_MAX_MS = 14 * 24 * 60 * 60_000;

export const refusalBackoffMs = (attempts: number) =>
  Math.min(
    REFUSAL_MAX_MS,
    REFUSAL_BASE_MS * 2 ** Math.min(Math.max(0, attempts - 1), 4),
  );

const MEMORY_LIMIT = 4_096;

interface NotBeforeMemory {
  notBefore: number;
  persistedNotBefore: number;
  inFlight?: boolean;
}
interface ClockMemory {
  clock: number;
  persisted: number;
}

const DB_TOKEN = Symbol("mediaCacheDbToken");
function dbToken(db: D1Database): object {
  const holder = db as unknown as Record<symbol, object | undefined>;
  let token = holder[DB_TOKEN];
  if (!token) {
    token = {};
    try {
      Object.defineProperty(db, DB_TOKEN, { value: token });
    } catch {
      return db;
    }
  }
  return token;
}

const notBeforeMemoryByDb = new WeakMap<object, Map<string, NotBeforeMemory>>();
const clockMemoryByDb = new WeakMap<object, Map<string, ClockMemory>>();
const recoveryNeededByDb = new WeakMap<object, Set<string>>();

function notBeforeMemoryFor(db: D1Database) {
  const token = dbToken(db);
  let map = notBeforeMemoryByDb.get(token);
  if (!map) {
    map = new Map();
    notBeforeMemoryByDb.set(token, map);
  }
  return map;
}

function touchNotBeforeMemory(
  db: D1Database,
  key: string,
  entry: NotBeforeMemory,
) {
  const map = notBeforeMemoryFor(db);
  map.delete(key);
  map.set(key, entry);
  while (map.size > MEMORY_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clockMemoryFor(db: D1Database) {
  const token = dbToken(db);
  let map = clockMemoryByDb.get(token);
  if (!map) {
    map = new Map();
    clockMemoryByDb.set(token, map);
  }
  return map;
}

function communityIdFromNotBeforeKey(key: string): string | undefined {
  if (!key.startsWith("mediaNotBefore:")) return undefined;
  const rest = key.slice("mediaNotBefore:".length);
  const sep = rest.indexOf(":");
  return sep > 0 ? rest.slice(0, sep) : undefined;
}

/** Marks that cache-state reads or durable date writes failed for `communityId`;
 * the next sweep after recovery must reset every candidate's "not before" date
 * anew before anything can be deleted. */
export function markMediaCacheRecoveryNeeded(
  db: D1Database,
  communityId: string,
) {
  const token = dbToken(db);
  let set = recoveryNeededByDb.get(token);
  if (!set) {
    set = new Set();
    recoveryNeededByDb.set(token, set);
  }
  set.add(communityId);
}

export function isMediaCacheRecoveryNeeded(
  db: D1Database,
  communityId: string,
): boolean {
  return recoveryNeededByDb.get(dbToken(db))?.has(communityId) === true;
}

export function clearMediaCacheRecoveryNeeded(
  db: D1Database,
  communityId: string,
) {
  recoveryNeededByDb.get(dbToken(db))?.delete(communityId);
}

/** Clears process-local cache-state maps for `db` (used to test restarts). */
export function clearMediaCacheMemory(db: D1Database) {
  const token = dbToken(db);
  notBeforeMemoryByDb.delete(token);
  clockMemoryByDb.delete(token);
  recoveryNeededByDb.delete(token);
}

export const mediaNotBeforePrefix = (communityId: string) =>
  `mediaNotBefore:${communityId}:`;

export const stagingNotBeforeKey = (
  communityId: string,
  submissionId: string,
) => `${mediaNotBeforePrefix(communityId)}staging:${submissionId}`;

export const videoNotBeforeKey = (communityId: string, mediaId: string) =>
  `${mediaNotBeforePrefix(communityId)}video:${mediaId}`;

export const ipfsNotBeforeKey = (
  communityId: string,
  uri: string,
  digest: Hex,
) =>
  `${mediaNotBeforePrefix(communityId)}ipfs:${publicIpfsCacheKey(uri, digest)}`;

export const mediaCacheClockKey = (communityId: string) =>
  `mediaCache:clock:${communityId}`;

export const mediaCacheRefusedPrefix = (communityId: string) =>
  `mediaCache:refused:${communityId}:`;

export const mediaCacheRefusedKey = (communityId: string, retryKey: string) =>
  `${mediaCacheRefusedPrefix(communityId)}${retryKey}`;

export const stagingTrimmedKey = (submissionId: string) =>
  `mediaCache:stagingTrimmed:${submissionId}`;

export const songAudioDurationKey = (
  uri: string,
  digest: Hex,
  byteLength: number,
) => `songAudioDuration:${publicIpfsCacheKey(uri, digest)}:${byteLength}`;

const durationByDb = new WeakMap<D1Database, Map<string, number>>();
const DURATION_MEMORY_LIMIT = 4_096;

function rememberDuration(db: D1Database, key: string, samples: number) {
  let map = durationByDb.get(db);
  if (!map) {
    map = new Map();
    durationByDb.set(db, map);
  }
  map.delete(key);
  map.set(key, samples);
  while (map.size > DURATION_MEMORY_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Reads a previously verified 48 kHz sample count for immutable song audio so
 * feed refreshes never re-download evicted audio bytes. */
export async function readSongAudioDuration(
  db: D1Database | undefined,
  uri: string,
  digest: Hex,
  byteLength: number,
): Promise<number | undefined> {
  if (!db) return undefined;
  const key = songAudioDurationKey(uri, digest, byteLength);
  const inMem = durationByDb.get(db)?.get(key);
  if (inMem !== undefined) return inMem;
  try {
    const row = await db
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(key)
      .first<{ value: string }>();
    const samples = row ? Number(row.value) : NaN;
    if (Number.isSafeInteger(samples) && samples > 0) {
      rememberDuration(db, key, samples);
      return samples;
    }
  } catch {
    /* Minimal test fixtures without karaoke_state probe on demand. */
  }
  return undefined;
}

/** Persists a verified 48 kHz sample count for immutable song audio. Never throws. */
export async function noteSongAudioDuration(
  db: D1Database | undefined,
  uri: string,
  digest: Hex,
  byteLength: number,
  samples: number,
) {
  if (!db || !Number.isSafeInteger(samples) || samples <= 0) return;
  const key = songAudioDurationKey(uri, digest, byteLength);
  rememberDuration(db, key, samples);
  try {
    await db
      .prepare(
        `INSERT INTO karaoke_state(key,value) VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .bind(key, String(samples))
      .run();
  } catch {
    /* Minimal test fixtures without karaoke_state still keep the in-memory value. */
  }
}

/** Updates a file's "not before" date (now + 7 days) synchronously in RAM and
 * returns a D1 persistence thunk when the date is new, forced (post/fetch-back),
 * or has moved forward by at least a day. Zero awaits run synchronously so
 * callers with a zero-await final proof gate can schedule the thunk via waitUntil. */
export function noteMediaNotBeforeSync(
  db: D1Database | undefined,
  key: string,
  now: number,
  forcePersist = false,
): (() => Promise<void>) | undefined {
  if (!db || !Number.isSafeInteger(now) || now <= 0) return undefined;
  const target = now + MEDIA_CACHE_MIN_AGE_MS;
  const map = notBeforeMemoryFor(db);
  const existing = map.get(key);
  const notBefore = Math.max(existing?.notBefore ?? 0, target);
  const needsWrite =
    forcePersist ||
    !existing ||
    notBefore - existing.persistedNotBefore >= NOT_BEFORE_WRITE_INTERVAL_MS;
  if (!needsWrite) {
    touchNotBeforeMemory(db, key, {
      notBefore,
      persistedNotBefore: existing.persistedNotBefore,
    });
    return undefined;
  }
  touchNotBeforeMemory(db, key, {
    notBefore,
    persistedNotBefore: notBefore,
    inFlight: true,
  });
  return async () => {
    try {
      await db
        .prepare(
          `INSERT INTO karaoke_state(key,value) VALUES(?,?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value
           WHERE CAST(karaoke_state.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
        )
        .bind(key, String(notBefore))
        .run();
      const current = map.get(key);
      if (current && current.persistedNotBefore === notBefore) {
        touchNotBeforeMemory(db, key, {
          notBefore: current.notBefore,
          persistedNotBefore: current.persistedNotBefore,
        });
      }
    } catch {
      const communityId = communityIdFromNotBeforeKey(key);
      if (communityId) markMediaCacheRecoveryNeeded(db, communityId);
      const current = map.get(key);
      if (current && current.persistedNotBefore === notBefore) {
        if (existing) {
          touchNotBeforeMemory(db, key, {
            notBefore: current.notBefore,
            persistedNotBefore: existing.persistedNotBefore,
          });
        } else {
          map.delete(key);
        }
      }
    }
  };
}

/** Records that a published file was posted, fetched back, or played at `now`,
 * setting its "not before" date to at least `now + 7 days`. Never throws. */
export async function noteMediaNotBefore(
  db: D1Database | undefined,
  key: string,
  now: number,
  forcePersist = false,
) {
  const persist = noteMediaNotBeforeSync(db, key, now, forcePersist);
  if (persist) await persist();
}

/** Unconditionally writes a file's "not before" date (used when initializing
 * inherited files or resetting after a corrupt date or clock jump). Throws on
 * D1 failure so maintenance fails closed. */
export async function resetMediaNotBefore(
  db: D1Database,
  key: string,
  notBefore: number,
) {
  await db
    .prepare(
      `INSERT INTO karaoke_state(key,value) VALUES(?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    )
    .bind(key, String(notBefore))
    .run();
  touchNotBeforeMemory(db, key, { notBefore, persistedNotBefore: notBefore });
}

/** Removes the stored "not before" date for an evicted, withdrawn, or erased item. */
export async function forgetMediaNotBefore(
  db: D1Database | undefined,
  key: string,
) {
  if (!db) return;
  notBeforeMemoryByDb.get(dbToken(db))?.delete(key);
  try {
    await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key).run();
  } catch {
    /* Minimal test fixtures without karaoke_state have nothing to delete. */
  }
}

export interface MediaNotBeforeState {
  readonly dates: Map<string, number>;
  /** Keys backed by a valid durable row in `karaoke_state`. */
  readonly durableKeys: Set<string>;
  readonly corruptKeys: Set<string>;
}

/** Reads every stored "not before" date for `communityId`. Does NOT swallow D1
 * errors: callers must fail closed and drop nothing when state is unreadable.
 * In-memory entries can push a durable date later, never conceal a missing row. */
export async function readMediaNotBefore(
  db: D1Database,
  communityId: string,
): Promise<MediaNotBeforeState> {
  const from = mediaNotBeforePrefix(communityId);
  const dates = new Map<string, number>();
  const durableKeys = new Set<string>();
  const corruptKeys = new Set<string>();
  const { results } = await db
    .prepare("SELECT key,value FROM karaoke_state WHERE key>=? AND key<?")
    .bind(from, from.slice(0, -1) + ";")
    .all<{ key: string; value: string }>();
  for (const row of results) {
    const ts = Number(row.value);
    if (Number.isSafeInteger(ts) && ts > 0) {
      dates.set(row.key, ts);
      durableKeys.add(row.key);
    } else {
      corruptKeys.add(row.key);
    }
  }
  const mem = notBeforeMemoryByDb.get(dbToken(db));
  if (mem) {
    for (const [key, entry] of mem) {
      if (!key.startsWith(from) || corruptKeys.has(key)) continue;
      if (durableKeys.has(key)) {
        dates.set(key, Math.max(dates.get(key)!, entry.notBefore));
      } else if (entry.inFlight) {
        dates.set(key, entry.notBefore);
      } else {
        mem.delete(key);
      }
    }
  }
  return { dates, durableKeys, corruptKeys };
}

export interface MediaCacheClockState {
  readonly clock: number | undefined;
  readonly corrupt: boolean;
}

/** Reads the last trusted cache-maintenance clock for `communityId`. Throws on
 * D1 errors so maintenance fails closed when clock history cannot be read. */
export async function readMediaCacheClock(
  db: D1Database,
  communityId: string,
): Promise<MediaCacheClockState> {
  const key = mediaCacheClockKey(communityId);
  const row = await db
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(key)
    .first<{ value: string }>();
  let dbClock: number | undefined;
  if (row) {
    const parsed = Number(row.value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { clock: undefined, corrupt: true };
    }
    dbClock = parsed;
  }
  const memClock = clockMemoryByDb.get(dbToken(db))?.get(key)?.clock;
  const clock =
    dbClock !== undefined && memClock !== undefined
      ? Math.max(dbClock, memClock)
      : (dbClock ?? memClock);
  return { clock, corrupt: false };
}

/** Advances (or resets when `force = true`) the cache-maintenance clock anchor. */
export async function writeMediaCacheClock(
  db: D1Database,
  communityId: string,
  now: number,
  force = false,
) {
  if (!Number.isSafeInteger(now) || now <= 0) return;
  const key = mediaCacheClockKey(communityId);
  const map = clockMemoryFor(db);
  const existing = map.get(key);
  const clock = force ? now : Math.max(existing?.clock ?? 0, now);
  const needsWrite =
    force ||
    !existing ||
    clock - existing.persisted >= CLOCK_WRITE_INTERVAL_MS;
  if (!needsWrite) {
    map.set(key, { clock, persisted: existing.persisted });
    return;
  }
  if (force) {
    await db
      .prepare(
        `INSERT INTO karaoke_state(key,value) VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .bind(key, String(clock))
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO karaoke_state(key,value) VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value
         WHERE CAST(karaoke_state.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
      )
      .bind(key, String(clock))
      .run();
  }
  map.set(key, { clock, persisted: clock });
}

export interface MediaCacheRefusal {
  readonly nextTryAt: number;
  readonly attempts: number;
  readonly corrupt?: true;
}

/** Reads every persisted drop refusal for `communityId`, keyed by `retryKey`.
 * Throws on D1 errors so maintenance fails closed. */
export async function readMediaCacheRefusals(
  db: D1Database,
  communityId: string,
): Promise<Map<string, MediaCacheRefusal>> {
  const from = mediaCacheRefusedPrefix(communityId);
  const refusals = new Map<string, MediaCacheRefusal>();
  const { results } = await db
    .prepare("SELECT key,value FROM karaoke_state WHERE key>=? AND key<?")
    .bind(from, from.slice(0, -1) + ";")
    .all<{ key: string; value: string }>();
  for (const row of results) {
    const retryKey = row.key.slice(from.length);
    try {
      const parsed = JSON.parse(row.value) as {
        nextTryAt?: unknown;
        attempts?: unknown;
      };
      if (
        typeof parsed.nextTryAt === "number" &&
        Number.isSafeInteger(parsed.nextTryAt) &&
        parsed.nextTryAt > 0 &&
        typeof parsed.attempts === "number" &&
        Number.isSafeInteger(parsed.attempts) &&
        parsed.attempts >= 1
      ) {
        refusals.set(retryKey, {
          nextTryAt: parsed.nextTryAt,
          attempts: parsed.attempts,
        });
        continue;
      }
    } catch {
      /* Treated as corrupt refusal below (stays excluded from healthy cap). */
    }
    refusals.set(retryKey, {
      nextTryAt: Number.MAX_SAFE_INTEGER,
      attempts: 1,
      corrupt: true,
    });
  }
  return refusals;
}

/** Persists a drop refusal with escalating backoff so the item stays excluded
 * from healthy eviction across 24 hours and restarts until a later probe succeeds. */
export async function recordMediaCacheRefusal(
  db: D1Database,
  communityId: string,
  retryKey: string,
  now: number,
  previousAttempts = 0,
): Promise<MediaCacheRefusal> {
  const attempts = Math.max(1, previousAttempts + 1);
  const nextTryAt = now + refusalBackoffMs(attempts);
  const value: MediaCacheRefusal = { nextTryAt, attempts };
  await db
    .prepare(
      `INSERT INTO karaoke_state(key,value) VALUES(?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    )
    .bind(mediaCacheRefusedKey(communityId, retryKey), JSON.stringify(value))
    .run();
  return value;
}

/** Clears a persisted drop refusal once a later attempt succeeds or the item leaves. */
export async function clearMediaCacheRefusal(
  db: D1Database | undefined,
  communityId: string,
  retryKey: string,
) {
  if (!db) return;
  try {
    await db
      .prepare("DELETE FROM karaoke_state WHERE key=?")
      .bind(mediaCacheRefusedKey(communityId, retryKey))
      .run();
  } catch {
    /* Minimal test fixtures without karaoke_state have nothing to delete. */
  }
}

/** True only when a sealed song submission is already published and its
 * duplicate staging object was verified and removed by cache maintenance. */
export async function isPublishedStagingTrimmed(
  db: D1Database,
  submissionId: string,
): Promise<boolean> {
  try {
    const row = await db
      .withSession("first-primary")
      .prepare(
        `SELECT 1 AS trimmed FROM publication_jobs j
         JOIN karaoke_state k ON k.key=?
         WHERE j.submission_id=? AND j.phase='published'`,
      )
      .bind(stagingTrimmedKey(submissionId), submissionId)
      .first<{ trimmed: number }>();
    return row?.trimmed === 1;
  } catch {
    return false;
  }
}

/** Marks a published song's staging object as verified and trimmed. Matches
 * only a published job so an unfinished submission is never marked trimmed. */
export async function noteStagingTrimmed(
  db: D1Database,
  submissionId: string,
  now: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO karaoke_state(key,value)
       SELECT ?,? FROM publication_jobs WHERE submission_id=? AND phase='published'
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    )
    .bind(stagingTrimmedKey(submissionId), String(now), submissionId)
    .run();
  return result.meta.changes >= 1;
}

/** Rolls back a staging-trimmed marker when removing the local object fails. */
export async function unnoteStagingTrimmed(
  db: D1Database,
  submissionId: string,
) {
  await db
    .prepare("DELETE FROM karaoke_state WHERE key=?")
    .bind(stagingTrimmedKey(submissionId))
    .run();
}

export type MediaCacheBudgetKind = "fetchBack" | "trimProbe";

const budgetPrefix = (kind: MediaCacheBudgetKind, communityId: string) =>
  `mediaCache:budget:${kind}:${communityId}:`;

export function mediaCacheBudgetKey(
  kind: MediaCacheBudgetKind,
  communityId: string,
  now: number,
) {
  const day = new Date(now).toISOString().slice(0, 10);
  return `${budgetPrefix(kind, communityId)}${day}`;
}

/** Reads bytes already consumed today for `kind` on `communityId`. */
export async function readDailyMediaCacheBudget(
  db: D1Database,
  communityId: string,
  kind: MediaCacheBudgetKind,
  now: number,
): Promise<number> {
  const row = await db
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(mediaCacheBudgetKey(kind, communityId, now))
    .first<{ value: string }>();
  const parsed = row ? Number(row.value) : 0;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/** Atomically reserves `bytes` against the community's persisted UTC-day budget
 * for `kind`. Fails closed when the allowance is exceeded or state is unreadable. */
export async function consumeDailyMediaCacheBudget(
  db: D1Database | undefined,
  communityId: string,
  kind: MediaCacheBudgetKind,
  bytes: number,
  now: number,
  limit: number,
): Promise<boolean> {
  if (
    !db ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    bytes > limit
  ) {
    return false;
  }
  const key = mediaCacheBudgetKey(kind, communityId, now);
  try {
    const inserted = await db
      .prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,'0')")
      .bind(key)
      .run();
    const updated = await db
      .prepare(
        `UPDATE karaoke_state
         SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)
         WHERE key = ?
           AND value GLOB '[0-9]*'
           AND value NOT GLOB '*[^0-9]*'
           AND CAST(value AS INTEGER) + ? <= ?`,
      )
      .bind(bytes, key, bytes, limit)
      .run();
    if (inserted.meta.changes === 1) {
      const from = budgetPrefix(kind, communityId);
      await db
        .prepare("DELETE FROM karaoke_state WHERE key >= ? AND key < ?")
        .bind(from, key)
        .run()
        .catch(() => {});
    }
    return updated.meta.changes === 1;
  } catch {
    return false;
  }
}
