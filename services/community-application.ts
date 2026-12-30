import { sharedNamespaceId } from "../packages/community/shared-identity.ts";
import { ethPage } from "../packages/community/named-host.ts";
import type { SongSite } from "./telegram-bot-view.ts";
import { actionPrefix } from "../packages/community/member-actions.ts";
import { publicEngagement } from "../packages/community/member-reads.ts";
import { songEngagementProvider, type SongEngagementVery } from "./song-engagement-provider.ts";
import { discussionTurnedOff, songEngagement, type SongVerification } from "./song-engagement.ts";
import { memberAccess, namedAction, namedMember, namedSocket } from "./named-member.ts";
import { supportsOrdinarySignIn } from "../packages/community/ordinary-sign-in.ts";
import { freeOutdatedNonce } from "./outdated-publisher-nonce.ts";
import { earlierQuicknetPublisher, requireQuicknetAuthority } from "./quicknet-offchain-authority.ts";
import { countLaunchDays, lessonStreak, songBoardAuthority, takeStreak } from "./launch-days.ts";
import { launchSongBoard, type LaunchAuthority } from "./launch-leaderboard-host.ts";
import { publicReport } from "../packages/community/public-report.ts";
import {
  isRetryableMediaRenderError,
  MAX_MEDIA_BYTES,
  MediaError,
  mediaRetryDelaySeconds,
} from "../packages/community-media/validation.ts";
import {
  makeStudySpeechServiceTranscriber,
  makeStudyTranscriber,
  StudySpeechError,
} from "../packages/study/speech-transcriber.ts";
import {
  TelegramError,
  telegramCheck,
  telegramId,
} from "../packages/telegram/contracts.ts";
import {
  publicReferenceAudioResource,
  telegramReferenceBindings,
  telegramReferenceAudioPort,
} from "./public-reference-audio.ts";
import {
  CommunitySpeechAdmission,
  openExistingLocalSpeechAdmission,
  parseSpeechAdmissionPolicy,
  speechAdmissionObjectName,
  TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
} from "./study-speech-admission.ts";
import type {
  LegacyTelegramSpeechAdmission,
  TelegramSpeechAdmission,
} from "./telegram-speech.ts";
import { telegramApi } from "./telegram-api.ts";
import { telegramPublishedCatalog } from "./telegram-catalog.ts";
import {
  telegramSelectedPostCatalog,
  verifiedTelegramReferenceAudio,
} from "./telegram-selected-post-catalog.ts";
import { telegramAlarmScheduler } from "./telegram-alarm.ts";
import { telegramCleanup, telegramClock, wakeTelegramCleanup } from "./telegram-cleanup.ts";
import { hasWaitingTelegramWork } from "./telegram-runtime.ts";
import { telegramSignupFreeMount } from "./telegram-signup-free-mount.ts";
import { TELEGRAM_GUEST_LIMITS } from "./telegram-trial.ts";
import type { CommunityImages } from "../packages/community-setup/community-images.ts";
import { web2ApplicationOriginal } from "./application-native-readback.ts";
import { verifyNativeRecord } from "../packages/community/native-business-binding.ts";
import { web2PublishingActivationBody } from "../packages/community/web2-publishing-activation.ts";
import { exact, object } from "../packages/community/common.ts";
import { nativeBusinessResponse } from "./application-native-readback.ts";
import { communityCanonicalFetch } from "./community-canonical.ts";
import { runningDeliveryConfiguration } from "./running-deliveries.ts";
import { canonicalPath, communityPinSourcePath } from "../packages/recognition/canonical-protocol.ts";
import { withKaraokeRequestSession } from "./karaoke-request-session.ts";
import { communityInstallFile } from "./community-install-files.ts";
import {
  checkOwnerFeeBalances,
  FEE_CHECK_INTERVAL_MS,
} from "./owner-fee-watch.ts";
import { communityNotificationsApi } from "./community-notifications.ts";
import { lastPrizeWallets, prizeWallets, rememberPrizeWallets } from "./community-account-block.ts";
import { removeEarlyPins, removeWithdrawnSongPins } from "./early-pin-removal.ts";
import { cancelEndedSongs } from "./ended-song-cancel.ts";
import { failureCode, ScheduledJobs, urgent, usual } from "./scheduled-jobs.ts";
import { call } from "./service-call.ts";
import { communityProfilesApi } from "./community-profiles.ts";
import { songChangeApi } from "./song-changes.ts";
import {
  parsePirateNamesProxyEnv,
  pirateNamesCommunityProxyApi,
  type PirateNamesProxyConfig,
} from "./pirate-name-claim-proxy.ts";
import { connectedPublicResultsAction } from "./learning-public-results.ts";
import {
  fenceAuthorityRelay,
  type AuthorityAction,
} from "../packages/community-setup/authority-ledger.ts";
import {
  recoverCommunityAuthority,
  type AuthorityRecoveryPorts,
} from "../packages/community-setup/authority-recovery.ts";
import { privateKeyToAccount } from "viem/accounts";
import { BaseError, ContractFunctionRevertedError, keccak256, type Address, type Hex } from "viem";
import {
  readPublicKaraokeResults,
  readPublicStudyResults,
} from "./learning-public-readback.ts";
import {
  createCanonicalChainVerdictPublisherFromEnv,
  parseCanonicalDanceSourceV2,
  createCanonicalDanceV2RewardReaderFromEnv,
} from "./dance-canonical-verdict-publisher.ts";
import {
  installationReadbackMessage,
  installationReadbackTypedData,
} from "../packages/community/web2-installation-readback.ts";
import { includedWeb2Configuration, notYetSafe } from "./community-included-configuration.ts";
import { postGone, restoreReplacedPosts } from "./replaced-posts.ts";
import { pendingSongs } from "../packages/community/post-index.ts";
import { passLostPosts } from "./feed-past-lost-posts.ts";
import { endUnsentPosts } from "./unsent-posts.ts";
import { recoverableWeb2Registration } from "../packages/community-setup/linux-web2-profile.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import {
  accountSession,
  isMemberAction,
  authenticatedWrite,
  ensureCommunityIdentity,
  loginChallenge,
  loginVerify,
  type VerifyLogin,
} from "../packages/community/accounts.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  cookie,
  hashJson,
  insist,
  jsonBody,
  requestOrigin,
  text,
} from "../packages/community/common.ts";
import { readConfigurationHistory } from "../packages/community/directory-reader.ts";
import { logUnnamedError } from "../packages/community/unnamed-error-log.ts";
import type { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { memoryWeb2HistoryCheckpoints } from "../packages/community/web2-directory-checkpoint.ts";
import { readAndCacheWeb2Configuration } from "./community-web2-configuration-cache.ts";
import {
  communityPrivatePractice,
  requirePrivateKaraoke,
  requirePrivateRewards,
  requirePrivateStudy,
} from "./community-private-practice.ts";
import {
  assertPublicHttpsRewardsUrl,
  repairScheduledStudyRewardResults,
  web2LiveTestnetSongRewardSources,
  web2SimulatedSongRewardSources,
  web2StudyRewardSourceHash,
} from "./web2-song-rewards.ts";
import { MEGAPOT_DEFAULT_RPC_URL } from "../packages/rewards/megapot.ts";
import {
  fetchPrivateStudyV5Result,
  type StudyOperatorPorts,
} from "./study-operator-client.ts";
import { privateStudyV5Profile } from "./study-v5-profile.ts";
import { digest } from "../packages/protocol/index.ts";
import { alignmentSpeech, alignUntimedSongs } from "./karaoke-auto-alignment.ts";
import { checkKaraokeReadiness, judgeTimedSongs, songsWithoutKaraoke } from "./songs-without-karaoke.ts";
import { privatePracticeAllows } from "./community-private-practice-profile.ts";
import { studyV5PrivateHttp } from "./study-v5-http.ts";
import { directoryV3Abi, parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { readSignInMessageV4 } from "../packages/protocol/learning-results-v4.ts";
import { directoryHistoryCache } from "../packages/community/configuration-index.ts";
import { publicResultManifest } from "../packages/records/result-manifest.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { RequestTiming, timedDatabase } from "./request-timing.ts";
import {
  createDancePublishedSongFactsByPostId,
  createDancePublishedSongProjection,
} from "./dance-song-projection.ts";
import {
  createCommunityMediaReferenceAccess,
  createDanceProtectedHostProducers,
} from "./dance-protected-host.ts";
import { publicIpfsCache } from "./public-ipfs-cache.ts";
import {
  beginCreatorConnection,
  completeCreatorConnection,
  pendingCreatorConnection,
  type CreatorConnectionService,
} from "../packages/community/creator-connections.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type {
  CommunityCapabilities,
  CommunityClientConfig,
  CommunityFeed,
  CommunitySongPage,
  CommunitySessionView,
} from "../packages/community/application-api.ts";
import { ipfsUri, RELEASE_POLICY } from "../packages/community/manifest-core.ts";
import { memoryIpfsCache } from "../packages/community/ipfs.ts";
import { readCommunityDeploymentProfile, communityIpfsTransport, isWeb2Deployment, type CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { firstSong } from "./first-song-profile.ts";
import { learningPolicyPage } from "./learning-policy-pages.ts";
import { web2PolicyPage } from "./web2-policy-pages.ts";
import { learningV3Disclosure } from "./learning-policy-v3.ts";
import { learningV4Disclosure } from "./learning-policy-v4.ts";
import {
  configurationHealth,
  createConfigurationHealth,
} from "./configuration-health.ts";
import { publicTelegram } from "../packages/community/public-telegram.ts";
import { serveInputCapability } from "../packages/community/input-capabilities.ts";
import { communityReleaseApi, requireSongRoom } from "./community-release-api.ts";
import { communityLiveApi, findLiveBroadcastBySlug, isLiveHost, liveHostWallet, liveFeedPosts, requireLiveWriter } from "./community-live.ts";
import { cleanupExpiredLiveReplayMedia } from "./community-live-retention.ts";
import { cleanupUnfinishedUploads } from "./unfinished-upload-cleanup.ts";
import { deleteOldSignIns } from "./old-sign-ins.ts";
import type { LiveOrderQuote } from "./community-live-evidence.ts";
import { withInstalledPaidLive } from "./live-paid-runtime.ts";
import type { LiveStartAdmission } from "./community-live-start.ts";
import { heldAfterReturn, requireReleased, returnReleaseApi } from "./return-hold.ts";
import type { UpgradeHold } from "./upgrade-hold.ts";
import { configuredSwarmLiveTransport, createSwarmLiveTransport, type LiveConfigEnvironment, livePaidWriterMatches, paidLiveSelected, publicationConfiguration } from "./community-live-swarm.ts";
import { privatePlaybackOrigin } from "./private-playback-origin.ts";
import { adoptCuratedPublication } from "../packages/community/adopt-curated.ts";
import {
  firstSongRuntime,
  managedOwnerReleaseConfigured,
  publicPostsProfile,
  type FirstSongRuntimeEnv,
} from "./first-song-runtime.ts";
import {
  checkFirstSongPublic,
  type FirstSongPublicCheck,
  publicSongTitles,
  publicAuthorSongs,
  publicSongs,
  publicSongViews,
  publicSongViewsAt,
  publicSongResource,
  newestSongsEnd,
  olderSongPage,
  songsByKey,
  type PublicReadPorts,
} from "./community-public.ts";
import { authenticatedRegistrationBlock } from "./community-registration-block.ts";
import { attended, type PublicResultStore } from "./public-result-store.ts";
import { ChainUnreachable, watchChain } from "./public-chain-watch.ts";
import { collectorClient, collectorDatabase, collectorFetch, guarded, type CollectorCheck, type CollectorPorts } from "./collector-operations.ts";
import { batchedReadClient } from "../packages/community/chain-batch-limits.ts";
import { clipRefusal, hasClips, publicClip, publicClipFeed, type ReusedClips } from "./public-clips.ts";
import { keptSongProofs, type KeptSongProofs } from "./kept-song-proof.ts";
import { publicSongAudio, type ProvedSongAudio } from "./public-song-audio.ts";
import { songAhead } from "./song-ahead.ts";
import { openLessonHeader, openLessonReading } from "./open-lesson-first.ts";
import { asksBeforePost, expectedAuthority, keepForRunningLive, keptAuthority, memberReading, peekRunningLiveConfiguration, reusedAuthority, runningLiveConfiguration, showsOnly, type KeptAuthority } from "./member-reading.ts";
import { SameBlockReads } from "./same-block-reads.ts";
import { ownerAuthorizationRecord } from "../packages/community/owner-authorization-typed-data.ts";
import { validateOwnerGrant } from "../packages/release/owner-grant.ts";
import { retireCommunity, retireSongAudio } from "./public-result-local.ts";
import { practising, publicReading, requireOnlySlow, runningBroadcast, takingAway } from "./public-slow-chain.ts";
import { createPublicResults, publicOpening, publicSongFeed } from "./public-song-feed.ts";
import { CLIPS, saveCheckedState } from "./public-checked-state.ts";
import { openCheckedState } from "./public-state-opening.ts";
import { PUBLIC_WARM_IDLE_MS, warmDuring, warmPublicResults } from "./public-result-warmup.ts";
import { runCommunityJob, recoverCommunityJobs } from "./community-jobs.ts";
import type { ProviderTransport } from "../packages/moderation/provider-http.ts";
import {
  instrumentalResponse,
  publishedKaraoke,
  runSongAlignment,
} from "./karaoke-song.ts";
import {
  karaokeAttempt,
  karaokeEnrollment,
  karaokeEnrollments,
  karaokeRevokeEnrollment,
  karaokeHistory,
  karaokeConsent,
  karaokePurchase,
  karaokeTicket,
  type KaraokeEnv,
} from "./karaoke-community.ts";
import { studyCommunityApi } from "./study-community-api.ts";
import { liveStudy, studyAvailable, type StudyEnv } from "./study-community.ts";
import {
  turnOffPublicResults,
  turnOnPublicResults,
  publicationSignInAtLogin,
} from "./learning-public-results.ts";
import {
  publicResults,
  relayPendingSignIns,
  signInV4,
  v4LearningRecords,
} from "./learning-sign-in.ts";
import { StudyError } from "../packages/study/contracts.ts";
import {
  validateStudyGraderActivation,
  type StudyGraderActivation,
} from "../packages/study/grader-revision.ts";
import { recoverStudyLessons } from "./study-recovery.ts";
import { deleteExpiredStudyHistory } from "./study-retention.ts";
import {
  rewardsCommunityApi,
  type RewardsApiPorts,
} from "./rewards-community-api.ts";
import { rewardProfile, web2RewardProfile } from "../packages/rewards/validation.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { quicknetRewards, settledQuicknetRewards } from "./quicknet-rewards.ts";
import { quicknetKaraokeReads } from "./quicknet-karaoke.ts";
import { repairKaraokeRewardResults } from "./karaoke-reward-repair.ts";
import { rewardChain } from "../packages/rewards/chain.ts";
import { ManagedDrawings } from "../packages/rewards/drawings.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import {
  liveRewardSources,
  resultSource,
  rewardResultSources,
} from "./reward-sources.ts";
import { selectedDanceRewardSource } from "../packages/dance-chain/source-selection.ts";
import { verifyDanceSourceAt } from "../packages/dance-chain/reader.ts";
import { danceReadPort } from "../packages/dance-chain/rpc.ts";
import {
  createPrivatePracticeDance,
  createPublicDanceRuntime,
  type CommunityPrivateDance,
  type CommunityQueueJob,
} from "./community-private-dance.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { hasMediaRoom, mediaRoom, POST_ROOM_LOW, readMediaDisk, settledMediaRoom, type MediaDisk } from "../packages/community-media/room.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import type { CommunityMediaPorts } from "./community-media-ports.ts";
import type { DancePrivatePolicyV2 } from "./dance-private-catalogue.ts";
import { canonicalDanceRewardSource } from "./dance-reward-source.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { reconcileRewardPayments } from "./reward-payment-recovery.ts";
import type { FirstSongDriverPorts } from "./first-song-driver.ts";
import {
  ownerCurated,
  ownerOnly,
} from "../packages/community/owner-policy.ts";
import { requireAuthorizedOwner } from "../packages/community/owner-authorization.ts";
import { FILES_LOST_PATH } from "../packages/community/lost-files.ts";
import { managedRequest } from "../packages/community/managed-client.ts";
import { installedPermissionValid } from "../packages/community/publication-permission.ts";
import { confirmedRewardTimestamp } from "./reward-close-clock.ts";
import { requireCuratedOwner } from "../packages/community/curated-amendment.ts";
import {
  postArtwork,
  postsWithArtwork,
} from "../packages/community/song-artwork-version.ts";
import { createDanceProductionDefaults, type DanceProductionRuntimeInputs } from "./dance-production-defaults.ts";

export interface DancePrivatePracticeRuntimeInputs {
  policy: DancePrivatePolicyV2;
  renderer: Pick<Fetcher, "fetch">;
  verdictPublisher?: import("./dance-private-verdict-publisher.ts").DancePrivateVerdictPublisher;
}
export type SongDispatch = (now: () => number, run: (verify?: SongVerification) => Promise<Response>) => Promise<Response>;

export interface CommunityEnv extends FirstSongRuntimeEnv, StudyEnv, UpgradeHold {
  QUICKNET_KARAOKE_SOURCE?: string;
  DB: D1Database;
  MEDIA: R2Bucket;
  /** Mutually exclusive service fixtures. Neither is installed in production. */
  SONG_ENGAGEMENT?: SongVerification;
  SONG_ENGAGEMENT_VERY?: SongEngagementVery;
  /** Set by the process entry point. Without it every public read is verified anew. */
  PUBLIC_RESULTS?: PublicResultStore;
  /** Set only by the scheduler, which renews answers before they run out. */
  PUBLIC_RESULTS_RENEW?: boolean;
  /** The community's designated live host wallet; unset disables Live. */
  LIVE_HOST_WALLET?: string;
  LIVE_PAID_OWNER?: string;
  LIVE_PAID_RPC_A?: string;
  LIVE_PAID_RPC_B?: string;
  JOBS: Queue<CommunityQueueJob>;
  ASSETS: Fetcher;
  COMMUNITY_NAME: string;
  PUBLIC_REPORT_URL?: string;
  PLAN_ID: string;
  APPLICATION_PROFILE_HASH: string;
  /** Registered release policy only; owner-only publishing has no creator service. */
  CREATOR_PROFILE_HASH?: string;
  COMMUNITY_PUBLISHER_PRIVATE_KEY: string;
  /** Pirate's provider key for the one forced alignment per lyric revision. */
  ALIGNMENT_ELEVENLABS_API_KEY?: string;
  /** Host-side Unix-socket speech vault proxy (keeps ElevenLabs keys out of Worker env). */
  COMMUNITY_SPEECH_SERVICE?: Pick<Fetcher, "fetch">;
  REWARDS_PROFILE_JSON?: string;
  WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC?: string;
  WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL?: string;
  WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL?: string;
  WEB2_REWARDS_MEGAPOT_RPC_URL?: string;
  WEB2_REWARDS_STUDY_SOURCE_HASH?: string;
  REWARDS_RESULT_SOURCE_JSON?: string;
  /** Result sources appended after the original, in order; absent before V4. */
  REWARDS_RESULT_SUCCESSORS_JSON?: string;
  /** Set only by an admitted categorical release; the base rewards release has neither. */
  DANCE_REWARD_SOURCE_JSON?: string;
  DANCE_REWARD_SOURCE_SELECTION_HASH?: string;
  /** In-process Root composition only: NOT a deployable JSON/env permission.
   * Root must bind the reviewed actual producers after independent admission. */
  DANCE_PRODUCTION_INPUTS?: DanceProductionRuntimeInputs;
  /** In-process Root composition for Web2 private-v2 Dance; requires matching
   * COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON activities.dance.policyHash. */
  DANCE_PRIVATE_V2_INPUTS?: DancePrivatePracticeRuntimeInputs;
  /** Serializable Worker bindings for installed Linux/Worker Web2 private-v2 Dance. */
  DANCE_PRIVATE_V2_POLICY_JSON?: string;
  DANCE_PRIVATE_V2_SOURCE_JSON?: string;
  DANCE_PRIVATE_V2_RENDERER?: Pick<Fetcher, "fetch">;
  DANCE_PUBLISHER_PRIVATE_KEY?: string;
  /** Signs draw anchors only, for a Quicknet profile that names its wallet. */
  DRAWING_SIGNER_PRIVATE_KEY?: string;
  COMMUNITY_DEPLOYMENT_PROFILE_JSON?: string;
  COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON?: string;
  WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT?: string;
  NATIVE_APPLICATION_ORIGINAL_JSON?: string;
  NATIVE_APPLICATION_UPGRADE_JSON?: string;
  WEB2_PUBLISHING_ACTIVATION_JSON?: string;
  NATIVE_READBACK_KEY?: string;
  COMMUNITY_MIRRORS_JSON?: string;
  TELEGRAM_SIGNUP_FREE?: DurableObjectNamespace;
  /** Private host Unix-socket proxy for Wizard-managed Telegram webhook
   * verification and Bot API delivery without exposing tokens in Worker env. */
  COMMUNITY_TELEGRAM_SERVICE?: Pick<Fetcher, "fetch">;
  TELEGRAM_WIZARD_MANAGED?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_ID?: string;
  TELEGRAM_BOT_GENERATION?: string;
  /** Optional HTTPS API origin override for offline simulated Telegram transport. */
  TELEGRAM_API_ORIGIN?: string;
  /** Optional HTTPS speech endpoint override for offline simulated transcriber. */
  TELEGRAM_SPEECH_ENDPOINT?: string;
  /** Optional pinned single-post study catalog JSON (pirate.telegram-public-study-post/1). */
  TELEGRAM_SELECTED_POST_JSON?: string;
  /** Optional pinned reference-audio selection or reviewed clip bundle. */
  TELEGRAM_REFERENCE_AUDIO_JSON?: string;
  /** Optional same-origin `.pirate` handle claim proxy config JSON (unset disables proxy -> 404). */
  PIRATE_NAMES_PROXY_CONFIG_JSON?: string;
  /** Optional Ed25519 private signing key PEM for the same-origin `.pirate` handle claim proxy. */
  PIRATE_NAMES_PROXY_SIGNING_KEY_PEM?: string;
}
export interface CommunityDependencies {
  deployment?: CommunityDeploymentProfile;
  /** Tests only. An installed site reads the days that it has counted itself. */
  launchLeaderboard?: LaunchAuthority;
  /** Fresh canonical read for asynchronous publication fences; no request memo. */
  freshConfiguration?(check?: CollectorCheck):Promise<CommunityConfig>;
  /** The chain's answer now, also where this request reads on a kept one. */
  liveConfiguration?(): Promise<CommunityConfig>;
  /** Whether a configuration this request has read stands on a chain that is
   * only slow to confirm. It may then show and take away, and grant nothing. */
  onlySlow?(): boolean;
  /** Required server-side connected composition: authenticate explicit action,
   * reconstruct account/wallet/scope/cutoff/nonce, compare predecessor, and
   * retain the same actionId across uncertain retries. Never trust body facts. */
  linkedAuthority?: {
    action(
      session: { account_id: string; wallet: string },
      body: Record<string, unknown>,
      kind: "off" | "on",
      now: number,
    ): Promise<AuthorityAction>;
    ports: AuthorityRecoveryPorts;
  };
  configuration(): Promise<CommunityConfig>;
  /** Whether this community is in a block that is not safe yet, so that no job may start. */
  awaitsSafe?(): Promise<boolean>;
  /** The configuration at a safe block alone, for signed evidence. */
  settledConfiguration?(): Promise<CommunityConfig>;
  songSite?: SongSite;
  verifyLogin: VerifyLogin;
  creatorHealth(): Promise<boolean>;
  /** Only for a request that shows something: proves the owner's permission,
   * and asks nothing twice about the very same safe block. */
  shownPermission?<T>(prove: (client: PublicReadPorts["client"]) => Promise<T>): Promise<T>;
  creatorTransport?: CreatorConnectionService["transport"];
  /** Trusted server dependency. Never populated from a request. */
  liveStartAdmission?: LiveStartAdmission;
  liveOrderQuote?: LiveOrderQuote;
  releaseRuntime?(config: CommunityConfig): FirstSongDriverPorts;
  /** The writer of a paid broadcast by itself, for ending one without the chain. */
  liveWriter?(): FirstSongDriverPorts["liveTransport"];
  publicReads?: PublicReadPorts;
  /** Fresh unmemoized configuration+reads pair for one public proof attempt. */
  freshPublicAttempt?(): {
    readonly configuration: () => Promise<CommunityConfig>;
    readonly reads: PublicReadPorts;
  };
  /** Optional same-origin `.pirate` handle claim proxy config (unset disables proxy -> 404). */
  pirateNamesProxy?: PirateNamesProxyConfig;
  alignmentTransport?: ProviderTransport;
  now?: () => number;
  rewards?: Partial<Omit<RewardsApiPorts, "db" | "profile" | "now">> & {
    megapotFetch?: typeof fetch;
    veryFetch?: typeof fetch;
    quicknetFetch?: typeof fetch;
  };
  /** Admitted private Dance runtime. Absent until source, authority and renderer are selected. */
  /** `opened` says the caller has just authenticated this configuration for a
   * public clip, the public feed or the published verdicts. The opening check does
   * not read it from the chain again, and the runtime serves those alone, with
   * the removal of public clips, without the Dance policy. */
  privateDance?(config: CommunityConfig, opened?: boolean, justRead?: boolean): CommunityPrivateDance | Promise<CommunityPrivateDance>;
}
export function communityPrivateDanceDefaults(
  env: CommunityEnv,
  runtime?: {
    client?: ReturnType<typeof megaethReadClient>;
    /** Fresh authenticated current configuration; never the memoized public-history promise. */
    currentConfiguration?: () => Promise<CommunityConfig>;
    /** Ordinary dependency-owned public post/proof reader for canonical song projection. */
    publicReads?: PublicReadPorts;
  /** Optional same-origin `.pirate` handle claim proxy config (unset disables proxy -> 404). */
  pirateNamesProxy?: PirateNamesProxyConfig;
  },
) {
  const profile = deploymentProfile(env);
  const client = runtime?.client ?? megaethReadClient(undefined, profile.rpcUrl);
  const factory = createDanceProductionDefaults({
    db: env.DB, bucket: env.MEDIA, enqueue: async (job, options) => { await env.JOBS.send(job, options); },
    selected: env.DANCE_PRODUCTION_INPUTS,
    client,
    current: runtime?.currentConfiguration && (async (config, source) => {
      const fresh = await runtime.currentConfiguration!();
      insist(canonical(fresh) === canonical(config),
        "dance_production_configuration_changed", 503);
      const rpc = danceReadPort(client), safe = await rpc.safe();
      insist(await rpc.chainId() === config.chainId && BigInt(config.chainId) === source.domain.chainId,
        "dance_wrong_chain", 503);
      await verifyDanceSourceAt(danceReadPort(client, safe), source, safe.number);
      const after = await rpc.block(safe.number);
      insist(after.hash === safe.hash && after.timestamp === safe.timestamp,
        "dance_production_source_changed", 503);
    }),
    song: runtime?.publicReads && runtime.currentConfiguration
      ? (config, source) => createDancePublishedSongProjection({
        db: env.DB,
        config,
        source,
        reads: runtime.publicReads!,
        currentConfiguration: runtime.currentConfiguration!,
      })
      : undefined,
    songByPostId: runtime?.publicReads && runtime.currentConfiguration
      ? (config, source) => createDancePublishedSongFactsByPostId({
        db: env.DB,
        config,
        source,
        reads: runtime.publicReads!,
        currentConfiguration: runtime.currentConfiguration!,
      })
      : undefined,
    host: runtime?.publicReads
      ? async ({ db, source, config, client }) => ({
        ...createDanceProtectedHostProducers({
          db,
          source,
          config,
          client,
          reads: runtime.publicReads!,
        }),
        song: runtime.currentConfiguration
          ? createDancePublishedSongProjection({
            db,
            config,
            source,
            reads: runtime.publicReads!,
            currentConfiguration: runtime.currentConfiguration,
          })
          : undefined,
        songByPostId: runtime.currentConfiguration
          ? createDancePublishedSongFactsByPostId({
            db,
            config,
            source,
            reads: runtime.publicReads!,
            currentConfiguration: runtime.currentConfiguration,
          })
          : undefined,
      })
      : undefined,
    maxSafeBlockAgeSeconds: isWeb2Deployment(profile)
      ? BigInt(profile.freshness.maxSafeBlockAgeSeconds)
      : undefined,
  });
  return async (config: CommunityConfig) => {
    if (env.DANCE_REWARD_SOURCE_JSON || env.DANCE_REWARD_SOURCE_SELECTION_HASH) {
      insist(env.DANCE_REWARD_SOURCE_JSON && env.DANCE_REWARD_SOURCE_SELECTION_HASH &&
        env.DANCE_PRODUCTION_INPUTS?.selectionHash === env.DANCE_REWARD_SOURCE_SELECTION_HASH,
        "dance_production_source_selection_changed", 503);
      selectedDanceRewardSource(env.DANCE_REWARD_SOURCE_JSON, env.DANCE_REWARD_SOURCE_SELECTION_HASH);
    }
    return factory(config);
  };
}
function deploymentProfile(env:CommunityEnv) {
  return env.COMMUNITY_DEPLOYMENT_PROFILE_JSON ? readCommunityDeploymentProfile(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON) : firstSong;
}
function configuredMirrors(raw: string | undefined): readonly string[] {
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CommunityError("invalid_community_mirrors", 503);
  }
  if (!Array.isArray(parsed) || parsed.length > 16)
    throw new CommunityError("invalid_community_mirrors", 503);
  const cids = parsed.map((entry) => {
    if (typeof entry !== "string" || !entry || entry.startsWith("ipfs://"))
      throw new CommunityError("invalid_community_mirrors", 503);
    try {
      return ipfsUri("ipfs://" + entry).slice(7);
    } catch {
      throw new CommunityError("invalid_community_mirrors", 503);
    }
  });
  if (new Set(cids).size !== cids.length)
    throw new CommunityError("invalid_community_mirrors", 503);
  return cids;
}
/** Verified public configuration documents for this warm isolate only; chain
 * reads and stored-row checks stay per request. */
