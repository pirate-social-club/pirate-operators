/** Play timestamps and staging-trim notes for the server's published-media
 * cache. Stored in karaoke_state (installed by 0008_karaoke.sql on every
 * community) so no SQL migration is added and batch 30 still opens the DB. */
import type { Hex } from "viem";
import { publicIpfsCacheKey } from "./public-ipfs-cache.ts";

/** At most one D1 timestamp write per item per hour; fresh plays stay in RAM
 * immediately so LRU eviction never treats a newly played item as stale. */
export const PLAY_WRITE_INTERVAL_MS = 60 * 60_000;
const MEMORY_LIMIT = 4_096;

interface MemoryEntry {
  playedAt: number;
  persistedAt: number;
}
const memoryByDb = new WeakMap<D1Database, Map<string, MemoryEntry>>();

function memoryFor(db: D1Database) {
  let map = memoryByDb.get(db);
  if (!map) {
    map = new Map();
    memoryByDb.set(db, map);
  }
  return map;
}

function touchMemory(db: D1Database, key: string, entry: MemoryEntry) {
  const map = memoryFor(db);
  map.delete(key);
  map.set(key, entry);
  while (map.size > MEMORY_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const mediaPlayedPrefix = (communityId: string) =>
  `mediaPlayed:${communityId}:`;

export const videoPlayedKey = (communityId: string, mediaId: string) =>
  `${mediaPlayedPrefix(communityId)}video:${mediaId}`;

export const ipfsPlayedKey = (
  communityId: string,
  uri: string,
  digest: Hex,
) => `${mediaPlayedPrefix(communityId)}ipfs:${publicIpfsCacheKey(uri, digest)}`;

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

/** Records that a published song or video was played or fetched back at `now`.
 * Never throws: playback must not fail if a minimal test DB lacks karaoke_state. */
export async function noteMediaPlayed(
  db: D1Database | undefined,
  key: string,
  now: number,
  persist = false,
) {
  if (!db || !Number.isSafeInteger(now) || now <= 0) return;
  const map = memoryFor(db);
  const existing = map.get(key);
  const playedAt = Math.max(existing?.playedAt ?? 0, now);
  if (
    !persist &&
    existing &&
    now >= existing.persistedAt &&
    now - existing.persistedAt < PLAY_WRITE_INTERVAL_MS
  ) {
    touchMemory(db, key, { playedAt, persistedAt: existing.persistedAt });
    return;
  }
  touchMemory(db, key, { playedAt, persistedAt: now });
  try {
    await db
      .prepare(
        `INSERT INTO karaoke_state(key,value) VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value
         WHERE CAST(karaoke_state.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
      )
      .bind(key, String(playedAt))
      .run();
  } catch {
    // Retry on the next play if the write failed, while keeping playedAt in RAM.
    const current = map.get(key);
    if (current && current.persistedAt === now) {
      touchMemory(db, key, {
        playedAt: current.playedAt,
        persistedAt: existing?.persistedAt ?? 0,
      });
    }
  }
}

/** Removes play-tracking state for a withdrawn or erased media item. */
export async function forgetMediaPlayed(
  db: D1Database | undefined,
  key: string,
) {
  if (!db) return;
  memoryByDb.get(db)?.delete(key);
  try {
    await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(key).run();
  } catch {
    /* Minimal test fixtures without karaoke_state have nothing to delete. */
  }
}

/** Reads every recorded play timestamp for `communityId`, combining persisted
 * rows in karaoke_state with fresher in-memory timestamps from this process. */
export async function readMediaPlayed(
  db: D1Database,
  communityId: string,
): Promise<Map<string, number>> {
  const from = mediaPlayedPrefix(communityId);
  const played = new Map<string, number>();
  try {
    const { results } = await db
      .prepare("SELECT key,value FROM karaoke_state WHERE key>=? AND key<?")
      .bind(from, from.slice(0, -1) + ";")
      .all<{ key: string; value: string }>();
    for (const row of results) {
      const ts = Number(row.value);
      if (Number.isSafeInteger(ts) && ts > 0) played.set(row.key, ts);
    }
  } catch {
    /* Minimal test fixtures without karaoke_state fall back to memory/publish times. */
  }
  const mem = memoryByDb.get(db);
  if (mem) {
    for (const [key, entry] of mem) {
      if (!key.startsWith(from)) continue;
      played.set(key, Math.max(played.get(key) ?? 0, entry.playedAt));
    }
  }
  return played;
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
