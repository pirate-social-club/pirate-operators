/** Client bootstrap is separate from the directory's canonical contract manifest. */
export interface CommunityClientConfig {
  readonly schema: "pirate.community-client-config/1";
  readonly communityId: string;
  readonly canonicalOrigin: string;
  readonly apiBase: "/api";
  readonly protocolVersions: readonly number[];
  readonly defaultLanguage: string;
  readonly supportedLanguages: readonly string[];
  readonly mirrors: readonly string[];
  /** The community posts videos, so Home is their feed. */
  readonly publicVideo?: true;
  readonly signature?: never;
  readonly fixture?: true;
}
/** One thing a member can open. `at` is when it happened, in Unix milliseconds. */
/** The parts of the site's work in the background. */
export type MaintenanceJob =
  | "authority" | "drawing" | "lost_posts" | "song_manifests" | "media" | "media_space" | "ens_page" | "backup_copy" | "posts" | "live_posts" | "live_storage" | "replay_cleanup"
  | "upload_cleanup" | "sign_in_cleanup" | "practice_cleanup" | "study_history" | "study" | "karaoke" | "rewards";
export type CommunityNotification = Readonly<{ id: string; at: number }> &
  (
    | Readonly<{ kind: "claim_ready"; amountAtomic: string; tokenDecimals: number }>
    | Readonly<{ kind: "dance_reviewed"; verdict: "pass" | "not_passed" }>
    /** `reason` is the host's own code, when it gave one. */
    | Readonly<{ kind: "video_failed"; reason?: string }>
    | Readonly<{ kind: "site_job_failing"; job: MaintenanceJob; reason?: string }>
    /** Only for the operator: gone here, not yet from storage or the chain. */
    | Readonly<{ kind: "removal_unfinished" }>
    /** Only for the operator. A dance that nobody judges by `firstEndsAt` expires.
     * `id` is a time in ms: only a later one than was shown is new. */
    | Readonly<{ kind: "dances_waiting"; count: number; firstEndsAt: number }>
    /** Only for the operator: songs or videos wait because the posting account needs ETH. */
    | Readonly<{ kind: "posting_funds_low" }>
    /** Only for the operator: the speech service was refused lately. */
    | Readonly<{ kind: "speech_refused" }>
  );
/** GET /api/notifications: the signed-in member's own list, newest first. */
export interface CommunityNotifications {
  readonly schema: "pirate.community-notifications/1";
  readonly communityId: string;
  readonly items: readonly CommunityNotification[];
}
export interface CreatorConnectionView {
  connectionId: string;
  state: string | null;
  requestId: string | null;
  expiresAt: number;
}
export interface CommunitySessionView {
  authenticated: true;
  /** Present when the server verified full community configuration for this
   * session; omitted on slow-chain/degraded or older servers so sign-in falls
   * back to a full refresh. */
  communityId?: string;
  authorId: string;
  mossAddress: string;
  csrf: string;
  /** Session expiry time in Unix milliseconds. */
  expiresAt?: number;
  /** Preserved for the deferred creator connection; the launch client ignores it. */
  creator: { evmAddress: string; verifiedAt: number } | null;
  /** Preserved for the deferred creator connection; the launch client ignores it. */
  pendingConnection: CreatorConnectionView | null;
  /** Whether this account's sign-in authorizes public Study and Karaoke results. */
  publicResults: "on" | "pending" | "off" | "unavailable";
  /** Whether this account sees release controls. Display only: the release
   * API enforces the owner authorization on every write. */
  publisher: boolean;
  /** Whether this account is the community's designated live host. Display
   * only: the Live API refuses every other account. */
  liveHost?: boolean;
  /** Only the designated host needs the paid setup controls. */
  livePaid?: true;
  /** Whether this account is the community controller. Display only: every
   * operator route reads the controller again. */
  operator?: true;
  /** Whether this account pays the prizes, which need not be the controller.
   * Display only: every /api/operator/rewards route checks the wallet again. */
  rewardsOperator?: true;
  /** Whether the owner has restricted this account. Display only. */
  blocked?: true;
  /** Whether this account is the community controller on a community with
   * private-v2 Dance configured. Display only: POST /api/dance/songs/:postId/switch
   * enforces controller authority and runtime policy on every write. */
  danceBootstrap?: boolean;
}
export interface CommunityDanceMediaCapability {
  version: "pirate.community-media/1";
  purpose: "private-review";
  policyVersion: "pirate.dance-private/1";
  maximumBytes: number;
}
export interface CommunityDanceCapabilityV1 {
  version: "pirate.dance-capability/1";
  communityId: string;
  media: CommunityDanceMediaCapability;
  captureProfile?: never;
}
export interface CommunityDanceCapabilityV2 {
  version: "pirate.dance-capability/2";
  communityId: string;
  captureProfile: "private-v2";
  media: CommunityDanceMediaCapability;
}
export type CommunityDanceCapability =
  | CommunityDanceCapabilityV1
  | CommunityDanceCapabilityV2;