const configurationBytes = memoryIpfsCache({ entries: 64, bytes: 1024 * 1024 });
/** Documents read by a setup probe before safe. Each use checks their hash.
 * They stay apart from the bytes that serve the public configuration. */
const setupConfigurationBytes = memoryIpfsCache({ entries: 4, bytes: 256 * 1024 });
/** Where this warm process last finished an authenticated Directory read. */
const directoryCheckpoints = memoryWeb2HistoryCheckpoints();
/** What the chain said at the present safe block, for `showsOnly` alone. The
 * question before a post never sees it. */
const sameBlockReads = new SameBlockReads();
/** How long requests that show something share one good answer of the
 * publishing service. Whatever posts asks that service itself. */
const RELEASE_SERVICE_SHARED_MS = 15_000;

const FIRST_SONG_READY_TTL_MS = 60_000;
const FIRST_SONG_REFRESH_INTERVAL_MS = 30_000;
const FIRST_SONG_FAILURE_BACKOFF_MS = 10_000;
const FIRST_SONG_REFRESH_TIMEOUT_MS = 15_000;
const FIRST_SONG_STUCK_REFRESH_MS = 20_000;
const FIRST_SONG_READINESS_MAX_SCOPES_PER_DB = 16;

interface FirstSongReadinessEntry {
  verifiedAt?: number;
  lastNegative?: "empty" | "unavailable";
  nextRefreshAt: number;
  inFlightId?: number;
  inFlightStartedAt?: number;
}

const firstSongReadinessByDb = new WeakMap<
  D1Database,
  Map<string, FirstSongReadinessEntry>
>();
const readinessObjectIds = new WeakMap<object, number>();
let nextReadinessObjectId = 1;
let nextReadinessRefreshId = 1;

function readinessObjectId(value: object | undefined): number {
  if (!value) return 0;
  let id = readinessObjectIds.get(value);
  if (id === undefined) {
    id = nextReadinessObjectId++;
    readinessObjectIds.set(value, id);
  }
  return id;
}

function firstSongReadinessScopeKey(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  provided?: CommunityDependencies,
): string {
  return canonical({
    deployment,
    planId: env.PLAN_ID ?? "",
    profileHash: env.APPLICATION_PROFILE_HASH ?? "",
    mirrors: env.COMMUNITY_MIRRORS_JSON ?? "",
    mediaId: readinessObjectId(env.MEDIA),
    custom: provided
      ? {
          configurationId: readinessObjectId(provided.configuration),
          freshConfigurationId: readinessObjectId(provided.freshConfiguration),
          publicReadsId: readinessObjectId(provided.publicReads),
          clientId: readinessObjectId(provided.publicReads?.client),
          transportId: readinessObjectId(provided.publicReads?.transport),
          contentCacheId: readinessObjectId(provided.publicReads?.contentCache),
          configurationHistoryId: readinessObjectId(
            provided.publicReads?.configurationHistory,
          ),
        }
      : null,
  });
}

function getFirstSongReadinessEntry(
  db: D1Database,
  scopeKey: string,
): FirstSongReadinessEntry {
  let scopes = firstSongReadinessByDb.get(db);
  if (!scopes) {
    scopes = new Map();
    firstSongReadinessByDb.set(db, scopes);
  }
  let entry = scopes.get(scopeKey);
  if (!entry) {
    if (scopes.size >= FIRST_SONG_READINESS_MAX_SCOPES_PER_DB) {
      const oldest = scopes.keys().next().value;
      if (oldest !== undefined) scopes.delete(oldest);
    }
    entry = { nextRefreshAt: 0 };
    scopes.set(scopeKey, entry);
  }
  return entry;
}

function invalidateFirstSongReadiness(db: D1Database) {
  const scopes = firstSongReadinessByDb.get(db);
  if (!scopes) return;
  for (const entry of scopes.values()) {
    // Publication changes the public index. Neither the old proof nor a
    // refresh that began before this notification can establish readiness.
    entry.verifiedAt = undefined;
    entry.lastNegative = undefined;
    entry.nextRefreshAt = 0;
    entry.inFlightId = undefined;
    entry.inFlightStartedAt = undefined;
  }
}

