// Deletes sign-in challenges and sessions that nobody can use any more. Every
// request for a challenge writes a row, before anybody has signed in.
import { SIGN_IN_SESSION_S } from "../packages/community/accounts.ts";

const DAY_MS = 86_400_000;
/** At most this many rows of each kind. The next run goes on. */
const ROWS_PER_RUN = 1000;

export async function deleteOldSignIns(
  db: D1Database,
  now: () => number = Date.now,
) {
  const time = now();
  const old = (table: string, key: string, which: string, before: number) =>
    db
      .prepare(
        `DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table}
        WHERE ${which}expires_at<=? ORDER BY expires_at LIMIT ?)`,
      )
      .bind(before, ROWS_PER_RUN);
  await db.batch([
    old("login_challenges", "challenge_id", "consumed=0 AND ", time - DAY_MS),
    // The readback of a live session joins the challenge it was opened with. A
    // session starts before its challenge expires, so it has ended by then.
    old("login_challenges", "challenge_id", "consumed=1 AND ", time - SIGN_IN_SESSION_S * 1000),
    old("community_sessions", "session_hash", "", time),
  ]);
}
