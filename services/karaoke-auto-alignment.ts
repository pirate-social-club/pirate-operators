// Times a Web2 community's published songs for Karaoke without asking the host
// to sign for each one. The host opted in by selecting Karaoke and saving an
// ElevenLabs key, so every published song with a vocal gets its forced
// alignment: right after publication, and again on each maintenance tick until
// it has one or its tries are used up. Songs published before this existed are
// found the same way.
import type { Hex } from "viem";
import { hasSungWords } from "../packages/alignment/elevenlabs-response.ts";
import { hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { filesLostGuard, unresolvedKey } from "../packages/community/lost-files.ts";
import { syncPublicSongs, type PublicReadPorts } from "./community-public.ts";
import {
  alignPublishedSong,
  publishedLyrics,
  publishedStem,
  type AlignmentSendPorts,
} from "./karaoke-song.ts";
import type { KaraokeEnv } from "./karaoke-community.ts";
import {
  speechAdmissionObjectName,
  type SpeechAdmissionPolicy,
} from "./study-speech-admission.ts";
import {
  reserveCommunitySpeech,
  type SpeechAdmissionEnv,
} from "./study-speech-reservation.ts";
import {
  LOST_ALIGNMENT_PAUSES_MS,
  reopenLostAlignment,
  usedTries,
} from "./karaoke-tries.ts";
import { judgeAnswerAgain, judgedAgainKey } from "./karaoke-judged-again.ts";
import { songChangeKey } from "./song-changes.ts";

/** How long a song waits after a send the provider refused or never got. */
export const ALIGNMENT_RETRY_MS = 15 * 60 * 1000;
/** The one send, including its upload and the provider's answer. */
const ALIGNMENT_SEND_MS = 120 * 1000;
/** Answered by the host's speech proxy, never by the provider. */
export const SPEECH_READY_URL = "https://api.elevenlabs.io/ready";

export type AlignmentSpeechEnv = SpeechAdmissionEnv &
  Pick<KaraokeEnv, "KARAOKE_SERVICE_MODE" | "KARAOKE_SPEECH_BUDGET"> & {
    COMMUNITY_SPEECH_SERVICE?: AlignmentSendPorts["speechService"];
  };

/** The speech budget one alignment uses, taken just before it is sent. */
export function alignmentSpeech(
  env: AlignmentSpeechEnv,
  requestId: string,
  payloadDigest: Hex,
) {
  let reservation:
    | Awaited<ReturnType<typeof reserveCommunitySpeech>>
    | undefined;
  return {
    beforeSend:
      env.KARAOKE_SERVICE_MODE === "internal"
        ? async () => {
            if (env.SPEECH_ADMISSION_CONFIG && env.SPEECH_BUDGET) {
              reservation = await reserveCommunitySpeech(
                env,
                "website-karaoke",
                requestId,
                payloadDigest,
                1,
                null, // The community's own work, not a member's practice.
              );
              return;
            }
            insist(
              env.KARAOKE_SPEECH_BUDGET,
              "speech_budget_unconfigured",
              503,
            );
            await env.KARAOKE_SPEECH_BUDGET.getByName(
              "elevenlabs-service",
            ).claim();
          }
        : undefined,
    /** An alignment still planned was never made, so it costs nothing. One
     * that did not finish may have been, so it is charged and left unknown. */
    async settle(state: string) {
      await reservation?.resolve(
        state === "complete"
          ? "succeeded"
          : state === "planned"
            ? "refused"
            : "unknown",
        { schema: "pirate.song-alignment/1", state },
      );
    },
    async abandon() {
      await reservation
        ?.resolve("unknown", {
          schema: "pirate.song-alignment/1",
          outcome: "failed",
        })
        .catch(() => undefined);
    },
  };
}

interface Candidate {
  post_id: Hex;
  operation_id: string | null;
  state: string | null;
  lyrics_revision: number | null;
  started_at: number | null;
  tries: number | null;
}
const lost = (state: string | null) =>
  state === "uncertain" || state === "running";
/** The provider's answer is saved, so the song needs no send. */
const answered = (state: string | null) =>
  state === "received" || state === "unavailable";
/** Published songs with a sealed vocal whose current words have no settled
 * alignment. A running one belongs to whoever claimed it until no send can
 * still be under way; then its answer is lost, as an uncertain one's is, and it
 * is due again after its pause while tries are left. An unavailable one was
 * answered, and is never sent again; its answer gets one more look, see
 * karaoke-judged-again.ts.
 *
 * Each revision of a song's words has its own alignment. A published post pins
 * its current words by hash, and their revision number is part of what is
 * hashed, so an alignment is this revision's when it was made for that hash. */
async function unalignedSongs(
  db: D1Database,
  communityId: string,
  nowMs: number,
) {
  return (
    await db
      .prepare(
        `SELECT s.post_id,a.operation_id,a.state,a.lyrics_revision,a.started_at,${usedTries} AS tries
      FROM media_submissions s
      JOIN publication_jobs j ON j.submission_id=s.submission_id
      JOIN media_stems m ON m.submission_id=s.submission_id
      JOIN public_post_revisions p ON p.community_id=?1 AND p.post_id=s.post_id
      AND p.revision=(SELECT MAX(r.revision) FROM public_post_revisions r
        WHERE r.community_id=?1 AND r.post_id=s.post_id)
      JOIN json_each(p.manifest_json,'$.media') l
      ON json_extract(l.value,'$.role')='lyrics'
      LEFT JOIN song_alignments a ON a.community_id=?1 AND a.post_id=s.post_id
      AND json_extract(a.request_json,'$.intent.lyricsSha256')
        =json_extract(l.value,'$.sha256')
      WHERE s.upload_state='sealed' AND j.phase='published'
      AND json_extract(j.authority_json,'$.communityId')=?1
      AND m.slot='vocals' AND m.state='sealed'
      AND NOT EXISTS(SELECT 1 FROM karaoke_state c
        WHERE c.key=${songChangeKey("?1", "s.post_id")}
        AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
      AND (a.state IS NULL OR a.state='received'
        OR (a.state='unavailable' AND a.response_json IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM karaoke_state d WHERE d.key=${judgedAgainKey("a.operation_id")}))
        OR (a.state='planned' AND COALESCE(a.started_at,0)<=?2)
        OR (a.state IN ('uncertain','running') AND COALESCE(a.started_at,0)
          <=?3-json_extract(?4,'$['||COALESCE(${usedTries},0)||']')))
      ORDER BY s.created_at,s.submission_id`,
      )
      .bind(
        communityId,
        nowMs - ALIGNMENT_RETRY_MS,
        nowMs,
        JSON.stringify(LOST_ALIGNMENT_PAUSES_MS),
      )
      .all<Candidate>()
  ).results;
}

/** Whether the host's speech proxy holds an active key ("ready"), knows none
 * is saved ("missing"), or could not be checked right now ("unknown"). */
export async function speechReadiness(
  service: NonNullable<AlignmentSendPorts["speechService"]>,
): Promise<"ready" | "missing" | "unknown"> {
  try {
    const response = await service.fetch(
      new Request(SPEECH_READY_URL, { method: "POST" }),
    );
    if (response.status === 200) {
      await response.body?.cancel();
      return "ready";
    }
    const body = (await response.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    return body?.error === "speech_credential_missing" ? "missing" : "unknown";
  } catch {
    return "unknown";
  }
}

/** Whether the host's speech proxy is up and holds a usable key. Asked before
 * a song claims its one call, so neither a host that is still starting nor a
 * missing key can spend it. */
export async function speechReady(
  service: NonNullable<AlignmentSendPorts["speechService"]>,
) {
  return (await speechReadiness(service)) === "ready";
}

/** Whether the day's voice budget still has room for a Karaoke alignment. */
export async function karaokeSpeechCapacity(env: AlignmentSpeechEnv) {
  if (env.KARAOKE_SERVICE_MODE !== "internal") return true;
  const budget = env.SPEECH_ADMISSION_CONFIG && env.SPEECH_BUDGET
    ? env.SPEECH_BUDGET.getByName(speechAdmissionObjectName(JSON.parse(env.SPEECH_ADMISSION_CONFIG) as SpeechAdmissionPolicy))
    : env.KARAOKE_SPEECH_BUDGET?.getByName("elevenlabs-service");
  return budget ? (typeof budget.hasCapacity === "function" ? budget.hasCapacity("website-karaoke", 1) : true) : false;
}

function warn(event: string, detail: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ event, ...detail }));
}
const codeOf = (error: unknown) =>
  error instanceof Error && error.message
    ? error.message
    : "karaoke_alignment_unavailable";

