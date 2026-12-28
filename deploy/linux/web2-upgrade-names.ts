/** Existing ENS publication and the name an upgrade can add to a site without one. */
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { savedEnsMirror } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { MAX_MIRRORS, mergePreservedMirrors, receiptMember } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { CommunityError, exact, insist, object } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { isHostEnsFolder, nextMember } from "./web2-host-ens-setup.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { extractConfiguredMirrors } from "./web2-state-preserving-upgrade.ts";
import { canonicalDigest, readPrivateJSON, type TrustAnchor } from "./installed-records.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

/** Leave the reservation untouched. Only an explicit Publish can verify its
 * pin against the installed page, even when a legacy pin can no longer match. */
export async function requireFirstEnsPublishContinuity(wizardDirectory: string,
  prior: Web2RuntimeBindingPolicy, next: Web2RuntimeBindingPolicy) {
  const state = await readEnsState(wizardDirectory);
  if (state?.pendingWrite?.first) {
    insist(prior.installationId === next.installationId && prior.origin === next.origin &&
      prior.ensMirrorAdmissionSha256 === next.ensMirrorAdmissionSha256 &&
      isDeepStrictEqual(prior.publisherCustody, next.publisherCustody),
      "web2_upgrade_ens_first_publish_pending", 409);
  }
}

async function readEnsState(wizardDirectory: string) {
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
  return state;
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
  ingress: Web2RuntimeBindingPolicy["ingress"];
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
  // Adding a mirror cannot add approved phone origins to an installed primary.
  insist(input.ingress.tls.kind !== "hns-primary" && !input.ingress.phone &&
    receipt.schema === "pirate.listener-offline-check/1", memberApprovalRequired, 409);
  return { ens, mirrors: mergePreservedMirrors([input.listed], receipt.rootCid) };
}

const changed = "web2_upgrade_ens_page_changed";
const memberApprovalRequired = "web2_upgrade_ens_member_approval_required";

export interface EnsPageRequest {
  action: "replace" | "previous";
  file: string;
  sha256: string;
}

interface Page {
  file: string;
  sha256: string;
  rootCid: string;
  carSha256: string;
  sourceCommit: string;
  releaseManifestSha256: string;
}

/** The controller signs this inside the target. Ordinary site upgrades carry
 * it unchanged, so the running service can still verify the previous page. */
export interface EnsPageChange {
  action: EnsPageRequest["action"];
  generation: number;
  priorPolicyDigest: string;
  communityId: string;
  ens: string;
  ipns: string;
  publicationPin: string;
  keepPublished?: true;
  from: Page;
  to: Page;
}

interface InstalledPage {
  trust: TrustAnchor;
  prior: Web2RuntimeBindingPolicy;
  wizardDirectory: string;
  admissionFile: unknown;
}

async function readPage(input: InstalledPage, file: unknown, sha256: unknown) {
  insist(typeof file === "string" && file.startsWith("/") && file.length <= 1024 &&
    typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), changed, 409);
  const { trust, prior } = input;
  const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile: file, expectedSha256: sha256,
    trust, installationId: prior.installationId, canonicalOrigin: prior.origin, optional: false })
    .catch(() => { throw new CommunityError(changed, 409); });
  insist(admission && admission.ensConfig.ens, changed, 409);
  await readAdmittedCar(admission).catch(() => { throw new CommunityError(changed, 409); });
  const { rootCid, carSha256, sourceCommit, releaseManifestSha256 } = admission.receipt;
  const page = { file, sha256, rootCid, carSha256, sourceCommit, releaseManifestSha256 };
  return { admission, page };
}

/** The journal can identify a publication only under its original signed pin.
 * The Wizard separately checks the live key and target before every switch. */
async function publishedPage(input: InstalledPage, allowWaiting: boolean) {
  const { prior, trust, wizardDirectory, admissionFile } = input;
  const { installationId, origin, publisherCustody, ensMirrorAdmissionSha256 } = prior;
  const state = await readEnsState(wizardDirectory);
  insist(state?.published && state.publicationPin && !state.targetConflict && !state.transition?.pending &&
    (!state.pendingWrite || state.pendingWrite.refreshed) && publisherCustody, changed, 409);
  const { published, publicationPin } = state;
  const { ipns } = published;
  const { admission, page } = await readPage(input, admissionFile, ensMirrorAdmissionSha256);
  const { ens, keyLabel, expectedIpns, allowCreate, rpcUrl } = admission.ensConfig;
  const identity = canonicalDigest({ trust, installationId, origin, publisherCustody });
  const communityId = admission.receipt.expectedCommunityId;
  // A reviewed choice may still be waiting for Publish. In that case only
  // its exact signed source can be selected, under the original journal pin.
  const waiting = published.rootCid !== page.rootCid;
  let live = page;
  if (waiting) {
    const last = prior.target.ensPageChange;
    insist(allowWaiting && last && last.publicationPin === publicationPin && last.ipns === ipns &&
      last.ens === ens && last.communityId === communityId && isDeepStrictEqual(last.to, page), changed, 409);
    live = last.from;
  }
  const listed = extractConfiguredMirrors(prior.graph);
  insist(ens && state.ens === ens && state.canonicalOrigin === origin && state.communityId === communityId &&
    publicationPin === canonicalDigest({ identity, ensMirrorAdmissionSha256: live.sha256, ipns }) &&
    published.rootCid === live.rootCid && published.carSha256 === live.carSha256 && published.sourceCommit === live.sourceCommit &&
    (expectedIpns === ipns || (!expectedIpns && allowCreate && state.createdIpns === ipns)) &&
    listed.includes(page.rootCid) && listed.includes(live.rootCid), changed, 409);
  // The signed entrance answers for exactly the phone page that is installed.
  const member = receiptMember(admission.receipt);
  insist(isDeepStrictEqual(member?.phone, prior.ingress.phone), memberApprovalRequired, 409);
  return { page, publicationPin, communityId, ens, keyLabel, ipns, rpcUrl, waiting, member, created: state.createdIpns === ipns };
}

