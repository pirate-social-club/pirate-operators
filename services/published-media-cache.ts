/** Bounded LRU eviction for published media cached on the community server.
 *
 * Only files already backed by the owner's active Filebase bucket are eligible:
 * 1. Redundant `staging/<submissionId>/<lease>` copies of already-published
 *    non-withdrawn songs (evicted first, since public playback reads
 *    `public-ipfs/v1/`).
 * 2. Published feed videos and `new_choreography` dance references (once
 *    `!routinePending`) and cached `public-ipfs/v1/` published song audio,
 *    evicted oldest-"not before" first.
 *
 * Server-only files (stems, covers, profile images, private Dance takes,
 * non-consent videos, Live files, and databases) are never candidates.
 * Every file has one stored "not before" date and is never dropped earlier;
 * missing/unreadable dates or clock jumps suspend deletion and set dates anew.
 * Refused drops persist with escalating backoff and stay excluded from the cap
 * for healthy eviction until a later probe succeeds.
 * Every deletion requires the exact three checks within TRIM_MS (15 s):
 * storage confirms holding the pin -> uncached external readback verifies
 * bytes/digest/CID -> storage confirms holding the pin again. */
import { sha256 as viemSha256 } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import {
  bytes32,
  object,
} from "../packages/community/common.ts";
import {
  FINAL_GATEWAY_TIMEOUT_MS,
  preparePin,
  PRIMARY_GATEWAY_TIMEOUT_MS,
  publicGateways,
  readBoundedStream,
  type IpfsTransport,
  type PinIntent,
} from "../packages/community/ipfs.ts";
import { ipfsUri } from "../packages/community/manifest-core.ts";
import {
  VIDEO_CONSENT,
  type MediaRecord,
} from "../packages/community-media/contracts.ts";
import type { MediaRepository } from "../packages/community-media/repository.ts";
import {
  DAILY_TRIM_PROBE_BYTES,
  MEDIA_CACHE_MIN_AGE_MS,
  POST_ROOM_LOW,
  PUBLISHED_MEDIA_CACHE_BYTES,
  TRIM_PROBE_MAX_BYTES,
} from "../packages/community-media/room.ts";
import {
  MediaError,
  outOfTime,
  terminal,
} from "../packages/community-media/validation.ts";
import {
  videoPinRequest,
  type HeldRole,
  type VideoPinSite,
} from "../packages/community-media/video-pin.ts";
import { forgetVerifiedLocalVideo } from "./community-video-publication.ts";
import { forgetVerifiedR2Audio } from "./community-public.ts";
import {
  clearMediaCacheRecoveryNeeded,
  clearMediaCacheRefusal,
  CLOCK_BACKWARD_TOLERANCE_MS,
  CLOCK_FORWARD_JUMP_MS,
  consumeDailyMediaCacheBudget,
  forgetMediaNotBefore,
  ipfsNotBeforeKey,
  isMediaCacheRecoveryNeeded,
  markMediaCacheRecoveryNeeded,
  noteMediaNotBefore,
  noteStagingTrimmed,
  readMediaCacheClock,
  readMediaCacheRefusals,
  readMediaNotBefore,
  recordMediaCacheRefusal,
  resetMediaNotBefore,
  stagingNotBeforeKey,
  unnoteStagingTrimmed,
  videoNotBeforeKey,
  writeMediaCacheClock,
  type MediaCacheRefusal,
} from "./media-cache-state.ts";
import { publicIpfsCacheKey } from "./public-ipfs-cache.ts";

/** Both storage questions and the short range probe share one budget, well
 * inside the scheduler's 30-second lease. */
const TRIM_MS = 15_000;
const STORAGE_ASK_MS = 5_000;

export interface TrimClock {
  readonly now: () => number;
  readonly after: (ms: number, onEnd: () => void) => () => void;
}

const defaultTrimClock: TrimClock = {
  now: () => performance.now(),
  after(ms, onEnd) {
    const timer = setTimeout(onEnd, Math.max(0, ms));
    return () => clearTimeout(timer);
  },
};

export interface PublishedMediaCachePorts {
  db: D1Database;
  bucket: R2Bucket;
  communityId: string;
  now: () => number;
  posting: () => { config: VideoPinSite; publisher: PrivateKeyAccount };
  pin: (request: Request) => Promise<Response>;
  transport?: IpfsTransport;
  /** Present when Dance / community_media is active for this community. */
  repository?: MediaRepository;
  /** Key prefix builder for community_media rows (`community-media/<cid>/<id>/`). */
  mediaPrefix?: (id: string) => string;
  /** Free upload room from the host, or undefined if unreadable. */
  diskRoom?: () => Promise<number | undefined>;
  /** Upper bound on cached published bytes; defaults to PUBLISHED_MEDIA_CACHE_BYTES (20 GiB). */
  cacheLimitBytes?: number;
  /** Daily gateway probe allowance in bytes; defaults to DAILY_TRIM_PROBE_BYTES. */
  dailyTrimProbeBytes?: number;
  /** Optional monotonic clock/timer for bounded deterministic tests. */
  trimClock?: TrimClock;
  /** Optional random offset picker in `[0, maxStart]` for deterministic tests. */
  randomOffset?: (maxStart: number) => number;
}

type CacheCandidate =
  | {
      readonly kind: "song_staging";
      readonly priority: 0;
      readonly retryKey: string;
      readonly notBeforeKey: string;
      readonly submissionId: string;
      readonly postId: string;
      readonly objectKey: string;
      readonly intent: PinIntent;
      readonly bytes: number;
      readonly uploadedAt: 0;
    }
  | {
      readonly kind: "video";
      readonly priority: 1;
      readonly retryKey: string;
      readonly notBeforeKey: string;
      readonly record: MediaRecord;
      readonly postId: string;
      readonly objectKey: string;
      readonly intent: PinIntent;
      readonly bytes: number;
      readonly uploadedAt: 0;
    }
  | {
      readonly kind: "video_legacy";
      readonly priority: 1;
      readonly retryKey: string;
      readonly notBeforeKey: string;
      readonly record: MediaRecord;
      readonly postId: string;
      readonly objectKey: string;
      readonly intent: PinIntent;
      readonly bytes: number;
      readonly uploadedAt: number;
    }
  | {
      readonly kind: "song_cache";
      readonly priority: 1;
      readonly retryKey: string;
      readonly notBeforeKey: string;
      readonly postId: string;
      readonly objectKey: string;
      readonly intent: PinIntent;
      readonly bytes: number;
      readonly uploadedAt: number;
    };

