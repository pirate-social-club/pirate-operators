#!/usr/bin/env node
/** Strictly read-only CLI for Linux Web2 Live host preflight, Swarm postage
 * inspection, and anonymous post-broadcast readback verification. Never echoes
 * secrets or raw private paths; optional --output writes 0600 O_CREAT|O_EXCL|O_NOFOLLOW. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import {
  inspectInstalledLiveReadiness,
  inspectSwarmNodeAndPostage,
  verifyLiveBroadcastReadback,
  type ExpectedLiveReadbackState,
  type InstalledLiveReadinessReport,
  type LiveReadbackReport,
  type SwarmPostageReport,
} from "./web2-live-preflight.ts";

export type LivePreflightMode = "install-check" | "swarm-check" | "readback-check";
export type LivePreflightReport =
  | InstalledLiveReadinessReport
  | SwarmPostageReport
  | LiveReadbackReport;

export interface ParsedLivePreflightCliArgs {
  readonly mode: LivePreflightMode;
  readonly outputFile?: string;
  readonly graphFile?: string;
  readonly migrationPlanFile?: string;
  readonly releaseManifestFile?: string;
  readonly maxMaintenanceIntervalSeconds?: number;
  readonly nodeUrl?: string;
  readonly gatewayUrl?: string;
  readonly postageBatchId?: string;
  readonly authTokenFile?: string;
  readonly minDepth?: number;
  readonly minTtlSeconds?: number;
  readonly maxUtilization?: number;
  readonly publicBaseUrl?: string;
  readonly postId?: string;
  readonly expectedState?: ExpectedLiveReadbackState;
  readonly allowLoopbackHttpForTest: boolean;
}

const VALID_MODES = new Set<string>(["install-check", "swarm-check", "readback-check"]);
const VALID_STATES = new Set<string>(["live", "ended", "expired"]);

function assertAbsPath(value: string | undefined): string {
  if (!value || value.startsWith("-") || !isAbsolute(value) || normalize(value) !== value || value === "/" || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("invalid_cli_arguments");
  }
  return value;
}

function assertPositiveInt(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]*$/.test(value)) throw new Error("invalid_cli_arguments");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid_cli_arguments");
  return n;
}

function assertUnitFloat(value: string | undefined): number {
  if (!value || !/^(0(\.[0-9]+)?|1(\.0+)?)$/.test(value)) throw new Error("invalid_cli_arguments");
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error("invalid_cli_arguments");
  return n;
}

export function parseLivePreflightCliArgs(argv: readonly string[]): ParsedLivePreflightCliArgs {
  if (process.env.NODE_PATH || process.env.NODE_OPTIONS) throw new Error("ambient_node_loader_refused");
  const seen = new Set<string>();
  const take = (flag: string, i: number): string => {
    if (seen.has(flag)) throw new Error("invalid_cli_arguments");
    seen.add(flag);
    const next = argv[i + 1];
    if (!next || next.startsWith("-")) throw new Error("invalid_cli_arguments");
    return next;
  };
  const raw: Record<string, string | number | boolean> = {};
  let allowLoopbackHttpForTest = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--mode") {
      const v = take(arg, i++);
      if (!VALID_MODES.has(v)) throw new Error("invalid_cli_arguments");
      raw.mode = v;
    } else if (arg === "--output") raw.outputFile = assertAbsPath(take(arg, i++));
    else if (arg === "--graph") raw.graphFile = assertAbsPath(take(arg, i++));
    else if (arg === "--migration-plan") raw.migrationPlanFile = assertAbsPath(take(arg, i++));
    else if (arg === "--release-manifest") raw.releaseManifestFile = assertAbsPath(take(arg, i++));
    else if (arg === "--max-maintenance-interval") raw.maxMaintenanceIntervalSeconds = assertPositiveInt(take(arg, i++));
    else if (arg === "--node-url") raw.nodeUrl = take(arg, i++);
    else if (arg === "--gateway-url") raw.gatewayUrl = take(arg, i++);
    else if (arg === "--postage-batch-id") raw.postageBatchId = take(arg, i++);
    else if (arg === "--auth-token-file") raw.authTokenFile = assertAbsPath(take(arg, i++));
    else if (arg === "--min-depth") raw.minDepth = assertPositiveInt(take(arg, i++));
    else if (arg === "--min-ttl-seconds") raw.minTtlSeconds = assertPositiveInt(take(arg, i++));
    else if (arg === "--max-utilization") raw.maxUtilization = assertUnitFloat(take(arg, i++));
    else if (arg === "--public-url") raw.publicBaseUrl = take(arg, i++);
    else if (arg === "--post-id") raw.postId = take(arg, i++);
    else if (arg === "--expected-state") {
      const v = take(arg, i++);
      if (!VALID_STATES.has(v)) throw new Error("invalid_cli_arguments");
      raw.expectedState = v;
    } else if (arg === "--allow-loopback-http-for-test") {
      if (allowLoopbackHttpForTest) throw new Error("invalid_cli_arguments");
      allowLoopbackHttpForTest = true;
    } else throw new Error("invalid_cli_arguments");
  }
  const mode = raw.mode as LivePreflightMode | undefined;
  if (!mode) throw new Error("invalid_cli_arguments");
  const allowedByMode: Record<LivePreflightMode, Set<string>> = {
    "install-check": new Set(["--mode", "--output", "--graph", "--migration-plan", "--release-manifest", "--max-maintenance-interval"]),
    "swarm-check": new Set(["--mode", "--output", "--node-url", "--gateway-url", "--postage-batch-id", "--auth-token-file", "--min-depth", "--min-ttl-seconds", "--max-utilization"]),
    "readback-check": new Set(["--mode", "--output", "--public-url", "--gateway-url", "--post-id", "--expected-state"]),
  };
  for (const flag of seen) if (!allowedByMode[mode].has(flag)) throw new Error("invalid_cli_arguments");
  if (mode === "install-check" && (!raw.graphFile || allowLoopbackHttpForTest)) throw new Error("invalid_cli_arguments");
  if (mode === "swarm-check" && (!raw.nodeUrl || !raw.postageBatchId)) throw new Error("invalid_cli_arguments");
  if (mode === "readback-check" && (!raw.publicBaseUrl || !raw.postId || !raw.expectedState)) throw new Error("invalid_cli_arguments");
  return { ...raw, mode, allowLoopbackHttpForTest } as unknown as ParsedLivePreflightCliArgs;
}

async function writeExclusivePrivateOutput(outputFile: string, body: string): Promise<void> {
  const handle = await open(outputFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(Buffer.from(body, "utf8"));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function main(): Promise<void> {
  let parsed: ParsedLivePreflightCliArgs;
  try {
    parsed = parseLivePreflightCliArgs(process.argv.slice(2));
  } catch (err) {
    const code = err instanceof Error && err.message === "ambient_node_loader_refused"
      ? "ambient_node_loader_refused" : "invalid_cli_arguments";
    process.stdout.write(JSON.stringify({ ok: false, code, stage: "cli" }) + "\n");
    process.exitCode = 1;
    return;
  }
  try {
    const report: LivePreflightReport =
      parsed.mode === "install-check"
        ? await inspectInstalledLiveReadiness({
            graphFile: parsed.graphFile!,
            ...(parsed.migrationPlanFile !== undefined ? { migrationPlanFile: parsed.migrationPlanFile } : {}),
            ...(parsed.releaseManifestFile !== undefined ? { releaseManifestFile: parsed.releaseManifestFile } : {}),
            ...(parsed.maxMaintenanceIntervalSeconds !== undefined ? { maxMaintenanceIntervalSeconds: parsed.maxMaintenanceIntervalSeconds } : {}),
          })
        : parsed.mode === "swarm-check"
          ? await inspectSwarmNodeAndPostage({
              nodeUrl: parsed.nodeUrl!, postageBatchId: parsed.postageBatchId!,
              ...(parsed.gatewayUrl !== undefined ? { gatewayUrl: parsed.gatewayUrl } : {}),
              ...(parsed.authTokenFile !== undefined ? { authTokenFile: parsed.authTokenFile } : {}),
              ...(parsed.minDepth !== undefined ? { minDepth: parsed.minDepth } : {}),
              ...(parsed.minTtlSeconds !== undefined ? { minTtlSeconds: parsed.minTtlSeconds } : {}),
              ...(parsed.maxUtilization !== undefined ? { maxUtilization: parsed.maxUtilization } : {}),
              allowLoopbackHttpForTest: parsed.allowLoopbackHttpForTest,
            })
          : await verifyLiveBroadcastReadback({
              publicBaseUrl: parsed.publicBaseUrl!, postId: parsed.postId!, expectedState: parsed.expectedState!,
              ...(parsed.gatewayUrl !== undefined ? { gatewayUrl: parsed.gatewayUrl } : {}),
              allowLoopbackHttpForTest: parsed.allowLoopbackHttpForTest,
            });
    const serialized = JSON.stringify(report, null, 2) + "\n";
    if (parsed.outputFile) await writeExclusivePrivateOutput(parsed.outputFile, serialized);
    process.stdout.write(serialized);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, code: "preflight_execution_failed", stage: "cli" }) + "\n");
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
