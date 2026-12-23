import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseListenerConfig } from "../../src/listener/model.ts";
import { PROTOCOL_VERSION, paths } from "../../src/model.ts";
import { PACKING, listFiles, packDirectory } from "./car.ts";
import { LISTENER_REDIRECTS, listenerDocuments } from "./listener-documents.ts";
import { sha256Hex, type FileDigest } from "./release.ts";

export async function verifyListenerArchive(
  outDir: string,
  pins: {
    canonicalOrigin: string;
    expectedCommunityId: string;
    sourceCommit: string;
    /** Facts held outside this directory, so its own release.json cannot
     * vouch for a changed asset or version. */
    release?: { version: string; entry: string; assets: readonly FileDigest[] };
  },
) {
  const { canonicalOrigin, expectedCommunityId, sourceCommit } = pins;
  if (!/^[0-9a-f]{40}$/.test(sourceCommit))
    throw new Error("full_commit_required");
  const config = parseListenerConfig({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId,
  });
  if (!config.expectedCommunityId) throw new Error("community_id_required");
  const releaseBytes = await readFile(resolve(outDir, "site/app/release.json"));
  const release = JSON.parse(releaseBytes.toString());
  const record = JSON.parse(
    await readFile(resolve(outDir, "car/car.json"), "utf8"),
  );
  if (
    release.schema !== "pirate.web-release/1" ||
    release.sourceTreeDirty !== false ||
    !isDeepStrictEqual(release.protocolVersions, [PROTOCOL_VERSION]) ||
    record.schema !== "pirate.web-car/1" ||
    record.release !== release.version ||
    (pins.release && release.version !== pins.release.version) ||
    [release, record].some(
      (item) =>
        item.mode !== "listener" ||
        item.sourceCommit !== sourceCommit ||
        item.canonicalOrigin !== canonicalOrigin ||
        item.expectedCommunityId !== expectedCommunityId,
    )
  )
    throw new Error("listener_identity_mismatch");

  // Compare the complete documents against the pinned rendering. This also
  // rejects extra config elements, duplicate policies and changed script order.
  const { index, notFound } = listenerDocuments(config);
  for (const [path, expected] of [
    ["index.html", index],
    ["not-found/index.html", notFound],
    ["_redirects", LISTENER_REDIRECTS],
  ]) {
    const bytes = await readFile(resolve(outDir, "site", path));
    if (!bytes.equals(Buffer.from(expected)))
      throw new Error("listener_document_mismatch");
  }

  const site = resolve(outDir, "site");
  const fixed = new Set([
    "index.html",
    "not-found/index.html",
    "app/release.json",
    "_redirects",
  ]);
  const assets = [];
  for (const file of await listFiles(site)) {
    if (fixed.delete(file)) continue;
    if (!file.startsWith("app/")) throw new Error("listener_assets_mismatch");
    const bytes = await readFile(resolve(site, file));
    assets.push({
      path: "/" + file,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    });
  }
  if (
    fixed.size ||
    release.boot !== paths.boot ||
    !assets.some((asset) => asset.path === paths.boot && asset.bytes > 0) ||
    !assets.some(
      (asset) =>
        asset.path === release.entry &&
        asset.bytes > 0 &&
        /^\/app\/assets\/.+\.js$/.test(asset.path),
    ) ||
    !isDeepStrictEqual(assets, release.assets) ||
    (pins.release &&
      (release.entry !== pins.release.entry ||
        !isDeepStrictEqual(assets, pins.release.assets)))
  )
    throw new Error("listener_assets_mismatch");
  const packed = await packDirectory(site);
  const car = await readFile(resolve(outDir, "car/site.car"));
  if (
    !car.equals(packed.car) ||
    record.rootCid !== packed.rootCid ||
    record.carSha256 !== packed.carSha256 ||
    record.carBytes !== car.length ||
    record.blockCount !== packed.blockCount ||
    record.fileCount !== packed.fileCount ||
    !isDeepStrictEqual(record.packing, PACKING) ||
    record.releaseManifestSha256 !== sha256Hex(releaseBytes)
  )
    throw new Error("listener_archive_mismatch");
  return {
    rootCid: packed.rootCid,
    carSha256: packed.carSha256,
    releaseManifestSha256: sha256Hex(releaseBytes),
  };
}
