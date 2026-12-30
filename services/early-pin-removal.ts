import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { CommunityError, insist } from "../packages/community/common.ts";
import { managedRequest } from "../packages/community/managed-client.ts";
import { OWNER_PIN_REMOVE_PATH, type ReleaseRole } from "../packages/release/artifacts.ts";
import type { FirstSongDriverPorts } from "./first-song-driver.ts";

export const EARLY_PIN_REMOVED = "early_pin_removed";
const roles: Readonly<Record<string, ReleaseRole>> = {
  pin_audio: "audio", pin_lyrics: "lyrics", pin_manifest: "post_manifest",
};
/** A few each time, in any order: some that keep failing must not hold up the rest. */
const REMOVED_AT_ONCE = 6;
const CANDIDATE_LIMIT = 64;
const QUICK_RETRIES = 2;
const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const MAX_BACKOFF_ENTRIES = 1024;
/** Only errors proven impossible to ever succeed are marked permanently on the row.
 * Missing credentials and generic 4xx responses remain retryable with backoff so
 * this release and the first update can finish them once the underlying state recovers. */
const IMPOSSIBLE_REMOVAL_ERRORS = new Set([
  "community_pin_generation_unknown",
  "unsupported_release_artifact",
  "media_storage_bucket_gone",
]);

function isImpossibleRemovalError(error: unknown): error is CommunityError {
  return error instanceof CommunityError && IMPOSSIBLE_REMOVAL_ERRORS.has(error.code);
}

function removalErrorCode(error: unknown, fallback: string) {
  return error instanceof CommunityError
    ? error.code
    : error instanceof Error && error.message
      ? error.message
      : fallback;
}

type RetryState = { failures: number; nextAt: number };
const retryStates = new WeakMap<D1Database, Map<string, RetryState>>();
function retriesFor(db: D1Database) {
  let map = retryStates.get(db);
  if (!map) {
    map = new Map();
    retryStates.set(db, map);
  }
  return map;
}
function isDue(map: Map<string, RetryState>, key: string, now: number) {
  const state = map.get(key);
  return !state || state.nextAt <= now;
}
function noteTransientFailure(map: Map<string, RetryState>, key: string, now: number) {
  const failures = (map.get(key)?.failures ?? 0) + 1;
  const waitMs = failures <= QUICK_RETRIES
    ? 0
    : Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(20, failures - QUICK_RETRIES - 1));
  map.delete(key);
  if (map.size >= MAX_BACKOFF_ENTRIES) map.delete(map.keys().next().value!);
  map.set(key, { failures, nextAt: now + waitMs });
}

/** Files that were sent before their song's catalog entry was ready, of songs
 * that ended without a signed post. Such a song can never be posted, so its
 * files are taken back. A song that sent its files only after its catalog step
 * keeps them as before, and so does every song that can still go on. */
