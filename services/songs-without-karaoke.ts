// The published songs that Karaoke can never be made for, so that nobody is
// offered it and the author is told. A song still waiting for its alignment is
// not one of them. Whether a finished alignment makes a manifest is worked out
// once, by the maintenance tick, and kept beside the other song rows in
// karaoke_state, so an installed community needs no migration.
import type { Hex } from "viem";
import { hashJson } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { ALIGNMENT_RETRY_MS } from "./karaoke-auto-alignment.ts";
import { KARAOKE_MAX_SEGMENT_MS, publishedLyrics } from "./karaoke-song.ts";
import { triesSpent } from "./karaoke-tries.ts";
import { songChangeKey } from "./song-changes.ts";

/** Raise this when publishedKaraokeManifest accepts other songs than before:
 * every song is then judged again. */
const RULES = 1;
/** Songs judged in one tick, so that it stays short. */
const SONGS_PER_TICK = 20;
const verdictKey = `'karaokeVerdict:${RULES}:'||a.operation_id`;

/** The alignment of each song's current words, with its verdict if it has one. */
const currentAlignments = `FROM song_alignments a
  JOIN public_post_revisions p ON p.community_id=a.community_id AND p.post_id=a.post_id
  AND p.revision=(SELECT MAX(r.revision) FROM public_post_revisions r
    WHERE r.community_id=a.community_id AND r.post_id=a.post_id)
  JOIN json_each(p.manifest_json,'$.media') l
  ON json_extract(l.value,'$.role')='lyrics'
  AND json_extract(l.value,'$.sha256')=json_extract(a.request_json,'$.intent.lyricsSha256')
  LEFT JOIN karaoke_state k ON k.key=${verdictKey}
  WHERE a.community_id=?`;

/** Judges finished alignments that have no verdict yet, in no fixed order: songs
 * whose words cannot be read now must not keep the others from their turn. */
export async function judgeTimedSongs(
  db: D1Database,
  config: CommunityConfig,
  reads: PublicReadPorts,
) {
  const { results } = await db
    .prepare(
      `SELECT a.post_id,a.result_json,${verdictKey} AS verdict_key,
      json_extract(l.value,'$.sha256') AS lyrics_sha256 ${currentAlignments}
      AND a.state='complete' AND k.key IS NULL
      AND NOT EXISTS(SELECT 1 FROM karaoke_state c
        WHERE c.key=${songChangeKey("a.community_id", "a.post_id")}
        AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
      ORDER BY RANDOM() LIMIT ${SONGS_PER_TICK}`,
    )
    .bind(config.communityId)
    .all<{ post_id: Hex; result_json: string; verdict_key: string; lyrics_sha256: Hex }>();
  for (const row of results) {
    let lyrics;
    try {
      lyrics = await publishedLyrics(db, config, reads, row.post_id);
    } catch {
      continue; // Its words cannot be read now: no verdict.
    }
    // Corrected since: these words say nothing about the older alignment.
    if (hashJson(lyrics) !== row.lyrics_sha256) continue;
    let verdict = "usable";
    try {
      publishedKaraokeManifest(
        lyrics,
        JSON.parse(row.result_json),
        KARAOKE_MAX_SEGMENT_MS,
      );
    } catch (error) {
      verdict = "unusable";
      console.warn(
        JSON.stringify({
          event: "karaoke_song_unusable",
          postId: row.post_id,
          code: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
    await db
      .prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(row.verdict_key, JSON.stringify(verdict))
      .run();
  }
}

/** An alignment that cannot be read is never bought again, and one that was
 * lost only a few times, so in the end its song has no Karaoke either. One still
 * running long after any send ended was cut off by a stop of the site: it may
 * have been paid for, so it is lost too. */
export async function songsWithoutKaraoke(
  db: D1Database,
  communityId: string,
  nowMs: number,
) {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT a.post_id ${currentAlignments}
      AND (a.state='unavailable'
        OR ((a.state='uncertain' OR (a.state='running' AND COALESCE(a.started_at,0)<=?)) AND ${triesSpent}) OR (a.state='complete' AND k.value='"unusable"'))
      ORDER BY a.post_id`,
    )
    .bind(communityId, nowMs - ALIGNMENT_RETRY_MS)
    .all<{ post_id: Hex }>();
  return results.map((row) => row.post_id);
}
