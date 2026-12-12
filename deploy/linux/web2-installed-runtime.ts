import { dirname, isAbsolute, normalize } from "node:path";
import { insist } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  type TrustAnchor,
} from "./installed-records.ts";

/** Resolve the same private installed runtime for service custody and offline status. */
export async function readInstalledWeb2Runtime(
  serviceConfigurationFile: string,
  installationId: string,
  trust: TrustAnchor,
) {
  await privateDirectory(dirname(serviceConfigurationFile));
  const entry = await readPrivateJSON<{
    schema: string;
    trust: TrustAnchor;
    runtimeProfileFile: string;
  }>(serviceConfigurationFile, 16 * 1024 ** 2);
  insist(
    entry.schema === "pirate.web2-local-installation/1" &&
      canonicalDigest(entry.trust) === canonicalDigest(trust) &&
      typeof entry.runtimeProfileFile === "string" &&
      isAbsolute(entry.runtimeProfileFile) &&
      normalize(entry.runtimeProfileFile) === entry.runtimeProfileFile,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  const runtime = linuxCreateRuntimeProfileFrom({
    ...(await readPrivateJSON<Record<string, unknown>>(
      entry.runtimeProfileFile,
    )),
    schema: "pirate.linux-create-runtime/1",
  });
  insist(
    runtime.installationId === installationId,
    "web2_upgrade_service_boot_entry_mismatch",
    409,
  );
  return runtime;
}