export async function removeEarlyPins(
  db: D1Database,
  release: () => FirstSongDriverPorts["release"] | undefined,
  now = Date.now(),
) {
  const { results } = await db.withSession("first-primary").prepare(
    `SELECT o.operation_id,o.job_id,o.step FROM external_operations o JOIN publication_jobs j ON j.job_id=o.job_id
     WHERE j.phase='failed' AND j.lease_until<=?
       AND json_extract(j.authority_json,'$.policy.version')=? AND json_extract(j.authority_json,'$.policy.sha256')=?
       AND o.step IN ('pin_audio','pin_lyrics','pin_manifest') AND o.status IN ('prepared','running','uncertain','confirmed')
       AND NOT EXISTS(SELECT 1 FROM external_operations p WHERE p.job_id=o.job_id AND p.step='publication' AND p.prepared_json IS NOT NULL)
       AND EXISTS(SELECT 1 FROM external_operations e LEFT JOIN external_operations c ON c.job_id=e.job_id AND c.step='catalog_reserve'
         WHERE e.job_id=o.job_id AND e.step IN ('pin_audio','pin_lyrics','pin_manifest') AND e.started_at IS NOT NULL
           AND (c.completed_at IS NULL OR e.started_at<=c.completed_at))
     ORDER BY random() LIMIT ${CANDIDATE_LIMIT}`,
  ).bind(now, CATALOG_OWNER_POLICY_VERSION, CATALOG_OWNER_POLICY_HASH)
    .all<{ operation_id: string; job_id: string; step: string }>();
  const retries = retriesFor(db);
  const due = results.filter((row) => isDue(retries, row.operation_id, now)).slice(0, REMOVED_AT_ONCE);
  if (!due.length) return;
  const ports = release();
  if (!ports?.communityStorage) return;
  const errors: unknown[] = [];
  for (const row of due)
    try {
      const { body } = await managedRequest(ports.client, OWNER_PIN_REMOVE_PATH, "release_pin_remove",
        { jobId: row.job_id, role: roles[row.step]! });
      const kept = body.kept === "community_return";
      insist(kept || body.removed === true, "early_pin_removal_pending", 503);
      // Retain the receipt and close the operation with the actual outcome.
      await db.prepare(
        `UPDATE external_operations SET status='failed',error_code=?,completed_at=? WHERE operation_id=?
         AND status IN ('prepared','running','uncertain','confirmed')
         AND EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND phase='failed')`,
      ).bind(kept ? "early_pin_kept" : EARLY_PIN_REMOVED, now, row.operation_id, row.job_id).run();
      retries.delete(row.operation_id);
    } catch (error) {
      if (isImpossibleRemovalError(error)) {
        await db.prepare(
          `UPDATE external_operations SET status='failed',error_code=?,completed_at=? WHERE operation_id=?
           AND status IN ('prepared','running','uncertain','confirmed')
           AND EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND phase='failed')`,
        ).bind(error.code, now, row.operation_id, row.job_id).run();
        retries.delete(row.operation_id);
      } else {
        noteTransientFailure(retries, row.operation_id, now);
      }
      errors.push(error);
    }
  // Permanent failures are noted once and reported once; transient ones back
  // off per row. One file must not hold up the others.
  if (errors.length) throw errors[0];
}

/** Files of songs the owner withdrew. Uses the same pin-removal queue as
 * removed videos and early song pins: each step runs once, permanent failures
 * are noted once and reported once, transient failures back off per row, and
 * shared CIDs stay while another post still uses them. */
