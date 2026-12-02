import { canonical, insist } from "../../../packages/community/common.ts";
import { parseInstallationPlanCommitment, unsignedInstallationPlanCommitment } from "../../../packages/community/web2-installation-commitment.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Installation } from "../../../packages/community-setup/linux-web2-profile.ts";
import type { Journal, createWeb2Journal } from "./web2-journal.ts";

export function canReselectInstallation(journal: Journal) {
  const operations = journal.enrollment?.operations;
  const settled = journal.pending === null && ["running", "registered", "funded"].includes(journal.phase);
  const interruptedStatus = journal.pending === "reconcile" && journal.phase === "unknown";
  return Boolean((settled || interruptedStatus) && journal.installPlan && journal.installDraft &&
    journal.installationCommitment && journal.controllerSignature && journal.observation?.state === "running" &&
    operations?.every(op => op.state === "consumed" || op.state === "reverted") &&
    operations.some(op => op.kind === "registration" && op.state === "consumed" && op.transactionHash && op.receipt));
}

export async function reselectRegisteredPlan(
  store: Awaited<ReturnType<typeof createWeb2Journal>>,
  checkHost: NonNullable<LinuxWeb2Installation["checkReselection"]>,
  body: Record<string, unknown>,
): Promise<Journal> {
  const {journal} = store;
  const prior = journal.installPlan, original = journal.installDraft;
  insist(prior && original && journal.observation && journal.prepared && journal.plan &&
    prior.planId === body.planId && prior.planDigest === body.planDigest, "web2_reselection_unavailable", 409);

  const draft = store.enrollmentDraft();
  const registration = draft.enrollment.operations.find(op => op.kind === "registration");
  insist(registration?.state === "consumed" && registration.transactionHash, "registration_not_confirmed", 409);
  // Installation can precede registration. Only the operations may have advanced.
  const withStatus = linuxWeb2DraftFrom({
    ...original, enrollment: { ...original.enrollment, operations: draft.enrollment.operations },
  });
  insist(canonical(withStatus) === canonical(draft) &&
    original.enrollment.operations.every(op => draft.enrollment.operations.some(current => canonical(current) === canonical(op))),
    "web2_original_changed", 409);
  store.checkInstallationPlan(prior, original);
  store.checkObservation(journal.observation, prior);
  const commitment = parseInstallationPlanCommitment(journal.installationCommitment);
  const {schema, controllerSignature, ...signedBinding} = commitment;
  const expected = unsignedInstallationPlanCommitment({
    enrollmentId: journal.prepared.enrollmentId, communityId: journal.plan.profile.communityId,
    installationId: journal.plan.profile.installationId, ...prior.binding,
  });
  insist(canonical(signedBinding) === canonical(expected), "web2_original_changed", 409);

  const successor = await checkHost(draft, structuredClone(prior), commitment);
  const installationReselection = {
    ...successor, previousPlanDigest: prior.planDigest, previousGeneration: prior.binding.generation,
    registrationTransaction: registration.transactionHash,
  };
  store.checkReselection(installationReselection);
  insist(successor.binding.durableScope === prior.binding.durableScope &&
    successor.binding.hostFingerprint === prior.binding.hostFingerprint, "web2_installation_context_changed", 409);
  return {
    ...structuredClone(journal),
    revision: journal.revision + 1,
    phase: draft.enrollment.operations.length > 1 && draft.enrollment.operations.every(op => op.state === "consumed")
      ? "funded" : "registered",
    pending: null,
    installDraft: null,
    installPlan: null,
    installationCommitment: null,
    observation: null,
    installationReselection,
  };
}
