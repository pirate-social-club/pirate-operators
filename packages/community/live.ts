/** Community live broadcast setup contract. Times are integer Unix milliseconds. */
export const LIVE_VERSION = "pirate.community-live/1" as const;
/** What the host's page records, in bits per second. */
export const LIVE_VIDEO_BITRATE = 1_100_000;
export const LIVE_AUDIO_BITRATE = 96_000;
/** Bytes that one hour of Live writes: the recording, and a quarter more for
 * the playlist, which is stored anew with each segment. */
export const LIVE_ROOM = (LIVE_VIDEO_BITRATE + LIVE_AUDIO_BITRATE) / 8 * 3600 * 1.25;
/** A Live that is already paid starts with room for a quarter of an hour, so
 * that a song uploaded since the payment does not hold it up. */
export const LIVE_START_ROOM = LIVE_ROOM / 4;
/** The payer's wallet is not opened any more when a price ends this soon. */
export const LIVE_LAST_MOMENT_MS = 30_000;
/** Minimum host session time left to set up or start a Live: covers the ~16 h
 * theoretical capacity of a depth-21 Swarm stamp at this bitrate plus 8 h margin. */
export const LIVE_MIN_SESSION_MS = 24 * 60 * 60 * 1000;
/** A host's setup identifies a stream. Payment and start authorization
 * are checked separately on installations with paid storage. */
export interface LiveSetupView {
  readonly schema: typeof LIVE_VERSION;
  readonly id: string;
  readonly communityId: string;
  readonly accountId: string;
  readonly title: string;
  readonly replayHours: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
export interface LiveSetupCreateRequest {
  readonly requestId: string;
  readonly title: string;
}
export interface LiveSetupCreateResponse {
  readonly setup: LiveSetupView;
}
export interface LiveSetupReadResponse {
  readonly setup: LiveSetupView;
}

export interface LivePublicationView {
  readonly mode: "local-service" | "swarm";
  readonly playback: "service" | "direct-gateway";
  readonly pendingFiles: number;
  readonly activeUploads: number;
  readonly pendingPlaylistUpdates: number;
  readonly confirmedFiles: number;
  readonly confirmedPlaylistUpdates: number;
  readonly confirmedBytes: number;
  readonly failedFiles: number;
  readonly feedOwner?: string;
  readonly feedTopic?: string;
  readonly finalSequence?: number;
  readonly finalFeedIndex?: string;
  readonly finalPayloadSha256?: string;
  readonly finalConfirmedAtMs?: number;
  readonly lastError?: string;
}

export const LIVE_BROADCAST_VERSION = "pirate.community-live-broadcast/1" as const;
export type LiveBroadcastState = "live" | "ended";
export interface ActiveLiveHost {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly interrupted: boolean;
}
export interface LiveBroadcastView {
  readonly schema: typeof LIVE_BROADCAST_VERSION;
  readonly id: string;
  readonly setupId: string;
  readonly communityId: string;
  readonly accountId: string;
  readonly postId: string;
  readonly slug: string;
  readonly postPath: string;
  readonly title: string;
  readonly state: LiveBroadcastState;
  readonly interrupted?: boolean;
  readonly endReason?: "grace_expired";
  readonly replayPending?: boolean;
  readonly chatPaused?: true;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
  readonly replayUntilMs: number;
  readonly playlistPath: "live.m3u8";
  /** Transport selected when this broadcast was created. Absence in pre-Swarm
   * records is the original local service-object mode. */
  readonly mediaTransport?: "local-service" | "swarm";
  readonly publication?: LivePublicationView;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
export type PublicLiveBroadcastView = Pick<LiveBroadcastView,
  "schema" | "communityId" | "postId" | "slug" | "postPath" | "title" |
  "state" | "interrupted" | "replayPending" | "endReason" | "startedAtMs" | "endedAtMs" | "replayUntilMs" | "playlistPath"
> & {
  /** Milliseconds left before an ended replay expires, measured on the server. */
  readonly replayRemainingMs?: number;
  readonly reportUrl?: string;
  /** Who is live. One from before hosts were recorded names nobody. */
  readonly authorId?: string;
  /** The host turned the microphone off, so the silence is meant. */
  readonly micOff?: true;
  /** The owner paused chat for this running Live. */
  readonly chatPaused?: true;
};
export interface LiveGoLiveResponse {
  readonly setup: LiveSetupView;
  readonly broadcast: LiveBroadcastView;
}
export interface LiveBroadcastReadResponse {
  readonly broadcast: LiveBroadcastView;
}
