/** Community live broadcast setup contract. Times are integer Unix milliseconds. */
export const LIVE_VERSION = "pirate.community-live/1" as const;
export type LiveFundingPhase = "waiting" | "confirming" | "preparing" | "ready";
export interface LiveSetupView {
  readonly schema: typeof LIVE_VERSION;
  readonly id: string;
  readonly communityId: string;
  readonly accountId: string;
  readonly title: string;
  readonly phase: LiveFundingPhase;
  readonly confirmations: number;
  readonly requiredConfirmations: number;
  readonly amountDisplay: string;
  readonly network: "Gnosis";
  readonly paymentAddress: string;
  readonly fundedUntilMs?: number;
  readonly replayHours: 72;
  readonly fundingMode: "local-fixture";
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
  "state" | "startedAtMs" | "endedAtMs" | "replayUntilMs" | "playlistPath"
>;
export interface LiveGoLiveResponse {
  readonly setup: LiveSetupView;
  readonly broadcast: LiveBroadcastView;
}
export interface LiveBroadcastReadResponse {
  readonly broadcast: LiveBroadcastView;
}
