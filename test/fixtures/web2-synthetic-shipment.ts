import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalDigest } from "../../deploy/linux/installed-records.ts";

/** The folder that a release page offers, for one synthetic build. */
export async function shipRelease(directory: string, build: {
  archiveFile: string;
  builtArtifactsFile: string;
  sourceHead: string;
  sourceTree: string;
  imageId: string;
  root: string;
  fileModesDigest: string;
  lockfiles: { root: string; web: string; communityWizard: string };
}) {
  await mkdir(directory, { mode: 0o700 });
  const { files, sourceHashes, execution } = JSON.parse(await readFile(build.builtArtifactsFile, "utf8"));
  const { sourceHead, sourceTree, imageId, root, fileModesDigest, lockfiles } = build;
  const artifactDigest = "0x" + canonicalDigest(files), sourceDigest = "0x" + canonicalDigest(sourceHashes);
  const archive = hash(await readFile(build.archiveFile));
  const put = (name: string, data: string) => writeFile(join(directory, name), data, { mode: 0o600 });
  await copyFile(build.archiveFile, join(directory, "release-primary.tar"));
  await put("image.tar", "image");
  await put("web2-release-shipment-cli.py", "receiver");
  await put("bootstrap-body.json", JSON.stringify({
    schema: "pirate.linux-web2-bootstrap-release/1", sourceHead, sourceTree, root, sourceRoot: root + "/source",
    execution, files, sourceHashes, artifactDigest, sourceDigest, imageId,
  }));
  await put("release-build-manifest.json", JSON.stringify({
    schema: "pirate.linux-web2-release-build-manifest/1", profile: "web2-first-song/1", sourceHead, sourceTree,
    artifactDigest, sourceDigest, fileModesDigest, migrationPlanSha256: files["migration-plan.json"], lockfiles,
    reproducibleBuild: {
      rawInventorySha256Identical: false, normalizedBuildInputsIdentical: true, normalizedBuildInputsDigest: "e".repeat(64),
      archiveBytesIdentical: true, primaryRawInventorySha256: "1".repeat(64), pairedRawInventorySha256: "2".repeat(64),
      primaryArchiveSha256: archive, pairedArchiveSha256: archive, fileCount: Object.keys(files).length,
    },
    oci: { imageId, installedReleasePath: root },
  }));
  const index: Record<string, { size: number; sha256: string }> = {};
  for (const name of ["release-primary.tar", "image.tar", "web2-release-shipment-cli.py", "release-build-manifest.json", "bootstrap-body.json"]) {
    const bytes = await readFile(join(directory, name));
    index[name] = { size: bytes.length, sha256: hash(bytes) };
  }
  const text = JSON.stringify({ schema: "pirate.web2-release-shipment/1", files: index });
  await put("shipment.json", text);
  return { directory, shipmentSha256: hash(text) };
}
