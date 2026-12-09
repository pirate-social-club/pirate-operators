import assert from "node:assert/strict";
import { join } from "node:path";
import { keccak256, zeroAddress, type Address, type Hex } from "viem";
import { canonical, exact, object } from "../../packages/community/common.ts";
import { parseEnrollment, wei } from "../../packages/community/hosted-enrollment.ts";
import { address } from "../../packages/community/manifest-core.ts";
import {
  directoryInstanceId,
  sharedBytes32,
} from "../../packages/community/shared-identity.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  bindWeb2RegistrationTransaction,
  parseWeb2RegistrationTransaction,
  prepareWeb2Registration,
} from "../../packages/community/web2-registration-chain.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
} from "../../packages/community/web2-native-business-binding.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import type { FullRelease } from "./installed-release.ts";
import {
  buildWeb2PrivatePracticeFromPolicy,
  WEB2_DANCE_RENDERER_ACTOR_MODULE,
  WEB2_OPERATOR_ACTOR_MODULE,
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import {
  readWeb2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import type { Web2InstallPlanSigningAdmission } from "./managed-key-channel.ts";

export interface RegisteredPlanPolicy {
  currentAdmissionFile: string;
  registrationAuthority: Web2InstallPlan["registrationAuthority"];
  boundRuntimeFile: string;
  bindingPolicyFile?: string;
}

interface BindingPolicyDocument {
  schema?: string;
  installationId?: string;
  generation?: number;
  hostFingerprint?: string;
  origin?: string;
  preassignedCommunityKey?: Hex;
  privatePractice?: Web2PrivatePracticePolicySelection;
  privatePracticeTemplate?: Web2PrivatePracticePolicySelection;
}

const PRIVATE_PRACTICE_APPLICATION_BINDING_NAMES = new Set([
  "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
  "STUDY_RUNTIME",
  "STUDY_PRIVATE_V5_PROFILE",
  "SPEECH_ADMISSION_CONFIG",
  "SPEECH_BUDGET",
  "KARAOKE_SERVICE_MODE",
  "KARAOKE_OPERATOR",
  "KARAOKE_OPERATOR_ADDRESS",
  "KARAOKE_OPERATOR_ORIGIN",
  "KARAOKE_COMMUNITY_ADDRESS",
  "KARAOKE_PAYMENT_CHAIN_ID",
  "KARAOKE_SIGNATURE_CHAIN_ID",
  "KARAOKE_PAYMENT_ASSET",
  "KARAOKE_RPC_URL",
  "QUOTE_VALID_FROM",
  "QUOTE_VALID_UNTIL",
  "DANCE_PRIVATE_V2_POLICY_JSON",
  "DANCE_PRIVATE_V2_SOURCE_JSON",
  "DANCE_PRIVATE_V2_RENDERER",
  "REWARDS_PROFILE_JSON",
  "WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC",
  "WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL",
  "WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL",
  "WEB2_REWARDS_MEGAPOT_RPC_URL",
  "WEB2_REWARDS_STUDY_SOURCE_HASH",
]);

const PRIVATE_PRACTICE_SECRET_BINDING_NAMES = new Set([
  "KARAOKE_SIGNER_PRIVATE_KEY",
  "DANCE_PUBLISHER_PRIVATE_KEY",
]);

const PRIVATE_PRACTICE_ACTOR_MODULES = new Set<string>([
  WEB2_OPERATOR_ACTOR_MODULE.output,
  WEB2_DANCE_RENDERER_ACTOR_MODULE.output,
]);

const PRIVATE_PRACTICE_JSON_TEXT_BINDINGS = new Set([
  "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
  "STUDY_PRIVATE_V5_PROFILE",
  "SPEECH_ADMISSION_CONFIG",
  "DANCE_PRIVATE_V2_POLICY_JSON",
  "DANCE_PRIVATE_V2_SOURCE_JSON",
  "REWARDS_PROFILE_JSON",
]);

function normalizedPrivatePracticeBinding(
  entry: FullRelease["graph"]["applicationBindings"][number],
) {
  if (
    PRIVATE_PRACTICE_JSON_TEXT_BINDINGS.has(entry.name) &&
    typeof entry.text === "string"
  ) {
    return {
      ...entry,
      text: canonical(JSON.parse(entry.text)),
    };
  }
  return entry;
}

function normalizedPrivatePracticeActor(
  actor: FullRelease["graph"]["actors"][number],
) {
  return {
    ...actor,
    bindings: actor.bindings.map(normalizedPrivatePracticeBinding),
  };
}

function assertFullReleasePrivatePracticeMatches(
  fullRelease: FullRelease,
  draft: LinuxWeb2Draft,
  durableScope: string,
  selected: Web2PrivatePracticePolicySelection | undefined,
) {
  const actualApp = fullRelease.graph.applicationBindings.filter((entry) =>
    PRIVATE_PRACTICE_APPLICATION_BINDING_NAMES.has(entry.name),
  );
  const actualSecrets = fullRelease.graph.secretBindings.filter((entry) =>
    PRIVATE_PRACTICE_SECRET_BINDING_NAMES.has(entry.name),
  );
  if (!selected) {
    assert(actualApp.length === 0);
    assert(actualSecrets.length === 0);
    assert(
      !fullRelease.graph.actors.some((actor) =>
        PRIVATE_PRACTICE_ACTOR_MODULES.has(actor.module),
      ),
    );
    return;
  }
  const expected = buildWeb2PrivatePracticeFromPolicy(
    draft.deployment,
    durableScope,
    selected,
  );
  const actualAppByName = new Map<string, (typeof actualApp)[number]>();
  for (const entry of actualApp) {
    assert(!actualAppByName.has(entry.name));
    actualAppByName.set(entry.name, entry);
  }
  assert(actualAppByName.size === expected.applicationBindings.length);
  for (const entry of expected.applicationBindings) {
    const actual = actualAppByName.get(entry.name);
    assert(
      actual &&
        canonicalDigest(normalizedPrivatePracticeBinding(actual)) ===
          canonicalDigest(normalizedPrivatePracticeBinding(entry)),
    );
  }
  const actualSecretsByName = new Map<string, (typeof actualSecrets)[number]>();
  for (const entry of actualSecrets) {
    assert(!actualSecretsByName.has(entry.name));
    actualSecretsByName.set(entry.name, entry);
  }
  assert(actualSecretsByName.size === expected.secretBindings.length);
  for (const entry of expected.secretBindings) {
    const actual = actualSecretsByName.get(entry.name);
    assert(actual && canonicalDigest(actual) === canonicalDigest(entry));
  }
  const expectedActorServices = new Set(
    expected.actors.map((actor) => actor.service),
  );
  const actualActors = fullRelease.graph.actors.filter(
    (actor) =>
      expectedActorServices.has(actor.service) ||
      PRIVATE_PRACTICE_ACTOR_MODULES.has(actor.module),
  );
  const actualActorsByService = new Map<
    string,
    (typeof actualActors)[number]
  >();
  for (const actor of actualActors) {
    assert(!actualActorsByService.has(actor.service));
    actualActorsByService.set(actor.service, actor);
  }
  assert(actualActorsByService.size === expected.actors.length);
  for (const actor of expected.actors) {
    const actual = actualActorsByService.get(actor.service);
    assert(
      actual &&
        canonicalDigest(normalizedPrivatePracticeActor(actual)) ===
          canonicalDigest(normalizedPrivatePracticeActor(actor)),
    );
  }
  for (const role of expected.requiredRoles) {
    assert(fullRelease.graph.requiredRoles.includes(role));
  }
  for (const [role, root] of Object.entries(expected.stateRoots)) {
    assert(fullRelease.graph.stateRoots[role] === root);
  }
}

function registrationReceipt(draft: LinuxWeb2Draft) {
  const op = draft.enrollment.operations.find((op) => op.kind === "registration");
  return { op, receipt: op?.receipt == null ? undefined : object(op.receipt) };
}

export function needsRegistrationWitness(draft: LinuxWeb2Draft) {
  const { op, receipt } = registrationReceipt(draft);
  return (
    op?.state !== "consumed" ||
    !op.transactionHash ||
    !receipt?.transactionHash ||
    !receipt.blockNumber ||
    !receipt.blockHash
  );
}

const commonEvidence = [
  "schema",
  "safeBlock",
  "safeBlockHash",
  "observedAt",
  "configurationRevision",
  "configurationSha256",
];

export async function verifyWeb2PlanForSigning(
  body: Record<string, unknown>,
  admission: Web2InstallPlanSigningAdmission,
  trust: TrustAnchor,
  directory: string,
) {
  const draft = linuxWeb2DraftFrom(body.draft),
    evidence = object(body.enrollment);
  const planId = "web2-" + draft.enrollment.enrollmentId.slice(2);
  assert(canonicalDigest(draft) === canonicalDigest(body.draft) && body.planId === planId);
  const config = draft.configuration,
    safeBlock = wei(evidence.safeBlock),
    observedAt = wei(evidence.observedAt);
  sharedBytes32(evidence.safeBlockHash);
  const authority = object(body.registrationAuthority);
  exact(authority, ["registrar", "registrarRevision", "maxSafeBlockAgeSeconds"]);
  const policy = admission.registeredPlan;
  if (policy) assert(canonicalDigest(authority) === canonicalDigest(policy.registrationAuthority));
  const registrar = address(authority.registrar),
    revision = wei(authority.registrarRevision),
    age = wei(authority.maxSafeBlockAgeSeconds);
  assert(revision > 0n && revision < 2n ** 64n && age > 0n && age < 2n ** 64n);
  const expected = prepareWeb2Registration(
    parseWeb2ProfileDocument(draft.enrollment.profile),
    config,
    draft.enrollment.configurationUri,
    registrar,
    revision,
  );
  const document = draft.authorization && parseEnrollment(draft.authorization.enrollment);
  if (document) assert(document.plan.commitment === expected.commitment);
  const { op, receipt } = registrationReceipt(draft);
  const signedPolicy = policy?.bindingPolicyFile
    ? await readPrivateJSON<SignedRecord<BindingPolicyDocument>>(
        policy.bindingPolicyFile,
        16 * 1024 ** 2,
      )
    : undefined;
  const policyBody = signedPolicy
    ? verifyRecord(signedPolicy, trust)
    : undefined;
  if (policyBody) {
    assert(
      policyBody.schema === "pirate.web2-runtime-binding-policy/1" &&
        policyBody.installationId === body.installationId &&
        policyBody.generation === admission.generation &&
        policyBody.hostFingerprint === admission.hostFingerprint &&
        typeof policyBody.origin === "string" &&
        policyBody.origin === draft.origin &&
        policyBody.origin === config.app.origin &&
        policyBody.origin === draft.deployment.origin,
    );
    assert(!(policyBody.privatePractice && policyBody.privatePracticeTemplate));
  }
  const staticPrivatePractice = policyBody?.privatePractice;
  if (evidence.schema === "pirate.linux-web2-installation-authorization/1") {
    assert(!staticPrivatePractice);
    exact(evidence, [...commonEvidence, "enrollmentId", "controller", "enrollmentSha256", "expiresAt"]);
    assert(
      evidence.configurationSha256 === canonicalDigest(config) &&
        evidence.configurationRevision === config.configurationRevision,
    );
    assert(
      document &&
        op?.state !== "consumed" &&
        evidence.enrollmentId === draft.enrollment.enrollmentId &&
        evidence.controller === config.controller &&
        evidence.enrollmentSha256 === canonicalDigest(draft.authorization!.enrollment) &&
        evidence.expiresAt === String(document.expiresAt) &&
        BigInt(document.expiresAt) > observedAt,
    );
    return;
  }
  assert(evidence.schema === "pirate.linux-web2-enrollment-evidence/1");
  exact(evidence, [...commonEvidence, "transactionHash", "registrationBlock", "registrationBlockHash"]);
  const transactionHash = sharedBytes32(evidence.transactionHash),
    blockHash = sharedBytes32(evidence.registrationBlockHash);
  const registrationBlock = wei(evidence.registrationBlock),
    observedNow = BigInt(Math.floor(Date.now() / 1000));
  assert(
    registrationBlock >= BigInt(draft.enrollment.profile.deploymentBlock) &&
      registrationBlock <= safeBlock &&
      (registrationBlock !== safeBlock || evidence.safeBlockHash === blockHash) &&
      observedAt <= observedNow &&
      observedNow - observedAt <= age,
  );
  assert(policy);
  const bound = await readPrivateJSON<{
    schema: string;
    intent?: { policyDigest?: string };
    release?: SignedRecord<FullRelease>;
    applicationRelease: Web2NativeOriginal["release"];
  }>(policy.boundRuntimeFile, 16 * 1024 ** 2);
  assert(bound.schema === "pirate.web2-bound-runtime/1");
  const release = verifyRecord(bound.applicationRelease, trust);
  assert(
    release.schema === "pirate.complete-linux-web2-release/1" &&
      release.artifactDigest === admission.releaseArtifactDigest &&
      release.sourceDigest === admission.releaseSourceDigest &&
      release.graph.installationId === body.installationId &&
      release.graph.durableScope === admission.durableScope &&
      canonicalDigest(JSON.parse(release.graph.directoryRuntimeBinding)) === canonicalDigest(draft.deployment) &&
      release.publishingAttachmentDigest === body.publishingAttachmentDigest,
  );
  if (signedPolicy) {
    assert(
      typeof bound.intent?.policyDigest === "string" &&
        canonicalDigest(signedPolicy) === bound.intent.policyDigest,
    );
  }
  if (
    !staticPrivatePractice &&
    evidence.configurationRevision === config.configurationRevision
  ) {
    assert(evidence.configurationSha256 === canonicalDigest(config));
    if (policyBody && bound.release) {
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        canonicalDigest(web2ApplicationReleaseBody(fullRelease)) ===
          canonicalDigest(release),
      );
      assertFullReleasePrivatePracticeMatches(
        fullRelease,
        draft,
        admission.durableScope,
        undefined,
      );
    }
  } else {
    assert(
      config.configurationRevision === 1 &&
        config.learningRecords === zeroAddress &&
        typeof evidence.configurationRevision === "number" &&
        Number.isSafeInteger(evidence.configurationRevision) &&
        evidence.configurationRevision >= 2,
    );
    assert(signedPolicy && policyBody);
    const selected =
      policyBody.privatePractice ?? policyBody.privatePracticeTemplate;
    assert(selected);
    const ppRev = web2PrivatePracticeRevisionBinding(selected);
    const expectedCommunityId = draft.enrollment.communityId.toLowerCase() as Hex;
    assert(
      draft.deployment.directoryProfile.communityId.toLowerCase() ===
        expectedCommunityId,
    );
    const preassignedCommunityId =
      policyBody.preassignedCommunityKey !== undefined
        ? (directoryInstanceId(
            draft.enrollment.profile.chainId,
            sharedBytes32(policyBody.preassignedCommunityKey),
          ).toLowerCase() as Hex)
        : undefined;
    const danceCommunityId = selected.dance
      ? (sharedBytes32(
          selected.dance.source.domain.communityId,
        ).toLowerCase() as Hex)
      : undefined;
    assert(
      preassignedCommunityId !== undefined || danceCommunityId !== undefined,
    );
    if (preassignedCommunityId !== undefined) {
      assert(preassignedCommunityId === expectedCommunityId);
    }
    if (danceCommunityId !== undefined) {
      assert(danceCommunityId === expectedCommunityId);
    }
    if (bound.release) {
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        canonicalDigest(web2ApplicationReleaseBody(fullRelease)) ===
          canonicalDigest(release),
      );
      assertFullReleasePrivatePracticeMatches(
        fullRelease,
        draft,
        admission.durableScope,
        selected,
      );
    }
    assert(evidence.configurationRevision === (ppRev.configurationRevision ?? 2));
    const expectedSuccessor = {
      ...structuredClone(config),
      configurationRevision: evidence.configurationRevision,
      learningRecords: ppRev.learningContract.toLowerCase() as Address,
    };
    assert(evidence.configurationSha256 === canonicalDigest(expectedSuccessor));
  }
  if (body.publishingAttachmentDigest !== undefined) sharedBytes32(body.publishingAttachmentDigest);
  const host = await readWeb2HostAdmission({
    path: policy.currentAdmissionFile,
    trust,
    now: Date.now,
    draft,
    planId,
    installationId: String(body.installationId),
    releaseArtifactDigest: admission.releaseArtifactDigest,
    targetDigest: admission.targetDigest,
    hostFingerprint: admission.hostFingerprint,
    minimumGeneration: admission.generation,
  });
  assert(host.generation === admission.generation);
  if (op?.transactionHash != null) assert(op.transactionHash === transactionHash);
  if (receipt) {
    if (Object.hasOwn(receipt, "transactionHash")) assert(receipt.transactionHash === transactionHash);
    if (Object.hasOwn(receipt, "blockNumber")) assert(receipt.blockNumber === evidence.registrationBlock);
    if (Object.hasOwn(receipt, "blockHash")) assert(receipt.blockHash === blockHash);
  }
  if (!needsRegistrationWitness(draft)) return;
  // A chain-first install may rediscover its transaction before the hosted
  // receipt is available. The chain authority established inclusion and safety.
  // Bind its public signed transaction to the exact admitted registration here.
  assert((op?.state === "consumed" || document) && op?.state !== "reverted");
  const raw = await readPrivateJSON<Hex>(
    join(directory, "web2-transaction-" + transactionHash.slice(2) + ".json"),
    65536,
  );
  assert(keccak256(raw) === transactionHash);
  const tx = parseWeb2RegistrationTransaction(raw);
  assert(
    tx.type === "eip1559" &&
      tx.nonce !== undefined &&
      tx.gas &&
      tx.maxFeePerGas &&
      tx.maxPriorityFeePerGas !== undefined,
  );
  await bindWeb2RegistrationTransaction(expected, raw, {
    nonce: tx.nonce,
    gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  });
}