async function runBoundedFirstSongReadinessRefresh(
  entry: FirstSongReadinessEntry,
  refreshId: number,
  now: () => number,
  gate: Promise<void>,
  refresh: () => Promise<FirstSongPublicCheck>,
): Promise<void> {
  await gate;
  if (entry.inFlightId !== refreshId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: FirstSongPublicCheck = "unavailable";
  try {
    result = await Promise.race([
      refresh(),
      new Promise<FirstSongPublicCheck>((resolve) => {
        timer = setTimeout(
          () => resolve("unavailable"),
          FIRST_SONG_REFRESH_TIMEOUT_MS,
        );
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } catch {
    result = "unavailable";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (entry.inFlightId !== refreshId) return;
  const finishedAt = now();
  const startedAt = entry.inFlightStartedAt;
  entry.inFlightId = undefined;
  entry.inFlightStartedAt = undefined;
  // A suspended worker may finish the read before its timeout callback runs.
  if (startedAt === undefined || finishedAt < startedAt ||
      finishedAt - startedAt >= FIRST_SONG_REFRESH_TIMEOUT_MS) {
    result = "unavailable";
  }
  if (result === "ready" && startedAt !== undefined) {
    entry.verifiedAt = startedAt;
    entry.lastNegative = undefined;
    entry.nextRefreshAt = startedAt + FIRST_SONG_REFRESH_INTERVAL_MS;
  } else {
    entry.verifiedAt = undefined;
    entry.lastNegative = result === "empty" ? "empty" : "unavailable";
    entry.nextRefreshAt = finishedAt + FIRST_SONG_FAILURE_BACKOFF_MS;
  }
}

async function readFirstSongReadiness(input: {
  waitForSong: boolean;
  env: CommunityEnv;
  deployment: CommunityDeploymentProfile;
  provided?: CommunityDependencies;
  now: () => number;
  refresh: () => Promise<FirstSongPublicCheck>;
}) {
  const at = input.now();
  const scopeKey = firstSongReadinessScopeKey(
    input.env,
    input.deployment,
    input.provided,
  );
  const entry = getFirstSongReadinessEntry(input.env.DB, scopeKey);
  if (entry.verifiedAt !== undefined &&
      (at < entry.verifiedAt || at - entry.verifiedAt >= FIRST_SONG_READY_TTL_MS)) {
    entry.verifiedAt = undefined;
    entry.lastNegative = undefined;
    entry.nextRefreshAt = 0;
  }
  if (entry.inFlightStartedAt !== undefined &&
      (at < entry.inFlightStartedAt || at - entry.inFlightStartedAt >= FIRST_SONG_STUCK_REFRESH_MS)) {
    entry.inFlightId = undefined;
    entry.inFlightStartedAt = undefined;
    entry.nextRefreshAt = 0;
  }
  const waitUntil = input.env.LIVE_WAIT_UNTIL;
  if (waitUntil && entry.inFlightId === undefined && at >= entry.nextRefreshAt) {
    const refreshId = nextReadinessRefreshId++;
    entry.inFlightId = refreshId;
    entry.inFlightStartedAt = at;
    let startRefresh!: () => void;
    const gate = new Promise<void>((resolve) => {
      startRefresh = resolve;
    });
    const task = runBoundedFirstSongReadinessRefresh(
      entry,
      refreshId,
      input.now,
      gate,
      input.refresh,
    );
    try {
      waitUntil(task);
    } catch {
      if (entry.inFlightId === refreshId) {
        entry.inFlightId = undefined;
        entry.inFlightStartedAt = undefined;
        entry.lastNegative = "unavailable";
        entry.nextRefreshAt = at + FIRST_SONG_FAILURE_BACKOFF_MS;
      }
      void task.catch(() => {});
    } finally {
      startRefresh();
    }
    // Only wait on this request's own registered, time-limited work.
    // Concurrent probes must never await I/O belonging to another request.
    if (input.waitForSong && entry.verifiedAt === undefined && entry.inFlightId === refreshId) {
      await task;
    }
  }
  const observedAt = input.now();
  const ready = entry.verifiedAt !== undefined && observedAt >= entry.verifiedAt &&
    observedAt - entry.verifiedAt < FIRST_SONG_READY_TTL_MS;
  const refreshing = entry.inFlightId !== undefined;
  const check = ready ? "ready" : refreshing ? "checking" :
    observedAt < entry.nextRefreshAt && entry.lastNegative ? entry.lastNegative : "unchecked";
  return { ready, refreshing, check };
}
function hasWeb2PrivateDanceV2Bindings(env: CommunityEnv) {
  return Boolean(
    env.DANCE_PRIVATE_V2_INPUTS ||
      (env.DANCE_PRIVATE_V2_POLICY_JSON &&
        env.DANCE_PRIVATE_V2_SOURCE_JSON &&
        env.DANCE_PRIVATE_V2_RENDERER),
  );
}
function resolveWeb2PrivateDanceV2Inputs(
  env: CommunityEnv,
  config: CommunityConfig,
  publicReads: PublicReadPorts,
): DancePrivatePracticeRuntimeInputs | null {
  if (env.DANCE_PRIVATE_V2_INPUTS) return env.DANCE_PRIVATE_V2_INPUTS;
  if (
    !env.DANCE_PRIVATE_V2_POLICY_JSON ||
    !env.DANCE_PRIVATE_V2_SOURCE_JSON ||
    !env.DANCE_PRIVATE_V2_RENDERER
  )
    return null;
  let policy: DancePrivatePolicyV2;
  try {
    policy = JSON.parse(env.DANCE_PRIVATE_V2_POLICY_JSON) as DancePrivatePolicyV2;
  } catch {
    insist(false, "dance_private_v2_runtime_required", 503);
  }
  const publisherKey = (env.DANCE_PUBLISHER_PRIVATE_KEY ??
    env.COMMUNITY_PUBLISHER_PRIVATE_KEY) as string;
  insist(
    /^0x[0-9a-fA-F]{64}$/.test(publisherKey),
    "dance_private_v2_runtime_required",
    503,
  );
  const verdictPublisher = createCanonicalChainVerdictPublisherFromEnv({
    sourceJson: env.DANCE_PRIVATE_V2_SOURCE_JSON,
    publisherPrivateKey: publisherKey as Hex,
    publisher: config.publisher,
    client: publicReads.client,
    db: env.DB,
    communityId: config.communityId,
  });
  return {
    policy,
    renderer: env.DANCE_PRIVATE_V2_RENDERER,
    verdictPublisher,
  };
}
function web2PrivateDanceV2Factory(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  privatePractice: ReturnType<typeof communityPrivatePractice>,
  publicReads: PublicReadPorts,
  freshConfig: () => Promise<CommunityConfig>,
  now?: () => number,
  /** `showing` when the request only shows a member something. */
  proofs?: { kept: KeptSongProofs; showing: boolean },
  /** The same database, where the request's timing counts what it is asked. */
  db: D1Database = env.DB,
) {
  return async (config: CommunityConfig, opened = false, justRead = false) => {
    const currentProfile = communityPrivatePractice(env, deployment);
    insist(
      currentProfile?.activities.dance?.kind === "private-v2" &&
        canonical(currentProfile) === canonical(privatePractice),
      "dance_private_v2_runtime_required",
      503,
    );
    const originalConfig = canonical(config);
    const captured = structuredClone(config);
    // One response is proved against one configuration. Each clip compares
    // against the opening read, and the closing check refuses the response if
    // the chain has moved to another configuration since then.
    const checkedConfig = opened
      ? async () => structuredClone(captured)
      : freshConfig;
    // The first check may stand on the caller's own read of a moment ago. Every
    // later one, and the closing one, reads again.
    let opening = opened || justRead;
    const checkProfile = () => {
      const liveProfile = communityPrivatePractice(env, deployment);
      insist(
        liveProfile?.activities.dance?.kind === "private-v2" &&
          canonical(liveProfile) === canonical(privatePractice),
        "dance_private_v2_runtime_changed",
        409,
      );
      insist(
        canonical(config) === originalConfig,
        "dance_private_configuration_changed",
        409,
      );
    };
    const sweepCurrent = async () => {
      checkProfile();
    };
    const current = async () => {
      checkProfile();
      const live = opening ? captured : await freshConfig();
      opening = false;
      insist(
        canonical(live) === originalConfig,
        "dance_private_configuration_changed",
        409,
      );
    };
    const song = createDancePublishedSongProjection({
      db,
      config: captured,
      reads: publicReads,
      currentConfiguration: checkedConfig,
    });
    const video: NonNullable<CommunityMediaPorts["video"]> = {
      reads:publicReads,
      currentConfiguration:checkedConfig,
      posting:()=>firstSongRuntime(env,captured,freshConfig,deployment).posting,
      publishingAvailable() {
        if (!env.COMMUNITY_PIN_SERVICE || !env.OWNER_GRANT_JSON || !env.OWNER_AUTHORIZATION_JSON)
          return false;
        try {
          const { ownerGrant } = firstSongRuntime(env, captured, freshConfig, deployment).posting;
          const at = Math.floor((env.CLOCK_NOW ?? Date.now)() / 1000);
          return !!ownerGrant && ownerGrant.validFrom <= at && at < ownerGrant.expiresAt;
        } catch {
          // Malformed or mismatched attachments must not block private practice.
          return false;
        }
      },
      pin:async request=>{
        insist(env.COMMUNITY_PIN_SERVICE,"community_pin_service_unavailable",503);
        return env.COMMUNITY_PIN_SERVICE.fetch(request);
      },
    };
    if (opened)
      return createPublicDanceRuntime({
        db,
        bucket: env.MEDIA,
        config: captured,
        song,
        video,
        room: () => mediaRoom(env.COMMUNITY_PIN_SERVICE, captured.app.origin),
        // Whoever has just read the chain for this request need not read it twice.
        freshConfiguration: justRead ? checkedConfig : freshConfig,
        current,
        sweepCurrent,
        background: env.LIVE_WAIT_UNTIL,
        now,
      });
    const selectedInputs = resolveWeb2PrivateDanceV2Inputs(
      env,
      config,
      publicReads,
    );
    insist(
      selectedInputs &&
        hashJson(selectedInputs.policy) ===
          currentProfile.activities.dance.policyHash,
      "dance_private_v2_runtime_required",
      503,
    );
    // Only shown, and asked before a post: posting proves its song by itself.
    const songFacts = (standsOn?: (provedAt: number) => void) =>
      createDancePublishedSongFactsByPostId({
        db,
        config: captured,
        reads: publicReads,
        currentConfiguration: freshConfig,
        ...(proofs ? { provedSong: provedSong(proofs.kept, db, captured, publicReads, standsOn) } : {}),
      });
    const songByPostId: ReturnType<typeof songFacts> = (postId) =>
      proofs?.kept("songfacts", postId, captured, (standsOn) => songFacts(standsOn)(postId)) ??
      songFacts()(postId);
    return createPrivatePracticeDance({
      ...(proofs?.showing ? { keptSongs: proofs.kept } : {}),
      db,
      bucket: env.MEDIA,
      config: captured,
      reads: publicReads,
      policy: selectedInputs.policy,
      referenceAccess: createCommunityMediaReferenceAccess({
        db,
        origin: captured.app.origin,
        song,
        publicVideo: { reads: publicReads, currentConfiguration: freshConfig },
      }),
      renderer: selectedInputs.renderer,
      video,
      room: () => mediaRoom(env.COMMUNITY_PIN_SERVICE, captured.app.origin),
      ...(env.COMMUNITY_PIN_SERVICE
        ? {
            diskRoom: () =>
              readMediaDisk(
                env.COMMUNITY_PIN_SERVICE,
                captured.app.origin,
                10_000,
              ).then((disk) => disk?.uploads),
          }
        : {}),
      song,
      songByPostId,
      currentConfiguration: freshConfig,
      current,
      sweepCurrent,
      verdictPublisher: selectedInputs.verdictPublisher,
      enqueue: async (job, options) => {
        await env.JOBS.send(job, options);
      },
      background: env.LIVE_WAIT_UNTIL,
      now,
    });
  };
}
const provedSong =
  (
    kept: KeptSongProofs,
    db: D1Database,
    config: CommunityConfig,
    reads: PublicReadPorts,
    provedAt?: (at: number) => void,
  ) =>
  (postId: string) =>
    kept("song", postId, config, () => publicSongs(db, config, reads, postId), {
      proved: (songs) => songs.length === 1,
      ...(provedAt ? { provedAt } : {}),
    });
const songProofs = (env: CommunityEnv) =>
  env.PUBLIC_RESULTS &&
  keptSongProofs({ store: env.PUBLIC_RESULTS, db: env.DB, background: env.LIVE_WAIT_UNTIL ?? (() => {}) });
/** `opening` says what a first installation may do before safe has reached its
 * registration or first activation. `included` serves it from the block it is
 * in. `settled` refuses until it is safe, so that a job is tried again instead
 * of acting on the configuration before it. */
function dependencies(
  env: CommunityEnv,
  timing = new RequestTiming(),
  opening: "included" | "settled" = "settled",
  /** Asked only when the safe block is too old: whether this request may go on
   * while the chain is only slow to confirm. */
  slowAllowed: () => Promise<boolean> = async () => false,
  /** Whether it may stand on a configuration this process proved just now. */
  kept: KeptAuthority = "untouched",
  /** Where it may find what the chain said at the present safe block: for one
   * that only shows something, or its own for the question before a post. */
  blockReads?: SameBlockReads,
  /** Whether its timing also says what Dance asks of the database. */
  countsRows = false,
): CommunityDependencies {
  const deployment=deploymentProfile(env);
  const privatePractice=communityPrivatePractice(env,deployment);
  const client = megaethReadClient(timing.chainCall,deployment.rpcUrl,true);
  const content=communityIpfsTransport(deployment);
  const transport = (request: Request) =>
    timing.measure("ipfs", () => content(request));
  const ordinary = { env, client, transport, configurationBytes, setupConfigurationBytes, directoryCheckpoints };
  function collected(check: CollectorCheck) {
    // Neither retained Directory events nor member results should be retired
    // on cancellation. A real Directory refusal still follows the usual path.
    const guard = Object.assign(() => {
      try { check(); } catch (cause) { throw new ChainUnreachable("collector_interrupted", { cause }); }
    }, { signal: check.signal });
    const send = collectorFetch(guard);
    return {
      guard,
      env: { ...env, DB: collectorDatabase(env.DB, guard) },
      client: collectorClient(batchedReadClient(timing.chainCall, deployment.rpcUrl, send), guard),
      transport: communityIpfsTransport(deployment, send),
      configurationBytes: guarded(configurationBytes, guard),
      setupConfigurationBytes: guarded(setupConfigurationBytes, guard),
      directoryCheckpoints: guarded(directoryCheckpoints, guard),
    };
  }
  // Each deployment version selects its own closed authenticated reader.
  interface HistoryRead {
    history: CommunityConfig[];
    /** Read above the safe block. Nothing durable may keep its block. */
    provisional?: true;
    /** For its own request only: read while the chain was slow, or before a
     * first installation has its activities. */
    once?: true;
    hnsNamespace?: Hex;
    web2Registration?: {
      profile: ReturnType<typeof parseWeb2ProfileDocument>;
      through: bigint;
      blockHash: Hex;
      evidence: Awaited<ReturnType<typeof readWeb2Community>>["configurationEvidence"];
    };
  }
  let slow = false;
  const sameBlock = blockReads && isWeb2Deployment(deployment) && env.PUBLIC_RESULTS
    ? <T>(proof: string, prove: (client: PublicReadPorts["client"]) => Promise<T>) =>
        blockReads.prove(`${proof}:${deployment.rpcUrl}`, client, prove)
    : undefined;
  /** `asked` when everything has to come from the chain now. */
  const readSettledSnapshot = async (asked = false, source = ordinary): Promise<HistoryRead> => {
    const { env, client, transport, configurationBytes, directoryCheckpoints } = source;
    if (isWeb2Deployment(deployment)) {
      const profile = parseWeb2ProfileDocument(deployment.directoryProfile),
        policy = {
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: BigInt(deployment.freshness.maxSafeBlockAgeSeconds),
        };
      // With or without activities: the stored revision is what refuses an
      // earlier one, and with it the songs of a publisher revoked since.
      const directory = (client: PublicReadPorts["client"]) => readAndCacheWeb2Configuration({
        db: env.DB,
        client,
        profile,
        policy,
        transport,
        cache: configurationBytes,
        checkpoints: directoryCheckpoints,
        origin: deployment.origin,
        slowAllowed,
      });
      const read = await (sameBlock && !asked && source === ordinary ? sameBlock("directory", directory) : directory(client));
      if (read.eligibility.status !== "available") {
        insist(await slowAllowed(), "community_authority_unavailable", 503);
        await requireOnlySlow(client, profile, read, policy);
        slow = true;
      }
      return {
        ...(read.eligibility.status === "available" ? {} : { once: true as const }),
        history: [...read.history],
        ...(read.eligibility.status === "available" && read.eligibility.hnsVerified &&
          { hnsNamespace: read.verificationSnapshot.hns.proof.namespaceId }),
        web2Registration: {
          profile,
          through: read.blockNumber,
          blockHash: read.blockHash,
          evidence: read.configurationEvidence,
        },
      };
    }
    const directory = {
      ...deployment.directoryProfile,
      deploymentBlock: BigInt(deployment.directoryProfile.deploymentBlock),
    };
    return {
      history: await readConfigurationHistory(
        client,
        directory,
        transport,
        directoryHistoryCache(env.DB, client, directory),
      ),
    };
  };
  const readHistorySnapshot = async (asked = false, source = ordinary): Promise<HistoryRead> => {
    const { env, client, transport, setupConfigurationBytes } = source;
    let settled: HistoryRead | undefined, refusal: unknown;
    const startedAt = env.PUBLIC_RESULTS?.now();
    try {
      settled = await readSettledSnapshot(asked, source);
    } catch (error) {
      refusal = error;
      // Whichever request finds it, it ends the kept answers of all of them.
      if (env.PUBLIC_RESULTS && isWeb2Deployment(deployment) &&
          error instanceof CommunityError && error.code === "community_configuration_changed")
        retireCommunity(env.PUBLIC_RESULTS, deployment.directoryProfile.communityId, startedAt!);
    }
    const web2 = isWeb2Deployment(deployment) && !!env.NATIVE_APPLICATION_ORIGINAL_JSON;
    // The activities are bound once the owner has approved them. Until safe has
    // that revision, it still answers with the one before.
    const behind = settled ? !!privatePractice && settled.history.length === 1 : notYetSafe(refusal);
    if (web2 && behind) {
      const included = await includedWeb2Configuration({
        env, deployment, client, transport, cache: setupConfigurationBytes, privatePractice,
        dancePolicy: config => resolveWeb2PrivateDanceV2Inputs(env, config, ordinaryPublicReads)?.policy,
      }).catch((error: unknown) => {
        if (settled && opening === "settled") throw error;
        return undefined;
      });
      if (included) {
        insist(opening === "included", "community_registration_confirming", 503);
        const { observed } = included;
        return {
          history: [...observed.history],
          provisional: true,
          web2Registration: {
            profile: parseWeb2ProfileDocument(deployment.directoryProfile),
            through: observed.blockNumber,
            blockHash: observed.blockHash,
            evidence: observed.configurationEvidence,
          },
        };
      }
    }
    if (!settled) throw refusal;
    return web2 && behind ? { ...settled, once: true } : settled;
  };
  const readOrReuse = (check?: CollectorCheck) => {
    const read = async () => {
      if (!check) return readHistorySnapshot();
      const source = collected(check);
      // The installation fallback can translate a failed read into a refusal.
      // Keep a cancelled result out of member authority in either case.
      try { return await readHistorySnapshot(false, source); }
      finally { source.guard(); }
    };
    return isWeb2Deployment(deployment) && env.PUBLIC_RESULTS
      ? reusedAuthority(env.PUBLIC_RESULTS, deployment.directoryProfile.communityId, check ? "untouched" : kept, read)
      : read();
  };
  const readHistory = async (): Promise<CommunityConfig[]> =>
    (await readOrReuse()).history;
  let historySnapshot: Promise<HistoryRead> | undefined;
  const loadHistorySnapshot = () =>
    (historySnapshot ??= timing.measure("configuration", readOrReuse));
  /** The member pages that the owner approved, for a verified Handshake address alone. */
  const approvedPages = ({ history, hnsNamespace }: HistoryRead) => {
    const current = history.at(-1)!, grant = memberAccess(current);
    if (!grant || !hnsNamespace) return;
    const labels = new URL(deployment.origin).hostname.split(".");
    if (labels.length !== 2 || sharedNamespaceId(labels[1]) !== hnsNamespace) return;
    return { ...grant, origin: current.app.origin, communityId: current.communityId };
  };
  const buildPublicReads = (loadSnapshot: () => Promise<HistoryRead>): PublicReadPorts => {
    const configurationHistory = async (): Promise<CommunityConfig[]> =>
      (await loadSnapshot()).history;
    let registrationBlockPromise: Promise<bigint | undefined> | undefined;
    const registrationBlock = () =>
      (registrationBlockPromise ??= timing.measure("registration_block", async () => {
        const snapshot = await loadSnapshot();
        if (isWeb2Deployment(deployment)) {
          insist(snapshot.web2Registration, "community_authority_unavailable", 503);
          return authenticatedRegistrationBlock({
            client,
            profile: snapshot.web2Registration.profile,
            through: snapshot.web2Registration.through,
            currentEvidence: snapshot.web2Registration.evidence,
          });
        }
        const directory = {
          ...deployment.directoryProfile,
          deploymentBlock: BigInt(deployment.directoryProfile.deploymentBlock),
        };
        return authenticatedRegistrationBlock({ client, profile: directory });
      }));
    return {
      client: env.PUBLIC_RESULTS ? watchChain(client) : client,
      transport,
      profile: publicPostsProfile(deployment),
      registrationBlock,
      background: attended(env.LIVE_WAIT_UNTIL),
      contentCache: publicIpfsCache(env.MEDIA, () => mediaRoom(env.COMMUNITY_PIN_SERVICE, deployment.origin)),
      configurationHistory,
      configurationBlock: async () => {
        const { web2Registration: read, provisional } = await loadSnapshot();
        return read && !provisional ? { blockNumber: read.through, blockHash: read.blockHash } : undefined;
      },
      configurationProvisional: async () => (await loadSnapshot()).provisional === true,
      shareOrigin: async () => {
        const pages = approvedPages(await loadSnapshot());
        return ethPage(pages, { origin: deployment.origin, communityId: deployment.directoryProfile.communityId });
      },
      artwork: {
        posts: () => postsWithArtwork(env.DB),
        read: (communityId, postId) =>
          postArtwork(env.DB, env.MEDIA, communityId, postId),
      },
      ...(!isWeb2Deployment(deployment)
        ? {
            manifestAvailable: async (hash: import("viem").Hex) =>
              !!(await publicResultManifest(hash, transport)),
          }
        : {}),
    };
  };
  const ordinaryPublicReads = buildPublicReads(loadHistorySnapshot);
  const freshPublicAttempt = () => {
    let attemptSnapshot: Promise<HistoryRead> | undefined;
    const loadAttemptSnapshot = () =>
      (attemptSnapshot ??= timing.measure("configuration", readOrReuse));
    return {
      configuration: async () => (await loadAttemptSnapshot()).history.at(-1)!,
      reads: buildPublicReads(loadAttemptSnapshot),
    };
  };
  const danceDb = countsRows ? timedDatabase(env.DB, timing) : env.DB,
    keptSongs = songProofs({ ...env, DB: danceDb });
  return {
    deployment,
    async freshConfiguration(check) {
      try { return (await readOrReuse(check)).history.at(-1)!; }
      finally { check?.(); } // Restore the claim error outside the authority cache.
    },
    liveConfiguration: async () => (await readHistorySnapshot(true)).history.at(-1)!,
    ...(sameBlock && blockReads === sameBlockReads ? { shownPermission: <T>(prove: (client: PublicReadPorts["client"]) => Promise<T>) =>
      timing.measure("owner_permission", () => sameBlock("permission", prove)) } : {}),
    privateDance: isWeb2Deployment(deployment)
      ? env.DANCE_PRODUCTION_INPUTS
        ? communityPrivateDanceDefaults(env, {
            client,
            currentConfiguration: async () => (await readHistory()).at(-1)!,
            publicReads: ordinaryPublicReads,
          })
        : privatePractice?.activities.dance && hasWeb2PrivateDanceV2Bindings(env)
          ? web2PrivateDanceV2Factory(
              env,
              deployment,
              privatePractice,
              ordinaryPublicReads,
              async () => (await readHistory()).at(-1)!,
              undefined,
              keptSongs && { kept: keptSongs, showing: kept === "reused" },
              danceDb,
            )
          : undefined
      : communityPrivateDanceDefaults(env, {
        client,
        currentConfiguration: async () => (await readHistory()).at(-1)!,
        publicReads: ordinaryPublicReads,
      }),
    async configuration() {
      return (await loadHistorySnapshot()).history.at(-1)!;
    },
    awaitsSafe: async () => !!(await loadHistorySnapshot()).provisional,
    onlySlow: () => slow,
    settledConfiguration: async () => (await readSettledSnapshot(true)).history.at(-1)!,
    songSite: async () => approvedPages(await readSettledSnapshot(true)),
    publicReads: ordinaryPublicReads,
    freshPublicAttempt,
    async verifyLogin(address, proof, signature) {
      const client = megaethReadClient(timing.chainCall,deployment.rpcUrl);
      insist((await client.getChainId()) === deployment.directoryProfile.chainId, "wrong_moss_network", 503);
      // The plain and the V4 sign-in are both personal-sign texts; this
      // covers EOAs and ERC-1271/6492 smart accounts such as MOSS.
      return client.verifyMessage({ address, message: proof, signature });
    },
    async creatorHealth() {
      if (isWeb2Deployment(deployment)) return false;
      try {
        const response = await timing.measure("creator", () =>
            fetch(deployment.creatorOrigin + "/api/health", {
              redirect: "manual",
              signal: AbortSignal.timeout(15000),
            }),
          ),
          body = await jsonBody(response);
        return (
          response.ok &&
          body.profileHash === env.CREATOR_PROFILE_HASH &&
          body.testnet === true
        );
      } catch {
        return false;
      }
    },
  };
}
function headers(
  env: Pick<KaraokeEnv, "KARAOKE_OPERATOR_ORIGIN"> &
    { [privatePlaybackOrigin]?: string } &
    LiveConfigEnvironment &
    Pick<CommunityEnv, "NATIVE_APPLICATION_ORIGINAL_JSON">,
) {
  // The learner's Karaoke socket connects to the operator's origin.
  let operatorSocket = "";
  try {
    if (env.KARAOKE_OPERATOR_ORIGIN) {
      const origin = new URL(env.KARAOKE_OPERATOR_ORIGIN);
      origin.protocol = origin.protocol === "http:" ? "ws:" : "wss:";
      operatorSocket = ` ${origin.origin}`;
    }
  } catch {
    /* An invalid origin leaves Karaoke without a socket, never the page. */
  }
  let liveGateway = "";
  try {
    const gateway = env[privatePlaybackOrigin] ?? publicationConfiguration(env)?.gatewayUrl;
    if (gateway) {
      const origin = new URL(gateway);
      if (origin.protocol === "https:" || origin.protocol === "http:") {
        liveGateway = ` ${origin.origin}`;
      }
    }
  } catch {
    /* An invalid gateway URL leaves Live media off, never the page. */
  }
  return new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin",
    "x-frame-options": "DENY",
    "permissions-policy":
      'publickey-credentials-create=(self "https://account.megaeth.com"), publickey-credentials-get=(self "https://account.megaeth.com")',
    "content-security-policy": `default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: https://gateway.pinata.cloud${liveGateway}; font-src 'self'; connect-src 'self' https://*.megaeth.com${operatorSocket}${liveGateway}; frame-src https://*.megaeth.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
  });
}
const IMMUTABLE_STATIC_CACHE = "public, max-age=31536000, immutable";
const HASHED_STATIC_ASSET_PATH =
  /^\/app\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

/**
 * Apply application security headers to static asset responses while limiting
 * immutable caching strictly to successful, non-HTML, inventoried content-hashed
 * assets explicitly marked immutable by the asset store.
 */
export function applyStaticAssetHeaders(
  asset: Response,
  pathname: string,
  security: Headers | HeadersInit,
): Response {
  const assetHeaders = new Headers(asset.headers);
  const securityHeaders = new Headers(security);
  const upstreamCacheControl = asset.headers.get("cache-control");
  const contentType = (asset.headers.get("content-type") ?? "").toLowerCase();
  for (const [name, value] of securityHeaders) {
    if (name.toLowerCase() === "cache-control") continue;
    assetHeaders.set(name, value);
  }
  const allowImmutable =
    asset.status === 200 &&
    upstreamCacheControl === IMMUTABLE_STATIC_CACHE &&
    HASHED_STATIC_ASSET_PATH.test(pathname) &&
    !contentType.includes("text/html");
  assetHeaders.set(
    "cache-control",
    allowImmutable ? IMMUTABLE_STATIC_CACHE : "no-store",
  );
  return new Response(asset.body, {
    status: asset.status,
    statusText: asset.statusText,
    headers: assetHeaders,
  });
}

/** A file whose name carries its own digest is public and the same for everybody,
 * so nothing about the installation, the visitor or the chain is asked for it.
 * It comes only from this release's own list: a name from another release is a
 * plain 404, never the page and never another file. Undefined: not such a file. */
export async function releaseFile(
  request: Request,
  env: Pick<CommunityEnv, "ASSETS"> & Parameters<typeof headers>[0],
  origin: string,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if ((request.method !== "GET" && request.method !== "HEAD") || url.origin !== origin ||
    !HASHED_STATIC_ASSET_PATH.test(url.pathname)) return undefined;
  try {
    const file = await env.ASSETS.fetch(new Request(url.origin + url.pathname, { method: request.method }));
    return applyStaticAssetHeaders(file, url.pathname, headers(env));
  } catch (error) {
    logUnnamedError(request, error);
    return Response.json({ error: "community_service_unavailable" }, { status: 503, headers: headers(env) });
  }
}

type Web2InstalledOriginal = Awaited<ReturnType<typeof web2ApplicationOriginal>>;
/** The last activation proved for an installation. Its text and the signed
 * original, which nothing can change, decide it alone. */
const provedActivations = new WeakMap<Web2InstalledOriginal,
  { text: string; body: ReturnType<typeof web2PublishingActivationBody> }>();
export async function web2PublishingActivationEnvironment(
  env: CommunityEnv,
  original: Web2InstalledOriginal,
): Promise<CommunityEnv> {
  const activationText = env.WEB2_PUBLISHING_ACTIVATION_JSON;
  if (!activationText) {
    insist(original.record.body.publishingAttachmentDigest === env.WEB2_PUBLISHING_ATTACHMENT_SHA256,"web2_publishing_attachment_changed",503);
    return env;
  }
  let proved = provedActivations.get(original);
  if (proved?.text !== activationText) {
    const signed = object(JSON.parse(activationText));
    exact(signed,["schema","keyId","body","signature"]);
    await verifyNativeRecord(signed as unknown as import("../deploy/linux/installed-records.ts").SignedRecord<unknown>, original.trust, 503);
    proved = { text: activationText, body: web2PublishingActivationBody(signed.body, original.record.body) };
    provedActivations.set(original, proved);
  }
  const activation = proved.body, attachment = activation.attachment;
  return { ...env,
    OWNER_GRANT_JSON: JSON.stringify(attachment.selection.grant),
    OWNER_AUTHORIZATION_JSON: JSON.stringify(attachment.authorization),
    WEB2_PUBLISHING_ATTACHMENT_SHA256: attachment.digest,
    WEB2_PUBLISHING_ATTACHMENT_JSON: JSON.stringify(attachment),
    WEB2_PUBLISHING_SELECTION_SHA256: attachment.selection.selectionDigest,
    OWNER_GRANT_ADMISSION_REFERENCE: attachment.selection.admissionReference,
    // The signed plan-bound activation is the only authenticated post-registration
    // channel; absent the field, any legacy static binding is preserved untouched.
    ...(activation.managedProfileHash ? { MANAGED_PROFILE_HASH: activation.managedProfileHash } : {}),
  };
}
export async function communityFetch(
  request: Request, env: CommunityEnv, provided?: CommunityDependencies,
  /** What the server's entry has already read for this very request. */
  entry: { timing?: RequestTiming; original?: Web2InstalledOriginal; discussion?: SongDispatch; noRunningLiveCache?: boolean } = {},
): Promise<Response> {
  const timing = entry.timing ?? new RequestTiming();
  if ((env.PUBLIC_RESULTS || isMemberAction(request)) && request.method === "POST" && new URL(request.url).pathname === "/api/study/lessons") {
    const deployment = provided?.deployment ?? deploymentProfile(env),
      reading = isWeb2Deployment(deployment) && await openLessonReading(request, env.DB,
        { communityId: deployment.directoryProfile.communityId, origin: deployment.origin });
    if (reading) {
      const answer = await answerRequest(reading, env, provided, timing, entry.original, entry.discussion, entry.noRunningLiveCache),
        lesson = answer.ok ? (await answer.clone().json()) as { status?: unknown } | null : null;
      if (lesson?.status === "active") {
        const headers = new Headers(answer.headers);
        // Nothing began. The page may count what it asked beside this request.
        headers.set(openLessonHeader, "open");
        return new Response(answer.body, { status: answer.status, headers });
      }
    }
  }
  return answerRequest(request, env, provided, timing, entry.original, entry.discussion, entry.noRunningLiveCache);
}
async function answerRequest(
  request: Request, env: CommunityEnv, provided: CommunityDependencies | undefined,
  timing: RequestTiming, installed: Web2InstalledOriginal | undefined, discussion?: SongDispatch,
  noRunningLiveCache?: boolean,
): Promise<Response> {
  try {
    const deployment = provided?.deployment ?? deploymentProfile(env);
    let businessEnv = env;
    let images: CommunityImages | undefined;
    if (isWeb2Deployment(deployment) && env.NATIVE_APPLICATION_ORIGINAL_JSON) {
      const original = installed ?? await timing.measure("native_original", () => web2ApplicationOriginal(env));
      const draft = original.record.body.draft;
      if (draft.images) {
        insist(draft.enrollment.communityId === deployment.directoryProfile.communityId &&
          draft.enrollment.installationId === deployment.directoryProfile.installationId &&
          draft.origin === deployment.origin, "web2_native_original_changed", 503);
        images = draft.images;
      }
      businessEnv = await web2PublishingActivationEnvironment(env, original);
    }
    // Bind the verified activation before constructing the HTTP media factory.
    // Prizes, payouts and paying for a livestream wait for the safe block.
    const { pathname } = new URL(request.url);
    const practice = practising(request, env.DB, deployment.directoryProfile.communityId);
    const base = provided ?? dependencies(businessEnv, timing,
      /^\/api\/(?:operator\/)?rewards(?:\/|$)/.test(pathname) ||
        (paidLiveSelected(businessEnv) && livePaymentPath(request.method, pathname)) ? "settled" : "included",
      async () => takingAway(request) || runningBroadcast(request) || (await practice()) ||
        publicReading(request, env.DB, deployment.directoryProfile.communityId),
      keptAuthority(request),
      showsOnly(request) ? sameBlockReads : asksBeforePost(request) ? new SameBlockReads() : undefined,
      /^\/api\/(?:dance\/catalogue|media\/songs\/[^/]+\/preflight)$/.test(pathname));
    let actual = base;
    if (isWeb2Deployment(deployment)) {
      insist(!request.headers.has("X-Pirate-Native-Request"), "web2_native_profile_unqualified", 503);
      const path=new URL(request.url).pathname;
      insist(!web2ExcludedPath(path) || privatePracticeAllows(communityPrivatePractice(env,deployment),path) ||
        danceProductionAllows(env,path), "feature_unavailable", 404);
      if (!provided && env.NATIVE_APPLICATION_ORIGINAL_JSON && paidLiveSelected(businessEnv)) {
        actual = withInstalledPaidLive(path, businessEnv, base, config =>
          firstSongRuntime(businessEnv, config, freshAuthority(base, deployment), deployment, timing.chainCall));
      }
    }
    return timed(await nativeBusinessResponse({request,env:businessEnv,
      configuration:freshAuthority(actual, deployment),
      privateDance:actual.privateDance,
      business:()=>communityFetchBusiness(request,businessEnv,actual,Boolean(provided?.privateDance),timing,images,provided,discussion,noRunningLiveCache)}), pathname, timing);
  } catch(error) {
    if(error instanceof CommunityError)return timed(Response.json({...(error.details??{}),error:error.code},{status:error.status,headers:{"cache-control":"no-store"}}),new URL(request.url).pathname,timing);
    throw error;
  }
}
function checkSiteConfiguration(config: CommunityConfig, deployment: CommunityDeploymentProfile) {
  insist(
    config.communityId === deployment.directoryProfile.communityId &&
      config.app.origin === deployment.origin,
    "community_configuration_changed",
    503,
  );
  if (isWeb2Deployment(deployment)) insist(config.schema === "pirate.community-config/4" &&
    config.chainId === deployment.directoryProfile.chainId && config.directory === deployment.directoryProfile.directory &&
    config.communityKey === deployment.directoryProfile.communityKey && config.installationId === deployment.directoryProfile.installationId &&
    config.postsContract === deployment.posts.address, "community_configuration_changed", 503);
  lastController.set(deployment.directoryProfile.communityId, config.controller);
  return config;
}

/** The same fresh authority and runtime for direct and collected canonical questions. */
export function canonicalCatalog(env: CommunityEnv, config: CommunityConfig,
  timing = new RequestTiming(), ports = dependencies(env, timing, "included"), deployment = deploymentProfile(env)): CollectorPorts {
  const runtime = ports.releaseRuntime?.(config) ??
    firstSongRuntime(env, config, async check =>
      checkSiteConfiguration(await freshAuthority(ports, deployment)(check), deployment), deployment, timing.chainCall);
  insist(runtime.catalog, "canonical_community_unconfigured", 503);
  return runtime.catalog;
}

function freshAuthority(ports: CommunityDependencies, deployment: CommunityDeploymentProfile) {
  if (isWeb2Deployment(deployment)) insist(ports.freshConfiguration, "fresh_community_authority_required", 503);
  return ports.freshConfiguration??ports.configuration;
}
const TIMED = /^\/api\/(?:study|dance|rewards|operator\/rewards|media\/songs)\//;
/** Says how long the server took where the handler has not said it itself. */
function timed(response: Response, pathname: string, timing: RequestTiming) {
  if (response.status === 101 || !TIMED.test(pathname) || response.headers.has("server-timing")) return response;
  const headers = new Headers(response.headers);
  headers.set("server-timing", timing.header());
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
/** The name of the bot that is connected now. The page opens without it, so a
 * slow or missing answer only leaves the link out. */
async function connectedTelegramBot(env: CommunityEnv) {
  if (!env.TELEGRAM_SIGNUP_FREE || !env.COMMUNITY_TELEGRAM_SERVICE || env.TELEGRAM_BOT_TOKEN) return {};
  try {
    const active = await env.COMMUNITY_TELEGRAM_SERVICE.fetch(
      new Request("https://telegram.internal/v1/active", { signal: AbortSignal.timeout(1000) }),
    );
    return active.ok ? publicTelegram(((await active.json()) as { username?: unknown }).username) : {};
  } catch {
    return {};
  }
}
/** The part of /api/capabilities that decides nothing but what a page shows. */
const openingCapabilitiesPath = "/api/capabilities/opening";
function web2ExcludedPath(path: string) {
  return /^\/api\/public\/posts\/[^/]+\/karaoke(?:\/|$)/.test(path) ||
    ["/api/study", "/api/karaoke", "/api/learning", "/api/media", "/api/dance", "/api/member-name",
    "/api/rewards", "/api/operator/rewards", "/api/operator/song-alignment", "/api/community/join",
    "/api/public/study/results", "/api/public/karaoke/results", "/api/public/dance/verdicts",
    "/attempt", "/learning", "/study", "/karaoke"].some(prefix => path === prefix || path.startsWith(prefix+"/"));
}
function danceProductionAllows(env: CommunityEnv, path: string) {
  return !!env.DANCE_PRODUCTION_INPUTS &&
    ["/api/dance", "/api/media", "/api/public/dance/verdicts"].some(prefix => path === prefix || path.startsWith(prefix+"/"));
}
function privateKaraokePath(path: string) {
  return /^\/api\/public\/posts\/[^/]+\/karaoke(?:\/|$)/.test(path) ||
    ["/api/karaoke", "/karaoke", "/attempt", "/api/operator/song-alignment", "/api/public/karaoke/results"].some(
      (prefix) => path === prefix || path.startsWith(prefix + "/"),
    );
}
/** Everything from the invitation to the proof of payment. */
function livePaymentPath(method: string, path: string) {
  if (path.startsWith("/api/live/payer/")) return true;
  if (method === "POST") return path.startsWith("/api/live/setup") || path.startsWith("/api/live/payment-confirmation/") ||
    path.startsWith("/api/live/payment-progress/");
  return method === "GET" && (
    /^\/api\/live\/setup\/[a-f0-9-]{36}(?:\/payment-link)?$/.test(path) ||
    path === "/api/live/reserved-setup" ||
    path.startsWith("/api/live/payment-review/") ||
    path.startsWith("/api/public/live-payment/"));
}
function livePaymentSelected(env: CommunityEnv, ports: CommunityDependencies) {
  return paidLiveSelected(env) || "liveStartAdmission" in ports || "liveOrderQuote" in ports;
}

/** Why the host of a running broadcast was refused, for the operator. The path
 * names the broadcast and the file, and nothing here names a person. */
function logLiveRefusal(request: Request, error: unknown) {
  const { pathname } = new URL(request.url);
  if (!/^\/api\/live\/broadcast\/[a-f0-9-]{36}\/(?:resume|journal|heartbeat|end|file\/[A-Za-z0-9._-]{1,128})$/.test(pathname)) return;
  const known = error instanceof CommunityError;
  console.error(JSON.stringify({ level: "warn", event: "live_request_refused", method: request.method, path: pathname,
    status: known ? error.status : 503, code: known ? error.code : "unnamed_error" }));
}

async function communityFetchBusiness(
  request: Request,
  env: CommunityEnv,
  ports?: CommunityDependencies,
  callerProvidedDance?: boolean,
  /** The timer those dependencies record their chain calls in. */
  timing = new RequestTiming(),
  images?: CommunityImages,
  providedPorts?: CommunityDependencies,
  discussion?: SongDispatch,
  noRunningLiveCache?: boolean,
): Promise<Response> {
  const deployment=ports?.deployment??deploymentProfile(env);
  const web2 = isWeb2Deployment(deployment);
  const privatePractice=communityPrivatePractice(env,deployment);
  const hasProvidedDance = callerProvidedDance ?? !!ports?.privateDance;
  ports ??= dependencies(env, timing);
  let publicCors = false;
  ports = withWeb2Dance(env, deployment, privatePractice, ports);
  const url = new URL(request.url),
    visitor = !isInternalProbe(request, url.pathname, env),
    store = env.PUBLIC_RESULTS,
    security = headers(env),
    reply = (value: unknown, status = 200) => {
      if (publicCors) security.set("access-control-allow-origin", "*");
      security.set("date", new Date((ports.now ?? Date.now)()).toUTCString());
      security.set("server-timing", timing.header());
      return Response.json(value, { status, headers: security });
    };
  try {
    insist(url.origin === deployment.origin, "wrong_community_host", 403);
    // Before any chain read: these come only from the signed name and picture.
    const installFile = communityInstallFile(request, { name: env.COMMUNITY_NAME, avatar: images?.avatar }, security);
    if (installFile) return installFile;
    publicCors =
      (request.method === "GET" &&
        (url.pathname === "/.well-known/pirate-client.json" ||
          url.pathname === "/api/public/community" ||
          publicEngagement(url.pathname + url.search) ||
          url.pathname === "/api/public/songs" ||
          url.pathname === "/api/live/posts" ||
          url.pathname === "/api/feed")) ||
      ((request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === "/api/public/community/avatar.jpg" ||
          url.pathname === "/api/public/community/cover.jpg")) ||
      ((request.method === "GET" || request.method === "HEAD") &&
        /^\/api\/public\/posts\/(0x[0-9a-f]{64})(?:\/(audio|proof|artwork))?$/.test(
          url.pathname,
        ) &&
        !url.search);
    const danceProduction = web2 && danceProductionAllows(env,url.pathname);
    const privateDanceV2Route =
      web2 &&
      !danceProduction &&
      !!privatePractice?.activities.dance &&
      (hasProvidedDance || hasWeb2PrivateDanceV2Bindings(env)) &&
      (url.pathname === "/api/public/dance/verdicts" ||
        ["/api/dance", "/api/media"].some(
          (prefix) =>
            url.pathname === prefix || url.pathname.startsWith(prefix + "/"),
        ));
    const privateKaraokeRoute =
      web2 &&
      !!privatePractice?.activities.karaoke &&
      env.KARAOKE_SERVICE_MODE === "internal" &&
      !!env.KARAOKE_OPERATOR &&
      !!env.KARAOKE_OPERATOR_ADDRESS &&
      !!env.KARAOKE_OPERATOR_ORIGIN &&
      !!env.KARAOKE_SIGNER_PRIVATE_KEY &&
      !!env.STUDY_PRIVATE_V5_PROFILE &&
      !!env.SPEECH_ADMISSION_CONFIG &&
      !!env.SPEECH_BUDGET &&
      privateKaraokePath(url.pathname);
    const privateRewardsRoute =
      web2 &&
      !!privatePractice?.activities.rewards &&
      !!env.REWARDS_PROFILE_JSON &&
      ["/api/rewards", "/api/operator/rewards"].some(
        (prefix) =>
          url.pathname === prefix || url.pathname.startsWith(prefix + "/"),
      );
    insist(!web2 || !web2ExcludedPath(url.pathname) || privatePracticeAllows(privatePractice,url.pathname) ||
      danceProduction, "feature_unavailable", 404);
    // Explicit selection cannot route unfinished private Karaoke/Dance into
    // their historical public handlers when no private runtime is installed.
    if(web2 && !danceProduction && !privateDanceV2Route && !privateKaraokeRoute && !privateRewardsRoute && privatePracticeAllows(privatePractice,url.pathname) &&
      !["/api/study","/study","/api/public/study/results"].some(prefix=>url.pathname===prefix || url.pathname.startsWith(prefix+"/")))
      insist(false,"private_activity_runtime_unavailable",503);
    const policy = web2
      ? web2PolicyPage(url.pathname)
      : learningPolicyPage(
          url.pathname,
          !!env.STUDY_RESULTS_V4_CONTRACT,
        );
    if (policy) return policy;
    const context = {
      communityId: deployment.directoryProfile.communityId,
      origin: deployment.origin,
    };
    const publicReads = ports.publicReads ?? {
      client: megaethReadClient(undefined, deployment.rpcUrl),
      profile: publicPostsProfile(deployment),
    };
    const checkedConfiguration = (config: CommunityConfig) => checkSiteConfiguration(config, deployment);
    const configuration = async (fresh = false) =>
      checkedConfiguration(
        await (web2 && fresh ? freshAuthority(ports, deployment)() : ports.configuration()),
      );
    const board = web2 && /^\/api\/posts\/(0x[0-9a-f]{64})\/leaderboard$/.exec(url.pathname);
    // Song reads prove their song this way too, so the board shows no other.
    const boardAuthority = async (postId: string) => ports.launchLeaderboard ??
      (web2 ? await songBoardAuthority(env.DB, deployment, bytes32(postId), async id =>
        (await publicSongs(env.DB, await configuration(), publicReads, id)).length === 1) : undefined);
    if (web2 && board) {
      const authority = await boardAuthority(board[1]);
      insist(authority, "not_found", 404);
      insist(request.method === "GET", "method_not_allowed", 405);
      insist(!url.search && !request.body, "invalid_request", 400);
      const origin = request.headers.get("origin");
      insist(origin === null || origin === deployment.origin, "wrong_origin", 403);
      return reply(await launchSongBoard(request, env.DB, deployment, bytes32(board[1]),
        authority, ports.now ?? Date.now));
    }
    const streak = web2 &&
      /^\/api\/(?:study\/lessons\/([a-zA-Z0-9_-]{16,128})|karaoke\/tickets\/(0x[0-9a-f]{64}))\/streak$/.exec(url.pathname);
    if (web2 && streak) {
      insist(env.KARAOKE_OPERATOR_ADDRESS, "not_found", 404);
      insist(request.method === "GET", "method_not_allowed", 405);
      insist(!url.search && !request.body, "invalid_request", 400);
      const origin = request.headers.get("origin");
      insist(origin === null || origin === deployment.origin, "wrong_origin", 403);
      const now = ports.now ?? Date.now, session = await accountSession(request, env.DB, context, now());
      const operator = env.KARAOKE_OPERATOR_ADDRESS as Address;
      return reply(streak[1]
        ? await lessonStreak(env.DB, deployment, { operator }, session.wallet, streak[1], now)
        : await takeStreak(env.DB, deployment, { operator, issuer: (await configuration()).publisher },
          session.wallet, bytes32(streak[2]), now));
    }
    const hostAvailable = (wallet: string, sessionConfig: CommunityConfig | null) => {
      if (!livePaymentSelected(env, ports)) return isLiveHost(env, wallet);
      const owner = env.LIVE_PAID_OWNER;
      const reader = ports.liveStartAdmission;
      if (!sessionConfig || !owner || liveHostWallet(env) !== wallet.toLowerCase() ||
          reader?.owner !== owner || typeof reader.read !== "function" || typeof reader.confirm !== "function" ||
          typeof ports.liveOrderQuote !== "function" ||
          "LIVE_PAYMENT_STATUS" in env) return false;
      // Session discovery can offer checkout only with a matching writer.
      // Every host action still verifies the setup and purchase independently.
      try {
        return livePaidWriterMatches(ports.releaseRuntime?.(sessionConfig)?.liveTransport, env, owner);
      } catch {
        return false;
      }
    };
    const settledMember = async () => {
      insist(ports.settledConfiguration, "community_authority_unavailable", 503);
      const current = checkedConfiguration(await ports.settledConfiguration());
      insist(!ports.onlySlow?.(), "community_authority_unavailable", 503);
      return current;
    };
    const runningLiveMember = env.PUBLIC_RESULTS && env.LIVE_WAIT_UNTIL
      ? {
          peek: () => {
            const kept = peekRunningLiveConfiguration(env.PUBLIC_RESULTS!, context.communityId);
            return kept ? checkedConfiguration(kept) : undefined;
          },
          read: async () => checkedConfiguration(await runningLiveConfiguration(
            env.PUBLIC_RESULTS!, context.communityId, settledMember, env.LIVE_WAIT_UNTIL!)),
        }
      : undefined;
    if (web2 && url.pathname.startsWith(actionPrefix)) {
      const named = /^posts\/(0x[0-9a-f]{64})\/leaderboard$/.exec(url.pathname.slice(actionPrefix.length));
      const host = named ? await boardAuthority(named[1]) : undefined, now = ports.now ?? Date.now;
      return await namedAction(request, env.DB, deployment.planId, security, settledMember, now,
        (inner, options) => communityFetch(inner, env, providedPorts, { timing, discussion, ...options }),
        host && (async (postId, origin, recheck) => reply(await launchSongBoard(
          request, env.DB, deployment, bytes32(postId), host, now, { origin, recheck }))),
        runningLiveMember);
    }
    // Only the installed server passes a dispatch. A profile that is damaged,
    // uncertain or not admitted still counts as selected.
    const withoutComments = () => !!discussion && (!("SONG_ENGAGEMENT_PROFILE_JSON" in env) ||
      discussionTurnedOff(env.SONG_ENGAGEMENT_PROFILE_JSON, context.communityId, env.REWARDS_PROFILE_JSON));
    const engagement = web2 && /^\/api\/(public\/)?posts\/(0x[0-9a-f]{64})\/engagement$/.exec(url.pathname);
    if (engagement) {
      const postId = engagement[2], now = ports.now ?? Date.now;
      security.set("cache-control", "no-store");
      const run = async (verify?: SongVerification) => reply(await songEngagement(request, {
        db: env.DB, context, postId, now, verify,
        unselected: withoutComments(),
        upgradeHold: env.UPGRADE_HOLD,
        settled: settledMember,
        published: async () => {
          const current = await configuration(!engagement[1]);
          const records = await publicSongs(env.DB, current, publicReads, postId);
          insist(records.length === 1, "public_song_not_found", 404);
          const page = request.headers.get("origin");
          const pageApproved = !!ports.freshConfiguration && !!ports.settledConfiguration && !ports.onlySlow?.() &&
            (page === null || page === context.origin || memberAccess(current)?.origins.includes(page) === true);
          return { controller: current.controller, transaction: records[0].transactionHash, pageApproved };
        },
      }, !!engagement[1]));
      return await (discussion ? discussion(now, run) : run(songEngagementProvider(env, now)));
    }
    // The bot keeps the message first and works on it later, so taking it does
    // not wait for the chain.
    if (url.pathname === "/api/telegram/webhook" && !url.search) {
      insist(env.TELEGRAM_SIGNUP_FREE, "not_found", 404);
      return env.TELEGRAM_SIGNUP_FREE.getByName(context.communityId).fetch(
        request,
      );
    }
    // The broadcasts of /api/feed alone. An open page asks every few seconds,
    // and they are this server's own records, so no chain is read for them.
    if (url.pathname === "/api/live/posts") {
      insist(request.method === "GET", "method_not_allowed", 405);
      insist(!url.search, "invalid_request", 400);
      if (store && visitor) noteVisitor(store);
      return reply({
        schema: "pirate.community-live-posts/1",
        communityId: context.communityId,
        livePosts: await liveFeedPosts(env.DB, env.MEDIA, context.communityId, ports.now?.()),
      });
    }
    if (url.pathname === canonicalPath || url.pathname === communityPinSourcePath) {
      const local = url.pathname === communityPinSourcePath;
      insist(!local || env.COMMUNITY_PIN_SERVICE, "not_found", 404);
      insist(web2, "not_found", 404);
      // A read-only question about the song this process is posting may open on
      // the read that delivery opened with. Every later read here is live.
      const held = await runningDeliveryConfiguration(request, env.DB, context.communityId);
      const config = held ? checkedConfiguration(held) : await configuration(true);
      return communityCanonicalFetch(request, canonicalCatalog(env, config, timing, ports, deployment),
        local ? "community-pinner" : "managed", config);
    }
    if (
      ports.privateDance &&
      (url.pathname === "/api/media" ||
        url.pathname.startsWith("/api/media/") ||
        url.pathname.startsWith("/api/dance/") ||
        url.pathname === "/api/public/dance/verdicts")
    ) {
      // The history snapshot is this request's own authenticated read, so the
      // public feed and playback open with it instead of reading the same facts twice.
      const clipId =
        request.method === "GET" || request.method === "HEAD"
          ? /^\/api\/media\/([a-f0-9-]{36})\/playback$/.exec(url.pathname)?.[1]
          : undefined;
      // The one video a shared link names, proved as it is for playback.
      const linkedId =
        request.method === "GET" && url.pathname === "/api/media/feed"
          ? (url.searchParams.get("video") ?? undefined)
          : undefined;
      const isPublicClip = (id: string) =>
        new MediaRepository(env.DB, context.communityId).isPublicClip(id);
      const publicRead =
        privateDanceV2Route &&
        ((request.method === "GET" && url.pathname === "/api/media/feed") ||
          (clipId !== undefined && (await isPublicClip(clipId))));
      // A public clip that can be watched can be taken down, and its author can
      // find it. These open with a fresh read and keep every check of who asks.
      const removedId =
        request.method === "DELETE"
          ? /^\/api\/media\/([a-f0-9-]{36})$/.exec(url.pathname)?.[1]
          : request.method === "POST"
            ? /^\/api\/media\/([a-f0-9-]{36})\/revoke$/.exec(url.pathname)?.[1]
            : undefined;
      const publicControl =
        privateDanceV2Route &&
        ((request.method === "GET" && url.pathname === "/api/media") ||
          (removedId !== undefined && (await isPublicClip(removedId))));
      // Published verdicts open with a fresh read, as before.
      const verdictRead =
        privateDanceV2Route &&
        request.method === "GET" &&
        url.pathname === "/api/public/dance/verdicts";
      const withoutPolicy = publicRead || publicControl || verdictRead;
      if (store && visitor && publicRead) noteVisitor(store);
      let reused: ReusedClips | undefined;
      // Any clip id is looked up here first: one the community does not know is
      // answered without the chain, and a private one is left to the policy.
      if (privateDanceV2Route && (publicRead || clipId !== undefined) && env.PUBLIC_RESULTS) {
        const danceRuntime = ports.privateDance,
          clips = {
            store: env.PUBLIC_RESULTS,
            db: env.DB,
            communityId: context.communityId,
            configuration,
            reads: publicReads,
            runtime: async (config: CommunityConfig) => danceRuntime(config, true),
            renew: env.PUBLIC_RESULTS_RENEW === true,
            background: env.LIVE_WAIT_UNTIL ?? (() => {}),
          },
          limit = Number(url.searchParams.get("limit") ?? 20);
        try {
          const oneId = clipId ?? linkedId;
          if (oneId !== undefined) {
            if (visitor && (clipId !== undefined ? publicRead : await isPublicClip(oneId)))
              wakePublicPage(env, env.PUBLIC_RESULTS, `playback:${context.communityId}:${oneId}`, providedPorts);
            reused = await publicClip(clips, oneId, (ports.now ?? Date.now)());
          }
          // Only first pages are kept: a cursor comes from the reader. So does an
          // author, and one without a video here takes no place.
          else if (!url.searchParams.has("video") && !url.searchParams.has("cursor") && Number.isInteger(limit) && limit >= 1 && limit <= 50) {
            const author = url.searchParams.get("author") ?? undefined;
            if (visitor && author === undefined && limit === CLIPS)
              wakePublicPage(env, env.PUBLIC_RESULTS, `clips:${context.communityId}:${CLIPS}`, providedPorts);
            if (author === undefined || (await hasClips(clips, author)))
              reused = await publicClipFeed(clips, limit, author);
          }
        } catch (error) {
          const refusal = clipRefusal(request, error);
          refusal.headers.set("server-timing", timing.header());
          return refusal;
        }
      }
      const currentConfig =
        reused?.config ?? (await timing.measure("configuration", () => configuration(privateDanceV2Route && !publicRead)));
      if (privateDanceV2Route) {
        insist(
          canonical(communityPrivatePractice(env, deployment)) ===
            canonical(privatePractice),
          "dance_private_v2_runtime_changed",
          409,
        );
      }
      const runtime = await timing.measure("dance_runtime", async () => ports.privateDance!(currentConfig, withoutPolicy,
        privateDanceV2Route && !publicRead && url.pathname.startsWith("/api/media")));
      if (privateDanceV2Route && !withoutPolicy) {
        insist(
          runtime.privateV2 &&
            runtime.privateV2.policyHash ===
              privatePractice!.activities.dance!.policyHash,
          "dance_private_v2_runtime_required",
          503,
        );
      }
      const response = await timing.measure("dance_answer", () => runtime.fetch(request, context, security, reused?.reuse,
        (name, work) => timing.measure(name, work)));
      if (response) {
        if (publicRead || publicControl)
          response.headers.set("server-timing", timing.header());
        return response;
      }
    }
    const signInAvailable = () => !web2 || supportsOrdinarySignIn(context.origin);
    // Owner-only publishing has no creator connection; its service is never
    // contacted for status or capabilities under that policy.
    const creatorAvailable = async (known?: CommunityConfig) => {
      // A deployment carrying the owner grant never contacts the creator
      // service, before or after the owner policy is activated.
      if (web2 || env.OWNER_GRANT_JSON) return false;
      let config = known;
      if (!config)
        try {
          config = await configuration();
        } catch {
          // A registered deployment still reports its creator health
          // without the policy. Status only.
          return ports.creatorHealth();
        }
      return ownerOnly(config.policies.admission)
        ? false
        : ports.creatorHealth();
    };
    /** For a page only. A post proves the permission again, on its own reads. */
    const showOwner = async (runtime: FirstSongDriverPorts, config: CommunityConfig, wallet: string) => {
      const { ownerVerification, ownerAuthorization } = runtime,
        prove = (verification = ownerVerification) =>
          requireAuthorizedOwner(ownerAuthorization, config, wallet, undefined, verification);
      if (!ports.shownPermission || !ownerVerification) return prove();
      // Anybody else is refused by the signed text itself, without the chain.
      insist(ownerAuthorizationRecord(ownerAuthorization).authorization.ownerWallet === wallet.toLowerCase(),
        "owner_publication_only", 403);
      return ports.shownPermission((client) => prove({ ...ownerVerification, client }));
    };
    /** Whether the publishing service holds this grant, for a page only. Asked
     * beside the chain. Only a good answer is shared, and only for a moment. */
    const shownReleaseService = web2 && ports.shownPermission && env.PUBLIC_RESULTS &&
        request.method === "GET" && url.pathname === "/api/capabilities"
      ? (async () => {
          const store = env.PUBLIC_RESULTS!,
            grant = validateOwnerGrant(JSON.parse(env.OWNER_GRANT_JSON!)),
            key = `releaseservice:${hashJson([deployment.managedOrigin, grant.sha256, env.MANAGED_PROFILE_HASH ?? null,
              env.WEB2_PUBLISHING_SELECTION_SHA256 ?? null, env.OWNER_GRANT_ADMISSION_REFERENCE ?? null])}`,
            startedAt = store.now();
          if (store.peek<true>(key, RELEASE_SERVICE_SHARED_MS)) return true;
          const ready = await timing.measure("release_service", () => managedOwnerReleaseConfigured(env, grant, deployment));
          if (ready) store.put(key, true, startedAt);
          return ready;
        })().catch(() => false)
      : undefined;
    const checkReleaseReady = async (knownConfig?: CommunityConfig) => {
      const fresh = knownConfig === undefined;
      const config = fresh ? await configuration(true) : knownConfig;
      const currentConfig = fresh
        ? freshAuthority(ports, deployment)
        : () => Promise.resolve(config);
      const runtime =
        ports.releaseRuntime?.(config) ??
        firstSongRuntime(env, config, currentConfig, deployment, timing.chainCall);
      const checks: Promise<unknown>[] = [];
      if (ownerOnly(config.policies.admission)) {
        insist(runtime.release.ownerGrant, "owner_grant_unavailable", 503);
        const { ownerWallet } = runtime.release.ownerGrant;
        if (fresh)
          await requireAuthorizedOwner(runtime.ownerAuthorization, config, ownerWallet, undefined, runtime.ownerVerification);
        else checks.push(showOwner(runtime, config, ownerWallet));
      }
      if (fresh) {
        await runtime.checkServices();
        if (web2)
          insist(
            canonical(await configuration(true)) === canonical(config),
            "community_authority_changed",
            409,
          );
      } else {
        checks.push(shownReleaseService
          ? shownReleaseService.then((ready) => insist(ready, "release_service_unavailable", 503))
          : runtime.checkServices());
        await Promise.all(checks);
      }
      return { config, ports: runtime };
    };
    const ready = () => checkReleaseReady();
    const resolveDanceRuntime = async (knownConfig: CommunityConfig, onDegraded?: () => void) => {
      if (
        !ports.privateDance ||
        (web2 &&
          !hasProvidedDance &&
          env.DANCE_PRODUCTION_INPUTS === undefined &&
          (!privatePractice?.activities.dance || !hasWeb2PrivateDanceV2Bindings(env)))
      )
        return null;
      try {
        const runtime = await ports.privateDance(knownConfig);
        if (
          web2 &&
          privatePractice?.activities.dance &&
          !env.DANCE_PRODUCTION_INPUTS
        ) {
          insist(
            runtime.privateV2 &&
              runtime.privateV2.policyHash ===
                privatePractice.activities.dance.policyHash,
            "dance_private_v2_runtime_required",
            503,
          );
        }
        return runtime;
      } catch {
        onDegraded?.();
        return null;
      }
    };
    // Display only: whether this account sees release controls. The release
    // API checks the same authority again before every reservation and seal.
    const sessionPublisher = async (
      accountId: string,
      wallet: string,
      knownConfig?: CommunityConfig | null,
      onDegraded?: () => void,
    ) => {
      try {
        const config =
          knownConfig === undefined ? await configuration(true) : knownConfig;
        if (!config) return false;
        if (ownerOnly(config.policies.admission)) {
          const runtime =
            ports.releaseRuntime?.(config) ??
            firstSongRuntime(env, config, freshAuthority(ports,deployment),deployment, timing.chainCall);
          await showOwner(runtime, config, wallet);
          return true;
        }
        if (ownerCurated(config.policies.admission)) {
          await requireCuratedOwner(env.DB, config, wallet);
          return true;
        }
        // A registered release still needs an existing creator binding.
        return !!(await env.DB.prepare(
          "SELECT 1 FROM creator_bindings WHERE account_id=?",
        )
          .bind(accountId)
          .first());
      } catch (error) {
        if (!(error instanceof CommunityError && (
          error.code === "owner_publication_only" ||
          error.code === "owner_runtime_unconfigured" ||
          error.code === "owner_authorization_outside_window"
        ))) onDegraded?.();
        return false;
      }
    };
    // Display only: whether this account sees the controller Dance bootstrap
    // action on published songs. POST /api/dance/songs/:postId enforces
    // controller authority and runtime policy on every write.
    const sessionDanceBootstrap = async (
      wallet: string,
      knownConfig?: CommunityConfig | null,
      onDegraded?: () => void,
    ) => {
      try {
        const config =
          knownConfig === undefined ? await configuration(true) : knownConfig;
        if (
          !config ||
          typeof config.controller !== "string" ||
          wallet.toLowerCase() !== config.controller.toLowerCase()
        )
          return false;
        if (
          web2 &&
          (!privatePractice?.activities.dance ||
            env.DANCE_PRODUCTION_INPUTS !== undefined)
        )
          return false;
        const runtime = await resolveDanceRuntime(config, onDegraded);
        return Boolean(runtime?.privateV2);
      } catch {
        onDegraded?.();
        return false;
      }
    };
    if (
      url.pathname.startsWith("/api/rewards/") ||
      url.pathname.startsWith("/api/operator/rewards")
    ) {
      const profile = web2
        ? requirePrivateRewards(env, privatePractice)
        : (() => {
            insist(env.REWARDS_PROFILE_JSON, "rewards_not_configured", 503);
            return rewardProfile(env.REWARDS_PROFILE_JSON);
          })();
      const config = await configuration(web2);
      const danceRaw = env.DANCE_REWARD_SOURCE_JSON;
      const danceHash = env.DANCE_REWARD_SOURCE_SELECTION_HASH;
      insist(
        !!danceRaw === !!danceHash &&
          (!danceRaw ||
            (profile.mode === "live-testnet" &&
              env.REWARDS_RESULT_SOURCE_JSON)),
        "dance_reward_source_unavailable",
        503,
      );
      const categorical =
        danceRaw && danceHash
          ? (() => {
              const source = selectedDanceRewardSource(danceRaw, danceHash);
              return new Map([
                [
                  source.sourceHash,
                  canonicalDanceRewardSource({
                    db: env.DB,
                    source,
                    reads: publicReads,
                    configuration: config,
                  }),
                ],
              ]);
            })()
          : undefined;
      const web2LiveMegapotRpcUrl = web2
        ? validateWeb2RewardsPolicy(env, profile)
        : undefined;
      const web2RewardsMode =
        web2 &&
        (profile.mode === "simulated" || profile.mode === "live-testnet");
      const web2DanceRewardReader =
        web2RewardsMode &&
        privatePractice?.activities.dance?.kind === "private-v2" &&
        env.DANCE_PRIVATE_V2_SOURCE_JSON
          ? createCanonicalDanceV2RewardReaderFromEnv({
              sourceJson: env.DANCE_PRIVATE_V2_SOURCE_JSON,
              db: env.DB,
              config,
              reads: publicReads,
            })
          : undefined;
      const hasWeb2KaraokeRewards = Boolean(
        privatePractice?.activities.karaoke && env.KARAOKE_OPERATOR_ADDRESS,
      );
      const web2StudyRewardConfig =
        web2RewardsMode &&
        privatePractice?.activities.study?.kind === "private-v5" &&
        env.STUDY_RUNTIME === "private-v5" &&
        env.STUDY_PRIVATE_V5_PROFILE &&
        env.KARAOKE_OPERATOR_ADDRESS
          ? (() => {
              const studyProfile = privateStudyV5Profile(
                env,
                config.communityId,
              );
              const profileHash = digest(studyProfile) as Hex;
              insist(
                profileHash === privatePractice.activities.study.profileHash,
                "study_private_v5_runtime_required",
                503,
              );
              const operatorAddress =
                env.KARAOKE_OPERATOR_ADDRESS.toLowerCase() as Address;
              const signatureChainId = Number(
                env.KARAOKE_SIGNATURE_CHAIN_ID ??
                  env.KARAOKE_PAYMENT_CHAIN_ID ??
                  config.chainId,
              );
              const sourceHash = web2StudyRewardSourceHash({
                communityId: config.communityId,
                profileHash,
                operatorAddress,
                signatureChainId,
              });
              if (env.WEB2_REWARDS_STUDY_SOURCE_HASH !== undefined) {
                insist(
                  bytes32(env.WEB2_REWARDS_STUDY_SOURCE_HASH).toLowerCase() ===
                    sourceHash.toLowerCase(),
                  "study_reward_source_changed",
                  503,
                );
              }
              const operatorPorts: StudyOperatorPorts | undefined =
                env.KARAOKE_OPERATOR && env.KARAOKE_SIGNER_PRIVATE_KEY
                  ? {
                      binding: env.KARAOKE_OPERATOR,
                      issuerKey: env.KARAOKE_SIGNER_PRIVATE_KEY as Hex,
                      now: ports.now ?? Date.now,
                      authority: {
                        chainId: studyProfile.chainId,
                        communityId: studyProfile.communityId,
                        contract: studyProfile.contract,
                        operator: operatorAddress,
                      },
                    }
                  : undefined;
              return {
                sourceHash,
                profileHash,
                operatorAddress,
                signatureChainId,
                ...(operatorPorts
                  ? {
                      fetchResult: (lessonId: string) =>
                        fetchPrivateStudyV5Result(
                          operatorPorts,
                          lessonId,
                          async () => {},
                        ),
                    }
                  : {}),
              };
            })()
          : undefined;
      if (
        web2RewardsMode &&
        web2StudyRewardConfig === undefined &&
        env.WEB2_REWARDS_STUDY_SOURCE_HASH !== undefined
      ) {
        insist(false, "study_reward_source_changed", 503);
      }
      const web2RewardBaseInput =
        hasWeb2KaraokeRewards ||
        web2StudyRewardConfig !== undefined ||
        web2DanceRewardReader !== undefined
          ? {
              db: env.DB,
              config,
              profile,
              ...(hasWeb2KaraokeRewards
                ? {
                    operatorAddress:
                      env.KARAOKE_OPERATOR_ADDRESS!.toLowerCase() as Address,
                    signatureChainId: Number(
                      env.KARAOKE_SIGNATURE_CHAIN_ID ??
                        env.KARAOKE_PAYMENT_CHAIN_ID ??
                        config.chainId,
                    ),
                  }
                : {}),
              ...(web2StudyRewardConfig ? { study: web2StudyRewardConfig } : {}),
              ...(web2DanceRewardReader
                ? {
                    dance: {
                      sourceHash: web2DanceRewardReader.source.sourceHash,
                      reader: web2DanceRewardReader.reader,
                      reads: publicReads,
                    },
                  }
                : {}),
            }
          : undefined;
      const web2SimulatedSources =
        web2 &&
        profile.mode === "simulated" &&
        env.WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC !== undefined &&
        web2RewardBaseInput !== undefined
          ? web2SimulatedSongRewardSources({
              ...web2RewardBaseInput,
              prizeUsdcAtomic: env.WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC,
            })
          : undefined;
      const web2LiveTestnetSources =
        web2 &&
        profile.mode === "live-testnet" &&
        env.REWARDS_RESULT_SOURCE_JSON === undefined &&
        web2RewardBaseInput !== undefined
          ? web2LiveTestnetSongRewardSources({
              ...web2RewardBaseInput,
              megapotRpcUrl: web2LiveMegapotRpcUrl,
              ...(ports.rewards?.megapotFetch
                ? { megapotFetch: ports.rewards.megapotFetch }
                : {}),
            })
          : undefined;
      const chain = ports.rewards?.chain ?? rewardChain();
      // A payment already sent must settle, and balances must load, while the
      // Karaoke operator restarts. These routes read no drawing source. The
      // operator page and dispatch go on without one, but dispatch then only
      // cancels. Everything else still needs the operator.
      const group = profile.mode === "quicknet-6343";
      const withoutSources = group && (
        (request.method === "GET" && /^\/api\/(?:rewards\/(?:wallet|credits)|operator\/rewards\/winners)$/.test(url.pathname)) ||
        /^\/api\/operator\/rewards\/payments\/[^/]+\/(?:outcome|transaction|recover|reconcile|cancel)$/.test(url.pathname));
      const sourcesOptional = url.pathname === "/api/operator/rewards" ||
        url.pathname === "/api/operator/rewards/songs" ||
        url.pathname === "/api/operator/rewards/ready" ||
        /^\/api\/operator\/rewards\/payments\/[^/]+\/dispatch$/.test(url.pathname);
      // What paying an accepted claim needs. Only these go on after the
      // community changed its publisher.
      const paying = request.method === "POST" &&
        /^\/api\/operator\/rewards\/(?:payments(?:\/[^/]+\/dispatch)?|funding|audit|costs)$/.test(url.pathname);
      let sourcesError: unknown;
      const groupSources = group && !withoutSources
        ? await installedQuicknet(env, config, privatePractice, profile, ports, chain, paying)
          .catch((error: unknown) => {
            if (!sourcesOptional) throw error;
            sourcesError = error;
            return undefined;
          })
        : undefined;
      const sources = group ? groupSources :
        ports.rewards?.sources ??
        web2SimulatedSources ??
        web2LiveTestnetSources ??
        (profile.mode === "live-testnet" && env.REWARDS_RESULT_SOURCE_JSON
          ? liveRewardSources({
              db: env.DB,
              profile,
              sources: rewardResultSources(
                resultSource(env.REWARDS_RESULT_SOURCE_JSON, profile),
                env.REWARDS_RESULT_SUCCESSORS_JSON,
              ),
              config,
              reads: publicReads,
              categorical,
              ...(env.STUDY_GRADER_ACTIVATION
                ? {
                    studyActivation: validateStudyGraderActivation(
                      JSON.parse(
                        env.STUDY_GRADER_ACTIVATION,
                      ) as StudyGraderActivation,
                    ),
                  }
                : {}),
            })
          : undefined);
      const simulatedVeryEndpoints =
        web2 &&
        profile.mode === "simulated" &&
        (env.WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL !== undefined ||
          env.WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL !== undefined)
          ? (() => {
              insist(
                typeof env.WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL === "string" &&
                  typeof env.WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL === "string",
                "web2_simulated_very_endpoints_invalid",
                503,
              );
              const checkLocal = (raw: string) => {
                const parsed = new URL(raw);
                insist(
                  parsed.protocol === "https:" &&
                    (parsed.hostname === "127.0.0.1" ||
                      parsed.hostname === "localhost" ||
                      parsed.hostname.endsWith(".example") ||
                      parsed.hostname.endsWith(".test")),
                  "web2_simulated_very_endpoints_invalid",
                  503,
                );
                return raw;
              };
              return {
                bridge: checkLocal(env.WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL),
                verifier: checkLocal(
                  env.WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL,
                ),
              };
            })()
          : undefined;
      const verification =
        ports.rewards?.verification ??
        (web2 && profile.mode === "simulated"
          ? simulatedVeryEndpoints
            ? rewardVeryProvider(fetch, simulatedVeryEndpoints)
            : {
                assertConfigured() {
                  insist(false, "web2_simulated_very_endpoints_required", 503);
                },
                async open() {
                  insist(false, "web2_simulated_very_endpoints_required", 503);
                },
                async subject() {
                  insist(false, "web2_simulated_very_endpoints_required", 503);
                },
              }
          : rewardVeryProvider(ports.rewards?.veryFetch ?? fetch));
      const readChainCutoffTimestamp = () =>
        confirmedRewardTimestamp(
          {
            chainId: () => publicReads.client.getChainId(),
            safeTimestampSeconds: async () =>
              (
                await publicReads.client.getBlock({
                  blockTag: "safe",
                })
              ).timestamp,
          },
          profile.chainId,
        );
      const needsWeb2DanceClosureClock =
        web2 &&
        profile.mode === "simulated" &&
        ports.rewards?.confirmedCutoffTimestamp === undefined &&
        Boolean(web2DanceRewardReader || sources?.closure);
      const rewardSongs = async (which?: () => Promise<readonly string[]>) =>
        (await publicSongTitles(env.DB, config, publicReads, which)).map((song) => ({
          ...song,
          songKey: songKeyOf({
            chainId: config.chainId,
            posts: config.postsContract,
            communityId: config.communityId,
            postId: bytes32(song.postId),
          }),
        }));
      const result = await rewardsCommunityApi(
        request,
        {
          db: env.DB,
          profile,
          chain,
          verification,
          sources,
          ...(sourcesError === undefined ? {} : { sourcesError }),
          requireReleased: (work) => requireReleased(env, work),
          now: ports.now,
          confirmedCutoffTimestamp: groupSources ? readChainCutoffTimestamp :
            ports.rewards?.confirmedCutoffTimestamp ??
            (web2 && profile.mode === "simulated"
              ? () => Promise.resolve((ports.now ?? Date.now)())
              : ports.rewards
                ? undefined
                : readChainCutoffTimestamp),
          ...(needsWeb2DanceClosureClock
            ? {
                closureConfirmedCutoffTimestamp:
                  ports.rewards?.closureConfirmedCutoffTimestamp ??
                  readChainCutoffTimestamp,
              }
            : ports.rewards?.closureConfirmedCutoffTimestamp
              ? {
                  closureConfirmedCutoffTimestamp:
                    ports.rewards.closureConfirmedCutoffTimestamp,
                }
              : {}),
          songs:
            ports.rewards?.songs ??
            ((songKeys) => rewardSongs(songKeys && songsByKey(env.DB, config, songKeys))),
          olderSongs: async (after) => {
            const { page, next } = await olderSongPage(env.DB, config.communityId, after, 100);
            return { songs: page.length ? await rewardSongs(async () => page) : [], next };
          },
          songsEnd: () => newestSongsEnd(env.DB, config.communityId),
        },
        context,
        security,
      );
      insist(result, "reward_route_not_found", 404);
      return result;
    }
    if (request.method === "GET" && url.pathname === "/health") {
      const schema = await env.DB.prepare(
        "SELECT version FROM setup_schema WHERE version=1",
      ).first();
      insist(
        schema && /^0x[0-9a-f]{64}$/.test(env.APPLICATION_PROFILE_HASH),
        "application_schema_unavailable",
        503,
      );
      await ensureCommunityIdentity(env.DB, context);
      const creatorHealth = await creatorAvailable().catch(() => false);
      const publicReady = await readFirstSongReadiness({
        waitForSong: url.searchParams.get("firstSong") === "wait",
        env,
        deployment,
        provided: providedPorts,
        now: ports.now ?? Date.now,
        refresh: async () => {
          const refreshPorts = providedPorts ? ports : dependencies(env);
          const refreshPublicReads = refreshPorts.publicReads ?? {
            client: megaethReadClient(undefined, deployment.rpcUrl),
            profile: publicPostsProfile(deployment),
          };
          const currentConfig = checkedConfiguration(
            await refreshPorts.configuration(),
          );
          return checkFirstSongPublic(env.DB, currentConfig, refreshPublicReads);
        },
      });
      const danceOwnerContextExpiresAt =
        env.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT &&
        /^[1-9][0-9]{0,15}$/.test(env.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT)
          ? Number(env.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT)
          : undefined;
      return reply({
        schema: "pirate.community-application/1",
        planId: env.PLAN_ID,
        profileHash: env.APPLICATION_PROFILE_HASH,
        infrastructure: "provisioned",
        firstSong: publicReady.ready ? "ready" : "not_ready",
        firstSongRefreshing: publicReady.refreshing,
        firstSongCheck: publicReady.check,
        signIn: signInAvailable() ? "available" : "unavailable",
        creatorConnection: creatorHealth ? "available" : "unavailable",
        ...(danceOwnerContextExpiresAt !== undefined &&
        Number.isSafeInteger(danceOwnerContextExpiresAt)
          ? { danceOwnerContextExpiresAt }
          : {}),
      });
    }
    if (
      !url.pathname.startsWith("/api/") &&
      !url.pathname.startsWith("/.well-known/") &&
      url.pathname !== "/attempt"
    ) {
      insist(
        request.method === "GET" || request.method === "HEAD",
        "method_not_allowed",
        405,
      );
      let assetRequest = request;
      let assetPath = url.pathname;
      const livePage = /^\/posts\/([a-z0-9][a-z0-9-]{1,80})\/$/.exec(url.pathname);
      if (livePage) {
        const broadcast = await findLiveBroadcastBySlug(env.DB, env.MEDIA, context.communityId, livePage[1]!);
        if (broadcast) {
          assetRequest = new Request(url.origin + "/", request);
          assetPath = "/";
        }
      }
      const asset = await env.ASSETS.fetch(assetRequest);
      if (asset.ok && store && visitor) {
        noteVisitor(store);
        wakePublicPage(env, store, `songs:${context.communityId}`, providedPorts);
      }
      return applyStaticAssetHeaders(asset, assetPath, security);
    }
    const profileResponse = await communityProfilesApi(request, {
      db: env.DB,
      context,
      freshController: async () =>
        checkedConfiguration(await freshAuthority(ports, deployment)()).controller,
      unblockable: async () => [
        ...(env.REWARDS_PROFILE_JSON
          ? prizeWallets(web2RewardProfile(env.REWARDS_PROFILE_JSON))
          : await lastPrizeWallets(env.DB)),
        liveHostWallet(env) ?? "",
      ].filter(Boolean),
      publicPosts: async (authorId, page) => {
        const current = await configuration();
        return {
          communityId: current.communityId,
          posts: await publicAuthorSongs(env.DB, current, publicReads, authorId, page),
        };
      },
      now: ports.now,
      media: env.MEDIA,
      room: () => mediaRoom(env.COMMUNITY_PIN_SERVICE, context.origin),
    });
    if (profileResponse) {
      if (profileResponse.ok && store && visitor) noteVisitor(store);
      for (const [name, value] of security)
        profileResponse.headers.set(name, value);
      profileResponse.headers.set("cache-control", "no-store");
      if (url.pathname.startsWith("/api/profile/"))
        profileResponse.headers.set("vary", "Cookie");
      profileResponse.headers.set("server-timing", timing.header());
      return profileResponse;
    }
    const rewards = () => {
      try {
        if (web2) return requirePrivateRewards(env, privatePractice);
        return env.REWARDS_PROFILE_JSON ? rewardProfile(env.REWARDS_PROFILE_JSON) : null;
      } catch {
        return null; // The wallet offers no claims here either.
      }
    };
    if (url.pathname === "/api/notifications") {
      let mediaDiskPromise: Promise<MediaDisk | undefined> | undefined;
      const pinDisk = env.COMMUNITY_PIN_SERVICE
        ? () => (mediaDiskPromise ??= readMediaDisk(env.COMMUNITY_PIN_SERVICE, deployment.origin))
        : undefined;
      const listed = await communityNotificationsApi(request, {
        db: env.DB,
        context,
        rewards: rewards(),
        dance: web2 ? !!ports.privateDance : !!env.DANCE_PRODUCTION_INPUTS,
        comments: web2 && !withoutComments() ? async () => !await heldAfterReturn(env, "comments") : undefined,
        failing: () => runtimeState(env.PUBLIC_RESULTS ?? keptPublicAnswers).jobs.failing(),
        speechRefused: env.COMMUNITY_SPEECH_SERVICE
          ? async () => {
              const response = await env.COMMUNITY_SPEECH_SERVICE!.fetch(
                new Request("https://api.elevenlabs.io/status", {
                  method: "POST",
                  signal: AbortSignal.timeout(2_000),
                }),
              );
              if (response.status !== 200) return null;
              const { refusedAt } = (await response.json()) as { refusedAt?: unknown };
              return typeof refusedAt === "number" && Number.isSafeInteger(refusedAt) ? refusedAt : null;
            }
          : undefined,
        storagePlanFull: pinDisk
          ? async () => (await pinDisk())?.storagePlanFullAt ?? null
          : undefined,
        storageWaiting: pinDisk
          ? async () => (await pinDisk())?.storageWaitingAt ?? null
          : undefined,
        phoneCertificateLate: pinDisk
          ? async () => (await pinDisk())?.phoneCertificateLateAt ?? null
          : undefined,
        programRestarts: pinDisk
          ? async () => (await pinDisk())?.programRestarts ?? []
          : undefined,
        knownController: () => lastController.get(context.communityId),
        // While the chain cannot be read, its last known owner is still told so.
        controller: async () => (await configuration().catch((error: unknown) => {
          const controller = lastController.get(context.communityId);
          if (controller) return { controller };
          throw error;
        })).controller,
        publisher: async () => (await configuration()).publisher,
        now: ports.now,
      });
      for (const [name, value] of security) listed.headers.set(name, value);
      listed.headers.set("cache-control", "no-store");
      listed.headers.set("vary", "Cookie");
      listed.headers.set("server-timing", timing.header());
      return listed;
    }
    if (url.pathname === "/api/pirate-names" || url.pathname.startsWith("/api/pirate-names/")) {
      const proxyConfig =
        ports.pirateNamesProxy ??
        parsePirateNamesProxyEnv(
          env.PIRATE_NAMES_PROXY_CONFIG_JSON,
          env.PIRATE_NAMES_PROXY_SIGNING_KEY_PEM,
          context.communityId,
        );
      insist(proxyConfig, "not_found", 404);
      const proxyResponse = await pirateNamesCommunityProxyApi(request, {
        db: env.DB,
        context,
        proxyConfig,
        nowMs: ports.now,
      });
      if (proxyResponse) {
        for (const [name, value] of security)
          proxyResponse.headers.set(name, value);
        proxyResponse.headers.set("cache-control", "no-store");
        proxyResponse.headers.set("vary", "Cookie");
        proxyResponse.headers.set("server-timing", timing.header());
        return proxyResponse;
      }
      insist(false, "not_found", 404);
    }
    if (request.method === "GET" && url.pathname === "/api/session") {
      const session = await timing.measure("account", () =>
          accountSession(request, env.DB, context, undefined, { evenBlocked: true })),
        // None of these needs another one.
        [[creator, pendingConnection], sessionConfig] = await Promise.all([
          timing.measure("member_rows", () => Promise.all([
            env.DB.prepare(
              "SELECT evm_address,verified_at FROM creator_bindings WHERE account_id=?",
            )
              .bind(session.account_id)
              .first<{ evm_address: string; verified_at: number }>(),
            pendingCreatorConnection(env.DB, session),
          ])),
          timing.measure("configuration", () => configuration(true)).catch(() => null),
        ]);
      let sessionDegraded = false;
      const onDegraded = () => { sessionDegraded = true; };
      const [publisher, danceBootstrap] = ports.onlySlow?.()
        ? [false, false]
        : await Promise.all([
            sessionPublisher(session.account_id, session.wallet, sessionConfig, onDegraded),
            sessionDanceBootstrap(session.wallet, sessionConfig, onDegraded),
          ]);
      const liveHost = hostAvailable(session.wallet, sessionConfig);
      const view: CommunitySessionView = {
        authenticated: true,
        ...(sessionConfig && !ports.onlySlow?.() && !sessionDegraded
          ? { communityId: context.communityId }
          : {}),
        authorId: session.author_id,
        mossAddress: session.wallet,
        csrf: session.csrf_token,
        expiresAt: session.expires_at,
        expiresInMs: Math.max(0, session.expires_at - (ports.now ?? Date.now)()),
        creator: creator
          ? { evmAddress: creator.evm_address, verifiedAt: creator.verified_at }
          : null,
        pendingConnection,
        // Only a V4 community has public results by sign-in; no RPC
        // otherwise. With V4 configured, a failed configuration read is
        // "pending", never "unavailable", which would offer V3 enrollment.
        publicResults: web2 || !env.STUDY_RESULTS_V4_CONTRACT
          ? "unavailable"
          : await configuration().then(
              (config) =>
                publicResults(
                  env.DB,
                  session.account_id,
                  !!signInV4(env, config),
                ),
              () => "pending" as const,
            ),
        publisher,
        liveHost,
        ...(liveHost && paidLiveSelected(env) ? { livePaid: true } : {}),
        ...(sessionConfig?.controller.toLowerCase() === session.wallet.toLowerCase()
          ? { operator: true }
          : {}),
        sessionActions: [
          "logout-all",
          ...(!session.blocked && sessionConfig?.controller.toLowerCase() === session.wallet.toLowerCase()
            ? ["owner-moderation"]
            : []),
        ],
        ...(rewards()?.operatorWallet === session.wallet.toLowerCase()
          ? { rewardsOperator: true }
          : {}),
        ...(session.blocked ? { blocked: true as const } : {}),
        danceBootstrap,
      };
      return reply(view);
    }
    if (url.pathname === "/api/logout" || url.pathname === "/api/logout-all") {
      insist(request.method === "POST", "method_not_allowed", 405);
      const everywhere = url.pathname === "/api/logout-all";
      const session = await authenticatedWrite(request, env.DB, context, { evenBlocked: true });
      await (everywhere
        ? env.DB.prepare("DELETE FROM community_sessions WHERE account_id=? AND community_id=?")
            .bind(session.account_id, context.communityId)
        : env.DB.prepare("DELETE FROM community_sessions WHERE session_hash=?")
            .bind(session.session_hash)
      ).run();
      security.set("set-cookie", cookie("", 0));
      return reply(everywhere ? { signedOut: true, everywhere: true } : { signedOut: true });
    }
    if (
      request.method === "GET" &&
      url.pathname === "/api/public/configuration-diagnostics"
    )
      return reply({
        gateways: await configurationHealthFor(env.PUBLIC_RESULTS)(env.LIVE_WAIT_UNTIL),
      });
    if (url.pathname.startsWith("/api/moderation/inputs/"))
      return await serveInputCapability(
        request,
        env.DB,
        env.MEDIA,
        context.origin,
      );
    const songChanged = await songChangeApi(request, {
      db: env.DB,
      context,
      freshConfiguration: async () =>
        checkedConfiguration(await freshAuthority(ports, deployment)()),
      now: ports.now,
    });
    if (songChanged) {
      if ("withdrawn" in songChanged && songChanged.withdrawn && env.COMMUNITY_PIN_SERVICE && env.LIVE_WAIT_UNTIL) {
        env.LIVE_WAIT_UNTIL((async () => {
          const c = await configuration();
          await removeWithdrawnSongPins(
            env.DB,
            context.communityId,
            () => firstSongRuntime(env, c, freshAuthority(ports, deployment), deployment).release,
            ports.now?.(),
          );
        })().catch((error: unknown) => {
          const code =
            error instanceof CommunityError
              ? error.code
              : error instanceof Error && error.message
                ? error.message
                : "withdrawn_song_pin_removal_failed";
          console.error(JSON.stringify({ level: "error", event: "withdrawn_song_pin_removal_failed", code }));
        }));
      }
      return reply(songChanged);
    }
    const returned = await returnReleaseApi(request, env, {
      context,
      freshController: async () =>
        checkedConfiguration(await freshAuthority(ports, deployment)()).controller,
      rewards: () => {
        const practice = communityPrivatePractice(env, deployment);
        if (!practice?.activities.rewards) return null;
        const profile = requirePrivateRewards(env, practice);
        return new RewardStore(env.DB, profile);
      },
      withoutComments: withoutComments(),
      now: ports.now,
    });
    if (returned) return reply(returned);
    if (url.pathname === "/api/operator/owner-curated") {
      insist(request.method === "POST" && !url.search, "not_found", 404);
      requestOrigin(request, context.origin);
      const signed = await jsonBody(request, 256 * 1024),
        config = await configuration();
      // Only the current controller's exact-job signature authorizes adoption.
      // A creator cookie and an ordinary resume never grant this authority.
      const result = await adoptCuratedPublication(
        env.DB,
        env.MEDIA,
        signed,
        config,
      );
      await env.JOBS.send({
        jobId: String((signed.amendment as Record<string, unknown>).jobId),
      });
      return reply(result);
    }
    if (url.pathname === "/api/operator/song-alignment") {
      insist(request.method === "POST" && !url.search, "not_found", 404);
      requestOrigin(request, context.origin);
      // Only the community controller's short-lived signed request buys the
      // one forced alignment of a published lyric revision.
      const signed = await jsonBody(request, 16 * 1024);
      const alignmentConfig = await configuration();
      if (web2) requirePrivateKaraoke(env, alignmentConfig, privatePractice);
      const requestDigest = hashJson(signed),
        speech = alignmentSpeech(env, `alignment:${requestDigest}`, requestDigest);
      try {
        const aligned = await runSongAlignment(
          env.DB,
          env.MEDIA,
          alignmentConfig,
          publicReads,
          signed,
          {
            apiKey: env.ALIGNMENT_ELEVENLABS_API_KEY ?? env.ELEVENLABS_API_KEY,
            speechService: env.COMMUNITY_SPEECH_SERVICE,
            transport: ports.alignmentTransport,
            now: ports.now,
            beforeSend: speech.beforeSend,
            ...(isWeb2Deployment(deployment)
              ? {
                  verification: {
                    client: publicReads.client,
                    currentConfiguration: freshAuthority(ports, deployment),
                    now: () => Math.floor((ports.now?.() ?? Date.now()) / 1000),
                    maxSafeBlockAgeSeconds: BigInt(
                      deployment.freshness.maxSafeBlockAgeSeconds,
                    ),
                  },
                }
              : {}),
          },
        );
        await speech.settle(aligned.state);
        return reply(aligned);
      } catch (error) {
        await speech.abandon();
        throw error;
      }
    }
    const liveStarted = performance.now();
    let writer: FirstSongDriverPorts["liveTransport"];
    let paidStart: LiveStartAdmission | undefined;
    if (livePaymentPath(request.method, url.pathname) && livePaymentSelected(env, ports)) {
      // Refuses by name while the registration is not safe. Some of these
      // routes read no configuration of their own, or hide why it failed.
      await ports.awaitsSafe?.();
      // Select before resolving authority. Runtime fallback cannot grant a free start.
      const owner = env.LIVE_PAID_OWNER;
      const host = env.LIVE_HOST_WALLET?.trim().toLowerCase();
      const reader = ports.liveStartAdmission;
      const address = /^0x(?!0{40}$)[0-9a-f]{40}$/;
      insist(typeof owner === "string" && address.test(owner) && host && address.test(host) &&
        owner !== host && !("LIVE_SWARM_POSTAGE_BATCH_ID" in env) &&
        reader && reader.owner === owner && typeof reader.read === "function",
        "live_paid_reader_unavailable", 503);
      paidStart = {
        owner,
        ...(reader.confirm ? { confirm: reader.confirm.bind(reader) } : {}),
        ...(reader.unpaid ? { unpaid: reader.unpaid.bind(reader) } : {}),
        ...(reader.paymentSeen ? { paymentSeen: reader.paymentSeen.bind(reader) } : {}),
        ...(reader.canOffer ? { canOffer: reader.canOffer.bind(reader) } : {}),
        async read(binding) {
          const purchase = await reader.read(binding);
          // Check after each asynchronous observation, including the final
          // pre-insert read. A closed writer can no longer admit this order.
          if (!purchase || purchase.owner !== owner || purchase.hostWallet !== host) return null;
          return livePaidWriterMatches(writer, env, purchase.owner) ? purchase : null;
        },
      };
    }
    // A broadcast that runs waits for no chain read. What starts one, or decides
    // about money, always makes its own.
    const running = web2 && runningBroadcast(request);
    const runningOrFresh = async () => {
      const store = web2 ? env.PUBLIC_RESULTS : undefined;
      if (!store || noRunningLiveCache || (running && !env.LIVE_WAIT_UNTIL)) return configuration(true);
      if (running) return checkedConfiguration(await runningLiveConfiguration(
        store, context.communityId, () => configuration(true), env.LIVE_WAIT_UNTIL!));
      const startedAt = store.now(), config = await configuration(true);
      keepForRunningLive(store, config, startedAt);
      return config;
    };
    // Ending one only takes away. It needs the writer and nothing of the chain.
    const endWriter = running && request.method === "POST" && url.pathname.endsWith("/end")
      ? ports.liveWriter ?? (ports.releaseRuntime ? undefined : () => configuredSwarmLiveTransport(env) ?? undefined)
      : undefined;
    const live = await communityLiveApi(request, env, context, reply, async () => {
      if (endWriter) return { ports: { liveTransport: endWriter() } };
      const config = await timing.measure("live_configuration", runningOrFresh);
      const runtime =
        ports.releaseRuntime?.(config) ??
        firstSongRuntime(env, config, freshAuthority(ports,deployment),deployment, timing.chainCall);
      writer = runtime.liveTransport;
      return { ports: runtime };
    }, ports.now, paidStart, ports.liveOrderQuote, async () =>
      checkedConfiguration(await freshAuthority(ports, deployment)()).controller).catch((error: unknown) => {
      logLiveRefusal(request, error);
      throw error;
    });
    if (live) {
      // Include the time to read the playlist or segment. Binary responses
      // bypass reply(), and JSON replies were created before this measurement.
      timing.record("live_request", performance.now() - liveStarted);
      live.headers.set("server-timing", timing.header());
      return live;
    }
    const release = await communityReleaseApi(
      request,
      env,
      context,
      ready,
      reply,
      async()=>{
        // Authenticated owned uncertain jobs may wake original reconciliation.
        // Their driver enforces live eligibility only at NEW-effect boundaries.
        const config=await configuration(true),runtime=ports.releaseRuntime?.(config) ?? firstSongRuntime(env,config,freshAuthority(ports,deployment),deployment, timing.chainCall);
        if(web2) insist(canonical(await configuration(true))===canonical(config),"community_authority_changed",409);
        return {config,ports:runtime};
      },
      async () => !!(await ports.awaitsSafe?.()),
      async (post) => !!ports.publicReads && postGone(env.DB, ports.publicReads.client, post),
      async () => {
        if (!web2 || !privatePractice?.activities.karaoke) return false;
        try {
          requirePrivateKaraoke(env, await configuration(), privatePractice);
          return true;
        } catch {
          return false;
        }
      },
    );
    if (release) return release;
    // A loopback challenge can prove that a just restarted process loaded
    // its signed files while the directory is still confirming. Never send
    // provisional evidence to the public cache or use it for a capability.
    const pendingConfiguration = async () => {
      const client = ports.publicReads?.client;
      if (!web2 || !client) return;
      const pending = await includedWeb2Configuration({
        env, deployment, client, transport: communityIpfsTransport(deployment), cache: setupConfigurationBytes,
        privatePractice, dancePolicy: config => resolveWeb2PrivateDanceV2Inputs(env, config, publicReads)?.policy,
      });
      if (pending) checkedConfiguration(pending.config);
      return pending;
    };
    // Caddy replaces this value with its socket peer. It never trusts
    // forwarding headers. The upstream itself listens only on loopback.
    const localSetup = request.headers.get("X-Pirate-Setup-Peer") === "loopback";
    const setupNonce = localSetup ? request.headers.get("X-Pirate-Setup-Nonce") : null;
    if (request.method === "GET" && url.pathname === "/api/capabilities" &&
        setupNonce && /^[a-f0-9]{64}$/.test(setupNonce) && env.WEB2_PUBLISHING_ACTIVATION_JSON &&
        request.headers.get("X-Pirate-Setup-Attachment") === env.WEB2_PUBLISHING_ATTACHMENT_SHA256) {
      const pending = await pendingConfiguration();
      if (pending) {
        const { config, plan, log } = pending;
        security.set("cache-control", "no-store");
        return reply({ error: "community_registration_confirming", proof: hashJson({
          nonce: setupNonce, draftDigest: hashJson(plan.draft),
          attachment: env.WEB2_PUBLISHING_ATTACHMENT_SHA256,
          configurationSha256: hashJson(config),
          activationTransactionHash: config.configurationRevision === 2 ? log.transactionHash : null,
          study: Boolean(privatePractice?.activities.study),
          karaoke: Boolean(privatePractice?.activities.karaoke),
          dance: Boolean(privatePractice?.activities.dance),
        }) }, 503);
      }
    }
    const readbackConfiguration = async () => {
      try {
        return checkedConfiguration(await (ports.settledConfiguration ?? ports.configuration)());
      } catch (error) {
        if (!web2 || !env.NATIVE_APPLICATION_ORIGINAL_JSON) throw error;
        const client = ports.publicReads?.client;
        insist(client, "community_authority_unavailable", 503);
        const profile = parseWeb2ProfileDocument(deployment.directoryProfile);
        insist(
          (await client.getChainId()) === profile.chainId,
          "wrong_application_chain",
          503,
        );
        // A signed setup probe tests vacancy on this chain now. A stale
        // unregistered snapshot must never override a current assignment.
        const head = await client.getBlock({ blockTag: "latest" }),
          now = BigInt(Math.floor(Date.now() / 1000));
        insist(
          typeof head.number === "bigint" &&
            typeof head.hash === "string" &&
            typeof head.timestamp === "bigint" &&
            head.timestamp <= now &&
            now - head.timestamp <=
              BigInt(deployment.freshness.maxSafeBlockAgeSeconds),
          "community_authority_unavailable",
          503,
        );
        const [code, unknown] = await Promise.all([
          client.getCode({ address: profile.directory, blockNumber: head.number! }),
          client.readContract({
            address: profile.directory,
            abi: directoryV3Abi,
            functionName: "getCommunity",
            args: [profile.communityId],
            blockNumber: head.number!,
          }).then(
            () => false,
            (cause: unknown) => {
              const reverted = cause instanceof BaseError
                ? cause.walk((part) => part instanceof ContractFunctionRevertedError)
                : null;
              if (
                reverted instanceof ContractFunctionRevertedError &&
                reverted.data?.errorName === "UnknownCommunity"
              )
                return true;
              throw cause;
            },
          ),
        ]);
        const recheck = await client.getBlock({ blockNumber: head.number! });
        insist(
          unknown === true &&
            code !== undefined &&
            keccak256(code) === profile.directoryCodeHash &&
            recheck.hash === head.hash,
          "community_authority_unavailable",
          503,
        );
        const original = await web2ApplicationOriginal(env),
          plan = original.record.body;
        insist(
          plan.enrollment.schema ===
            "pirate.linux-web2-installation-authorization/1" &&
            plan.draft.enrollment.enrollmentId ===
              url.searchParams.get("enrollmentId") &&
            recoverableWeb2Registration(plan.draft),
          "community_authority_unavailable",
          503,
        );
        return plan.draft.configuration;
      }
    };
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/pirate-community.json"
    ) {
      const nonce = url.searchParams.get("nonce");
      const target = request.headers.get("X-Pirate-Setup-Revision");
      if (target && !localSetup) return reply({error:"installation_readback_unavailable"}, 503);
      const pending = target && nonce && /^0x[a-f0-9]{64}$/.test(nonce)
        ? await pendingConfiguration().catch(() => undefined) : undefined;
      if (pending) insist(target === hashJson(pending.config),
        "installation_readback_unavailable", 503);
      const config = pending?.config ?? await readbackConfiguration();
      if (!nonce) return reply(config);
      insist(
        config.schema === "pirate.community-config/4" &&
          /^0x[0-9a-f]{64}$/.test(nonce) &&
          url.searchParams.get("communityId") === config.communityId &&
          url.searchParams.get("installationId") === config.installationId &&
          /^0x[0-9a-f]{64}$/.test(url.searchParams.get("enrollmentId") ?? ""),
        "installation_readback_unavailable",
        404,
      );
      const web2Config = config as Web2CommunityConfig,
        original = await web2ApplicationOriginal(env),
        plan = original.record.body;
      insist(
        plan.draft.enrollment.enrollmentId ===
          url.searchParams.get("enrollmentId"),
        "installation_readback_unavailable",
        404,
      );
      const message = installationReadbackMessage({
        enrollmentId: url.searchParams.get("enrollmentId") as Hex,
        config: web2Config,
        nonce: nonce as Hex,
        installation: {
          generation: plan.generation,
          planId: plan.planId,
          durableScope: plan.durableScope,
          releaseArtifactDigest: plan.releaseArtifactDigest as Hex,
          releaseSourceDigest: plan.releaseSourceDigest as Hex,
          targetDigest: plan.targetDigest,
          hostFingerprint: plan.hostFingerprint,
        },
      });
      let signature: Hex;
      try {
        signature = await privateKeyToAccount(
          env.COMMUNITY_PUBLISHER_PRIVATE_KEY as Hex,
        ).signTypedData(installationReadbackTypedData(web2Config, message, !!pending));
      } catch {
        throw new CommunityError("installation_readback_unavailable", 503);
      }
      insist(
        privateKeyToAccount(env.COMMUNITY_PUBLISHER_PRIVATE_KEY as Hex).address.toLowerCase() ===
          web2Config.publisher,
        "installation_readback_unavailable",
        503,
      );
      const proof = { schema: "pirate.web2-installation-readback/1", ...message, signature };
      if (pending) {
        security.set("cache-control", "no-store");
        return reply({ error: "community_registration_confirming", proof }, 503);
      }
      return reply({
        schema: "pirate.web2-installation-readback-response/1",
        configuration: config,
        proof,
      });
    }
    if (store && visitor) {
      noteVisitor(store);
      if (request.method === "GET") {
        if (url.pathname === "/api/feed" || url.pathname === "/api/public/community")
          wakePublicPage(env, store, `songs:${context.communityId}`, providedPorts);
        else if (url.pathname === "/.well-known/pirate-client.json" || url.pathname === openingCapabilitiesPath)
          wakePublicPage(env, store, `configuration:${context.communityId}`, providedPorts);
      }
    }
    const audioPostId =
      web2 &&
      env.PUBLIC_RESULTS &&
      (request.method === "GET" || request.method === "HEAD") &&
      !url.search &&
      !request.headers.has("X-Pirate-Setup-Nonce")
        ? /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/audio$/.exec(url.pathname)?.[1]
        : undefined;
    let config: CommunityConfig;
    let songs: Awaited<ReturnType<typeof publicSongFeed>> | undefined;
    let keptAudio: ProvedSongAudio | undefined;
    const freshAttempt = ports.freshPublicAttempt
      ? () => {
          const next = ports.freshPublicAttempt!();
          return {
            configuration: async () => checkedConfiguration(await next.configuration()),
            reads: next.reads,
          };
        }
      : undefined;
    const kept =
      web2 && env.PUBLIC_RESULTS && request.method === "GET"
        ? {
            store: env.PUBLIC_RESULTS,
            communityId: context.communityId,
            configuration,
            reads: publicReads,
            attempt: freshAttempt,
            renew: env.PUBLIC_RESULTS_RENEW === true,
            background: env.LIVE_WAIT_UNTIL ?? (() => {}),
          }
        : undefined;
    if (audioPostId) {
      keptAudio = await publicSongAudio(
        {
          store: env.PUBLIC_RESULTS!,
          db: env.DB,
          communityId: context.communityId,
          configuration,
          reads: publicReads,
          attempt: freshAttempt,
          background: env.LIVE_WAIT_UNTIL ?? (() => {}),
        },
        audioPostId,
      );
    }
    const expected = web2 && env.PUBLIC_RESULTS && request.method === "POST" && url.pathname === "/api/study/lessons"
      ? expectedAuthority(env.PUBLIC_RESULTS, context.communityId) : undefined;
    const lessonSong = expected && songAhead({ request, db: env.DB, context, reads: publicReads, expected });
    // What the page shows beside its songs, and needs no chain.
    const aside = kept && url.pathname === "/api/public/community"
      ? Promise.all([
          liveFeedPosts(env.DB, env.MEDIA, context.communityId, ports.now?.()).catch(() => undefined),
          connectedTelegramBot(env),
        ])
      : undefined;
    if (kept && (url.pathname === "/api/feed" || url.pathname === "/api/public/community"))
      songs = await publicSongFeed({ ...kept, db: env.DB });
    // Unattended .eth IPNS renewal checks its own running page over loopback
    // TLS through Caddy. Serve client bootstrap from the verified signed
    // deployment and configured mirrors without reading the chain so a chain
    // outage cannot let the .eth page expire, while keeping all mirror, origin,
    // communityId and active-refusal checks intact.
    if (
      web2 &&
      localSetup &&
      request.method === "GET" &&
      url.pathname === "/.well-known/pirate-client.json" &&
      request.headers.get("X-Pirate-Ens-Mirror") === "1"
    ) {
      insist(!store?.refused(`configuration:${context.communityId}`), "community_configuration_changed", 503);
      const boot: CommunityClientConfig = {
        schema: "pirate.community-client-config/1",
        communityId: deployment.directoryProfile.communityId,
        canonicalOrigin: deployment.origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: configuredMirrors(env.COMMUNITY_MIRRORS_JSON),
      };
      return reply(boot);
    }
    const keptOpening = kept && ["/.well-known/pirate-client.json", openingCapabilitiesPath].includes(url.pathname)
      ? await publicOpening(kept) : undefined;
    config = keptAudio?.config ?? songs?.config ?? keptOpening?.config ?? await configuration();
    const named = web2 && !url.search && /^\/api\/named\/(challenge|verify|session|logout|logout-all)$/.exec(url.pathname);
    if (named && config.schema === "pirate.community-config/4" && config.app.memberOrigins?.length &&
        config.configurationRevision > 2) insist(false, "named_member_revision_unsupported", 409);
    if (named && memberAccess(config)) {
      return await namedMember(request, named[1], env.DB, deployment.planId, security, reply,
        settledMember, ports.verifyLogin, ports.now ?? Date.now, sessionPublisher,
        (wallet, settled) => hostAvailable(wallet, settled)
          ? { liveHost: true, ...(paidLiveSelected(env) && { livePaid: true }) } : {});
    }
    /** The Dance runtime this release installed, or null when its inputs do
     * not verify. */
    const danceRuntime = () => resolveDanceRuntime(config);
    /** Whether people can still watch public videos when that runtime is null.
     * Watching needs no Dance policy; posting, takes and reviews do. */
    const watchesWithoutPolicy = async () => {
      if (
        !web2 ||
        !ports.privateDance ||
        env.DANCE_PRODUCTION_INPUTS ||
        !privatePractice?.activities.dance ||
        !(hasProvidedDance || hasWeb2PrivateDanceV2Bindings(env))
      )
        return false;
      try {
        return (await ports.privateDance(config, true)).hasPublicPosting;
      } catch {
        return false;
      }
    };
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/pirate-client.json"
    ) {
      const dance = await danceRuntime();
      const access = web2 ? memberAccess(config) : undefined;
      const boot: CommunityClientConfig = {
        ...(access && { memberAccess: { ...access, authority: hashJson([deployment.planId, config]) } }),
        schema: "pirate.community-client-config/1",
        communityId: config.communityId,
        canonicalOrigin: config.app.origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: configuredMirrors(env.COMMUNITY_MIRRORS_JSON),
        ...((dance ? dance.hasPublicPosting : await watchesWithoutPolicy()) ? { publicVideo: true } : {}),
      };
      return reply(boot);
    }
    if (request.method === "GET" && ["/api/capabilities", openingCapabilitiesPath].includes(url.pathname)) {
      // What a page needs to open: no chain read of its own, and nothing about
      // posting or money. Those stay off here until /api/capabilities says so.
      // The same while the chain is only slow: practice goes on, and the page
      // is told to ask again for the rest.
      const waiting = !!ports.onlySlow?.(),
        forOpening = waiting || url.pathname === openingCapabilitiesPath;
      let releaseReady = false;
      const checkRelease = async () => {
        try {
          await checkReleaseReady(config);
          releaseReady = true;
        } catch {
          /* Fail closed while a required peer is unavailable. */
        }
      };
      let publicVideo = false, publicVideoPublishing = false;
      let danceCapability: CommunityCapabilities["dance"] | undefined;
      let danceSongs: CommunityCapabilities["danceSongs"] | undefined;
      const checkDance = async () => {
        const runtime = await danceRuntime();
        if (!runtime) {
          // publicVideoPublishing stays false: people watch, nobody posts.
          publicVideo = await watchesWithoutPolicy();
          return;
        }
        // The entry point is account-wide. The selected song and member
        // authority are checked again before a public release.
        publicVideo = runtime.hasPublicPosting;
        publicVideoPublishing = !forOpening && publicVideo && runtime.media.publishingAvailable();
        try {
          const exceptions = runtime.privateV2?.songExceptions();
          exceptions?.catch(() => {});
          const candidate = await runtime.danceCapability(false);
          if (candidate) danceCapability = candidate;
          const songs = await exceptions;
          if (songs?.off.length || songs?.unsupported.length) danceSongs = songs;
        } catch {
          /* Fail closed when Dance inputs do not verify. */
        }
      };
      let privateRewards=false;
      const checkRewards = async () => {
        if (!web2 || !privatePractice?.activities.rewards) return;
        try {
          const selected = requirePrivateRewards(env, privatePractice);
          if (selected.mode === "quicknet-6343") {
            validateWeb2RewardsPolicy(env, selected);
            await installedQuicknet(env, await configuration(true), privatePractice, selected, ports);
          }
          privateRewards = true;
        }
        catch { /* Fail closed when Web2 rewards runtime inputs do not verify. */ }
      };
      const [creatorConnection] = forOpening
        ? await Promise.all([false, checkDance()])
        : await Promise.all([
            creatorAvailable(config),
            checkDance(),
            checkRelease(),
            checkRewards(),
          ]);
      // Which wallet page to open, never whether a prize may be claimed or paid.
      // Both answers say the same: Rewards that are chosen and not working now
      // still have their wallet, whose balance and Send need none of them. Where
      // the settings themselves are refused, that wallet has no balance to read:
      // the member keeps the plain one, with their address and Receive.
      let rewardsPage = !web2 && !!env.REWARDS_PROFILE_JSON;
      if (web2 && privatePractice?.activities.rewards) {
        try { validateWeb2RewardsPolicy(env, requirePrivateRewards(env, privatePractice)); rewardsPage = true; }
        catch { /* No profile that the wallet's own read would accept. */ }
      }
      let privateStudy=false;
      if(web2 && privatePractice?.activities.study) {
        try { requirePrivateStudy(env,config,privatePractice); privateStudy=true; }
        catch { /* A selected but unavailable runtime never falls back to V4. */ }
      }
      let privateKaraoke=false;
      if(web2 && privatePractice?.activities.karaoke) {
        try { requirePrivateKaraoke(env,config,privatePractice); privateKaraoke=true; }
        catch { /* Fail closed when private Karaoke runtime inputs do not verify. */ }
      }
      const withoutKaraoke = privateKaraoke
        ? await songsWithoutKaraoke(env.DB, config.communityId, (ports.now ?? Date.now)()).catch(() => [])
        : [];
      // From the same configuration read, so it asks the chain for nothing more.
      const shareOrigin = keptOpening ? keptOpening.shareOrigin
        : await publicReads?.shareOrigin?.().catch(() => undefined);
      const capabilities: CommunityCapabilities = {
        ...(shareOrigin ? { shareOrigin } : {}),
        ...(web2 ? {membership: false} : {}),
        ...(publicVideo ? { publicVideo: true, publicVideoPublishing } : {}),
        ...(danceCapability ? { dance: danceCapability } : {}),
        ...(danceSongs ? { danceSongs } : {}),
        ...(withoutKaraoke.length ? { songsWithoutKaraoke: withoutKaraoke } : {}),
        ...((!web2 && !forOpening && env.REWARDS_PROFILE_JSON) || privateRewards ? { rewards: true } : {}),
        ...(rewardsPage ? { rewardsPage: true as const } : {}),
        study: web2 ? privateStudy : studyAvailable(env, config),
        ...(privateStudy ? {studyRuntime:"private-v5" as const} : {}),
        schema: "pirate.community-capabilities/1",
        signIn: signInAvailable(),
        ...((!web2 && env.KARAOKE_SERVICE_MODE === "internal") || privateKaraoke
          ? { learningServiceMode: "internal" as const }
          : {}),
        // The learning documents of the community's actual version, for the
        // site footer: exercise surfaces carry no links in any mode. A V4
        // sign-in accepts them; a V3 community's enrollment did.
        ...(!web2 && signInV4(env, config)
          ? {
              learningPolicy: {
                version: 4 as const,
                termsUrl: learningV4Disclosure.termsUrl,
                privacyUrl: learningV4Disclosure.privacyUrl,
              },
            }
          : !web2 && env.STUDY_RESULTS_V3_CONTRACT?.toLowerCase() ===
              config.learningRecords.toLowerCase()
            ? {
                learningPolicy: {
                  version: 3 as const,
                  termsUrl: learningV3Disclosure.termsUrl,
                  privacyUrl: learningV3Disclosure.privacyUrl,
                },
              }
            : {}),
        creatorConnection,
        upload: releaseReady,
        publication: releaseReady,
        policyVersion: config.policies.admission.version,
        ...(waiting && url.pathname !== openingCapabilitiesPath ? { waiting: true as const } : {}),
      };
      return reply(capabilities);
    }
    if (url.pathname === "/attempt") {
      insist(
        web2 && privatePractice?.activities.karaoke,
        "feature_unavailable",
        404,
      );
      requirePrivateKaraoke(env, config, privatePractice);
      insist(request.method === "GET", "method_not_allowed", 405);
      insist(
        request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          Boolean(url.searchParams.get("ticketId")) &&
          Boolean(url.searchParams.get("proof")),
        "invalid_karaoke_socket_request",
        400,
      );
      insist(env.KARAOKE_OPERATOR, "karaoke_unavailable", 503);
      const from = request.headers.get("origin");
      if ((from && from !== context.origin) || /^[a-f0-9]{64}$/.test(url.searchParams.get("proof") ?? ""))
        return env.KARAOKE_OPERATOR.fetch(await namedSocket(request, env.DB, deployment.planId, settledMember, ports.now ?? Date.now));
      // The socket has its ticket's key and no session, so its owner is asked here.
      const owner = await env.DB.prepare(
        `SELECT ${isBlocked("json_extract(owner.value,'$.accountId')")} AS blocked FROM karaoke_state owner WHERE owner.key=?`,
      )
        .bind("karaokeTicketOwner:" + url.searchParams.get("ticketId"))
        .first<{ blocked: number }>();
      // Ticket ids are public, so this is the operator's answer for an old ticket.
      insist(!owner?.blocked, "expired_ticket", 400);
      return env.KARAOKE_OPERATOR.fetch(
        new Request(`http://operator/attempt${url.search}`, request),
      );
    }
    if (url.pathname === "/api/public/study/results") {
      insist(request.method === "GET", "method_not_allowed", 405);
      insist(web2, "feature_unavailable", 404);
      requirePrivateStudy(env, config, privatePractice);
      const studyProfile = privateStudyV5Profile(env, config.communityId);
      return reply(
        await readPublicStudyResults({
          db: env.DB,
          communityId: config.communityId,
          profileHash: digest(studyProfile) as Hex,
          wallet: url.searchParams.get("wallet"),
          postId: url.searchParams.get("postId"),
        }),
      );
    }
    if (url.pathname === "/api/public/karaoke/results") {
      insist(request.method === "GET", "method_not_allowed", 405);
      insist(web2, "feature_unavailable", 404);
      requirePrivateKaraoke(env, config, privatePractice);
      insist(
        env.KARAOKE_OPERATOR_ADDRESS &&
          /^0x[0-9a-fA-F]{40}$/.test(env.KARAOKE_OPERATOR_ADDRESS),
        "karaoke_unavailable",
        503,
      );
      const sigChainId = Number(
        env.KARAOKE_SIGNATURE_CHAIN_ID ?? env.KARAOKE_PAYMENT_CHAIN_ID ?? config.chainId,
      );
      return reply(
        await readPublicKaraokeResults({
          db: env.DB,
          communityId: config.communityId,
          operatorAddress: env.KARAOKE_OPERATOR_ADDRESS.toLowerCase() as Address,
          signatureChainId: sigChainId,
          wallet: url.searchParams.get("wallet"),
          postId: url.searchParams.get("postId"),
        }),
      );
    }
    const avatarUrl = "/api/public/community/avatar.jpg";
    const coverUrl = "/api/public/community/cover.jpg";
    if (url.pathname === avatarUrl || url.pathname === coverUrl) {
      insist(request.method === "GET" || request.method === "HEAD", "method_not_allowed", 405);
      const encoded = url.pathname === avatarUrl ? images?.avatar : images?.cover;
      insist(encoded && !url.search, "not_found", 404);
      security.set("content-type", "image/jpeg");
      // The .eth page reads both pictures from another origin, without cookies.
      security.set("access-control-allow-origin", "*");
      const body = request.method === "HEAD" ? null : Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      return new Response(body, { headers: security });
    }
    if (url.pathname === "/api/public/songs") {
      insist(request.method === "GET", "method_not_allowed", 405);
      const after = url.searchParams.get("after");
      insist(after && url.search === `?after=${after}`, "invalid_request", 400);
      const { page, next } = await olderSongPage(env.DB, config.communityId, bytes32(after), 20);
      const older: CommunitySongPage = {
        schema: "pirate.community-songs/1",
        communityId: config.communityId,
        posts: page.length
          ? (await publicSongViewsAt(env.DB, config, publicReads, false, "posted", async () => page)).views
          : [],
        next,
      };
      return reply(older);
    }
    if (request.method === "GET" && url.pathname === "/api/public/community") {
      const [posts, [livePosts, telegram]] = await Promise.all([
        songs?.posts ?? publicSongViews(env.DB, config, publicReads, "posted"),
        // The page opens without it, and its next read of the feed has it.
        aside ?? Promise.all([
          liveFeedPosts(env.DB, env.MEDIA, config.communityId, ports.now?.()).catch(() => undefined),
          connectedTelegramBot(env),
        ]),
      ]);
      const older = songs ? songs.older : await newestSongsEnd(env.DB, config.communityId);
      return reply({
        communityId: config.communityId,
        name: env.COMMUNITY_NAME,
        ...publicReport(env.PUBLIC_REPORT_URL),
        ...telegram,
        ...(images?.avatar ? { avatarUrl } : {}),
        ...(images?.cover ? { coverUrl } : {}),
        description: "Songs released by this community.",
        lang: "en",
        dir: "ltr",
        revision: 1,
        posts,
        ...(older ? { older } : {}),
        livePosts,
      });
    }
    if (request.method === "GET" && url.pathname === "/api/feed") {
      const [livePosts, telegram] = await Promise.all([
        liveFeedPosts(env.DB, env.MEDIA, config.communityId, ports.now?.()).catch(() => undefined),
        connectedTelegramBot(env),
      ]);
      const posts = songs?.posts ?? (await publicSongViews(env.DB, config, publicReads, "posted"));
      const older = songs ? songs.older : await newestSongsEnd(env.DB, config.communityId);
      const feed: CommunityFeed = {
        schema: "pirate.community-feed/1",
        communityId: config.communityId,
        posts,
        ...(older ? { older } : {}),
        ...(livePosts ? { livePosts } : {}),
        ...telegram,
      };
      return reply(feed);
    }
    const referenceAudio = await publicReferenceAudioResource(
      request,
      env.MEDIA,
      env.DB,
      config,
      publicReads,
      env,
    );
    if (referenceAudio) return referenceAudio;
    const songResourceMatch =
      web2 && env.PUBLIC_RESULTS
        ? /^\/api\/public\/posts\/(0x[0-9a-f]{64})(?:\/(audio|proof|artwork))?$/.exec(url.pathname)
        : null;
    const songResourceStartedAt = songResourceMatch ? env.PUBLIC_RESULTS!.now() : 0;
    let publicResource: Response | null;
    try {
      publicResource = await publicSongResource(
        request,
        env.DB,
        config,
        publicReads,
        keptAudio,
      );
    } catch (error) {
      if (
        songResourceMatch &&
        env.PUBLIC_RESULTS &&
        !keptAudio &&
        !env.PUBLIC_RESULTS.unreachable(error) &&
        error instanceof CommunityError &&
        error.code === "public_song_not_found"
      ) {
        retireSongAudio(
          env.PUBLIC_RESULTS,
          context.communityId,
          songResourceMatch[1]!,
          songResourceStartedAt,
        );
      }
      throw error;
    }
    if (publicResource) {
      publicResource.headers.set("server-timing", timing.header());
      return publicResource;
    }
    const karaokePorts = {
      env,
      db: env.DB,
      config,
      reads: publicReads,
      now: ports.now,
    };
    const keptSongs = songProofs(env);
    const timed = /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/karaoke$/.exec(
      url.pathname,
    );
    if (timed) {
      insist(request.method === "GET" && !url.search, "method_not_allowed", 405);
      if (web2) {
        requirePrivateKaraoke(env, config, privatePractice);
        await checkKaraokeReadiness(env.DB, env, config, timed[1] as Hex, (ports.now ?? Date.now)());
      }
      const proved = keptSongs && memberReading(request)
        ? provedSong(keptSongs, env.DB, config, publicReads) : undefined;
      return reply(await publishedKaraoke(env.DB, config, publicReads, timed[1] as Hex, false, proved));
    }
    const instrumental =
      /^\/api\/karaoke\/posts\/(0x[0-9a-f]{64})\/instrumental$/.exec(
        url.pathname,
      );
    if (instrumental) {
      insist(
        request.method === "GET" && !url.search,
        "method_not_allowed",
        405,
      );
      if (web2) requirePrivateKaraoke(env, config, privatePractice);
      await accountSession(request, env.DB, context);
      const stem = await instrumentalResponse(
          env.DB,
          env.MEDIA,
          config,
          instrumental[1] as Hex,
          request.headers.get("range"),
        ),
        stemHeaders = new Headers(stem.headers);
      for (const [name, value] of security)
        if (name !== "cache-control") stemHeaders.set(name, value);
      stemHeaders.set("server-timing", timing.header());
      return new Response(stem.body, {
        status: stem.status,
        headers: stemHeaders,
      });
    }
    if (url.pathname === "/api/karaoke/attempt") {
      insist(request.method === "GET", "method_not_allowed", 405);
      if (web2) requirePrivateKaraoke(env, config, privatePractice);
      const session = await accountSession(request, env.DB, context);
      insist(
        request.headers.get("x-study-account")?.toLowerCase() ===
          session.wallet.toLowerCase(),
        "study_account_changed",
        409,
      );
      const requestPorts = withKaraokeRequestSession(
        karaokePorts,
        request,
        context,
        session,
      );
      await requestPorts.requestSession.check(session);
      const view = await karaokeAttempt(
        requestPorts,
        session,
        bytes32(url.searchParams.get("postId")),
      );
      return await requestPorts.requestSession.expose(session, () => {
        if (view.state === "open")
          insist(
            Math.floor((ports.now ?? Date.now)() / 1000) <
              view.ticket.body.expiresAt,
            "karaoke_reservation_expired",
            409,
          );
        return reply(view);
      });
    }
    const privateStudyRoute=web2 && url.pathname.startsWith("/api/study/");
    const privateHistory=privateStudyRoute && request.method==="POST" &&
      /^\/api\/study\/lessons\/[a-zA-Z0-9_-]{16,128}\/history$/.test(url.pathname);
    let studyAdmissionLost=false;
    const currentPrivateStudy=()=>{
      if(canonical(communityPrivatePractice(env,deployment)) !== canonical(privatePractice)) studyAdmissionLost=true;
      insist(!studyAdmissionLost,"study_private_v5_runtime_changed",409);
      // Exporting saved private work needs no live speech/operator runtime.
      // The exact history adapter still enforces session, CSRF and D1 guards.
      if(!privateHistory) requirePrivateStudy(env,config,privatePractice);
    };
    if(privateStudyRoute) currentPrivateStudy();
    const shownSong = privateStudyRoute && keptSongs && memberReading(request)
      ? provedSong(keptSongs, env.DB, config, publicReads)
      : lessonSong && ((postId: string) => lessonSong(postId, config));
    const { liveConfiguration } = ports;
    let confirmed: Promise<void> | undefined;
    const confirmAuthority = privateStudyRoute && liveConfiguration && memberReading(request)
      ? () => (confirmed ??= (async () => {
          insist(canonical(checkedConfiguration(await liveConfiguration())) === canonical(config),
            "community_authority_changed", 409);
        })())
      : undefined;
    const study = await (privateStudyRoute ? studyV5PrivateHttp : studyCommunityApi)(
      request,
      { ...karaokePorts, env, ...(shownSong ? { provedSong: shownSong } : {}), ...(confirmAuthority ? { confirmAuthority } : {}) },
      context,
      security,
      ...(privateStudyRoute ? [currentPrivateStudy] as const : []),
    );
    if (study) return study;
    if (url.pathname.startsWith("/api/")) {
      insist(request.method === "POST", "method_not_allowed", 405);
      requestOrigin(request, context.origin);
      const body = await jsonBody(request);
      if (url.pathname === "/api/auth/challenge") {
        const loginAt = (ports.now ?? Date.now)();
        const v4 = web2 ? undefined : await publicationSignInAtLogin(
          env,
          env.DB,
          body.address,
          signInV4(env, config),
        );
        // SIWE keeps the wall clock. A V4 sign-in's issuedAt comes from the
        // application's own clock, backdated by at most a minute for wallet
        // clocks behind it and never to or before the account's last
        // withdrawal. If it is ahead of the chain, the operator answers
        // sign_in_not_yet_valid and the relay is retried.
        return reply(
          await loginChallenge(env.DB, context, body.address, loginAt, v4),
        );
      }
      if (url.pathname === "/api/auth/verify") {
        const verified = await loginVerify(
          env.DB,
          context,
          text(body.id, 64),
          text(body.signature, 32768),
          web2 ? (address, proof, signature) => {
            insist(!readSignInMessageV4(proof), "learning_sign_in_unavailable", 403);
            return ports.verifyLogin(address, proof, signature);
          } : ports.verifyLogin,
          (ports.now ?? Date.now)(),
        );
        // The V4 sign-in is only stored: it is relayed when the learner
        // first starts Study or Karaoke work, never at login.
        security.set("set-cookie", verified.cookie);
        return reply({ authenticated: true, csrf: verified.csrf });
      }
      const session = await authenticatedWrite(request, env.DB, context);
      if (url.pathname.startsWith("/api/karaoke/")) {
        if (web2) requirePrivateKaraoke(env, config, privatePractice);
        insist(
          request.headers.get("x-study-account")?.toLowerCase() ===
            session.wallet.toLowerCase(),
          "study_account_changed",
          409,
        );
      }
      if (url.pathname === "/api/karaoke/history")
        return reply(await karaokeHistory(karaokePorts, session, body));
      if (url.pathname === "/api/karaoke/enrollments") {
        insist(!web2, "enrollment_unavailable", 409);
        return reply(await karaokeEnrollments(karaokePorts, session));
      }
      if (url.pathname === "/api/karaoke/enrollment/revoke") {
        insist(!web2, "enrollment_unavailable", 409);
        return reply(
          await karaokeRevokeEnrollment(karaokePorts, session, body),
        );
      }
      if (url.pathname === "/api/karaoke/enrollment") {
        // V4 learning records: the sign-in is the permission, so the V3
        // enrollment request and signature are refused. Listing and stopping
        // an earlier V3 enrollment stay available.
        insist(!web2 && !v4LearningRecords(env, config), "enrollment_unavailable", 409);
        return reply(await karaokeEnrollment(karaokePorts, session, body));
      }
      // A withdrawal, in settings or found on chain, closes the account's
      // open Study lessons in this community.
      const endStudyLessons = async () => {
        if (studyAvailable(env, config))
          await liveStudy({ ...karaokePorts, env }, session).endForWithdrawal();
      };
      // V4 account settings; never reached from an exercise.
      if (
        ports.linkedAuthority &&
        [
          "/api/learning/public-results/off",
          "/api/learning/public-results/on",
        ].includes(url.pathname)
      ) {
        if (url.pathname.endsWith("/off") && body.signature === undefined)
          return reply(
            await turnOffPublicResults(
              env,
              env.DB,
              config,
              session,
              body,
              (ports.now ?? Date.now)(),
            ),
          );
        const kind = url.pathname.endsWith("/off")
          ? ("off" as const)
          : ("on" as const);
        const action = await ports.linkedAuthority.action(
          session,
          body,
          kind,
          (ports.now ?? Date.now)(),
        );
        return reply(
          await connectedPublicResultsAction(
            env.DB,
            action,
            ports.linkedAuthority.ports,
          ),
        );
      }
      if (url.pathname === "/api/learning/public-results/off")
        return reply(
          await turnOffPublicResults(
            env,
            env.DB,
            config,
            session,
            body,
            (ports.now ?? Date.now)(),
          ),
        );
      if (url.pathname === "/api/learning/public-results/on")
        return reply(await turnOnPublicResults(env, env.DB, config, session));
      if (url.pathname === "/api/karaoke/tickets") {
        const requestPorts = withKaraokeRequestSession(
          karaokePorts,
          request,
          context,
          session,
        );
        await requestPorts.requestSession.check(session);
        const issued = await karaokeTicket(
          requestPorts,
          session,
          body,
          endStudyLessons,
        );
        return await requestPorts.requestSession.expose(session, () => {
          insist(
            Math.floor((ports.now ?? Date.now)() / 1000) <
              issued.ticket.body.expiresAt,
            "karaoke_reservation_expired",
            409,
          );
          return reply(issued);
        });
      }
      if (url.pathname === "/api/karaoke/purchases")
        return reply(await karaokePurchase(karaokePorts, session, body));
      if (url.pathname === "/api/karaoke/consent") {
        insist(!web2, "consent_unavailable", 409);
        return reply(await karaokeConsent(karaokePorts, session, body));
      }
      if (
        url.pathname === "/api/creator/connect" ||
        url.pathname === "/api/creator/complete"
      ) {
        // The connection code is preserved for the deferred integration; an
        // owner deployment refuses it before contacting the creator service.
        insist(!env.OWNER_GRANT_JSON, "creator_connection_unavailable", 503);
        insist(await ports.creatorHealth(), "creator_service_unavailable", 503);
        insist(
          /^0x[0-9a-f]{64}$/i.test(env.COMMUNITY_PUBLISHER_PRIVATE_KEY),
          "community_publisher_unavailable",
          503,
        );
        const service = {
          config,
          transport: ports.creatorTransport,
          publisher: privateKeyToAccount(
            env.COMMUNITY_PUBLISHER_PRIVATE_KEY as Hex,
          ),
        };
        if (url.pathname.endsWith("/connect"))
          return reply(await beginCreatorConnection(env.DB, session, service));
        return reply(
          await completeCreatorConnection(
            env.DB,
            session,
            service,
            text(body.connectionId, 36),
            text(body.state, 43),
          ),
        );
      }
      insist(false, "release_processing_unavailable", 503);
    }
    insist(
      request.method === "GET" || request.method === "HEAD",
      "method_not_allowed",
      405,
    );
    const asset = await env.ASSETS.fetch(request);
    return applyStaticAssetHeaders(asset, url.pathname, security);
  } catch (error) {
    if (!(error instanceof CommunityError || error instanceof StudyError))
      logUnnamedError(request, error);
    if (error instanceof CommunityError && error.code === "public_result_busy")
      security.set("retry-after", "5");
    return reply(
      {
        ...(error instanceof CommunityError && error.details
          ? error.details
          : {}),
        error:
          error instanceof CommunityError || error instanceof StudyError
            ? error.code
            : "community_service_unavailable",
      },
      error instanceof CommunityError || error instanceof StudyError
        ? error.status
        : 503,
    );
  }
}
type ScheduledLiveRecovery = { deadlineMs: number; signal?: AbortSignal };
async function recoverLivePublications(env: CommunityEnv, scheduled?: ScheduledLiveRecovery) {
  const config = publicationConfiguration(env);
  if (!config) return;
  const transport = createSwarmLiveTransport(env.DB, env.MEDIA, config, {
    recoverOnStart: false,
    releaseRecoveredLease: true,
    ...(scheduled ? { scheduledPrivate: scheduled } : {}),
  });
  try {
    await transport.recover();
  } finally {
    transport.close();
  }
}
/** The days for the song leaderboards, from results that members have finished. */
async function countWeb2LaunchDays(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
) {
  const activities = communityPrivatePractice(env, deployment)?.activities;
  if (!isWeb2Deployment(deployment) || !activities || !env.KARAOKE_OPERATOR_ADDRESS) return;
  // Results are checked against the site's own chain, and a refusal is final. A site
  // that signs for another chain does not count, instead of losing every day.
  if (Number(env.KARAOKE_SIGNATURE_CHAIN_ID ?? config.chainId) !== config.chainId) return;
  await countLaunchDays(env.DB, deployment, {
    operator: env.KARAOKE_OPERATOR_ADDRESS as Address,
    ...(activities.karaoke ? { issuer: config.publisher } : {}),
    dance: !!activities.dance,
  }, ports.now);
}
/** Study recovery and Study Rewards of a Web2 community. */
async function maintainWeb2Study(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
) {
  const privatePractice=communityPrivatePractice(env,deployment);
  if(privatePractice?.activities.study) {
    requirePrivateStudy(env,config,privatePractice);
    await recoverStudyLessons({env,db:env.DB,config,reads:ports.publicReads ?? {
      client:megaethReadClient(undefined,deployment.rpcUrl),profile:publicPostsProfile(deployment),
    },now:ports.now});
    if (
      privatePractice.activities.study.kind === "private-v5" &&
      env.STUDY_RUNTIME === "private-v5" &&
      env.STUDY_PRIVATE_V5_PROFILE &&
      env.KARAOKE_OPERATOR &&
      env.KARAOKE_OPERATOR_ADDRESS &&
      env.KARAOKE_SIGNER_PRIVATE_KEY
    ) {
      try {
        const studyProfile = privateStudyV5Profile(env, config.communityId);
        const profileHash = digest(studyProfile) as Hex;
        if (profileHash === privatePractice.activities.study.profileHash) {
          const operatorAddress =
            env.KARAOKE_OPERATOR_ADDRESS.toLowerCase() as Address;
          const signatureChainId = Number(
            env.KARAOKE_SIGNATURE_CHAIN_ID ??
              env.KARAOKE_PAYMENT_CHAIN_ID ??
              config.chainId,
          );
          const operatorPorts: StudyOperatorPorts = {
            binding: env.KARAOKE_OPERATOR,
            issuerKey: env.KARAOKE_SIGNER_PRIVATE_KEY as Hex,
            now: ports.now ?? Date.now,
            authority: {
              chainId: studyProfile.chainId,
              communityId: studyProfile.communityId,
              contract: studyProfile.contract,
              operator: operatorAddress,
            },
          };
          await repairScheduledStudyRewardResults({
            db: env.DB,
            config,
            profileHash,
            operatorAddress,
            signatureChainId,
            now: ports.now,
            fetchResult: (lessonId) =>
              fetchPrivateStudyV5Result(
                operatorPorts,
                lessonId,
                async () => {},
              ),
          });
        }
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "study_reward_result_repair_tick_failed",
            code:
              error instanceof Error && error.message
                ? error.message
                : "study_reward_repair_unavailable",
          }),
        );
      }
    }
  }
}

