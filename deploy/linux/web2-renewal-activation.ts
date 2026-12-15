import { join, dirname } from "node:path";
import type { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  insist,
  hashJson,
  canonical,
} from "../../packages/community/common.ts";
import {
  web2PublishingActivationBody,
  web2PublishingActivationBodyFor,
} from "../../packages/community/web2-publishing-activation.ts";
import {
  verifyRecord,
  canonicalDigest,
  readPrivateJSON,
  type SignedRecord,
} from "./installed-records.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { publishingActivationAdmissionBufferMs } from "./web2-local-installation.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";

type Reader = Pick<
  Awaited<ReturnType<typeof createWeb2PublishingSetup>>,
  "confirmedRenewal"
>;
const changed = "web2_renewal_host_unsettled";

// Server-only preflight. Re-evaluate under the foreground lease immediately
// before a change. This proposal has no authority to start a service.
export async function reviewInstalledRenewal(
  input: Web2RenewalHostInputs,
  reader: Reader,
  value: LinuxWeb2Draft,
) {
  const { lease, now, ...records } = input;
  const draft = structuredClone(value);
  const { policy, previous, trust } = structuredClone(records);
  const p = verifyRecord(policy, trust);
  await lease.assertHeld();
  const proof = await reader.confirmedRenewal(structuredClone(draft));
  const { host, reviewDigest, attachment } = proof;
  insist(
    host.activationDigest &&
      (host.upgradeDigest === null
        ? host.activePlanDigest === host.originalPlanDigest
        : typeof host.upgradeDigest === "string" &&
          /^[a-f0-9]{64}$/.test(host.upgradeDigest) &&
          host.activePlanDigest !== host.originalPlanDigest),
    "web2_renewal_install_first_required",
    409,
  );
  const plan = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(p.bindingDirectory, "web2-original.json"),
      16 * 1024 ** 2,
    ),
    trust,
  );
  insist(
    host.installationId === lease.installationId &&
      p.installationId === host.installationId &&
      plan.planId === host.planId &&
      host.originalPlanDigest === canonicalDigest(plan) &&
      host.draftDigest === hashJson(draft) &&
      plan.enrollment.schema ===
        "pirate.linux-web2-installation-authorization/1" &&
      !Object.hasOwn(plan, "publishingAttachmentDigest") &&
      canonical(previous) === canonical(proof.previous),
    changed,
    409,
  );
  const active = web2PublishingActivationBody(
    verifyRecord(
      await readPrivateJSON<SignedRecord<unknown>>(
        join(
          dirname(p.currentAdmissionFile),
          "web2-publishing-activation.json",
        ),
      ),
      trust,
    ),
    plan,
  );
  const { managedProfileHash, managedProfileGeneration } = proof.successor.body;
  insist(
    canonicalDigest(active) === host.activationDigest &&
      active.attachmentDigest === host.attachmentDigest &&
      active.managedProfileHash &&
      active.managedProfileGeneration &&
      managedProfileHash &&
      managedProfileGeneration &&
      (managedProfileGeneration > active.managedProfileGeneration ||
        (managedProfileGeneration === active.managedProfileGeneration &&
          managedProfileHash === active.managedProfileHash)),
    changed,
    409,
  );
  const body = web2PublishingActivationBody(
    web2PublishingActivationBodyFor({
      plan,
      attachment,
      managedProfileGeneration,
      managedProfileHash: managedProfileHash as `0x${string}`,
    }),
    plan,
  );
  await lease.assertHeld();
  const time = now();
  const budget = publishingActivationAdmissionBufferMs(
    true,
    p.target.containers.length,
  );
  const grant = attachment.selection.grant;
  insist(
    Number.isSafeInteger(time) &&
      time >= grant.validFrom * 1000 &&
      Math.min(p.expiresAt, grant.expiresAt * 1000) - time >= budget,
    "web2_host_admission_buffer_insufficient",
    409,
  );
  return {
    reviewDigest,
    planDigest: host.originalPlanDigest,
    consumedDraftDigest: host.draftDigest,
    previousActivationDigest: host.activationDigest,
    ...(host.privatePracticeActivationDigest
      ? {
          privatePracticeActivationDigest: host.privatePracticeActivationDigest,
        }
      : {}),
    previousInputsDigest: canonicalDigest(previous),
    successorInputsDigest: canonicalDigest(proof.successor),
    body,
  };
}
