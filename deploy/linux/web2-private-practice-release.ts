import assert from "node:assert/strict";
import { posix } from "node:path";
import type { Address } from "viem";
import { hashJson, insist } from "../../packages/community/common.ts";
import { digest } from "../../packages/protocol/index.ts";
import {
  operatorAuthorityDigest,
  quicknetOffchainSource,
} from "../../packages/rewards/quicknet-authority.ts";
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
import type { RewardsProfile } from "../../packages/rewards/contracts.ts";
import { MEGAPOT_DEFAULT_RPC_URL } from "../../packages/rewards/megapot.ts";
import {
  rewardAmount,
  web2RewardProfile,
  quicknetRelayOrigin,
} from "../../packages/rewards/validation.ts";
export interface SpeechAdmissionPolicy {
  communityId: string;
  keyGeneration: string;
  dailyUnits: number;
  websiteStudyReservedUnits: number;
  telegramTrialUnits: number;
  perAccountDailyUnits?: number;
}
import { parseCanonicalDanceSourceV2 } from "../../services/dance-canonical-verdict-publisher.ts";
import {
  assertPublicHttpsRewardsUrl,
  web2StudyRewardSourceHash,
} from "../../services/web2-song-rewards.ts";

export const PRODUCTION_VERY_BRIDGE_ORIGIN = "https://bridge.very.org";
export const PRODUCTION_VERY_VERIFIER_ORIGIN = "https://verify.very.org";
import {
  renderFullNativeConfig,
  type NativeBinding,
  type NativeGraph,
} from "./full-native-config.ts";

export const WEB2_OPERATOR_ACTOR_MODULE = {
  source: "services/karaoke-audio-runtime.ts",
  output: "operator.mjs",
} as const;

export const DRAWING_KEY_BINDING = "DRAWING_SIGNER_PRIVATE_KEY";

export const WEB2_DANCE_RENDERER_ACTOR_MODULE = {
  source: "services/dance-private-renderer-worker.ts",
  output: "dance-renderer.mjs",
} as const;

export interface Web2PrivatePracticeActivityFlags {
  study?: boolean;
  karaoke?: boolean;
  dance?: boolean;
  rewards?: boolean;
}

export function web2PrivatePracticeActorModules(
  flags: Web2PrivatePracticeActivityFlags,
): Array<{ source: string; output: string }> {
  const modules: Array<{ source: string; output: string }> = [];
  if (flags.study || flags.karaoke) {
    modules.push({ ...WEB2_OPERATOR_ACTOR_MODULE });
  }
  if (flags.dance) {
    modules.push({ ...WEB2_DANCE_RENDERER_ACTOR_MODULE });
  }
  return modules;
}

export function web2PrivatePracticeMigrations(
  flags: Web2PrivatePracticeActivityFlags,
) {
  return {
    rewards: true as const,
    ownerPublishing: true as const,
    v4: true as const,
    rewardClosure: true as const,
    media: true as const,
    dance: true as const,
    studyGraderV5: true as const,
    ...(flags.dance ? { privateDance: true as const } : {}),
  };
}

export interface Web2PrivatePracticeLearningSelection {
  study: boolean;
  karaoke: boolean;
  profile: StudyPrivateV5Profile;
  speechAdmission: SpeechAdmissionPolicy;
  speechBudget: { service: string; className: string };
  karaokeOperator: {
    service: string;
    module?: string;
    role?: string;
    stateRoot?: string;
    address: Address;
    issuerAddress?: Address;
    origin: string;
    communityAddress: Address;
    paymentChainId: number;
    signatureChainId: number;
    paymentToken: Address;
    paymentsContract?: Address;
    rpcUrl: string;
    signerKeyFile: string;
    operatorKeyFile?: string;
    cutoff?: number;
    quoteValidFrom?: number;
    quoteValidUntil?: number;
    realtimeSpeechUrl?: string;
    initialNow?: number;
  };
}

