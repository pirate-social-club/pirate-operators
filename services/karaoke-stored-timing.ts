// What this community's own stored alignment says about a song, for whoever
// checks a result of it. A result alone cannot show why a line is missing.
import { hashJson } from "../packages/community/common.ts";
import type { LyricManifest } from "../packages/community/lyric-manifest.ts";
import type { AlignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import { linesWithoutLength } from "../packages/karaoke/published-manifest.ts";

/** The lines that Karaoke leaves out of these words, by the one finished
 * alignment made for exactly them. Without one no line may be left out. */
export async function storedLinesWithoutLength(
  db: D1Database,
  lyrics: LyricManifest,
): Promise<ReadonlySet<string>> {
  const result = await db
    .prepare(
      `SELECT result_json FROM song_alignments WHERE community_id=? AND post_id=?
      AND lyrics_revision=? AND state='complete'
      AND json_extract(request_json,'$.intent.lyricsSha256')=?`,
    )
    .bind(lyrics.communityId, lyrics.postId, lyrics.revision, hashJson(lyrics))
    .first<string>("result_json");
  return linesWithoutLength(
    result ? (JSON.parse(result) as AlignmentResult).words : [],
  );
}