async function web2DanceRuntime(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
  provided?: CommunityDependencies,
  withoutPolicy = false,
) {
  const privatePractice = communityPrivatePractice(env, deployment);
  if(privatePractice?.activities.dance && (provided?.privateDance || hasWeb2PrivateDanceV2Bindings(env))) {
    ports = withWeb2Dance(env, deployment, privatePractice, ports);
    insist(ports.privateDance,"dance_private_v2_runtime_required",503);
    const runtime = await ports.privateDance(config, withoutPolicy);
    insist(
      runtime.communityId === config.communityId &&
        (withoutPolicy ||
          runtime.privateV2?.policyHash === privatePractice.activities.dance.policyHash),
      "dance_private_v2_runtime_required",
      503,
    );
    return runtime;
  }
  return null;
}
async function maintainWeb2Media(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
  provided?: CommunityDependencies,
) {
  let runtime: CommunityPrivateDance | null = null;
  try {
    try {
      runtime = await web2DanceRuntime(env, deployment, ports, config, provided);
    } catch (error) {
      // Without its policy a public clip can still be taken down, so what that
      // left unfinished is finished here. The scheduler still hears why the
      // rest did not run.
      try {
        await (
          await web2DanceRuntime(env, deployment, ports, config, provided, true)
        )?.finishPublicRemovals({ reuseConfiguration: true });
      } catch (removal) {
        throw new AggregateError([error, removal], "community_scheduled_failed");
      }
      throw error;
    }
    await runtime?.tick({ reuseConfiguration: true });
  } finally {
    // After the tick: a new selection advances the host context revision that
    // the tick's own decisions are checked against.
    await enableWeb2Dance(env, deployment, ports, config, provided, undefined, runtime);
  }
}
/** Dance for the published songs of a Web2 community that chose it: the songs
 * these jobs just published, or without any the maintenance tick's one attempt
 * at a waiting song. Its failures are reported here and never reach the caller. */