export interface CanonicalDanceSourceV2Json {
  schema: "pirate.dance-canonical-source/2";
  domain: { chainId: string; verifier: Address; communityId: string };
  pin: {
    directory: Address;
    directoryRuntimeHash: string;
    learningRecords: Address;
    learningRecordsRuntimeHash: string;
    posts: Address;
    postsRuntimeHash: string;
    executionRule: string;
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
  rendererModule?: string;
  rendererRole?: string;
  rendererStateRoot?: string;
  rendererUpstreamUrl?: string;
  publisherKeyFile: string;
}

export interface Web2PrivatePracticeRewardsSelection {
  profile: RewardsProfile;
  /** Required for mode: "simulated"; refused for mode: "live-testnet". */
  simulatedPrizeUsdcAtomic?: string;
  simulatedVeryBridgeUrl?: string;
  simulatedVeryVerifierUrl?: string;
  /** Optional Base mainnet (8453) HTTPS RPC URL for mode: "live-testnet"
   * (defaults to https://mainnet.base.org); refused for mode: "simulated". */
  megapotRpcUrl?: string;
  /** Required with, and only with, a Quicknet profile that has a drawingWallet.
   * The managed key channel writes this file; no key text enters a policy. */
  drawingKeyFile?: string;
}

export interface Web2PrivatePracticeReleaseInput {
  deployment: Web2CommunityDeploymentProfile;
  durableScope?: string;
  learning?: Web2PrivatePracticeLearningSelection;
  dance?: Web2PrivatePracticeDanceSelection;
  rewards?: Web2PrivatePracticeRewardsSelection;
}

/** Policy-level opt-in carried inside `Web2RuntimeBindingPolicy`. Community ID
 * and deployment binding are supplied dynamically from the accepted enrollment
 * draft inside `createWeb2RuntimeBinder`. Principal rotation between rev 1 and
 * rev >= 2 is explicitly unsupported for this release profile. */
export interface Web2PrivatePracticePolicySelection {
  schema: "pirate.web2-private-practice-policy/1";
  learning?: {
    study: boolean;
    karaoke: boolean;
    contract: Address;
    releaseHash: string;
    speechAdmission: Omit<SpeechAdmissionPolicy, "communityId">;
    speechBudget: { service: string; className: string };
    karaokeOperator: Omit<
      Web2PrivatePracticeLearningSelection["karaokeOperator"],
      "origin" | "quoteValidFrom" | "quoteValidUntil"
    > & {
      origin?: string;
      quoteValidFrom: number;
      quoteValidUntil: number;
    };
  };
  dance?: Web2PrivatePracticeDanceSelection;
  rewards?: Web2PrivatePracticeRewardsSelection;
}

/** Derives the strict rev >= 2 enrollment revision binding from a signed
 * `Web2PrivatePracticePolicySelection` so both binder and launcher verify the
 * exact selected LearningResultsV5 contract, Dance policy revision, and
 * unchanged rev-1 controller and publisher principals. */
export function web2PrivatePracticeRevisionBinding(
  selection: Web2PrivatePracticePolicySelection,
): {
  learningContract: Address;
  configurationRevision?: number;
} {
  insist(
    selection.schema === "pirate.web2-private-practice-policy/1",
    "web2_private_practice_policy_invalid",
    409,
  );
  const raw = selection as unknown as Record<string, unknown>;
  assert(
    !("approvedController" in raw) && !("approvedPublisher" in raw),
    "web2_private_practice_principal_rotation_unsupported",
  );
  for (const key of Object.keys(raw)) {
    assert(
      key === "schema" ||
        key === "learning" ||
        key === "dance" ||
        key === "rewards",
      "web2_private_practice_policy_unknown_field",
    );
  }
  const studyContract = selection.learning?.contract;
  const danceContract = selection.dance?.source.pin.learningRecords;
  if (studyContract && danceContract) {
    assert(
      studyContract.toLowerCase() === danceContract.toLowerCase(),
      "web2_private_practice_learning_contract_mismatch",
    );
  }
  const learningContract = (studyContract ?? danceContract)?.toLowerCase() as
    | Address
    | undefined;
  assert(
    learningContract &&
      ADDRESS.test(learningContract) &&
      learningContract !== ZERO_ADDRESS,
    "web2_private_practice_learning_contract_required",
  );
  return {
    learningContract,
    ...(selection.dance
      ? { configurationRevision: selection.dance.policy.configurationRevision }
      : {}),
  };
}

export interface Web2PrivatePracticeReleaseBindings {
  profile: PrivatePracticeProfile;
  quicknetSource?: string;
  migrations: {
    rewards: true;
    ownerPublishing: true;
    v4: true;
    rewardClosure: true;
    media: true;
    dance: true;
    studyGraderV5: true;
    privateDance?: true;
    quicknet?: true;
    drawingSender?: true;
  };
  actorModules: Array<{ source: string; output: string }>;
  actors: NativeGraph["actors"];
  requiredRoles: string[];
  stateRoots: Record<string, string>;
  applicationBindings: NativeBinding[];
  secretBindings: Array<{ name: string; path: string }>;
  communitySpeech: boolean;
  communityDanceRenderer: boolean;
  communityCoin: boolean;
}

const SERVICE_NAME = /^[a-z][a-z0-9-]*$/;
const MODULE_FILE = /^[A-Za-z0-9_.-]+$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

function assertPrivateAbsolutePath(path: string, label: string) {
  assert(
    typeof path === "string" &&
      path.startsWith("/") &&
      !path.split("/").includes("..") &&
      !/[\x00-\x1f\x7f]/.test(path),
    `invalid_${label}_path`,
  );
}

/** Resolves a `Web2RuntimeBindingPolicy.privatePractice` selection against the
 * accepted enrollment deployment and durable scope. */
export function buildWeb2PrivatePracticeFromPolicy(
  deployment: Web2CommunityDeploymentProfile,
  durableScope: string,
  selection: Web2PrivatePracticePolicySelection,
): Web2PrivatePracticeReleaseBindings {
  web2PrivatePracticeRevisionBinding(selection);
  const communityId = deployment.directoryProfile.communityId;
  const learning: Web2PrivatePracticeLearningSelection | undefined =
    selection.learning
      ? (() => {
          const speechAdmission: SpeechAdmissionPolicy = {
            ...selection.learning.speechAdmission,
            communityId,
          };
          const profile: StudyPrivateV5Profile = {
            schema: "pirate.study-private-runtime/5",
            version: 5,
            chainId: 6343,
            communityId,
            sourceChainId: 6343,
            contract: selection.learning.contract,
            releaseHash: selection.learning.releaseHash as `0x${string}`,
            speechPolicyHash: digest(speechAdmission),
          };
          return {
            study: selection.learning.study,
            karaoke: selection.learning.karaoke,
            profile,
            speechAdmission,
            speechBudget: selection.learning.speechBudget,
            karaokeOperator: {
              ...selection.learning.karaokeOperator,
              origin: selection.learning.karaokeOperator.origin ?? deployment.origin,
            },
          };
        })()
      : undefined;
  return buildWeb2PrivatePracticeReleaseBindings({
    deployment,
    durableScope,
    learning,
    dance: selection.dance,
    rewards: selection.rewards,
  });
}

/** Canonical Linux Web2 release producer for opt-in Study, Karaoke, and Dance.
 *
 * Validates activity selection against the community deployment profile, emits
 * serializable Worker bindings (including DANCE_PRIVATE_V2_POLICY_JSON,
 * DANCE_PRIVATE_V2_SOURCE_JSON, DANCE_PRIVATE_V2_RENDERER, and combined
 * Study/Karaoke bindings), emits full actor service definitions (`operator`
 * with `ServiceState`, `SpeechBudget`, file-embedded `PRIVATE_KEY`, and
 * `COMMUNITY_SPEECH_SERVICE`, plus `dance-renderer` with `DB` and upstream
 * renderer endpoint), keeps private signing keys strictly in file embeds, and
 * never places ELEVENLABS_API_KEY into any Worker binding (the host speech
 * vault serves COMMUNITY_SPEECH_SERVICE over a private Unix socket instead). */
export function buildWeb2PrivatePracticeReleaseBindings(
  input: Web2PrivatePracticeReleaseInput,
): Web2PrivatePracticeReleaseBindings {
  const { deployment, learning, dance, rewards } = input;
  insist(
    deployment.schema === "pirate.community-deployment/2",
    "web2_deployment_profile_required",
    409,
  );
  const studySelected = Boolean(learning?.study);
  const karaokeSelected = Boolean(learning?.karaoke);
  const danceSelected = Boolean(dance);
  const rewardsSelected = Boolean(rewards);
  insist(
    studySelected || karaokeSelected || danceSelected || rewardsSelected,
    "web2_private_practice_selection_empty",
    409,
  );
  const durableScope =
    input.durableScope ?? hashJson({ scope: deployment.directoryProfile.installationId }).slice(2);
  assert(/^[a-f0-9]{64}$/.test(durableScope), "web2_durable_scope_invalid");

  const communityId = deployment.directoryProfile.communityId;
  const installationId = deployment.directoryProfile.installationId;
  const deploymentDigest = hashJson(deployment);

  const applicationBindings: NativeBinding[] = [];
  const secretBindings: Array<{ name: string; path: string }> = [];
  const actors: NativeGraph["actors"] = [];
  const requiredRoles: string[] = [];
  const stateRoots: Record<string, string> = {};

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
          learning.speechAdmission.dailyUnits &&
        (learning.speechAdmission.perAccountDailyUnits === undefined ||
          (Number.isSafeInteger(learning.speechAdmission.perAccountDailyUnits) &&
            learning.speechAdmission.perAccountDailyUnits > 0 &&
            learning.speechAdmission.perAccountDailyUnits <=
              learning.speechAdmission.dailyUnits)),
      "web2_learning_profile_invalid",
      409,
    );
    assert(
      SERVICE_NAME.test(learning.speechBudget.service) &&
        /^[A-Za-z][A-Za-z0-9_]*$/.test(learning.speechBudget.className),
      "web2_speech_budget_binding_invalid",
    );
    const op = learning.karaokeOperator;
    const operatorModule = op.module ?? WEB2_OPERATOR_ACTOR_MODULE.output;
    const operatorRole = op.role ?? op.service;
    const paymentsContract = op.paymentsContract ?? ZERO_ADDRESS;
    assert(
      SERVICE_NAME.test(op.service) &&
        MODULE_FILE.test(operatorModule) &&
        SERVICE_NAME.test(operatorRole) &&
        ADDRESS.test(op.address) &&
        (!op.issuerAddress || ADDRESS.test(op.issuerAddress)) &&
        ADDRESS.test(op.communityAddress) &&
        ADDRESS.test(op.paymentToken) &&
        ADDRESS.test(paymentsContract) &&
        [31337, 6343].includes(op.paymentChainId) &&
        Number.isSafeInteger(op.signatureChainId) &&
        op.signatureChainId > 0,
      "web2_karaoke_operator_binding_invalid",
    );
    new URL(op.origin);
    new URL(op.rpcUrl);
    if (op.realtimeSpeechUrl !== undefined) {
      const ws = new URL(op.realtimeSpeechUrl);
      assert(
        ws.protocol === "wss:" || ws.protocol === "ws:",
        "web2_karaoke_realtime_speech_url_invalid",
      );
    }
    assertPrivateAbsolutePath(op.signerKeyFile, "karaoke_signer_key");
    if (op.operatorKeyFile !== undefined) {
      assertPrivateAbsolutePath(op.operatorKeyFile, "karaoke_operator_key");
    }
    if (op.stateRoot !== undefined) {
      assertPrivateAbsolutePath(op.stateRoot, "operator_state_root");
    }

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
    if (op.quoteValidFrom !== undefined || op.quoteValidUntil !== undefined) {
      assert(
        typeof op.quoteValidFrom === "number" &&
          typeof op.quoteValidUntil === "number" &&
          Number.isSafeInteger(op.quoteValidFrom) &&
          Number.isSafeInteger(op.quoteValidUntil) &&
          op.quoteValidFrom > 0 &&
          op.quoteValidUntil > op.quoteValidFrom,
        "web2_karaoke_quote_window_invalid",
      );
      applicationBindings.push(
        { name: "QUOTE_VALID_FROM", text: String(op.quoteValidFrom) },
        { name: "QUOTE_VALID_UNTIL", text: String(op.quoteValidUntil) },
      );
    }
    secretBindings.push({
      name: "KARAOKE_SIGNER_PRIVATE_KEY",
      path: op.signerKeyFile,
    });

