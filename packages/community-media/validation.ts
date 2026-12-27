import { VIDEO_CONSENT } from "./contracts.ts";
import type {
  MediaBinding,
  MediaDurationPolicy,
  MediaIntent,
  MediaRecord,
  PublishedMediaSong,
  ReadyMedia,
} from "./contracts.ts";
export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
export const SAMPLE_RATE = 48_000;
export const PRIVATE_RETENTION_MS = 7 * 86_400_000;
export const UNSUBMITTED_TTL_MS = 2 * 86_400_000;
export const PUBLIC_RETENTION_MS = 30 * 86_400_000;
export const MAX_ATTEMPTS = 3;
export const RETRYABLE_MEDIA_RENDER_ERRORS: ReadonlySet<string> = new Set([
  "media_processor_busy",
  "media_render_timeout",
  "media_song_audio_unavailable",
  "media_renderer_interrupted",
  "media_renderer_unreachable",
]);
/** How often one recording gets its try back after an interruption. A recording
 * that itself brings the renderer down must still come to an end. */
export const MAX_INTERRUPTIONS = 5;
/** The changes that give a try back when the host, and not the recording, ended
 * it. An upgrade stops the renderer some time before the community. */
export function returnedTry(
  record: Pick<MediaRecord, "attempts" | "interruptions">,
  code: string,
): Partial<Pick<MediaRecord, "attempts" | "interruptions">> {
  const attempts = Math.max(0, record.attempts - 1);
  // Nothing was rendered, so this can go on: a public video waits as long as it
  // takes, a private recording until it expires.
  if (code === "media_processor_busy" || code === "media_renderer_unreachable")
    return { attempts };
  const interruptions = (record.interruptions ?? 0) + 1;
  return (code === "media_renderer_interrupted" ||
    code === "media_worker_interrupted") &&
    interruptions <= MAX_INTERRUPTIONS
    ? { attempts, interruptions }
    : {};
}
/** What is wrong with the recording itself. Any other end is the host's. */
const RECORDING_FAULTS: ReadonlySet<string> = new Set([
  "media_video_invalid",
  "media_video_too_short",
  "media_source_too_short",
]);
/** Whether these bytes can hold a video at all. The converter reads MP4 and MOV,
 * which need a "moov" or "moof" part, and Matroska and WebM, which begin with an
 * EBML mark. Its own verdict is no proof, because it can be at fault itself. */
export function mayBeVideo(bytes: Uint8Array) {
  const text = new TextDecoder("latin1").decode(bytes);
  return ["moov", "moof", "\u001aE\u00df\u00a3"].some((mark) => text.includes(mark));
}
export const FAILED_FILE_MS = 7 * 86_400_000;
/** A notice can outlive its file. Private takes still obey their shorter
 * consent limit. Older public rows used a 30-day deadline from failure. */
export const failedFileUntil = (record: MediaRecord) =>
  record.purpose === "public-feed"
    ? Math.min(record.expiresAt, (record.failedAt ?? record.expiresAt - PUBLIC_RETENTION_MS) + FAILED_FILE_MS)
    : record.expiresAt;
/** A failed public video that nothing is wrong with: its author can start a new
 * round of tries. A private recording is retried by its page without a press, so
 * it keeps its bound. */
export const startsAfresh = (record: Pick<MediaRecord, "purpose" | "error">) =>
  record.purpose === "public-feed" && !RECORDING_FAULTS.has(record.error ?? "");
/** One whose post was signed has used up its one post, so it goes up anew instead. */
export const mayRetry = (
  record: Pick<MediaRecord, "purpose" | "error" | "attempts" | "videoPost" | "filesDropped">,
) =>
  !record.filesDropped && !record.videoPost?.operation && (record.attempts < MAX_ATTEMPTS || startsAfresh(record));
/** What losing the source means for a previously retryable recording.
 * Judge the failure before eviction, even when reading a completed sweep. */
