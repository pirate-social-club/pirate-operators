/** Makes the ENS admission of a first installation or of an upgrade, before the
 * host signs its policy. It packs the release's own page for this community and
 * signs it with the host key. It never contacts Filebase, creates no IPNS key
 * and publishes nothing: the owner does that later. An upgrade only reads the
 * installed admission, because the server renews that page until then. */
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  canonicalBareIpnsKey, validateEnsMirrorConfig, type Web2EnsMirrorConfig,
} from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { canonical, insist, object } from "../../packages/community/common.ts";
import { hash, privateDirectory } from "./backend-state.ts";
import { readPrivateJSON, type TrustAnchor } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { issueWeb2EnsMirrorAdmission } from "./web2-ens-mirror-admission-issuer.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { hostEnsName, type HostEnsName, type HostEnsNameRequest } from "./web2-host-ens-name.ts";
import { readWeb2HostIssuerPublic } from "./web2-host-issuer.ts";

const INVENTORY = "listener/inventory.json", PACKER = "listener/pack-listener.mjs";

export interface HostEnsRequest extends Omit<HostEnsNameRequest, "ensName"> {
  /** An upgrade can leave the name out, and then the installed one stays. */
  ensName?: string;
  hostname: string;
  /** An upgrade can leave it out, because the installed admission names it. */
  communityId?: string;
  /** The installed release and its reviewed file list. */
  release: string;
  bootstrap: string;
  issuerDir: string;
  /** A private folder. Each different request gets its own folder inside. */
  directory: string;
  /** The signed admission of the site that is upgraded. publishedIpns is the key
   * in the server's own record, which nobody signed. */
  installed?: { admissionFile: string; publishedIpns?: string };
}

export type HostEnsSetup =
  | Exclude<HostEnsName, { state: "ready" }>
  | {
      state: "ready";
      /** Absent if the installed admission left the name to the owner. */
      ensName?: string;
      /** Where the name points. Absent if Ethereum was not asked or did not answer. */
      content?: "none" | "ipns" | "other";
      admissionFile: string;
      rootCid: string;
      /** The server's key, which this admission fixes for the first time. The
       * approver has to see it. ipnsChecked says if the owner's name uses it. */
      newlyFixedIpns?: string;
      ipnsChecked?: boolean;
      /** Only for an upgrade: every page that this host signed for the site. */
      ownPages?: string[];
    };

/** The pages that this host packed for this site. The list of mirrors does not
 * say who added an address, so only a valid signature of the host counts. A
 * record that is missing or damaged leaves its page to the owner. */
export async function ownEnsPages(input: {
  directory: string; trust: TrustAnchor; installationId: string; canonicalOrigin: string;
}): Promise<string[]> {
  const { directory, ...site } = input, pages = new Set<string>();
  for (const name of (await readdir(directory)).sort()) {
    const saved = await readSignedWeb2EnsMirrorAdmission({ ...site, admissionFile: join(directory, name, "admission.json"), optional: true })
      .catch(() => null);
    if (saved) pages.add(saved.receipt.rootCid);
  }
  return [...pages];
}

type Chosen = { config: Web2EnsMirrorConfig; communityId: string } &
  Omit<Extract<HostEnsSetup, { state: "ready" }>, "state" | "admissionFile" | "rootCid" | "ownPages">;

/** The settings of the installed page. The choices cannot move it to another
 * name or key, only to another Ethereum address. */
async function installedChoice(
  request: HostEnsRequest & { installed: NonNullable<HostEnsRequest["installed"]> },
  origin: string,
  readName: (request: HostEnsNameRequest) => Promise<HostEnsName>,
): Promise<Chosen> {
  const { installationId, installed, ensKey } = request;
  const { trust } = await readWeb2HostIssuerPublic(request.issuerDir);
  const saved = await readSignedWeb2EnsMirrorAdmission({ admissionFile: installed.admissionFile, optional: false, trust,
    installationId, canonicalOrigin: origin });
  insist(saved, "host_setup_ens_admission_changed");
  const before = saved.ensConfig, communityId = saved.receipt.expectedCommunityId;
  insist(request.communityId === undefined || request.communityId.toLowerCase() === communityId.toLowerCase(),
    "host_setup_ens_admission_changed");
  insist(request.ensName === undefined || request.ensName === before.ens, "host_setup_ens_name_installed");
  const recorded = installed.publishedIpns;
  if (recorded !== undefined)
    insist(canonicalBareIpnsKey(recorded, "host_setup_ens_key_invalid") === recorded, "host_setup_ens_key_invalid");
  const ipns = before.expectedIpns ?? recorded;
  insist(recorded === undefined || recorded === ipns, "host_setup_ens_key_installed");
  insist(!ensKey || (ensKey.label === before.keyLabel && ensKey.ipns === ipns), "host_setup_ens_key_installed");
  const config = validateEnsMirrorConfig({ ...before, rpcUrl: request.ensRpcUrl ?? before.rpcUrl,
    ...(ipns ? { expectedIpns: ipns, allowCreate: false } : {}) });
  const chosen: Chosen = { config, communityId, ...(before.ens ? { ensName: before.ens } : {}) };
  if (before.expectedIpns || !ipns) return chosen;

  // The first installation could not fix the key, because it did not exist. The
  // service can write its own record, but only the owner can change the name.
  const fixed = { ...chosen, newlyFixedIpns: ipns, ipnsChecked: false };
  if (!before.ens) return fixed;
  const name = await readName({ installationId, ensName: before.ens, ensKey: { label: before.keyLabel, ipns }, ensRpcUrl: config.rpcUrl });
  insist(name.state === "ready" || name.state === "rpc_unavailable", "host_setup_ens_key_installed");
  return name.state === "ready" ? { ...fixed, content: name.content, ipnsChecked: name.content === "ipns" } : fixed;
}

