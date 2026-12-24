import { hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  isWeb2Deployment,
  type CommunityDeploymentProfile,
} from "./community-deployment-profile.ts";
import {
  readPrivatePracticeProfile,
  type PrivatePracticeProfile,
} from "./community-private-practice-profile.ts";
import { studyVersion, type StudyEnv } from "./study-community.ts";
import { karaokeAvailable } from "./karaoke-community.ts";
import { privateStudyV5Profile } from "./study-v5-profile.ts";
import { web2RewardProfile } from "../packages/rewards/validation.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
export interface CommunityPrivatePracticeEnv extends StudyEnv {
  COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON?: string;
  REWARDS_PROFILE_JSON?: string;
  NATIVE_APPLICATION_ORIGINAL_JSON?: string;
}
export function communityPrivatePractice(
  env: CommunityPrivatePracticeEnv,
  deployment: CommunityDeploymentProfile,
) {
  if (!isWeb2Deployment(deployment)) {
    insist(
      env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON === undefined,
      "private_practice_deployment_changed",
      503,
    );
    return null;
  }
  return readPrivatePracticeProfile(
    env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON,
    {
      communityId: deployment.directoryProfile.communityId,
      installationId: deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(deployment),
    },
  );
}
/** An installed site gets its activities with the owner's last approval. If the
 * block of that approval is replaced, the chain again has the configuration
 * before it, and the activities stop until the approval is back. */
function requireApprovedLearning(env: CommunityPrivatePracticeEnv, config: CommunityConfig) {
  insist(!env.NATIVE_APPLICATION_ORIGINAL_JSON || config.learningRecords.toLowerCase() ===
    privateStudyV5Profile(env, config.communityId).contract.toLowerCase(),
    "private_practice_approval_missing", 503);
}
export function requirePrivateStudy(
  env: CommunityPrivatePracticeEnv,
  config: CommunityConfig,
  selection: PrivatePracticeProfile | null,
) {
  const selected = selection?.activities.study;
  insist(
    selected &&
      studyVersion(env, config) === 5 &&
      hashJson(privateStudyV5Profile(env, config.communityId)) ===
        selected.profileHash,
    "study_private_v5_runtime_required",
    503,
  );
  requireApprovedLearning(env, config);
}
export function requirePrivateKaraoke(
  env: CommunityPrivatePracticeEnv,
  config: CommunityConfig,
  selection: PrivatePracticeProfile | null,
) {
  const selected = selection?.activities.karaoke;
  insist(
    selected &&
      env.KARAOKE_SERVICE_MODE === "internal" &&
      karaokeAvailable(env, config) &&
      hashJson(privateStudyV5Profile(env, config.communityId)) ===
        selected.profileHash,
    "karaoke_private_v5_runtime_required",
    503,
  );
  requireApprovedLearning(env, config);
}
export function requirePrivateRewards(
  env: CommunityPrivatePracticeEnv,
  selection: PrivatePracticeProfile | null,
): RewardsProfile {
  const selected = selection?.activities.rewards;
  insist(
    selected && typeof env.REWARDS_PROFILE_JSON === "string",
    "rewards_web2_runtime_required",
    503,
  );
  const profile = web2RewardProfile(env.REWARDS_PROFILE_JSON);
  insist(
    hashJson(profile) === selected.profileHash,
    "rewards_web2_runtime_required",
    503,
  );
  return profile;
}
