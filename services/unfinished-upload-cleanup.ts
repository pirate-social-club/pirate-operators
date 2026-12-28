// Removes song uploads that were started and never posted, with their files.
//
// An upload may be resumed for a week. After that a sweep takes the row over,
// deletes the files and last the row. Sealed songs, jobs and their chosen
// covers are never removed.
//
// A late audio or stem put can still escape its final listing. New cover
// puts are recoverable independently of the submission.
import { insist, token } from "../packages/community/common.ts";
import { cleanupLeasePrefix as TAKEN } from "../packages/community/song-artwork-version.ts";

export const UNFINISHED_UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** A stem added or finished this recently means someone is still at work. */
const RECENT_STEM_MS = 24 * 60 * 60 * 1000;
// A taken row looks like an upload in progress that never times out, so no
// uploader can continue it. Only another sweep can take it again.
const NEVER = Number.MAX_SAFE_INTEGER;
const UPLOADS_PER_SWEEP = 5;
const PAGES_PER_SWEEP = 40;

const TAKEN_SQL = `COALESCE(substr(s.upload_lease,1,${TAKEN.length}),'')='${TAKEN}'`;
const NO_JOB_SQL =
  "NOT EXISTS(SELECT 1 FROM publication_jobs j WHERE j.submission_id=s.submission_id)";
/** Binds: started before, now, now, stems before, stems before. */
const REMOVABLE_SQL = `s.upload_state<>'sealed' AND ${NO_JOB_SQL} AND (${TAKEN_SQL} OR (
  s.created_at<=? AND s.upload_lease_until<=? AND NOT EXISTS(SELECT 1 FROM media_stems m
    WHERE m.submission_id=s.submission_id
      AND (m.lease_until>? OR m.created_at>? OR COALESCE(m.sealed_at,0)>?))))`;

interface Taken {
  submission_id: string;
  post_id: string;
  metadata_json: string;
}

/** Also drops the stem rows, so none can claim a file that is about to go. */
async function take(db: D1Database, id: string, bounds: number[]) {
  const lease = TAKEN + token();
  // The new key holds nothing. With the old one, an uploader that finds its
  // finished file there would put the row back to uploaded.
  const [row] = await db.batch<Taken>([
    db
      .prepare(
        `UPDATE media_submissions AS s SET upload_state='uploading',upload_lease=?,upload_lease_until=?,
          object_key=?,object_etag=NULL,metadata_json=json_remove(metadata_json,'$.draftArtwork')
        WHERE s.submission_id=? AND ${REMOVABLE_SQL}
        RETURNING submission_id,post_id,metadata_json`,
      )
      .bind(lease, NEVER, `staging/${id}/${token()}`, id, ...bounds),
    db
      .prepare(
        "DELETE FROM media_stems WHERE submission_id=? AND EXISTS(SELECT 1 FROM media_submissions WHERE submission_id=? AND upload_lease=?)",
      )
      .bind(id, id, lease),
  ]);
  const taken = row!.results[0];
  return taken && { ...taken, lease };
}

// The put itself carries the recovery record. A writer can lose the reply or
// finish after the last prefix listing, even after the submission disappears.
// Visit one page before taking any rows. Wrap at the end so late keys behind
// the cursor and failed deletions are seen again.
async function recoverCovers(
  db: D1Database,
  media: R2Bucket,
  communityId: string,
  failures: unknown[],
) {
  const prefix = `song-artwork/${communityId}/`;
  const checkpoint = `draftCoverScan:${communityId}`;
  const previous = await db.withSession("first-primary")
    .prepare("SELECT value FROM karaoke_state WHERE key=?").bind(checkpoint).first<string>("value");
  const cursor: string | undefined = previous ? JSON.parse(previous).cursor : undefined;
  // Do not let an overlapping run move a newer checkpoint backwards, even
  // if both visits saw the same page in different passes.
  const advance = async (next?: string) => {
    const write = await db.prepare(
      `INSERT INTO karaoke_state(key,value) VALUES(?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE karaoke_state.value=?`,
    ).bind(checkpoint, JSON.stringify({ pass: token(), cursor: next }), previous).run();
    return write.meta.changes === 1;
  };
  let page: R2Objects;
  try {
    page = await media.list({ prefix, limit: 32, cursor });
    insist(!page.truncated || (page.cursor && page.cursor !== cursor), "invalid_cover_cursor", 500);
  } catch (error) {
    if (cursor) await advance();
    throw error;
  }
  if (page.truncated || previous) {
    if (!(await advance(page.truncated ? page.cursor : undefined))) return 0;
  }
  const candidates = [];
  for (const { key } of page.objects) {
    if (!key.startsWith(prefix)) continue;
    const match = /^(0x[0-9a-f]{64})\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(key.slice(prefix.length));
    if (match) candidates.push({ post: match[1], version: match[2], key });
  }
  if (!candidates.length) return 0;

  // Age cannot fence a paused writer. Leave every unsealed post alone,
  // including taken rows. Post IDs are never reused, and sealing atomically
  // replaces the draft with immutable job authority. A single primary read
  // sees either side of that handoff. Missing authority cannot prove disposal.
  const { results } = await db.withSession("first-primary").prepare(
    `SELECT json_extract(o.value,'$.key') AS object_key FROM json_each(?) o
     LEFT JOIN media_submissions s ON s.post_id=json_extract(o.value,'$.post')
     LEFT JOIN publication_jobs j ON j.submission_id=s.submission_id
     WHERE s.post_id IS NULL OR (
       s.upload_state='sealed' AND json_type(s.metadata_json,'$.draftArtwork') IS NULL
       AND json_extract(j.authority_json,'$.communityId')=?
       AND (json_type(j.authority_json,'$.artwork') IS NULL OR (
         json_type(j.authority_json,'$.artwork.version')='text'
         AND json_extract(j.authority_json,'$.artwork.version')<>json_extract(o.value,'$.version'))))`,
  ).bind(JSON.stringify(candidates), communityId).all<{ object_key: string }>();
  const keys = [];
  for (const { object_key } of results) {
    try {
      const head = await media.head(object_key);
      if (head?.customMetadata?.draftcover === object_key) keys.push(object_key);
    } catch (error) {
      failures.push(error);
    }
  }
  if (keys.length) await media.delete(keys);
  return keys.length;
}

