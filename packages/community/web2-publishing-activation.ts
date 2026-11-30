import { canonical, exact, hashJson, insist, object } from "./common.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../community-setup/linux-web2-profile.ts";
import { publishingAttachment } from "../../deploy/linux/web2-publishing-attachment.ts";
import type { Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";

export interface Web2PublishingActivation {
  schema: "pirate.web2-publishing-activation/1";
  installationId: string;
  generation: number;
  planId: string;
  draftDigest: `0x${string}`;
  attachmentDigest: `0x${string}`;
  attachment: Web2PublishingAttachment;
  /** Exact managed service profile hash carried from the installed inputs. */
  managedProfileHash?: `0x${string}`;
  /** Independent of the install plan and signing key generations. */
  managedProfileGeneration?: number;
}

export function web2PublishingActivationBody(
  value: unknown,
  plan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft">,
): Web2PublishingActivation & { attachment: Web2PublishingAttachment } {
  const row = object(structuredClone(value));
  exact(row, [
    "schema",
    "installationId",
    "generation",
    "planId",
    "draftDigest",
    "attachmentDigest",
    "attachment",
    ...(Object.hasOwn(row, "managedProfileHash") ? ["managedProfileHash"] : []),
    ...(Object.hasOwn(row, "managedProfileGeneration") ? ["managedProfileGeneration"] : []),
  ]);
  if (Object.hasOwn(row, "managedProfileHash"))
    insist(typeof row.managedProfileHash === "string" && /^0x[0-9a-f]{64}$/.test(row.managedProfileHash as string),
      "web2_publishing_activation_changed", 403);
  if (Object.hasOwn(row, "managedProfileGeneration"))
    insist(row.managedProfileHash && typeof row.managedProfileGeneration === "number" &&
      Number.isSafeInteger(row.managedProfileGeneration) && row.managedProfileGeneration > 0,
      "web2_publishing_activation_changed", 403);
  const draft = linuxWeb2DraftFrom(plan.draft),
    attachment = publishingAttachment(row.attachment as Web2PublishingAttachment);
  insist(
    row.schema === "pirate.web2-publishing-activation/1" &&
      row.installationId === plan.installationId &&
      row.generation === plan.generation &&
      row.planId === plan.planId &&
      row.draftDigest === hashJson(draft) &&
      row.attachmentDigest === attachment.digest &&
      attachment.selection.scope.hostInstallationId === plan.installationId &&
      attachment.selection.scope.installationId === draft.configuration.installationId &&
      attachment.selection.scope.enrollmentId === draft.enrollment.enrollmentId &&
      attachment.selection.scope.communityId === draft.enrollment.communityId &&
      attachment.selection.scope.origin === draft.origin &&
      attachment.selection.scope.controller === draft.configuration.controller &&
      attachment.selection.scope.publisher === draft.configuration.publisher &&
      attachment.selection.scope.postsContract === draft.configuration.postsContract &&
      attachment.selection.scope.deploymentDigest === hashJson(draft.deployment),
    "web2_publishing_activation_changed",
    403,
  );
  return row as unknown as Web2PublishingActivation;
}

export function web2PublishingActivationBodyFor(input: {
  plan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft">;
  attachment: Web2PublishingAttachment;
  managedProfileHash?: `0x${string}`;
  managedProfileGeneration?: number;
}): Web2PublishingActivation {
  const draft: LinuxWeb2Draft = linuxWeb2DraftFrom(input.plan.draft),
    attachment = publishingAttachment(input.attachment);
  return {
    schema: "pirate.web2-publishing-activation/1",
    installationId: input.plan.installationId,
    generation: input.plan.generation,
    planId: input.plan.planId,
    draftDigest: hashJson(draft),
    attachmentDigest: attachment.digest,
    attachment,
    ...(input.managedProfileHash ? { managedProfileHash: input.managedProfileHash } : {}),
    ...(input.managedProfileGeneration === undefined ? {} : { managedProfileGeneration: input.managedProfileGeneration }),
  };
}

export function sameWeb2PublishingActivationBody(
  left: Web2PublishingActivation,
  right: Web2PublishingActivation,
) {
  return canonical(left) === canonical(right);
}
