import assert from "node:assert/strict";
import { join } from "node:path";
import { keccak256, type Hex } from "viem";
import { exact, object } from "../../packages/community/common.ts";
import { parseEnrollment, wei } from "../../packages/community/hosted-enrollment.ts";
import { address } from "../../packages/community/manifest-core.ts";
import { sharedBytes32 } from "../../packages/community/shared-identity.ts";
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
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { FullRelease } from "./installed-release.ts";
import { readWeb2HostAdmission, type Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2InstallPlanSigningAdmission } from "./managed-key-channel.ts";

export interface RegisteredPlanPolicy {
  currentAdmissionFile: string;
  registrationAuthority: Web2InstallPlan["registrationAuthority"];
  boundRuntimeFile: string;
  /** Optional explicit configurationRevision >= 2 and exact selected rev-N
   * configuration SHA-256 admitted when the community has legitimately
   * advanced on-chain for opt-in privatePractice. */
  privatePracticeConfigurationRevision?: number;
  privatePracticeConfigurationSha256?: string;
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
  const expectedPrivatePracticeRevision =
    admission.registeredPlan?.privatePracticeConfigurationRevision;
  const expectedPrivatePracticeSha256 =
    admission.registeredPlan?.privatePracticeConfigurationSha256;
  assert(
    (expectedPrivatePracticeRevision === undefined) ===
      (expectedPrivatePracticeSha256 === undefined),
    "web2_plan_private_practice_binding_incomplete",
  );
  if (expectedPrivatePracticeRevision !== undefined) {
    assert(
      evidence.schema === "pirate.linux-web2-enrollment-evidence/1" &&
        Number.isSafeInteger(expectedPrivatePracticeRevision) &&
        expectedPrivatePracticeRevision >= 2 &&
        evidence.configurationRevision === expectedPrivatePracticeRevision &&
        typeof expectedPrivatePracticeSha256 === "string" &&
        /^[a-f0-9]{64}(?![\s\S])/.test(expectedPrivatePracticeSha256) &&
        evidence.configurationSha256 === expectedPrivatePracticeSha256 &&
        evidence.configurationSha256 !== canonicalDigest(config),
      "web2_plan_private_practice_configuration_mismatch",
    );
  } else {
    assert(
      evidence.configurationSha256 === canonicalDigest(config) &&
        evidence.configurationRevision === config.configurationRevision,
    );
  }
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
  if (evidence.schema === "pirate.linux-web2-installation-authorization/1") {
    exact(evidence, [...commonEvidence, "enrollmentId", "controller", "enrollmentSha256", "expiresAt"]);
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
    release?: SignedRecord<FullRelease>;
    applicationRelease: Web2NativeOriginal["release"];
  }>(
    policy.boundRuntimeFile,
    16 * 1024 ** 2,
  );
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
  if (expectedPrivatePracticeRevision !== undefined) {
    assert(bound.release !== undefined, "web2_plan_private_practice_release_required");
    const fullRelease = verifyRecord(bound.release, trust);
    assert(
      canonicalDigest(web2ApplicationReleaseBody(fullRelease)) === canonicalDigest(release),
      "web2_plan_private_practice_release_mismatch",
    );
    const profileBinding = fullRelease.graph.applicationBindings.find(
      (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
    );
    assert(
      profileBinding &&
        "text" in profileBinding &&
        typeof profileBinding.text === "string",
      "web2_plan_private_practice_profile_required",
    );
    const profileJson = JSON.parse(profileBinding.text) as {
      study?: boolean;
      karaoke?: boolean;
      dance?: boolean;
    };
    assert(
      profileJson.study === true ||
        profileJson.karaoke === true ||
        profileJson.dance === true,
      "web2_plan_private_practice_profile_empty",
    );
    if (profileJson.dance === true) {
      const dancePolicyBinding = fullRelease.graph.applicationBindings.find(
        (entry) => entry.name === "DANCE_PRIVATE_V2_POLICY_JSON",
      );
      assert(
        dancePolicyBinding &&
          "text" in dancePolicyBinding &&
          typeof dancePolicyBinding.text === "string",
        "web2_plan_private_practice_dance_policy_required",
      );
      const dancePolicy = JSON.parse(dancePolicyBinding.text) as {
        configurationRevision?: number;
      };
      assert(
        dancePolicy.configurationRevision === expectedPrivatePracticeRevision,
        "web2_plan_private_practice_revision_mismatch",
      );
    }
    if (profileJson.study === true || profileJson.karaoke === true) {
      const learningAddrBinding = fullRelease.graph.applicationBindings.find(
        (entry) => entry.name === "KARAOKE_COMMUNITY_ADDRESS",
      );
      assert(
        learningAddrBinding &&
          "text" in learningAddrBinding &&
          typeof learningAddrBinding.text === "string" &&
          /^0x[0-9a-fA-F]{40}$/.test(learningAddrBinding.text) &&
          learningAddrBinding.text !==
            "0x0000000000000000000000000000000000000000",
        "web2_plan_private_practice_learning_binding_required",
      );
    }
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
