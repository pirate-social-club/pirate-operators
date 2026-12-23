#!/usr/bin/env node
/** Narrow fail-closed installed operator boot selector for Linux Web2 services.
 * Reads the persisted private web2-local-installation.json boot entry,
 * cryptographically verifies the signed Web2BootstrapRelease against its trust
 * anchor, validates the referenced runtime profile, and execs/spawns the exact
 * packaged toolchain/node, tsx loader, and web2-service.ts of that verified
 * release with ambient Node loader variables stripped. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, normalize } from "node:path";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { privateDirectory } from "./backend-state.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import { readPrivateJSON } from "./installed-records.ts";
import {
  createInstalledArtifactVerificationScope,
  handOverVerifiedArtifacts,
  installedExecutionPaths,
  VERIFIED_ARTIFACTS_PIPE,
  verifyWeb2BootstrapRelease,
  type InstalledArtifactVerificationScope,
} from "./installed-release.ts";
import type { Web2LocalInstallationConfiguration } from "./web2-service.ts";

export interface ResolvedWeb2ServiceBootCommand {
  configurationFile: string;
  installationId: string;
  releaseRoot: string;
  sourceHead: string;
  artifactDigest: string;
  node: string;
  argv: string[];
  env: Record<string, string>;
}

function sanitizedBootEnvironment(
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL", "USER", "LOGNAME",
    // Set only on the attended start, which systemd does not restart.
    "PIRATE_WEB2_ATTENDED"]) {
    const value = base[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  if (!env.PATH) env.PATH = "/usr/bin:/bin";
  return env;
}

/** Verify the persisted private operator boot entry and resolve the exact
 * packaged node binary, tsx loader, and web2-service.ts entrypoint to run.
 * Provisioning passes the scope of its session. The launcher below passes a new one. */
export async function resolveWeb2ServiceBootCommand(
  configurationFile: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  verificationScope?: InstalledArtifactVerificationScope,
): Promise<ResolvedWeb2ServiceBootCommand> {
  assert(
    typeof configurationFile === "string" &&
      isAbsolute(configurationFile) &&
      normalize(configurationFile) === configurationFile &&
      configurationFile !== "/",
    "supply_private_web2_service_configuration",
  );
  await privateDirectory(dirname(configurationFile));
  const config = await readPrivateJSON<Web2LocalInstallationConfiguration>(
    configurationFile,
    16 * 1024 ** 2,
  );
  assert(
    config.schema === "pirate.web2-local-installation/1",
    "web2_service_boot_schema_invalid",
  );
  assert.deepEqual(
    Object.keys(config).sort(),
    ["release", "runtimeProfileFile", "schema", "trust"],
    "web2_service_boot_configuration_keys_changed",
  );
  const release = await verifyWeb2BootstrapRelease(
    config.release,
    config.trust,
    verificationScope,
  );
  const execution = installedExecutionPaths(release);

  assert(
    typeof config.runtimeProfileFile === "string" &&
      isAbsolute(config.runtimeProfileFile) &&
      normalize(config.runtimeProfileFile) === config.runtimeProfileFile,
    "web2_service_boot_runtime_profile_invalid",
  );
  await privateDirectory(dirname(config.runtimeProfileFile));
  const selected = await readPrivateJSON<Record<string, unknown>>(
    config.runtimeProfileFile,
  );
  assert(
    selected.schema === "pirate.linux-web2-runtime/1",
    "explicit_web2_launch_selection_required",
  );
  const runtime = linuxCreateRuntimeProfileFrom({
    ...selected,
    schema: "pirate.linux-create-runtime/1",
  });
  assert(
    runtime.backendConfigurationFile === execution.backend,
    "create_runtime_backend_changed",
  );

  return {
    configurationFile,
    installationId: runtime.installationId,
    releaseRoot: release.root,
    sourceHead: release.sourceHead,
    artifactDigest: release.artifactDigest,
    node: execution.node,
    argv: ["--import", execution.loader, execution.main, configurationFile],
    env: sanitizedBootEnvironment(baseEnv),
  };
}

/** Run the verified packaged web2-service.ts selected by configurationFile,
 * forwarding SIGINT/SIGTERM/SIGHUP and returning the child exit code or signal. */
export async function runInstalledWeb2Service(
  configurationFile: string,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const scope = createInstalledArtifactVerificationScope();
  const cmd = await resolveWeb2ServiceBootCommand(configurationFile, process.env, scope);
  const child = spawn(cmd.node, cmd.argv, {
    env: { ...cmd.env, [VERIFIED_ARTIFACTS_PIPE.variable]: String(VERIFIED_ARTIFACTS_PIPE.fd) },
    stdio: ["inherit", "inherit", "inherit", "pipe"],
  });
  // The service need not hash every file again: this pipe has no name, so only
  // this process can tell it what was just checked.
  const pipe = child.stdio[3] as Writable;
  pipe.on("error", () => {}); // The service ended early. Its exit is reported below.
  pipe.end(handOverVerifiedArtifacts(scope));
  const forward = (sig: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(sig);
    }
  };
  const onSigint = () => forward("SIGINT");
  const onSigterm = () => forward("SIGTERM");
  const onSighup = () => forward("SIGHUP");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);
  try {
    return await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.once("error", reject);
      },
    );
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGHUP", onSighup);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert(
    process.argv.length === 3 && process.argv[2]?.startsWith("/"),
    "usage: web2-service-boot.ts <absolute-web2-local-installation.json>",
  );
  const result = await runInstalledWeb2Service(process.argv[2]);
  if (result.signal) {
    process.kill(process.pid, result.signal);
  } else {
    process.exit(result.code ?? 1);
  }
}
