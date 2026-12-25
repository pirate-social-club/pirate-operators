// Karaoke material for a published song in the community application: one
// forced alignment per lyric revision, the timed Karaoke manifest built from
// it, and the private stems a signed-in learner sings with.
import { sha256, type Hex } from "viem";
import {
  bytes32,
  CommunityError,
  exact,
  hashJson,
  insist,
  integer,
  object,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { LyricManifest } from "../packages/community/lyric-manifest.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";
import {
  alignmentOperation,
  AlignmentUnspent,
} from "../packages/alignment/operation.ts";
import { sendAlignment } from "../packages/alignment/elevenlabs.ts";
import { alignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import { SPEECH_UNSENT_HEADER } from "../packages/alignment/speech-proxy.ts";
import {
  providerFetch,
  providerJson,
  type ProviderTransport,
} from "../packages/moderation/provider-http.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import type { KaraokeManifest } from "../packages/protocol/payments.ts";
import {
  alignmentSignature,
  verifyAlignmentSignature,
} from "./alignment-request-signature.ts";
import {
  publicLyricManifest,
  publicSongs,
  publishedSongs,
  type PublicReadPorts,
} from "./community-public.ts";
import { countTries } from "./karaoke-tries.ts";
import { songChange } from "./song-changes.ts";

/** The operator quote's segment limit; a longer sung line cannot be sold. */
export const KARAOKE_MAX_SEGMENT_MS = 10000;
/** An alignment request is short-lived controller authority for one send. */
export const ALIGNMENT_REQUEST_LIFETIME_S = 600;

export async function publishedLyrics(
  db: D1Database,
  config: CommunityConfig,
  reads: PublicReadPorts,
  postId: Hex,
  songs: (
    db: D1Database,
    config: CommunityConfig,
    reads: PublicReadPorts,
    postId: Hex,
  ) => ReturnType<typeof publicSongs> = publicSongs,
): Promise<LyricManifest> {
  const records = await songs(db, config, reads, postId);
  insist(records.length === 1, "public_song_not_found", 404);
  const lyrics = await publicLyricManifest(
    records[0]!.post,
    reads.transport,
    reads.contentCache,
  );
  insist(lyrics, "karaoke_lyrics_unavailable", 404);
  return lyrics;
}

export interface PublishedStem {
  object_key: string;
  object_etag: string;
  sha256: Hex;
  byte_length: number;
  duration_ms: number;
}
/** A sealed stem of a published submission, by the same rule as the vocal capability. */
export async function publishedStem(
  db: D1Database,
  communityId: Hex,
  postId: Hex,
  slot: "vocals" | "instrumental",
) {
  const stem = await db
    .prepare(
      `SELECT m.object_key,m.object_etag,m.sha256,m.byte_length,m.duration_ms,j.authority_json
    FROM media_stems m JOIN media_submissions s ON s.submission_id=m.submission_id
    JOIN publication_jobs j ON j.submission_id=s.submission_id
    WHERE s.post_id=? AND s.upload_state='sealed' AND j.phase='published'
    AND m.slot=? AND m.state='sealed'`,
    )
    .bind(postId, slot)
    .first<PublishedStem & { authority_json: string }>();
  insist(
    stem &&
      object(JSON.parse(stem.authority_json)).communityId === communityId &&
      Number.isSafeInteger(stem.duration_ms) &&
      stem.duration_ms > 0,
    "published_stem_unavailable",
    404,
  );
  return stem;
}
async function stemBytes(
  media: R2Bucket,
  stem: PublishedStem,
  range?: R2Range,
) {
  const stored = await media.get(stem.object_key, { range });
  insist(
    stored &&
      stored.etag === stem.object_etag &&
      stored.size === stem.byte_length &&
      stored.customMetadata?.sha256 === stem.sha256,
    "published_stem_changed",
    503,
  );
  return stored;
}

export interface AlignmentRequest {
  schema: "pirate.song-alignment-request/1";
  communityId: Hex;
  postId: Hex;
  lyricsRevision: number;
  lyricsSha256: Hex;
  vocalSha256: Hex;
  expiresAt: number;
}
export interface SignedAlignmentRequest {
  request: AlignmentRequest;
  signature: Hex;
}
export { alignmentRequestMessage } from "./alignment-request-signature.ts";

async function verifiedRequest(
  value: unknown,
  config: CommunityConfig,
  nowS: number,
  verification?: OwnerVerification,
): Promise<SignedAlignmentRequest> {
  const signed = object(value);
  exact(signed, ["request", "signature"]);
  const r = object(signed.request);
  exact(r, [
    "schema",
    "communityId",
    "postId",
    "lyricsRevision",
    "lyricsSha256",
    "vocalSha256",
    "expiresAt",
  ]);
  const request: AlignmentRequest = {
    schema: "pirate.song-alignment-request/1",
    communityId: bytes32(r.communityId),
    postId: bytes32(r.postId),
    lyricsRevision: integer(r.lyricsRevision, 1, Number.MAX_SAFE_INTEGER),
    lyricsSha256: bytes32(r.lyricsSha256),
    vocalSha256: bytes32(r.vocalSha256),
    expiresAt: integer(r.expiresAt, 1, Number.MAX_SAFE_INTEGER),
  };
  insist(
    r.schema === request.schema &&
      request.communityId === config.communityId &&
      request.expiresAt > nowS &&
      request.expiresAt <= nowS + ALIGNMENT_REQUEST_LIFETIME_S,
    "invalid_alignment_request",
    409,
  );
  const signature = alignmentSignature(signed.signature);
  await verifyAlignmentSignature(request, signature, config, verification);
  return { request, signature };
}

export interface AlignmentSendPorts {
  beforeSend?: () => Promise<void>;
  apiKey?: string;
  speechService?: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
  transport?: ProviderTransport;
  now?: () => number;
}
export interface AlignmentRunPorts extends AlignmentSendPorts {
  /** Chain verification of the controller's signature. Web2 supplies it. */
  verification?: OwnerVerification;
}
/** Authority for one forced alignment, from a signed request or the host. */
export interface AlignmentGrant {
  hash: Hex;
  expiresAtMs: number;
}

/** Answers that refuse the request outright, whatever their body says: a key
 * that is wrong or not allowed, no credit left, or too many requests. */
const REFUSED = new Set([401, 402, 403, 429]);
/** Whether certainly nothing was aligned: the request was refused, or the
 * host's speech proxy says it was never sent. Any other failure, a server error
 * above all, may have come after the provider did the work. */
const alignedNothing = (response: Response, fromProxy: boolean) =>
  REFUSED.has(response.status) ||
  (fromProxy && response.headers.get(SPEECH_UNSENT_HEADER) === "true");

/**
 * Runs, resumes or reports the one forced alignment of a published lyric
 * revision. The operation identity, not the grant, bounds it to one send, so a
 * song keeps the grant that first opened its operation. Only the host's own
 * sweep reopens a lost one, a few times: see karaoke-tries.ts.
 */
export async function alignPublishedSong(
  db: D1Database,
  media: R2Bucket,
  config: CommunityConfig,
  song: { postId: Hex; lyrics: LyricManifest; stem: PublishedStem },
  grant: AlignmentGrant,
  ports: AlignmentSendPorts,
) {
  const now = ports.now ?? Date.now,
    { postId, lyrics, stem } = song,
    saved = await db
      .prepare(
        "SELECT state,grant_hash FROM song_alignments WHERE community_id=? AND post_id=? AND lyrics_revision=?",
      )
      .bind(config.communityId, postId, lyrics.revision)
      .first<{ state: string; grant_hash: Hex }>();
  const useManagedSpeech =
    !ports.transport && !ports.apiKey && Boolean(ports.speechService);
  const authorize = async () => {
    insist(now() < grant.expiresAtMs, "alignment_request_expired", 409);
    if (!useManagedSpeech) {
      insist(
        typeof ports.apiKey === "string" &&
          /^[\x21-\x7e]{16,16384}$/.test(ports.apiKey),
        "alignment_key_unavailable",
        503,
      );
    }
  };
  const vocalBytes = async () => {
    const stored = await stemBytes(media, stem),
      bytes = new Uint8Array(await stored.arrayBuffer());
    insist(sha256(bytes) === stem.sha256, "published_stem_changed", 503);
    return bytes;
  };
  // Read before the operation claims its one call: a song whose vocal cannot
  // be read has spent nothing.
  const vocal =
    !saved || saved.state === "planned" ? await vocalBytes() : undefined;
  if (vocal)
    await countTries(db, {
      communityId: config.communityId,
      postId,
      lyricsRevision: lyrics.revision,
    });
  return alignmentOperation(
    db,
    {
      communityId: config.communityId,
      postId,
      lyricsRevision: lyrics.revision,
    },
    saved?.grant_hash ?? grant.hash,
    {
      lyricsSha256: hashJson(lyrics),
      vocalSha256: stem.sha256,
      durationMs: stem.duration_ms,
    },
    {
      authorize,
      async send(received) {
        let unspent = true;
        try {
          const transport = useManagedSpeech
            ? {
                request: (req: Request) => ports.speechService!.fetch(req),
              }
            : (ports.transport ?? providerFetch);
          const sendable = vocal ?? (await vocalBytes());
          await ports.beforeSend?.();
          return await sendAlignment({
            vocal: sendable,
            vocalSha256: stem.sha256,
            durationMs: stem.duration_ms,
            lyrics,
            ...(useManagedSpeech
              ? { managedCredential: true }
              : { apiKey: ports.apiKey }),
            deadline: Math.min(grant.expiresAtMs, Date.now() + 120000),
            authorize,
            received,
            transport: {
              async request(request) {
                unspent = false;
                const response = await transport.request(request);
                unspent = alignedNothing(response, useManagedSpeech);
                insist(!unspent, "alignment_provider_refused", 503);
                insist(
                  response.status < 500 && response.status !== 408,
                  "alignment_answer_lost",
                  503,
                );
                return response;
              },
            },
          });
        } catch (error) {
          if (!unspent) throw error;
          throw new AlignmentUnspent(
            error instanceof Error ? error.message : "alignment_unsent",
          );
        }
      },
      interpret(receipt) {
        const result = alignmentResult(
          providerJson(receipt),
          lyrics,
          stem.duration_ms,
        );
        return { mode: result.mode, words: result.words };
      },
    },
  );
}

/** One forced alignment under the controller's short-lived signed request. */
export async function runSongAlignment(
  db: D1Database,
  media: R2Bucket,
  config: CommunityConfig,
  reads: PublicReadPorts,
  value: unknown,
  ports: AlignmentRunPorts,
) {
  const now = ports.now ?? Date.now,
    signed = await verifiedRequest(
      value,
      config,
      Math.floor(now() / 1000),
      ports.verification,
    ),
    { request } = signed,
    lyrics = await publishedLyrics(db, config, reads, request.postId);
  insist(
    hashJson(lyrics) === request.lyricsSha256 &&
      lyrics.revision === request.lyricsRevision,
    "alignment_lyrics_changed",
    409,
  );
  const stem = await publishedStem(
    db,
    config.communityId,
    request.postId,
    "vocals",
  );
  insist(stem.sha256 === request.vocalSha256, "alignment_vocal_changed", 409);
  return alignPublishedSong(
    db,
    media,
    config,
    { postId: request.postId, lyrics, stem },
    { hash: hashJson(signed), expiresAtMs: request.expiresAt * 1000 },
    ports,
  );
}

/** The timed Karaoke manifest of a published song once its alignment completed.
 * A take that started before the song was withdrawn can still read it. */
export async function publishedKaraoke(
  db: D1Database,
  config: CommunityConfig,
  reads: PublicReadPorts,
  postId: Hex,
  started = false,
  proved?: (postId: string) => ReturnType<typeof publicSongs>,
): Promise<KaraokeManifest> {
  try {
    const lyrics = await publishedLyrics(
        db,
        config,
        reads,
        postId,
        proved ? () => proved(postId) : started ? publishedSongs : publicSongs,
      ),
      row = await db
        .prepare(
          "SELECT state,result_json FROM song_alignments WHERE community_id=? AND post_id=? AND lyrics_revision=?",
        )
        .bind(config.communityId, postId, lyrics.revision)
        .first<{ state: string; result_json: string | null }>();
    insist(row?.state === "complete" && row.result_json, "karaoke_timing_unavailable", 404);
    return publishedKaraokeManifest(
      lyrics,
      JSON.parse(row.result_json) as Parameters<typeof publishedKaraokeManifest>[1],
      KARAOKE_MAX_SEGMENT_MS,
    );
  } catch (error) {
    if (
      (error instanceof CommunityError && error.code === "karaoke_lyrics_unavailable") ||
      (error instanceof Error && (error.message === "invalid_timed_lyrics" || error.message === "karaoke_line_too_long"))
    )
      throw new CommunityError("karaoke_timing_unavailable", 404);
    throw error;
  }
}

/** The instrumental stem, for a signed-in learner's Karaoke playback. */
export async function instrumentalResponse(
  db: D1Database,
  media: R2Bucket,
  config: CommunityConfig,
  postId: Hex,
  rangeHeader: string | null = null,
) {
  insist(
    !(await songChange(db, config.communityId, postId)).withdrawnAt,
    "public_song_not_found",
    404,
  );
  const stem = await publishedStem(
    db,
    config.communityId,
    postId,
    "instrumental",
  );
  const headers = new Headers({
    "content-type": "audio/mpeg",
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  let range: { offset: number; length: number } | undefined;
  if (rangeHeader !== null) {
    const parts = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    const valid =
      parts &&
      (parts[1] || parts[2]) &&
      parts.slice(1).every((p) => !p || Number.isSafeInteger(Number(p)));
    const start = valid
      ? parts[1]
        ? Number(parts[1])
        : Math.max(0, stem.byte_length - Number(parts[2]))
      : stem.byte_length;
    const end =
      valid && parts[1] && parts[2]
        ? Math.min(Number(parts[2]), stem.byte_length - 1)
        : stem.byte_length - 1;
    if (!valid || start > end || start >= stem.byte_length) {
      headers.set("content-range", `bytes */${stem.byte_length}`);
      return new Response(null, { status: 416, headers });
    }
    range = { offset: start, length: end - start + 1 };
    headers.set("content-range", `bytes ${start}-${end}/${stem.byte_length}`);
  }
  const stored = await stemBytes(media, stem, range);
  headers.set("content-length", String(range?.length ?? stem.byte_length));
  return new Response(stored.body, {
    status: range ? 206 : 200,
    headers,
  });
}
