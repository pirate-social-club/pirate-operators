/** Qualify a classic Docker export of an image that was built and smoke tested
 * on a containerd engine. Offline: reads the build record and the export, never
 * contacts an engine. Only this step writes release-build-manifest.json for an
 * external build, so nothing can be packed before it passes. */
import { dirname, isAbsolute, join, normalize } from "node:path";
import { canonical, CommunityError, exact, insist, object } from "../../packages/community/common.ts";
import { hash, privateDirectory, rawDigest } from "./backend-state.ts";
import { deriveDockerOciImageBindingFromTarFile } from "./docker-image-identity.ts";
import { readPrivateJSON, readPrivateText } from "./installed-records.ts";
import {
  CLASSIC_EXPORT_RECORD,
  imagePlatform,
  imageRuntimeDigest,
  RELEASE_BUILD_MANIFEST,
  type Web2ClassicExportRecord,
  type Web2ReleaseBuildManifest,
  writeExclusivePrivateFile,
} from "./web2-release-build.ts";

export interface Web2ClassicExportRequest {
  schema: "pirate.linux-web2-classic-export-request/1";
  /** The build's outputs.outputDirectory. */
  outputDirectory: string;
  recordSha256: string;
  imageTar: string;
  imageSha256: string;
}

const COMPARED = ["os", "architecture", "variant", "os.version", "os.features", "config", "rootfs"];

export async function qualifyWeb2ClassicExport(requestFile: string) {
  await privateDirectory(dirname(requestFile));
  const request = await readPrivateJSON<Web2ClassicExportRequest>(requestFile);
  const invalid = "web2_classic_export_request_invalid";
  try {
    exact(object(request), ["schema", "outputDirectory", "recordSha256", "imageTar", "imageSha256"]);
  } catch {
    throw new CommunityError(invalid, 400);
  }
  insist(
    request.schema === "pirate.linux-web2-classic-export-request/1" &&
      [request.outputDirectory, request.imageTar].every(
        (path) => typeof path === "string" && isAbsolute(path) && normalize(path) === path,
      ) &&
      rawDigest(request.recordSha256) &&
      rawDigest(request.imageSha256),
    invalid,
    400,
  );
  await privateDirectory(request.outputDirectory);
  const raw = await readPrivateText(join(request.outputDirectory, CLASSIC_EXPORT_RECORD), 16 * 1024 ** 2);
  insist(hash(raw) === request.recordSha256, "web2_classic_export_record_mismatch", 409);
  const record = JSON.parse(raw) as Web2ClassicExportRecord;
  const { manifest, buildOnlyImage: built } = record;
  insist(
    record.schema === "pirate.linux-web2-classic-export-required/1" &&
      manifest.oci.mode === "build-and-smoke" &&
      manifest.oci.executed === true &&
      manifest.oci.caSmokePassed === true &&
      manifest.oci.qualification === "CLASSIC_EXPORT_REQUIRED" &&
      manifest.oci.imageId === null &&
      built.platform !== undefined,
    "web2_classic_export_record_invalid",
    409,
  );

  // Hashes every layer and refuses tags, compressed layers and extra images.
  const image = await deriveDockerOciImageBindingFromTarFile(request.imageTar, undefined, request.imageSha256);
  insist(
    JSON.stringify(image.rootFsLayers) === JSON.stringify(built.rootFsLayers),
    "web2_classic_export_layers_mismatch",
    409,
  );
  const exported = object(JSON.parse(image.configJson));
  // Docker reads "OS" as "os", so a second spelling could replace a compared field.
  const respelled = Object.keys(exported).some(
    (key) => !COMPARED.includes(key) && COMPARED.includes(key.toUpperCase().toLowerCase()),
  );
  const platform = imagePlatform(exported);
  insist(
    !respelled && platform !== undefined && canonical(platform) === canonical(built.platform),
    "web2_classic_export_platform_mismatch",
    409,
  );
  insist(
    imageRuntimeDigest(exported.config) === built.runtimeDigest,
    "web2_classic_export_config_mismatch",
    409,
  );

  const qualified: Web2ReleaseBuildManifest = {
    ...manifest,
    oci: {
      ...manifest.oci,
      qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED",
      imageId: image.configDigest,
      classicExport: {
        source: "external",
        imageSha256: request.imageSha256,
        buildOnlyImageDigest: built.digest,
      },
    },
  };
  const body = JSON.stringify(qualified, null, 2) + "\n";
  try {
    await writeExclusivePrivateFile(request.outputDirectory, RELEASE_BUILD_MANIFEST, body);
  } catch (error) {
    insist((error as NodeJS.ErrnoException).code !== "EEXIST", "web2_classic_export_already_qualified", 409);
    throw error;
  }
  return {
    schema: "pirate.linux-web2-classic-export-qualified/1" as const,
    imageId: image.configDigest,
    imageSha256: request.imageSha256,
    buildOnlyImageDigest: built.digest,
    manifestSha256: hash(body),
  };
}
