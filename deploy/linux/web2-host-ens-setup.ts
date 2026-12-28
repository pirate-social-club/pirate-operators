/** Makes the ENS admission of a first installation, before the host signs its
 * policy. It reads the name once, packs the release's own page for this
 * community and signs both with the host key. It never contacts Filebase,
 * creates no IPNS key and publishes nothing: the owner does that later. */
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseMemberInstall, type Web2EnsMirrorConfig } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { canonical, insist, object } from "../../packages/community/common.ts";
import { hash, privateDirectory, syncDirectory } from "./backend-state.ts";
import { requireRedirectName } from "./shared-ingress.ts";
import { requirePhoneKey } from "./phone-address.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { issueWeb2EnsMirrorAdmission } from "./web2-ens-mirror-admission-issuer.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { hostEnsName, type HostEnsName, type HostEnsNameRequest } from "./web2-host-ens-name.ts";
import { readWeb2HostIssuerPublic } from "./web2-host-issuer.ts";

export interface HostEnsRequest extends HostEnsNameRequest {
  hostname: string;
  communityId: string;
  /** Both fields are absent for ordinary listener installs. */
  hostnameMode?: "hns-primary";
  member?: SignedRecord<unknown>;
  /** A member retry may only read this admission, never replace it. */
  existingAdmission?: string;
  /** The installed release and its reviewed file list. */
  release: string;
  bootstrap: string;
  issuerDir: string;
  /** A private folder. Each different request gets its own folder inside. */
  directory: string;
}

export type HostEnsSetup =
  | Exclude<HostEnsName, { state: "ready" }>
  | { state: "pointer_changed" }
  | { state: "ready"; ensName: string; content: "none" | "ipns" | "other"; admissionFile: string; rootCid: string };

/** The admission signs the absolute archive path. A return must explain the
 * folder change from exactly the same inputs as the original setup. For a
 * member this commits the observation even before setup saves its journal.
 * An explicit key alone cannot distinguish an empty name from a visible key. */
export function hostEnsFolder(config: Web2EnsMirrorConfig, origin: string, communityId: string,
  bootstrap: Web2BootstrapRelease, member?: { selection: ReturnType<typeof parseMemberInstall>;
    content: Extract<HostEnsName, { state: "ready" }>["content"] }) {
  const kind = member ? "member" : "listener";
  return hash(canonical({ config: { ...config }, origin, communityId,
    inventorySha256: bootstrap.files[kind + "/inventory.json"],
    packerSha256: bootstrap.files[kind + "/pack-" + kind + ".mjs"],
    sourceHead: bootstrap.sourceHead, ...(member && { member }) })).slice(0, 16);
}

const contents = ["none", "ipns", "other"] as const;
/** Recognize setup's own folder. For a member it also covers what the name
 * showed at that time, which the admission itself does not say. */
export function isHostEnsFolder(folder: string, config: Web2EnsMirrorConfig, origin: string, communityId: string,
  bootstrap: Web2BootstrapRelease, selection?: ReturnType<typeof parseMemberInstall>) {
  return selection
    ? contents.some(content => folder === hostEnsFolder(config, origin, communityId, bootstrap, { selection, content }))
    : folder === hostEnsFolder(config, origin, communityId, bootstrap);
}

/** The only page that may follow an approved one. The name, the community, the
 * phone key and the origins stay. An upgrade changes the release. A return also
 * moves the page to its new server, under the next revision. */
export function nextMember(previous: ReturnType<typeof parseMemberInstall>,
  release: Pick<ReturnType<typeof parseMemberInstall>, "sourceCommit" | "version" | "inventorySha256" | "packerSha256">,
  returnedIpv4?: string) {
  const { sourceCommit, version, inventorySha256, packerSha256 } = release, { phone } = previous;
  return parseMemberInstall({ ...previous, sourceCommit, version, inventorySha256, packerSha256,
    ...(returnedIpv4 !== undefined && { phone: { ...phone, ipv4: returnedIpv4, revision: phone.revision + 1 } }) });
}

