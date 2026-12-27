/** Makes the ENS admission of a first installation, before the host signs its
 * policy. It reads the name once, packs the release's own page for this
 * community and signs both with the host key. It never contacts Filebase,
 * creates no IPNS key and publishes nothing: the owner does that later. */
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Web2EnsMirrorConfig } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { canonical, insist, object } from "../../packages/community/common.ts";
import { hash, privateDirectory } from "./backend-state.ts";
import { readPrivateJSON } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { issueWeb2EnsMirrorAdmission } from "./web2-ens-mirror-admission-issuer.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { hostEnsName, type HostEnsName, type HostEnsNameRequest } from "./web2-host-ens-name.ts";
import { readWeb2HostIssuerPublic } from "./web2-host-issuer.ts";

const INVENTORY = "listener/inventory.json", PACKER = "listener/pack-listener.mjs";

export interface HostEnsRequest extends HostEnsNameRequest {
  hostname: string;
  communityId: string;
  /** The installed release and its reviewed file list. */
  release: string;
  bootstrap: string;
  issuerDir: string;
  /** A private folder. Each different request gets its own folder inside. */
  directory: string;
}

export type HostEnsSetup =
  | Exclude<HostEnsName, { state: "ready" }>
  | { state: "ready"; ensName: string; content: "none" | "ipns" | "other"; admissionFile: string; rootCid: string };

/** The admission signs the absolute archive path. A return must explain the
 * folder change from exactly the same inputs as the original setup. */
export function hostEnsFolder(config: Web2EnsMirrorConfig, origin: string, communityId: string, bootstrap: Web2BootstrapRelease) {
  return hash(canonical({ config: { ...config }, origin, communityId, inventorySha256: bootstrap.files[INVENTORY],
    packerSha256: bootstrap.files[PACKER], sourceHead: bootstrap.sourceHead })).slice(0, 16);
}

export async function prepareHostEns(
  request: HostEnsRequest,
  readName: (request: HostEnsNameRequest) => Promise<HostEnsName> = hostEnsName,
): Promise<HostEnsSetup> {
  const bootstrap = await readPrivateJSON<Web2BootstrapRelease>(request.bootstrap, 16 * 1024 ** 2);
  const inventorySha256 = bootstrap.files[INVENTORY], packerSha256 = bootstrap.files[PACKER];
  insist(inventorySha256 && packerSha256, "host_setup_ens_page_not_in_release");
  insist(bootstrap.root === request.release, "host_setup_ens_page_changed");
  const name = await readName(request);
  if (name.state !== "ready") return name;

  const { ensName, content, config } = name, { installationId, communityId, issuerDir } = request;
  const origin = "https://" + request.hostname;
  await privateDirectory(request.directory);
  // The name of the folder covers every input, so another choice never reuses it.
  const folder = join(request.directory, hostEnsFolder(config, origin, communityId, bootstrap));
  const admissionFile = join(folder, "admission.json"), page = join(folder, "page"), carFile = join(page, "car/site.car");
  const { trust } = await readWeb2HostIssuerPublic(issuerDir);
  const read = async () => {
    const saved = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: true, trust, installationId, canonicalOrigin: origin });
    if (!saved) return undefined;
    insist(canonical(saved.ensConfig as Web2EnsMirrorConfig & Record<string, unknown>) === canonical({ ...config }) &&
      saved.receipt.expectedCommunityId.toLowerCase() === communityId.toLowerCase() &&
      saved.receipt.sourceCommit === bootstrap.sourceHead && saved.carFile === carFile, "host_setup_ens_admission_changed");
    await readAdmittedCar(saved);
    return { state: "ready" as const, ensName, content, admissionFile, rootCid: saved.receipt.rootCid };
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