export async function prepareHostEns(
  request: HostEnsRequest,
  readName: (request: HostEnsNameRequest) => Promise<HostEnsName> = hostEnsName,
): Promise<HostEnsSetup> {
  const bootstrap = await readPrivateJSON<Web2BootstrapRelease>(request.bootstrap, 16 * 1024 ** 2);
  const inventorySha256 = bootstrap.files[INVENTORY], packerSha256 = bootstrap.files[PACKER];
  insist(inventorySha256 && packerSha256, "host_setup_ens_page_not_in_release");
  insist(bootstrap.root === request.release, "host_setup_ens_page_changed");
  const { installationId, issuerDir, installed } = request, origin = "https://" + request.hostname;
  let chosen: Chosen;
  if (installed) chosen = await installedChoice({ ...request, installed }, origin, readName);
  else {
    const { ensName, communityId } = request;
    insist(ensName !== undefined && communityId !== undefined, "host_setup_ens_name_invalid");
    const name = await readName({ ...request, ensName });
    if (name.state !== "ready") return name;
    chosen = { config: name.config, communityId, ensName: name.ensName, content: name.content };
  }
  const { config, communityId, ...told } = chosen;
  await privateDirectory(request.directory);
  // The name of the folder covers every input, so another choice never reuses it.
  const folder = join(request.directory, hash(canonical({ config: { ...config }, origin, communityId, inventorySha256, packerSha256,
    sourceHead: bootstrap.sourceHead })).slice(0, 16));
  const admissionFile = join(folder, "admission.json"), page = join(folder, "page"), carFile = join(page, "car/site.car");
  const { trust } = await readWeb2HostIssuerPublic(issuerDir);
  const read = async () => {
    const saved = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: true, trust, installationId, canonicalOrigin: origin });
    if (!saved) return undefined;
    insist(canonical(saved.ensConfig as Web2EnsMirrorConfig & Record<string, unknown>) === canonical({ ...config }) &&
      saved.receipt.expectedCommunityId.toLowerCase() === communityId.toLowerCase() &&
      saved.receipt.sourceCommit === bootstrap.sourceHead && saved.carFile === carFile, "host_setup_ens_admission_changed");
    await readAdmittedCar(saved);
    return { state: "ready" as const, ...told, admissionFile, rootCid: saved.receipt.rootCid,
      ...(installed ? { ownPages: await ownEnsPages({ directory: request.directory, trust, installationId, canonicalOrigin: origin }) } : {}) };
  };
  const finished = await read();
  if (finished) return finished;

  // The admission is written last, so a folder without it is an interrupted run.
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { mode: 0o700 });
  const bundle = join(request.release, "listener"), packer = join(request.release, PACKER);
  insist((await lstat(packer)).isFile(), "host_setup_ens_page_changed"); // A link is not a file here.
  const inventoryBytes = await readFile(join(request.release, INVENTORY));
  insist(hash(inventoryBytes) === inventorySha256 && hash(await readFile(packer)) === packerSha256, "host_setup_ens_page_changed");
  const version = object(JSON.parse(inventoryBytes.toString("utf8"))).version;
  insist(typeof version === "string" && version.length > 0, "host_setup_ens_page_changed");
  const { stdout } = await promisify(execFile)(process.execPath, [packer, "--bundle", bundle, "--out-dir", page,
    "--inventory-sha256", inventorySha256, "--version", version, "--source-commit", bootstrap.sourceHead,
    "--canonical-origin", origin, "--expected-community-id", communityId],
  { env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, timeout: 120_000 })
    .catch((cause: unknown) => { throw new Error("host_setup_ens_page_pack_failed", { cause }); });
  const packed = object(JSON.parse(stdout));
  insist(packed.schema === "pirate.listener-pack/1", "host_setup_ens_page_pack_failed");
  const receiptFile = join(folder, "receipt.json");
  // The issuer checks these fields, and that the archive has this digest.
  await writeFile(receiptFile, JSON.stringify({ schema: "pirate.listener-offline-check/1", canonicalOrigin: packed.canonicalOrigin,
    expectedCommunityId: packed.expectedCommunityId, sourceCommit: packed.sourceCommit, rootCid: packed.rootCid,
    carSha256: packed.carSha256, releaseManifestSha256: packed.releaseManifestSha256 }) + "\n", { flag: "wx", mode: 0o600 });
  await chmod(join(page, "car"), 0o700);
  await chmod(carFile, 0o600);
  await issueWeb2EnsMirrorAdmission({ issuerDir, installationId, canonicalOrigin: origin, receiptFile, carFile, ensConfig: config,
    outFile: admissionFile });
  const made = await read();
  insist(made, "host_setup_ens_admission_changed");
  return made;
}
