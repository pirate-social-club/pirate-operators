import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { insist } from "../packages/community/common.ts";
import { managedRequest } from "../packages/community/managed-client.ts";
import { OWNER_PIN_REMOVE_PATH, type ReleaseRole } from "../packages/release/artifacts.ts";
import type { FirstSongDriverPorts } from "./first-song-driver.ts";

export const EARLY_PIN_REMOVED = "early_pin_removed";
const roles: Readonly<Record<string, ReleaseRole>> = {
  pin_audio: "audio", pin_lyrics: "lyrics", pin_manifest: "post_manifest",
};
/** A few each time, in any order: some that keep failing must not hold up the rest. */
const REMOVED_AT_ONCE = 6;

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
     ORDER BY random() LIMIT ${REMOVED_AT_ONCE}`,
  ).bind(now, CATALOG_OWNER_POLICY_VERSION, CATALOG_OWNER_POLICY_HASH)
    .all<{ operation_id: string; job_id: string; step: string }>();
  if (!results.length) return;
  const ports = release();
  if (!ports?.communityStorage) return;
  const errors: unknown[] = [];
  for (const row of results)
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
    } catch (error) {
      errors.push(error);
    }
  // The next look asks again. One file must not hold up the others.
  if (errors.length) throw errors[0];
}

/** Files of songs the owner withdrew. Uses the same pin-removal queue as
 * removed videos and early song pins: each step runs once, failures repeat on
 * the next tick, and shared CIDs stay while another post still uses them. */
export async function removeWithdrawnSongPins(
  db: D1Database,
  communityId: string,
  release: () => FirstSongDriverPorts["release"] | undefined,
) {
  const { results } = await db.withSession("first-primary").prepare(
    `SELECT o.operation_id,o.job_id,o.step,k.key AS state_key
     FROM external_operations o
     JOIN publication_jobs j ON j.job_id=o.job_id
     JOIN media_submissions s ON s.submission_id=j.submission_id
     JOIN karaoke_state k ON k.key=?||s.post_id
     -- A withdrawn post can still need its manifest for catalog confirmation.
     WHERE j.phase IN ('published','failed')
       AND json_extract(k.value,'$.withdrawnAt') IS NOT NULL
       AND o.step IN ('pin_audio','pin_lyrics','pin_manifest')
       AND o.status IN ('prepared','running','uncertain','confirmed')
       AND json_extract(k.value,'$.unpinned_'||o.step) IS NULL
     ORDER BY random() LIMIT ${REMOVED_AT_ONCE}`,
  ).bind(`publicSong:${communityId}:`).all<{ operation_id: string; job_id: string; step: string; state_key: string }>();
  if (!results.length) return;
  const ports = release();
  if (!ports?.communityStorage) return;
  const errors: unknown[] = [];
  for (const row of results) {
    const role = roles[row.step];
    if (!role) continue;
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
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}