type ResolvedCandidate = CacheCandidate & { readonly notBefore: number };

/** Ends the wait after this time, also when the work does not heed its signal. */
async function within<T>(
  clock: TrimClock,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  let cancel: (() => void) | undefined;
  const ended = new Promise<never>((_, reject) => {
    cancel = clock.after(Math.max(0, ms), () => {
      const error = new Error("media_trim_time_over");
      stop.abort(error);
      reject(error);
    });
  });
  try {
    return await Promise.race([work(stop.signal), ended]);
  } finally {
    cancel?.();
  }
}

async function hasTable(db: D1Database, name: string) {
  const row = await db
    .prepare(
      "SELECT 1 AS found FROM sqlite_schema WHERE type='table' AND name=?",
    )
    .bind(name)
    .first<{ found: number }>();
  return row?.found === 1;
}

function parseAudioPin(
  raw: unknown,
  expectedSha256?: string,
  expectedBytes?: number,
): PinIntent | null {
  try {
    const entry = object(raw);
    const uri = ipfsUri(entry.uri);
    const sha256 = bytes32(entry.sha256);
    const byteLength = entry.byteLength;
    const mediaType = entry.mediaType;
    if (
      typeof byteLength !== "number" ||
      !Number.isSafeInteger(byteLength) ||
      byteLength <= 0 ||
      mediaType !== "audio/mpeg"
    )
      return null;
    if (expectedSha256 && sha256 !== bytes32(expectedSha256)) return null;
    if (expectedBytes !== undefined && byteLength !== expectedBytes)
      return null;
    return { uri, sha256, byteLength, mediaType: "audio/mpeg" };
  } catch {
    return null;
  }
}

