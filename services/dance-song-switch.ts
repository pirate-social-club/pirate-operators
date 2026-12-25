/** Whether a published song offers Dance. Every song with audio does unless the
 * community controller switched it off, or its audio cannot be used.
 *
 * Only exceptions are stored. They share community_media_recovery with the
 * other named Dance maintenance records, so an installed community needs no
 * migration. A song without a row is on. */
import { insist } from "../packages/community/common.ts";
import { filesLostGuard, unresolvedKey } from "../packages/community/lost-files.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";
import { songChangeKey } from "./song-changes.ts";

const prefix = (community: string) => `dance-song:${community}:`;
const OFF = "off";
const unsupported = (songRevision: number) => `unsupported:${songRevision}`;

export interface DanceSongExceptions {
  off: string[];
  unsupported: string[];
}

/** Holds while the controller has not switched this song off. */
export function danceSongOnFence(
  community: string,
  postId: string,
): DanceFence {
  return {
    sql: "NOT EXISTS(SELECT 1 FROM community_media_recovery WHERE community_id=? AND after_id='off')",
    values: [prefix(community) + postId],
  };
}

export async function danceSongIsOff(
  db: D1Database,
  community: string,
  postId: string,
) {
  return !!(await db
    .prepare(
      "SELECT 1 AS off FROM community_media_recovery WHERE community_id=? AND after_id=?",
    )
    .bind(prefix(community) + postId, OFF)
    .first());
}

/** The statement for the controller's choice. The caller supplies authority. */
export function danceSongSwitchStatement(
  db: D1Database,
  community: string,
  postId: string,
  enabled: boolean,
) {
  return db
    .prepare(
      `INSERT INTO community_media_recovery(community_id,after_id,revision) VALUES(?,?,0)
       ON CONFLICT(community_id) DO UPDATE SET after_id=excluded.after_id,
         revision=community_media_recovery.revision+1`,
    )
    .bind(prefix(community) + postId, enabled ? "on" : OFF);
}

/** Remember that this revision's audio cannot be used, so later ticks do not
 * fetch it again. A controller's off choice always wins. */
export async function markDanceSongUnsupported(
  db: D1Database,
  community: string,
  postId: string,
  songRevision: number,
) {
  await db
    .prepare(
      `INSERT INTO community_media_recovery(community_id,after_id,revision) VALUES(?,?,0)
       ON CONFLICT(community_id) DO UPDATE SET after_id=excluded.after_id,
         revision=community_media_recovery.revision+1
       WHERE community_media_recovery.after_id!='off'`,
    )
    .bind(prefix(community) + postId, unsupported(songRevision))
    .run();
}

const LATEST = `p.community_id=?1 AND p.quarantined=0
  AND p.revision=(SELECT MAX(r.revision) FROM public_post_revisions r
    WHERE r.community_id=?1 AND r.post_id=p.post_id)`;

export async function danceSongPublished(
  db: D1Database,
  community: string,
  postId: string,
) {
  const row = await db
    .prepare(
      `SELECT p.revision,EXISTS(SELECT 1 FROM dance_host_song_keys k
        JOIN dance_host_selections s ON s.community_id=k.community_id
        AND s.song_key=k.song_key AND s.reference_id='' AND s.offer_id=''
        WHERE k.community_id=?1 AND k.post_id=p.post_id) AS selected
       FROM public_post_revisions p WHERE ${LATEST} AND p.post_id=?2`,
    )
    .bind(community, postId)
    .first<{ revision: number; selected: number }>();
  insist(row, "dance_song_not_found", 404);
  return { revision: row.revision, selected: row.selected === 1 };
}

/** Hold while no song is being published and no Live broadcast is being set up
 * or on air. A job that waits for a person does not count: it could wait for
 * good. Communities without Live have no broadcast table. */
