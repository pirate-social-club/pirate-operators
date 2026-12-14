import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { bytes32, insist } from "../packages/community/common.ts";
import {
  loadManagedWeb2Package,
  recoverManagedWeb2Deployment,
  validateManagedWeb2Plan,
  verifyManagedWeb2PublishingReady,
  type ManagedWeb2DeploymentReadback,
  type ManagedWeb2PlanSummary,
} from "./managed-web2-operations.ts";

/**
 * Offline/readback product CLI for managed Web2 publishing & recognition services.
 * Supports verifying packages, validating Alchemy plans, readback-only deploy
 * recovery, and post-attachment scoped health checks without deploying or mutating
 * cloud resources directly.
 */
async function main() {
  process.umask(0o077);
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "package-dir": { type: "string" },
      "profile-hash": { type: "string" },
      "state-dir": { type: "string" },
      "plan-file": { type: "string" },
      "readback-file": { type: "string" },
      "service-profile-hash": { type: "string" },
      "community-id": { type: "string" },
      "grant-sha256": { type: "string" },
      "selection-digest": { type: "string" },
      "admission-reference": { type: "string" },
      "pin-custody": { type: "string" },
    },
  });
  const command = positionals[0];
  insist(
    command && ["verify-package", "validate-plan", "recover-readback", "verify-scoped-health"].includes(command),
    "usage: managed-web2-cli <verify-package|validate-plan|recover-readback|verify-scoped-health>",
  );
  const packageDir = values["package-dir"];
  insist(packageDir, "package_dir_required");
  const expectedProfileHash = values["profile-hash"]
    ? bytes32(values["profile-hash"])
    : undefined;
  const loaded = await loadManagedWeb2Package(packageDir, expectedProfileHash);

  if (command === "verify-package") {
    console.log(
      JSON.stringify(
        {
          prefix: loaded.profile.prefix,
          profileHash: loaded.profileHash,
          publishingOrigin: loaded.publishing.origin,
          recognitionOrigin: loaded.recognition.profile.origin,
          registrations: loaded.publishing.registrations.length,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "validate-plan") {
    insist(values["plan-file"], "plan_file_required");
    const plan = JSON.parse(await readFile(values["plan-file"], "utf8")) as ManagedWeb2PlanSummary;
    const validated = validateManagedWeb2Plan(loaded, plan);
    console.log(JSON.stringify(validated, null, 2));
    return;
  }

  if (command === "recover-readback") {
    insist(values["state-dir"] && values["readback-file"] && expectedProfileHash, "recover_inputs_required");
    const readback = JSON.parse(
      await readFile(values["readback-file"], "utf8"),
    ) as ManagedWeb2DeploymentReadback;
    const receipt = await recoverManagedWeb2Deployment({
      packageDir,
      expectedProfileHash,
      stateDir: values["state-dir"],
      readbackDeployment: async () => readback,
    });
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }

  insist(
    values["state-dir"] &&
      values["service-profile-hash"] &&
      values["community-id"] &&
      values["grant-sha256"] &&
      values["selection-digest"] &&
      values["admission-reference"],
    "scoped_health_inputs_required",
  );
  const pinCustody = values["pin-custody"] === "managed" ? "managed" : "community";
  const receipt = await verifyManagedWeb2PublishingReady({
    loaded,
    stateDir: values["state-dir"],
    expectedServiceProfileHash: bytes32(values["service-profile-hash"]),
    communityId: bytes32(values["community-id"]),
    grantSha256: bytes32(values["grant-sha256"]),
    expectedSelectionDigest: bytes32(values["selection-digest"]),
    expectedAdmissionReference: values["admission-reference"],
    pinCustody,
  });
  console.log(JSON.stringify(receipt, null, 2));
}

if (import.meta.main) {
  main().catch((error) => {
    const code = error instanceof Error && "code" in error ? String(error.code) : String(error);
    console.error(JSON.stringify({ ok: false, error: code }));
    process.exitCode = 1;
  });
}