async function enableWeb2Dance(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
  provided?: CommunityDependencies,
  publishedJobs?: readonly string[],
  existing?: CommunityPrivateDance | null,
) {
  try {
    const dance = (
      existing ?? (await web2DanceRuntime(env, deployment, ports, config, provided))
    )?.privateV2;
    if (!dance) return;
    if (!publishedJobs) {
      await dance.enableWaitingSong();
      return;
    }
    for (const jobId of publishedJobs) {
      const postId = await env.DB.prepare(
        `SELECT m.post_id FROM publication_jobs j
         JOIN media_submissions m ON m.submission_id=j.submission_id WHERE j.job_id=?`,
      )
        .bind(jobId)
        .first<string>("post_id");
      if (postId) await dance.enableWaitingSong(postId);
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "dance_song_sweep_failed",
        code: error instanceof Error ? error.message : "unknown",
      }),
    );
  }
}
/** The automatic forced alignments of a Web2 community that chose Karaoke. */
async function alignWeb2Karaoke(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
  syncIdle = true,
) {
  const practice = communityPrivatePractice(env, deployment);
  if (!practice?.activities.karaoke || !ports.publicReads) return;
  requirePrivateKaraoke(env, config, practice);
  await alignUntimedSongs({
    env,
    db: env.DB,
    media: env.MEDIA,
    config,
    reads: ports.publicReads,
    now: ports.now,
    syncIdle,
  });
  await judgeTimedSongs(env.DB, config, ports.publicReads);
}
// Use the same private Web2 reader for capability, HTTP and scheduled
// readiness. A partial dependency set must not silently acquire a default RPC.
async function installedQuicknet(
  env: CommunityEnv,
  config: CommunityConfig,
  selection: ReturnType<typeof communityPrivatePractice>,
  profile: RewardsProfile,
  ports: CommunityDependencies,
  chain = ports.rewards?.chain ?? rewardChain(),
  paying = false,
) {
  insist(selection?.activities.rewards && !ports.rewards?.sources &&
    !ports.rewards?.verification && !ports.rewards?.megapotFetch,
    "web2_quicknet_provider_refused", 503);
  requirePrivateKaraoke(env, config, selection);
  insist(env.STUDY_RESULTS_V4_CONTRACT === undefined &&
    typeof env.KARAOKE_OPERATOR?.fetch === "function",
    "web2_quicknet_publication_authority_conflict", 503);
  const reads = ports.publicReads;
  insist(reads && typeof reads.client?.getBlock === "function" &&
    typeof reads.client.getChainId === "function" && typeof chain.balanceAt === "function",
    "reward_karaoke_cutoff_unavailable", 503);
  const operatorAddress = env.KARAOKE_OPERATOR_ADDRESS!.toLowerCase() as Address;
  const signatureChainId = Number(env.KARAOKE_SIGNATURE_CHAIN_ID);
  const history = reads.configurationHistory;
  const earlier = paying && history
    ? await earlierQuicknetPublisher(env, config, profile, history) : undefined;
  // The `offchain` reader selects the evidence format. It is never read here.
  if (earlier)
    return settledQuicknetRewards({
      db: env.DB, config: { ...config, publisher: earlier }, profile, reads, operatorAddress, signatureChainId,
    }, chain, input => ({ ...quicknetKaraokeReads(input), offchain: async () => [] }), ports.rewards?.quicknetFetch);
  // Keep Karaoke chain and token checks inside the shared admission gate.
  // A failed gate still allows scheduled recovery of existing payment guards.
  await requireQuicknetAuthority(env, config, profile);
  // Another role sending from this wallet would break a reserved nonce pair.
  insist(profile.drawingWallet === undefined || ![
    config.publisher, config.controller, env.KARAOKE_OPERATOR_ADDRESS, env.KARAOKE_COMMUNITY_ADDRESS,
  ].some(wallet => wallet?.toLowerCase() === profile.drawingWallet),
    "reward_drawing_wallet_role", 503);
  return quicknetRewards({
    drawingKey: () => env.DRAWING_SIGNER_PRIVATE_KEY,
    now: ports.now,
    async recheckAuthority() {
      const current = await ports.freshConfiguration?.().catch(() => undefined);
      insist(current && current.schema === "pirate.community-config/4" &&
        current.communityId === config.communityId && current.postsContract === config.postsContract &&
        current.publisher === config.publisher && current.learningRecords === config.learningRecords,
        "web2_quicknet_publication_authority_conflict", 503);
      await requireQuicknetAuthority(env, current, profile);
    },
    db: env.DB, config, profile, reads,
    operatorAddress, signatureChainId,
  }, chain, input => ({
    ...quicknetKaraokeReads(input),
    offchain: offer => repairKaraokeRewardResults({ env, db: env.DB, config }, offer),
  }), ports.rewards?.quicknetFetch);
}

