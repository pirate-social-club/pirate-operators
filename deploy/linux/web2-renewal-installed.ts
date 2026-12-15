import { recordedLifetime } from "./container-lifetime.ts";
import { readPracticeEvidence } from "./web2-renewal-practice.ts";
import { join } from "node:path";
import {
  canonical,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import { parsePlan } from "../../packages/community/hosted-enrollment.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import {
  parseWeb2RegistrationTransaction,
  bindWeb2RegistrationTransaction,
} from "../../packages/community/web2-registration-chain.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import {
  canonicalDigest,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import {
  CONTAINER_STOP_BUDGET_MS,
  type createLocalController,
} from "./local-target-controller.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";

const unsettled = "web2_renewal_host_unsettled";

// Bind the authenticated retained bytes to the approved call and registrar.
// Safe-chain consumption is checked independently by the publishing context.
export async function checkInstalledRegistration(
  original: ManagedPublishingRegistration["registrationOriginal"],
) {
  const { rawTransaction, transactionHash } = original;
  const tx = parseWeb2RegistrationTransaction(rawTransaction);
  insist(
    tx.type === "eip1559" &&
      tx.nonce !== undefined &&
      tx.gas !== undefined &&
      tx.maxFeePerGas !== undefined &&
      tx.maxPriorityFeePerGas !== undefined,
    unsettled,
    409,
  );
  const bound = await bindWeb2RegistrationTransaction(
    parsePlan(original.plan),
    rawTransaction,
    {
      nonce: tx.nonce,
      gas: tx.gas,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    },
  );
  insist(bound.transactionHash === transactionHash, unsettled, 409);
}

// The caller must pass the existing foreground controller. Its
// inspect verifies the daemon, configuration, mounts and recorded ownership.
type Observation = Awaited<
  ReturnType<Awaited<ReturnType<typeof createLocalController>>["inspect"]>
>;
export interface RenewalController {
  inspect(
    signal: AbortSignal,
  ): Promise<Pick<Observation, "fingerprint" | "resources">>;
}

export async function inspectAppliedActivation(
  input: Pick<
    Web2RenewalHostInputs,
    "policy" | "trust" | "previous" | "wizardDirectory"
  >,
  record: SignedRecord<Web2InstallPlan>,
  attachment: Web2PublishingAttachment,
  activationFile: string,
  controller: RenewalController,
  staged?: {
    previous: SignedRecord<unknown>;
    successor: SignedRecord<unknown>;
  },
) {
  const { target, bindingDirectory, hostFingerprint, graph } =
    input.policy.body;
  // Only the binder may add the file slot. No embedded owner data can
  // coexist with the post-install activation in this branch.
  const reserved = new Set([
    "WEB2_PUBLISHING_ACTIVATION_JSON",
    "OWNER_GRANT_JSON",
    "OWNER_AUTHORIZATION_JSON",
    "WEB2_PUBLISHING_ATTACHMENT_SHA256",
    "WEB2_PUBLISHING_ATTACHMENT_JSON",
    "WEB2_PUBLISHING_SELECTION_SHA256",
    "OWNER_GRANT_ADMISSION_REFERENCE",
  ]);
  insist(
    ![
      ...graph.applicationBindings,
      ...graph.secretBindings,
      ...graph.actors.flatMap((actor) => actor.bindings),
    ].some((binding) => reserved.has(binding.name)),
    unsettled,
    409,
  );
  const plan = record.body;
  const appliedFile = join(
    bindingDirectory,
    "web2-publishing-activation-applied.json",
  );
  const signed = await readPrivateText(activationFile);
  const envelope: SignedRecord<unknown> = JSON.parse(signed);
  exact(object(envelope), ["schema", "keyId", "body", "signature"]);
  insist(signed === canonical(envelope) + "\n", unsettled, 409);
  // Before the first restart the disk slot already holds B, but the
  // running instances must still attest A from the signed promotion.
  if (staged)
    insist(canonical(staged.successor) === canonical(envelope), unsettled, 409);
  const activation = web2PublishingActivationBody(
    verifyRecord(staged?.previous ?? envelope, input.trust),
    plan,
  );
  const activationDigest = canonicalDigest(activation);
  const profile = input.previous.body;
  insist(
    activation.attachmentDigest === attachment.digest &&
      canonicalDigest(activation.attachment) === canonicalDigest(attachment) &&
      activation.managedProfileHash &&
      activation.managedProfileHash === profile.managedProfileHash &&
      activation.managedProfileGeneration !== undefined &&
      activation.managedProfileGeneration === profile.managedProfileGeneration,
    unsettled,
    409,
  );

  const bytes = await readPrivateText(appliedFile);
  const evidence = await readPracticeEvidence(input, plan);

  const { containers } = target;
  const keys = new Set(containers.map((x) => x.key));
  insist(keys.size > 0 && keys.size === containers.length, unsettled, 409);
  const { fingerprint, resources } = await controller.inspect(
    AbortSignal.timeout(CONTAINER_STOP_BUDGET_MS),
  );
  insist(
    fingerprint === hostFingerprint && resources.length === containers.length,
    unsettled,
    409,
  );
  const ids = new Set<string>();
  // Both the installer receipt and inspect() follow signed target order.
  const running = resources.map(({ spec, actual }, i) => {
    const { Id, State } = object(actual),
      state = object(State);
    insist(
      canonicalDigest(spec) === canonicalDigest(containers[i]) &&
        typeof Id === "string" &&
        /^[a-f0-9]{64}$/.test(Id) &&
        !ids.has(Id) &&
        state.Status === "running" &&
        state.Running === true &&
        state.Dead === false &&
        state.Restarting === false &&
        state.Paused === false &&
        typeof state.StartedAt === "string" &&
        state.StartedAt.length > 0,
      unsettled,
      409,
    );
    ids.add(Id);
    return { key: spec.key, id: Id, startedAt: state.StartedAt };
  });
  if (evidence?.pair) {
    evidence.pair.verify(bytes, activationDigest, running, Boolean(staged));
  } else {
    const receipt = (containers: typeof running) =>
      canonical({
        schema: "pirate.web2-publishing-activation-applied/1",
        planId: plan.planId,
        planDigest: canonicalDigest(plan),
        activationDigest,
        containers,
      }) + "\n";
    if (bytes !== receipt(running)) {
      insist(!staged, unsettled, 409);
      let rows: unknown;
      try {
        const parsed = JSON.parse(bytes);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          rows = (parsed as Record<string, unknown>).containers;
        }
      } catch {
        insist(false, unsettled, 409);
      }
      insist(
        Array.isArray(rows) &&
          recordedLifetime(rows, running) === "earlier" &&
          bytes ===
            receipt(
              running.map((row, i) => ({
                ...row,
                startedAt: (rows[i] as { startedAt: string }).startedAt,
              })),
            ),
        unsettled,
        409,
      );
    }
  }
  await evidence?.stable();
  insist(
    (await readPrivateText(activationFile)) === signed &&
      (await readPrivateText(appliedFile)) === bytes,
    unsettled,
    409,
  );
  return {
    activationDigest,
    ...(evidence?.pair
      ? { privatePracticeActivationDigest: evidence.pair.digest }
      : {}),
  };
}