export interface CommunityCapabilities {
  /** Explicit false disables membership and naming in the first-song profile.
   * Absence retains the historical membership behavior. */
  membership?: boolean;
  /** True when the community runtime has an admitted public-video posting policy. */
  publicVideo?: boolean;
  /** An installed feed may be readable while the publication service is detached. */
  publicVideoPublishing?: boolean;
  /** Present only when an admitted Dance runtime and its host context verify. */
  dance?: CommunityDanceCapability;
  /** Songs that do not offer Dance. Every other published song does. */
  danceSongs?: {
    /** Switched off by the community controller. */
    off: string[];
    /** The song's audio cannot be used for Dance. */
    unsupported: string[];
  };
  /** Songs that Karaoke can never be made for. One not timed yet is not here. */
  songsWithoutKaraoke?: string[];
  rewards?: boolean;
  /** The community has chosen Rewards, so the wallet opens its rewards page, also
   * while they do not work and `rewards` is missing. Every reward action is still
   * checked by the server. */
  rewardsPage?: true;
  /** Present only when the community coin is live and active on the site. */
  coin?: CommunityCoinCapability;
  study?: boolean;
  /** Explicit private practice; login supplies no public publication grant. */
  studyRuntime?: "private-v5";
  learningServiceMode?: "internal";
  /**
   * The learning documents of the community's version (3 or 4), linked from
   * normal site navigation. A V4 sign-in accepts them, so the sign-in screen
   * also links them in a V4 community.
   */
  learningPolicy?: { version: 3 | 4; termsUrl: string; privacyUrl: string };
  schema: "pirate.community-capabilities/1";
  signIn: boolean;
  /** Preserved for the deferred creator connection; false under owner publishing. */
  creatorConnection: boolean;
  upload: boolean;
  publication: boolean;
  policyVersion: string;
  /** Posting and prizes are off only until the chain confirms again. */
  waiting?: true;
}
export interface CommunityCoinCapability {
  readonly name: string;
  readonly symbol: string;
  readonly pictureHash: string;
  readonly dailyMin: number;
  readonly dailyMax: number;
  readonly streakEnabled: boolean;
}
export type CoinActivityKind = "study" | "karaoke" | "dance";
export interface CoinCompletionResult {
  readonly day: number;
  readonly first: boolean;
  readonly coins: number;
  readonly bonus: number;
  readonly total: number;
  readonly streak: number;
  readonly tomorrow: number;
  readonly nextBonus: Readonly<{ day: number; coins: number }> | null;
  readonly empty: boolean;
  readonly week: readonly boolean[];
  readonly coin: Readonly<{
    name: string;
    symbol: string;
    pictureHash: string;
  }>;
}
export type CoinCompletionStatusResponse =
  | Readonly<{ status: "none" }>
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "confirmed"; result: CoinCompletionResult }>;
export interface CoinWalletHistoryEntry {
  readonly day: number;
  readonly activity: CoinActivityKind;
  readonly coins: number;
  readonly bonus: number;
  readonly ago: number;
}
export interface CoinWalletLiveSummary {
  readonly address: string;
  readonly rewards: string;
  readonly communityId?: string;
  readonly oneAtATime?: string;
  readonly pool?: string | null;
  readonly name: string;
  readonly symbol: string;
  readonly pictureHash: string;
  readonly launchedAt: number;
  readonly perDay: number;
  readonly streakEnabled: boolean;
  readonly dailyMin: number;
  readonly dailyMax: number;
  readonly leastSwap: number;
  readonly paused: boolean | null;
  readonly deliveryPaused: boolean;
}
export type CoinWalletResponse =
  | Readonly<{ live: false }>
  | Readonly<{
      live: true;
      network: "test" | "main";
      chainId: number;
      coin: CoinWalletLiveSummary;
      wallet: string;
      checkedWallet: string | null;
      scanned: boolean;
      hasEarned: boolean;
      streak: Readonly<{
        days: number;
        doneToday: boolean;
        nextBonus: Readonly<{ day: number; coins: number }> | null;
        week: readonly boolean[];
      }>;
      history: readonly CoinWalletHistoryEntry[];
      coins: number | null;
      coinWorthUsd: number | null;
      usdm: string | null;
      eth: string | null;
      ethWorthUsd: number | null;
      ready: Readonly<{
        coins: number;
        moreTomorrow: boolean;
        reason: "ok" | "daily_cap" | "empty" | "paused";
      }> | null;
    }>;