/** Shared Web2 rewards policy validation enforced by both request and scheduled paths. */
function validateWeb2RewardsPolicy(
  env: CommunityEnv,
  profile: RewardsProfile,
): string | undefined {
  insist(profile.drawingWallet !== undefined || env.DRAWING_SIGNER_PRIVATE_KEY === undefined,
    "web2_drawing_binding_invalid", 503);
  if (profile.mode === "simulated") {
    insist(
      env.WEB2_REWARDS_MEGAPOT_RPC_URL === undefined,
      "web2_simulated_rewards_megapot_rpc_refused",
      503,
    );
    return undefined;
  }
  if (profile.mode === "live-testnet" || profile.mode === "quicknet-6343") {
    insist(
      profile.rehearsal === undefined &&
        profile.rehearsalHistory === undefined,
      "web2_live_rewards_rehearsal_refused",
      503,
    );
    insist(
      env.WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC === undefined &&
        env.WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL === undefined &&
        env.WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL === undefined,
      "web2_live_rewards_simulated_input_refused",
      503,
    );
    insist(
      env.REWARDS_RESULT_SOURCE_JSON === undefined,
      "web2_live_rewards_result_source_refused",
      503,
    );
    assertPublicHttpsRewardsUrl(
      profile.rpcUrl,
      "web2_live_rewards_rpc_invalid",
      503,
    );
    if (profile.mode === "quicknet-6343") {
      insist(env.WEB2_REWARDS_MEGAPOT_RPC_URL === undefined &&
        env.REWARDS_RESULT_SUCCESSORS_JSON === undefined && env.WEB2_REWARDS_STUDY_SOURCE_HASH === undefined &&
        env.DANCE_REWARD_SOURCE_JSON === undefined && env.DANCE_REWARD_SOURCE_SELECTION_HASH === undefined,
        "web2_quicknet_binding_invalid", 503);
      return undefined;
    }
    const rpcUrl =
      env.WEB2_REWARDS_MEGAPOT_RPC_URL ?? MEGAPOT_DEFAULT_RPC_URL;
    assertPublicHttpsRewardsUrl(
      rpcUrl,
      "web2_live_rewards_megapot_rpc_invalid",
      503,
    );
    return rpcUrl;
  }
  return undefined;
}
/** A background tick must never claim the installation's single program. */
async function quicknetProgramStarted(env: CommunityEnv, profile: RewardsProfile) {
  const stored = await env.DB.prepare("SELECT program_id,profile_hash FROM reward_programs LIMIT 1")
    .first<{ program_id: string; profile_hash: string }>();
  if (!stored) return false;
  insist(stored.program_id === profile.programId && stored.profile_hash === hashJson(profile),
    "reward_program_configuration_changed", 503);
  return true;
}
/** One step of the drawing an operator already opened, for a profile that names
 * a drawing wallet. It uses the same authority check and signer as the operator
 * route. It never opens a drawing or sends a payout. */
