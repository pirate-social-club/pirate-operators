import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { keccak256, zeroAddress, type Address, type Hex } from "viem";
import { canonical, exact, object } from "../../packages/community/common.ts";
import { parseEnrollment, wei } from "../../packages/community/hosted-enrollment.ts";
import { address } from "../../packages/community/manifest-core.ts";
import {
  directoryInstanceId,
  sharedBytes32,
} from "../../packages/community/shared-identity.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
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
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { returnPermitted } from "./community-return-plan.ts";
import type { FullRelease } from "./installed-release.ts";
import { policyMaintenance, requireMaintenanceGraph } from "./web2-maintenance-transition.ts";
import { requireLiveGraph, verifyLiveSigningPolicy } from "./web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  assertQuicknetTokenAlias,
  buildWeb2PrivatePracticeFromPolicy,
  DRAWING_KEY_BINDING,
  WEB2_DANCE_RENDERER_ACTOR_MODULE,
  WEB2_OPERATOR_ACTOR_MODULE,
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
  type Web2PrivatePracticeReleaseBindings,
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

const PRIVATE_PRACTICE_APPLICATION_BINDING_NAMES = new Set([
  "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
  "STUDY_RUNTIME",
  "STUDY_PRIVATE_V5_PROFILE",
  "SPEECH_ADMISSION_CONFIG",
  "SPEECH_BUDGET",
  "KARAOKE_SERVICE_MODE",
  "KARAOKE_OPERATOR",
  "KARAOKE_OPERATOR_ADDRESS",
  "QUICKNET_KARAOKE_SOURCE",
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
  "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT",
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
  DRAWING_KEY_BINDING,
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

function assertAbsolutePrivatePath(path: unknown): asserts path is string {
  assert(
    typeof path === "string" &&
      path.startsWith("/") &&
      !path.split("/").includes("..") &&
      !/[\x00-\x1f\x7f]/.test(path),
    "web2_plan_private_path_invalid",
  );
}

function assertGraphPrivatePracticeAbsent(graph: FullRelease["graph"]) {
  const actualApp = graph.applicationBindings.filter((entry) =>
    PRIVATE_PRACTICE_APPLICATION_BINDING_NAMES.has(entry.name),
  );
  const actualSecrets = graph.secretBindings.filter((entry) =>
    PRIVATE_PRACTICE_SECRET_BINDING_NAMES.has(entry.name),
  );
  assert(actualApp.length === 0, "web2_plan_practice_binding_unexpected");
  assert(actualSecrets.length === 0, "web2_plan_practice_secret_unexpected");
  assert(
    !graph.actors.some((actor) =>
      PRIVATE_PRACTICE_ACTOR_MODULES.has(actor.module),
    ),
    "web2_plan_practice_actor_unexpected",
  );
}

function assertGraphPrivatePracticeMatches(
  graph: FullRelease["graph"],
  expected: Web2PrivatePracticeReleaseBindings,
) {
  const actualApp = graph.applicationBindings.filter((entry) =>
    PRIVATE_PRACTICE_APPLICATION_BINDING_NAMES.has(entry.name),
  );
  const actualSecrets = graph.secretBindings.filter((entry) =>
    PRIVATE_PRACTICE_SECRET_BINDING_NAMES.has(entry.name),
  );
  if (expected.quicknetSource) {
    const token = expected.applicationBindings.find(b => b.name === "KARAOKE_PAYMENT_ASSET")?.text;
    assert(token, "web2_plan_practice_payment_token_missing");
    assertQuicknetTokenAlias(graph.applicationBindings, graph.secretBindings,
      "KARAOKE_PAYMENT_TOKEN", token.toLowerCase());
    assert(!graph.applicationBindings.some(b =>
      b.name === "STUDY_RESULTS_V4_CONTRACT" || b.name === "RESULTS_V4_CONTRACT") &&
      !graph.secretBindings.some(b => b.name === "QUICKNET_KARAOKE_SOURCE" ||
        b.name === "STUDY_RESULTS_V4_CONTRACT" || b.name === "RESULTS_V4_CONTRACT"),
      "web2_quicknet_publication_authority_conflict");
  }
  const actualAppByName = new Map<string, (typeof actualApp)[number]>();
  for (const entry of actualApp) {
    assert(!actualAppByName.has(entry.name), "web2_plan_practice_binding_repeated");
    actualAppByName.set(entry.name, entry);
  }
  assert(actualAppByName.size === expected.applicationBindings.length, "web2_plan_practice_binding_count_changed");
  for (const entry of expected.applicationBindings) {
    const actual = actualAppByName.get(entry.name);
    assert(
      actual &&
        canonicalDigest(normalizedPrivatePracticeBinding(actual)) ===
          canonicalDigest(normalizedPrivatePracticeBinding(entry)),
      "web2_plan_practice_binding_changed",
    );
  }
  const actualSecretsByName = new Map<string, (typeof actualSecrets)[number]>();
  for (const entry of actualSecrets) {
    assert(!actualSecretsByName.has(entry.name), "web2_plan_practice_secret_repeated");
    actualSecretsByName.set(entry.name, entry);
  }
  assert(actualSecretsByName.size === expected.secretBindings.length, "web2_plan_practice_secret_count_changed");
  for (const entry of expected.secretBindings) {
    const actual = actualSecretsByName.get(entry.name);
    assert(actual && canonicalDigest(actual) === canonicalDigest(entry), "web2_plan_practice_secret_changed");
  }
  const expectedActorServices = new Set(
    expected.actors.map((actor) => actor.service),
  );
  const actualActors = graph.actors.filter(
    (actor) =>
      expectedActorServices.has(actor.service) ||
      PRIVATE_PRACTICE_ACTOR_MODULES.has(actor.module),
  );
  const actualActorsByService = new Map<
    string,
    (typeof actualActors)[number]
  >();
  for (const actor of actualActors) {
    assert(!actualActorsByService.has(actor.service), "web2_plan_practice_actor_repeated");
    actualActorsByService.set(actor.service, actor);
  }
  assert(actualActorsByService.size === expected.actors.length, "web2_plan_practice_actor_count_changed");
  for (const actor of expected.actors) {
    const actual = actualActorsByService.get(actor.service);
    assert(
      actual &&
        canonicalDigest(normalizedPrivatePracticeActor(actual)) ===
          canonicalDigest(normalizedPrivatePracticeActor(actor)),
      "web2_plan_practice_actor_changed",
    );
  }
  for (const role of expected.requiredRoles) {
    assert(graph.requiredRoles.includes(role), "web2_plan_practice_role_missing");
  }
  for (const [role, root] of Object.entries(expected.stateRoots)) {
    assert(graph.stateRoots[role] === root, "web2_plan_practice_state_root_changed");
  }
}

function assertFullReleasePrivatePracticeMatches(
  fullRelease: FullRelease,
  draft: LinuxWeb2Draft,
  durableScope: string,
  selected: Web2PrivatePracticePolicySelection | undefined,
) {
  if (!selected) {
    assertGraphPrivatePracticeAbsent(fullRelease.graph);
    return;
  }
  const expected = buildWeb2PrivatePracticeFromPolicy(
    draft.deployment,
    durableScope,
    selected,
  );
  assertGraphPrivatePracticeMatches(fullRelease.graph, expected);
}

async function assertNoActiveTemplateActivation(
  policyBody: Web2RuntimeBindingPolicy | undefined,
) {
  if (!policyBody?.privatePracticeTemplate) return;
  assertAbsolutePrivatePath(policyBody.currentAdmissionFile);
  let raw = "";
  try {
    raw = await readPrivateText(
      join(
        dirname(policyBody.currentAdmissionFile),
        "web2-private-practice-activation.json",
      ),
      16 * 1024 ** 2,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  assert(raw.length === 0, "web2_plan_practice_already_activated");
}

function assertTemplateFullReleasePrivatePracticeMatches(
  fullRelease: FullRelease,
  draft: LinuxWeb2Draft,
  durableScope: string,
  template: Web2PrivatePracticePolicySelection,
) {
  assert(
    canonicalDigest(fullRelease.requiredRoles) ===
      canonicalDigest(fullRelease.graph.requiredRoles),
    "web2_plan_release_roles_changed",
  );
  assertGraphPrivatePracticeAbsent(fullRelease.graph);
  const expected = buildWeb2PrivatePracticeFromPolicy(
    draft.deployment,
    durableScope,
    template,
  );
  for (const mod of expected.actorModules) {
    assert(Object.hasOwn(fullRelease.files, mod.output), "web2_plan_practice_module_missing");
  }
  for (const role of expected.requiredRoles) {
    assert(
      !fullRelease.graph.requiredRoles.includes(role) &&
        !fullRelease.requiredRoles.includes(role) &&
        !Object.hasOwn(fullRelease.graph.stateRoots, role),
      "web2_plan_practice_role_unexpected",
    );
  }
  for (const role of Object.keys(expected.stateRoots)) {
    assert(!Object.hasOwn(fullRelease.graph.stateRoots, role), "web2_plan_practice_state_root_unexpected");
  }
  const { graph: dynamicGraph } = applyWeb2PrivatePracticeToGraph(
    fullRelease.graph,
    expected,
  );
  assertGraphPrivatePracticeMatches(dynamicGraph, expected);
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

const evidenceFields = [
  "schema",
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
  assert(canonicalDigest(draft) === canonicalDigest(body.draft) && body.planId === planId, "web2_plan_draft_changed");
  if (Object.hasOwn(evidence, "includedBlock"))
    assert(body.generation === 1 && admission.generation === 1, "included_evidence_requires_first_generation");
  const [height, hash] = Object.hasOwn(evidence, "includedBlock")
    ? ["includedBlock", "includedBlockHash"] as const
    : ["safeBlock", "safeBlockHash"] as const;
  const commonEvidence = [...evidenceFields, height, hash];
  const config = draft.configuration,
    checkedBlock = wei(evidence[height]),
    observedAt = wei(evidence.observedAt);
  sharedBytes32(evidence[hash]);
  const authority = object(body.registrationAuthority);
  exact(authority, ["registrar", "registrarRevision", "maxSafeBlockAgeSeconds"]);
  const policy = admission.registeredPlan;
  if (policy) assert(canonicalDigest(authority) === canonicalDigest(policy.registrationAuthority), "web2_plan_registration_authority_changed");
  const registrar = address(authority.registrar),
    revision = wei(authority.registrarRevision),
    age = wei(authority.maxSafeBlockAgeSeconds);
  assert(revision > 0n && revision < 2n ** 64n && age > 0n && age < 2n ** 64n, "web2_plan_registration_authority_invalid");
  const expected = prepareWeb2Registration(
    parseWeb2ProfileDocument(draft.enrollment.profile),
    config,
    draft.enrollment.configurationUri,
    registrar,
    revision,
  );
  const document = draft.authorization && parseEnrollment(draft.authorization.enrollment);
  if (document) assert(document.plan.commitment === expected.commitment, "web2_plan_enrollment_commitment_changed");
  const { op, receipt } = registrationReceipt(draft);
  const signedPolicy = policy?.bindingPolicyFile
    ? await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(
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
      "web2_plan_policy_changed",
    );
    policyMaintenance(policyBody);
    await verifyLiveSigningPolicy(policyBody, trust);
    assert(!(policyBody.privatePractice && policyBody.privatePracticeTemplate), "web2_plan_practice_selected_twice");
  }
  const staticPrivatePractice = policyBody?.privatePractice;
  if (evidence.schema === "pirate.linux-web2-installation-authorization/1") {
    assert(!staticPrivatePractice, "web2_plan_practice_requires_registration");
    await assertNoActiveTemplateActivation(policyBody);
    exact(evidence, [...commonEvidence, "enrollmentId", "controller", "enrollmentSha256", "expiresAt"]);
    assert(
      evidence.configurationSha256 === canonicalDigest(config) &&
        evidence.configurationRevision === config.configurationRevision,
      "web2_plan_authorization_configuration_changed",
    );
    assert(
      document &&
        op?.state !== "consumed" &&
        evidence.enrollmentId === draft.enrollment.enrollmentId &&
        evidence.controller === config.controller &&
        evidence.enrollmentSha256 === canonicalDigest(draft.authorization!.enrollment) &&
        evidence.expiresAt === String(document.expiresAt) &&
        BigInt(document.expiresAt) > observedAt,
      "web2_plan_authorization_changed",
    );
    return;
  }
  assert(evidence.schema === "pirate.linux-web2-enrollment-evidence/1", "web2_plan_evidence_unknown");
  exact(evidence, [...commonEvidence, "transactionHash", "registrationBlock", "registrationBlockHash"]);
  const transactionHash = sharedBytes32(evidence.transactionHash),
    blockHash = sharedBytes32(evidence.registrationBlockHash);
  const registrationBlock = wei(evidence.registrationBlock),
    observedNow = BigInt(Math.floor(Date.now() / 1000));
  assert(
    registrationBlock >= BigInt(draft.enrollment.profile.deploymentBlock) &&
      registrationBlock <= checkedBlock &&
      (registrationBlock !== checkedBlock || evidence[hash] === blockHash),
    "web2_plan_registration_block_invalid",
  );
  assert(observedAt <= observedNow && observedNow - observedAt <= age, "web2_plan_evidence_expired");
  assert(policy, "web2_plan_policy_missing");
  const bound = await readPrivateJSON<{
    schema: string;
    intent?: { policyDigest?: string };
    release?: SignedRecord<FullRelease>;
    applicationRelease: Web2NativeOriginal["release"];
  }>(policy.boundRuntimeFile, 16 * 1024 ** 2);
  assert(bound.schema === "pirate.web2-bound-runtime/1", "web2_plan_runtime_unknown");
  const release = verifyRecord(bound.applicationRelease, trust);
  assert(
    release.schema === "pirate.complete-linux-web2-release/1" &&
      release.artifactDigest === admission.releaseArtifactDigest &&
      release.sourceDigest === admission.releaseSourceDigest &&
      release.graph.installationId === body.installationId &&
      release.graph.durableScope === admission.durableScope &&
      canonicalDigest(JSON.parse(release.graph.directoryRuntimeBinding)) === canonicalDigest(draft.deployment) &&
      release.publishingAttachmentDigest === body.publishingAttachmentDigest,
    "web2_plan_release_changed",
  );
  if (signedPolicy) {
    assert(
      typeof bound.intent?.policyDigest === "string" &&
        canonicalDigest(signedPolicy) === bound.intent.policyDigest,
      "web2_plan_policy_digest_changed",
    );
    assert(policyBody, "web2_plan_policy_record_missing");
    if (bound.release) {
      const graph = verifyRecord(bound.release, trust).graph;
      requireMaintenanceGraph(policyBody, graph);
      requireLiveGraph(policyBody, graph);
    } else {
      assert(!policyBody.target.maintenanceTransition, "web2_maintenance_release_required");
      assert(!policyBody.live?.enabled, "web2_live_release_required");
    }
  }
  if (
    !staticPrivatePractice &&
    evidence.configurationRevision === config.configurationRevision
  ) {
    assert(evidence.configurationSha256 === canonicalDigest(config), "web2_plan_configuration_changed");
    await assertNoActiveTemplateActivation(policyBody);
    if (policyBody && bound.release) {
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        canonicalDigest(web2ApplicationReleaseBody(fullRelease)) ===
          canonicalDigest(release),
        "web2_plan_full_release_changed",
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
      "web2_plan_successor_revision_invalid",
    );
    assert(signedPolicy && policyBody, "web2_plan_successor_policy_missing");
    const templatePrivatePractice = policyBody.privatePracticeTemplate;
    const selected = staticPrivatePractice ?? templatePrivatePractice;
    assert(selected, "web2_plan_successor_practice_missing");
    const ppRev = web2PrivatePracticeRevisionBinding(selected);
    const expectedCommunityId = draft.enrollment.communityId.toLowerCase() as Hex;
    assert(
      draft.deployment.directoryProfile.communityId.toLowerCase() ===
        expectedCommunityId,
      "web2_plan_community_changed",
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
      "web2_plan_community_not_pinned",
    );
    if (preassignedCommunityId !== undefined) {
      assert(preassignedCommunityId === expectedCommunityId, "web2_plan_pinned_community_changed");
    }
    if (danceCommunityId !== undefined) {
      assert(danceCommunityId === expectedCommunityId, "web2_plan_dance_community_changed");
    }
    assert(evidence.configurationRevision === (ppRev.configurationRevision ?? 2), "web2_plan_successor_revision_changed");
    const expectedSuccessor = {
      ...structuredClone(config),
      configurationRevision: evidence.configurationRevision,
      learningRecords: ppRev.learningContract.toLowerCase() as Address,
    };
    const expectedSuccessorDigest = canonicalDigest(expectedSuccessor);
    assert(evidence.configurationSha256 === expectedSuccessorDigest, "web2_plan_successor_configuration_changed");
    if (templatePrivatePractice) {
      assert(preassignedCommunityId !== undefined, "web2_plan_template_community_not_pinned");
      assertAbsolutePrivatePath(policyBody.currentAdmissionFile);
      assertAbsolutePrivatePath(policyBody.bindingDirectory);
      const originalPlanRecord = await readPrivateJSON<
        SignedRecord<Web2InstallPlan>
      >(join(policyBody.bindingDirectory, "web2-original.json"), 16 * 1024 ** 2).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      let activated = templatePrivatePractice;
      if (originalPlanRecord) {
        const originalPlan = verifyRecord(originalPlanRecord, trust);
        assert(
          originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
            originalPlan.installationId === body.installationId &&
            originalPlan.planId === planId &&
            originalPlan.durableScope === admission.durableScope &&
            originalPlan.hostFingerprint === admission.hostFingerprint &&
            Number.isSafeInteger(originalPlan.generation) &&
            originalPlan.generation > 0 &&
            originalPlan.generation < admission.generation &&
            canonicalDigest(originalPlan.draft) === canonicalDigest(draft),
          "web2_plan_original_changed",
        );
        const activationRecord = await readPrivateJSON<SignedRecord<unknown>>(
          join(
            dirname(policyBody.currentAdmissionFile),
            "web2-private-practice-activation.json",
          ),
          16 * 1024 ** 2,
        );
        const activation = web2PrivatePracticeActivationBody(
          verifyRecord(activationRecord, trust),
          originalPlan,
          templatePrivatePractice,
        );
        assert(
          activation.configurationRevision === evidence.configurationRevision &&
            activation.configurationSha256 === "0x" + expectedSuccessorDigest,
          "web2_plan_activation_changed",
        );
        activated = activation.privatePractice;
      } else {
        // A community that comes back was activated under the lost machine's plan.
        // The chain's settings are checked above, and the host signs a new activation.
        assert(admission.generation === 1 && body.generation === 1 && evidence.configurationRevision === 2, "web2_plan_original_missing");
        assert(await returnPermitted(policyBody.bindingDirectory, trust, {
            installationId: String(body.installationId), durableScope: admission.durableScope,
            communityId: draft.enrollment.communityId, hostFingerprint: admission.hostFingerprint,
          }), "web2_plan_return_not_permitted");
        await assertNoActiveTemplateActivation(policyBody);
      }
      assert(bound.release, "web2_plan_successor_release_missing");
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        canonicalDigest(web2ApplicationReleaseBody(fullRelease)) ===
          canonicalDigest(release),
        "web2_plan_template_release_changed",
      );
      assertTemplateFullReleasePrivatePracticeMatches(
        fullRelease,
        draft,
        admission.durableScope,
        activated,
      );
    } else if (bound.release) {
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        canonicalDigest(web2ApplicationReleaseBody(fullRelease)) ===
          canonicalDigest(release),
        "web2_plan_successor_release_changed",
      );
      assertFullReleasePrivatePracticeMatches(
        fullRelease,
        draft,
        admission.durableScope,
        selected,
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
  assert(host.generation === admission.generation, "web2_plan_host_generation_changed");
  if (op?.transactionHash != null) assert(op.transactionHash === transactionHash, "web2_plan_registration_transaction_changed");
  if (receipt) {
    if (Object.hasOwn(receipt, "transactionHash")) assert(receipt.transactionHash === transactionHash, "web2_plan_receipt_transaction_changed");
    if (Object.hasOwn(receipt, "blockNumber")) assert(receipt.blockNumber === evidence.registrationBlock, "web2_plan_receipt_block_changed");
    if (Object.hasOwn(receipt, "blockHash")) assert(receipt.blockHash === blockHash, "web2_plan_receipt_block_hash_changed");
  }
  if (!needsRegistrationWitness(draft)) return;
  // A chain-first install may rediscover its transaction before the hosted
  // receipt is available. The chain authority established inclusion and safety.
  // Bind its public signed transaction to the exact admitted registration here.
  assert((op?.state === "consumed" || document) && op?.state !== "reverted", "web2_plan_registration_not_settled");
  const raw = await readPrivateJSON<Hex>(
    join(directory, "web2-transaction-" + transactionHash.slice(2) + ".json"),
    65536,
  );
  assert(keccak256(raw) === transactionHash, "web2_plan_registration_witness_changed");
  const tx = parseWeb2RegistrationTransaction(raw);
  assert(
    tx.type === "eip1559" &&
      tx.nonce !== undefined &&
      tx.gas &&
      tx.maxFeePerGas &&
      tx.maxPriorityFeePerGas !== undefined,
    "web2_plan_registration_transaction_invalid",
  );
  await bindWeb2RegistrationTransaction(expected, raw, {
    nonce: tx.nonce,
    gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  });
}
