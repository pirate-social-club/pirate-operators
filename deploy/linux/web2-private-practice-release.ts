import assert from "node:assert/strict";
import type { Address } from "viem";
import { hashJson, insist } from "../../packages/community/common.ts";
import { digest } from "../../packages/protocol/index.ts";
import {
  studyPrivateV5Profile,
  type StudyPrivateV5Profile,
} from "../../packages/study/private-v5.ts";
import type { DancePrivatePolicyV2 } from "../../services/dance-private-catalogue.ts";
import type { Web2CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";
import {
  readPrivatePracticeProfile,
  type PrivatePracticeProfile,
} from "../../services/community-private-practice-profile.ts";
import type { SpeechAdmissionPolicy } from "../../services/study-speech-admission.ts";
import { parseCanonicalDanceSourceV2 } from "../../services/dance-canonical-verdict-publisher.ts";
import {
  renderFullNativeConfig,
  type NativeBinding,
  type NativeGraph,
} from "./full-native-config.ts";

export interface Web2PrivatePracticeLearningSelection {
  study: boolean;
  karaoke: boolean;
  profile: StudyPrivateV5Profile;
  speechAdmission: SpeechAdmissionPolicy;
  speechBudget: { service: string; className: string };
  karaokeOperator: {
    service: string;
    address: Address;
    origin: string;
    communityAddress: Address;
    paymentChainId: number;
    signatureChainId: number;
    paymentToken: Address;
    rpcUrl: string;
    signerKeyFile: string;
    quoteValidFrom?: number;
    quoteValidUntil?: number;
  };
}

export interface CanonicalDanceSourceV2Json {
  schema: "pirate.dance-canonical-source/2";
  domain: { chainId: string; verifier: Address; communityId: string };
  pin: {
    directory: Address;
    directoryRuntimeHash: string;
    consentRegistry: Address;
    consentRegistryRuntimeHash: string;
    posts: Address;
    postsRuntimeHash: string;
    executionRule: string;
    learnerConsentPolicyHash: string;
    reviewerConsentPolicyHash: string;
    publicityPolicyHash: string;
    rulesSha256: string;
    termsSha256: string;
    rubricSha256: string;
    mediaPolicySha256: string;
    deploymentBlock: string;
    runtimeCodeHash: string;
  };
  sourceHash: string;
  capturePolicy: Address;
  capturePolicyRuntimeHash: string;
}

export interface Web2PrivatePracticeDanceSelection {
  policy: DancePrivatePolicyV2;
  source: CanonicalDanceSourceV2Json;
  rendererService: string;
  publisherKeyFile: string;
}

export interface Web2PrivatePracticeReleaseInput {
  deployment: Web2CommunityDeploymentProfile;
  learning?: Web2PrivatePracticeLearningSelection;
  dance?: Web2PrivatePracticeDanceSelection;
}

export interface Web2PrivatePracticeReleaseBindings {
  profile: PrivatePracticeProfile;
  migrations: {
    rewards: true;
    ownerPublishing: true;
    v4: true;
    rewardClosure: true;
    media: true;
    dance: true;
    privateDance?: true;
  };
  applicationBindings: NativeBinding[];
  secretBindings: Array<{ name: string; path: string }>;
  communitySpeech: boolean;
}

const SERVICE_NAME = /^[a-z][a-z0-9-]*$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function assertPrivateSecretPath(path: string, label: string) {
  assert(
    typeof path === "string" &&
      path.startsWith("/") &&
      !path.split("/").includes("..") &&
      !/[\x00-\x1f\x7f]/.test(path),
    `invalid_${label}_path`,
  );
}

/** Canonical Linux Web2 release producer for opt-in Study, Karaoke, and Dance.
 *
 * Validates activity selection against the community deployment profile, emits
 * serializable Worker bindings (including DANCE_PRIVATE_V2_POLICY_JSON,
 * DANCE_PRIVATE_V2_SOURCE_JSON, DANCE_PRIVATE_V2_RENDERER, and combined
 * Study/Karaoke bindings), keeps private signing keys strictly in
 * secretBindings as file embeds, and never places ELEVENLABS_API_KEY into
 * release bindings (the host speech vault serves COMMUNITY_SPEECH_SERVICE over
 * a private Unix socket instead). */
export function buildWeb2PrivatePracticeReleaseBindings(
  input: Web2PrivatePracticeReleaseInput,
): Web2PrivatePracticeReleaseBindings {
  const { deployment, learning, dance } = input;
  insist(
    deployment.schema === "pirate.community-deployment/2",
    "web2_deployment_profile_required",
    409,
  );
  const studySelected = Boolean(learning?.study);
  const karaokeSelected = Boolean(learning?.karaoke);
  const danceSelected = Boolean(dance);
  insist(
    studySelected || karaokeSelected || danceSelected,
    "web2_private_practice_selection_empty",
    409,
  );

  const communityId = deployment.directoryProfile.communityId;
  const installationId = deployment.directoryProfile.installationId;
  const deploymentDigest = hashJson(deployment);

  const applicationBindings: NativeBinding[] = [];
  const secretBindings: Array<{ name: string; path: string }> = [];

  let studyProfileHash: string | null = null;
  if (learning) {
    insist(
      studySelected || karaokeSelected,
      "web2_learning_activity_required",
      409,
    );
    const validatedProfile = studyPrivateV5Profile(learning.profile);
    insist(
      validatedProfile.communityId === communityId &&
        validatedProfile.speechPolicyHash === digest(learning.speechAdmission) &&
        learning.speechAdmission.communityId === communityId &&
        learning.speechAdmission.dailyUnits > 0 &&
        learning.speechAdmission.websiteStudyReservedUnits > 0 &&
        learning.speechAdmission.websiteStudyReservedUnits <=
          learning.speechAdmission.dailyUnits,
      "web2_learning_profile_invalid",
      409,
    );
    assert(
      SERVICE_NAME.test(learning.speechBudget.service) &&
        /^[A-Za-z][A-Za-z0-9_]*$/.test(learning.speechBudget.className),
      "web2_speech_budget_binding_invalid",
    );
    const op = learning.karaokeOperator;
    assert(
      SERVICE_NAME.test(op.service) &&
        ADDRESS.test(op.address) &&
        ADDRESS.test(op.communityAddress) &&
        ADDRESS.test(op.paymentToken) &&
        [31337, 6343].includes(op.paymentChainId) &&
        Number.isSafeInteger(op.signatureChainId) &&
        op.signatureChainId > 0,
      "web2_karaoke_operator_binding_invalid",
    );
    new URL(op.origin);
    new URL(op.rpcUrl);
    assertPrivateSecretPath(op.signerKeyFile, "karaoke_signer_key");

    studyProfileHash = hashJson(validatedProfile);
    if (studySelected) {
      applicationBindings.push({ name: "STUDY_RUNTIME", text: "private-v5" });
    }
    applicationBindings.push(
      {
        name: "STUDY_PRIVATE_V5_PROFILE",
        text: JSON.stringify(validatedProfile),
      },
      {
        name: "SPEECH_ADMISSION_CONFIG",
        text: JSON.stringify(learning.speechAdmission),
      },
      {
        name: "SPEECH_BUDGET",
        durable: {
          service: learning.speechBudget.service,
          className: learning.speechBudget.className,
        },
      },
      { name: "KARAOKE_SERVICE_MODE", text: "internal" },
      { name: "KARAOKE_OPERATOR", service: op.service },
      { name: "KARAOKE_OPERATOR_ADDRESS", text: op.address },
      { name: "KARAOKE_OPERATOR_ORIGIN", text: op.origin },
      { name: "KARAOKE_COMMUNITY_ADDRESS", text: op.communityAddress },
      { name: "KARAOKE_PAYMENT_CHAIN_ID", text: String(op.paymentChainId) },
      { name: "KARAOKE_SIGNATURE_CHAIN_ID", text: String(op.signatureChainId) },
      { name: "KARAOKE_PAYMENT_ASSET", text: op.paymentToken },
      { name: "KARAOKE_RPC_URL", text: op.rpcUrl },
    );
    if (op.quoteValidFrom !== undefined) {
      applicationBindings.push({
        name: "QUOTE_VALID_FROM",
        text: String(op.quoteValidFrom),
      });
    }
    if (op.quoteValidUntil !== undefined) {
      applicationBindings.push({
        name: "QUOTE_VALID_UNTIL",
        text: String(op.quoteValidUntil),
      });
    }
    secretBindings.push({
      name: "KARAOKE_SIGNER_PRIVATE_KEY",
      path: op.signerKeyFile,
    });
  }

  let dancePolicyHash: string | null = null;
  if (dance) {
    assert(
      SERVICE_NAME.test(dance.rendererService),
      "web2_dance_renderer_service_invalid",
    );
    assertPrivateSecretPath(dance.publisherKeyFile, "dance_publisher_key");
    const rawSourceJson = JSON.stringify(dance.source);
    const parsedSource = parseCanonicalDanceSourceV2(rawSourceJson);
    insist(
      parsedSource.source.domain.communityId.toLowerCase() ===
        communityId.toLowerCase(),
      "web2_dance_source_community_mismatch",
      409,
    );
    dancePolicyHash = hashJson(dance.policy);
    applicationBindings.push(
      {
        name: "DANCE_PRIVATE_V2_POLICY_JSON",
        text: JSON.stringify(dance.policy),
      },
      {
        name: "DANCE_PRIVATE_V2_SOURCE_JSON",
        text: rawSourceJson,
      },
      {
        name: "DANCE_PRIVATE_V2_RENDERER",
        service: dance.rendererService,
      },
    );
    secretBindings.push({
      name: "DANCE_PUBLISHER_PRIVATE_KEY",
      path: dance.publisherKeyFile,
    });
  }

  const rawProfile = {
    schema: "pirate.community-private-practice/1" as const,
    communityId,
    installationId,
    deploymentDigest,
    activities: {
      study:
        studySelected && studyProfileHash
          ? { kind: "private-v5" as const, profileHash: studyProfileHash }
          : null,
      karaoke:
        karaokeSelected && studyProfileHash
          ? { kind: "private-v5" as const, profileHash: studyProfileHash }
          : null,
      dance:
        danceSelected && dancePolicyHash
          ? { kind: "private-v2" as const, policyHash: dancePolicyHash }
          : null,
    },
  };
  const profile = readPrivatePracticeProfile(JSON.stringify(rawProfile), {
    communityId,
    installationId,
    deploymentDigest,
  });
  insist(profile !== null, "private_practice_profile_invalid", 503);

  applicationBindings.unshift({
    name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
    text: JSON.stringify(rawProfile),
  });

  // Never permit plaintext ElevenLabs keys in release bindings.
  for (const entry of applicationBindings) {
    assert(
      !/KEY|SECRET|TOKEN|PASSWORD/.test(entry.name),
      `release_application_binding_secret_refused:${entry.name}`,
    );
  }
  for (const secret of secretBindings) {
    assert(
      secret.name !== "ELEVENLABS_API_KEY" &&
        secret.name !== "ALIGNMENT_ELEVENLABS_API_KEY",
      "elevenlabs_key_must_stay_in_host_speech_vault",
    );
  }

  return {
    profile,
    migrations: {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
      ...(danceSelected ? { privateDance: true as const } : {}),
    },
    applicationBindings,
    secretBindings,
    communitySpeech: studySelected || karaokeSelected,
  };
}

/** Merges produced private-practice bindings into a NativeGraph and validates
 * the resulting workerd configuration via renderFullNativeConfig. */
export function applyWeb2PrivatePracticeToGraph(
  graph: NativeGraph,
  produced: Web2PrivatePracticeReleaseBindings,
  options?: { communityPins?: boolean },
): { graph: NativeGraph; renderedConfig: string } {
  const existingApp = new Set(graph.applicationBindings.map((b) => b.name));
  const existingSecret = new Set(graph.secretBindings.map((b) => b.name));
  for (const b of produced.applicationBindings) {
    assert(
      !existingApp.has(b.name),
      `duplicate_application_binding:${b.name}`,
    );
  }
  for (const s of produced.secretBindings) {
    assert(!existingSecret.has(s.name), `duplicate_secret_binding:${s.name}`);
  }
  const merged: NativeGraph = {
    ...structuredClone(graph),
    applicationBindings: [
      ...structuredClone(graph.applicationBindings),
      ...structuredClone(produced.applicationBindings),
    ],
    secretBindings: [
      ...structuredClone(graph.secretBindings),
      ...structuredClone(produced.secretBindings),
    ],
  };
  const renderedConfig = renderFullNativeConfig(
    merged,
    "serve",
    "1".repeat(64),
    undefined,
    merged.socket,
    options?.communityPins ?? true,
    produced.communitySpeech,
  );
  return { graph: merged, renderedConfig };
}