export const droppedReason = (record: Pick<MediaRecord, "purpose" | "error" | "attempts" | "videoPost">) =>
  mayRetry({ ...record, filesDropped: false }) &&
  !RECORDING_FAULTS.has(record.error ?? "") && record.error !== "song_withdrawn"
    ? "media_source_missing"
    : record.error;
export function isRetryableMediaRenderError(code: string): boolean {
  return RETRYABLE_MEDIA_RENDER_ERRORS.has(code);
}
export function mediaRetryDelaySeconds(code: string, attempt: number): number {
  const step = Math.max(1, Number.isFinite(attempt) ? Math.floor(attempt) : 1);
  if (code === "media_processor_busy") return Math.min(30, 2 * step);
  return Math.min(60, 5 * step);
}
export class MediaError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
export function requireMedia(
  ok: unknown,
  code: string,
  status = 400,
): asserts ok {
  if (!ok) throw new MediaError(code, status);
}
export function mediaText(value: unknown, max = 256): string {
  requireMedia(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= max &&
      !/[\x00-\x1f\x7f]/.test(value),
    "invalid_media_text",
  );
  return value;
}
export function digest(value: unknown): string {
  requireMedia(
    typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
    "invalid_media_digest",
  );
  return value;
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(result), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export function integer(value: unknown, min: number, max: number): number {
  requireMedia(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    "invalid_media_integer",
  );
  return value;
}
export const SONG_CLIP_POLICY: MediaDurationPolicy = Object.freeze({
  version: "song-clip/1",
  minSamples: 3 * SAMPLE_RATE,
  maxSamples: 15 * SAMPLE_RATE,
});
export const NEW_CHOREOGRAPHY_CLIP_POLICY: MediaDurationPolicy = Object.freeze({
  version: "dance-choreography/1",
  minSamples: 6 * SAMPLE_RATE,
  maxSamples: 15 * SAMPLE_RATE,
});
export function validateIntent(
  raw: MediaIntent,
  song: PublishedMediaSong,
  policy = SONG_CLIP_POLICY,
) {
  requireMedia(raw && typeof raw === "object", "invalid_media_intent");
  requireMedia(
    /^[a-zA-Z0-9_-]{8,80}$/.test(raw.requestId),
    "invalid_media_request_id",
  );
  mediaText(raw.songKey);
  digest(raw.recordingSha256);
  integer(raw.songRevision, 1, Number.MAX_SAFE_INTEGER);
  integer(raw.bytes, 1, MAX_MEDIA_BYTES);
  integer(raw.startSample, 0, Number.MAX_SAFE_INTEGER);
  mediaText(policy.version, 128);
  integer(policy.minSamples, SAMPLE_RATE, 180 * SAMPLE_RATE);
  integer(policy.maxSamples, policy.minSamples, 180 * SAMPLE_RATE);
  integer(raw.durationSamples, policy.minSamples, policy.maxSamples);
  requireMedia(
    raw.purpose === "public-feed" || raw.purpose === "private-review",
    "invalid_media_purpose",
  );
  requireMedia(typeof raw.publicConsent === "boolean", "invalid_media_consent");
  requireMedia(
    raw.purpose !== "public-feed" || raw.publicConsent,
    "media_public_consent_required",
    403,
  );
  requireMedia(
    raw.danceIntent === undefined ||
      raw.danceIntent === "none" ||
      raw.danceIntent === "new_choreography",
    "invalid_media_dance_intent",
  );
  if (raw.danceIntent === "new_choreography") {
    requireMedia(
      raw.purpose === "public-feed" && raw.publicConsent === true,
      "invalid_media_dance_intent",
      403,
    );
    integer(
      raw.durationSamples,
      NEW_CHOREOGRAPHY_CLIP_POLICY.minSamples,
      NEW_CHOREOGRAPHY_CLIP_POLICY.maxSamples,
    );
    requireMedia(raw.durationSamples % 48 === 0, "invalid_media_integer");
  }
  requireMedia(
    raw.songKey === song.songKey && raw.songRevision === song.songRevision,
    "media_song_revision_changed",
    409,
  );
  integer(song.durationSamples, 1, Number.MAX_SAFE_INTEGER);
  digest(song.audioSha256);
  requireMedia(
    raw.startSample + raw.durationSamples <= song.durationSamples,
    "media_song_interval_uncovered",
  );
}
export function publicSongBinding(
  intent: Pick<MediaIntent, "purpose" | "danceIntent">,
  song: PublishedMediaSong,
): Pick<MediaRecord, "publicSong"> {
  if (
    intent.purpose !== "public-feed" ||
    (intent.danceIntent ?? "none") !== "none" ||
    !song.publication
  ) return {};
  return { publicSong: { ...song.publication, durationSamples: song.durationSamples } };
}

export function sameBinding(a: MediaBinding, b: MediaBinding): boolean {
  return (
    (
      [
        "communityId",
        "accountId",
        "songKey",
        "songRevision",
        "audioSha256",
        "recordingSha256",
        "startSample",
        "durationSamples",
        "mediaPolicyVersion",
      ] as const
    ).every((key) => a[key] === b[key]) &&
    (a.danceIntent ?? "none") === (b.danceIntent ?? "none")
  );
}
export function readyFacts(record: MediaRecord): ReadyMedia {
  requireMedia(
    record.state === "ready" &&
      record.rendition &&
      record.readyAt !== undefined,
    "media_not_ready",
    409,
  );
  const {
    communityId,
    accountId,
    songKey,
    songRevision,
    audioSha256,
    recordingSha256,
    startSample,
    durationSamples,
    mediaPolicyVersion,
    danceIntent,
    version,
    id,
    revision,
    purpose,
    rendition,
    sealedAt,
    readyAt,
    expiresAt,
    submissionId,
    trustedSubmittedAtMs,
    reviewDeadlineMs,
    showPubliclyIfPassed,
  } = record;
  return {
    communityId,
    accountId,
    songKey,
    songRevision,
    audioSha256,
    recordingSha256,
    startSample,
    durationSamples,
    mediaPolicyVersion,
    ...(danceIntent ? { danceIntent } : {}),
    version,
    id,
    revision,
    purpose,
    rendition: { ...rendition },
    ...(sealedAt !== undefined ? { sealedAt } : {}),
    readyAt,
    expiresAt,
    submissionId,
    trustedSubmittedAtMs,
    reviewDeadlineMs,
    ...(showPubliclyIfPassed !== undefined ? { showPubliclyIfPassed } : {}),
  };
}
export function terminal(record: MediaRecord) {
  return ["withdrawn", "revoked", "expired"].includes(record.state);
}
/** The community has the whole video and is to post it. From here on it ends only
 * by being posted, by failing, which its author is told, or by being removed. The
 * state decides, so it also holds for videos that an earlier release accepted. */
export const awaitsPosting = (record: MediaRecord) =>
  record.purpose === "public-feed" &&
  record.publicationConsent === VIDEO_CONSENT &&
  ["queued", "processing", "publishing"].includes(record.state);
/** Whether its time is over. One that waits to be posted has no limit. */
export const outOfTime = (record: MediaRecord, now: number) =>
  now >= record.expiresAt && !awaitsPosting(record);
/** Stored for a public video that is being posted or is posted. */
export const NO_LIMIT = Number.MAX_SAFE_INTEGER;
/** The limit of a video that fails now. It had none while it waited, and its
 * author needs time to read the notice and try again. */
export const failedLimit = (
  record: MediaRecord,
  now: number,
): Pick<MediaRecord, "failedAt" | "expiresAt"> => ({
  failedAt: now,
  expiresAt: awaitsPosting(record) ? now + PUBLIC_RETENTION_MS : record.expiresAt,
});
/** Bounded even when Content-Length is missing or dishonest. */
export async function readMediaBody(
  request: { body: ReadableStream<Uint8Array> | null },
  max: number,
): Promise<Uint8Array> {
  requireMedia(request.body, "media_body_required");
  const reader = request.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      requireMedia(total <= max, "media_too_large", 413);
      chunks.push(value);
    }
  } catch (error) {
    // Not waited for: one of two copies of a body ends only with the other.
    void reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