/** Whether this community has any non-withdrawn published song with sealed vocals. */
async function hasPublishedVocalSong(db: D1Database, communityId: string) {
  return !!(await db
    .prepare(
      `SELECT 1 FROM media_submissions s
       JOIN publication_jobs j ON j.submission_id=s.submission_id
       JOIN media_stems m ON m.submission_id=s.submission_id
       WHERE s.upload_state='sealed' AND j.phase='published'
         AND json_extract(j.authority_json,'$.communityId')=?1
         AND m.slot='vocals' AND m.state='sealed'
         AND NOT EXISTS(SELECT 1 FROM karaoke_state c
           WHERE c.key=${songChangeKey("?1", "s.post_id")}
           AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
       LIMIT 1`,
    )
    .bind(communityId)
    .first());
}

/** Whether a published vocal song of this community is not yet in public_post_revisions. */
async function hasUnindexedVocalSong(db: D1Database, communityId: string) {
  return !!(await db
    .prepare(
      `SELECT 1 FROM media_submissions s
       JOIN publication_jobs j ON j.submission_id=s.submission_id
       JOIN media_stems m ON m.submission_id=s.submission_id
       WHERE s.upload_state='sealed' AND j.phase='published'
         AND json_extract(j.authority_json,'$.communityId')=?1
         AND m.slot='vocals' AND m.state='sealed'
         AND NOT EXISTS(SELECT 1 FROM public_post_revisions p
           WHERE p.community_id IN (?1,?2) AND p.post_id=s.post_id)
         AND NOT EXISTS(SELECT 1 FROM transaction_guards g
           WHERE g.guard_id=?3||s.post_id)
         AND NOT EXISTS(SELECT 1 FROM karaoke_state c
           WHERE c.key=${songChangeKey("?1", "s.post_id")}
           AND json_extract(c.value,'$.withdrawnAt') IS NOT NULL)
       LIMIT 1`,
    )
    .bind(communityId, unresolvedKey(communityId), filesLostGuard(communityId, ""))
    .first());
}

