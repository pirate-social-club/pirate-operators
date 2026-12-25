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
  video?: {
    /** Local publishing inputs. Existing public reads need no signing authority. */
    publishingAvailable?(): boolean;
    /** Verified Directory view. Reading never requires the signing key. */
    currentConfiguration(): Promise<
      import("../packages/community/config-manifest.ts").CommunityConfig
    >;
    /** Fresh chain read of the Directory view, never a kept configuration. */
    freshConfiguration?(): Promise<
      import("../packages/community/config-manifest.ts").CommunityConfig
    >;
    posting(): import("../packages/community/publication-posting.ts").PostingPorts;
    reads: import("./community-public.ts").PublicReadPorts;
    pin(request: Request): Promise<Response>;
  };
  repository: MediaRepository;
  bucket: R2Bucket;
  now(): number;
  active(actor: MediaActor): Promise<boolean>;
  song(
    key: string,
    revision: number,
    head?: import("../packages/community-media/video-post.ts").VideoHead,
    knownDuration?: {
      readonly postId: string;
      readonly manifestSha256: string;
      readonly audioSha256: string;
      readonly durationSamples: number;
    },
  ): Promise<PublishedMediaSong>;
  /** Optional PostId-indexed song facts for normal-entry video composer preflight. */
  songByPostId?(postId: string): Promise<CanonicalVideoSongFacts>;
  /** Ordinary public-video authority for a signed-in community account (no join
   * gate). Durable posts additionally honor the verified song terms.
   * Opt-in and Pass gate Dance release. */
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
  /** Bytes the disk can still take; nothing where that is not known. */
  room?(): Promise<number | undefined>;
  /** Free upload room read from the host, or undefined if the host did not
   * answer. Used for trimming so an unread disk never deletes a file. */
  diskRoom?(): Promise<number | undefined>;
  /** Upper bound on cached published media bytes; defaults to PUBLISHED_MEDIA_CACHE_BYTES. */
  cacheLimitBytes?: number;
  /** Daily remote fetch-back allowance in bytes; defaults to DAILY_FETCH_BACK_BYTES. */
  dailyFetchBackBytes?: number;
  /** Daily public-gateway probe allowance for cache trimming; defaults to DAILY_TRIM_PROBE_BYTES. */
  dailyTrimProbeBytes?: number;
  /** Optional monotonic clock/timer for bounded deterministic cache-trim tests. */
  trimClock?: {
    readonly now: () => number;
    readonly after: (ms: number, onEnd: () => void) => () => void;
  };
  /** Optional random offset picker `[0, maxStart]` for deterministic range-probe tests. */
  randomOffset?: (maxStart: number) => number;
  /** The account of the community's owner, once there is one. */
  owner?(): Promise<string | undefined>;
  /** Frozen by community/Dance admission, never selected by the browser. */
  privateReviewPolicy?: MediaDurationPolicy;
  /** Invoked when a public-feed record with danceIntent === "new_choreography" becomes ready. */
  onRoutineReady?(media: MediaRecord): Promise<void>;
  enqueue(id: string, delaySeconds?: number): Promise<void>;
  /** Keeps work alive after the answer. Without it the answer waits. */
  background?(work: Promise<unknown>): void;
  /** Waits between looks for the receipt of a post just sent. */
  receiptPause?: import("./posting-receipt.ts").ReceiptPause;
  /** Per-step timing; defaults to one JSON line on console.info. */
  postTiming?: import("./post-timing.ts").PostTimingSink;
}
