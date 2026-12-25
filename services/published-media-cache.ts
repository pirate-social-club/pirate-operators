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
import type { PrivateKeyAccount } from "viem/accounts";
import {
  bytes32,
  CommunityError,
  object,
} from "../packages/community/common.ts";
import {
  fetchPublicIpfs,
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
  MEDIA_CACHE_MIN_AGE_MS,
  POST_ROOM_LOW,
  PUBLISHED_MEDIA_CACHE_BYTES,
} from "../packages/community-media/room.ts";
import {
  videoPinRequest,
  type HeldRole,
  type VideoPinSite,
} from "../packages/community-media/video-pin.ts";
import { forgetVerifiedLocalVideo } from "./community-video-publication.ts";
import { forgetVerifiedR2Audio } from "./community-public.ts";
import {
  clearMediaCacheRefusal,
  CLOCK_BACKWARD_TOLERANCE_MS,
  CLOCK_FORWARD_JUMP_MS,
  forgetMediaNotBefore,
  ipfsNotBeforeKey,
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

/** Both storage questions and external readback share one budget, well inside
 * the scheduler's 30-second lease. */
const TRIM_MS = 15_000;
const STORAGE_ASK_MS = 5_000;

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
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("media_trim_time_over");
      stop.abort(error);
      reject(error);
    }, Math.max(0, ms));
  });
  try {
    return await Promise.race([work(stop.signal), ended]);
  } finally {
    clearTimeout(timer);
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
    if (!Array.isArray(manifest.media)) return null;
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
  if (candidate.kind === "video") {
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

async function inStorage(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  end: number,
) {
  const role: HeldRole = candidate.kind === "video" ? "video" : "audio";
  const storage = await within(
    Math.min(STORAGE_ASK_MS, end - performance.now()),
    (signal) =>
      storageHoldsPin(ports, candidate.postId, role, candidate.intent, signal),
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

async function pinnedCopyReads(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
  end: number,
) {
  const { uri, sha256, byteLength } = candidate.intent;
  try {
    await within(end - performance.now(), (limit) =>
      fetchPublicIpfs(uri, sha256, byteLength, (request) => {
        const bounded = new Request(request, {
          signal: AbortSignal.any([request.signal, limit]),
        });
        return ports.transport ? ports.transport(bounded) : fetch(bounded);
      }),
    );
    return true;
  } catch (error) {
    console.warn(
      candidateNotice(candidate, "pinned_copy_unreadable", {
        code: error instanceof CommunityError ? error.code : "unknown",
      }),
    );
    return false;
  }
}

async function collectPublishedCandidates(
  ports: PublishedMediaCachePorts,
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

  // Index authenticated song audio intents from public_post_revisions.
  const audioByCacheKey = new Map<
    string,
    { postId: string; intent: PinIntent }
  >();
  const audioByPostId = new Map<string, PinIntent>();
  if (hasRevisions) {
    const { results } = await db
      .prepare(
        `SELECT post_id, manifest_json
         FROM public_post_revisions
         WHERE community_id = ? AND quarantined = 0
         ORDER BY revision DESC`,
      )
      .bind(communityId)
      .all<{ post_id: string; manifest_json: string }>();
    for (const row of results) {
      const intent = audioFromManifestJson(row.manifest_json);
      if (!intent) continue;
      if (!audioByPostId.has(row.post_id)) audioByPostId.set(row.post_id, intent);
      const cacheKey = publicIpfsCacheKey(intent.uri, intent.sha256);
      if (!audioByCacheKey.has(cacheKey)) {
        audioByCacheKey.set(cacheKey, { postId: row.post_id, intent });
      }
    }
  }

  // 1. Priority 0: redundant staging/<submissionId>/<lease> of already-published
  // non-withdrawn songs.
  if (hasSubmissions && hasJobs && hasKaraokeState) {
    const { results } = await db
      .prepare(
        `SELECT s.submission_id, s.post_id, s.object_key, s.audio_sha256, s.audio_bytes,
                j.authority_json, j.progress_json
         FROM media_submissions s
         JOIN publication_jobs j ON j.submission_id = s.submission_id
         WHERE s.upload_state = 'sealed' AND j.phase = 'published'
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state k
             WHERE k.key = 'mediaCache:stagingTrimmed:' || s.submission_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state w
             WHERE w.key = 'publicSong:' || ? || ':' || s.post_id
               AND json_extract(w.value, '$.withdrawnAt') IS NOT NULL
           )`,
      )
      .bind(communityId)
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

  // 2. Priority 1a: untrimmed published feed videos and Dance routine references.
  if (hasMedia && ports.repository && ports.mediaPrefix) {
    const { results } = await db
      .prepare(
        `SELECT body FROM community_media
         WHERE community_id = ?
           AND state = 'ready'
           AND purpose = 'public-feed'
           AND json_extract(body, '$.publicationConsent') = ?
           AND json_extract(body, '$.videoPost.transactionHash') IS NOT NULL
           AND json_extract(body, '$.renditionTrimmed') IS NULL`,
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
        !record.videoPost?.transactionHash ||
        record.videoPost.routinePending ||
        record.renditionTrimmed ||
        !record.rendition?.bytes ||
        !record.renditionKey?.startsWith(ports.mediaPrefix(record.id))
      )
        continue;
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

  // 3. Priority 1b: cached published song audio under public-ipfs/v1/.
  if (audioByCacheKey.size > 0) {
    let cursor: string | undefined;
    for (;;) {
      const page = await bucket.list({ prefix: "public-ipfs/v1/", cursor });
      for (const item of page.objects) {
        const matched = audioByCacheKey.get(item.key);
        if (!matched || item.size !== matched.intent.byteLength) continue;
        const uploadedMs =
          item.uploaded instanceof Date ? item.uploaded.getTime() : 0;
        const uploadedAt =
          Number.isSafeInteger(uploadedMs) && uploadedMs > 0 ? uploadedMs : 0;
        candidates.push({
          kind: "song_cache",
          priority: 1,
          retryKey: `cache:${item.key}`,
          notBeforeKey: ipfsNotBeforeKey(
            communityId,
            matched.intent.uri,
            matched.intent.sha256,
          ),
          postId: matched.postId,
          objectKey: item.key,
          intent: matched.intent,
          bytes: item.size,
          uploadedAt,
        });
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
  } else if (candidate.kind === "song_cache") {
    forgetVerifiedR2Audio(ports.bucket, candidate.objectKey);
  }
}

async function candidateStillActive(
  ports: PublishedMediaCachePorts,
  candidate: CacheCandidate,
): Promise<boolean> {
  if (candidate.kind === "video") {
    const current = await ports.repository!
      .get(candidate.record.id)
      .catch(() => null);
    return (
      current !== null &&
      current.revision === candidate.record.revision &&
      current.state === "ready" &&
      !current.renditionTrimmed &&
      current.renditionKey === candidate.objectKey
    );
  }
  if (candidate.kind === "song_staging") {
    const row = await ports.db
      .prepare(
        `SELECT 1 AS ok FROM media_submissions s
         JOIN publication_jobs j ON j.submission_id = s.submission_id
         WHERE s.submission_id = ? AND s.upload_state = 'sealed'
           AND s.object_key = ? AND j.phase = 'published'
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state k
             WHERE k.key = 'mediaCache:stagingTrimmed:' || s.submission_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state w
             WHERE w.key = 'publicSong:' || ? || ':' || s.post_id
               AND json_extract(w.value, '$.withdrawnAt') IS NOT NULL
           )`,
      )
      .bind(candidate.submissionId, candidate.objectKey, ports.communityId)
      .first<{ ok: number }>();
    return row?.ok === 1;
  }
  return true;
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
 * one stored "not before" date (7 days ahead on post, fetch-back, play, first
 * run after update/return, or clock-jump/unreadable reset) and is never dropped
 * earlier. */
export async function trimPublishedMediaCache(
  ports: PublishedMediaCachePorts,
): Promise<boolean> {
  const now = ports.now();
  if (!Number.isSafeInteger(now) || now <= 0) return false;

  let candidates: CacheCandidate[];
  try {
    candidates = await collectPublishedCandidates(ports);
  } catch {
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
    } catch {
      /* Minimal fixtures without karaoke_state have no candidates to trim. */
    }
    return false;
  }

  // Fail closed: if protection dates, clock anchor, or refusals cannot be read,
  // drop nothing.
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
    return false;
  }

  const clockJumped =
    clockState.corrupt ||
    (clockState.clock !== undefined &&
      (now < clockState.clock - CLOCK_BACKWARD_TOLERANCE_MS ||
        now - clockState.clock > CLOCK_FORWARD_JUMP_MS));

  if (clockJumped) {
    // Clock jumped backward or forward (or clock record corrupt): drop nothing
    // and set every file's "not before" date anew to seven days ahead.
    try {
      const freshDeadline = now + MEDIA_CACHE_MIN_AGE_MS;
      for (const candidate of candidates) {
        await resetMediaNotBefore(ports.db, candidate.notBeforeKey, freshDeadline);
      }
      await writeMediaCacheClock(ports.db, ports.communityId, now, true);
    } catch {
      /* Fail closed on write error too. */
    }
    return false;
  }

  // Initialize or repair any missing, corrupt, or future-anomalous "not before"
  // date (including every inherited file after an update or community-return).
  const toReset: CacheCandidate[] = [];
  const resolved: ResolvedCandidate[] = [];
  for (const candidate of candidates) {
    const stored = notBeforeState.dates.get(candidate.notBeforeKey);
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
      /* Fail closed on write error too. */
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

  const end = performance.now() + TRIM_MS;
  const local = !!(await ports.bucket.head(candidate.objectKey));
  // Also when the index lost the local file, confirm storage and read it back
  // before clearing the backup warning.
  if (!(await inStorage(ports, candidate, end))) return recordRefusal();
  // A member may have withdrawn or changed the item while storage ran.
  if (!(await candidateStillActive(ports, candidate))) {
    await clearMediaCacheRefusal(ports.db, ports.communityId, candidate.retryKey);
    return false;
  }
  if (
    !(await pinnedCopyReads(ports, candidate, end)) ||
    !(await inStorage(ports, candidate, end))
  ) {
    return recordRefusal();
  }

  // Final activity, clock, and state recheck before marking trimmed or deleting.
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
    return false;
  }
  const latestDeadline = freshNotBefore.dates.get(candidate.notBeforeKey);
  if (
    freshNotBefore.corruptKeys.has(candidate.notBeforeKey) ||
    latestDeadline === undefined ||
    dropNow < Math.max(candidate.notBefore, latestDeadline) ||
    !(await candidateStillActive(ports, candidate))
  ) {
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
