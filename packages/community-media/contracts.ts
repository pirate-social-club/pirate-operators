/** Community media v1. All times are integer Unix milliseconds. */
export const MEDIA_VERSION = "pirate.community-media/1" as const;
export type MediaPurpose = "public-feed" | "private-review";
export type MediaDanceIntent = "none" | "new_choreography";
export type MediaState =
  | "uploading"
  | "receiving"
  | "queued"
  | "processing"
  | "publishing"
  | "ready"
  | "failed"
  | "withdrawn"
  | "revoked"
  | "expired";
export interface MediaActor {
  accountId: string;
}
interface SongPublication {
  postId: string;
  manifestSha256: string;
}
export interface PublishedMediaSong {
  communityId: string;
  songKey: string;
  songRevision: number;
  audioSha256: string;
  /** Server-probed canonical sample count at 48 kHz. */
  durationSamples: number;
  title: string;
  artist?: string;
  /** Server-owned locator from the verified Posts reader. */
  publication?: SongPublication;
  /** Catalog derivative-use permission; false blocks derivative video posts. */
  allowsDerivatives?: boolean;
  /** The operator withdrew the song from this site. */
  withdrawn?: true;
}
export interface CanonicalVideoSongFacts extends PublishedMediaSong {
  version: "pirate.community-video-song-facts/1";
  postId: string;
  postRevision: number;
  audioRevision: number;
}
export interface MediaIntervalPreflightInput {
  clip_start_samples: number;
  clip_duration_samples: number;
}
export type MediaIntervalPreflightResult = {
  readonly state: "ready";
  readonly song_post_id: string;
  readonly audio_revision: number;
  readonly canonical_duration_samples: number;
  readonly interval_policy: {
    readonly min_clip_duration_samples: number;
    readonly max_clip_duration_samples: number;
    readonly policy_revision: 1;
    readonly sample_rate_hz: 48000;
  };
  readonly interval:
    | null
    | { readonly accepted: true }
    | {
        readonly accepted: false;
        readonly reason:
          | "invalid_interval"
          | "interval_too_short"
          | "interval_too_long"
          | "canonical_song_interval_uncovered";
      };
};
export interface MediaBinding {
  communityId: string;
  accountId: string;
  songKey: string;
  songRevision: number;
  audioSha256: string;
  recordingSha256: string;
  startSample: number;
  durationSamples: number;
  mediaPolicyVersion: string;
  danceIntent?: MediaDanceIntent;
}
export interface MediaDurationPolicy {
  version: string;
  minSamples: number;
  maxSamples: number;
}
export const VIDEO_CONSENT = "pirate.public-video/1" as const;
export interface MediaIntent {
  publicationConsent?: typeof VIDEO_CONSENT;
  requestId: string;
  songKey: string;
  songRevision: number;
  recordingSha256: string;
  bytes: number;
  startSample: number;
  durationSamples: number;
  purpose: MediaPurpose;
  publicConsent: boolean;
  danceIntent?: MediaDanceIntent;
}
export interface RenditionFacts {
  sha256: string;
  bytes: number;
  durationMs: number;
  width: number;
  height: number;
  videoCodec: "h264";
  audioCodec: "aac";
}
/** Only the immutable fields of a prepared posting operation are retained.
 * These are private storage fields and never part of status or ready facts. */
export interface VideoOperation {
  operation_id: string;
  job_id: string;
  request_json: string;
  request_hash: string;
  prepared_json: string;
}
export interface VideoJournal {
  postId: `0x${string}`;
  authorId: `0x${string}`;
  configurationRevision: number;
  video: import("../community/ipfs.ts").PinIntent;
  manifest: import("../community/ipfs.ts").PinIntent;
  operation?: VideoOperation;
  /** The signature before it, which lost its nonce and was never sent. */
  unsentCreate?: VideoOperation;
  transactionHash?: `0x${string}`;
  hide?: VideoOperation;
  /** Superseded private operations retained for fee and dispatch recovery. */
  hideHistory?: {
    operation: VideoOperation;
    /** `publisher_changed`: the earlier publisher's key may still have sent it,
     * so its fee stays held. */
    reason: "unsent" | "reverted" | "publisher_changed";
  }[];
  removed?: boolean;
  kept?: "community_return";
  /** The chain already had the removal, and this journal did not know it. */
  hiddenBefore?: true;
  /** Set by an earlier release on a hide it could not finish. Dropped when
   * the hide is signed again. */
  hideOutdated?: true;
  routinePending?: boolean;
}