export async function removeWithdrawnSongPins(
  db: D1Database,
  communityId: string,
  release: () => FirstSongDriverPorts["release"] | undefined,
  now = Date.now(),
) {
  const { results } = await db.withSession("first-primary").prepare(
    `SELECT o.operation_id,o.job_id,o.step,k.key AS state_key
     FROM external_operations o
     JOIN publication_jobs j ON j.job_id=o.job_id
     JOIN media_submissions s ON s.submission_id=j.submission_id
     JOIN karaoke_state k ON k.key=?||s.post_id
     WHERE json_extract(k.value,'$.withdrawnAt') IS NOT NULL
       AND o.step IN ('pin_audio','pin_lyrics','pin_manifest')
       AND o.status IN ('prepared','running','uncertain','confirmed')
       AND json_extract(k.value,'$.unpinned_'||o.step) IS NULL
     ORDER BY random() LIMIT ${CANDIDATE_LIMIT}`,
  ).bind(`publicSong:${communityId}:`).all<{ operation_id: string; job_id: string; step: string; state_key: string }>();
  const retries = retriesFor(db);
  const due = results
    .filter((row) => isDue(retries, `${row.state_key}:${row.step}`, now))
    .slice(0, REMOVED_AT_ONCE);
  if (!due.length) return;
  const ports = release();
  if (!ports?.communityStorage) return;
  const errors: unknown[] = [];
  for (const row of due) {
    const role = roles[row.step];
    if (!role) continue;
    const retryKey = `${row.state_key}:${row.step}`;
    try {
      const { body } = await managedRequest(ports.client, OWNER_PIN_REMOVE_PATH, "release_pin_remove",
        { jobId: row.job_id, role });
      const kept = body.kept === "community_return";
      insist(kept || body.removed === true, "withdrawn_song_pin_removal_pending", 503);
      await db.prepare(
        `UPDATE karaoke_state
         SET value=json_set(value, ?, ?)
         WHERE key=? AND json_extract(value,'$.withdrawnAt') IS NOT NULL`,
      ).bind(`$.unpinned_${row.step}`, kept ? "kept" : "removed", row.state_key).run();
      retries.delete(retryKey);
    } catch (error) {
      if (isImpossibleRemovalError(error)) {
        await db.prepare(
          `UPDATE karaoke_state
           SET value=json_set(
             value,
             ?, ?,
             '$.unpinImpossibleAt', COALESCE(json_extract(value,'$.unpinImpossibleAt'), ?),
             '$.unpinError', ?
           )
           WHERE key=? AND json_extract(value,'$.withdrawnAt') IS NOT NULL`,
        ).bind(`$.unpinned_${row.step}`, error.code, now, error.code, row.state_key).run();
        retries.delete(retryKey);
      } else {
        const code = removalErrorCode(error, "withdrawn_song_pin_removal_pending");
        await db.prepare(
          `UPDATE karaoke_state
           SET value=json_set(
             value,
             '$.unpinFailedAt', COALESCE(json_extract(value,'$.unpinFailedAt'), ?),
             '$.unpinError', ?
           )
           WHERE key=? AND json_extract(value,'$.withdrawnAt') IS NOT NULL`,
        ).bind(now, code, row.state_key).run();
        noteTransientFailure(retries, retryKey, now);
      }
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}

/** Withdrawn songs whose files could not be removed from storage. Stays visible
 * on the row until every pin step is removed/kept, or for proven-impossible
 * steps until the owner has seen the notice (stable id and timestamp). */
export async function lateWithdrawnSongPinRemovals(
  db: D1Database,
  communityId: string,
  before: number,
  limit: number,
): Promise<{ id: string; at: number; state: "retrying" | "impossible" }[]> {
  const prefix = `publicSong:${communityId}:`;
  const prefixEnd = `publicSong:${communityId};`;
  const { results } = await db.prepare(
    `SELECT substr(k.key, ?) AS post_id,
            COALESCE(
              json_extract(k.value,'$.unpinImpossibleAt'),
              json_extract(k.value,'$.unpinFailedAt'),
              json_extract(k.value,'$.withdrawnAt')
            ) AS at,
            CASE WHEN json_extract(k.value,'$.unpinImpossibleAt') IS NOT NULL
              THEN 'impossible' ELSE 'retrying' END AS state
     FROM karaoke_state k
     WHERE k.key >= ? AND k.key < ?
       AND json_extract(k.value,'$.withdrawnAt') IS NOT NULL
       AND (
         json_extract(k.value,'$.unpinImpossibleAt') IS NOT NULL
         OR (
           EXISTS (
             SELECT 1 FROM media_submissions s
             JOIN publication_jobs j ON j.submission_id=s.submission_id
             JOIN external_operations o ON o.job_id=j.job_id
             WHERE s.post_id=substr(k.key, ?)
               AND o.step IN ('pin_audio','pin_lyrics','pin_manifest')
               AND o.status IN ('prepared','running','uncertain','confirmed')
               AND json_extract(k.value,'$.unpinned_'||o.step) IS NULL
           )
           AND (
             json_extract(k.value,'$.unpinFailedAt') IS NOT NULL
             OR json_extract(k.value,'$.withdrawnAt')<=?
           )
         )
       )
     ORDER BY at DESC, post_id DESC LIMIT ?`,
  ).bind(prefix.length + 1, prefix, prefixEnd, prefix.length + 1, before, limit)
    .all<{ post_id: string; at: number; state: "retrying" | "impossible" }>();
  return results.map((row) => ({ id: `song-unpin:${row.post_id}`, at: Number(row.at), state: row.state }));
}