    // Emit the full operator actor definition whenever its private key and
    // issuer address are provided (always required for real native graphs).
    // Never derive quoteValidFrom/Until from wall clock: graph generation must
    // remain 100% deterministic across binder crash recovery (validateIntent).
    if (op.operatorKeyFile && op.issuerAddress) {
      assert(
        typeof op.quoteValidFrom === "number" &&
          typeof op.quoteValidUntil === "number" &&
          Number.isSafeInteger(op.quoteValidFrom) &&
          Number.isSafeInteger(op.quoteValidUntil) &&
          op.quoteValidFrom > 0 &&
          op.quoteValidUntil > op.quoteValidFrom,
        "web2_karaoke_quote_window_required",
      );
      const quoteValidFrom = op.quoteValidFrom;
      const quoteValidUntil = op.quoteValidUntil;
      if (op.cutoff !== undefined) {
        assert(
          Number.isSafeInteger(op.cutoff) && op.cutoff > quoteValidFrom,
          "web2_karaoke_cutoff_invalid",
        );
      }
      const cutoff = op.cutoff ?? quoteValidUntil;
      const operatorBindings: NativeBinding[] = [
        {
          name: "STATE",
          durable: { service: op.service, className: "ServiceState" },
        },
        {
          name: "SPEECH_BUDGET",
          durable: {
            service: learning.speechBudget.service,
            className: learning.speechBudget.className,
          },
        },
        { name: "COMMUNITY_SPEECH_SERVICE", service: "community-speech" },
        { name: "PRIVATE_KEY", file: op.operatorKeyFile },
        { name: "ROLE", text: "operator" },
        { name: "LOCAL_ONLY", text: "pirate-local-skeleton" },
        { name: "SERVICE_MODE", text: "internal" },
        { name: "HISTORY_RETENTION_DAYS", text: "30" },
        { name: "ISSUER", text: op.issuerAddress },
        { name: "OPERATOR_ADDRESS", text: op.address },
        { name: "COMMUNITY_ID", text: communityId },
        { name: "COMMUNITY_DOMAIN", text: new URL(deployment.origin).host },
        { name: "CUTOFF", text: String(cutoff) },
        { name: "QUOTE_VALID_FROM", text: String(quoteValidFrom) },
        { name: "QUOTE_VALID_UNTIL", text: String(quoteValidUntil) },
        { name: "SIGNATURE_CHAIN_ID", text: String(op.signatureChainId) },
        { name: "RPC_URL", text: op.rpcUrl },
        { name: "PAYMENT_CHAIN_ID", text: String(op.paymentChainId) },
        { name: "PAYMENT_ASSET", text: op.paymentToken },
        { name: "PAYMENTS_CONTRACT", text: paymentsContract },
        { name: "COMMUNITY_ADDRESS", text: op.communityAddress },
        {
          name: "STUDY_PRIVATE_V5_PROFILE",
          text: JSON.stringify(validatedProfile),
        },
        {
          name: "SPEECH_ADMISSION_CONFIG",
          text: JSON.stringify(learning.speechAdmission),
        },
      ];
      if (op.realtimeSpeechUrl !== undefined) {
        operatorBindings.push({
          name: "KARAOKE_REALTIME_SPEECH_URL",
          text: op.realtimeSpeechUrl,
        });
      }
      if (op.initialNow !== undefined) {
        operatorBindings.push({
          name: "INITIAL_NOW",
          text: String(op.initialNow),
        });
      }
      actors.push({
        service: op.service,
        module: operatorModule,
        role: operatorRole,
        namespaces: [
          { className: "ServiceState", key: `operator-state-v1-${durableScope}` },
          {
            className: learning.speechBudget.className,
            key: `speech-budget-v1-${durableScope}`,
          },
        ],
        bindings: operatorBindings,
      });
      requiredRoles.push(operatorRole);
      if (op.stateRoot) stateRoots[operatorRole] = op.stateRoot;
    }
  }

  let dancePolicyHash: string | null = null;
  if (dance) {
    const rendererModule =
      dance.rendererModule ?? WEB2_DANCE_RENDERER_ACTOR_MODULE.output;
    const rendererRole = dance.rendererRole ?? dance.rendererService;
    assert(
      SERVICE_NAME.test(dance.rendererService) &&
        MODULE_FILE.test(rendererModule) &&
        SERVICE_NAME.test(rendererRole),
      "web2_dance_renderer_service_invalid",
    );
    assertPrivateAbsolutePath(dance.publisherKeyFile, "dance_publisher_key");
    if (dance.rendererStateRoot !== undefined) {
      assertPrivateAbsolutePath(
        dance.rendererStateRoot,
        "dance_renderer_state_root",
      );
    }
    if (dance.rendererUpstreamUrl !== undefined) {
      const upstream = new URL(dance.rendererUpstreamUrl);
      assert(
        (upstream.protocol === "https:" || upstream.protocol === "http:") &&
          (upstream.hostname === "127.0.0.1" ||
            upstream.hostname === "localhost" ||
            upstream.hostname.endsWith(".example") ||
            upstream.hostname.endsWith(".test")),
        "web2_dance_renderer_upstream_invalid",
      );
    }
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

    if (dance.rendererUpstreamUrl) {
      actors.push({
        service: dance.rendererService,
        module: rendererModule,
        role: rendererRole,
        namespaces: [],
        bindings: [
          { name: "DB", d1: true },
          { name: "COMMUNITY_ID", text: communityId },
          { name: "RENDERER_UPSTREAM_URL", text: dance.rendererUpstreamUrl },
        ],
      });
    } else {
      actors.push({
        service: dance.rendererService,
        module: rendererModule,
        role: rendererRole,
        namespaces: [],
        bindings: [
          { name: "DB", d1: true },
          { name: "MEDIA", r2: true },
          { name: "COMMUNITY_ID", text: communityId },
          {
            name: "COMMUNITY_DANCE_RENDERER_SERVICE",
            service: "community-dance-renderer",
          },
        ],
      });
    }
    requiredRoles.push(rendererRole);
    if (dance.rendererStateRoot) {
      stateRoots[rendererRole] = dance.rendererStateRoot;
    }
  }

  let quicknetSource: string | undefined;
  let rewardsProfileHash: string | null = null;
  if (rewards) {
    const validatedRewards = web2RewardProfile(JSON.stringify(rewards.profile));
    rewardsProfileHash = hashJson(validatedRewards);
    const { drawingWallet } = validatedRewards;
    insist((drawingWallet === undefined) === (rewards.drawingKeyFile === undefined),
      "web2_drawing_key_selection_invalid", 409);
    if (drawingWallet !== undefined && rewards.drawingKeyFile !== undefined) {
      assertPrivateAbsolutePath(rewards.drawingKeyFile, "drawing_key");
      const op = learning?.karaokeOperator;
      insist(![op?.address, op?.issuerAddress, op?.communityAddress, op?.paymentsContract]
        .some(wallet => wallet?.toLowerCase() === drawingWallet), "reward_drawing_wallet_role", 409);
      secretBindings.push({ name: DRAWING_KEY_BINDING, path: rewards.drawingKeyFile });
    }
    if (validatedRewards.mode === "simulated") {
      insist(
        rewards.megapotRpcUrl === undefined,
        "web2_simulated_rewards_megapot_rpc_refused",
        409,
      );
      const simulatedPrize = rewardAmount(
        rewards.simulatedPrizeUsdcAtomic,
      ).toString();
      applicationBindings.push(
        {
          name: "REWARDS_PROFILE_JSON",
          text: JSON.stringify(validatedRewards),
        },
        {
          name: "WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC",
          text: simulatedPrize,
        },
      );
      assert(
        typeof rewards.simulatedVeryBridgeUrl === "string" &&
          typeof rewards.simulatedVeryVerifierUrl === "string",
        "web2_simulated_very_endpoints_invalid",
      );
      for (const raw of [
        rewards.simulatedVeryBridgeUrl,
        rewards.simulatedVeryVerifierUrl,
      ]) {
        const parsed = new URL(raw);
        assert(
          parsed.protocol === "https:" &&
            (parsed.hostname === "127.0.0.1" ||
              parsed.hostname === "localhost" ||
              parsed.hostname.endsWith(".example") ||
              parsed.hostname.endsWith(".test")),
          "web2_simulated_very_endpoints_invalid",
        );
      }
      applicationBindings.push(
        {
          name: "WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL",
          text: rewards.simulatedVeryBridgeUrl,
        },
        {
          name: "WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL",
          text: rewards.simulatedVeryVerifierUrl,
        },
      );
    } else {
      insist(
        validatedRewards.mode === "live-testnet" || validatedRewards.mode === "quicknet-6343",
        "web2_rewards_mode_unsupported",
        409,
      );
      insist(
        validatedRewards.rehearsal === undefined &&
          validatedRewards.rehearsalHistory === undefined,
        "web2_live_rewards_rehearsal_refused",
        409,
      );
      insist(
        rewards.simulatedPrizeUsdcAtomic === undefined &&
          rewards.simulatedVeryBridgeUrl === undefined &&
          rewards.simulatedVeryVerifierUrl === undefined,
        "web2_live_rewards_simulated_input_refused",
        409,
      );
      assertPublicHttpsRewardsUrl(
        validatedRewards.rpcUrl,
        "web2_live_rewards_rpc_invalid",
        409,
      );
      applicationBindings.push({ name: "REWARDS_PROFILE_JSON", text: JSON.stringify(validatedRewards) });
      if (validatedRewards.mode === "quicknet-6343") {
        insist(learning?.karaoke && deployment.directoryProfile.chainId === 6343 &&
          learning.karaokeOperator.signatureChainId === 6343 && learning.karaokeOperator.paymentChainId === 6343 &&
          learning.karaokeOperator.paymentToken.toLowerCase() === validatedRewards.token &&
          rewards.megapotRpcUrl === undefined,
          "web2_quicknet_karaoke_required", 409);
        // The existing signed resultSourceHash is the opt-in. A private V5
        // practice graph with any other source carries no draw authority.
        const op = learning.karaokeOperator;
        if (op.issuerAddress && validatedRewards.resultSourceHash === quicknetOffchainSource({
          operator: op.address, issuer: op.issuerAddress,
          contract: learning.profile.contract, token: validatedRewards.token,
        })) {
          const actor = actors.find(a => a.service === op.service);
          insist(actor && actor.module === WEB2_OPERATOR_ACTOR_MODULE.output &&
            op.operatorKeyFile && posix.normalize(op.operatorKeyFile) !== posix.normalize(op.signerKeyFile) &&
            op.address.toLowerCase() !== op.issuerAddress.toLowerCase() &&
            learning.profile.chainId === 6343 && learning.profile.sourceChainId === 6343,
            "web2_quicknet_publication_authority_conflict", 409);
          quicknetSource = validatedRewards.resultSourceHash;
          applicationBindings.push({ name: "QUICKNET_KARAOKE_SOURCE", text: quicknetSource });
          actor.bindings.push({ name: "QUICKNET_KARAOKE_SOURCE", text: quicknetSource });
        }
      } else {
        const megapotRpcUrl = rewards.megapotRpcUrl ?? MEGAPOT_DEFAULT_RPC_URL;
        assertPublicHttpsRewardsUrl(megapotRpcUrl, "web2_live_rewards_megapot_rpc_invalid", 409);
        applicationBindings.push({ name: "WEB2_REWARDS_MEGAPOT_RPC_URL", text: megapotRpcUrl });
      }
    }
    if (validatedRewards.mode !== "quicknet-6343" && studySelected && learning && studyProfileHash) {
      const studyRewardSourceHash = web2StudyRewardSourceHash({
        communityId,
        profileHash: studyProfileHash,
        operatorAddress: learning.karaokeOperator.address,
        signatureChainId: learning.karaokeOperator.signatureChainId,
      });
      insist(
        (!karaokeSelected ||
          studyRewardSourceHash !== validatedRewards.resultSourceHash) &&
          (!dance ||
            studyRewardSourceHash !== dance.source.sourceHash.toLowerCase()),
        "web2_reward_result_source_overlap",
        409,
      );
      applicationBindings.push({
        name: "WEB2_REWARDS_STUDY_SOURCE_HASH",
        text: studyRewardSourceHash,
      });
    }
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
      ...(rewardsSelected && rewardsProfileHash
        ? {
            rewards: {
              kind: "web2-song-rewards/1" as const,
              profileHash: rewardsProfileHash,
            },
          }
        : {}),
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

  // Never permit plaintext ElevenLabs keys in application or actor bindings.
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
  for (const actor of actors) {
    for (const entry of actor.bindings) {
      assert(
        entry.name !== "ELEVENLABS_API_KEY" &&
          entry.name !== "ALIGNMENT_ELEVENLABS_API_KEY",
        "elevenlabs_key_must_stay_in_host_speech_vault",
      );
      if (entry.text !== undefined) {
        assert(
          !/KEY|SECRET|TOKEN|PASSWORD/.test(entry.name),
          `release_actor_binding_secret_refused:${actor.service}:${entry.name}`,
        );
      }
    }
  }

  return {
    profile,
    ...(quicknetSource ? { quicknetSource } : {}),
    migrations: { ...web2PrivatePracticeMigrations({
      study: studySelected,
      karaoke: karaokeSelected,
      dance: danceSelected,
      rewards: rewardsSelected,
    }), ...(rewards?.profile.mode === "quicknet-6343" ? { quicknet: true as const } : {}),
    ...(rewards?.profile.drawingWallet !== undefined ? { drawingSender: true as const } : {}) },
    actorModules: web2PrivatePracticeActorModules({
      study: studySelected,
      karaoke: karaokeSelected,
      dance: danceSelected,
    }),
    actors,
    requiredRoles,
    stateRoots,
    applicationBindings,
    secretBindings,
    communitySpeech: studySelected || karaokeSelected,
    communityDanceRenderer: danceSelected && !dance?.rendererUpstreamUrl,
    communityCoin: studySelected || karaokeSelected || danceSelected,
  };
}

