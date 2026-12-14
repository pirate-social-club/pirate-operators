import { lstat, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { insist, object } from "../packages/community/common.ts";
import {
  loadManagedWeb2Package,
  recoverManagedWeb2Deployment,
  sanitizeErrorCode,
  validateManagedWeb2Plan,
  verifyManagedWeb2PublishingReady,
  type ManagedWeb2DeploymentReadback,
  type ManagedWeb2PlanSummary,
} from "./managed-web2-operations.ts";

/**
 * Operator CLI for offline package verification, Alchemy plan validation,
 * readback-only deploy recovery, and live Stage 3 scoped publishing health.
 * Remote Cloudflare D1 HTTP provisioning adapters remain a separate tracked
 * follow-up; combined D1 provisioning and Stage 2 readiness are exported from
 * `harness/managed-web2-operations.ts` for D1-bound execution.
 */
const MAX_CLI_JSON_BYTES = 1024 * 1024;

function requireHex(value: string | undefined, name: string): Hex {
  insist(
    typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value),
    `invalid_${name}`,
    400,
  );
  return value as Hex;
}

function requireString(value: string | undefined, name: string): string {
  insist(typeof value === "string" && value.length > 0, `missing_${name}`, 400);
  return value;
}

function parsePinCustody(value: string | undefined): "community" | "managed" {
  const selected = value ?? "community";
  insist(
    selected === "community" || selected === "managed",
    "invalid_pin_custody",
    400,
  );
  return selected;
}

async function readBoundedJsonObject(filePath: string): Promise<Record<string, unknown>> {
  const st = await lstat(filePath);
  insist(
    st.isFile() && !st.isSymbolicLink() && st.size <= MAX_CLI_JSON_BYTES,
    "managed_web2_cli_file_invalid",
    400,
  );
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    insist(false, "managed_web2_cli_invalid_json", 400);
  }
  return object(raw);
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "package-dir": { type: "string" },
      "profile-hash": { type: "string" },
      "plan-file": { type: "string" },
      "readback-file": { type: "string" },
      "state-dir": { type: "string" },
      "publishing-origin": { type: "string" },
      "community-id": { type: "string" },
      "grant-sha256": { type: "string" },
      "pin-custody": { type: "string" },
    },
  });
  insist(positionals.length === 1, "managed_web2_cli_command_required", 400);
  const command = positionals[0]!;

  if (command === "verify-package") {
    const loaded = await loadManagedWeb2Package(
      requireString(values["package-dir"], "package_dir"),
      values["profile-hash"]
        ? requireHex(values["profile-hash"], "profile_hash")
        : undefined,
    );
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        profileHash: loaded.profileHash,
        prefix: loaded.profile.prefix,
        publishingOrigin: loaded.publishing.origin,
        recognitionNamespace: loaded.recognition.profile.namespace,
      })}\n`,
    );
    return;
  }

  if (command === "validate-plan") {
    const loaded = await loadManagedWeb2Package(
      requireString(values["package-dir"], "package_dir"),
      requireHex(values["profile-hash"], "profile_hash"),
    );
    const plan = (await readBoundedJsonObject(
      requireString(values["plan-file"], "plan_file"),
    )) as unknown as ManagedWeb2PlanSummary;
    const validated = validateManagedWeb2Plan(loaded, plan);
    process.stdout.write(`${JSON.stringify({ ok: true, ...validated })}\n`);
    return;
  }

  if (command === "recover-readback") {
    const readback = (await readBoundedJsonObject(
      requireString(values["readback-file"], "readback_file"),
    )) as unknown as ManagedWeb2DeploymentReadback;
    const receipt = await recoverManagedWeb2Deployment({
      packageDir: requireString(values["package-dir"], "package_dir"),
      expectedProfileHash: requireHex(values["profile-hash"], "profile_hash"),
      stateDir: requireString(values["state-dir"], "state_dir"),
      readbackDeployment: async () => readback,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, receipt })}\n`);
    return;
  }

  if (command === "verify-scoped-health") {
    const loaded = await loadManagedWeb2Package(
      requireString(values["package-dir"], "package_dir"),
      requireHex(values["profile-hash"], "profile_hash"),
    );
    const receipt = await verifyManagedWeb2PublishingReady({
      loaded,
      communityId: requireHex(values["community-id"], "community_id"),
      grantSha256: requireHex(values["grant-sha256"], "grant_sha256"),
      pinCustody: parsePinCustody(values["pin-custody"]),
      stateDir: values["state-dir"],
    });
    process.stdout.write(`${JSON.stringify({ ok: true, receipt })}\n`);
    return;
  }

  insist(false, "managed_web2_cli_command_unknown", 400);
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: sanitizeErrorCode(error) })}\n`);
  process.exitCode = 1;
});
