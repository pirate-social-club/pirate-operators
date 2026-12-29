import { videoPostingSteps } from "./posting-steps.ts";
import {
  readyForMediaReview,
  readyForMediaSubmission,
} from "./community-media-access.ts";
import {
  dropFailedFiles,
  eraseCommunityMedia,
  recoverCommunityMedia,
} from "./community-media-maintenance.ts";
import type {
  CanonicalVideoSongFacts,
  MediaActor,
  MediaBinding,
  MediaFeedPage,
  MediaIntent,
  MediaIntervalPreflightResult,
  MediaRecord,
  MediaStatus,
  OwnerVideoPage,
  PublishedMediaSong,
} from "../packages/community-media/contracts.ts";
import {
  pinVideoHead,
  verifiedVideo,
  verifiedVideoAt,
  type VideoHead,
} from "../packages/community-media/video-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicReadPorts } from "./community-public.ts";
import { watched } from "./public-chain-watch.ts";
import {
  MEDIA_VERSION,
  VIDEO_CONSENT,
} from "../packages/community-media/contracts.ts";
import {
  droppedReason,
  failedFileUntil,
  mayRetry,
  startsAfresh,
  mediaText,
  outOfTime,
  NEW_CHOREOGRAPHY_CLIP_POLICY,
  UNSUBMITTED_TTL_MS,
  MAX_MEDIA_BYTES,
  PUBLIC_RETENTION_MS,
  readyFacts,
  requireMedia,
  sameBinding,
  sha256,
  SONG_CLIP_POLICY,
  terminal,
  publicSongBinding,
  validateIntent,
} from "../packages/community-media/validation.ts";

import type { CommunityMediaPorts } from "./community-media-ports.ts";
export type { CommunityMediaPorts } from "./community-media-ports.ts";
import {
  MEDIA_LEASE_MS,
  processCommunityMedia,
} from "./community-media-jobs.ts";
import { CONFIGURATION_OUTDATED } from "../packages/community/publication-permission.ts";
import { putSource, reconcileMediaArtifact } from "./community-media-reconciliation.ts";
import { atMost, CLIPS_AT_A_TIME } from "./at-most.ts";
import { postGone } from "./replaced-posts.ts";

/** What the chain has proved about one public clip. */
export interface ProvedClip {
  readonly title: string;
  readonly artist?: string;
  readonly songPostId?: string;
  /** The published bytes, for a clip that is itself on the chain. */
  readonly published?: Awaited<ReturnType<typeof verifiedVideo>>;
  /** The block it was proved at. */
  readonly block?: VideoHead;
}
/** Proofs that may stand in for a chain read, each only for the exact rows it
 * was made with. The community's own database is still asked every time. */
export interface PublicClipReuse {
  proof(record: MediaRecord): Promise<ProvedClip | undefined>;
  /** Which authors of one page are active now, asked once for all of them. */
  activeAuthors?(accountIds: readonly string[]): Promise<ReadonlySet<string>>;
}

/** Shares one pinned block and one song lookup among clips of the same song
 * within a single page. Each clip still verifies its own post and binding. */
export interface PublicPageLook {
  shares(songKey: string, songRevision: number): boolean;
  head(reads: PublicReadPorts, config: CommunityConfig): Promise<VideoHead>;
  song(
    songKey: string,
    songRevision: number,
    head: VideoHead | undefined,
    read: () => Promise<PublishedMediaSong>,
  ): Promise<PublishedMediaSong>;
}

