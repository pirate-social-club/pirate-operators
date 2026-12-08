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
  /** Ordinary public-video authority for a member on a song whose public-video
   * setting is Yes. A song whose setting is No is refused before this port is
   * consulted. There is no per-member grant: the installed Dance runtime admits
   * every active member here and leaves opt-in and Pass to the release path. */
  publicPosting(
    actor: MediaActor,
    song: PublishedMediaSong,
  ): Promise<MediaCapability>;
  /** True only for the current community owner. It lets that owner publish the
   * designated Dance reference (a public new-choreography video) even when the
   * song's public-video setting is No, and nothing else. */
  designatedReferenceOwner?(actor: MediaActor): Promise<boolean>;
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
