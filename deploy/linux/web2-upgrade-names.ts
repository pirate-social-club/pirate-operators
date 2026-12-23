/** The ENS name that an upgrade adds to a site without one. */
import { mergePreservedMirrors } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { CommunityError, exact, insist, object } from "../../packages/community/common.ts";
import type { TrustAnchor } from "./installed-records.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";

/** The name and the new list of mirrors. The switch only writes the path of the
 * admission, so this refuses, before anyone signs, whatever the new version
 * could not use later. */
export async function readUpgradeEnsPage(input: {
  admission: { file: string; sha256: string };
  trust: TrustAnchor;
  installationId: string;
  canonicalOrigin: string;
  communityId: string;
  sourceHead: string;
  listed: readonly string[];
}): Promise<{ ens: string; mirrors: string[] }> {
  const { admission, trust, installationId, canonicalOrigin } = input, code = "web2_prepare_ens_admission_invalid";
  exact(object(admission), ["file", "sha256"]);
  insist(typeof admission.file === "string" && admission.file.startsWith("/") && /^[a-f0-9]{64}$/.test(admission.sha256), code, 400);
  let signed: Awaited<ReturnType<typeof readSignedWeb2EnsMirrorAdmission>>;
  try {
    signed = await readSignedWeb2EnsMirrorAdmission({
      admissionFile: admission.file, optional: false, expectedSha256: admission.sha256, trust, installationId, canonicalOrigin });
    await readAdmittedCar(signed!);
  } catch {
    throw new CommunityError(code, 409);
  }
  const { receipt, ensConfig: { ens } } = signed!;
  insist(ens && receipt.sourceCommit === input.sourceHead &&
    receipt.expectedCommunityId.toLowerCase() === input.communityId.toLowerCase(), code, 409);
  return { ens, mirrors: mergePreservedMirrors([input.listed], receipt.rootCid) };
}