/** Both purchase paths prefer the token alias over the emitted asset.
 * A file or service override cannot be checked against the signed token. */
export function assertQuicknetTokenAlias(
  bindings: NativeBinding[], secrets: { name: string }[], name: string, token: string,
) {
  const aliases = bindings.filter(b => b.name === name);
  assert(!secrets.some(b => b.name === name) && aliases.length <= 1 &&
    aliases.every(b => b.text?.toLowerCase() === token && Object.keys(b).length === 2),
    "web2_quicknet_publication_authority_conflict");
}

/** A signed template may select a source. Raw graph bindings never can. */
export function assertNoDirectQuicknetAuthority(
  graph: Pick<NativeGraph, "applicationBindings" | "secretBindings" | "actors">,
) {
  assert(![...graph.applicationBindings, ...graph.secretBindings,
    ...graph.actors.flatMap(a => a.bindings)].some(b => b.name === "QUICKNET_KARAOKE_SOURCE"),
    "web2_quicknet_publication_authority_conflict");
  assert(![...graph.applicationBindings, ...graph.secretBindings,
    ...graph.actors.flatMap(a => a.bindings)].some(b => b.name === DRAWING_KEY_BINDING),
    "web2_drawing_key_conflict");
}

/** State roots are captured and backed up, and a release root is readable by
 * design. A signing key belongs in neither. */