export function createPublicPageLook(
  records: readonly MediaRecord[],
): PublicPageLook | undefined {
  const counts = new Map<string, number>();
  for (const record of records) {
    const key = `${record.songKey}:${record.songRevision}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const shared = new Set(
    [...counts].filter(([, count]) => count > 1).map(([key]) => key),
  );
  if (!shared.size) return undefined;
  let pinned: Promise<VideoHead> | undefined;
  const songs = new Map<string, Promise<PublishedMediaSong>>();
  return {
    shares: (songKey, songRevision) => shared.has(`${songKey}:${songRevision}`),
    head(reads, config) {
      if (!pinned) {
        pinned = watched(() => pinVideoHead(reads, config));
        pinned.catch(() => {});
      }
      return pinned;
    },
    async song(songKey, songRevision, head, read) {
      const base = `${songKey}:${songRevision}`;
      if (!shared.has(base)) return read();
      const key = `${base}:${head ? `${head.blockNumber}:${head.blockHash}` : "none"}`;
      let pending = songs.get(key);
      if (!pending) {
        pending = watched(read);
        pending.catch(() => {});
        songs.set(key, pending);
      }
      return structuredClone(await pending);
    },
  };
}

// File cleanup can replace the ordinary error with media_source_missing.
// A returned recording must still require consent even after its files go.
export type StoredMedia = MediaRecord & { returnError?: string };
const retryAvailable = (record: StoredMedia) =>
  record.state === "failed" && !record.returnError && !!record.sourceKey && mayRetry(record);

// Only an upload that never arrived or a confirmed refusal proves nonpublication.
const unpostedAtExpiry = (record: MediaRecord) =>
  (record.sealedAt === undefined && !record.attempts) || record.error === CONFIGURATION_OUTDATED;

function missingPublicSource(record: StoredMedia, expired: boolean) {
  if (record.purpose !== "public-feed" || record.returnError ||
    (record.state !== "failed" && record.state !== "expired")) return false;
  if (expired && unpostedAtExpiry(record)) return false;
  if (record.error === "media_source_missing") return true;
  // An expired failure can predate the drop marker. A read at the deadline
  // can also race erasure, with no conditional withdrawal left to fence it.
  const expiredFailure = expired && (record.failedAt !== undefined || !!record.error);
  return (record.filesDropped || expiredFailure) && droppedReason(record) === "media_source_missing";
}

export class CommunityMedia {
  readonly ports: CommunityMediaPorts;
  /** Set for one public request that is answered from proofs already made. */
  reuse?: PublicClipReuse;
  constructor(ports: CommunityMediaPorts) {
    this.ports = ports;
  }
  get communityId() {
    return this.ports.repository.communityId;
  }
  async actor(actor: MediaActor) {
    requireMedia(await this.ports.active(actor), "media_account_inactive", 403);
  }
  async song(record: MediaBinding, head?: VideoHead, page?: PublicPageLook) {
    const read = () => this.ports.song(record.songKey, record.songRevision, head);
    const song = page
      ? await page.song(record.songKey, record.songRevision, head, read)
      : await read();
    requireMedia(
      song.communityId === record.communityId &&
        song.songKey === record.songKey &&
        song.songRevision === record.songRevision &&
        song.audioSha256 === record.audioSha256,
      "media_song_revision_changed",
      409,
    );
    return song;
  }
  /** The numbers alone, without asking the host for its disk. */
  async places() {
    return { ...this.ports.quota, owner: await this.ports.owner?.(), proofs: await this.ports.proofs?.() };
  }
  async quota() {
    const places = await this.places();
    const readRoom = this.ports.room?.bind(this.ports);
    const roomRevision = readRoom && await this.ports.repository.roomRevision();
    return { ...places, roomRevision, room: await readRoom?.(), readRoom };
  }
  /** Fails while the largest video would be refused for want of space. */
  async requireSpace() {
    requireMedia(
      await this.ports.repository.hasSpace(MAX_MEDIA_BYTES, await this.quota()),
      "media_capacity_full",
      503,
    );
  }
  publishingAvailable() {
    return this.ports.video?.publishingAvailable?.() ?? true;
  }
  async capability(actor: MediaActor, song: PublishedMediaSong) {
    const permission = await this.visibility(actor, song);
    return permission.allowed && !this.publishingAvailable()
      ? { allowed: false, reason: "media_publishing_unavailable" }
      : permission;
  }
  private async visibility(actor: MediaActor, song: PublishedMediaSong) {
    await this.actor(actor);
    if (song.withdrawn) return { allowed: false, reason: "song_withdrawn" };
    if (this.ports.video && song.allowsDerivatives === false)
      return { allowed: false, reason: "derivative_video_blocked" };
    return this.ports.publicPosting(actor, song);
  }
  async songFacts(
    actor: MediaActor,
    postId: string,
  ): Promise<CanonicalVideoSongFacts> {
    await this.actor(actor);
    requireMedia(this.ports.songByPostId, "media_preflight_unavailable", 503);
    const facts = await this.ports.songByPostId(postId);
    requireMedia(
      facts.communityId === this.communityId && facts.postId === postId,
      "media_wrong_community",
      403,
    );
    return facts;
  }
  async preflight(
    actor: MediaActor,
    postId: string,
    interval?: unknown,
    danceIntent?: unknown,
    expectedRevision?: string | null,
  ): Promise<MediaIntervalPreflightResult> {
    requireMedia(
      danceIntent === undefined ||
        danceIntent === "none" ||
        danceIntent === "new_choreography",
      "invalid_media_dance_intent",
      400,
    );
    const clipPolicy =
      danceIntent === "new_choreography"
        ? NEW_CHOREOGRAPHY_CLIP_POLICY
        : SONG_CLIP_POLICY;
    const song = await this.songFacts(actor, postId);
    requireMedia(expectedRevision == null || expectedRevision === String(song.songRevision), "media_song_changed", 409);
    const capability = await this.capability(actor, song);
    requireMedia(capability.allowed, "media_public_posting_not_permitted", 403);
    let evaluated: MediaIntervalPreflightResult["interval"] = null;
    if (interval !== undefined && interval !== null) {
      requireMedia(typeof interval === "object", "invalid_interval", 400);
      const raw = interval as Record<string, unknown>;
      const start = raw.clip_start_samples,
        duration = raw.clip_duration_samples;
      if (
        typeof start !== "number" ||
        typeof duration !== "number" ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(duration) ||
        start < 0 ||
        duration <= 0
      ) {
        evaluated = { accepted: false, reason: "invalid_interval" };
      } else if (duration < clipPolicy.minSamples) {
        evaluated = { accepted: false, reason: "interval_too_short" };
      } else if (duration > clipPolicy.maxSamples) {
        evaluated = { accepted: false, reason: "interval_too_long" };
      } else if (start + duration > song.durationSamples) {
        evaluated = {
          accepted: false,
          reason: "canonical_song_interval_uncovered",
        };
      } else {
        evaluated = { accepted: true };
      }
    }
    return {
      state: "ready",
      song_post_id: song.postId,
      audio_revision: song.audioRevision,
      canonical_duration_samples: song.durationSamples,
      interval_policy: {
        min_clip_duration_samples: clipPolicy.minSamples,
        max_clip_duration_samples: clipPolicy.maxSamples,
        policy_revision: 1,
        sample_rate_hz: 48000,
      },
      interval: evaluated,
    };
  }
  privateCapability() {
    const policy = this.ports.privateReviewPolicy;
    const allowed =
      !!policy &&
      policy.version.length > 0 &&
      policy.minSamples === 6 * 48000 &&
      policy.maxSamples === 30 * 48000;
    return {
      allowed,
      reason: allowed ? "active_account" : "media_private_policy_unconfigured",
    };
  }
  async reserve(actor: MediaActor, intent: MediaIntent) {
    await this.actor(actor);
    requireMedia(intent && typeof intent === "object", "invalid_media_intent");
    const song = await this.ports.song(intent.songKey, intent.songRevision);
    requireMedia(
      song.communityId === this.communityId,
      "media_wrong_community",
      403,
    );
    requireMedia(!song.withdrawn, "media_unavailable", 410);
    const policy =
      intent.purpose === "private-review"
        ? this.ports.privateReviewPolicy
        : intent.danceIntent === "new_choreography"
          ? NEW_CHOREOGRAPHY_CLIP_POLICY
          : SONG_CLIP_POLICY;
    requireMedia(policy, "media_private_policy_unconfigured", 503);
    if (intent.purpose === "private-review")
      requireMedia(
        this.privateCapability().allowed,
        "media_private_policy_unconfigured",
        503,
      );
    validateIntent(intent, song, policy);
    const permanent = intent.purpose === "public-feed" && !!this.ports.video;
    if (permanent) {
      requireMedia(
        intent.publicationConsent === VIDEO_CONSENT,
        "media_public_consent_required",
        403,
      );
      requireMedia(
        song.allowsDerivatives !== false,
        "derivative_video_blocked",
        403,
      );
      requireMedia(song.publication, "media_song_publication_required", 409);
    }
    if (intent.purpose === "public-feed") {
      requireMedia(
        (await this.capability(actor, song)).allowed,
        "media_public_posting_not_permitted",
        403,
      );
    }
    const fence =
      intent.purpose === "private-review"
        ? await this.ports.privateReservation?.(actor, intent, song)
        : undefined;
    const now = this.ports.now();
    const record = await this.ports.repository.reserve(
      {
        version: MEDIA_VERSION,
        id: crypto.randomUUID(),
        requestId: intent.requestId,
        revision: 1,
        state: "uploading",
        purpose: intent.purpose,
        publicConsent: intent.publicConsent,
        communityId: this.communityId,
        accountId: actor.accountId,
        songKey: song.songKey,
        songRevision: song.songRevision,
        audioSha256: song.audioSha256,
        ...(intent.purpose === "public-feed" ? { songTitle: song.title } : {}),
        ...publicSongBinding(intent, song),
        ...(permanent
          ? {
              publicationConsent: VIDEO_CONSENT,
              publicSong: {
                ...song.publication!,
                durationSamples: song.durationSamples,
              },
            }
          : {}),
        recordingSha256: intent.recordingSha256,
        sourceBytes: intent.bytes,
        startSample: intent.startSample,
        durationSamples: intent.durationSamples,
        mediaPolicyVersion: policy.version,
        ...(intent.danceIntent && intent.danceIntent !== "none"
          ? { danceIntent: intent.danceIntent }
          : {}),
        createdAt: now,
        uploadExpiresAt: now + 3_600_000,
        expiresAt:
          now +
          (intent.purpose === "private-review"
            ? UNSUBMITTED_TTL_MS
            : PUBLIC_RETENTION_MS),
        attempts: 0,
      },
      await this.quota(),
      fence,
    );
    requireMedia(
      sameBinding(record, {
        ...record,
        ...intent,
        audioSha256: song.audioSha256,
      }) &&
        record.sourceBytes === intent.bytes &&
        record.purpose === intent.purpose &&
        record.publicConsent === intent.publicConsent &&
        (!permanent || record.publicationConsent === VIDEO_CONSENT),
      "media_idempotency_conflict",
      409,
    );
    return this.statusOf(record);
  }
  async owned(id: string, actor: MediaActor) {
    await this.actor(actor);
    const record = await this.ports.repository.get(id);
    requireMedia(record.accountId === actor.accountId, "media_not_found", 404);
    return record;
  }
  /** `evenInactive`: its author may have been blocked since. */
  async usable(
    record: MediaRecord,
    head?: VideoHead,
    evenInactive = false,
    page?: PublicPageLook,
  ) {
    requireMedia(
      !terminal(record) && !outOfTime(record, this.ports.now()),
      "media_unavailable",
      410,
    );
    if (!evenInactive) await this.actor({ accountId: record.accountId });
    const song = await this.song(record, head, page);
    if (record.publicSong) {
      requireMedia(
        song.publication &&
          song.publication.postId === record.publicSong.postId &&
          song.publication.manifestSha256 ===
            record.publicSong.manifestSha256 &&
          song.durationSamples === record.publicSong.durationSamples,
        "media_song_revision_changed",
        409,
      );
    }
    return song;
  }
  prefix(id: string) {
    return `community-media/${encodeURIComponent(this.communityId)}/${id}/`;
  }
  async upload(id: string, actor: MediaActor, bytes: Uint8Array) {
    const before = await this.owned(id, actor);
    await this.usable(before);
    requireMedia(
      this.ports.now() < before.uploadExpiresAt,
      "media_upload_expired",
      410,
    );
    requireMedia(
      bytes.byteLength === before.sourceBytes &&
        (await sha256(bytes)) === before.recordingSha256,
      "media_recording_mismatch",
      422,
    );
    // A lost completion response can be replayed without replacing the sealed source.
    if (
      ["queued", "processing", "publishing", "ready", "failed"].includes(
        before.state,
      )
    )
      return this.statusOf(before);
    requireMedia(before.state === "uploading", "media_upload_busy", 409);
    const claim = crypto.randomUUID(),
      sourceKey = `${this.prefix(id)}source/${claim}`;
    const quota = await this.quota(), now = this.ports.now();
    const receiving = await this.ports.repository.takePlace(before, {
      state: "receiving",
      claim,
      leaseUntil: now + MEDIA_LEASE_MS,
    }, now, quota);
    try {
      requireMedia(
        await putSource(this, receiving, sourceKey, bytes),
        "media_service_unavailable",
        503,
      );
      // Recheck identity immediately before committing received bytes.
      await this.usable(receiving);
      const sealedAt = this.ports.now();
      // Its author may already have been told that it ran out, and send it anew.
      requireMedia(sealedAt < receiving.uploadExpiresAt, "media_upload_expired", 410);
      const queued = await this.ports.repository.save(receiving, {
        state: "queued",
        sourceKey,
        sealedAt,
        claim: undefined,
        leaseUntil: undefined,
      });
      // Durable queued intent survives a transport failure; scheduled recovery retries.
      await this.ports.enqueue(id).catch(() => {});
      return this.statusOf(queued);
    } catch (error) {
      const current = await reconcileMediaArtifact(
        this,
        receiving,
        sourceKey,
        "source",
        error,
      );
      if (current.sourceKey === sourceKey && !terminal(current))
        return this.statusOf(current);
      throw error;
    }
  }
  process(id: string) {
    return processCommunityMedia(this, id);
  }
  async retry(id: string, actor: MediaActor) {
    const record = await this.owned(id, actor);
    const song = await this.usable(record);
    if (record.purpose === "public-feed") {
      requireMedia(
        (await this.capability(actor, song)).allowed,
        "media_public_posting_not_permitted",
        403,
      );
    }
    requireMedia(retryAvailable(record), "media_retry_unavailable", 409);
    const quota = await this.quota();
    const now = this.ports.now();
    requireMedia(now < failedFileUntil(record), "media_retry_unavailable", 409);
    const queued = await this.ports.repository.takePlace(record, {
      state: "queued",
      failedAt: undefined,
      // A previously failed upload can acquire its first verified binding on retry.
      ...(!record.publicSong ? publicSongBinding(record, song) : {}),
      ...(startsAfresh(record) ? { attempts: 0 } : {}),
      ...(record.publicationConsent && !record.rendition ? { convertingStartedAt: now } : {}),
      error: undefined,
    }, now, quota);
    await this.ports.enqueue(id).catch(() => {});
    return this.statusOf(queued);
  }
  /** With `unsent`, a private recording that a review already has is refused.
   * With `unlessHeld`, recheck the upload when the page starts over. Another
   * tab may have finished it or cleanup may have left the device with the
   * only copy. The revision check also covers a sweep after this read. */
  async withdraw(id: string, actor: MediaActor, only?: "unsent", unlessHeld = false) {
    const record = await this.owned(id, actor);
    requireMedia(
      !unlessHeld || (!["queued", "processing", "publishing", "ready"].includes(record.state) &&
        !missingPublicSource(record, record.state === "expired" || outOfTime(record, this.ports.now()))),
      "media_already_held",
      409,
    );
    requireMedia(
      only !== "unsent" ||
        record.purpose !== "private-review" ||
        !record.submissionId,
      "media_submitted",
      409,
    );
    const removed = terminal(record)
      ? record
      : await this.ports.repository.save(record, {
          state: "withdrawn",
          erasePending: true,
          removedAt: this.ports.now(),
        });
    await this.takeBack(removed);
    return this.statusOf(await this.ports.repository.get(id));
  }
  /** Trusted moderator entrypoint; HTTP adapter never accepts an actor assertion. */
  async revoke(id: string, actor: MediaActor) {
    await this.actor(actor);
    const record = await this.ports.repository.get(id);
    requireMedia(
      await this.ports.reviewAuthority(actor, record),
      "media_review_forbidden",
      403,
    );
    const removed = terminal(record)
      ? record
      : await this.ports.repository.save(record, {
          state: "revoked",
          erasePending: true,
          removedAt: this.ports.now(),
        });
    await this.takeBack(removed);
  }
  /** The saved state already keeps it from everybody here. Taking a sent video
   * out of storage and off the chain takes many seconds, so the answer does not
   * wait for that: `erasePending` lets the schedule finish it after a failure or
   * a restart. One that was never sent has only local files, which free a place
   * for the member's next upload before the answer. */
  private async takeBack(removed: MediaRecord) {
    const work = this.erase(removed);
    if (removed.videoPost && this.ports.background) this.ports.background(work);
    else await work;
  }
  erase(record: MediaRecord) {
    return eraseCommunityMedia(this, record);
  }
  dropFailedFiles() {
    return dropFailedFiles(this);
  }
  recover(after = "") {
    return recoverCommunityMedia(this, after);
  }
  statusOf(record: StoredMedia): MediaStatus & { sourceMissing?: true } {
    const expired =
      outOfTime(record, this.ports.now()) ||
      (["uploading", "receiving"].includes(record.state) &&
        this.ports.now() >= record.uploadExpiresAt);
    const atExpiry = expired || record.state === "expired";
    return {
      id: record.id,
      ...(!expired && videoPostingSteps(record, this.ports.now())),
      state: expired
        ? "expired"
        : record.state === "publishing"
          ? "processing"
          : record.state,
      purpose: record.purpose,
      error: record.returnError ?? record.error,
      // Keep the notice reason. Losing the source cannot rule out a public post.
      ...((record.filesDropped || atExpiry) && missingPublicSource(record, atExpiry)
        ? { sourceMissing: true as const } : {}),
      canRetry: retryAvailable(record) && this.ports.now() < failedFileUntil(record),
      expiresAt: record.expiresAt,
      ...(atExpiry && unpostedAtExpiry(record)
        ? { posted: false as const }
        : {}),
      ...(record.state === "ready" && this.ports.now() < record.expiresAt
        ? {
            playbackUrl: `/api/media/${record.id}/playback`,
            ready: readyFacts(record),
          }
        : {}),
    };
  }
  async status(id: string, actor: MediaActor) {
    const record = await this.owned(id, actor),
      { video, repository } = this.ports,
      { transactionHash, operation } = record.videoPost ?? {};
    // Not final while the network can still lose the post: it is sent again.
    if (record.state === "ready" && video && transactionHash && operation &&
      await postGone(repository.db, video.reads.client, operation.prepared_json))
      return this.statusOf({ ...record, state: "publishing" });
    return this.statusOf(record);
  }
  /** Opens playback. A permanent public clip and its song are proved together,
   * so the song is not proved a second time for the same bytes. */
  async openPlayback(id: string, actor: MediaActor | null) {
    if (this.reuse) return this.reusedClip(id, this.reuse);
    const record = await this.ports.repository.get(id);
    if (!record.publicationConsent || record.purpose === "private-review")
      return { record: await this.playbackRecord(id, actor) };
    const { published } = await this.publishedClip(record);
    return { record, published };
  }
  /** Fresh chain verification for a published public clip, never using a kept proof. */
  async verifyFreshPublicClip(id: string) {
    const record = await this.ports.repository.get(id);
    requireMedia(
      record.purpose === "public-feed" &&
        record.publicationConsent === VIDEO_CONSENT &&
        !!record.videoPost?.transactionHash,
      "media_unavailable",
      410,
    );
    const { published } = await this.publishedClip(record, true);
    return { record, published };
  }
  /** Local D1 and active-author recheck without a second chain read. */
  async verifyLocalPublicClip(id: string) {
    const record = await this.ports.repository.get(id);
    await this.presentable(record);
    return record;
  }
  /** What the community's own records refuse. Asked before any proof, so a
   * failing proof never hides the reason. */
  private async presentable(record: MediaRecord, activeAuthors?: ReadonlySet<string>) {
    requireMedia(
      !terminal(record) && this.ports.now() < record.expiresAt,
      "media_unavailable",
      410,
    );
    // Nobody else learns that its author is blocked.
    requireMedia(
      activeAuthors
        ? activeAuthors.has(record.accountId)
        : await this.ports.active({ accountId: record.accountId }),
      "media_unavailable",
      410,
    );
    requireMedia(
      record.state === "ready" && record.renditionKey && record.rendition,
      "media_not_ready",
      409,
    );
  }
  private async reusedClip(id: string, reuse: PublicClipReuse) {
    const record = await this.ports.repository.get(id);
    await this.presentable(record);
    const proof = await reuse.proof(record);
    requireMedia(proof?.published, "media_unavailable", 410);
    return { record, published: proof.published };
  }
  /** Everything a public clip needs from the chain, for the feed and playback. */
  async provePublicClip(
    id: string,
    page?: PublicPageLook,
  ): Promise<{ record: MediaRecord; clip: ProvedClip }> {
    const record = await this.ports.repository.get(id);
    requireMedia(record.purpose === "public-feed", "media_not_found", 404);
    if (record.publicationConsent) {
      const { song, published, block } = await this.publishedClip(record, false, page);
      return { record, clip: { ...named(song), published, block } };
    }
    await this.presentable(record);
    const song = await this.usable(record, undefined, false, page);
    requireMedia(
      (await this.visibility({ accountId: record.accountId }, song)).allowed,
      "media_unavailable",
      410,
    );
    return { record, clip: named(song) };
  }
  private async publishedClip(
    record: MediaRecord,
    fresh = false,
    page?: PublicPageLook,
  ) {
    await this.presentable(record);
    const video = this.ports.video;
    requireMedia(video, "media_publication_unavailable", 503);
    // More than one, because a post naming another song asks for it again.
    const refusals = new Set<unknown>();
    const proved: { song?: PublishedMediaSong } = {};
    try {
      const config = await (fresh && video.freshConfiguration
        ? video.freshConfiguration()
        : video.currentConfiguration());
      const pin = page?.shares(record.songKey, record.songRevision)
        ? await page.head(video.reads, config)
        : undefined;
      const { video: published, head: block } = await verifiedVideoAt(
        record,
        config,
        video.reads,
        async (_key, _revision, head) => {
          try {
            const song = await this.usable(record, head, false, page);
            requireMedia(
              (await this.visibility({ accountId: record.accountId }, song))
                .allowed,
              "media_unavailable",
              410,
            );
            proved.song = song;
            return song;
          } catch (error) {
            refusals.add(error);
            throw error;
          }
        },
        pin,
      );
      requireMedia(proved.song, "media_unavailable", 410);
      return { song: proved.song, published, block };
    } catch (error) {
      // The song is proved beside the clip. Its refusal is the answer only when
      // it was the reason, and no other cause is ever unwrapped.
      const cause = (error as Error)?.cause;
      throw refusals.has(cause) ? cause : error;
    }
  }
  async playbackRecord(id: string, actor: MediaActor | null) {
    if (this.reuse) return (await this.reusedClip(id, this.reuse)).record;
    const record = await this.ports.repository.get(id),
      song = await this.usable(record);
    requireMedia(record.state === "ready", "media_not_ready", 409);
    if (record.purpose === "private-review") {
      requireMedia(actor, "media_authentication_required", 401);
      await this.actor(actor);
      requireMedia(
        this.ports.privatePlaybackAuthority &&
          (await this.ports.privatePlaybackAuthority(actor, record)),
        "media_not_found",
        404,
      );
    } else
      requireMedia(
        (await this.visibility({ accountId: record.accountId }, song)).allowed,
        "media_unavailable",
        410,
      );
    return record;
  }
  readyForReview(id: string, binding: MediaBinding, reviewer: MediaActor) {
    return readyForMediaReview(this, id, binding, reviewer);
  }
  readyForSubmission(id: string, binding: MediaBinding, uploader: MediaActor) {
    return readyForMediaSubmission(this, id, binding, uploader);
  }
  async ownerVideos(
    actor: MediaActor,
    limit = 20,
    cursor?: string,
  ): Promise<OwnerVideoPage> {
    await this.actor(actor);
    const position = mediaPosition(limit, cursor);
    requireMedia(
      cursor !== "" && (!position || position.readyAt >= 0),
      "invalid_media_cursor",
    );
    const rows = await this.ports.repository.ownerVideos(
      actor.accountId,
      limit,
      position,
    );
    const titles = new Map<string, string | null>();
    const items: OwnerVideoPage["items"] = [];
    for (const row of rows) {
      const state = this.statusOf(row).state;
      if (state === "expired") continue;
      // A removed or changed song must never block managing its recording.
      const key = JSON.stringify([
        row.songKey,
        row.songRevision,
        row.audioSha256,
      ]);
      if (!titles.has(key)) {
        const title = await this.song(row).then(
          (song) => song.title,
          () => null,
        );
        titles.set(key, title);
      }
      items.push({
        id: row.id,
        title: titles.get(key) ?? null,
        state,
        createdAt: row.createdAt,
        readyAt: row.readyAt ?? null,
        durationMs: row.rendition?.durationMs ?? null,
        ...(row.state === "publishing" && row.waitingSince !== undefined
          ? { waiting: true as const }
          : {}),
      });
    }
    const last = rows.at(-1);
    return {
      version: MEDIA_VERSION,
      items,
      cursor:
        rows.length === limit && last
          ? btoa(JSON.stringify({ readyAt: last.readyAt ?? 0, id: last.id }))
          : null,
    };
  }
  /** A public video as the feed lists it, or nothing when it may not be. */
  private async listed(
    record: MediaRecord,
    activeAuthors?: ReadonlySet<string>,
    page?: PublicPageLook,
  ) {
    if (this.reuse) {
      await this.presentable(record, activeAuthors);
      const proof = await this.reuse.proof(record);
      return proof && feedItem(record, proof);
    }
    let song: PublishedMediaSong | undefined;
    if (record.publicationConsent) {
      const video = this.ports.video;
      if (!video) return;
      const config = await video.currentConfiguration();
      const pin = page?.shares(record.songKey, record.songRevision)
        ? await page.head(video.reads, config)
        : undefined;
      await verifiedVideo(
        record,
        config,
        video.reads,
        async (_key, _revision, head) => {
          song = await this.usable(record, head, false, page);
          return song;
        },
        pin,
      );
    } else {
      song = await this.usable(record, undefined, false, page);
    }
    if (!song || !(await this.visibility({ accountId: record.accountId }, song)).allowed) return;
    return feedItem(record, song);
  }
  /** The one video that a shared link names, under the feed's own rules. Unlike
   * there, a check that could not be made is an error, not a missing video. */
  async linkedVideo(id: string): Promise<MediaFeedPage> {
    const record = await this.ports.repository.get(id);
    requireMedia(record.purpose === "public-feed", "media_not_found", 404);
    requireMedia(record.state === "ready", "media_unavailable", 410);
    const item = await this.listed(record);
    return { version: MEDIA_VERSION, items: item ? [item] : [], cursor: null };
  }
  async feed(limit = 20, cursor?: string, author?: string): Promise<MediaFeedPage> {
    const position = mediaPosition(limit, cursor);
    requireMedia(author === undefined || /^0x[0-9a-f]{64}$/.test(author), "invalid_media_author");
    const rows = await (author
        ? this.ports.repository.authorFeed(author, limit, position)
        : this.ports.repository.feed(limit, position)),
      activeAuthors = await this.reuse?.activeAuthors?.(rows.map((row) => row.accountId)),
      page = this.reuse ? undefined : createPublicPageLook(rows);
    const items = await atMost(CLIPS_AT_A_TIME, rows, (record) =>
      // Fail closed on unavailable publication authority.
      this.listed(record, activeAuthors, page).catch(() => undefined),
    );
    const last = rows.at(-1);
    return {
      version: MEDIA_VERSION,
      items: items.filter((item) => item !== undefined),
      cursor:
        rows.length === limit && last
          ? btoa(JSON.stringify({ readyAt: last.readyAt, id: last.id }))
          : null,
    };
  }
}

/** What a clip says of its song. */
const named = ({
  title,
  artist,
  publication,
}: Pick<PublishedMediaSong, "title" | "artist" | "publication">) => ({
  title,
  ...(artist ? { artist } : {}),
  ...(publication?.postId ? { songPostId: publication.postId } : {}),
});
const feedItem = (
  record: MediaRecord,
  song: Pick<ProvedClip, "title" | "artist" | "songPostId"> & {
    readonly publication?: { readonly postId: string };
  },
): MediaFeedPage["items"][number] => {
  const songPostId =
    record.publicSong?.postId ?? song.songPostId ?? song.publication?.postId;
  return {
    id: record.id,
    ...(record.videoPost?.transactionHash
      ? { postId: record.videoPost.postId, authorId: record.videoPost.authorId }
      : {}),
    ...(songPostId ? { songPostId } : {}),
    songKey: record.songKey,
    songRevision: record.songRevision,
    title: song.title,
    ...(song.artist ? { artist: song.artist } : {}),
    readyAt: record.readyAt!,
    durationMs: record.rendition!.durationMs,
    playbackUrl: `/api/media/${record.id}/playback`,
  };
};

function mediaPosition(limit: number, cursor?: string) {
  requireMedia(
    Number.isSafeInteger(limit) && limit >= 1 && limit <= 50,
    "invalid_media_limit",
  );
  let position: { readyAt: number; id: string } | undefined;
  if (cursor) {
    requireMedia(cursor.length < 256, "invalid_media_cursor");
    try {
      position = JSON.parse(atob(cursor));
    } catch {
      requireMedia(false, "invalid_media_cursor");
    }
    requireMedia(
      position &&
        Number.isSafeInteger(position.readyAt) &&
        typeof position.id === "string",
      "invalid_media_cursor",
    );
    mediaText(position.id, 80);
  }
  return position;
}
