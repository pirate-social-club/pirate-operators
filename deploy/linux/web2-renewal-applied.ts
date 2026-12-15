import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { hashJson, insist } from "../../packages/community/common.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import {
  isValidGrantWindowOrder,
  verifyOwnerEarlySupersessionPermit,
} from "../../packages/release/owner-grant.ts";
import { canonicalDigest } from "./installed-records.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";
import { inspectAppliedActivation } from "./web2-renewal-installed.ts";
import { readRenewalPromotion } from "./web2-renewal-promotion.ts";

export type PromotionTransition = {
  beforeRestart?: boolean;
  cutoverDigest?: string;
  proposalDigest: string;
  successor: Web2RenewalHostInputs["previous"];
};
type Applied = Parameters<typeof inspectAppliedActivation>;
const changed = "web2_renewal_host_unsettled";
const same = (a: unknown, b: unknown) =>
  canonicalDigest(a) === canonicalDigest(b);

// The original review commits to A. Verify B independently before using
// A's digest to check that same review during read-only reconciliation.
export async function inspectPromotionWitness(
  input: Web2RenewalHostInputs,
  draft: LinuxWeb2Draft,
  {
    proposalDigest,
    successor,
    beforeRestart,
    cutoverDigest,
  }: PromotionTransition,
  record: Applied[1],
  attachment: Applied[2],
  activationFile: string,
  controller: Applied[4],
) {
  const read = () => readRenewalPromotion(input, draft, proposalDigest);
  const promotion = await read();
  const { proposal, previous } = promotion;
  const old = previous.body,
    next = promotion.successor.body;
  const { r } = authenticateInstalledWeb2ManagedServiceInputs(
    successor,
    input.managedInputsTrust,
    input.lease.installationId,
  );
  const journal = await createWeb2SigningJournal(input.wizardDirectory);
  const saved = await journal.renewal();
  insist(
    !(beforeRestart && cutoverDigest) &&
      saved?.confirmed &&
      saved.receipt &&
      hashJson(saved.intent) === proposal.reviewDigest &&
      canonicalDigest(successor) === proposal.successorInputsDigest &&
      same(attachment, old.attachment) &&
      old.managedProfileHash &&
      old.managedProfileHash === input.previous.body.managedProfileHash &&
      old.managedProfileGeneration &&
      old.managedProfileGeneration ===
        input.previous.body.managedProfileGeneration &&
      next.managedProfileGeneration &&
      (next.managedProfileGeneration > old.managedProfileGeneration ||
        (next.managedProfileGeneration === old.managedProfileGeneration &&
          next.managedProfileHash === old.managedProfileHash)) &&
      same(next.attachment.selection, selectionFor(r)) &&
      same(next.attachment.selection, saved.intent.selection) &&
      same(next.attachment.authorization, saved.receipt.accepted) &&
      next.attachment.custodyBindingDigest ===
        attachment.custodyBindingDigest &&
      isValidGrantWindowOrder(
        attachment.selection.grant,
        next.attachment.selection.grant,
        {
          previousAdmissionReference: attachment.selection.admissionReference,
          successorAdmissionReference:
            next.attachment.selection.admissionReference,
        },
      ),
    changed,
    409,
  );
  if (
    attachment.selection.grant.expiresAt >
    next.attachment.selection.grant.validFrom
  ) {
    await verifyOwnerEarlySupersessionPermit(
      attachment.selection.grant,
      next.attachment.selection.grant,
      {
        previousAdmissionReference: attachment.selection.admissionReference,
        successorAdmissionReference:
          next.attachment.selection.admissionReference,
      },
    );
  }
  const applied = await inspectAppliedActivation(
    beforeRestart ? input : { ...input, previous: successor },
    record,
    beforeRestart ? old.attachment : next.attachment,
    activationFile,
    controller,
    beforeRestart ? promotion : undefined,
  );
  insist(
    applied.activationDigest === canonicalDigest(beforeRestart ? old : next) &&
      applied.privatePracticeActivationDigest ===
        proposal.privatePracticeActivationDigest &&
      same(await read(), promotion) &&
      same(await journal.renewal(), saved),
    changed,
    409,
  );
  await input.lease.assertHeld();
  return { ...applied, activationDigest: proposal.previousActivationDigest };
}
