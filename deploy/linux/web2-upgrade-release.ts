/** The release of an upgrade that only changes the version. The operator compared
 * one digest, that of `shipment.json`, with the one that the owner was given, as for a setup. It
 * covers every file here. CI has already built the release twice and compared both
 * builds, so there is no second build and no approval for each server. */
import { dirname, join } from "node:path";
import { exact, insist, object } from "../../packages/community/common.ts";
import { hash } from "./backend-state.ts";
import { canonicalDigest, readPrivateBytes } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import type { Web2UpgradePrepareConfiguration } from "./web2-upgrade-prepare.ts";

export interface Web2ShippedRelease {
  /** Private folder with the shipped files. */
  directory: string;
  shipmentSha256: string;
  /** The last moment to begin. The owner's page shows it. */
  restartDeadlineAt: number;
}

interface ReleaseManifest {
  schema: string;
  profile: string;
  sourceHead: string;
  sourceTree: string;
  artifactDigest: string;
  sourceDigest: string;
  fileModesDigest: string;
  migrationPlanSha256: string;
  lockfiles: { root: string; web: string; communityWizard: string };
  reproducibleBuild: {
    rawInventorySha256Identical: boolean;
    normalizedBuildInputsIdentical: boolean;
    normalizedBuildInputsDigest: string;
    archiveBytesIdentical: boolean;
    primaryRawInventorySha256: string;
    primaryArchiveSha256: string;
    pairedArchiveSha256: string;
  };
  oci: { imageId: string; installedReleasePath: string };
}

export const SHIPPED_ARCHIVE = "release-primary.tar";
const MANIFEST = "release-build-manifest.json", BODY = "bootstrap-body.json";
const FILES = [SHIPPED_ARCHIVE, "image.tar", "web2-release-shipment-cli.py", MANIFEST, BODY];
const INVALID = "web2_prepare_shipment_invalid", MAX = 16 * 1024 ** 2;
const hex64 = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Where the builds and the approval, or the shipped release, are kept. */
export function releaseFolders(prepared: Web2UpgradePrepareConfiguration): string[] {
  if (prepared.release) return [prepared.release.directory];
  const { approval, primaryBuild, pairedBuild } = prepared;
  return [primaryBuild, pairedBuild].flatMap((build) => [build.archiveFile, build.buildInputsFile, build.builtArtifactsFile])
    .concat(approval.trustFile, approval.recordFile).map((file) => dirname(file));
}

/** What the shipment says about its release. Every byte used here is pinned. */
export async function readShippedRelease(release: Web2ShippedRelease) {
  exact(object(release), ["directory", "shipmentSha256", "restartDeadlineAt"]);
  insist(hex64(release.shipmentSha256) && Number.isSafeInteger(release.restartDeadlineAt), INVALID, 400);
  const pinned = async (name: string, sha256: string) => {
    const bytes = await readPrivateBytes(join(release.directory, name), MAX);
    insist(hash(bytes) === sha256, "web2_prepare_shipment_digest_mismatch", 409);
    return JSON.parse(bytes.toString("utf8"));
  };
  const index = object(await pinned("shipment.json", release.shipmentSha256));
  exact(index, ["schema", "files"]);
  // Kind 2 also carries a staged client, which needs its own approval. Paid Live does not use it.
  insist(index.schema === "pirate.web2-release-shipment/1", "web2_prepare_shipment_kind_unsupported", 409);
  exact(object(index.files), FILES);
  const files = index.files as Record<string, { sha256: string }>;
  insist(FILES.every((name) => hex64(files[name]?.sha256)), INVALID, 409);
  const manifest = await pinned(MANIFEST, files[MANIFEST]!.sha256) as ReleaseManifest;
  const body = await pinned(BODY, files[BODY]!.sha256) as Web2BootstrapRelease;
  const { reproducibleBuild: pair, oci } = manifest;
  insist(
    manifest.schema === "pirate.linux-web2-release-build-manifest/1" && manifest.profile === "web2-first-song/1" &&
      pair.normalizedBuildInputsIdentical === true && pair.archiveBytesIdentical === true &&
      pair.primaryArchiveSha256 === files[SHIPPED_ARCHIVE]!.sha256 && pair.pairedArchiveSha256 === pair.primaryArchiveSha256,
    "web2_prepare_shipment_not_qualified", 409);
  insist(
    body.sourceHead === manifest.sourceHead && body.sourceTree === manifest.sourceTree &&
      body.artifactDigest === manifest.artifactDigest && body.sourceDigest === manifest.sourceDigest &&
      body.artifactDigest === "0x" + canonicalDigest(body.files) && body.sourceDigest === "0x" + canonicalDigest(body.sourceHashes) &&
      body.imageId === oci.imageId && body.root === oci.installedReleasePath &&
      body.files["source/package-lock.json"] === manifest.lockfiles.root,
    INVALID, 409);
  return { manifest, body, archiveFile: join(release.directory, SHIPPED_ARCHIVE) };
}

/** The archive must hold exactly what the shipment lists. */
export function checkShippedArchive(
  shipped: Awaited<ReturnType<typeof readShippedRelease>>,
  archive: { archiveSha256: string; files: Record<string, string>; fileModes: Record<string, string> },
) {
  const { manifest, body } = shipped;
  insist(archive.archiveSha256 === manifest.reproducibleBuild.primaryArchiveSha256, "web2_prepare_shipment_digest_mismatch", 409);
  insist(canonicalDigest(archive.files) === canonicalDigest(body.files), "web2_prepare_archive_contents_mismatch", 409);
  insist(canonicalDigest(archive.fileModes) === manifest.fileModesDigest, "web2_prepare_archive_modes_mismatch", 409);
  const sources = Object.fromEntries(Object.entries(archive.files)
    .filter(([path]) => path.startsWith("source/") && !path.split("/").includes("node_modules"))
    .map(([path, sha256]) => [path.slice(7), sha256]));
  insist(canonicalDigest(sources) === canonicalDigest(body.sourceHashes), "web2_prepare_source_hashes_mismatch", 409);
}