async function maintainWeb2Drawing(
  env: CommunityEnv,
  config: CommunityConfig,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
) {
  let privatePractice, profile;
  try {
    privatePractice = communityPrivatePractice(env, deployment);
    if (!privatePractice?.activities.rewards) return;
    profile = requirePrivateRewards(env, privatePractice);
  } catch {
    return; // maintainWeb2Rewards reports an invalid selection.
  }
  if (profile.drawingWallet === undefined) return;
  if (await heldAfterReturn(env, "drawings")) return;
  try {
    validateWeb2RewardsPolicy(env, profile);
    if (!await quicknetProgramStarted(env, profile)) return;
    const sources = await installedQuicknet(env, config, privatePractice, profile, ports);
    await new ManagedDrawings(new RewardStore(env.DB, profile), sources, ports.now).tick();
  } catch (error) {
    // Provider errors can quote signed bytes. The scheduler gets a code only.
    throw new CommunityError(
      error instanceof CommunityError ? error.code : "reward_drawing_tick_failed", 503);
  }
}
/** Read-only reward claim expiry, payment reconciliation, and treasury audit
 * for an eligible Web2 community with Rewards enabled by policy. Never
 * submits or retries a payment. */
async function maintainWeb2Rewards(
  env: CommunityEnv,
  config: CommunityConfig,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
) {
  const privatePractice = communityPrivatePractice(env, deployment);
  if (!privatePractice?.activities.rewards) return;
  const profile = requirePrivateRewards(env, privatePractice);
  validateWeb2RewardsPolicy(env, profile);
  await rememberPrizeWallets(env.DB, profile);
  if (profile.mode === "quicknet-6343") {
    if (!await quicknetProgramStarted(env, profile)) return;
    try {
      await installedQuicknet(env, config, privatePractice, profile, ports);
    } catch {
      // Publication outages cannot strand an already consumed wallet guard.
      // Leave claims, holds and the audit cursor alone until eligibility returns.
      await reconcileRewardPayments(env.DB, profile, ports.rewards?.chain, ports.now, "guards-only");
      return;
    }
  }
  const confirmedNow =
    profile.mode === "quicknet-6343" &&
    ports.publicReads?.client &&
    typeof ports.publicReads.client.getChainId === "function" &&
    typeof ports.publicReads.client.getBlock === "function"
      ? () =>
          confirmedRewardTimestamp(
            {
              chainId: () => ports.publicReads!.client.getChainId(),
              safeTimestampSeconds: async () =>
                (await ports.publicReads!.client.getBlock({ blockTag: "safe" })).timestamp,
            },
            profile.chainId,
          )
      : undefined;
  await reconcileRewardPayments(
    env.DB,
    profile,
    ports.rewards?.chain,
    ports.now,
    "maintenance",
    confirmedNow,
  );
}
/** Deletes what this server no longer keeps. What members practised, a Live's
 * replay and an unfinished song cannot be brought back, so they go only with
 * fresh authority: that has just held the server's clock against the chain's
 * newest safe block. A clock that runs ahead, or a chain that is out, deletes
 * none of them. Old sign-ins need no chain and go without it.
 *
 * With authority, `posting` is the part of the clean-up that uses the owner's
 * permission, and `then` is what follows the old lessons. */
async function cleanOwnRecords(
  env: CommunityEnv,
  { directoryProfile: { communityId } }: CommunityDeploymentProfile,
  { now }: Pick<CommunityDependencies, "now">,
  run: ScheduledJobs["run"],
  proven?: { posting: () => Promise<unknown>; then: () => Promise<unknown[]> },
) {
  return (await Promise.all([
    run("sign_in_cleanup", () => deleteOldSignIns(env.DB, now)),
    ...(proven ? [
      run("replay_cleanup", () => cleanupExpiredLiveReplayMedia(env.DB, env.MEDIA, communityId, now)),
      run("upload_cleanup", async () => {
        const [sent, uploads] = await Promise.allSettled([
          proven.posting(),
          cleanupUnfinishedUploads(env.DB, env.MEDIA, communityId, now),
        ]);
        if (sent.status === "rejected") throw sent.reason;
        if (uploads.status === "rejected") throw uploads.reason;
      }),
      run("practice_cleanup", async () => {
        const [practice, telegram] = await Promise.allSettled([
          env.KARAOKE_OPERATOR && call(env.KARAOKE_OPERATOR, "/practice-cleanup", {}),
          // The bot's object cleans up by itself. This only puts its alarm right.
          env.TELEGRAM_SIGNUP_FREE && call(env.TELEGRAM_SIGNUP_FREE.getByName(communityId), TELEGRAM_WAKE, {}),
        ]);
        if (practice.status === "rejected") throw practice.reason;
        if (telegram.status === "rejected") throw telegram.reason;
      }, () => ({ quick: 0, longestMs: 60_000 })),
      (async () => [
        ...await run("study_history", () => deleteExpiredStudyHistory(env.DB, communityId, now)),
        ...await proven.then(),
      ])(),
    ] : []),
  ])).flat();
}
/** Host checks that need no chain read (disk, Live storage, .eth renewal and
 * backup copies), so they keep running and alerting the owner even while the
 * chain cannot be read. */
async function checkWeb2HostStatus(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig | undefined,
  provided: CommunityDependencies | undefined,
  run: ScheduledJobs["run"],
) {
  return (await Promise.all([
    // Not work of its own: it fails while uploads are refused for want of space,
    // so the operator hears of it as of any other fault.
    run("media_space", async () => {
      const room = await settledMediaRoom(env.COMMUNITY_PIN_SERVICE, deployment.origin);
      // Songs need room on every site, also on one without Dance.
      await requireSongRoom(async () => room);
      if (config) {
        // Why there is no runtime is told by the job above, not as a full disk.
        const runtime = await web2DanceRuntime(env, deployment, ports, config, provided).catch(() => null);
        await runtime?.requireSpace();
      } else if (
        communityPrivatePractice(env, deployment)?.activities.dance &&
        (provided?.privateDance || hasWeb2PrivateDanceV2Bindings(env))
      ) {
        insist(
          await new MediaRepository(env.DB, deployment.directoryProfile.communityId)
            .hasSpace(MAX_MEDIA_BYTES, { room }),
          "media_capacity_full",
          503,
        );
      }
      insist(await hasMediaRoom(async () => room, POST_ROOM_LOW), "post_room_low", 503);
    }, () => ({ quick: 0, longestMs: 60_000 })),
    run("live_storage", () => requireLiveWriter(env, deployment.origin), () => ({ quick: 0, longestMs: 60_000 })),
    // The host renews the page at the .eth name and says when that has failed for two days.
    run("ens_page", async () =>
      insist(!(await readMediaDisk(env.COMMUNITY_PIN_SERVICE, deployment.origin))?.ensOverdue, "ens_page_not_renewed", 503),
      () => ({ quick: 0, longestMs: 60_000 })),
    // The host notes each complete backup copy and says when none has left for two days.
    run("backup_copy", async () => {
      if (!env.COMMUNITY_PIN_SERVICE) return;
      const disk = await readMediaDisk(env.COMMUNITY_PIN_SERVICE, deployment.origin, 10_000);
      insist(disk, "backup_copy_unreadable", 503);
      insist(!disk.copyOverdue, "backup_copy_overdue", 503);
    }, () => ({ quick: 0, longestMs: 60_000 })),
  ])).flat();
}
type LiveRecoveryScope = (
  recover: (env: CommunityEnv, scheduled?: ScheduledLiveRecovery) => Promise<void>,
) => Promise<void>;

/** Each part stands alone: what fails or waits in one holds up no other. */
async function maintainWeb2Community(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
  config: CommunityConfig,
  provided: CommunityDependencies | undefined,
  run: ScheduledJobs["run"],
  report: (errors: unknown[]) => void,
  karaokeSyncIdle = true,
  onKaraokeIdleSynced?: () => void,
  recoverLive?: LiveRecoveryScope,
  feeBalanceCheckDue = true,
  onFeeBalanceChecked?: () => void,
) {
  // A seal has a deadline, so the drawing step starts now and waits for none
  // of the work below. None of that work waits for the drawing either. Only the
  // public random value has no deadline: its sources are asked less and less.
  const drawing = run("drawing", () => maintainWeb2Drawing(env, config, deployment, ports),
    (code) => code === "reward_relay_unavailable" ? usual : urgent);
  // Private Live recovery runs beside every other job so a missing or slow
  // writer or storage neither holds up the round nor fails it as a whole.
  const live = recoverLive
    ? run("live_posts", () => recoverLive(recoverLivePublications), () => ({ quick: 0, longestMs: 60_000 }))
    : undefined;
  const owned = env.OWNER_GRANT_JSON && env.OWNER_AUTHORIZATION_JSON;
  const songs = run("song_manifests", async () => {
    if (!ports.publicReads) return;
    if (!owned) return passLostPosts({ db: env.DB, config }, ports.publicReads);
    const { posting, release } = firstSongRuntime(env, config, freshAuthority(ports, deployment), deployment),
      manifestLost = async (manifestUri: string, postedAt: number) => !!release.communityStorage && !!release.ownerGrant &&
        (await managedRequest({ ...release.client, timeoutMs: 3000 }, FILES_LOST_PATH, "release_files_lost", { manifestUri, postedAt })).body.lost === true;
    await passLostPosts(posting, ports.publicReads, { posting, manifestLost }, env.CLOCK_NOW ?? ports.now);
  });
  // A lost post of an earlier configuration keeps its nonce, and with it every
  // later post and removal. Free it first. A failure is reported below and
  // holds up nothing else.
  const nonces = owned
      ? run("lost_posts", async () => {
          const { posting, release } = firstSongRuntime(env, config, freshAuthority(ports, deployment), deployment),
            // Without an answer nothing is decided, and the next tick asks again.
            filesLost = async (jobId: string) => !!release.communityStorage && !!release.ownerGrant &&
              (await managedRequest({ ...release.client, timeoutMs: 3000 }, FILES_LOST_PATH, "release_files_lost", { jobId })).body.lost === true,
            clock = env.CLOCK_NOW ?? ports.now,
            history = ports.publicReads?.configurationHistory,
            danceVerifier = env.DANCE_PRIVATE_V2_SOURCE_JSON
              ? parseCanonicalDanceSourceV2(env.DANCE_PRIVATE_V2_SOURCE_JSON).source.domain.verifier
              : undefined;
          let feeBlocked = false;
          const onFeeBlocked = () => { feeBlocked = true; };
          const errors: unknown[] = [];
          for (const work of [
            () => restoreReplacedPosts(posting, { clock, history, danceVerifier, filesLost, transport: ports.publicReads?.transport, onFeeBlocked }),
            () => endUnsentPosts(posting, clock, filesLost, ports.publicReads?.transport),
            () => freeOutdatedNonce(posting, { clock, history, danceVerifier, onFeeBlocked }),
          ])
            await work().catch((error: unknown) => errors.push(error));
          if (errors.length > 1) throw new AggregateError(errors, "lost_posts_failed");
          if (errors.length) throw errors[0];
          if (feeBlocked) throw new CommunityError("publication_nonce_fee_too_low", 503);
        })
      : [];
  // Start media only after checking fresh community authority and reconciling
  // publisher nonces. Await every part before reporting failures to the
  // persistent scheduler.
  const parts = await Promise.all([
    checkWeb2HostStatus(env, deployment, ports, config, provided, run),
    (async () => [
      ...await nonces, // Later sends and removals must wait for nonce reconciliation.
      ...(await Promise.all([
        run("media", () => maintainWeb2Media(env, deployment, ports, config, provided)),
        (async () => [
          ...await run("posts", async () => recoverCommunityJobs(env.DB, env.JOBS, ports.now?.(), installedPermissionValid(
            env.OWNER_GRANT_JSON, env.OWNER_AUTHORIZATION_JSON, ports.now?.() ?? Date.now()))),
          ...(live ? [] : await run("live_posts", () => recoverLivePublications(env))),
          ...await cleanOwnRecords(env, deployment, ports, run, { posting: async () => {
            const runtime = () => ports.releaseRuntime?.(config) ??
              firstSongRuntime(env, config, freshAuthority(ports, deployment), deployment);
            const release = () => {
              if (ports.releaseRuntime) return ports.releaseRuntime(config).release;
              if (!env.COMMUNITY_PIN_SERVICE || !owned) return undefined;
              return firstSongRuntime(env, config, freshAuthority(ports, deployment), deployment).release;
            };
            const [files, withdrawnFiles, cancels] = await Promise.allSettled([
              removeEarlyPins(env.DB, release, ports.now?.()),
              removeWithdrawnSongPins(env.DB, config.communityId, release, ports.now?.()),
              cancelEndedSongs(env.DB, runtime, config, ports.now?.()),
            ]);
            if (cancels.status === "rejected") throw cancels.reason;
            if (files.status === "rejected") throw files.reason;
            if (withdrawnFiles.status === "rejected") throw withdrawnFiles.reason;
          }, then: async () => (await Promise.all([
            run("study", () => maintainWeb2Study(env, deployment, ports, config)),
            run("karaoke", async () => {
              await alignWeb2Karaoke(env, deployment, ports, config, karaokeSyncIdle);
              if (karaokeSyncIdle) onKaraokeIdleSynced?.();
            }),
          ])).flat() }),
        ])(),
      ])).flat(),
    ])(),
  ]);
  const feeCheck = feeBalanceCheckDue
    ? (onFeeBalanceChecked?.(), maintainWeb2FeeBalances(env, config, deployment, ports).catch(() => {}))
    : undefined;
  const results = [
    ...parts.flat(),
    // Read-only payment reconciliation, claim expiry, and treasury audit run
    // last so a slow or failing reward RPC cannot hold media, job recovery,
    // Study retention, or Study/Karaoke maintenance. Failures remain isolated
    // and visible to the scheduler. It never submits or retries a payment.
    ...await run("rewards", () => maintainWeb2Rewards(env, config, deployment, ports)),
    ...await songs,
    ...await drawing,
    // Last of all, so that no other work of the round waits for it. A failure
    // does not fail the round either: the next one, a minute later, tries again.
    ...await run("leaderboard", () => countWeb2LaunchDays(env, deployment, ports, config),
      () => ({ quick: 0, longestMs: 60_000 })),
    ...(live ? await live : []),
  ];
  await feeCheck;
  report(results);
}

async function maintainWeb2FeeBalances(
  env: CommunityEnv,
  config: CommunityConfig,
  deployment: CommunityDeploymentProfile,
  ports: CommunityDependencies,
) {
  const client = ports.publicReads?.client;
  const posting =
    client &&
    typeof client.getBalance === "function" &&
    typeof client.getGasPrice === "function" &&
    config.publisher
      ? {
          account: config.publisher,
          async readBalanceAndGasPrice() {
            const [balance, gasPrice] = await Promise.all([
              client.getBalance({ address: config.publisher }),
              client.getGasPrice(),
            ]);
            return { balance, gasPrice };
          },
        }
      : undefined;
  let drawing:
    | {
        programId: string;
        account: string;
        readBudget(): Promise<{ balance: bigint; unitCost: bigint }>;
      }
    | undefined;
  try {
    const privatePractice = communityPrivatePractice(env, deployment);
    if (privatePractice?.activities.rewards) {
      const profile = requirePrivateRewards(env, privatePractice);
      if (profile.drawingWallet && !(await heldAfterReturn(env, "drawings"))) {
        validateWeb2RewardsPolicy(env, profile);
        if (await quicknetProgramStarted(env, profile)) {
          const sources = await installedQuicknet(env, config, privatePractice, profile, ports);
          const readBudget = sources.quicknet?.drawingSender?.drawingBudget;
          if (readBudget) {
            drawing = {
              programId: profile.programId,
              account: profile.drawingWallet,
              readBudget: () => readBudget(),
            };
          }
        }
      }
    }
  } catch {
    // Rewards or drawing signer unavailable: still check the publishing account.
  }
  if (!posting && !drawing) return;
  await checkOwnerFeeBalances({
    db: env.DB,
    communityId: config.communityId,
    now: ports.now,
    posting,
    drawing,
  });
}

