import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { listenerDocuments } from "../build-listener.ts";
import { packDirectory } from "./car.ts";
import { sha256Hex } from "./release.ts";

export async function verifyListenerArchive(
  outDir: string,
  pins: {
    canonicalOrigin: string;
    expectedCommunityId: string;
    sourceCommit: string;
  },
) {
  const { canonicalOrigin, expectedCommunityId, sourceCommit } = pins;
  const releaseBytes = await readFile(resolve(outDir, "site/app/release.json"));
  const release = JSON.parse(releaseBytes.toString());
  const record = JSON.parse(
    await readFile(resolve(outDir, "car/car.json"), "utf8"),
  );
  if (
    release.schema !== "pirate.web-release/1" ||
    release.sourceTreeDirty !== false ||
    record.schema !== "pirate.web-car/1" ||
    record.release !== release.version ||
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
  const { index, notFound } = listenerDocuments({
    schema: "pirate.listener-entrance-config/1",
    canonicalOrigin,
    expectedCommunityId,
  });
  for (const [path, expected] of [
    ["index.html", index],
    ["not-found/index.html", notFound],
  ]) {
    const bytes = await readFile(resolve(outDir, "site", path));
    if (!bytes.equals(Buffer.from(expected)))
      throw new Error("listener_document_mismatch");
  }

  const packed = await packDirectory(resolve(outDir, "site"));
  const car = await readFile(resolve(outDir, "car/site.car"));
  if (
    !car.equals(packed.car) ||
    record.rootCid !== packed.rootCid ||
    record.carSha256 !== packed.carSha256 ||
    record.carBytes !== car.length ||
    record.releaseManifestSha256 !== sha256Hex(releaseBytes)
  )
    throw new Error("listener_archive_mismatch");
  return {
    rootCid: packed.rootCid,
    carSha256: packed.carSha256,
    releaseManifestSha256: sha256Hex(releaseBytes),
  };
}
