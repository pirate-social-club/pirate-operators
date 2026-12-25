// The published songs that Karaoke can never be made for, so that nobody is
// offered it and the author is told. A song still waiting for its alignment is
// not one of them. Whether a finished alignment makes a manifest is worked out
// once, by the maintenance tick, and kept beside the other song rows in
// karaoke_state, so an installed community needs no migration.
import type { Hex } from "viem";
import { hasSungWords } from "../packages/alignment/elevenlabs-response.ts";
import { hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { LyricManifest } from "../packages/community/lyric-manifest.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import type { PublicReadPorts } from "./community-public.ts";
import {
  ALIGNMENT_RETRY_MS,
  karaokeSpeechCapacity,
  speechReadiness,
  type AlignmentSpeechEnv,
} from "./karaoke-auto-alignment.ts";
import { KARAOKE_MAX_SEGMENT_MS, publishedLyrics } from "./karaoke-song.ts";
import { triesSpent } from "./karaoke-tries.ts";
import { songChange, songChangeKey } from "./song-changes.ts";

/** Raise this when publishedKaraokeManifest accepts other songs than before:
 * every song is then judged again. */
const RULES = 2;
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

interface IndexedKaraokeRow {
  post_id: Hex;
  quarantined: number;
  lyrics_sha256: string | null;
  state: string | null;
  started_at: number | null;
  spent: number | null;
  verdict: string | null;
  metadata_json: string | null;
}

const indexedKaraoke = `SELECT p.post_id, p.quarantined, json_extract(l.value,'$.sha256') AS lyrics_sha256,
  a.state, a.started_at, (${triesSpent}) AS spent, k.value AS verdict, s.metadata_json
  FROM public_post_revisions p
  LEFT JOIN json_each(p.manifest_json,'$.media') l ON json_extract(l.value,'$.role')='lyrics'
  LEFT JOIN song_alignments a ON a.community_id=p.community_id AND a.post_id=p.post_id
    AND json_extract(a.request_json,'$.intent.lyricsSha256')=json_extract(l.value,'$.sha256')
  LEFT JOIN karaoke_state k ON k.key=${verdictKey}
  LEFT JOIN media_submissions s ON s.post_id=p.post_id`;

function submissionHasSungWords(metadataJson: string | null, lyricsSha256?: string | null) {
  if (!metadataJson) return undefined;
  try {
    const { lyrics } = JSON.parse(metadataJson) as { lyrics?: LyricManifest };
    if (!lyrics || (lyricsSha256 && hashJson(lyrics) !== lyricsSha256)) return undefined;
    return hasSungWords(lyrics);
  } catch { return undefined; }
}

const isKaraokeUnavailable = (row: IndexedKaraokeRow, nowMs: number) =>
  !row.lyrics_sha256 ||
  row.state === "unavailable" ||
  ((row.state === "uncertain" || (row.state === "running" && (row.started_at ?? 0) <= nowMs - ALIGNMENT_RETRY_MS)) && Boolean(row.spent)) ||
  (row.state === "complete" && row.verdict === '"unusable"') ||
  submissionHasSungWords(row.metadata_json, row.lyrics_sha256) === false;

/** Songs Karaoke can never be made for: no sung words, failed for good, tries
 * used up, or an unusable timing verdict. */
export async function songsWithoutKaraoke(db: D1Database, communityId: string, nowMs: number) {
  const { results } = await db
    .prepare(
      `${indexedKaraoke} WHERE p.community_id=?1 AND p.quarantined=0
      AND p.revision=(SELECT MAX(r.revision) FROM public_post_revisions r
        WHERE r.community_id=p.community_id AND r.post_id=p.post_id)
      AND (l.value IS NULL OR a.state IS NULL OR a.state!='complete' OR k.value='"unusable"')
      ORDER BY p.post_id`,
    )
    .bind(communityId)
    .all<IndexedKaraokeRow>();
  return [...new Set(results.filter((row) => isKaraokeUnavailable(row, nowMs)).map((row) => row.post_id))];
}

/** Answers Karaoke readiness from D1 before asking the chain. Returns only when
 * a finished usable alignment (or an unindexed song) may proceed. */
export async function checkKaraokeReadiness(
  db: D1Database, env: AlignmentSpeechEnv, config: CommunityConfig, postId: Hex, nowMs = Date.now(),
) {
  insist(!(await songChange(db, config.communityId, postId)).withdrawnAt, "public_song_not_found", 404);
  const [indexed, sub] = await Promise.all([
    db.prepare(`${indexedKaraoke} WHERE p.community_id=? AND p.post_id=? ORDER BY p.revision DESC LIMIT 1`)
      .bind(config.communityId, postId).first<IndexedKaraokeRow>(),
    db.prepare(
      `SELECT s.metadata_json, j.phase,
        EXISTS(SELECT 1 FROM media_stems m WHERE m.submission_id=s.submission_id AND m.slot='vocals' AND m.state='sealed') AS has_vocal,
        EXISTS(SELECT 1 FROM publication_catalog_obligations o WHERE o.job_id=j.job_id
          AND json_extract(o.intent_json,'$.communityId')=? AND json_extract(o.intent_json,'$.configurationRevision')=?
          AND ${awaitingCatalog("j", "o")}) AS awaiting_catalog
      FROM media_submissions s JOIN publication_jobs j ON j.submission_id=s.submission_id
      WHERE s.post_id=? AND s.upload_state='sealed' AND json_extract(j.authority_json,'$.communityId')=?
      ORDER BY s.created_at DESC LIMIT 1`,
    ).bind(config.communityId, config.configurationRevision, postId, config.communityId)
      .first<{ metadata_json: string; phase: string; has_vocal: number; awaiting_catalog: number }>()
      .catch((error: unknown) => {
        if (error instanceof Error && /no such table/i.test(error.message)) return null;
        throw error;
      }),
  ]);
  if (indexed?.quarantined || (!indexed && !sub)) return;
  if (sub?.phase === "failed" || (!indexed && sub && !sub.awaiting_catalog && sub.phase !== "published"))
    insist(false, "public_song_not_found", 404);
  if (indexed) {
    insist(!isKaraokeUnavailable(indexed, nowMs), "karaoke_timing_unavailable", 404);
    if (indexed.state === "complete") return;
    if (indexed.state === "received" || (indexed.state === "running" && nowMs - (indexed.started_at ?? 0) < ALIGNMENT_RETRY_MS))
      insist(false, "karaoke_preparing", 404);
  }
  insist(sub?.has_vocal && (sub.awaiting_catalog || sub.phase === "published") &&
    submissionHasSungWords(sub.metadata_json, indexed?.lyrics_sha256) !== false, "karaoke_timing_unavailable", 404);
  insist(env.COMMUNITY_SPEECH_SERVICE, "karaoke_timing_unavailable", 404);
  const speech = await speechReadiness(env.COMMUNITY_SPEECH_SERVICE);
  insist(speech !== "missing", "karaoke_timing_unavailable", 404);
  if (speech === "unknown") insist(false, "karaoke_preparing", 404);
  insist(await karaokeSpeechCapacity(env).catch(() => true), "karaoke_coming_tomorrow", 404);
  insist(false, "karaoke_preparing", 404);
}