export async function communityScheduled(
  env: CommunityEnv,
  provided?: CommunityDependencies,
  /** The scheduler's own clock for each job. Without it every job runs now. */
  jobs?: ScheduledJobs,
  recoverLive?: LiveRecoveryScope,
) {
  const deployment=provided?.deployment??deploymentProfile(env);
  if (isWeb2Deployment(deployment)) {
    const run: ScheduledJobs["run"] = async (job, work, pause, dueAgainMs) =>
      jobs ? jobs.run(job, work, pause, dueAgainMs) : work().then(() => [], (error: unknown) => [error]);
    const report = (all: unknown[]) => {
      // One cause, such as a missing table, can stop several jobs. Say it once.
      const errors = all.filter((error, at) => !(error instanceof Error) || error instanceof AggregateError ||
        all.findIndex((other) => other instanceof Error && other.message === error.message) === at);
      if (errors.length > 1) throw new AggregateError(errors, "community_scheduled_failed");
      if (errors.length) throw errors[0];
    };
    const ports = provided??dependencies(env);
    let config: CommunityConfig | undefined;
    // Nothing that signs, posts, pays or decides starts without fresh
    // authority, so this one is asked for again at once and for longer, and on
    // every tick after that.
    const authority = await run("authority", async () => {
      const read = await freshAuthority(ports,deployment)();
      insist(read.schema === "pirate.community-config/4" && read.communityId === deployment.directoryProfile.communityId &&
        read.app.origin === deployment.origin, "community_configuration_changed", 503);
      config = read;
    }, () => urgent, 0);
    if (!config) {
      const [hostChecks, cleaned] = await Promise.all([
        checkWeb2HostStatus(env, deployment, ports, undefined, provided, run),
        cleanOwnRecords(env, deployment, ports, run),
      ]);
      return report([...authority, ...hostChecks, ...cleaned]);
    }
    const now = ports.now?.() ?? env.PUBLIC_RESULTS?.now() ?? Date.now();
    const lastKaraokeCheck = jobs ? karaokeRevisionChecks.get(jobs) : undefined;
    const karaokeSyncIdle =
      !jobs ||
      lastKaraokeCheck === undefined ||
      now < lastKaraokeCheck ||
      now - lastKaraokeCheck >= IDLE_KARAOKE_REVISION_CHECK_MS;
    const lastFeeCheck = jobs ? feeBalanceChecks.get(jobs) : undefined;
    const feeBalanceCheckDue =
      !jobs ||
      lastFeeCheck === undefined ||
      now < lastFeeCheck ||
      now - lastFeeCheck >= FEE_CHECK_INTERVAL_MS;
    await maintainWeb2Community(
      env,
      deployment,
      ports,
      config,
      provided,
      run,
      report,
      karaokeSyncIdle,
      jobs ? () => karaokeRevisionChecks.set(jobs, now) : undefined,
      recoverLive,
      feeBalanceCheckDue,
      jobs ? () => feeBalanceChecks.set(jobs, now) : undefined,
    );
    return;
  }
  const failures: unknown[] = [];
  if (provided?.linkedAuthority) {
    try {
      await recoverCommunityAuthority(env.DB, provided.linkedAuthority.ports);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await deleteExpiredStudyHistory(
      env.DB,
      deployment.directoryProfile.communityId,
      provided?.now,
    );
  } catch (error) {
    failures.push(error);
  }
  try {
    await recoverCommunityJobs(env.DB, env.JOBS, provided?.now?.(), installedPermissionValid(
      env.OWNER_GRANT_JSON, env.OWNER_AUTHORIZATION_JSON, provided?.now?.() ?? Date.now()));
  } catch (error) {
    failures.push(error);
  }
  try {
    await recoverLivePublications(env);
  } catch (error) {
    failures.push(error);
  }
  try {
    await cleanupExpiredLiveReplayMedia(
      env.DB,
      env.MEDIA,
      deployment.directoryProfile.communityId,
      provided?.now,
    );
  } catch (error) {
    failures.push(error);
  }
  try {
    await cleanupUnfinishedUploads(
      env.DB,
      env.MEDIA,
      deployment.directoryProfile.communityId,
      provided?.now,
    );
  } catch (error) {
    failures.push(error);
  }
  try {
    await deleteOldSignIns(env.DB, provided?.now);
  } catch (error) {
    failures.push(error);
  }
  let ports: CommunityDependencies | undefined;
  if (env.STUDY_RESULTS_V4_CONTRACT) {
    try {
      ports ??= provided ?? dependencies(env);
      const config = await ports.configuration();
      insist(
        config.communityId === deployment.directoryProfile.communityId &&
          config.app.origin === deployment.origin,
        "community_configuration_changed",
        503,
      );
      // Pending sign-ins are relayed even if V4 was since unconfigured: the
      // relay window then closes them as refused.
      await relayPendingSignIns(
        env,
        env.DB,
        ports.now?.() ?? Date.now(),
        10,
        ports.linkedAuthority
          ? (account, id) => fenceAuthorityRelay(env.DB, account, id)
          : undefined,
      );
    } catch (error) {
      failures.push(error);
    }
  }
  // Study recovery covers V3 lessons and, when configured, V4 lessons.
  if (env.STUDY_RESULTS_V3_CONTRACT || env.STUDY_RESULTS_V4_CONTRACT) {
    try {
      ports ??= provided ?? dependencies(env);
      const config = await ports.configuration();
      insist(
        config.communityId === deployment.directoryProfile.communityId &&
          config.app.origin === deployment.origin,
        "community_configuration_changed",
        503,
      );
      await recoverStudyLessons({
        env,
        db: env.DB,
        config,
        reads: ports.publicReads ?? {
          client: megaethReadClient(undefined, deployment.rpcUrl),
          profile: publicPostsProfile(deployment),
        },
        now: ports.now,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (provided?.privateDance || env.DANCE_PRODUCTION_INPUTS || env.DANCE_REWARD_SOURCE_JSON ||
    env.DANCE_REWARD_SOURCE_SELECTION_HASH) {
    try {
      ports ??= provided ?? dependencies(env);
      const config = await ports.configuration();
      insist(
        config.communityId === deployment.directoryProfile.communityId &&
          config.app.origin === deployment.origin,
        "community_configuration_changed",
        503,
      );
      insist(ports.privateDance, "dance_production_inputs_unavailable", 503);
      const runtime = await ports.privateDance(config);
      insist(
        runtime.communityId === config.communityId,
        "media_wrong_community",
        403,
      );
      await runtime.tick();
    } catch (error) {
      failures.push(error);
    }
  }
  // Read-only payment reconciliation runs last so a slow or failing reward
  // RPC cannot hold Study retention, job recovery or lesson recovery. It never
  // submits or retries a payment.
  if (env.REWARDS_PROFILE_JSON) {
    try {
      await reconcileRewardPayments(
        env.DB,
        rewardProfile(env.REWARDS_PROFILE_JSON),
        provided?.rewards?.chain,
        provided?.now,
      );
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    const { communityId } = deployment.directoryProfile;
    if (await pendingSongs(env.DB, communityId).first()) {
      ports ??= provided ?? dependencies(env);
      const config = await ports.configuration();
      insist(config.communityId === communityId && config.app.origin === deployment.origin, "community_configuration_changed", 503);
      if (ports.publicReads) await passLostPosts({ db: env.DB, config }, ports.publicReads);
    }
  } catch (error) {
    failures.push(error);
  }
  if (failures.length)
    throw new AggregateError(failures, "community_scheduled_failed");
}

function withWeb2Dance(
  env: CommunityEnv,
  deployment: CommunityDeploymentProfile,
  practice: ReturnType<typeof communityPrivatePractice>,
  ports: CommunityDependencies,
): CommunityDependencies {
  if (
    !ports.privateDance &&
    isWeb2Deployment(deployment) &&
    !env.DANCE_PRODUCTION_INPUTS &&
    practice?.activities.dance &&
    hasWeb2PrivateDanceV2Bindings(env)
  ) {
    const resolvedReads = ports.publicReads ?? {
      client: megaethReadClient(undefined, deployment.rpcUrl),
      profile: publicPostsProfile(deployment),
    };
    return {
      ...ports,
      privateDance: web2PrivateDanceV2Factory(
        env,
        deployment,
        practice,
        resolvedReads,
        freshAuthority(ports, deployment),
        ports.now,
      ),
    };
  }
  return ports;
}

/** Keep existing song envelopes intact and dispatch private media explicitly. */
export async function communityQueue(
  batch: Pick<MessageBatch<CommunityQueueJob>, "messages">,
  env: CommunityEnv,
  provided?: CommunityDependencies,
) {
  const deployment=provided?.deployment??deploymentProfile(env);
  let ports = provided ?? dependencies(env);
  const web2 = isWeb2Deployment(deployment);
  const queuePractice = communityPrivatePractice(env, deployment);
  ports = withWeb2Dance(env, deployment, queuePractice, ports);
  let config: CommunityConfig | undefined;
  if (!web2) {
    config = await ports.configuration();
    insist(
      config.communityId === deployment.directoryProfile.communityId &&
        config.app.origin === deployment.origin,
      "community_configuration_changed",
      503,
    );
  }
  let publication: FirstSongDriverPorts | undefined;
  let privateDance: CommunityPrivateDance | undefined;
  const recordings = new MediaRepository(env.DB, deployment.directoryProfile.communityId);
  const publishedJobs: string[] = [];
  for (const message of batch.messages) {
    try {
      const job = message.body;
      // A member's own Dance take goes on while the chain is only slow. It has
      // reads of its own, so that nothing else in this batch stands on them.
      const practice = web2 && !provided && job.kind === "community-media/1" &&
        (await recordings.isPrivateRecording(job.mediaId));
      const reads = practice
        ? withWeb2Dance(env, deployment, queuePractice, dependencies(env, undefined, "settled", async () => true))
        : ports;
      let active = config;
      if (web2) {
        active = await freshAuthority(reads,deployment)();
        insist(active.schema === "pirate.community-config/4" && active.communityId === deployment.directoryProfile.communityId &&
          active.app.origin === deployment.origin, "community_configuration_changed", 503);
        if (!practice) config = active;
        publication = undefined;
      }
      const activeConfig = active!;
      if (job.kind === "community-media/1") {
        const web2PrivateDance =
          web2 &&
          !!communityPrivatePractice(env, deployment)?.activities.dance &&
          (!!provided?.privateDance || hasWeb2PrivateDanceV2Bindings(env));
        insist(
          !web2 ||
            !!env.DANCE_PRODUCTION_INPUTS ||
            !!provided?.privateDance ||
            web2PrivateDance,
          "feature_unavailable",
          503,
        );
        const dance = practice
          ? await reads.privateDance?.(activeConfig)
          : (privateDance ??= await ports.privateDance?.(activeConfig));
        if (web2PrivateDance && !env.DANCE_PRODUCTION_INPUTS) {
          const activePractice = communityPrivatePractice(env, deployment);
          insist(
            dance?.privateV2 &&
              activePractice?.activities.dance &&
              dance.privateV2.policyHash ===
                activePractice.activities.dance.policyHash,
            "dance_private_v2_runtime_required",
            503,
          );
        }
        insist(
          dance && dance.communityId === activeConfig.communityId,
          "media_processor_unavailable",
          503,
        );
        await dance.process(job);
      } else {
        publication ??=
          ports.releaseRuntime?.(activeConfig) ??
          firstSongRuntime(env, activeConfig, freshAuthority(ports,deployment),deployment);
        const phase = await runCommunityJob(publication, env.JOBS, job.jobId, job.revision,
          web2 ? { configuration: activeConfig } : undefined);
        if (phase === "published") invalidateFirstSongReadiness(env.DB);
        if (web2 && phase === "published") publishedJobs.push(job.jobId);
      }
      message.ack();
    } catch (error) {
      const delaySeconds =
        error instanceof MediaError &&
        isRetryableMediaRenderError(error.code)
          ? mediaRetryDelaySeconds(error.code, message.attempts)
          : 60;
      message.retry({ delaySeconds });
    }
  }
  if (publishedJobs.length && config)
    await Promise.all([
      enableWeb2Dance(env, deployment, ports, config, provided, publishedJobs),
      alignWeb2Karaoke(env, deployment, ports, config).catch((error: unknown) => {
        console.warn(
          JSON.stringify({
            event: "karaoke_alignment_unavailable",
            code: failureCode(error),
          }),
        );
      }),
    ]);
}

/** The public answers this process has verified. Both entry points pass it to
 * their requests and their scheduler tick. */
export const keptPublicAnswers = createPublicResults();

/** After a restart: opens the public page on what the last process had checked,
 * if the chain confirms it. Only for what `communityTick` saves. Never throws. */
export async function openPublicPage(env: CommunityEnv, now?: () => number) {
  const deployment = deploymentProfile(env);
  if (!isWeb2Deployment(deployment) || env.DANCE_PRODUCTION_INPUTS) return "nothing" as const;
  return openCheckedState({
    store: env.PUBLIC_RESULTS ?? keptPublicAnswers,
    db: env.DB,
    bucket: env.MEDIA,
    client: megaethReadClient(undefined, deployment.rpcUrl, true),
    directory: parseWeb2ProfileDocument(deployment.directoryProfile),
    posts: publicPostsProfile(deployment),
    origin: deployment.origin,
    maxSafeBlockAgeSeconds: BigInt(deployment.freshness.maxSafeBlockAgeSeconds),
    now,
  });
}
const scheduledJobs = new ScheduledJobs(() => Date.now());
/** How often an idle community with aligned vocal songs checks the chain for
 * external lyric revisions without a visitor. */
const IDLE_KARAOKE_REVISION_CHECK_MS = 60 * 60_000;
const karaokeRevisionChecks = new WeakMap<ScheduledJobs, number>();
const feeBalanceChecks = new WeakMap<ScheduledJobs, number>();
/** How long to pause after an opening found nothing before trying again. */
const REOPEN_RETRY_MS = 10_000;
const storeConfigurationHealth = new WeakMap<
  PublicResultStore,
  ReturnType<typeof createConfigurationHealth>
>();
function configurationHealthFor(store?: PublicResultStore) {
  if (!store) return configurationHealth;
  let health = storeConfigurationHealth.get(store);
  if (!health) {
    health = createConfigurationHealth({ now: store.now });
    storeConfigurationHealth.set(store, health);
  }
  return health;
}
interface StoreRuntimeState {
  lastVisitorAt: number;
  warmedAt: number;
  reopening: Promise<unknown> | undefined;
  reopenNotBefore: number;
  readonly jobs: ScheduledJobs;
}
const storeRuntime = new WeakMap<PublicResultStore, StoreRuntimeState>();
function runtimeState(store: PublicResultStore): StoreRuntimeState {
  let state = storeRuntime.get(store);
  if (!state) {
    state = {
      lastVisitorAt: -Infinity,
      warmedAt: -Infinity,
      reopening: undefined,
      reopenNotBefore: -Infinity,
      jobs: store === keptPublicAnswers ? scheduledJobs : new ScheduledJobs(store.now),
    };
    storeRuntime.set(store, state);
  }
  return state;
}
function noteVisitor(store: PublicResultStore) {
  runtimeState(store).lastVisitorAt = store.now();
}
function isInternalProbe(request: Request, pathname: string, env: CommunityEnv) {
  if (env.PUBLIC_RESULTS_RENEW === true) return true;
  if (env.LIVE_WAIT_UNTIL && !attended(env.LIVE_WAIT_UNTIL)) return true;
  if (
    request.headers.has("X-Pirate-Setup-Nonce") ||
    request.headers.has("X-Pirate-Setup-Revision") ||
    (request.headers.get("X-Pirate-Setup-Peer") === "loopback" &&
      request.headers.get("X-Pirate-Ens-Mirror") === "1")
  )
    return true;
  return (
    pathname === "/health" ||
    pathname === "/.well-known/pirate-community.json" ||
    pathname === "/api/public/configuration-diagnostics" ||
    pathname === "/api/telegram/webhook" ||
    pathname === canonicalPath ||
    pathname === communityPinSourcePath ||
    pathname.startsWith("/api/moderation/inputs/")
  );
}
/** After an idle pause, the first visitor opens the saved public page in two
 * chain rounds while the full verification refresh runs behind their answer. */
function wakePublicPage(
  env: CommunityEnv,
  store: PublicResultStore,
  neededKey: string,
  provided: CommunityDependencies | undefined,
) {
  if (provided || env.DANCE_PRODUCTION_INPUTS || !env.LIVE_WAIT_UNTIL) return;
  const deployment = deploymentProfile(env);
  if (!isWeb2Deployment(deployment)) return;
  const communityId = deployment.directoryProfile.communityId;
  if (
    store.peek(neededKey) ||
    store.peek(`songs:${communityId}`) ||
    store.peek(`configuration:${communityId}`)
  )
    return;
  if (
    store.refused(`songs:${communityId}`) ||
    store.refused(`configuration:${communityId}`)
  )
    return;
  const state = runtimeState(store),
    now = store.now();
  if (state.reopening) return;
  if (
    state.reopenNotBefore !== -Infinity &&
    now >= state.reopenNotBefore - REOPEN_RETRY_MS &&
    now < state.reopenNotBefore
  )
    return;
  const opening = openPublicPage(env)
    .then((result) => {
      if (result !== "opened" || !store.peek(neededKey))
        state.reopenNotBefore = store.now() + REOPEN_RETRY_MS;
    })
    .catch(() => {
      state.reopenNotBefore = store.now() + REOPEN_RETRY_MS;
    })
    .finally(() => {
      if (state.reopening === opening) state.reopening = undefined;
    });
  state.reopening = opening;
  env.LIVE_WAIT_UNTIL(opening);
}
/** The owner as the chain last named one to this process. Only the owner's bell
 * uses it, to say that the chain cannot be read. It gives no right to do anything. */
const lastController = new Map<string, string>();
/** Less than the minute between two ticks, or two rounds in a long one. */
const WARM_NOT_BEFORE_MS = 45_000;
/** The scheduler tick of an entry point: maintenance, and warm public answers. */
export async function communityTick(env: CommunityEnv, recoverLive?: LiveRecoveryScope) {
  const deployment = deploymentProfile(env),
    store = env.PUBLIC_RESULTS ?? keptPublicAnswers,
    state = runtimeState(store),
    maintenance = () => communityScheduled(env, undefined, state.jobs, recoverLive);
  if (!isWeb2Deployment(deployment)) return maintenance();
  await warmDuring(maintenance, async () => {
    const now = store.now();
    // Without a visitor in the last ten minutes, keep the feeds quiet.
    if (
      state.lastVisitorAt === -Infinity ||
      now < state.lastVisitorAt ||
      now - state.lastVisitorAt >= PUBLIC_WARM_IDLE_MS
    )
      return;
    // A tick that is repeated for one failed job does not prove the page again.
    if (now >= state.warmedAt && now - state.warmedAt < WARM_NOT_BEFORE_MS) return;
    state.warmedAt = now;
    await warmPublicResults(
      (path, waitUntil) =>
        communityFetch(new Request(deployment.origin + path), {
          ...env,
          PUBLIC_RESULTS: store,
          PUBLIC_RESULTS_RENEW: true,
          LIVE_WAIT_UNTIL: waitUntil,
        }),
      ["/api/feed", "/api/media/feed"],
    );
    // A posting decision of the owner ends by itself, without a trace on the
    // chain. What was proved under one is not kept beyond this process.
    if (!env.DANCE_PRODUCTION_INPUTS)
      await saveCheckedState({
        store,
        db: env.DB,
        bucket: env.MEDIA,
        communityId: deployment.directoryProfile.communityId,
        now: store.now,
      });
  });
}

export default {
  fetch(request, bound, ctx) {
    const env = { ...bound, PUBLIC_RESULTS: keptPublicAnswers };
    const requestEnv =
      ctx && !env.LIVE_WAIT_UNTIL
        ? {
            ...env,
            LIVE_WAIT_UNTIL: (promise: Promise<unknown>) =>
              ctx.waitUntil(promise),
          }
        : env;
    return communityFetch(request, requestEnv);
  },
  async queue(batch: MessageBatch<CommunityQueueJob>, env: CommunityEnv) {
    await communityQueue(batch, env);
  },
  async scheduled(_event, env) {
    await communityTick(env);
  },
} satisfies ExportedHandler<CommunityEnv, CommunityQueueJob>;

const TELEGRAM_WAKE = "/wake-cleanup";
/** Per-community SQLite Durable Object owning the signup-free Telegram journal,
 * speech admission budget, and alarm scheduler. Deliberately absent unless the
 * deployment binds TELEGRAM_SIGNUP_FREE. */
export class TelegramSignupFreeStateImplementation {
  #composition?: Promise<ReturnType<typeof telegramSignupFreeMount>>;
  #dynamicMount?: {
    key: string;
    internalSecret: string;
    mount: Promise<ReturnType<typeof telegramSignupFreeMount>>;
  };
  private readonly ctx: DurableObjectState;
  private readonly env: CommunityEnv;
  private readonly provided?: CommunityDependencies;
  #clock?: ReturnType<typeof telegramClock>;
  constructor(ctx: DurableObjectState, env: CommunityEnv, provided?: CommunityDependencies) {
    this.ctx = ctx;
    this.env = env;
    this.provided = provided;
  }
  private async composeWith(input: {
    botId: string;
    generation: number;
    botToken: string;
    webhookSecret: string;
    apiTransport: typeof fetch;
    trustProxyErrorHeader?: boolean;
  }) {
    const env = this.env,
      // A lesson is private practice, so it goes on while the chain is only slow to confirm.
      ports = dependencies(env, undefined, "settled", async () => true),
      config = await ports.configuration(),
      deployment = ports.deployment ?? deploymentProfile(env),
      origin = deployment.origin,
      botId = telegramId(input.botId),
      registration = {
        communityId: config.communityId,
        botId,
        generation: input.generation,
        enabled: true,
      },
      publicReads = ports.publicReads ?? {
        client: megaethReadClient(undefined, deployment.rpcUrl),
        profile: publicPostsProfile(deployment),
      },
      selfFetch: typeof fetch = (reqInput, init) =>
        communityFetch(new Request(reqInput, init), env, ports),
      api = telegramApi(
        {
          botId,
          botToken: input.botToken,
          communityOrigin: origin,
          scope: registration,
          ...(config.schema === "pirate.community-config/4" && config.app.memberOrigins?.length && { songSite: ports.songSite }),
          ...(env.TELEGRAM_API_ORIGIN
            ? { apiOrigin: env.TELEGRAM_API_ORIGIN }
            : {}),
          publicAudioTransport: selfFetch,
          ...(input.trustProxyErrorHeader
            ? { trustProxyErrorHeader: true }
            : {}),
        },
        input.apiTransport,
      ),
      now = ports.now ?? Date.now;
    let keyGeneration: string;
    let admission: TelegramSpeechAdmission;
    let legacyAdmission: LegacyTelegramSpeechAdmission | undefined;
    let sharedAdmission = false;
    if (env.SPEECH_ADMISSION_CONFIG || env.SPEECH_BUDGET) {
      telegramCheck(
        env.SPEECH_ADMISSION_CONFIG,
        "speech_admission_unconfigured",
        503,
      );
      telegramCheck(env.SPEECH_BUDGET, "speech_budget_unconfigured", 503);
      let policy;
      try {
        policy = parseSpeechAdmissionPolicy(env.SPEECH_ADMISSION_CONFIG);
      } catch {
        telegramCheck(false, "speech_admission_policy_invalid", 503);
      }
      telegramCheck(
        policy.communityId === config.communityId,
        "telegram_speech_admission_wrong_community",
        503,
      );
      const budget = env.SPEECH_BUDGET.getByName(
        speechAdmissionObjectName(policy),
      );
      keyGeneration = policy.keyGeneration;
      sharedAdmission = true;
      admission = {
        // Guests have no account, so none of them is a proven member.
        reserve: (reserveInput) => budget.reserve(reserveInput, false),
        dispatch: (id) => budget.dispatch(id),
        get: (id) => budget.reservation(id),
        resolve: (id, state, evidenceDigest) =>
          budget.resolve(id, state, evidenceDigest),
      };
      // Only in-flight local-ledger reservations finish on legacyAdmission;
      // previously charged local guest units (at most 60 on
      // telegram-signup-free-v1) are not imported into SPEECH_BUDGET on the
      // UTC cutover day. For a strict daily cap, cut over at a UTC day
      // boundary with old work drained and no current-day old-ledger charges.
      legacyAdmission = openExistingLocalSpeechAdmission(
        this.ctx.storage,
        config.communityId,
        TELEGRAM_LOCAL_SPEECH_KEY_GENERATION,
      );
    } else {
      keyGeneration = TELEGRAM_LOCAL_SPEECH_KEY_GENERATION;
      admission = new CommunitySpeechAdmission(
        this.ctx.storage,
        {
          communityId: config.communityId,
          keyGeneration,
          dailyUnits: 61,
          websiteStudyReservedUnits: 1,
          telegramTrialUnits: 60,
        },
        now,
      );
    }
    let catalog;
    const references = telegramReferenceBindings(env);
    if (references) {
      const { selected, post, pins, bundle } = references;
      telegramCheck(
        post.communityId === config.communityId && post.origin === origin,
        "telegram_wrong_community",
        503,
      );
      const read = telegramReferenceAudioPort({ bucket: env.MEDIA, origin, bundle });
      catalog = telegramSelectedPostCatalog({
        selection: selected,
        scope: registration,
        readSite: selfFetch,
        readIpfs: publicReads.transport,
        referenceAudio: pins
          ? verifiedTelegramReferenceAudio(pins, post, read)
          : read,
      });
    } else {
      catalog = telegramPublishedCatalog({
        db: env.DB,
        config,
        reads: publicReads,
        origin,
        now,
        publicOffers: async () => ({ state: "unavailable" }),
        nextDrawAt: async () => null,
        songProgress: async () => {
          throw new Error("linked_song_progress_unavailable");
        },
        referenceAudio: telegramReferenceAudioPort({
          bucket: env.MEDIA,
          origin,
        }),
      });
    }
    return telegramSignupFreeMount({
      storage: this.ctx.storage,
      registration,
      origin,
      webhookOrigin: origin,
      // Never redirect media, account callbacks or webhook traffic to the page.
      ...(config.schema === "pirate.community-config/4" && config.app.memberOrigins?.length && { songSite: ports.songSite }),
      webhookSecret: input.webhookSecret,
      catalog,
      speech: {
        admission,
        ...(legacyAdmission ? { legacyAdmission } : {}),
        ...(sharedAdmission ? { sharedAdmission: true } : {}),
        keyGeneration,
        transcriber: env.COMMUNITY_SPEECH_SERVICE
          ? makeStudySpeechServiceTranscriber(
              env.COMMUNITY_SPEECH_SERVICE,
              20_000,
            )
          : makeStudyTranscriber(
              (env.ALIGNMENT_ELEVENLABS_API_KEY ?? "").replace(/\r?\n$/, ""),
              fetch,
              20_000,
              env.TELEGRAM_SPEECH_ENDPOINT || undefined,
            ),
      },
      trialLimits: TELEGRAM_GUEST_LIMITS,
      files: api,
      delivery: api,
      now,
    });
  }
  private composeDynamic(botId: string, generation: number) {
    const service = this.env.COMMUNITY_TELEGRAM_SERVICE!;
    const key = `${botId}:${generation}`;
    if (this.#dynamicMount?.key === key) return this.#dynamicMount;
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const internalSecret = Array.from(bytes, (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const proxyTransport: typeof fetch = async (reqInput, init) => {
      const req = new Request(reqInput, init);
      const parsed = new URL(req.url);
      const botMatch = /^\/bot[^/]+\/([A-Za-z][A-Za-z0-9_]{1,63})$/.exec(
        parsed.pathname,
      );
      const fileMatch = /^\/file\/bot[^/]+\/(.+)$/.exec(parsed.pathname);
      const headers = new Headers();
      headers.set("x-pirate-telegram-bot-id", botId);
      headers.set("x-pirate-telegram-generation", String(generation));
      const ct = req.headers.get("content-type");
      if (ct) headers.set("content-type", ct);
      const accept = req.headers.get("accept");
      if (accept) headers.set("accept", accept);
      if (botMatch) {
        return service.fetch(
          new Request(`https://telegram.internal/v1/bot/${botMatch[1]}`, {
            method: "POST",
            headers,
            body: await req.arrayBuffer(),
          }),
        );
      }
      if (fileMatch) {
        return service.fetch(
          new Request(`https://telegram.internal/v1/file/${fileMatch[1]}`, {
            method: "GET",
            headers,
          }),
        );
      }
      return Response.json({ ok: false, error_code: 404 }, { status: 404 });
    };
    const entry = {
      key,
      internalSecret,
      mount: this.composeWith({
        botId,
        generation,
        botToken: `${botId}:HostManagedTelegramProxy_0000000000`,
        webhookSecret: internalSecret,
        apiTransport: proxyTransport,
        trustProxyErrorHeader: true,
      }).catch((error) => {
        if (this.#dynamicMount?.key === key) this.#dynamicMount = undefined;
        throw error;
      }),
    };
    this.#dynamicMount = entry;
    return entry;
  }
  private compose() {
    return (this.#composition ??= (async () => {
      const env = this.env,
        botToken = (env.TELEGRAM_BOT_TOKEN ?? "").replace(/\r?\n$/, ""),
        webhookSecret = (env.TELEGRAM_WEBHOOK_SECRET ?? "").replace(/\r?\n$/, ""),
        rawBotId = env.TELEGRAM_BOT_ID ?? "",
        rawGeneration = env.TELEGRAM_BOT_GENERATION ?? "",
        generation = Number(rawGeneration);
      telegramCheck(
        typeof botToken === "string" &&
          botToken.length > 0 &&
          typeof webhookSecret === "string" &&
          /^[A-Za-z0-9_-]{32,256}$/.test(webhookSecret) &&
          String(generation) === rawGeneration &&
          Number.isSafeInteger(generation) &&
          generation > 0,
        "telegram_signup_free_configuration_invalid",
        503,
      );
      return this.composeWith({
        botId: rawBotId,
        generation,
        botToken,
        webhookSecret,
        apiTransport: fetch,
      });
    })().catch((error) => {
      this.#composition = undefined;
      throw error;
    }));
  }
  async fetch(request: Request) {
    try {
      // From the minute job. The site passes nothing but webhooks on to here.
      if (new URL(request.url).pathname === TELEGRAM_WAKE) {
        await wakeTelegramCleanup(this.ctx.storage);
        return Response.json({});
      }
      if (this.env.COMMUNITY_TELEGRAM_SERVICE && !this.env.TELEGRAM_BOT_TOKEN) {
        const url = new URL(request.url);
        if (
          url.origin !== deploymentProfile(this.env).origin ||
          url.pathname !== "/api/telegram/webhook" ||
          url.search ||
          url.hash
        ) {
          return new Response("not_found", { status: 404 });
        }
        if (request.method !== "POST") {
          return Response.json(
            { error: "method_not_allowed" },
            { status: 405, headers: { "cache-control": "no-store" } },
          );
        }
        const verify = await this.env.COMMUNITY_TELEGRAM_SERVICE.fetch(
          new Request("https://telegram.internal/v1/verify-webhook", {
            method: "POST",
            headers: {
              "x-telegram-bot-api-secret-token":
                request.headers.get("x-telegram-bot-api-secret-token") ?? "",
            },
          }),
        );
        if (!verify.ok) {
          return new Response(await verify.text(), {
            status: verify.status,
            headers: {
              "content-type":
                verify.headers.get("content-type") ?? "application/json",
              "cache-control": "no-store",
            },
          });
        }
        const active = (await verify.json()) as {
          botId: string;
          generation: number;
        };
        const entry = this.composeDynamic(active.botId, active.generation);
        const mount = await entry.mount;
        const headers = new Headers(request.headers);
        headers.set("x-telegram-bot-api-secret-token", entry.internalSecret);
        const verifiedRequest = new Request(request.url, {
          method: request.method,
          headers,
          body: request.method === "POST" ? await request.arrayBuffer() : undefined,
        });
        return await mount.fetch(verifiedRequest);
      }
      return await (await this.compose()).fetch(request);
    } catch (error) {
      if (error instanceof TelegramError || error instanceof CommunityError)
        return Response.json(
          {
            ...(error instanceof CommunityError && error.details
              ? error.details
              : {}),
            error: error.code,
          },
          { status: error.status, headers: { "cache-control": "no-store" } },
        );
      if (error instanceof StudySpeechError)
        return Response.json(
          { error: error.code },
          { status: 503, headers: { "cache-control": "no-store" } },
        );
      throw error;
    }
  }
  #failedAlarms = 0;
  /** Work that cannot run now, for example while the chain is unreachable,
   * always leaves another alarm, later each time up to a minute. */
  async alarm() {
    try {
      const connected = await this.work();
      // The minute job's own question, also while no bot is connected.
      this.#clock ??= telegramClock(this.ctx.storage, async () => {
        const ports = this.provided ?? dependencies(this.env);
        await freshAuthority(ports, ports.deployment ?? deploymentProfile(this.env))();
      }, (work) => this.ctx.waitUntil?.(work));
      await telegramCleanup(this.ctx.storage, this.#clock, connected?.alarm);
      this.#failedAlarms = 0;
    } catch (error) {
      const pause = Math.min(60_000, 1000 * 2 ** this.#failedAlarms++);
      await telegramAlarmScheduler(this.ctx.storage)(Date.now() + pause);
      throw error;
    }
  }
  /** Answers with the connected bot, if there is one. */
  private async work() {
    if (this.env.COMMUNITY_TELEGRAM_SERVICE && !this.env.TELEGRAM_BOT_TOKEN) {
      const active = await this.env.COMMUNITY_TELEGRAM_SERVICE.fetch(
        new Request("https://telegram.internal/v1/active", { method: "GET" }),
      );
      if (active.status === 404) {
        // The owner may connect the bot again, and nobody has to write first.
        if (hasWaitingTelegramWork(this.ctx.storage))
          await telegramAlarmScheduler(this.ctx.storage)(Date.now() + 300_000);
        return;
      }
      telegramCheck(active.ok, "telegram_active_unavailable", 503);
      const body = (await active.json()) as {
        botId?: unknown;
        generation?: unknown;
      };
      if (
        typeof body.botId !== "string" ||
        body.botId.length === 0 ||
        typeof body.generation !== "number" ||
        !Number.isSafeInteger(body.generation) ||
        body.generation <= 0
      ) {
        throw new TelegramError("telegram_active_unavailable", 503);
      }
      const entry = this.composeDynamic(body.botId, body.generation);
      const mount = await entry.mount;
      await mount.alarm();
      return mount;
    }
    const mount = await this.compose();
    await mount.alarm();
    return mount;
  }
}
