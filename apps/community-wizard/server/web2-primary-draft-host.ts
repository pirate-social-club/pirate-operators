import { startPairedOperator, type PairedOperatorInputs } from "../../../deploy/linux/bootstrap-local-target.ts";
import { requireCanonicalTrust } from "../../../deploy/linux/primary-admission.ts";
import { policyPrimary } from "../../../deploy/linux/shared-ingress.ts";
import { CommunityError, insist } from "../../../packages/community/common.ts";
import { installationReference } from "../../../packages/community/installation-reference.ts";
import { checkSavedWeb2Selection, type PrimaryChoice, type PrimaryDraft } from "./web2-journal.ts";
import { createWeb2WizardRuntime } from "./web2-runtime.ts";
import type { Web2Setup, Web2SetupInputs } from "./web2-setup.ts";

type LocalInputs = Pick<PairedOperatorInputs,
  "frontPort" | "innerPort" | "pairingNonceDirectory" | "pairingSecret" | "assertHeld"
> & Required<Pick<Web2SetupInputs,
  "hostInstallationId" | "notice" | "policy" | "controller" | "configuration" | "deployment" |
  "preassignedCommunityKey" | "primaryIngress"
>> & {
  directory: string;
  dist: string;
  publisher: Pick<NonNullable<Web2SetupInputs["publisherProof"]>, "selected">;
  planning: Omit<Extract<NonNullable<Web2SetupInputs["primaryPlanning"]>, { kind: "local" }>, "beginWrite">;
  inspect(draft: PrimaryDraft): Promise<void>;
};

async function refuse(): Promise<never> {
  throw new CommunityError("web2_primary_local_only", 409);
}

// Only the independent reader can retain the current host. It must refuse
// if continuity was lost, and defer any handoff until release. A snapshot
// alone cannot cover the journal's asynchronous rename and sync.
type HostIdentity = (() => Promise<string | undefined>) & {
  retain?(): Promise<() => void | Promise<void>>;
};

// Private, unmounted. The host fixes the requested saved revision before pairing.
// One fresh save is revision 1. Never follow the latest revision after an edit.
export async function requestLocalPrimaryDraft(
  target: { installationId: string; primaryChoice: PrimaryChoice; revision: number; returning?: boolean },
  readPreLeaseInstallationId: HostIdentity,
  readVerifiedInputs: () => Promise<LocalInputs | undefined>,
) {
  const { installationId, revision, returning } = target;
  const primaryChoice = structuredClone(target.primaryChoice);
  insist(returning !== true && primaryChoice.hostnameMode === "hns-primary", "web2_primary_local_only", 409);
  insist(Number.isSafeInteger(revision) && revision > 0, "web2_revision_changed", 409);
  async function checkHost() {
    insist(installationReference(installationId) && installationId.trim() &&
      (await readPreLeaseInstallationId()) === installationId, "web2_host_identity_required", 503);
  }
  await checkHost();
  const local = await readVerifiedInputs();
  insist(local?.planning?.kind === "local" && typeof local.planning.authorizeReadback === "function",
    "web2_primary_review_required", 409);
  insist(local.hostInstallationId === installationId, "web2_host_identity_required", 503);
  const { directory, dist, primaryIngress, planning, frontPort, innerPort, pairingNonceDirectory, pairingSecret } = local;
  let closed = false;
  const assertHeld = async () => {
    await local.assertHeld();
    await checkHost();
    insist(!closed, "web2_primary_review_required", 409);
  };
  await assertHeld();
  await checkSavedWeb2Selection(directory, primaryChoice, installationId);
  const entrance = policyPrimary({ ingress: primaryIngress, origin: "https://" + primaryChoice.hostname });
  insist(entrance?.hnsHostname === primaryChoice.hostname && requireCanonicalTrust(primaryIngress),
    "hns_primary_trust_unavailable", 503);

  const retain = readPreLeaseInstallationId.retain?.bind(readPreLeaseInstallationId);
  insist(retain, "web2_host_identity_required", 503);
  let setup: Web2Setup;
  const paired = await startPairedOperator({
    installationId, frontPort, innerPort, pairingNonceDirectory, pairingSecret, assertHeld, setup: "linux-web2",
    async createRuntime(authorization) {
      const runtime = await createWeb2WizardRuntime({
        directory, dist, authorization, custody: { assertHeld }, serviceHomeMatched: false,
        hostInstallationId: installationId, primaryChoice, primaryIngress,
        policy: local.policy, notice: local.notice, configuration: local.configuration,
        deployment: local.deployment, controller: local.controller, preassignedCommunityKey: local.preassignedCommunityKey,
        publisherProof: {
          async selected() { await assertHeld(); return local.publisher.selected(); },
          signEnrollment: refuse,
        },
        pinConfiguration: refuse, transport: refuse,
        primaryPlanning: {
          kind: "local", readMemberPage: planning.readMemberPage,
          async beginWrite() {
            const release = await retain();
            insist(typeof release === "function", "web2_host_identity_required", 503);
            try {
              // After the body, publisher and page reads, inside directory exclusion.
              await assertHeld();
              return release;
            } catch (error) {
              await release();
              throw error;
            }
          },
          async authorizeReadback() { await assertHeld(); await planning.authorizeReadback(); },
        },
      });
      setup = runtime.setup;
      return runtime;
    },
    async beforeListen() {
      const view = setup.snapshot();
      const expected = view.primaryDraftStage === "saved" ? view.revision : view.revision + 1;
      insist(view.primaryDraftStage && expected === revision, "web2_revision_changed", 409);
    },
  });
  return {
    async readForReview() {
      insist(!closed, "web2_primary_review_required", 409);
      // Only the private inspector sees the choice, while Clear is excluded.
      await setup.withPrimaryDraft(revision, async draft => {
        await assertHeld();
        insist(draft.revision === revision && draft.choice &&
          draft.hostInstallationId === installationId && draft.hostname === primaryChoice.hostname,
          "web2_primary_draft_changed", 409);
        await local.inspect(draft);
      });
    },
    async close() {
      closed = true;
      await paired.close();
    },
  };
}
