/** Local preparation only. Neither a name nor a services file grants phone access. */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseMemberInstall } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { bytes32, insist } from "../../packages/community/common.ts";
import { privateDirectory, writePrivateFileOnce } from "./backend-state.ts";
import { canonicalDigest } from "./installed-records.ts";
import { createPhoneKey, installedPhonePublicKey, requirePhoneKey } from "./phone-address.ts";
import { requireRegistrarPins } from "./primary-admission.ts";
import { requireRedirectName } from "./shared-ingress.ts";
import { signApprovedMember } from "./web2-ens-mirror-admission-issuer.ts";
import type { HostIssuer } from "./web2-host-compose.ts";
import { validateHostEnsConfig, type HostEnsName, type HostEnsNameRequest } from "./web2-host-ens-name.ts";
import { checkHostEnsRelease, nextMember, prepareHostEns, type HostEnsRequest } from "./web2-host-ens-setup.ts";
import { readWeb2HostIssuerPublic } from "./web2-host-issuer.ts";

type Member = ReturnType<typeof parseMemberInstall>;
// The paired page receives JSON. Only parseMemberInstall returns a checked record.
export type MemberProposal = Omit<Member, "phone" | "expectedCommunityId"> & {
  expectedCommunityId: string;
  phone: Omit<Member["phone"], "origins">;
};

export function selectMember(proposal: MemberProposal, origins: unknown) {
  const native = "https://" + proposal.ens;
  insist(Array.isArray(origins) && origins[0] === native &&
    (origins.length === 1 || (origins.length === 2 && origins[1] === native + ".limo")), "host_names_origins_invalid");
  return parseMemberInstall({ ...proposal, phone: { ...proposal.phone, origins } });
}

export async function setupMember(action: "member-proposal" | "issue-member", request: HostEnsRequest,
  selection: { state: string; serverIpv4: string; issuer: HostIssuer; proposal?: string; digest?: string; origins?: unknown }) {
  requireRegistrarPins();
  const { installationId, hostname, communityId, issuerDir, directory } = request;
  insist(request.hostnameMode === "hns-primary" && requireRedirectName(hostname) === hostname &&
    installationId === hostname.replaceAll(".", "-"), "host_setup_ens_member_changed");
  // Setup can release an unused reservation only for definite local refusals here.
  validateHostEnsConfig(request);
  const expectedCommunityId = bytes32(communityId);
  await privateDirectory(directory);
  insist(!(await readdir(directory)).length, "host_setup_ens_member_changed");
  const issuer = await readWeb2HostIssuerPublic(issuerDir);
  insist(issuer.issuerDigest === selection.issuer.issuerDigest && issuer.trust.keyId === selection.issuer.trust.keyId &&
    issuer.trust.spki === selection.issuer.trust.spki, "host_setup_issuer_changed");
  const { bootstrap, checkRelease, inventorySha256, packerSha256 } = await checkHostEnsRelease(request, "member");
  const version = await checkRelease();
  const { state, serverIpv4: ipv4, proposal, digest } = selection;
  const data = join(state, "ingress-data");
  await privateDirectory(state);
  const fresh = action === "member-proposal" && proposal === undefined;
  if (fresh) insist(!(await readdir(state)).includes("phone"), "host_setup_ens_phone_changed");
  const publicKey = fresh ? await createPhoneKey(data) : await installedPhonePublicKey(data);
  const member: MemberProposal = { schema: "pirate.member-install/1", installationId, canonicalOrigin: "https://" + hostname,
    expectedCommunityId, ens: request.ensName, generation: 2, sourceCommit: bootstrap.sourceHead,
    version, inventorySha256, packerSha256, phone: { ipv4, publicKey, revision: 2 } };
  const pin = canonicalDigest(member);
  insist(fresh || proposal === pin, "host_setup_ens_phone_changed");
  if (action === "member-proposal") return { member, pin };
  const approved = selectMember(member, selection.origins);
  insist(digest === canonicalDigest(approved), "host_setup_ens_member_changed");
  const signed = await signApprovedMember(issuerDir, issuer.issuerDigest, approved, digest);
  await writePrivateFileOnce(join(directory, "member.json"), Buffer.from(JSON.stringify(signed) + "\n"));
  return { digest };
}

/** The next page of an installed member. The owner approves an upgrade with the
 * page in it, and a return with the new address. Neither publishes this page. */
export async function prepareNextMember(request: HostEnsRequest,
  input: { previous: unknown; returned?: { state: string; serverIpv4: string } },
  readName?: (request: HostEnsNameRequest) => Promise<HostEnsName>) {
  const { returned } = input, { issuerDir } = request;
  const { bootstrap, checkRelease, inventorySha256, packerSha256 } = await checkHostEnsRelease(request, "member");
  const member = nextMember(parseMemberInstall(input.previous),
    { sourceCommit: bootstrap.sourceHead, version: await checkRelease(), inventorySha256, packerSha256 }, returned?.serverIpv4);
  // A page for another key would leave every phone without an answer.
  if (returned) await requirePhoneKey(join(returned.state, "ingress-data"), member.phone.publicKey);
  const { issuerDigest } = await readWeb2HostIssuerPublic(issuerDir), memberSha256 = canonicalDigest(member);
  const signed = await signApprovedMember(issuerDir, issuerDigest, member, memberSha256);
  const made = await prepareHostEns({ ...request, hostnameMode: "hns-primary", member: signed }, readName);
  return made.state === "ready" ? { ...made, memberSha256 } : made;
}
