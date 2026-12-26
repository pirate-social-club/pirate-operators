/** Existing ENS publication and the name an upgrade can add to a site without one. */
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { savedEnsMirror } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { mergePreservedMirrors } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { CommunityError, exact, insist, object } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { readPrivateJSON, type TrustAnchor } from "./installed-records.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";

/** Only a first observation pins the entire installed policy. Changing even
 * its generation would prevent the owner from confirming the same page again.
 * Read without opening setup, which would create a journal on a fresh site. */
export async function requireSettledFirstEnsPublish(wizardDirectory: string) {
  const folder = join(wizardDirectory, "ens-mirror");
  const path = join(folder, "web2-ens-mirror-original.json");
  const invalid = "web2_upgrade_ens_journal_invalid";
  let state: ReturnType<typeof savedEnsMirror>;
  try {
    await privateDirectory(wizardDirectory);
    // Only a missing entry is optional. A dangling link or a failed read
    // after observing the entry is not evidence of a fresh site.
    const entry = (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!await entry(folder)) return;
    await privateDirectory(folder);
    const info = await entry(path);
    if (!info) return;
    insist(info.isFile() && info.nlink === 1, invalid, 409);
    state = savedEnsMirror(await readPrivateJSON(path, 65_536));
  } catch {
    throw new CommunityError(invalid, 409);
  }
  insist(!state.pendingWrite?.first, "web2_upgrade_ens_first_publish_pending", 409);
}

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