/** A host-supplied signed selection. Only its public digest enters the setup journal. */
export async function readSetupMember(directory: string, state: string, ipv4: string, trust: TrustAnchor, expected?: string) {
  const signed = await readPrivateJSON<SignedRecord<unknown>>(join(directory, "member.json")).catch(error => {
    throw Error(error.code === "ENOENT" ? "host_setup_ens_member_required" : "host_setup_ens_member_invalid");
  });
  let member: ReturnType<typeof parseMemberInstall>;
  try { member = parseMemberInstall(verifyRecord(signed, trust)); }
  catch { throw Error("host_setup_ens_member_invalid"); }
  const digest = canonicalDigest(member);
  insist(member.phone.ipv4 === ipv4 && (expected === undefined || expected === digest), "host_setup_ens_member_changed");
  await requirePhoneKey(join(state, "ingress-data"), member.phone.publicKey);
  return { signed, digest };
}

export async function checkHostEnsRelease(request: Pick<HostEnsRequest, "bootstrap" | "release">, kind: "member" | "listener") {
  const bootstrap = await readPrivateJSON<Web2BootstrapRelease>(request.bootstrap, 16 * 1024 ** 2);
  const inventoryPath = kind + "/inventory.json", packerPath = kind + "/pack-" + kind + ".mjs";
  const inventorySha256 = bootstrap.files[inventoryPath], packerSha256 = bootstrap.files[packerPath];
  insist(inventorySha256 && packerSha256, "host_setup_ens_page_not_in_release");
  insist(bootstrap.root === request.release, "host_setup_ens_page_changed");
  const bundle = join(request.release, kind), packer = join(request.release, packerPath);
  async function checkRelease() {
    const inventory = join(request.release, inventoryPath);
    insist((await lstat(bundle)).isDirectory() && (await lstat(packer)).isFile() &&
      (await lstat(inventory)).isFile(), "host_setup_ens_page_changed");
    const bytes = await readFile(inventory);
    insist(hash(bytes) === inventorySha256 && hash(await readFile(packer)) === packerSha256,
      "host_setup_ens_page_changed");
    const listed = object(JSON.parse(bytes.toString("utf8")));
    const version = listed.version;
    insist(typeof version === "string" && version.length > 0, "host_setup_ens_page_changed");
    if (kind === "member") insist(listed.schema === "pirate.member-bundle/1" && listed.sourceCommit === bootstrap.sourceHead &&
      listed.sourceTreeDirty === false, "host_setup_ens_page_changed");
    return version;
  }
  return { bootstrap, checkRelease, bundle, packer, inventorySha256, packerSha256 };
}

export async function checkHostEnsInputs(request: HostEnsRequest) {
  const { installationId, communityId, issuerDir } = request;
  const origin = "https://" + request.hostname;
  const named = Object.hasOwn(request, "hostnameMode") || Object.hasOwn(request, "member");
  const { bootstrap, checkRelease, bundle, packer, inventorySha256, packerSha256 } =
    await checkHostEnsRelease(request, named ? "member" : "listener");
  const issuer = named ? await readWeb2HostIssuerPublic(issuerDir) : undefined;
  let member: ReturnType<typeof parseMemberInstall> | undefined;
  if (issuer) {
    insist(request.hostnameMode === "hns-primary" && request.member &&
      requireRedirectName(request.hostname) === request.hostname, "host_setup_ens_member_required");
    member = parseMemberInstall(verifyRecord(request.member, issuer.trust));
    insist(member.installationId === installationId && member.canonicalOrigin === origin &&
      member.ens === request.ensName && member.expectedCommunityId === communityId &&
      member.sourceCommit === bootstrap.sourceHead && member.inventorySha256 === inventorySha256 &&
      member.packerSha256 === packerSha256 && member.version === await checkRelease(),
      "host_setup_ens_member_changed");
  }
  return { bootstrap, issuer, member, checkRelease, bundle, packer, inventorySha256 };
}

