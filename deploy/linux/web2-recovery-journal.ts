import { join } from "node:path";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { canonical, insist, object } from "../../packages/community/common.ts";
import type { LinuxWeb2Draft, LinuxWeb2Reselection } from "../../packages/community-setup/linux-web2-profile.ts";
import { readPrivateJSON, readPrivateText } from "./installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export function requiresWeb2RecoveryOriginal(
  policy: Pick<Web2RuntimeBindingPolicy, "retiredBindingPolicyFile" | "retiredBindingPolicyDigest">,
) {
  return policy.retiredBindingPolicyFile !== undefined || policy.retiredBindingPolicyDigest !== undefined;
}

/** The genuine Wizard validates its full journal against its hosted policy
 * before the service calls this. Recovery additionally requires the durable
 * consumed original, including the marker, even before selecting a successor. */
export async function readConsumedWeb2Original(directory: string) {
  const journal = await readPrivateJSON<Journal>(join(directory, "web2-wizard-original.json"));
  const marker = await readPrivateText(join(directory, "web2-wizard-initialized.json"), 4096);
  insist(journal?.schema === "pirate.web2-wizard-original/1" &&
    marker === JSON.stringify({ schema: "pirate.web2-wizard-initialized/1", policyHash: journal.policyHash }) + "\n" &&
    journal.controllerSignature && journal.prepared && journal.plan && journal.enrollment &&
    journal.prepared.enrollmentId === journal.enrollment.enrollmentId, "web2_recovery_original_required", 409);
  const registration = journal.enrollment.operations.find(op => op.kind === "registration");
  insist(registration?.state === "consumed" && registration.transactionHash && registration.receipt &&
    object(registration.receipt).transactionHash === registration.transactionHash, "registration_not_confirmed", 409);
  return journal;
}

/** Prepare persists its draft and previously admitted selection before calling
 * the host. Re-read both before allowing bind to create or restore host records. */
export async function checkSavedWeb2RecoverySelection(
  directory: string, draft: LinuxWeb2Draft, selection: LinuxWeb2Reselection | undefined,
) {
  insist(selection, "web2_installation_reselection_required", 409);
  const journal = await readConsumedWeb2Original(directory);
  insist(journal.installationReselection && journal.installDraft &&
    canonical(journal.installationReselection) === canonical(selection) &&
    canonical(journal.installDraft) === canonical(draft), "web2_installation_context_changed", 409);
}
