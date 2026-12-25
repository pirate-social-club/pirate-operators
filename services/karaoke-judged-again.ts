// Earlier releases refused an alignment whose word list has a phrase in
// brackets as one entry, and an unavailable song is never sent again. Its answer
// is still in its row, so it is judged once more by today's rules, without the
// provider. That it had its turn is kept beside the other song rows in
// karaoke_state, so an installed community needs no migration.
import { hasPhrase } from "../packages/alignment/elevenlabs-response.ts";

/** The row's key in SQL, for a query that already names the operation. */
export const judgedAgainKey = (operationId: string) =>
  `'karaokeJudgedAgain:'||${operationId}`;

function refusedForPhrase(responseJson: string) {
  try {
    return hasPhrase(JSON.parse(JSON.parse(responseJson).body));
  } catch {
    return false; // Not an answer with words: refused for something else.
  }
}

/** Gives an unavailable alignment its one more turn. Returns whether it is a
 * saved answer again; one refused for another reason stays as it is. */
export async function judgeAnswerAgain(db: D1Database, operationId: string) {
  const answer = await db
    .prepare(
      "SELECT response_json FROM song_alignments WHERE operation_id=? AND state='unavailable'",
    )
    .bind(operationId)
    .first<string>("response_json");
  if (!answer) return false;
  const turn = db
    .prepare(
      `INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(${judgedAgainKey("?")},'true')`,
    )
    .bind(operationId);
  if (!refusedForPhrase(answer)) {
    await turn.run();
    return false;
  }
  // Both or neither, so a stop in between cannot cost the song its turn.
  const [reopened] = await db.batch([
    db
      .prepare(
        `UPDATE song_alignments SET state='received',completed_at=NULL
        WHERE operation_id=?1 AND state='unavailable' AND response_json=?2
        AND NOT EXISTS(SELECT 1 FROM karaoke_state WHERE key=${judgedAgainKey("?1")})`,
      )
      .bind(operationId, answer),
    turn,
  ]);
  return reopened!.meta.changes === 1;
}