export async function danceSweepFences(
  db: D1Database,
  community: string,
): Promise<DanceFence[]> {
  const live = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'",
    )
    .first();
  return [
    {
      sql: `NOT EXISTS(SELECT 1 FROM publication_jobs WHERE phase IN ('admission','pin_audio','pin_lyrics',
        'registration','pin_manifest','publication','catalog_reserve','catalog_confirm','uncertain'))`,
      values: [],
    },
    ...(live
      ? [
          {
            sql: "NOT EXISTS(SELECT 1 FROM live_broadcasts WHERE community_id=? AND admission_state IN ('preparing','live'))",
            values: [community],
          },
        ]
      : []),
  ];
}

export async function danceFencesHold(
  db: D1Database,
  fences: readonly DanceFence[],
) {
  return !!(await db
    .prepare(`SELECT 1 AS held WHERE ${fences.map((f) => `(${f.sql})`).join(" AND ")}`)
    .bind(...fences.flatMap((f) => f.values))
    .first());
}

/** Whether a published song of this community is not yet in public_post_revisions. */
export async function hasUnindexedPublishedSong(
  db: D1Database,
  community: string,
) {
  return !!(await db
    .prepare(
      `SELECT 1 FROM publication_jobs j
       JOIN media_submissions s ON s.submission_id=j.submission_id
       WHERE j.phase='published'
         AND json_extract(j.authority_json,'$.communityId')=?1
         AND NOT EXISTS(SELECT 1 FROM public_post_revisions p
           WHERE p.community_id IN (?1,?2) AND p.post_id=s.post_id)
         AND NOT EXISTS(SELECT 1 FROM transaction_guards g
           WHERE g.guard_id=?3||s.post_id)
         AND NOT EXISTS(SELECT 1 FROM karaoke_state c
           WHERE c.key=${songChangeKey("?1", "s.post_id")}
           AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
       LIMIT 1`,
    )
    .bind(community, unresolvedKey(community), filesLostGuard(community, ""))
    .first());
}

/** One published song with audio and no Dance selection: the named one, or any.
 * Songs published before this existed are found the same way. The choice is
 * random so that a song that keeps failing cannot hold back the others. */
export async function songAwaitingDance(
  db: D1Database,
  community: string,
  postId: string | null,
) {
  return db
    .prepare(
      `SELECT p.post_id AS postId,p.revision FROM public_post_revisions p
       WHERE ${LATEST} AND (?3 IS NULL OR p.post_id=?3)
       AND EXISTS(SELECT 1 FROM json_each(p.manifest_json,'$.media') m
         WHERE json_extract(m.value,'$.role')='audio')
       AND NOT EXISTS(SELECT 1 FROM community_media_recovery w
         WHERE w.community_id=?2||p.post_id
         AND w.after_id IN ('off','unsupported:'||p.revision))
       AND NOT EXISTS(SELECT 1 FROM karaoke_state c
         WHERE c.key=${songChangeKey("?1", "p.post_id")}
         AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
       AND NOT EXISTS(SELECT 1 FROM dance_host_song_keys k
         JOIN dance_host_selections s ON s.community_id=k.community_id
         AND s.song_key=k.song_key AND s.reference_id='' AND s.offer_id=''
         WHERE k.community_id=?1 AND k.post_id=p.post_id)
       ORDER BY random() LIMIT 1`,
    )
    .bind(community, prefix(community), postId)
    .first<{ postId: string; revision: number }>();
}

/** Songs that do not offer Dance, for the song page and the song lists. */
export async function danceSongExceptions(
  db: D1Database,
  community: string,
): Promise<DanceSongExceptions> {
  const rows = (
    await db
      .prepare(
        `SELECT p.post_id AS postId,w.after_id AS state FROM public_post_revisions p
         JOIN community_media_recovery w ON w.community_id=?2||p.post_id
         WHERE ${LATEST} AND w.after_id IN ('off','unsupported:'||p.revision)
         ORDER BY p.post_id`,
      )
      .bind(community, prefix(community))
      .all<{ postId: string; state: string }>()
  ).results;
  return {
    off: rows.filter((r) => r.state === OFF).map((r) => r.postId),
    unsupported: rows.filter((r) => r.state !== OFF).map((r) => r.postId),
  };
}