function audioFromManifestJson(
  manifestJson: string,
  expectedSha256?: string,
  expectedBytes?: number,
): PinIntent | null {
  try {
    const manifest = object(JSON.parse(manifestJson));
    if (manifest.kind !== "song" || !Array.isArray(manifest.media)) return null;
    for (const item of manifest.media) {
      if (
        item &&
        typeof item === "object" &&
        (item as { role?: unknown }).role === "audio"
      ) {
        return parseAudioPin(item, expectedSha256, expectedBytes);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function randomSliceStart(
  maxStart: number,
  picker?: (maxStart: number) => number,
): number {
  if (maxStart <= 0) return 0;
  if (picker) {
    const picked = picker(maxStart);
    if (Number.isSafeInteger(picked) && picked >= 0 && picked <= maxStart) {
      return picked;
    }
  }
  const word = new Uint32Array(1);
  crypto.getRandomValues(word);
  return Math.floor((word[0]! / 0x1_0000_0000) * (maxStart + 1));
}

function parseExactContentRange(
  header: string | null,
  start: number,
  end: number,
  total: number,
): boolean {
  if (!header) return false;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header.trim());
  if (!match) return false;
  return (
    Number(match[1]) === start &&
    Number(match[2]) === end &&
    Number(match[3]) === total
  );
}

/** Reads every locally withdrawn song postId (failing closed if a row is corrupt). */
async function readWithdrawnSongs(
  db: D1Database,
  communityId: string,
): Promise<Set<string>> {
  const from = `publicSong:${communityId}:`;
  const { results } = await db
    .withSession("first-primary")
    .prepare("SELECT key,value FROM karaoke_state WHERE key>=? AND key<?")
    .bind(from, from.slice(0, -1) + ";")
    .all<{ key: string; value: string }>();
  const withdrawn = new Set<string>();
  for (const row of results) {
    const postId = row.key.slice(from.length);
    try {
      const parsed = JSON.parse(row.value) as { withdrawnAt?: unknown };
      if (parsed.withdrawnAt !== undefined && parsed.withdrawnAt !== null) {
        withdrawn.add(postId);
      }
    } catch {
      withdrawn.add(postId);
    }
  }
  return withdrawn;
}

async function isSongWithdrawn(
  db: D1Database,
  communityId: string,
  postId: string,
): Promise<boolean> {
  const row = await db
    .withSession("first-primary")
    .prepare("SELECT value FROM karaoke_state WHERE key=?")
    .bind(`publicSong:${communityId}:${postId}`)
    .first<{ value: string }>();
  if (!row) return false;
  try {
    const parsed = JSON.parse(row.value) as { withdrawnAt?: unknown };
    return parsed.withdrawnAt !== undefined && parsed.withdrawnAt !== null;
  } catch {
    return true;
  }
}

async function storageHoldsPin(
  ports: PublishedMediaCachePorts,
  postId: string,
  role: HeldRole,
  intent: PinIntent,
  signal: AbortSignal,
): Promise<"held" | "missing" | "unavailable"> {
  try {
    const { config, publisher } = ports.posting();
    const request = await videoPinRequest(
      config,
      publisher,
      postId,
      role,
      intent,
      undefined,
      "held",
    );
    const response = await ports.pin(new Request(request, { signal }));
    if (response.status !== 200) return "unavailable";
    const { storage } = (await response.json()) as { storage?: unknown };
    return storage === "held" || storage === "missing"
      ? storage
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

function candidateNotice(
  candidate: CacheCandidate,
  suffix: string,
  extra: Record<string, unknown> = {},
) {
  if (candidate.kind === "video" || candidate.kind === "video_legacy") {
    return JSON.stringify({
      event: `video_${suffix}`,
      mediaId: candidate.record.id,
      uri: candidate.intent.uri,
      ...extra,
    });
  }
  return JSON.stringify({
    event: `song_${suffix}`,
    postId: candidate.postId,
    ...(candidate.kind === "song_staging"
      ? { submissionId: candidate.submissionId }
      : {}),
    uri: candidate.intent.uri,
    ...extra,
  });
}

/** Hashes the local copy to its own CID and confirms it matches the candidate's
 * expected length, SHA-256, and CID before checking the connected bucket. */
async function verifyLocalFileMatchesIntent(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
): Promise<
  | { readonly status: "ok"; readonly bytes: Uint8Array; readonly intent: PinIntent }
  | { readonly status: "missing" }
  | { readonly status: "mismatch" }
> {
  const object = await ports.bucket.get(candidate.objectKey);
  if (!object) return { status: "missing" };
  if (object.size !== candidate.intent.byteLength) {
    await object.body.cancel().catch(() => {});
    console.warn(candidateNotice(candidate, "local_copy_mismatch"));
    return { status: "mismatch" };
  }
  try {
    const bytes = await readBoundedStream(object.body, candidate.intent.byteLength);
    if (
      bytes.length !== candidate.intent.byteLength ||
      viemSha256(bytes) !== candidate.intent.sha256
    ) {
      console.warn(candidateNotice(candidate, "local_copy_mismatch"));
      return { status: "mismatch" };
    }
    const computed = await preparePin(bytes, candidate.intent.mediaType);
    if (
      computed.uri !== candidate.intent.uri ||
      computed.sha256 !== candidate.intent.sha256 ||
      computed.byteLength !== candidate.intent.byteLength
    ) {
      console.warn(candidateNotice(candidate, "local_copy_mismatch"));
      return { status: "mismatch" };
    }
    return { status: "ok", bytes, intent: computed };
  } catch {
    console.warn(candidateNotice(candidate, "local_copy_mismatch"));
    return { status: "mismatch" };
  }
}

async function inStorage(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  verifiedIntent: PinIntent,
  clock: TrimClock,
  end: number,
) {
  const role: HeldRole =
    candidate.kind === "video" || candidate.kind === "video_legacy"
      ? "video"
      : "audio";
  const storage = await within(
    clock,
    Math.min(STORAGE_ASK_MS, end - clock.now()),
    (signal) =>
      storageHoldsPin(ports, candidate.postId, role, verifiedIntent, signal),
  ).catch(() => "unavailable" as const);
  if (storage === "held") return true;
  console.warn(
    candidateNotice(
      candidate,
      storage === "missing" ? "missing_in_storage" : "storage_unconfirmed",
    ),
  );
  return false;
}

/** Confirms public gateway reachability by reading at most TRIM_PROBE_MAX_BYTES
 * (64 KiB <= 256 KiB) at a random offset and comparing it against the locally
 * hashed bytes, never downloading the whole file. */
async function pinnedRangeReads(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  verifiedIntent: PinIntent,
  localBytes: Uint8Array | undefined,
  clock: TrimClock,
  end: number,
  now: number,
): Promise<"ok" | "unreadable" | "budget_exhausted"> {
  const { uri, byteLength } = verifiedIntent;
  const cid = ipfsUri(uri).slice(7);
  const probeLength = Math.min(byteLength, TRIM_PROBE_MAX_BYTES);
  const start = randomSliceStart(byteLength - probeLength, ports.randomOffset);
  const endByte = start + probeLength - 1;
  const expectedSlice = localBytes
    ? localBytes.subarray(start, endByte + 1)
    : undefined;
  const verifySlice = async (slice: Uint8Array): Promise<boolean> => {
    if (expectedSlice) return bytesEqual(slice, expectedSlice);
    if (byteLength <= TRIM_PROBE_MAX_BYTES) {
      if (slice.length !== byteLength) return false;
      if (viemSha256(slice) !== verifiedIntent.sha256) return false;
      const computed = await preparePin(slice, verifiedIntent.mediaType);
      return computed.uri === verifiedIntent.uri;
    }
    return true;
  };
  const looks = [
    [publicGateways[1], PRIMARY_GATEWAY_TIMEOUT_MS],
    [publicGateways[0], PRIMARY_GATEWAY_TIMEOUT_MS],
    [publicGateways[1], FINAL_GATEWAY_TIMEOUT_MS],
  ] as const;
  const budgetLimit = ports.dailyTrimProbeBytes ?? DAILY_TRIM_PROBE_BYTES;
  let lastCode = "public_ipfs_unavailable";

  for (const [gateway, timeoutMs] of looks) {
    const remaining = end - clock.now();
    if (remaining <= 0) {
      lastCode = "media_trim_time_over";
      break;
    }
    const allowed = await consumeDailyMediaCacheBudget(
      ports.db,
      ports.communityId,
      "trimProbe",
      probeLength,
      now,
      budgetLimit,
    );
    if (!allowed) return "budget_exhausted";
    try {
      const matched = await within(
        clock,
        Math.min(timeoutMs, remaining),
        async (limit) => {
          const request = new Request(`${gateway}/ipfs/${cid}`, {
            signal: limit,
            redirect: "manual",
            headers: {
              "cache-control": "no-cache",
              range: `bytes=${start}-${endByte}`,
            },
          });
          const response = await (ports.transport
            ? ports.transport(request)
            : fetch(request));
          if (response.status === 206) {
            if (
              !response.body ||
              !parseExactContentRange(
                response.headers.get("content-range"),
                start,
                endByte,
                byteLength,
              )
            ) {
              await response.body?.cancel().catch(() => {});
              return false;
            }
            const slice = await readBoundedStream(response.body, probeLength);
            if (slice.length !== probeLength) return false;
            return verifySlice(slice);
          }
          if (response.status === 200 && byteLength <= TRIM_PROBE_MAX_BYTES) {
            if (!response.body) return false;
            const slice = await readBoundedStream(response.body, byteLength);
            if (slice.length !== byteLength) return false;
            return verifySlice(slice);
          }
          // Reject 200 OK on larger files immediately without reading the body.
          await response.body?.cancel().catch(() => {});
          return false;
        },
      );
      if (matched) return "ok";
      lastCode = "pinned_range_mismatch";
    } catch (error) {
      lastCode =
        error instanceof Error && error.message
          ? error.message
          : "public_ipfs_unavailable";
    }
  }
  console.warn(
    candidateNotice(candidate, "pinned_copy_unreadable", { code: lastCode }),
  );
  return "unreadable";
}

async function collectPublishedCandidates(
  ports: PublishedMediaCachePorts,
  now: number,
): Promise<CacheCandidate[]> {
  const { db, bucket, communityId } = ports;
  const candidates: CacheCandidate[] = [];

  const [hasMedia, hasSubmissions, hasJobs, hasRevisions, hasKaraokeState] =
    await Promise.all([
      hasTable(db, "community_media"),
      hasTable(db, "media_submissions"),
      hasTable(db, "publication_jobs"),
      hasTable(db, "public_post_revisions"),
      hasTable(db, "karaoke_state"),
    ]);

  const withdrawnSongs = hasKaraokeState
    ? await readWithdrawnSongs(db, communityId)
    : new Set<string>();

  const nonPublishedPosts = new Set<string>();
  if (hasSubmissions && hasJobs) {
    const { results } = await db
      .withSession("first-primary")
      .prepare(
        `SELECT s.post_id, j.phase, j.authority_json
         FROM media_submissions s
         JOIN publication_jobs j ON j.submission_id = s.submission_id
         WHERE j.phase != 'published'`,
      )
      .all<{ post_id: string; phase: string; authority_json: string }>();
    for (const row of results) {
      try {
        if (object(JSON.parse(row.authority_json)).communityId === communityId) {
          nonPublishedPosts.add(row.post_id);
        }
      } catch {
        nonPublishedPosts.add(row.post_id);
      }
    }
  }

  // Index only latest non-quarantined, non-withdrawn published song revisions.
  // Any audio key referenced by a withdrawn, quarantined, or non-published song
  // is blocked so shared bytes of a withdrawn song can never be evicted.
  const audioByCacheKey = new Map<
    string,
    { postId: string; intent: PinIntent }
  >();
  const audioByPostId = new Map<string, PinIntent>();
  const blockedCacheKeys = new Set<string>();
  const quarantinedLatestPosts = new Set<string>();
  if (hasRevisions) {
    const { results } = await db
      .withSession("first-primary")
      .prepare(
        `SELECT r.post_id, r.quarantined, r.manifest_json,
                (r.revision = (
                  SELECT MAX(p.revision) FROM public_post_revisions p
                  WHERE p.community_id = r.community_id AND p.post_id = r.post_id
                )) AS is_latest
         FROM public_post_revisions r
         WHERE r.community_id = ?
         ORDER BY r.post_id ASC, r.revision DESC`,
      )
      .bind(communityId)
      .all<{
        post_id: string;
        quarantined: number;
        manifest_json: string;
        is_latest: number;
      }>();
    for (const row of results) {
      if (row.is_latest === 1 && row.quarantined !== 0) {
        quarantinedLatestPosts.add(row.post_id);
      }
    }
    for (const row of results) {
      const intent = audioFromManifestJson(row.manifest_json);
      if (!intent) continue;
      if (
        withdrawnSongs.has(row.post_id) ||
        quarantinedLatestPosts.has(row.post_id) ||
        nonPublishedPosts.has(row.post_id)
      ) {
        blockedCacheKeys.add(publicIpfsCacheKey(intent.uri, intent.sha256));
      }
    }
    for (const row of results) {
      if (
        row.is_latest !== 1 ||
        row.quarantined !== 0 ||
        withdrawnSongs.has(row.post_id) ||
        nonPublishedPosts.has(row.post_id)
      ) {
        continue;
      }
      const intent = audioFromManifestJson(row.manifest_json);
      if (!intent) continue;
      audioByPostId.set(row.post_id, intent);
      const cacheKey = publicIpfsCacheKey(intent.uri, intent.sha256);
      if (!blockedCacheKeys.has(cacheKey) && !audioByCacheKey.has(cacheKey)) {
        audioByCacheKey.set(cacheKey, { postId: row.post_id, intent });
      }
    }
  }

  // 1. Priority 0: redundant staging/<submissionId>/<lease> of already-published
  // non-withdrawn songs.
  if (hasSubmissions && hasJobs && hasKaraokeState) {
    const { results } = await db
      .withSession("first-primary")
      .prepare(
        `SELECT s.submission_id, s.post_id, s.object_key, s.audio_sha256, s.audio_bytes,
                j.authority_json, j.progress_json
         FROM media_submissions s
         JOIN publication_jobs j ON j.submission_id = s.submission_id
         WHERE s.upload_state = 'sealed' AND j.phase = 'published'
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state k
             WHERE k.key = 'mediaCache:stagingTrimmed:' || s.submission_id
           )`,
      )
      .all<{
        submission_id: string;
        post_id: string;
        object_key: string;
        audio_sha256: string;
        audio_bytes: number;
        authority_json: string;
        progress_json: string;
      }>();
    for (const row of results) {
      if (
        withdrawnSongs.has(row.post_id) ||
        quarantinedLatestPosts.has(row.post_id) ||
        nonPublishedPosts.has(row.post_id)
      ) {
        continue;
      }
      let rowCommunity: unknown;
      try {
        rowCommunity = object(JSON.parse(row.authority_json)).communityId;
      } catch {
        continue;
      }
      if (rowCommunity !== communityId) continue;
      let intent: PinIntent | null = null;
      try {
        const progress = object(JSON.parse(row.progress_json));
        const pinAudio = progress.pin_audio
          ? object(progress.pin_audio)
          : undefined;
        if (pinAudio?.pin) {
          intent = parseAudioPin(
            pinAudio.pin,
            row.audio_sha256,
            row.audio_bytes,
          );
        }
      } catch {
        /* Fall back to indexed post manifest below. */
      }
      if (!intent) {
        const fromManifest = audioByPostId.get(row.post_id);
        if (
          fromManifest &&
          fromManifest.sha256 === bytes32(row.audio_sha256) &&
          fromManifest.byteLength === row.audio_bytes
        ) {
          intent = fromManifest;
        }
      }
      if (!intent) continue;
      candidates.push({
        kind: "song_staging",
        priority: 0,
        retryKey: `staging:${row.submission_id}`,
        notBeforeKey: stagingNotBeforeKey(communityId, row.submission_id),
        submissionId: row.submission_id,
        postId: row.post_id,
        objectKey: row.object_key,
        intent,
        bytes: row.audio_bytes,
        uploadedAt: 0,
      });
    }
  }

  // 2. Priority 1a: untrimmed published feed videos and Dance routine references,
  // plus tracking legacy public-ipfs/v1/ video copies through the same path.
  const videoByLegacyKey = new Map<string, MediaRecord>();
  if (hasMedia && ports.repository && ports.mediaPrefix) {
    const { results } = await db
      .withSession("first-primary")
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id = ?
           AND state = 'ready'
           AND purpose = 'public-feed'
           AND json_extract(body, '$.publicationConsent') = ?
           AND json_extract(body, '$.videoPost.transactionHash') IS NOT NULL`,
      )
      .bind(communityId, VIDEO_CONSENT)
      .all<{ body: string }>();
    for (const row of results) {
      let record: MediaRecord;
      try {
        record = JSON.parse(row.body) as MediaRecord;
      } catch {
        continue;
      }
      if (
        terminal(record) ||
        outOfTime(record, now) ||
        record.erasePending ||
        record.removedAt !== undefined ||
        !record.videoPost?.transactionHash ||
        record.videoPost.routinePending ||
        !record.rendition?.bytes ||
        (record.publicSong && withdrawnSongs.has(record.publicSong.postId))
      ) {
        if (record.videoPost?.video) {
          blockedCacheKeys.add(
            publicIpfsCacheKey(
              record.videoPost.video.uri,
              record.videoPost.video.sha256,
            ),
          );
        }
        continue;
      }
      const legacyKey = publicIpfsCacheKey(
        record.videoPost.video.uri,
        record.videoPost.video.sha256,
      );
      if (!blockedCacheKeys.has(legacyKey) && !videoByLegacyKey.has(legacyKey)) {
        videoByLegacyKey.set(legacyKey, record);
      }
      if (
        record.renditionTrimmed ||
        !record.renditionKey?.startsWith(ports.mediaPrefix(record.id))
      ) {
        continue;
      }
      candidates.push({
        kind: "video",
        priority: 1,
        retryKey: record.id,
        notBeforeKey: videoNotBeforeKey(communityId, record.id),
        record,
        postId: record.videoPost.postId,
        objectKey: record.renditionKey,
        intent: record.videoPost.video,
        bytes: record.rendition.bytes,
        uploadedAt: 0,
      });
    }
  }

  // 3. Priority 1b: cached published song audio and legacy video copies under public-ipfs/v1/.
  if (audioByCacheKey.size > 0 || videoByLegacyKey.size > 0) {
    let cursor: string | undefined;
    for (;;) {
      const page = await bucket.list({ prefix: "public-ipfs/v1/", cursor });
      for (const item of page.objects) {
        if (blockedCacheKeys.has(item.key)) continue;
        const uploadedMs =
          item.uploaded instanceof Date ? item.uploaded.getTime() : 0;
        const uploadedAt =
          Number.isSafeInteger(uploadedMs) && uploadedMs > 0 ? uploadedMs : 0;
        const matchedAudio = audioByCacheKey.get(item.key);
        if (matchedAudio && item.size === matchedAudio.intent.byteLength) {
          candidates.push({
            kind: "song_cache",
            priority: 1,
            retryKey: `cache:${item.key}`,
            notBeforeKey: ipfsNotBeforeKey(
              communityId,
              matchedAudio.intent.uri,
              matchedAudio.intent.sha256,
            ),
            postId: matchedAudio.postId,
            objectKey: item.key,
            intent: matchedAudio.intent,
            bytes: item.size,
            uploadedAt,
          });
          continue;
        }
        const matchedVideo = videoByLegacyKey.get(item.key);
        if (
          matchedVideo &&
          item.size === matchedVideo.videoPost!.video.byteLength
        ) {
          const intent = matchedVideo.videoPost!.video;
          candidates.push({
            kind: "video_legacy",
            priority: 1,
            retryKey: `videoLegacy:${matchedVideo.id}`,
            notBeforeKey: ipfsNotBeforeKey(
              communityId,
              intent.uri,
              intent.sha256,
            ),
            record: matchedVideo,
            postId: matchedVideo.videoPost!.postId,
            objectKey: item.key,
            intent,
            bytes: item.size,
            uploadedAt,
          });
        }
      }
      if (!page.truncated || !page.cursor || page.cursor === cursor) break;
      cursor = page.cursor;
    }
  }

  return candidates;
}

function compareHealthy(a: ResolvedCandidate, b: ResolvedCandidate) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.notBefore !== b.notBefore) return a.notBefore - b.notBefore;
  return a.retryKey < b.retryKey ? -1 : a.retryKey > b.retryKey ? 1 : 0;
}

function compareRefused(
  refusals: ReadonlyMap<string, MediaCacheRefusal>,
) {
  return (a: ResolvedCandidate, b: ResolvedCandidate) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const aNext = refusals.get(a.retryKey)!.nextTryAt;
    const bNext = refusals.get(b.retryKey)!.nextTryAt;
    if (aNext !== bNext) return aNext - bNext;
    if (a.notBefore !== b.notBefore) return a.notBefore - b.notBefore;
    return a.retryKey < b.retryKey ? -1 : a.retryKey > b.retryKey ? 1 : 0;
  };
}

/** Dropping a file invalidates only local byte verification (#702), never #709's
 * kept song-audio proof (which still takes a fresh chain look before any restore). */
function forgetCheckedLocalCopy(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
) {
  if (candidate.kind === "video") {
    forgetVerifiedLocalVideo(ports.bucket, candidate.objectKey);
  } else if (
    candidate.kind === "song_cache" ||
    candidate.kind === "video_legacy"
  ) {
    forgetVerifiedR2Audio(ports.bucket, candidate.objectKey);
  }
}

type CandidateStatus = "active" | "gone" | "error";

/** Rechecks current publication and withdrawal status on primary D1 directly
 * before deletion. Distinguishes confirmed disappearance/withdrawal ("gone")
 * from transient DB errors ("error") so DB errors never clear a refusal. */
async function candidateStillActive(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  now: number,
): Promise<CandidateStatus> {
  try {
    if (candidate.kind === "video" || candidate.kind === "video_legacy") {
      let current: MediaRecord;
      try {
        current = await ports.repository!.get(candidate.record.id);
      } catch (error) {
        if (error instanceof MediaError && error.status === 404) return "gone";
        return "error";
      }
      if (
        current.revision !== candidate.record.revision ||
        current.state !== "ready" ||
        current.purpose !== "public-feed" ||
        current.publicationConsent !== VIDEO_CONSENT ||
        terminal(current) ||
        outOfTime(current, now) ||
        current.erasePending ||
        current.removedAt !== undefined ||
        !current.videoPost?.transactionHash ||
        current.videoPost.routinePending
      ) {
        return "gone";
      }
      if (
        candidate.kind === "video" &&
        (current.renditionTrimmed || current.renditionKey !== candidate.objectKey)
      ) {
        return "gone";
      }
      if (
        candidate.kind === "video_legacy" &&
        publicIpfsCacheKey(
          current.videoPost.video.uri,
          current.videoPost.video.sha256,
        ) !== candidate.objectKey
      ) {
        return "gone";
      }
      if (
        current.publicSong &&
        (await isSongWithdrawn(
          ports.db,
          ports.communityId,
          current.publicSong.postId,
        ))
      ) {
        return "gone";
      }
      return "active";
    }
    if (candidate.kind === "song_staging") {
      if (
        await isSongWithdrawn(ports.db, ports.communityId, candidate.postId)
      ) {
        return "gone";
      }
      const row = await ports.db
        .withSession("first-primary")
        .prepare(
          `SELECT 1 AS ok FROM media_submissions s
           JOIN publication_jobs j ON j.submission_id = s.submission_id
           WHERE s.submission_id = ? AND s.upload_state = 'sealed'
             AND s.object_key = ? AND j.phase = 'published'
             AND NOT EXISTS (
               SELECT 1 FROM karaoke_state k
               WHERE k.key = 'mediaCache:stagingTrimmed:' || s.submission_id
             )`,
        )
        .bind(candidate.submissionId, candidate.objectKey)
        .first<{ ok: number }>();
      if (row?.ok !== 1) return "gone";
      if (await hasTable(ports.db, "public_post_revisions")) {
        const rev = await ports.db
          .withSession("first-primary")
          .prepare(
            `SELECT quarantined FROM public_post_revisions
             WHERE community_id = ? AND post_id = ?
             ORDER BY revision DESC LIMIT 1`,
          )
          .bind(ports.communityId, candidate.postId)
          .first<{ quarantined: number }>();
        if (rev && rev.quarantined !== 0) return "gone";
      }
      return "active";
    }
    // song_cache: verify current latest revision, non-withdrawal, and no shared
    // withdrawn or quarantined post referencing the same audio digest.
    if (await isSongWithdrawn(ports.db, ports.communityId, candidate.postId)) {
      return "gone";
    }
    const latest = await ports.db
      .withSession("first-primary")
      .prepare(
        `SELECT quarantined, manifest_json FROM public_post_revisions
         WHERE community_id = ? AND post_id = ?
         ORDER BY revision DESC LIMIT 1`,
      )
      .bind(ports.communityId, candidate.postId)
      .first<{ quarantined: number; manifest_json: string }>();
    if (!latest || latest.quarantined !== 0) return "gone";
    const latestIntent = audioFromManifestJson(
      latest.manifest_json,
      candidate.intent.sha256,
      candidate.intent.byteLength,
    );
    if (!latestIntent || latestIntent.uri !== candidate.intent.uri) {
      return "gone";
    }
    if (
      (await hasTable(ports.db, "media_submissions")) &&
      (await hasTable(ports.db, "publication_jobs"))
    ) {
      const badJob = await ports.db
        .withSession("first-primary")
        .prepare(
          `SELECT j.authority_json FROM media_submissions s
           JOIN publication_jobs j ON j.submission_id = s.submission_id
           WHERE s.post_id = ? AND j.phase != 'published'`,
        )
        .bind(candidate.postId)
        .all<{ authority_json: string }>();
      for (const row of badJob.results) {
        try {
          if (
            object(JSON.parse(row.authority_json)).communityId ===
            ports.communityId
          ) {
            return "gone";
          }
        } catch {
          return "gone";
        }
      }
    }
    const shared = await ports.db
      .withSession("first-primary")
      .prepare(
        `SELECT DISTINCT post_id FROM public_post_revisions
         WHERE community_id = ? AND post_id != ? AND manifest_json LIKE ?`,
      )
      .bind(
        ports.communityId,
        candidate.postId,
        `%${candidate.intent.sha256}%`,
      )
      .all<{ post_id: string }>();
    for (const other of shared.results) {
      if (await isSongWithdrawn(ports.db, ports.communityId, other.post_id)) {
        return "gone";
      }
      const otherLatest = await ports.db
        .withSession("first-primary")
        .prepare(
          `SELECT quarantined FROM public_post_revisions
           WHERE community_id = ? AND post_id = ?
           ORDER BY revision DESC LIMIT 1`,
        )
        .bind(ports.communityId, other.post_id)
        .first<{ quarantined: number }>();
      if (otherLatest && otherLatest.quarantined !== 0) return "gone";
    }
    return "active";
  } catch {
    return "error";
  }
}

async function markTrimmed(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  now: number,
): Promise<boolean> {
  if (candidate.kind === "video") {
    return ports.repository!.noteTrimmed(candidate.record);
  }
  if (candidate.kind === "song_staging") {
    return noteStagingTrimmed(ports.db, candidate.submissionId, now);
  }
  return true;
}

async function unmarkTrimmed(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  now: number,
) {
  if (candidate.kind === "video") {
    await ports.repository!.noteRestored(candidate.record, now).catch(() => {});
  } else if (candidate.kind === "song_staging") {
    await unnoteStagingTrimmed(ports.db, candidate.submissionId).catch(() => {});
  }
}

/** Evicts at most one cached published media object when non-refused cached
 * published bytes exceed PUBLISHED_MEDIA_CACHE_BYTES (20 GiB) or the host
 * reports fewer than POST_ROOM_LOW (5 GiB) remaining for uploads, or re-probes
 * one due refused item when refused bytes alone exceed the cap. Every file has
 * one durable stored "not before" date (7 days ahead on post, fetch-back, play,
 * first run after update/return, or clock-jump/unreadable recovery) and is never
 * dropped earlier. */
export async function trimPublishedMediaCache(
  ports: PublishedMediaCachePorts,
): Promise<boolean> {
  const now = ports.now();
  if (!Number.isSafeInteger(now) || now <= 0) return false;
  const trimClock = ports.trimClock ?? defaultTrimClock;

  let candidates: CacheCandidate[];
  try {
    candidates = await collectPublishedCandidates(ports, now);
  } catch {
    markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    return false;
  }
  if (!candidates.length) {
    try {
      const clockState = await readMediaCacheClock(ports.db, ports.communityId);
      const jumped =
        clockState.corrupt ||
        (clockState.clock !== undefined &&
          (now < clockState.clock - CLOCK_BACKWARD_TOLERANCE_MS ||
            now - clockState.clock > CLOCK_FORWARD_JUMP_MS));
      await writeMediaCacheClock(
        ports.db,
        ports.communityId,
        now,
        jumped || clockState.clock === undefined,
      );
      clearMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    } catch {
      /* Minimal fixtures without karaoke_state have no candidates to trim. */
    }
    return false;
  }

  // Fail closed: if protection dates, clock anchor, or refusals cannot be read,
  // mark recovery needed and drop nothing.
  let notBeforeState: Awaited<ReturnType<typeof readMediaNotBefore>>;
  let clockState: Awaited<ReturnType<typeof readMediaCacheClock>>;
  let refusals: Awaited<ReturnType<typeof readMediaCacheRefusals>>;
  try {
    [notBeforeState, clockState, refusals] = await Promise.all([
      readMediaNotBefore(ports.db, ports.communityId),
      readMediaCacheClock(ports.db, ports.communityId),
      readMediaCacheRefusals(ports.db, ports.communityId),
    ]);
  } catch {
    markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    return false;
  }

  const clockJumped =
    clockState.corrupt ||
    (clockState.clock !== undefined &&
      (now < clockState.clock - CLOCK_BACKWARD_TOLERANCE_MS ||
        now - clockState.clock > CLOCK_FORWARD_JUMP_MS));
  const recoveryNeeded = isMediaCacheRecoveryNeeded(ports.db, ports.communityId);

  if (clockJumped || recoveryNeeded) {
    // Clock jumped or a previous cache-state read/write failed: drop nothing
    // and set every candidate's durable "not before" date anew to seven days ahead.
    try {
      const freshDeadline = now + MEDIA_CACHE_MIN_AGE_MS;
      for (const candidate of candidates) {
        await resetMediaNotBefore(ports.db, candidate.notBeforeKey, freshDeadline);
      }
      await writeMediaCacheClock(ports.db, ports.communityId, now, true);
      clearMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    } catch {
      markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    }
    return false;
  }

  // Initialize or repair any missing durable row, corrupt date, or future-anomalous
  // date (including every inherited file after an update or community-return).
  const toReset: CacheCandidate[] = [];
  const resolved: ResolvedCandidate[] = [];
  for (const candidate of candidates) {
    const hasDurableRow = notBeforeState.durableKeys.has(candidate.notBeforeKey);
    const stored = hasDurableRow
      ? notBeforeState.dates.get(candidate.notBeforeKey)
      : undefined;
    const corrupt = notBeforeState.corruptKeys.has(candidate.notBeforeKey);
    const futureNotBefore =
      stored !== undefined &&
      stored > now + MEDIA_CACHE_MIN_AGE_MS + CLOCK_BACKWARD_TOLERANCE_MS;
    const futureUpload =
      candidate.uploadedAt > now + CLOCK_BACKWARD_TOLERANCE_MS;
    if (stored === undefined || corrupt || futureNotBefore || futureUpload) {
      toReset.push(candidate);
      continue;
    }
    let effectiveNotBefore = stored;
    if (candidate.uploadedAt > 0) {
      const uploadDeadline = candidate.uploadedAt + MEDIA_CACHE_MIN_AGE_MS;
      if (uploadDeadline > effectiveNotBefore) {
        effectiveNotBefore = uploadDeadline;
        await noteMediaNotBefore(
          ports.db,
          candidate.notBeforeKey,
          candidate.uploadedAt,
          true,
        );
      }
    }
    resolved.push({ ...candidate, notBefore: effectiveNotBefore });
  }

  if (toReset.length > 0) {
    try {
      const freshDeadline = now + MEDIA_CACHE_MIN_AGE_MS;
      for (const candidate of toReset) {
        await resetMediaNotBefore(ports.db, candidate.notBeforeKey, freshDeadline);
      }
      await writeMediaCacheClock(
        ports.db,
        ports.communityId,
        now,
        clockState.clock === undefined,
      );
    } catch {
      markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    }
    return false;
  }

  try {
    await writeMediaCacheClock(
      ports.db,
      ports.communityId,
      now,
      clockState.clock === undefined,
    );
  } catch {
    markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    return false;
  }

  // Persisted refusals stay excluded from healthy eviction until a later probe
  // succeeds, even after their retry time arrives or across restarts.
  const healthy: ResolvedCandidate[] = [];
  const refused: ResolvedCandidate[] = [];
  for (const candidate of resolved) {
    if (refusals.has(candidate.retryKey)) refused.push(candidate);
    else healthy.push(candidate);
  }

  const healthyBytes = healthy.reduce((sum, c) => sum + c.bytes, 0);
  const totalBytes = resolved.reduce((sum, c) => sum + c.bytes, 0);
  const limit = ports.cacheLimitBytes ?? PUBLISHED_MEDIA_CACHE_BYTES;
  const healthyOverLimit = healthyBytes > limit;
  const totalOverLimit = totalBytes > limit;

  let lowDiskRoom = false;
  if (!healthyOverLimit && ports.diskRoom) {
    try {
      const free = await ports.diskRoom();
      lowDiskRoom = free !== undefined && free < POST_ROOM_LOW;
    } catch {
      lowDiskRoom = false;
    }
  }

  const healthyPressure = healthyOverLimit || lowDiskRoom;
  if (!healthyPressure && !totalOverLimit) return false;

  const eligibleHealthy = healthy
    .filter((c) => now >= c.notBefore)
    .sort(compareHealthy);
  const dueRefused = refused
    .filter((c) => {
      const state = refusals.get(c.retryKey)!;
      return now >= c.notBefore && now >= state.nextTryAt;
    })
    .sort(compareRefused(refusals));

  // Only healthy pressure may select a healthy file; if total bytes exceed the
  // cap solely because of refused items, re-probe due refused items only.
  const candidate = healthyPressure
    ? (eligibleHealthy[0] ?? dueRefused[0])
    : dueRefused[0];
  if (!candidate) return false;

  const previousAttempts = refusals.get(candidate.retryKey)?.attempts ?? 0;
  const recordRefusal = async () => {
    try {
      await recordMediaCacheRefusal(
        ports.db,
        ports.communityId,
        candidate.retryKey,
        now,
        previousAttempts,
      );
    } catch {
      /* Next sweep will fail closed if state remains unwritable. */
    }
    return false;
  };

  // 1. Hash the local file to its own CID before checking storage.
  const localCheck = await verifyLocalFileMatchesIntent(ports, candidate);
  if (localCheck.status === "mismatch") return recordRefusal();
  const local = localCheck.status === "ok";
  const localBytes = local ? localCheck.bytes : undefined;
  const verifiedIntent = local ? localCheck.intent : candidate.intent;

  const end = trimClock.now() + TRIM_MS;
  // 2. Confirm the connected bucket holds the pin of this exact CID.
  if (!(await inStorage(ports, candidate, verifiedIntent, trimClock, end))) {
    return recordRefusal();
  }
  // A member may have withdrawn or changed the item while storage ran.
  const midStatus = await candidateStillActive(ports, candidate, ports.now());
  if (midStatus === "error") return false;
  if (midStatus === "gone") {
    await clearMediaCacheRefusal(ports.db, ports.communityId, candidate.retryKey);
    return false;
  }
  // 3. Compare one short random slice (<= 64 KiB) from the public gateway, then
  //    confirm the pin in the connected bucket a second time.
  const probe = await pinnedRangeReads(
    ports,
    candidate,
    verifiedIntent,
    localBytes,
    trimClock,
    end,
    now,
  );
  if (probe === "budget_exhausted") return false;
  if (
    probe !== "ok" ||
    !(await inStorage(ports, candidate, verifiedIntent, trimClock, end))
  ) {
    return recordRefusal();
  }

  // Final activity, withdrawal, clock, and durable-date recheck directly before deletion.
  const dropNow = ports.now();
  if (
    !Number.isSafeInteger(dropNow) ||
    dropNow <= 0 ||
    dropNow < now - CLOCK_BACKWARD_TOLERANCE_MS ||
    dropNow - now > CLOCK_FORWARD_JUMP_MS
  ) {
    return false;
  }
  let freshNotBefore: Awaited<ReturnType<typeof readMediaNotBefore>>;
  try {
    freshNotBefore = await readMediaNotBefore(ports.db, ports.communityId);
  } catch {
    markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    return false;
  }
  const hasDurableFinal = freshNotBefore.durableKeys.has(candidate.notBeforeKey);
  const latestDeadline = hasDurableFinal
    ? freshNotBefore.dates.get(candidate.notBeforeKey)
    : undefined;
  if (
    freshNotBefore.corruptKeys.has(candidate.notBeforeKey) ||
    latestDeadline === undefined
  ) {
    markMediaCacheRecoveryNeeded(ports.db, ports.communityId);
    return false;
  }
  if (dropNow < Math.max(candidate.notBefore, latestDeadline)) {
    // Storage confirmed the file; a concurrent play extended its protection date.
    await clearMediaCacheRefusal(ports.db, ports.communityId, candidate.retryKey);
    return false;
  }
  const finalStatus = await candidateStillActive(ports, candidate, dropNow);
  if (finalStatus === "error") return false;
  if (finalStatus === "gone") {
    await clearMediaCacheRefusal(ports.db, ports.communityId, candidate.retryKey);
    return false;
  }

  // Mark trimmed in D1 before deleting from R2 so concurrent backups never see
  // an unexcused missing blob; roll back the marker if deletion throws.
  if (!(await markTrimmed(ports, candidate, dropNow))) {
    await clearMediaCacheRefusal(ports.db, ports.communityId, candidate.retryKey);
    return false;
  }
  if (local) {
    forgetCheckedLocalCopy(ports, candidate);
    try {
      await ports.bucket.delete(candidate.objectKey);
    } catch {
      await unmarkTrimmed(ports, candidate, dropNow);
      console.warn(candidateNotice(candidate, "local_copy_not_deleted"));
      return recordRefusal();
    }
    forgetCheckedLocalCopy(ports, candidate);
  } else {
    forgetCheckedLocalCopy(ports, candidate);
  }
  await clearMediaCacheRefusal(ports.db, ports.communityId, candidate.retryKey);
  await forgetMediaNotBefore(ports.db, candidate.notBeforeKey);
  return true;
}
