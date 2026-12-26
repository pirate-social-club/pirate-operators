// Pure migration selection for deployment packages. Kept free of package
// build imports so tests can load it directly.
import { insist } from "../packages/community/common.ts";

export const PUBLICATION_CONSENT_MIGRATION = "0020_publication_consent.sql";
export const PUBLICATION_INSTALLED_MIGRATION =
  "0021_publication_installed_selection.sql";
export const COMMUNITY_MEDIA_MIGRATION = "0015_community_media.sql";
export const LIVE_SWARM_PUBLICATION_MIGRATION = "0025_live_swarm_publication.sql";
export const LIVE_BROADCAST_ADMISSION_MIGRATION = "0026_live_broadcast_admission.sql";
export const LIVE_INGEST_IDENTITY_MIGRATION = "0027_live_ingest_identity.sql";
/** Widens the saved Study grader CHECK. Every Web2 release carries it, because a
 * Web2 lesson starts under grader v5 unless the host chose otherwise. */
export const STUDY_GRADER_V5_MIGRATION = "0028_study_grader_v5.sql";
export const LIVE_AFTER_STUDY_MIGRATION = "0029_live.sql";
export const LIVE_PAID_ORDERS_MIGRATION = "0031_live_paid_orders.sql";
export const DRAWING_SENDER_MIGRATION = "0032_drawing_sender.sql";
export const COIN_RECEIPTS_MIGRATION = "0033_community_coin_receipts.sql";
export const DANCE_MIGRATION = "0016_dance.sql";
export const DANCE_CANONICAL_MIGRATION = "0017_dance_canonical_controls.sql";
export const DANCE_PRIVATE_MIGRATION = "0022_dance_private_practice.sql";
export const DANCE_PRIVATE_VERDICT_MIGRATION =
  "0023_dance_private_verdict_release.sql";
export const REWARD_CLAIM_EXPIRY_MIGRATION = "0024_reward_claim_expiry.sql";
export const LEARNING_AUTHORITY_MIGRATION = "0018_learning_authority.sql";
export const REWARD_CLOSURE_MIGRATION = "0014_reward_closure_snapshots.sql";
export const OWNER_PUBLISHING_MIGRATION = "0012_owner_budget_windows.sql";
export const LEARNING_AUTHORIZATION_MIGRATION =
  "0013_learning_authorization.sql";
/**
 * Migrations a community package applies. Rewards, owner publishing and the
 * V4 sign-in authorization are opt-in, in that deployed order: V4 appends
 * after 0012, so it requires owner publishing, which requires rewards.
 */