export function assertDrawingKeyOutsideState(path: string, roots: readonly (string | undefined)[]) {
  const file = posix.normalize(path);
  for (const root of roots) {
    if (root === undefined) continue;
    const between = posix.relative(posix.normalize(root), file);
    assert(between === ".." || between.startsWith("../"), "web2_drawing_key_location_refused");
  }
}

/** A saved reward program keeps the sender it was created with. Its anchors are
 * read back by sender, so an upgrade may neither add, drop nor replace one. */
export function drawingSenderContinues(
  prior: Web2PrivatePracticePolicySelection | undefined,
  successor: Web2PrivatePracticePolicySelection | undefined,
): boolean {
  const before = prior?.rewards?.profile, after = successor?.rewards?.profile;
  if (!before || !after || before.programId.toLowerCase() !== after.programId.toLowerCase()) return true;
  return before.drawingWallet?.toLowerCase() === after.drawingWallet?.toLowerCase();
}

/** The drawing key goes to the application Worker alone, from its own file. */
function assertDrawingKeyFile(graph: NativeGraph, produced: Web2PrivatePracticeReleaseBindings,
  drawingWallet: string | undefined) {
  const keys = produced.secretBindings.filter(b => b.name === DRAWING_KEY_BINDING);
  const actors = [...graph.actors, ...produced.actors].flatMap(a => a.bindings);
  assert(keys.length === (drawingWallet === undefined ? 0 : 1) &&
    ![...produced.applicationBindings, ...actors].some(b => b.name === DRAWING_KEY_BINDING),
    "web2_drawing_key_conflict");
  const others = [
    ...[...graph.secretBindings, ...produced.secretBindings]
      .filter(b => b.name !== DRAWING_KEY_BINDING).map(b => b.path),
    ...actors.map(b => b.file), graph.tls.keyFile, graph.tls.certificateFile, graph.readbackKeyFile,
  ].flatMap(file => file === undefined ? [] : [posix.normalize(file)]);
  assert(keys.every(b => !others.includes(posix.normalize(b.path))), "web2_drawing_key_file_shared");
  for (const key of keys) assertDrawingKeyOutsideState(key.path,
    [graph.releaseRoot, ...Object.values(graph.stateRoots), ...Object.values(produced.stateRoots)]);
}

