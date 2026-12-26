// How often a song's alignment is tried again after its answer was lost: a
// server error, a timeout, or a stop of the site in the middle. Such a try may
// have been paid for, so there are few of them, further and further apart. The
// count is kept beside the other song rows in karaoke_state, so it survives a
// restart and an installed community needs no migration.
import type { Hex } from "viem";

const MINUTE = 60 * 1000;
/** The wait before each further try, from the start of the one that was lost.
 * The first is far longer than any send can last, so two never overlap. */
export const LOST_ALIGNMENT_PAUSES_MS = [
  15 * MINUTE,
  2 * 60 * MINUTE,
  12 * 60 * MINUTE,
];
const LAST = LOST_ALIGNMENT_PAUSES_MS.length;

/** The further tries an alignment row `a` has used, in SQL: none for a row
 * without a count, which an earlier release left behind. */
export const usedTries = `(SELECT CAST(t.value AS INTEGER) FROM karaoke_state t
  WHERE t.key='karaokeTries:'||a.community_id||':'||a.post_id||':'||a.lyrics_revision)`;
/** No further try is left for the alignment row `a`. */
export const triesSpent = `COALESCE(${usedTries},0)>=${LAST}`;
/** The last try was lost. Bind the latest start that has timed out. */
export const lostAndSpent = `((a.state='uncertain' OR (a.state='running' AND COALESCE(a.started_at,0)<=?)) AND ${triesSpent})`;

export interface AlignmentTryKey {
  communityId: string;
  postId: Hex;
  lyricsRevision: number;
}
const keyOf = (song: AlignmentTryKey) =>
  `karaokeTries:${song.communityId}:${song.postId}:${song.lyricsRevision}`;

/** Starts the count of an alignment before its first send. */
export async function countTries(db: D1Database, song: AlignmentTryKey) {
  await db
    .prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,'0')")
    .bind(keyOf(song))
    .run();
}

/** Lets a lost alignment be sent once more and counts that, both or neither.
 * Only the row that was read is taken: one that was sent, answered or finished
 * since stays as it is. A row without a count gets this one try and no other. */
export async function reopenLostAlignment(
  db: D1Database,
  song: AlignmentTryKey,
  seen: { startedAt: number | null; tries: number | null },
) {
  const unchanged = `community_id=? AND post_id=? AND lyrics_revision=?
      AND state IN ('uncertain','running') AND response_json IS NULL AND started_at IS ?`,
    row = [song.communityId, song.postId, song.lyricsRevision, seen.startedAt],
    tries = seen.tries === null ? LAST : seen.tries + 1;
  const [, reopened] = await db.batch([
    db
      .prepare(
        `INSERT INTO karaoke_state(key,value) SELECT ?,? FROM song_alignments
        WHERE ${unchanged} ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .bind(keyOf(song), String(tries), ...row),
    db
      .prepare(
        `UPDATE song_alignments SET state='planned',execution_token=NULL WHERE ${unchanged}`,
      )
      .bind(...row),
  ]);
  return reopened!.meta.changes === 1;
}
