// Tells the recognition service that a song has ended here, so that it stops
// nobody else's. The service keeps a song it has accepted until it is finished,
// and it asks this site about each step; for an ended song it gets no answer.
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import type { CatalogPublicationPorts } from "../packages/community/catalog-publication.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { CommunityError, insist } from "../packages/community/common.ts";
import { acceptedIntent } from "../packages/recognition/intent.ts";
import { reservationClient } from "../packages/recognition/reservation-client.ts";

export const CATALOG_CANCELLED = "catalog_cancelled";
/** A few each time. The rest follow with the next look. */
const ASKED_AT_ONCE = 3;
const FIRST_PAUSE_MS = 60_000, LONGEST_PAUSE_MS = 60 * 60_000;
/** Ended for good, asked for at the service, never signed and never posted. */
const ENDED = `j.phase='failed' AND j.lease_until<=?
  AND json_extract(j.authority_json,'$.policy.version')=? AND json_extract(j.authority_json,'$.policy.sha256')=?
  AND c.step='catalog_reserve' AND c.status IN ('prepared','running','uncertain','confirmed')
  AND o.posting_json IS NULL AND NOT EXISTS(SELECT 1 FROM external_operations p WHERE p.job_id=j.job_id AND p.step='publication'
    AND (p.prepared_json IS NOT NULL OR p.status NOT IN ('planned','failed')))`;
const FROM = `publication_jobs j JOIN external_operations c ON c.job_id=j.job_id JOIN publication_catalog_obligations o ON o.job_id=j.job_id`;

/** Asks until the service has answered, with growing pauses. An older service
 * refuses the request, and then everything stays as it was. The pauses are kept
 * in memory only: a new process asks at once, which changes nothing. */
export function endedSongCancels() {
  let cursor: [number | null, string | null] = [null, null];
  const next = new Map<string, { at: number; pause: number }>();
  /** A database without this table has never asked the service for a song. */
  const asks = async (db: D1Database) => await db.withSession("first-primary")
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='publication_catalog_obligations'").first() !== null;
  return async (db: D1Database, ports: () => { catalog?: CatalogPublicationPorts }, config: CommunityConfig, now = Date.now()) => {
    const profile = config.policies.recognition;
    if (!profile || !await asks(db)) return;
    const bound = [now, CATALOG_OWNER_POLICY_VERSION, CATALOG_OWNER_POLICY_HASH];
    // Start just below the last row examined, wrapping to the newest at the end.
    // On the first look the comparison is NULL for every row.
    const { results } = await db.withSession("first-primary").prepare(
      `SELECT j.job_id,j.updated_at,o.intent_json FROM ${FROM} WHERE ${ENDED}
       ORDER BY ((j.updated_at,j.job_id) < (?,?)) DESC, j.updated_at DESC, j.job_id DESC LIMIT 100`,
    ).bind(...bound, ...cursor).all<{ job_id: string; updated_at: number; intent_json: string }>();
    const due: typeof results = [];
    for (const row of results) {
      // Advance even through a full page in backoff, but never past an untried row.
      cursor = [row.updated_at, row.job_id];
      if ((next.get(row.job_id)?.at ?? 0) <= now) due.push(row);
      if (due.length === ASKED_AT_ONCE) break;
    }
    const catalog = due.length ? ports().catalog : undefined;
    if (!catalog) return;
    await Promise.all(due.map(async ({ job_id: id, intent_json }) => {
      try {
        const client = reservationClient({ profile, publisher: catalog.publisher, transport: catalog.transport, now: catalog.now,
          current: async () => {},
          beforeSend: async () => insist(await db.withSession("first-primary").prepare(`SELECT 1 FROM ${FROM} WHERE j.job_id=? AND ${ENDED}`)
            .bind(id, ...bound).first(), "publication_changed", 409) });
        await client.cancel(acceptedIntent(JSON.parse(intent_json)), config.configurationRevision);
        // The result stays in the record. Only its state says that it is over.
        await db.prepare(`UPDATE external_operations SET status='failed',error_code=? WHERE job_id=? AND step='catalog_reserve'
          AND EXISTS(SELECT 1 FROM publication_jobs WHERE job_id=? AND phase='failed')`).bind(CATALOG_CANCELLED, id, id).run();
        next.delete(id);
      } catch (error) {
        const pause = Math.min(LONGEST_PAUSE_MS, (next.get(id)?.pause ?? FIRST_PAUSE_MS / 2) * 2);
        next.set(id, { at: now + pause, pause });
        console.warn(JSON.stringify({ event: "community_ended_song_cancel", jobId: id, code: error instanceof CommunityError ? error.code : "unexpected", nextAskSeconds: pause / 1000 }));
      }
    }));
  };
}
/** One per process, shared by its scheduler ticks. */
export const cancelEndedSongs = endedSongCancels();
