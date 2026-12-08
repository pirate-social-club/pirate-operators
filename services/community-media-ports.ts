import type {
  CanonicalVideoSongFacts,
  MediaActor,
  MediaCapability,
  MediaDurationPolicy,
  MediaIntent,
  MediaProcessor,
  MediaQuota,
  MediaRecord,
  PublishedMediaSong,
} from "../packages/community-media/contracts.ts";
import type {
  MediaRepository,
  MediaReservationFence,
} from "../packages/community-media/repository.ts";

export interface CommunityMediaPorts {
  repository: MediaRepository;
  bucket: R2Bucket;
  now(): number;
  active(actor: MediaActor): Promise<boolean>;
  song(key: string, revision: number): Promise<PublishedMediaSong>;
  /** Optional PostId-indexed song facts for normal-entry video composer preflight. */
  songByPostId?(postId: string): Promise<CanonicalVideoSongFacts>;
  /** Ordinary public-video authority for a signed-in community account (no join
   * gate). There is no per-member grant and no song-level veto: every song is
   * available for member videos. Opt-in and Pass gate Dance release. */
  publicPosting(
    actor: MediaActor,
    song: PublishedMediaSong,
  ): Promise<MediaCapability>;
  reviewAuthority(actor: MediaActor, media: MediaRecord): Promise<boolean>;
  /** The mounted private flow requires a current, exact capture admission witness. */
  privateReservation?(
    actor: MediaActor,
    intent: MediaIntent,
    song: PublishedMediaSong,
  ): Promise<MediaReservationFence>;
  /** All private byte reads, including an uploader's. Never infer from ownership. */
  privatePlaybackAuthority?(
    actor: MediaActor,
    media: MediaRecord,
  ): Promise<boolean>;
  processor?: MediaProcessor;
  quota?: MediaQuota;
  /** Frozen by community/Dance admission, never selected by the browser. */
  privateReviewPolicy?: MediaDurationPolicy;
  /** Invoked when a public-feed record with danceIntent === "new_choreography" becomes ready. */
  onRoutineReady?(media: MediaRecord): Promise<void>;
  enqueue(id: string): Promise<void>;
}
