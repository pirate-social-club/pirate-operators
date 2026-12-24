// Deletes sign-in challenges and sessions that nobody can use any more. Every
// request for a challenge writes a row, before anybody has signed in.
import { SIGN_IN_SESSION_S } from "../packages/community/accounts.ts";

const DAY_MS = 86_400_000;
/** At most this many rows of each kind. The next run goes on. */
const ROWS_PER_RUN = 1000;
/** Up to where no unused challenge is left, so that a run does not pass the
 * used ones before that again. After a restart it starts over. */
const cleared = new WeakMap<D1Database, number>();

export async function deleteOldSignIns(
  db: D1Database,
  now: () => number = Date.now,
) {
  const time = now(),
    unusedBefore = time - DAY_MS,
    // The readback of a live session joins the challenge it was opened with. A
    // session starts before its challenge expires, so it has ended by then.
    allBefore = time - SIGN_IN_SESSION_S * 1000;
  let from = cleared.get(db) ?? allBefore;
  if (from < allBefore || from > unusedBefore) from = allBefore;
  // Each search follows the index on expires_at and meets only what it deletes,
  // or used challenges that it has not passed before.
  const [, unused] = await db.batch<{ expires_at: number }>([
    db
      .prepare(
        `DELETE FROM login_challenges WHERE challenge_id IN (SELECT challenge_id FROM login_challenges
        WHERE expires_at<=? ORDER BY expires_at LIMIT ?)`,
      )
      .bind(allBefore, ROWS_PER_RUN),
    db
      .prepare(
        `DELETE FROM login_challenges WHERE challenge_id IN (SELECT challenge_id FROM login_challenges
        WHERE expires_at>=? AND expires_at<=? AND consumed=0 ORDER BY expires_at LIMIT ?)
        RETURNING expires_at`,
      )
      .bind(from, unusedBefore, ROWS_PER_RUN),
    db
      .prepare(
        `DELETE FROM community_sessions WHERE session_hash IN (SELECT session_hash FROM community_sessions
        WHERE expires_at<=? ORDER BY expires_at LIMIT ?)`,
      )
      .bind(time, ROWS_PER_RUN),
  ]);
  const rows = unused!.results;
  cleared.set(
    db,
    rows.length < ROWS_PER_RUN
      ? unusedBefore
      : rows.reduce((last, row) => Math.max(last, row.expires_at), from),
  );
}
