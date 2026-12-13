// Open the real Wizard with a consumed registration and a running, selectable
// installation. No host or network call is allowed when a renewal holds it.
import assert from "node:assert/strict";
import { createWeb2Setup } from "../../apps/community-wizard/server/web2-setup.ts";
import {
  createWeb2Journal,
  web2Wire,
} from "../../apps/community-wizard/server/web2-journal.ts";
import {
  enrollmentTypedData,
  planDocument,
  parsePlan,
  parsePolicyDocument,
  policyHash,
} from "../../packages/community/hosted-enrollment.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import type { Web2PublishingInputs } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { wizardInputs } from "./web2-wizard-inputs.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";

export async function runningWizardFixture(
  dir: string,
  draft: LinuxWeb2Draft,
  installed: InstalledWeb2ManagedServiceInputs,
  chain: Web2PublishingInputs["chain"],
  clock: () => number,
) {
  const { installationId, registration, publisherPolicy } = installed;
  const policy = parsePolicyDocument(publisherPolicy);
  const store = await createWeb2Journal(dir, policy, installationId, clock);
  const plan = parsePlan(registration.body.registrationOriginal.plan);
  const { controller, publisher, communityId } = draft.configuration;
  const { name, origin, enrollment } = draft;
  const { enrollmentId } = enrollment;
  const expiresAt = clock() + policy.challengeSeconds;
  const schema = "pirate.hosted-enrollment/1";
  const typedData = web2Wire(
    enrollmentTypedData({
      schema,
      id: enrollmentId,
      expiresAt,
      plan,
      inviteId: null,
      allowanceId: null,
      policyHash: policyHash(policy),
      noticeSha256: policy.noticeSha256,
    }),
  );
  const prepared = checkedHostedPreparation(
    { schema, enrollmentId, expiresAt, typedData },
    plan,
    policy,
    clock(),
  );
  const planId = "web2-" + enrollmentId.slice(2),
    planDigest = "1".repeat(64);
  const binding = {
    generation: 1,
    planId,
    durableScope: "2".repeat(64),
    releaseArtifactDigest: communityId,
    releaseSourceDigest: enrollmentId,
    targetDigest: "3".repeat(64),
    hostFingerprint: "offline",
  };
  const controllerSignature = "0x01" as const;
  const identity = { planId, planDigest, installationId };
  const summary = {
    name,
    origin,
    communityId,
    controller,
    publisher,
    registrationTransaction:
      registration.body.registrationOriginal.transactionHash,
    verifiedListing: false as const,
    namesEnabled: false as const,
    learningEnabled: false as const,
    danceEnabled: false as const,
  };
  const original = {
    ...store.journal,
    phase: "running" as const,
    request: { name, origin, controller, publisher },
    plan: planDocument(plan),
    deployment: draft.deployment,
    prepared,
    controllerSignature,
    enrollment,
    installPlan: { ...identity, binding, summary },
    installationCommitment: {
      schema: "pirate.web2-installation-plan-commitment/1",
      enrollmentId,
      communityId,
      installationId: draft.configuration.installationId,
      ...binding,
      controllerSignature,
    },
    observation: { ...identity, state: "running" as const },
  };
  Object.assign(store.journal, original);
  await store.save({ ...original, installDraft: store.enrollmentDraft() });
  const unexpected = async (): Promise<never> =>
    assert.fail("unexpected provider call");
  const inputs = await wizardInputs();
  const open = (
    ports: Pick<
      Parameters<typeof createWeb2Setup>[1],
      "speechCredential" | "publisherProof" | "publishing"
    > = {},
  ) =>
    createWeb2Setup(dir, {
      ...inputs,
      policy,
      notice: "offline",
      clock,
      hostInstallationId: installationId,
      publishing: {
        chain,
        grants: {
          prepare: unexpected,
          attach: unexpected,
          reconcile: unexpected,
        },
      },
      ...ports,
      installation: {
        prepare: unexpected,
        apply: unexpected,
        status: unexpected,
        checkReselection: unexpected,
        async close() {},
      },
    });
  return { open, planId, planDigest, enrolled: store.enrollmentDraft() };
}

export async function reselectionFixture(
  ...args: Parameters<typeof runningWizardFixture>
) {
  const { open, planId, planDigest } = await runningWizardFixture(...args);
  const stale = await open();
  assert.equal(stale.snapshot().installationReselectionAvailable, true);
  const refused = async (wizard: typeof stale) => {
    await assert.rejects(
      wizard.send("installation-reselect", {
        revision: wizard.snapshot().revision,
        planId,
        planDigest,
      }),
      { code: "web2_reselection_unavailable", status: 409 },
    );
    assert.equal(wizard.snapshot().installationReselectionAvailable, false);
    assert.equal(wizard.snapshot().installPlan?.planDigest, planDigest);
  };
  return async () => {
    const reopened = await open();
    assert.equal(reopened.snapshot().installationReselectionAvailable, false);
    await refused(reopened);
    await refused(stale);
  };
}