export async function prepareHostEns(
  request: HostEnsRequest,
  readName: (request: HostEnsNameRequest) => Promise<HostEnsName> = hostEnsName,
): Promise<HostEnsSetup> {
  const { bootstrap, issuer, member, checkRelease, bundle, packer, inventorySha256 } = await checkHostEnsInputs(request);
  const { installationId, communityId, issuerDir } = request;
  const origin = "https://" + request.hostname;
  const name = await readName(request);
  if (name.state !== "ready") return name;
  const { ensName, content, config } = name;
  if (member) insist(member.ens === ensName && ensName === config.ens, "host_setup_ens_member_changed");
  await privateDirectory(request.directory);
  // The name of the folder covers every input, so another choice never reuses it.
  const folderFor = (observed: typeof content) => join(request.directory, hostEnsFolder(config, origin, communityId,
    bootstrap, member && { selection: member, content: observed }));
  const folder = folderFor(content);
  const admissionFile = join(folder, "admission.json"), page = join(folder, "page"), carFile = join(page, "car/site.car");
  if (request.existingAdmission !== undefined && (!member || admissionFile !== request.existingAdmission)) {
    if (member && contents.some(kind => join(folderFor(kind), "admission.json") === request.existingAdmission))
      return { state: "pointer_changed" };
    throw Error("host_setup_ens_admission_changed");
  }
  const { trust } = issuer ?? await readWeb2HostIssuerPublic(issuerDir);
  const read = async () => {
    const saved = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: true, trust, installationId, canonicalOrigin: origin });
    if (!saved) return undefined;
    insist(canonical(saved.ensConfig as Web2EnsMirrorConfig & Record<string, unknown>) === canonical({ ...config }) &&
      saved.receipt.expectedCommunityId.toLowerCase() === communityId.toLowerCase() &&
      saved.receipt.sourceCommit === bootstrap.sourceHead && saved.carFile === carFile, "host_setup_ens_admission_changed");
    insist(saved.receipt.schema === "pirate.member-offline-check/1"
      ? member && canonical(member) === canonical(saved.receipt.member) : !member, "host_setup_ens_admission_changed");
    await readAdmittedCar(saved);
    return { state: "ready" as const, ensName, content, admissionFile, rootCid: saved.receipt.rootCid };
  };
  const finished = await read();
  if (finished) return finished;
  insist(request.existingAdmission === undefined, "host_setup_ens_admission_changed");

  // The admission is written last, so a folder without it is an interrupted run.
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { mode: 0o700 });
  const version = await checkRelease();
  const options = member ? ["--community-id", communityId, "--service", "https://" + member.phone.ipv4,
    "--generation", String(member.generation), "--revision", String(member.phone.revision),
    "--public-key=" + member.phone.publicKey] : ["--expected-community-id", communityId];
  const { stdout } = await promisify(execFile)(process.execPath, [packer, "--bundle", bundle, "--out-dir", page,
    "--inventory-sha256", inventorySha256, "--version", version, "--source-commit", bootstrap.sourceHead,
    "--canonical-origin", origin, ...options],
  { env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, timeout: 120_000 })
    .catch((cause: unknown) => { throw new Error("host_setup_ens_page_pack_failed", { cause }); });
  const packed = object(JSON.parse(stdout));
  if (member) {
    insist(packed.schema === "pirate.member-pack/1" && packed.communityId === communityId &&
      packed.canonicalOrigin === origin && packed.version === version && packed.sourceCommit === bootstrap.sourceHead &&
      packed.inventorySha256 === inventorySha256 && packed.generation === member.generation &&
      packed.revision === member.phone.revision && packed.publicKey === member.phone.publicKey &&
      packed.service === "https://" + member.phone.ipv4 && packed.withinBudget === true &&
      packed.withinBudgetWithChecker === true &&
      hash(await readFile(join(page, "site/app/release.json"))) === packed.releaseManifestSha256,
      "host_setup_ens_page_pack_failed");
  } else insist(packed.schema === "pirate.listener-pack/1", "host_setup_ens_page_pack_failed");
  const receiptFile = join(folder, "receipt.json");
  // The issuer checks these fields, and that the archive has this digest.
  await writeFile(receiptFile, JSON.stringify({
    ...(member ? { schema: "pirate.member-offline-check/1", member, expectedCommunityId: packed.communityId }
      : { schema: "pirate.listener-offline-check/1", expectedCommunityId: packed.expectedCommunityId }),
    canonicalOrigin: packed.canonicalOrigin, sourceCommit: packed.sourceCommit, rootCid: packed.rootCid,
    carSha256: packed.carSha256, releaseManifestSha256: packed.releaseManifestSha256 }) + "\n", { flag: "wx", mode: 0o600 });
  await chmod(join(page, "car"), 0o700);
  await chmod(carFile, 0o600);
  // Persist the member folder in its parent before the issuer syncs its contents.
  if (member) await syncDirectory(request.directory);
  await issueWeb2EnsMirrorAdmission({ issuerDir, installationId, canonicalOrigin: origin, receiptFile, carFile, ensConfig: config,
    ...(member && { member: request.member }), outFile: admissionFile });
  const made = await read();
  insist(made, "host_setup_ens_admission_changed");
  return made;
}
