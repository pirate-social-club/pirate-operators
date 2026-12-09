import assert from "node:assert/strict";
import { join } from "node:path";
import { keccak256, zeroAddress, type Address, type Hex } from "viem";
import { exact, hashJson, object } from "../../packages/community/common.ts";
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
import { readPrivatePracticeProfile } from "../../services/community-private-practice-profile.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import type { FullRelease } from "./installed-release.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import {
  readWeb2HostAdmission,
  type Web2InstallPlan,
  type Web2PrivatePracticeRevisionBinding,
} from "./web2-profile-authority.ts";
import type { Web2InstallPlanSigningAdmission } from "./managed-key-channel.ts";

export interface RegisteredPlanPolicy {
  currentAdmissionFile: string;
  registrationAuthority: Web2InstallPlan["registrationAuthority"];
  boundRuntimeFile: string;
  bindingPolicyFile?: string;
}

function privatePracticeRevisionFromRelease(
  release: FullRelease,
  draft: LinuxWeb2Draft,
): (Web2PrivatePracticeRevisionBinding & { communityId: Hex }) | undefined {
  const bindings = release.graph.applicationBindings;
  const profileText = bindings.find(
    (entry) => entry.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
  )?.text;
  if (profileText === undefined) return undefined;
  const expectedCommunityId = draft.enrollment.communityId.toLowerCase() as Hex;
  assert(
    draft.deployment.directoryProfile.communityId.toLowerCase() ===
      expectedCommunityId,
  );
  const profile = readPrivatePracticeProfile(profileText, {
    communityId: expectedCommunityId,
    installationId: draft.deployment.directoryProfile.installationId,
    deploymentDigest: hashJson(draft.deployment),
  });
  assert(profile);
  const studyText = bindings.find(
    (entry) => entry.name === "STUDY_PRIVATE_V5_PROFILE",
  )?.text;
  const danceSourceText = bindings.find(
    (entry) => entry.name === "DANCE_PRIVATE_V2_SOURCE_JSON",
  )?.text;
  const dancePolicyText = bindings.find(
    (entry) => entry.name === "DANCE_PRIVATE_V2_POLICY_JSON",
  )?.text;
  if (profile.activities.study || profile.activities.karaoke) {
    assert(studyText !== undefined);
  }
  if (profile.activities.dance) {
    assert(danceSourceText !== undefined && dancePolicyText !== undefined);
  }
  let studyContract: string | undefined;
  if (studyText !== undefined) {
    const study = object(JSON.parse(studyText));
    assert(
      typeof study.communityId === "string" &&
        study.communityId.toLowerCase() === expectedCommunityId,
    );
    assert(typeof study.contract === "string");
    studyContract = study.contract;
  }
  let danceContract: string | undefined;
  if (danceSourceText !== undefined) {
    const danceSource = object(JSON.parse(danceSourceText));
    const domain = object(danceSource.domain);
    const pin = object(danceSource.pin);
    assert(
      typeof domain.communityId === "string" &&
        domain.communityId.toLowerCase() === expectedCommunityId,
    );
    assert(typeof pin.learningRecords === "string");
    danceContract = pin.learningRecords;
  }
  if (studyContract && danceContract) {
    assert(studyContract.toLowerCase() === danceContract.toLowerCase());
  }
  const learningContract = (studyContract ?? danceContract)?.toLowerCase();
  assert(learningContract);
  const normalizedLearning = address(learningContract);
  let configurationRevision: number | undefined;
  if (dancePolicyText !== undefined) {
    const dancePolicy = object(JSON.parse(dancePolicyText));
    assert(
      typeof dancePolicy.configurationRevision === "number" &&
        Number.isSafeInteger(dancePolicy.configurationRevision) &&
        dancePolicy.configurationRevision >= 2,
    );
    configurationRevision = dancePolicy.configurationRevision;
  }
  return {
    communityId: expectedCommunityId,
    learningContract: normalizedLearning,
    ...(configurationRevision !== undefined ? { configurationRevision } : {}),
  };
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
  if (evidence.schema === "pirate.linux-web2-installation-authorization/1") {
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
  if (evidence.configurationRevision === config.configurationRevision) {
    assert(evidence.configurationSha256 === canonicalDigest(config));
  } else {
    assert(
      config.configurationRevision === 1 &&
        config.learningRecords === zeroAddress &&
        typeof evidence.configurationRevision === "number" &&
        Number.isSafeInteger(evidence.configurationRevision) &&
        evidence.configurationRevision >= 2,
    );
    assert(policy.bindingPolicyFile);
    const signedPolicy = await readPrivateJSON<
      SignedRecord<{
        schema?: string;
        installationId?: string;
        generation?: number;
        hostFingerprint?: string;
        preassignedCommunityKey?: Hex;
        privatePractice?: Web2PrivatePracticePolicySelection;
        privatePracticeTemplate?: Web2PrivatePracticePolicySelection;
      }>
    >(policy.bindingPolicyFile, 16 * 1024 ** 2);
    assert(
      typeof bound.intent?.policyDigest === "string" &&
        canonicalDigest(signedPolicy) === bound.intent.policyDigest,
    );
    const policyBody = verifyRecord(signedPolicy, trust);
    assert(
      policyBody.schema === "pirate.web2-runtime-binding-policy/1" &&
        policyBody.installationId === body.installationId &&
        policyBody.generation === admission.generation &&
        policyBody.hostFingerprint === admission.hostFingerprint,
    );
    const selected =
      policyBody.privatePractice ?? policyBody.privatePracticeTemplate;
    assert(selected);
    const ppRev = web2PrivatePracticeRevisionBinding(selected);
    const expectedCommunityId = draft.enrollment.communityId.toLowerCase() as Hex;
    if (policyBody.preassignedCommunityKey !== undefined) {
      assert(
        directoryInstanceId(
          draft.enrollment.profile.chainId,
          sharedBytes32(policyBody.preassignedCommunityKey),
        ).toLowerCase() === expectedCommunityId,
      );
    }
    if (selected.dance) {
      assert(
        selected.dance.source.domain.communityId.toLowerCase() ===
          expectedCommunityId,
      );
    }
    if (bound.release) {
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        canonicalDigest(web2ApplicationReleaseBody(fullRelease)) ===
          canonicalDigest(release),
      );
      const releasePpRev = privatePracticeRevisionFromRelease(
        fullRelease,
        draft,
      );
      assert(
        releasePpRev &&
          releasePpRev.communityId === expectedCommunityId &&
          releasePpRev.learningContract.toLowerCase() ===
            ppRev.learningContract.toLowerCase() &&
          releasePpRev.configurationRevision === ppRev.configurationRevision,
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
