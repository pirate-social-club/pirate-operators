import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { canonical, insist } from "../../packages/community/common.ts";
import type { LinuxWeb2Installation } from "../../packages/community-setup/linux-web2-profile.ts";
import { canonicalDigest, readPrivateJSON } from "./installed-records.ts";
import {
  archiveContext,
  type ArchiveInputs,
  type ConfirmationReader,
  reviewRenewalArchive,
  stageRenewalArchive,
} from "./web2-renewal-archive.ts";
import {
  finishRenewalCutover,
  renewalCutoverPin,
} from "./web2-renewal-cutover.ts";
import {
  readRenewalPromotion,
  replaceRenewalActivation,
  stageRenewalActivation,
} from "./web2-renewal-promotion.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { publishingActivationAdmissionBufferMs } from "./web2-local-installation.ts";

interface StoppedOwner {
  sign: Parameters<typeof stageRenewalActivation>[4];
  activatePublishing: NonNullable<LinuxWeb2Installation["activatePublishing"]>;
  reader(
    phase: "original" | "staged" | "applied",
    cutover?: string,
  ): Promise<ConfirmationReader>;
}
const changed = "web2_renewal_operation_changed";

// Server only. The stopped foreground owner holds the installation lease and
// serializes this entire operation. No live Wizard or cached signing reader
// may survive a successful cutover.
export async function completeStoppedRenewal(
  value: ArchiveInputs,
  approval: { reviewed: boolean; proposalDigest: string },
  owner: StoppedOwner,
) {
  const { x, dir } = archiveContext(value);
  const { host, draft, proposalDigest } = x;
  const { lease } = host;
  insist(
    approval.reviewed === true &&
      approval.proposalDigest === proposalDigest &&
      x.successorPath === x.previousPath + ".renewal",
    changed,
    409,
  );
  const sign = owner.sign.bind(owner),
    activate = owner.activatePublishing.bind(owner),
    reader = owner.reader.bind(owner);
  // Delay opening a reader until the underlying state machine requests live
  // confirmation. After commit the on-disk journal may be mixed.
  function fresh(
    phase: "original" | "staged" | "applied",
    pin?: string,
  ): ConfirmationReader {
    return {
      async confirmedRenewal(original) {
        await lease.assertHeld();
        const service = await reader(phase, pin);
        await lease.assertHeld();
        return service.confirmedRenewal(original);
      },
    };
  }
  await lease.assertHeld();
  const fence = await renewalCutoverPin(dir);
  if (fence !== null)
    return finishRenewalCutover(x, fresh("applied", fence), fence);
  const predecessor = fresh("original");
  if (!(await readdir(dir)).includes("web2-renewal-promotion.json")) {
    await stageRenewalActivation(
      host,
      predecessor,
      draft,
      { reviewed: true, proposalDigest },
      sign,
    );
  }
  const promotion = await readRenewalPromotion(host, draft, proposalDigest);
  const { proposal, successor } = promotion;
  const body = successor.body;
  const assertCurrent = async () => {
    await lease.assertHeld();
    const previous = await readPrivateJSON<typeof host.previous>(
      x.previousPath,
    );
    const next = await readPrivateJSON<typeof host.previous>(x.successorPath);
    authenticateInstalledWeb2ManagedServiceInputs(
      next,
      host.managedInputsTrust,
      lease.installationId,
    );
    insist(
      canonical(previous) === canonical(host.previous) &&
        canonicalDigest(next) === proposal.successorInputsDigest &&
        (await renewalCutoverPin(dir)) === null &&
        canonical(await readRenewalPromotion(host, draft, proposalDigest)) ===
          canonical(promotion),
      changed,
      409,
    );
    await lease.assertHeld();
    const time = host.now(),
      grant = body.attachment.selection.grant;
    insist(
      Number.isSafeInteger(time) &&
        time >= grant.validFrom * 1000 &&
        Math.min(grant.expiresAt * 1000, host.policy.body.expiresAt) - time >=
          publishingActivationAdmissionBufferMs(
            true,
            host.policy.body.target.containers.length,
          ),
      "web2_host_admission_buffer_insufficient",
      409,
    );
  };
  await assertCurrent();
  const { activationDigest, replaced } = await replaceRenewalActivation(
    host,
    predecessor,
    draft,
    proposalDigest,
  );
  await assertCurrent();
  insist(activationDigest === canonicalDigest(body), changed, 409);
  if (!replaced) {
    // A rename alone never authorizes restarting running containers on retry.
    // Only an existing restart intent commits the installer to recovery.
    const intent = "web2-publishing-activation-restart.json";
    if ((await readdir(dir)).includes(intent)) {
      const pending = await readPrivateJSON<Record<string, unknown>>(
        join(dir, intent),
      );
      insist(
        pending?.schema === "pirate.web2-publishing-activation-restart/1" &&
          pending.planId === body.planId &&
          pending.planDigest === proposal.planDigest &&
          pending.activationDigest === activationDigest &&
          pending.privatePracticeActivationDigest ===
            proposal.privatePracticeActivationDigest &&
          Array.isArray(pending.containers) &&
          pending.containers.length ===
            host.policy.body.target.containers.length,
        changed,
        409,
      );
    } else {
      const receipt = await readPrivateJSON<Record<string, unknown>>(
        join(dir, "web2-publishing-activation-applied.json"),
      );
      const phase =
        receipt?.activationDigest === activationDigest ? "applied" : "staged";
      const proof = await fresh(phase).confirmedRenewal(structuredClone(draft));
      insist(
        proof.reviewDigest === proposal.reviewDigest &&
          proof.host.activationDigest === proposal.previousActivationDigest &&
          proof.host.privatePracticeActivationDigest ===
            proposal.privatePracticeActivationDigest &&
          canonicalDigest(proof.successor) === proposal.successorInputsDigest &&
          canonical(proof.attachment) === canonical(body.attachment),
        changed,
        409,
      );
      await assertCurrent();
    }
  }
  // The installer reconciles its durable restart intent and applied receipt.
  // A previous owner may have lost the response after a successful restart.
  const observed = await activate(
    { planId: body.planId, planDigest: proposal.planDigest },
    activationDigest,
  );
  await lease.assertHeld();
  insist(
    observed.state === "running" &&
      observed.planId === body.planId &&
      observed.planDigest === proposal.planDigest &&
      observed.installationId === lease.installationId,
    changed,
    409,
  );
  const applied = fresh("applied");
  const pin = await reviewRenewalArchive(x, applied);
  await stageRenewalArchive(x, applied, pin);
  return finishRenewalCutover(x, fresh("applied", pin), pin);
}
