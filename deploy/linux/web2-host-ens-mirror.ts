/** The optional ENS mirror of a first installation. The operator's public
 * services file lists the archives that the site names as mirrors. The choices
 * name the host-signed admission file. Both are checked before the host signs
 * its policy. Nothing here reads a storage token, publishes or uses a chain. */
import { canonicalBareCid } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { insist } from "../../packages/community/common.ts";
import type { TrustAnchor } from "./installed-records.ts";
import { readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";

/** What the reviewer compares, above all the IPNS key this host may publish to. */
export interface HostEnsMirror {
  mirrors: string[]; admissionFile?: string; admissionSha256?: string; rootCid?: string; keyLabel?: string; expectedIpns?: string; allowCreate?: boolean;
}

/** The same closed list that the site and later upgrades accept. */
export function hostMirrors(value: unknown): string[] {
  const code = "host_setup_mirrors_invalid";
  insist(Array.isArray(value) && value.length > 0 && value.length <= 16 && new Set(value).size === value.length, code);
  return value.map(cid => canonicalBareCid(cid, code));
}

export async function hostEnsMirror(input: {
  mirrors?: string[]; admissionFile?: string; admissionSha256?: string; trust: TrustAnchor; installationId: string; origin: string; communityId: string;
}): Promise<HostEnsMirror | undefined> {
  const { mirrors, admissionFile, admissionSha256 } = input;
  // Setup measured the bytes. The signed policy and the reviewer name them.
  insist((admissionFile === undefined) === (admissionSha256 === undefined) &&
    (admissionSha256 === undefined || /^[a-f0-9]{64}$/.test(admissionSha256)), "host_setup_ens_mirror_admission_digest_required");
  if (admissionFile === undefined) return mirrors && { mirrors };
  const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: true, expectedSha256: admissionSha256, trust: input.trust,
    installationId: input.installationId, canonicalOrigin: input.origin });
  insist(admission, "host_setup_ens_mirror_admission_missing");
  const { receipt, ensConfig } = admission;
  insist(receipt.expectedCommunityId.toLowerCase() === input.communityId.toLowerCase(), "host_setup_ens_mirror_community_mismatch");
  // Daily renewal requires the site to name this archive. A list without it
  // would let the key expire until an upgrade adds it.
  insist(mirrors !== undefined && mirrors.includes(receipt.rootCid), "host_setup_ens_mirror_root_not_listed");
  const { keyLabel, expectedIpns, allowCreate } = ensConfig;
  return { mirrors, admissionFile, admissionSha256, rootCid: receipt.rootCid, keyLabel, ...(expectedIpns ? { expectedIpns } : {}), allowCreate };
}