export async function ensPageChoice(input: InstalledPage) {
  const { ens, keyLabel, ipns, rpcUrl, waiting, member } = await publishedPage(input, true);
  const previous = input.prior.target.ensPageChange?.from;
  return { waiting, ...(member && { member }), ensName: ens, ensKey: { label: keyLabel, ipns }, ensRpcUrl: rpcUrl,
    full: extractConfiguredMirrors(input.prior.graph).length >= MAX_MIRRORS,
    ...(previous && { previous: { file: previous.file, sha256: previous.sha256 } }) };
}

export async function reviewEnsPageChange(input: InstalledPage, request: EnsPageRequest,
  release: Web2BootstrapRelease, expectedCommunity: string) {
  exact(object(request), ["action", "file", "sha256"]);
  const { action, file, sha256 } = request, { prior } = input;
  const { page: from, publicationPin, communityId, ens, ipns, keyLabel, rpcUrl, created, waiting, member } =
    await publishedPage(input, action === "previous");
  const { admission, page: to } = await readPage(input, file, sha256);
  const config = admission.ensConfig, listed = extractConfiguredMirrors(prior.graph), proposed = receiptMember(admission.receipt);
  // Neither kind of page may take the place of the other, nor another phone key or address.
  insist(isDeepStrictEqual(proposed?.phone, member?.phone), memberApprovalRequired, 409);
  insist(communityId.toLowerCase() === expectedCommunity.toLowerCase() && admission.receipt.expectedCommunityId === communityId &&
    config.ens === ens && config.keyLabel === keyLabel && config.rpcUrl === rpcUrl &&
    from.file !== to.file && from.sha256 !== to.sha256 && from.rootCid !== to.rootCid &&
    from.sourceCommit !== to.sourceCommit && from.carSha256 !== to.carSha256 &&
    from.releaseManifestSha256 !== to.releaseManifestSha256, changed, 409);
  if (action === "previous") {
    const last = prior.target.ensPageChange;
    insist(last && last.ipns === ipns && isDeepStrictEqual(last.from, to) && isDeepStrictEqual(last.to, from) &&
      listed.includes(to.rootCid) && (config.expectedIpns === ipns || (created && config.allowCreate && !config.expectedIpns)),
      changed, 409);
  } else {
    const kind = member ? "member" : "listener";
    const inventorySha256 = release.files[kind + "/inventory.json"], packerSha256 = release.files[`${kind}/pack-${kind}.mjs`];
    insist(action === "replace" && config.expectedIpns === ipns && !config.allowCreate &&
      !listed.includes(to.rootCid) && to.sourceCommit === release.sourceHead &&
      inventorySha256 && packerSha256, changed, 409);
    insist(listed.length < MAX_MIRRORS, "web2_upgrade_ens_mirrors_full", 409);
    // Direct proposals and promotion also use this path, so compare the whole record.
    if (member && proposed) insist(isDeepStrictEqual(proposed, nextMember(member,
      { sourceCommit: release.sourceHead, version: proposed.version, inventorySha256, packerSha256 })), changed, 409);
    const folder = dirname(file);
    insist(file === join(folder, "admission.json") && admission.carFile === join(folder, "page/car/site.car") &&
      isHostEnsFolder(basename(folder), config, prior.origin, expectedCommunity, release, proposed), changed, 409);
  }
  const change: EnsPageChange = { action, generation: prior.generation + 1, priorPolicyDigest: canonicalDigest(prior),
    communityId, ens, ipns, publicationPin, ...(waiting && { keepPublished: true }), from, to };
  return { change, mirrors: mergePreservedMirrors([listed], to.rootCid) };
}

/** Repeat under the service lease. An intervening renewal may advance the
 * timestamp, but it cannot change the publication or leave a write in flight. */
export async function checkEnsPagePromotion(input: InstalledPage, next: Web2RuntimeBindingPolicy,
  release: Web2BootstrapRelease, file?: string) {
  const { prior } = input;
  const change = next.target.ensPageChange;
  if (prior.ensMirrorAdmissionSha256 === next.ensMirrorAdmissionSha256) {
    insist(isDeepStrictEqual(change, prior.target.ensPageChange), changed, 409);
    return;
  }
  insist(change && file && next.ensMirrorAdmissionSha256 && next.generation === prior.generation + 1 &&
    isDeepStrictEqual(prior.publisherCustody, next.publisherCustody), changed, 409);
  const reviewed = await reviewEnsPageChange(input, { action: change.action, file, sha256: next.ensMirrorAdmissionSha256 },
    release, change.communityId);
  insist(isDeepStrictEqual(change, reviewed.change) &&
    isDeepStrictEqual(extractConfiguredMirrors(next.graph), reviewed.mirrors), changed, 409);
}