/** Merges produced private-practice bindings, actors, roles, and state roots
 * into a NativeGraph and validates the resulting workerd configuration via
 * renderFullNativeConfig. */
export function applyWeb2PrivatePracticeToGraph(
  graph: NativeGraph,
  produced: Web2PrivatePracticeReleaseBindings,
  options?: { communityPins?: boolean; communityCoin?: boolean },
): { graph: NativeGraph; renderedConfig: string } {
  assertNoDirectQuicknetAuthority(graph);
  const existingApp = new Set(graph.applicationBindings.map((b) => b.name));
  const existingSecret = new Set(graph.secretBindings.map((b) => b.name));
  const existingActors = new Set(graph.actors.map((a) => a.service));
  for (const b of produced.applicationBindings) {
    assert(
      !existingApp.has(b.name),
      `duplicate_application_binding:${b.name}`,
    );
  }
  for (const s of produced.secretBindings) {
    assert(!existingSecret.has(s.name), `duplicate_secret_binding:${s.name}`);
  }
  for (const actor of produced.actors) {
    assert(
      !existingActors.has(actor.service),
      `duplicate_actor_service:${actor.service}`,
    );
  }
  const rewardsProfileBinding = produced.applicationBindings.find(
    (b) => b.name === "REWARDS_PROFILE_JSON" && typeof b.text === "string",
  );
  const source = produced.quicknetSource;
  const conflict = "web2_quicknet_publication_authority_conflict";
  const pin = "QUICKNET_KARAOKE_SOURCE";
  assert(!produced.secretBindings.some(b => b.name === pin), conflict);
  const appPins = produced.applicationBindings.filter(b => b.name === pin);
  const actorPins = produced.actors.flatMap(a => a.bindings).filter(b => b.name === pin);
  if (source || appPins.length || actorPins.length) {
    const bindings = produced.applicationBindings;
    const service = bindings.find(b => b.name === "KARAOKE_OPERATOR")?.service;
    const actor = produced.actors.find(a => a.service === service);
    assert(source && rewardsProfileBinding?.text && appPins.length === 1 && appPins[0].text === source &&
      actorPins.length === 1 && actorPins[0].text === source && actor &&
      actor.module === WEB2_OPERATOR_ACTOR_MODULE.output, conflict);
    const rewards = web2RewardProfile(rewardsProfileBinding.text);
    assertQuicknetTokenAlias([...graph.applicationBindings, ...bindings],
      [...graph.secretBindings, ...produced.secretBindings], "KARAOKE_PAYMENT_TOKEN", rewards.token);
    assertQuicknetTokenAlias(actor.bindings, [], "PAYMENT_TOKEN", rewards.token);
    const issuerFile = produced.secretBindings.find(b => b.name === "KARAOKE_SIGNER_PRIVATE_KEY")?.path;
    const operatorFile = actor.bindings.find(b => b.name === "PRIVATE_KEY")?.file;
    assert(issuerFile && operatorFile && posix.normalize(issuerFile) !== posix.normalize(operatorFile), conflict);
    const app = Object.fromEntries(bindings.map(b => [b.name, b.text]));
    const op = Object.fromEntries(actor.bindings.map(b => [b.name, b.text]));
    assert(rewards.mode === "quicknet-6343" && rewards.resultSourceHash === source &&
      app.KARAOKE_OPERATOR_ADDRESS === op.OPERATOR_ADDRESS &&
      app.KARAOKE_COMMUNITY_ADDRESS === op.COMMUNITY_ADDRESS &&
      app.KARAOKE_SERVICE_MODE === "internal" && app.KARAOKE_SIGNATURE_CHAIN_ID === "6343" &&
      app.KARAOKE_PAYMENT_CHAIN_ID === "6343" && app.KARAOKE_PAYMENT_ASSET === op.PAYMENT_ASSET &&
      op.COMMUNITY_ID === produced.profile.communityId &&
      app.STUDY_PRIVATE_V5_PROFILE && app.STUDY_PRIVATE_V5_PROFILE === op.STUDY_PRIVATE_V5_PROFILE &&
      hashJson(JSON.parse(app.STUDY_PRIVATE_V5_PROFILE)) === produced.profile.activities.karaoke?.profileHash,
      conflict);
    operatorAuthorityDigest(op);
  }
  const drawingWallet = rewardsProfileBinding?.text
    ? web2RewardProfile(rewardsProfileBinding.text).drawingWallet : undefined;
  assertDrawingKeyFile(graph, produced, drawingWallet);
  assert((produced.migrations.drawingSender === true) === (drawingWallet !== undefined),
    "web2_drawing_migration_selection_changed");
  if (rewardsProfileBinding?.text) {
    const validatedRewards = web2RewardProfile(rewardsProfileBinding.text);
    if (validatedRewards.mode === "live-testnet" || validatedRewards.mode === "quicknet-6343") {
      insist(
        validatedRewards.rehearsal === undefined &&
          validatedRewards.rehearsalHistory === undefined,
        "web2_live_rewards_rehearsal_refused",
        409,
      );
      assert(
        graph.fixtureTransport === undefined,
        "web2_live_rewards_fixture_transport_refused",
      );
      const rewardRpc = assertPublicHttpsRewardsUrl(
        validatedRewards.rpcUrl,
        "web2_live_rewards_rpc_invalid",
        409,
      );
      const megapotBinding = produced.applicationBindings.find(
        (b) =>
          b.name === "WEB2_REWARDS_MEGAPOT_RPC_URL" &&
          typeof b.text === "string",
      );
      const allAppBindings = [
        ...graph.applicationBindings,
        ...produced.applicationBindings,
      ];
      assert(
        !allAppBindings.some(
          (b) =>
            b.name === "WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC" ||
            b.name === "WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL" ||
            b.name === "WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL",
        ),
        "web2_live_rewards_simulated_input_refused",
      );
      assert(
        !allAppBindings.some((b) => b.name === "REWARDS_RESULT_SOURCE_JSON"),
        "web2_live_rewards_result_source_refused",
      );
      assert(
        graph.allowedOrigins.includes(PRODUCTION_VERY_BRIDGE_ORIGIN) &&
          graph.allowedOrigins.includes(PRODUCTION_VERY_VERIFIER_ORIGIN),
        "web2_live_rewards_very_origin_not_allowed",
      );
      assert(
        graph.allowedOrigins.includes(rewardRpc.origin),
        "web2_live_rewards_rpc_origin_not_allowed",
      );
      if (validatedRewards.mode === "quicknet-6343") {
        assert(produced.migrations.quicknet && produced.profile.activities.karaoke &&
          produced.profile.activities.rewards?.profileHash === hashJson(validatedRewards),
          "web2_quicknet_selection_changed");
        assert(!allAppBindings.some(b => [
          "WEB2_REWARDS_MEGAPOT_RPC_URL", "WEB2_REWARDS_STUDY_SOURCE_HASH",
          "REWARDS_RESULT_SUCCESSORS_JSON", "DANCE_REWARD_SOURCE_JSON", "DANCE_REWARD_SOURCE_SELECTION_HASH",
        ].includes(b.name)), "web2_quicknet_provider_refused");
        // The signed selection binds private V5. Neither a base graph nor a
        // retained actor can delegate V4 publication by adding an address.
        const operators = new Set(allAppBindings
          .filter(b => b.name === "KARAOKE_OPERATOR")
          .map(b => b.service));
        assert(
          ![...allAppBindings, ...graph.secretBindings, ...produced.secretBindings]
            .some(b => b.name === "STUDY_RESULTS_V4_CONTRACT" || b.name === "RESULTS_V4_CONTRACT") &&
          ![...graph.actors, ...produced.actors].some(actor =>
            operators.has(actor.service) &&
            actor.bindings.some(b => b.name === "RESULTS_V4_CONTRACT" || b.name === "STUDY_RESULTS_V4_CONTRACT")),
          "web2_quicknet_publication_authority_conflict",
        );
        assert(graph.allowedOrigins.includes(quicknetRelayOrigin), "web2_quicknet_relay_origin_not_allowed");
      } else {
        const megapotRpc = assertPublicHttpsRewardsUrl(
          megapotBinding?.text ?? MEGAPOT_DEFAULT_RPC_URL, "web2_live_rewards_megapot_rpc_invalid", 409);
        assert(graph.allowedOrigins.includes(megapotRpc.origin), "web2_live_rewards_megapot_origin_not_allowed");
      }
    }
  }
  const mergedRoles = [...graph.requiredRoles];
  for (const role of produced.requiredRoles) {
    if (!mergedRoles.includes(role)) mergedRoles.push(role);
  }
  const mergedStateRoots: Record<string, string> = {
    ...structuredClone(graph.stateRoots),
    ...structuredClone(produced.stateRoots),
  };
  const merged: NativeGraph = {
    ...structuredClone(graph),
    actors: [
      ...structuredClone(graph.actors),
      ...structuredClone(produced.actors),
    ],
    requiredRoles: mergedRoles,
    stateRoots: mergedStateRoots,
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
    false,
    produced.communityDanceRenderer,
    undefined,
    undefined,
    options?.communityCoin ?? false,
  );
  return { graph: merged, renderedConfig };
}