export interface CoinTransferEntry {
  readonly txHash: string;
  readonly blockNumber: string;
  readonly to: string;
  readonly coins: number;
}
export interface CoinTransfersResponse {
  readonly transfers: readonly CoinTransferEntry[];
}
export interface PublicSongView {
  /** Public fields used by this client. The server validates the complete
   * canonical post manifest before exposing this projection. */
  manifest: {
    schema:
      | "pirate.community-post/1"
      | "pirate.community-post/2"
      | "pirate.community-post/3"
      | "pirate.community-post/4";
    postId: string;
    authorId: string;
    title: string;
    language: string;
    rating: "general" | "adult";
    /** Seconds since 1970, from the published manifest. */
    publishedAt?: number;
    declarationSource?: "operator_declared";
    automatedContent?: "deferred";
  };
  audioUrl: string;
  /** Present when the community keeps a cover for this song. */
  artworkUrl?: string;
  /** Who it is by, when its community says so. Not in the signed manifest. */
  artist?: string;
  postUrl: string;
  transactionHash: string;
  lyricsText?: string;
  /** What names this song in Study and Dance, from its published manifest.
   * `lyricRevision` is there when Study can open it; `study: false` when its
   * lyrics have fewer than four Study lines. */
  practice?: {
    readonly chainId: number;
    readonly postsContract: string;
    readonly lyricRevision?: number;
    readonly study?: false;
  };
}
export interface PublicLivePostView {
  readonly schema: "pirate.community-live-post/1";
  readonly postId: string;
  readonly slug: string;
  readonly title: string;
  readonly authorId?: string;
  readonly state: "live" | "ended";
  readonly postUrl: string;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
  readonly replayUntilMs: number;
  /** Set while nobody can watch it: not ready yet, or over. */
  readonly replay?: "preparing" | "ended";
}
export interface CommunityFeed {
  schema: "pirate.community-feed/1";
  communityId: string;
  posts: PublicSongView[];
  livePosts?: PublicLivePostView[];
  /** Set while more songs stand behind these: ask with it for the next page. */
  older?: string;
  /** The @name of the Telegram bot, only while one is connected. */
  telegramBot?: string;
}
/** The songs behind the one that was asked about, newest first. */
export interface CommunitySongPage {
  schema: "pirate.community-songs/1";
  communityId: string;
  posts: PublicSongView[];
  /** Ask with this for the page after it. */
  next: string | null;
}
/** Broadcasts alone, as the feed lists them. */
export interface CommunityLivePosts {
  schema: "pirate.community-live-posts/1";
  communityId: string;
  livePosts: PublicLivePostView[];
}
export interface CommunityUploadView {
  submissionId: string;
  postId: string;
  title: string;
  state: string;
  jobId: string | null;
}
export interface CommunityJobView {
  schema: "pirate.publication-job-view/1";
  jobId: string;
  submissionId: string;
  postId: string;
  phase: string;
  catalog?: {state:"pending"|"complete";stage:string};
  /** Finished steps of this job. Absent once it has stopped. */
  progress?: { completed: number; total: number };
  /** The chain has confirmed this post. The server never takes it back. The
   * community may not list the song yet: only the phase "published" says so. */
  posted?: true;
  errorCode: string | null;
  resumable: boolean;
}

/** Private operator presentation; public chain outcomes use their own protocol. */
export interface KaraokeLineFeedback {
  lineId: string;
  scoredLineIndex: number;
  score: number;
  uncertain: boolean;
}
export interface KaraokeOperatorResult {
  status: "completed" | "abandoned" | "expired" | "payment_missing";
  summary: { scoreBps: number };
  lines: readonly { status: string; scoreBps: number | null }[];
  linesTotal?: number;
  unmeasuredCount: number;
  presentation?: {
    finalScore: number;
    lyricsScore: number;
    timingScore: number | null;
    timingTrend: "early" | "late" | "mixed" | "on_time";
    scoredLineCount: number;
    uncertainLineCount: number;
    bestCombo: number;
  };
}

/** Explicit community admission is independent of optional name issuance. */
export type CommunityJoinView = {
  readonly schema: "pirate.community-join/1";
  readonly ownerScope: string;
  readonly revision: number;
} & (
  | { readonly state: "not_joined" }
  | { readonly state: "accepted"; readonly receipt: { readonly joinId: string; readonly acceptedAtMs: number } }
  | { readonly state: "unknown"; readonly retryAfterMs: number }
  | { readonly state: "blocked"; readonly reason: "admission_refused" | "policy_unavailable" | "service_unavailable"; readonly correction: string }
);