export interface MediaRecord extends MediaBinding {
  version: typeof MEDIA_VERSION;
  id: string;
  requestId: string;
  revision: number;
  state: MediaState;
  purpose: MediaPurpose;
  publicConsent: boolean;
  publicationConsent?: typeof VIDEO_CONSENT;
  videoPost?: VideoJournal;
  /** Copied public performances may link to the routine, never the private take. */
  performance?: { referenceId: string | null };
  /** Canonical public song locator. Kept in D1, outside intent and ready facts. */
  publicSong?: SongPublication & { durationSamples: number };
  /** For the author's failure notice, without looking the song up again. */
  songTitle?: string;
  sourceBytes: number;
  createdAt: number;
  uploadExpiresAt: number;
  expiresAt: number;
  attempts: number;
  /** Tries given back because the host stopped in the middle of them. */
  interruptions?: number;
  claim?: string;
  /** Expired worker whose uncommitted output still needs to be removed. */
  interruptedClaim?: string;
  leaseUntil?: number;
  sourceKey?: string;
  renditionKey?: string;
  /** Once the converted copy of a posted video is deleted here. The key stays. */
  renditionTrimmed?: boolean;
  /** The latest failure, independent of when the upload arrived. */
  failedAt?: number;
  /** A failed one whose files are going or gone, so it cannot be tried again. */
  filesDropped?: boolean;
  rendition?: RenditionFacts;
  sealedAt?: number;
  convertingStartedAt?: number;
  savingStartedAt?: number;
  publishingStartedAt?: number;
  readyAt?: number;
  /** Its place among those that wait, on a day with too many new videos. One
   * that was refused at its turn gets a later time, before which it rests. */
  waitingSince?: number;
  /** How often it was refused at its turn. Each time it rests longer. */
  missedTurns?: number;
  /** When it took one of the day's places in the owner's storage. Given back if
   * nothing was sent there. */
  storedAt?: number;
  /** Quick looks already requested for the sent public post. */
  receiptWakes?: number;
  /** Quick looks already requested for pins that were not confirmed yet. */
  pinWakes?: number;
  error?: string;
  erasePending?: boolean;
  /** When a person took it down. From then on nobody gets it here. */
  removedAt?: number;
  /** Set once the removal of its public post has used up its quick attempts.
   * `until` is when the next one may be signed, absent while one is out. */
  removalRest?: { times: number; until?: number };
  submissionId?: string;
  submissionBindingCommitment?: string;
  trustedSubmittedAtMs?: number;
  reviewDeadlineMs?: number;
  showPubliclyIfPassed?: boolean;
}
export interface ReadyMedia extends MediaBinding {
  version: typeof MEDIA_VERSION;
  id: string;
  revision: number;
  purpose: MediaPurpose;
  rendition: Readonly<RenditionFacts>;
  sealedAt?: number;
  readyAt: number;
  expiresAt: number;
  submissionId?: string;
  trustedSubmittedAtMs?: number;
  reviewDeadlineMs?: number;
  showPubliclyIfPassed?: boolean;
}
/** Not a bearer capability. Fences the D1 pending intent only, never final chain ordering. */
export interface MediaReviewWitness {
  id: string;
  communityId: string;
  accountId: string;
  revision: number;
  recordingSha256: string;
  expiresAt: number;
}
export type MediaSubmissionWitness = MediaReviewWitness;
export interface MediaSubmissionReceipt {
  submissionId: string;
  communityId: string;
  accountId: string;
  mediaId: string;
  bindingCommitment: string;
  trustedSubmittedAtMs: number;
  reviewDeadlineMs: number;
  mediaRevision: number;
}
export interface MediaCapability {
  allowed: boolean;
  reason: string;
}
export const PUBLIC_POSTING_UNDECIDED: MediaCapability = Object.freeze({
  allowed: false,
  reason: "owner_decision_pending",
});
export interface MediaQuota {
  /** Unfinished videos, of one member and of the community. */
  perAccount: number;
  perCommunity: number;
  /** Videos one member may post in 24 hours. */
  perAccountDaily?: number;
  /** Dances one member may send to be judged in 24 hours. */
  perAccountDailyDances?: number;
  /** Videos this community sends to its owner's storage in 24 hours. */
  perCommunityDaily?: number;
  bytesPerCommunity: number;
  /** What the disk can still take. Known, it replaces bytesPerCommunity. */
  room?: number;
  /** The owner's account. Only it may use the last places, posts and room. */
  owner?: string;
  /** Members can prove here that they are a person. Then a part of the day's
   * places is only for those who have. */
  proofs?: boolean;
}
export interface MediaStatus {
  steps?: import("../../apps/web/src/api-contract.ts").PostingStep[];
  observedAt?: number;
  id: string;
  state: MediaState;
  purpose: MediaPurpose;
  error?: string;
  canRetry: boolean;
  expiresAt: number;
  /** Set on an expired video that certainly was not posted and never will be: its
   * recording did not arrive, or the community's settings changed first. */
  posted?: false;
  playbackUrl?: string;
  ready?: ReadyMedia;
}
export interface MediaFeedItem {
  postId?: string;
  /** The song post id behind `songKey`, when known. */
  songPostId?: string;
  /** The public author id, as a song's manifest carries it. */
  authorId?: string;
  id: string;
  songKey: string;
  songRevision: number;
  title: string;
  /** Who the song is by, when its community says so. */
  artist?: string;
  readyAt: number;
  playbackUrl: string;
  durationMs: number;
}
export interface OwnerVideoPage {
  version: typeof MEDIA_VERSION;
  items: Array<{
    id: string;
    title: string | null;
    state: MediaState;
    createdAt: number;
    readyAt: number | null;
    durationMs: number | null;
    /** Its turn has not come yet, on a day with too many new videos. */
    waiting?: true;
  }>;
  cursor: string | null;
}
export interface MediaFeedPage {
  version: typeof MEDIA_VERSION;
  items: MediaFeedItem[];
  cursor: string | null;
}
export interface MediaProcessor {
  /** Must verify canonical song audio digest and probe source/output bytes. */
  render(
    source: Uint8Array,
    media: MediaRecord,
    song: PublishedMediaSong,
  ): Promise<{
    bytes: Uint8Array;
    facts: RenditionFacts;
  }>;
}
