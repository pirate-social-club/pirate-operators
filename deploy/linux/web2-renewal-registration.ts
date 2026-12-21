import { checkInstalledRegistration } from "./web2-renewal-installed.ts";
import { join } from "node:path";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import {
  exact,
  hashJson,
  insist,
  object,
} from "../../packages/community/common.ts";
import {
  assertDeployment,
  wei,
  parsePlan,
  policyHash,
  type HostedPolicy,
} from "../../packages/community/hosted-enrollment.ts";
import { parseInstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import { sharedBytes32 } from "../../packages/community/shared-identity.ts";
import { privateFile } from "./backend-state.ts";
import { canonicalDigest } from "./installed-records.ts";
import { publishingAttachment } from "./web2-publishing-attachment.ts";
import { readConsumedWeb2Original } from "./web2-recovery-journal.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";

const unsettled = "web2_renewal_host_unsettled";
const same = (a: unknown, b: unknown) =>
  canonicalDigest(a) === canonicalDigest(b);

async function checkWizard(
  directory: string,
  plan: Web2InstallPlan,
  policy: HostedPolicy,
  current: Web2InstallPlan["draft"],
) {
  const w = await readConsumedWeb2Original(directory);
  exact(object(w), [
    "schema",
    "revision",
    "policyHash",
    "phase",
    "pending",
    "rejectedAuthorizations",
    ...(Object.hasOwn(w, "identity") ? ["identity"] : []),
    "request",
    ...(w.hostedOrigin ? ["hostedOrigin"] : []),
    "plan",
    "deployment",
    "prepared",
    "controllerSignature",
    "recipientProofs",
    "enrollment",
    "installDraft",
    "installPlan",
    "installationCommitment",
    "observation",
    "installationReselection",
  ]);
  const { draft, installationId, planId, enrollment } = plan;
  const { configuration: c, name, origin } = draft;
  const id = { planId, installationId, planDigest: canonicalDigest(plan) };
  const binding = {
    planId,
    generation: plan.generation,
    durableScope: plan.durableScope,
    releaseArtifactDigest: plan.releaseArtifactDigest,
    releaseSourceDigest: plan.releaseSourceDigest,
    hostFingerprint: plan.hostFingerprint,
    targetDigest: plan.targetDigest,
  };
  insist(
    Number.isSafeInteger(w.revision) &&
      w.revision > 0 &&
      w.pending === null &&
      w.phase === "running" &&
      w.installationReselection === null &&
      w.policyHash === policyHash(policy) &&
      w.prepared &&
      w.plan &&
      draft.authorization &&
      same(w.installDraft, draft) &&
      same(w.enrollment, current.enrollment) &&
      same(w.deployment, draft.deployment) &&
      w.controllerSignature === draft.authorization.controllerSignature &&
      w.request?.name === name &&
      w.request.origin === origin &&
      w.request.publisher === c.publisher &&
      w.request.controller === c.controller &&
      same(w.observation, { ...id, state: "running" }) &&
      same(w.installPlan, {
        ...id,
        binding,
        summary: {
          name,
          origin,
          controller: c.controller,
          publisher: c.publisher,
          communityId: c.communityId,
          registrationTransaction:
            enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
              ? enrollment.transactionHash
              : null,
          verifiedListing: false,
          namesEnabled: false,
          learningEnabled: false,
          danceEnabled: false,
        },
      }),
    unsettled,
    409,
  );
  const {
    schema: _schema,
    controllerSignature: _signature,
    ...approved
  } = parseInstallationPlanCommitment(w.installationCommitment);
  insist(
    same(approved, {
      ...binding,
      enrollmentId: draft.enrollment.enrollmentId,
      communityId: c.communityId,
      installationId: c.installationId,
    }),
    unsettled,
    409,
  );
  const registration = parsePlan(w.plan);
  assertDeployment(policy, registration);
  insist(
    same(w.plan.profile, draft.enrollment.profile) &&
      same(w.plan.config, c) &&
      w.plan.uri === draft.enrollment.configurationUri,
    unsettled,
    409,
  );
  const { schema, enrollmentId, expiresAt, typedData } = w.prepared;
  // Reconstruct the historical challenge at its last valid second, as in
  // createWeb2Journal. This supplies no authority for a future operation.
  const prepared = checkedHostedPreparation(
    { schema, enrollmentId, expiresAt, typedData },
    registration,
    policy,
    expiresAt - 1,
  );
  insist(
    same(w.prepared, prepared) &&
      same(prepared.enrollment, draft.authorization.enrollment),
    unsettled,
    409,
  );
  return w.plan;
}

/** Compare the exact consumed history and settled attachment to a host-verified
 * original. The paired Wizard still owns validation of live authority. */
export async function readWeb2RenewalRegistration(
  plan: Web2InstallPlan,
  captured: Pick<
    Web2RenewalHostInputs,
    | "policy"
    | "publisherPolicy"
    | "managedInputsTrust"
    | "previous"
    | "wizardDirectory"
  >,
  current: Web2InstallPlan["draft"],
  signingDirectory = captured.wizardDirectory,
) {
  const { publisherPolicy, managedInputsTrust, previous, wizardDirectory } =
    captured;
  const p = captured.policy.body;
  const { draft, enrollment, installationId } = plan;
  const registration = current.enrollment.operations.find(
    (op) => op.kind === "registration",
  );
  const c = draft.configuration;
  insist(
    c.configurationRevision === 1 &&
      registration?.transactionHash &&
      current.enrollment.operations.every(
        (op) =>
          op.state === "consumed" &&
          op.transactionHash &&
          object(op.receipt).transactionHash === op.transactionHash,
      ) &&
      enrollment.configurationRevision === c.configurationRevision &&
      enrollment.configurationSha256 === canonicalDigest(c) &&
      same(plan.registrationAuthority, {
        registrar: publisherPolicy.registrar,
        registrarRevision: publisherPolicy.registrarRevision,
        maxSafeBlockAgeSeconds: String(publisherPolicy.maxSafeBlockAgeSeconds),
      }),
    unsettled,
    409,
  );
  const receipt = object(registration.receipt);
  const included = "includedBlock" in enrollment;
  const anchorFields = included ? ["includedBlock", "includedBlockHash"] : ["safeBlock", "safeBlockHash"];
  const block = wei(receipt.blockNumber),
    checked = wei(included ? enrollment.includedBlock : enrollment.safeBlock);
  const hash = included ? enrollment.includedBlockHash : enrollment.safeBlockHash;
  sharedBytes32(receipt.blockHash);
  sharedBytes32(hash);
  insist(
    wei(enrollment.observedAt) > 0n &&
      block >= BigInt(draft.enrollment.profile.deploymentBlock),
    unsettled,
    409,
  );
  if (enrollment.schema === "pirate.linux-web2-enrollment-evidence/1") {
    exact(object(enrollment), [
      "schema",
      "transactionHash",
      "registrationBlock",
      "registrationBlockHash",
      ...anchorFields,
      "observedAt",
      "configurationRevision",
      "configurationSha256",
    ]);
    insist(
      enrollment.transactionHash === registration.transactionHash &&
        enrollment.registrationBlock === receipt.blockNumber &&
        enrollment.registrationBlockHash === receipt.blockHash &&
        block <= checked &&
        (block !== checked ||
          hash === enrollment.registrationBlockHash),
      unsettled,
      409,
    );
  } else {
    // This block verified controller authority before registration.
    exact(object(enrollment), [
      "schema",
      "enrollmentId",
      "controller",
      "enrollmentSha256",
      "expiresAt",
      ...anchorFields,
      "observedAt",
      "configurationRevision",
      "configurationSha256",
    ]);
    insist(
      draft.authorization &&
        enrollment.schema ===
          "pirate.linux-web2-installation-authorization/1" &&
        enrollment.enrollmentId === draft.enrollment.enrollmentId &&
        enrollment.controller === c.controller &&
        enrollment.enrollmentSha256 ===
          canonicalDigest(draft.authorization.enrollment) &&
        enrollment.expiresAt ===
          String(object(draft.authorization.enrollment).expiresAt) &&
        wei(enrollment.observedAt) < wei(enrollment.expiresAt) &&
        checked >= BigInt(draft.deployment.posts.deploymentBlock) &&
        checked < block,
      unsettled,
      409,
    );
  }
  const wizardPlan = await checkWizard(
    wizardDirectory,
    plan,
    publisherPolicy,
    current,
  );
  const { policy, r: managed } = authenticateInstalledWeb2ManagedServiceInputs(
    previous,
    managedInputsTrust,
    installationId,
  );
  // The signing reader opens by name. Refuse special files before that read.
  for (const name of ["selection", "accepted", "initialized", "sidecar"]) {
    const handle = await privateFile(
      join(signingDirectory, "web2-signing-" + name + ".json"),
      262144,
    );
    await handle.close();
  }
  const sidecar = await (
    await createWeb2SigningJournal(signingDirectory)
  ).settled();
  const attachment = publishingAttachment(sidecar.attachment!);
  const { selection } = attachment;
  insist(
    policyHash(policy) === policyHash(publisherPolicy) &&
      same(managed.registrationOriginal.plan, wizardPlan) &&
      managed.registrationOriginal.transactionHash ===
        registration.transactionHash &&
      same(managed.deployment, draft.deployment) &&
      managed.configurationSha256 === hashJson(c) &&
      managed.scope.enrollmentId === draft.enrollment.enrollmentId &&
      managed.scope.controller === c.controller &&
      managed.scope.publisher === c.publisher &&
      same(managed.scope.policy, c.policies.admission) &&
      same(p.publisherCustody, {
        keyReference: managed.custody.keyReference,
        generation: managed.custody.generation,
        publisher: c.publisher,
      }) &&
      managed.custody.custodyBindingDigest ===
        attachment.custodyBindingDigest &&
      sidecar.custodyBindingDigest === attachment.custodyBindingDigest &&
      same(selection, selectionFor(managed)) &&
      same(selection, sidecar.selection) &&
      same(attachment.authorization, sidecar.accepted) &&
      same(attachment.authorization.authorization, sidecar.authorization) &&
      (enrollment.schema === "pirate.linux-web2-installation-authorization/1" ||
        attachment.digest === plan.publishingAttachmentDigest),
    unsettled,
    409,
  );

  if (enrollment.schema === "pirate.linux-web2-installation-authorization/1")
    await checkInstalledRegistration(managed.registrationOriginal);
  return { attachment, registrationTransaction: registration.transactionHash };
}
