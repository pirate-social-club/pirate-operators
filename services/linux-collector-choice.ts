import { zeroAddress } from "viem";
import type { Web2InstallEnrollment } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2CollectorGraph } from "../deploy/linux/web2-runtime-binding.ts";
import { hashJson, insist } from "../packages/community/common.ts";
import { address } from "../packages/community/manifest-core.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import type { Web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import type { Web2PublishingActivation } from "../packages/community/web2-publishing-activation.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { web2AccountFence, web2ApplicationRelease } from "./application-native-readback.ts";
import { web2PublishingActivationEnvironment, type CommunityEnv } from "./community-application.ts";
import { communityPrivatePractice } from "./community-private-practice.ts";
import { siteCollectorSelection } from "./linux-recognition-confirmation.ts";

// Private input from one admitted boot. The host independently checks the
// active plan, policy graph, applied activations, enrollment and signed slots.
export interface SiteInstallation {
  env: CommunityEnv;
  choice: Web2CollectorGraph["recognitionCollector"];
  installationId: string;
  planDigest: string;
  originalSha256: string;
  registrationTransaction: string;
  safe: Web2InstallEnrollment;
  managedProfileHash: string | undefined;
  managedProfileGeneration: number;
  attachmentDigest: string;
  custodyBindingDigest: string;
  selectionDigest: string;
  active?: { configurationRevision: number; learningRecords: string; digest: string;
    configurationSha256: string; profileHash: string };
}

export async function linuxCollectorChoice(input: SiteInstallation) {
  insist(!("selection" in input), "collector_selection_unexpected", 409);
  const { env: bindings, ...pins } = input;
  const { choice, active, safe } = structuredClone(pins);
  insist(choice, "collector_unselected", 409);
  const env = { ...bindings };
  const { original, generation } = await web2ApplicationRelease(env);
  // Read the exact upgrade text just verified against the active D1 row.
  // Publishing activation still refers to the immutable original plan.
  const plan = env.NATIVE_APPLICATION_UPGRADE_JSON
    ? (JSON.parse(env.NATIVE_APPLICATION_UPGRADE_JSON) as Web2NativeUpgrade).record.body
    : original.record.body;
  insist(plan.installationId === pins.installationId && nativeDigest(plan) === pins.planDigest &&
    choice.generation === generation && choice.targetDigest === plan.targetDigest, "collector_target_changed", 409);
  const { draft, publishingAttachmentDigest } = original.record.body, first = draft.configuration;
  insist(first.configurationRevision === 1 && first.learningRecords === zeroAddress &&
    hashJson(first) === pins.originalSha256 && env.COMMUNITY_DEPLOYMENT_PROFILE_JSON &&
    hashJson(JSON.parse(env.COMMUNITY_DEPLOYMENT_PROFILE_JSON)) === hashJson(draft.deployment),
    "collector_original_changed", 409);

  const text = env.WEB2_PUBLISHING_ACTIVATION_JSON;
  insist(text, "collector_activation_required", 409);
  const activatedEnv = { ...await web2PublishingActivationEnvironment({ ...env, MANAGED_PROFILE_HASH: "" }, original),
    CATALOG_ACCOUNT_FENCE: web2AccountFence(env.DB, original, draft.deployment) };
  const activation: Web2PublishingActivation = JSON.parse(text).body;
  insist(pins.managedProfileHash && activatedEnv.MANAGED_PROFILE_HASH === pins.managedProfileHash &&
    activation.managedProfileGeneration && activation.managedProfileGeneration === pins.managedProfileGeneration &&
    first.policies.recognition && activatedEnv.RECOGNITION_PROFILE_JSON &&
    hashJson(recognitionProfile(JSON.parse(activatedEnv.RECOGNITION_PROFILE_JSON))) === hashJson(first.policies.recognition),
    "collector_profile_changed", 409);
  insist(activation.attachmentDigest === pins.attachmentDigest &&
    (publishingAttachmentDigest === undefined || publishingAttachmentDigest === activation.attachmentDigest) &&
    activation.attachment.custodyBindingDigest === pins.custodyBindingDigest &&
    activatedEnv.WEB2_PUBLISHING_SELECTION_SHA256 === pins.selectionDigest, "collector_attachment_changed", 409);

  const practice = communityPrivatePractice(activatedEnv, draft.deployment);
  let target = first;
  if (active) {
    insist(active.configurationRevision === 2 && choice.expectedLearningRecords === active.learningRecords &&
      choice.privatePracticeDigest && choice.privatePracticeDigest === active.digest &&
      practice && hashJson(practice) === active.profileHash, "collector_practice_changed", 409);
    target = { ...first, configurationRevision: 2, learningRecords: address(active.learningRecords) };
    insist(hashJson(target) === active.configurationSha256, "collector_practice_target_changed", 409);
  } else {
    insist(active === undefined && !("expectedLearningRecords" in choice) && !("privatePracticeDigest" in choice) && !practice,
      "collector_practice_changed", 409);
  }
  insist(safe.schema === "pirate.linux-web2-enrollment-evidence/1" && "safeBlock" in safe &&
    safe.safeBlock && safe.safeBlockHash && !("includedBlock" in safe), "collector_unsettled", 409);
  const selection = siteCollectorSelection(target);
  insist(safe.transactionHash === pins.registrationTransaction && safe.configurationRevision === target.configurationRevision &&
    "0x" + safe.configurationSha256 === selection.configurationSha256, "collector_selection_stale", 409);
  return { activatedEnv, target, selection };
}