/**
 * Aligns published songs that still need it, sending at most one per call so a
 * tick stays short. A song that cannot be aligned yet waits for the next call;
 * sweep-level failures reach the scheduler so the owner is told.
 */
export async function alignUntimedSongs(input: {
  env: AlignmentSpeechEnv;
  db: D1Database;
  media: R2Bucket;
  config: CommunityConfig;
  reads: PublicReadPorts;
  now?: () => number;
  /** When false, skip syncing the chain if every published vocal song in D1 is already indexed and aligned. */
  syncIdle?: boolean;
}) {
  const { env, db, media, config, reads, syncIdle = true } = input,
    now = input.now ?? Date.now,
    service = env.COMMUNITY_SPEECH_SERVICE,
    outcomes: Array<{ postId: Hex; state: string }> = [];
  if (!service) return outcomes;
  let songs = await unalignedSongs(db, config.communityId, now());
  const needsSync =
    songs.length > 0 ||
    (await hasUnindexedVocalSong(db, config.communityId)) ||
    (syncIdle && (await hasPublishedVocalSong(db, config.communityId)));
  if (!needsSync) return outcomes;
  await syncPublicSongs(db, config, reads);
  songs = await unalignedSongs(db, config.communityId, now());
  if (!songs.length) return outcomes;
  const ready =
    songs.some((song) => !answered(song.state)) &&
    (await speechReady(service));
  if (!ready) warn("karaoke_alignment_waiting_for_speech");
  for (const song of songs) {
    // A saved answer needs no provider, so it finishes even without one.
    if (!ready && !answered(song.state)) continue;
    try {
      if (
        song.state === "unavailable" &&
        !(await judgeAnswerAgain(db, song.operation_id!))
      )
        continue;
      if (
        lost(song.state) &&
        !(await reopenLostAlignment(
          db,
          {
            communityId: config.communityId,
            postId: song.post_id,
            lyricsRevision: song.lyrics_revision!,
          },
          { startedAt: song.started_at, tries: song.tries },
        ))
      )
        continue;
      const { state } = await alignOne(input, service, song.post_id, now());
      if (state === "no_sung_words") continue;
      outcomes.push({ postId: song.post_id, state });
      if (state !== "complete")
        warn("karaoke_alignment_incomplete", { postId: song.post_id, state });
      if (!answered(song.state)) break;
    } catch (error) {
      warn("karaoke_alignment_deferred", {
        postId: song.post_id,
        code: codeOf(error),
      });
    }
  }
  return outcomes;
}

async function alignOne(
  input: Parameters<typeof alignUntimedSongs>[0],
  service: NonNullable<AlignmentSendPorts["speechService"]>,
  postId: Hex,
  startedMs: number,
) {
  const { env, db, media, config, reads, now } = input,
    lyrics = await publishedLyrics(db, config, reads, postId);
  if (!hasSungWords(lyrics)) return { state: "no_sung_words" };
  const stem = await publishedStem(db, config.communityId, postId, "vocals"),
    authority = hashJson({
      schema: "pirate.song-alignment-host-authority/1",
      communityId: config.communityId,
      postId,
      lyricsRevision: lyrics.revision,
      lyricsSha256: hashJson(lyrics),
      vocalSha256: stem.sha256,
    }),
    // Each attempt reserves under its own name; a reservation sends once.
    speech = alignmentSpeech(
      env,
      `alignment:${postId}:${lyrics.revision}:${startedMs}`,
      authority,
    );
  try {
    const aligned = await alignPublishedSong(
      db,
      media,
      config,
      { postId, lyrics, stem },
      { hash: authority, expiresAtMs: startedMs + ALIGNMENT_SEND_MS },
      { beforeSend: speech.beforeSend, speechService: service, now },
    );
    await speech.settle(aligned.state);
    return aligned;
  } catch (error) {
    await speech.abandon();
    throw error;
  }
}
