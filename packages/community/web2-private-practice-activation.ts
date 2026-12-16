import type { Address, Hex } from "viem";
import { bytes32, canonical, exact, hashJson, insist, object } from "./common.ts";
import { address, ipfsUri } from "./manifest-core.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../community-setup/linux-web2-profile.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "../../deploy/linux/web2-private-practice-release.ts";

export const MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS = 9_007_199_254_740;
// Changing this duration requires a migration rule for prepared installations
// that are still awaiting activation. Otherwise the saved proposal fails with
// web2_activation_sidecar_changed.
export const TEN_YEAR_OWNER_WINDOW_SECONDS = 10 * 365 * 86_400;

export interface Web2PrivatePracticeActivation {
  schema: "pirate.web2-private-practice-activation/1";
  installationId: string;
  generation: number;
  planId: string;
  draftDigest: Hex;
  communityId: Hex;
  configurationRevision: number;
  configurationUri: string;
  configurationSha256: Hex;
  activationTransactionHash: Hex;
  learningRecords: Address;
  danceVerdicts?: Address;
  /** Recorded from DanceVerdictsV2.ownerContext().expiresAtSeconds (10-year window). */
  danceOwnerContextExpiresAtSeconds?: number;
  privatePracticeDigest: Hex;
  privatePractice: Web2PrivatePracticePolicySelection;
}

export function web2PrivatePracticeActivationBody(
  value: unknown,
  plan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft">,
  expectedTemplate?: Web2PrivatePracticePolicySelection,
): Web2PrivatePracticeActivation {
  const row = object(structuredClone(value));
  const hasDanceVerdicts = Object.hasOwn(row, "danceVerdicts");
  const hasDanceExpiry = Object.hasOwn(row, "danceOwnerContextExpiresAtSeconds");
  exact(row, [
    "schema",
    "installationId",
    "generation",
    "planId",
    "draftDigest",
    "communityId",
    "configurationRevision",
    "configurationUri",
    "configurationSha256",
    "activationTransactionHash",
    "learningRecords",
    "privatePracticeDigest",
    "privatePractice",
    ...(hasDanceVerdicts ? ["danceVerdicts"] : []),
    ...(hasDanceExpiry ? ["danceOwnerContextExpiresAtSeconds"] : []),
  ]);
  const draft = linuxWeb2DraftFrom(plan.draft);
  const pp = row.privatePractice as Web2PrivatePracticePolicySelection;
  let revisionBinding: ReturnType<typeof web2PrivatePracticeRevisionBinding>;
  try {
    revisionBinding = web2PrivatePracticeRevisionBinding(pp);
  } catch {
    insist(false, "web2_private_practice_activation_changed", 403);
  }
  const hasDance = Boolean(pp.dance);
  insist(
    hasDanceVerdicts === hasDance && hasDanceExpiry === hasDance,
    "web2_private_practice_activation_changed",
    403,
  );
  if (hasDance) {
    const danceVerdicts = address(row.danceVerdicts);
    insist(
      danceVerdicts === pp.dance!.source.domain.verifier.toLowerCase() &&
        pp.dance!.source.domain.communityId.toLowerCase() ===
          draft.enrollment.communityId.toLowerCase() &&
        typeof row.danceOwnerContextExpiresAtSeconds === "number" &&
        Number.isSafeInteger(row.danceOwnerContextExpiresAtSeconds) &&
        row.danceOwnerContextExpiresAtSeconds > 0 &&
        row.danceOwnerContextExpiresAtSeconds <= MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS,
      "web2_private_practice_activation_changed",
      403,
    );
  }
  if (expectedTemplate !== undefined) {
    insist(
      canonical(pp) === canonical(expectedTemplate),
      "web2_private_practice_activation_changed",
      403,
    );
  }
  const learningRecords = address(row.learningRecords);
  insist(
    row.schema === "pirate.web2-private-practice-activation/1" &&
      row.installationId === plan.installationId &&
      row.generation === plan.generation &&
      row.planId === plan.planId &&
      row.draftDigest === hashJson(draft) &&
      row.communityId === draft.enrollment.communityId &&
      typeof row.configurationRevision === "number" &&
      Number.isSafeInteger(row.configurationRevision) &&
      row.configurationRevision >= 2 &&
      (revisionBinding.configurationRevision === undefined ||
        row.configurationRevision === revisionBinding.configurationRevision) &&
      ipfsUri(row.configurationUri) === row.configurationUri &&
      bytes32(row.configurationSha256) === row.configurationSha256 &&
      bytes32(row.activationTransactionHash) === row.activationTransactionHash &&
      learningRecords === revisionBinding.learningContract.toLowerCase() &&
      row.privatePracticeDigest === hashJson(pp),
    "web2_private_practice_activation_changed",
    403,
  );
  return row as unknown as Web2PrivatePracticeActivation;
}

export function web2PrivatePracticeActivationBodyFor(input: {
  plan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft">;
  configurationRevision: number;
  configurationUri: string;
  configurationSha256: Hex;
  activationTransactionHash: Hex;
  danceOwnerContextExpiresAtSeconds?: number;
  privatePractice: Web2PrivatePracticePolicySelection;
}): Web2PrivatePracticeActivation {
  const draft: LinuxWeb2Draft = linuxWeb2DraftFrom(input.plan.draft);
  const pp = structuredClone(input.privatePractice);
  const revisionBinding = web2PrivatePracticeRevisionBinding(pp);
  const body: Web2PrivatePracticeActivation = {
    schema: "pirate.web2-private-practice-activation/1",
    installationId: input.plan.installationId,
    generation: input.plan.generation,
    planId: input.plan.planId,
    draftDigest: hashJson(draft),
    communityId: draft.enrollment.communityId,
    configurationRevision: input.configurationRevision,
    configurationUri: input.configurationUri,
    configurationSha256: input.configurationSha256.toLowerCase() as Hex,
    activationTransactionHash: input.activationTransactionHash.toLowerCase() as Hex,
    learningRecords: revisionBinding.learningContract.toLowerCase() as Address,
    ...(pp.dance
      ? {
          danceVerdicts: pp.dance.source.domain.verifier.toLowerCase() as Address,
          danceOwnerContextExpiresAtSeconds:
            input.danceOwnerContextExpiresAtSeconds,
        }
      : {}),
    privatePracticeDigest: hashJson(pp),
    privatePractice: pp,
  };
  return web2PrivatePracticeActivationBody(body, input.plan, pp);
}