export async function cleanupUnfinishedUploads(
  db: D1Database,
  media: R2Bucket | undefined,
  communityId: string,
  now: () => number = Date.now,
) {
  const time = now(),
    result = { removed: 0, files: 0 };
  insist(
    /^0x[0-9a-f]{64}$/.test(communityId) && Number.isSafeInteger(time) && time >= 0,
    "invalid_upload_cleanup_scope",
    500,
  );
  if (!media) return result;
  const bounds = [
    time - UNFINISHED_UPLOAD_RETENTION_MS,
    time,
    time,
    time - RECENT_STEM_MS,
    time - RECENT_STEM_MS,
  ];
  // Taken rows come last and in random order, since each attempt renames the
  // lease. One that keeps failing cannot hold up the others.
  const { results: due } = await db
    .prepare(
      `SELECT s.submission_id FROM media_submissions s WHERE ${REMOVABLE_SQL}
      ORDER BY ${TAKEN_SQL},CASE WHEN ${TAKEN_SQL} THEN s.upload_lease END,s.created_at LIMIT ?`,
    )
    .bind(...bounds, UPLOADS_PER_SWEEP)
    .all<{ submission_id: string }>();
  const failures: unknown[] = [];
  // Count the recovery page against the same budget. A failure here must
  // not prevent the normal sweep from making progress.
  let pages = 1;
  try {
    result.files += await recoverCovers(db, media, communityId, failures);
  } catch (error) {
    failures.push(error);
  }
  /** False when this sweep has done enough. The next one continues. */
  const empty = async (prefix: string) => {
    for (;;) {
      if (pages++ >= PAGES_PER_SWEEP) return false;
      const page = await media.list({ prefix, limit: 1000 });
      const keys = page.objects.map((object) => object.key);
      if (!keys.length) return !page.truncated;
      await media.delete(keys);
      result.files += keys.length;
      if (!page.truncated) return true;
    }
  };
  for (const { submission_id: id } of due) {
    try {
      const row = await take(db, id, bounds);
      if (!row) continue;
      insist(
        /^[0-9a-f-]{36}$/.test(id) && /^0x[0-9a-f]{64}$/.test(row.post_id),
        "invalid_upload_cleanup_identity",
        500,
      );
      let done = true;
      for (const prefix of [
        `staging/${id}/`,
        `stems/${id}/`,
        `song-artwork/${communityId}/${row.post_id}/`,
      ])
        done = done && (await empty(prefix));
      if (!done) break;
      // Retain the row on any metadata change or late stem.
      const removed = await db
        .prepare(
          `DELETE FROM media_submissions AS s WHERE s.submission_id=? AND s.upload_state='uploading'
            AND s.upload_lease=? AND s.metadata_json=? AND ${NO_JOB_SQL}
            AND NOT EXISTS(SELECT 1 FROM media_stems m WHERE m.submission_id=s.submission_id)
          RETURNING submission_id`,
        )
        .bind(id, row.lease, row.metadata_json)
        .all();
      result.removed += removed.results.length;
      if (removed.results.length)
        await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(`publicSong:${communityId}:${row.post_id}`).run();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "upload_cleanup_failed");
  return result;
}