export function communityMigrations(
  names: string[],
  selected: {
    rewards: boolean;
    ownerPublishing: boolean;
    v4: boolean;
    /** Fresh V5 journal or retained V5 recovery, independent of V4 login. */
    publicationConsent?: boolean;
    rewardClosure?: boolean;
    media?: boolean;
    dance?: boolean;
    /** Fresh private stores, independent of V4 login/public result authority. */
    privateDance?: boolean;
    /** Live broadcast admission and service-side Swarm publication state; only live profiles need it. */
    liveSwarm?: boolean;
    /** Explicit fresh Web2 Live selection only. */
    livePaid?: boolean;
    /** Study attempts graded by v5; Web2 releases select it. */
    studyGraderV5?: boolean;
    quicknet?: boolean;
    /** Only a Quicknet profile that names a drawingWallet. */
    drawingSender?: boolean;
    /** Community coin completion receipts saved atomically with finished activities. */
    coinReceipts?: boolean;
  },
) {
  insist(
    !selected.ownerPublishing || selected.rewards,
    "owner_publishing_rewards_selection_required",
    409,
  );
  insist(
    !selected.v4 || selected.ownerPublishing,
    "learning_v4_publishing_selection_required",
    409,
  );
  insist(
    !selected.rewardClosure || selected.v4,
    "reward_closure_v4_selection_required",
    409,
  );
  insist(
    !selected.media || selected.v4,
    "community_media_v4_selection_required",
    409,
  );
  insist(
    !selected.dance || (selected.media && selected.rewardClosure),
    "dance_media_reward_selection_required",
    409,
  );
  // A Study v5 installation already ends at 0028. Keep the legacy sequence
  // for non-Study packages and append once after Study everywhere else.
  insist(!selected.quicknet || (selected.rewards && selected.rewardClosure && selected.studyGraderV5 &&
    names.includes("0030_quicknet.sql")), "quicknet_schema_required", 409);
  insist(!selected.drawingSender || (selected.quicknet && names.includes(DRAWING_SENDER_MIGRATION)),
    "drawing_sender_schema_required", 409);
  insist(!selected.coinReceipts || names.includes(COIN_RECEIPTS_MIGRATION),
    "coin_receipts_schema_required", 409);
  if (selected.livePaid === true) {
    insist(
      selected.liveSwarm === true && selected.studyGraderV5 === true &&
        [STUDY_GRADER_V5_MIGRATION, LIVE_AFTER_STUDY_MIGRATION, LIVE_PAID_ORDERS_MIGRATION]
          .every((name) => names.filter((p) => p === name).length === 1),
      "live_paid_schema_required",
      409,
    );
  }
  const legacyLive = selected.liveSwarm && !selected.studyGraderV5;
  return names
    .filter((p) => /^\d{4}_.+\.sql$/.test(p))
    .filter((p) => p !== "0030_quicknet.sql" || selected.quicknet)
    .filter((p) => p !== DRAWING_SENDER_MIGRATION || selected.drawingSender === true)
    .filter((p) => p !== COIN_RECEIPTS_MIGRATION || selected.coinReceipts === true)
    .filter((p) => p !== LIVE_AFTER_STUDY_MIGRATION || (selected.liveSwarm && selected.studyGraderV5))
    .filter((p) => p !== LIVE_PAID_ORDERS_MIGRATION || selected.livePaid === true)
    .filter((p) => p !== "0011_manual_rewards.sql" || selected.rewards)
    .filter((p) => p !== OWNER_PUBLISHING_MIGRATION || selected.ownerPublishing)
    .filter((p) => p !== LEARNING_AUTHORIZATION_MIGRATION || selected.v4)
    .filter((p) => p !== REWARD_CLOSURE_MIGRATION || selected.rewardClosure)
    .filter(
      (p) =>
        p !== COMMUNITY_MEDIA_MIGRATION ||
        selected.media ||
        selected.privateDance,
    )
    .filter(
      (p) => p !== DANCE_MIGRATION || selected.dance || selected.privateDance,
    )
    .filter(
      (p) =>
        p !== DANCE_CANONICAL_MIGRATION ||
        selected.dance ||
        selected.privateDance,
    )
    .filter((p) => p !== DANCE_PRIVATE_MIGRATION || selected.privateDance)
    .filter(
      (p) => p !== DANCE_PRIVATE_VERDICT_MIGRATION || selected.privateDance,
    )
    .filter((p) => p !== REWARD_CLAIM_EXPIRY_MIGRATION || selected.rewards)
    .filter((p) => p !== LIVE_SWARM_PUBLICATION_MIGRATION || legacyLive)
    .filter((p) => p !== LIVE_BROADCAST_ADMISSION_MIGRATION || legacyLive)
    .filter((p) => p !== LIVE_INGEST_IDENTITY_MIGRATION || legacyLive)
    .filter((p) => p !== STUDY_GRADER_V5_MIGRATION || selected.studyGraderV5)
    .filter((p) => p !== LEARNING_AUTHORITY_MIGRATION || selected.v4)
    .filter(
      (p) => p !== PUBLICATION_CONSENT_MIGRATION || selected.publicationConsent,
    )
    .filter(
      (p) =>
        p !== PUBLICATION_INSTALLED_MIGRATION || selected.publicationConsent,
    )
    .sort();
}
export const MANAGED_MIGRATIONS = [
  "0001_managed.sql",
  "0002_release_operations.sql",
  "0003_owner_curated.sql",
] as const;
export const MANAGED_OWNER_PUBLISHING_MIGRATION =
  "0004_owner_budget_windows.sql";
export const managedMigrations = (ownerPublishing: boolean) => [
  ...MANAGED_MIGRATIONS,
  ...(ownerPublishing ? [MANAGED_OWNER_PUBLISHING_MIGRATION] : []),
];
