// Thin operator CLI for end-to-end Handshake entrance reconciliation and
// read-only verification against PowerDNS, UDP/TCP DNSSEC/TLSA, and Caddy.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import {
  parseHnsAnchoredCustodyPlan,
  type HnsAnchoredCustodyPlan,
} from "../deploy/linux/hns-custody-gather.ts";
import {
  buildAnchoredCustodyOptionsFromPlan,
  custodyChallengeJournalPathForPlan,
  HnsEntranceJoinError,
  readHnsCustodyChallengeJournal,
  reconcileAndVerifyHnsEntrance,
  verifyJoinedHnsEntrance,
  type HnsEntranceAnchoredCustodyHooks,
  type HnsEntranceCustodyEvidenceInput,
  type HnsEntranceDnsAuthority,
  type HnsEntranceE2eReceipt,
  type HnsEntranceReconcileSummary,
} from "../deploy/linux/hns-entrance-join.ts";
import {
  hnsRedirectEntranceFrom,
  type HnsRedirectEntrance,
  type VerifyHnsRedirectEntranceOptions,
} from "../deploy/linux/hns-redirect-entrance.ts";
import { exact, integer, object, text } from "../packages/community/common.ts";
import { parseEntranceHostname } from "../packages/community-names/hns-entrance-records.ts";
import { PowerDnsClient } from "../packages/community-names/pirate-zone-publisher.ts";

export const HNS_ENTRANCE_PLAN_SCHEMA = "pirate.hns-entrance-plan/1" as const;

export type HnsEntranceCliMode = "verify" | "reconcile-and-verify";

export interface HnsEntrancePdnsPlan {
  apiBaseUrl: string;
  authEnvVar: string;
  serverId?: string;
}

export interface HnsEntranceCliVerifyOptionsPlan {
  connectHost?: string;
  connectPort?: number;
  destinationCaFile?: string;
  destinationConnectHost?: string;
  timeoutMs?: number;
}

export interface HnsEntrancePlan {
  schema: typeof HNS_ENTRANCE_PLAN_SCHEMA;
  entrance: HnsRedirectEntrance;
  pdns?: HnsEntrancePdnsPlan;
  dnsAuthority: HnsEntranceDnsAuthority;
  /** Path to raw Handshake custody proof input JSON verified in-process via G3. */
  custodyEvidenceFile?: string;
  /** Tool-anchored single-run Handshake custody gatherer config (mutually exclusive with custodyEvidenceFile). */
  anchoredCustody?: HnsAnchoredCustodyPlan;
  /** Explicit IPv4 expectations (pass `[]` for IPv6-only). */
  expectedIpv4: string[];
  /** Explicit IPv6 expectations (pass `[]` for IPv4-only). */
  expectedIpv6: string[];
  ttl?: number;
  rotationCertFiles?: string[];
  minRrsigMarginSeconds?: number;
  minCertRemainingValidityMs?: number;
  maxConcurrentRetries?: number;
  verifyOptions?: HnsEntranceCliVerifyOptionsPlan;
}

export type HnsEntranceCliCustodyHooks = HnsEntranceAnchoredCustodyHooks;

export interface HnsEntranceCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  receipt?: Readonly<HnsEntranceE2eReceipt>;
  reconcile?: HnsEntranceReconcileSummary | null;
}

const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const LOOPBACK_PDNS_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function parseStringList(value: unknown, code: string): string[] {
  assert(Array.isArray(value), code);
  return value.map((item) => {
    const entry = text(item, 256).trim();
    assert(entry.length > 0, code);
    return entry;
  });
}

function parseCanonicalFilePath(value: unknown, code: string): string {
  const filePath = text(value, 1024).trim();
  assert(
    isAbsolute(filePath) &&
      normalize(filePath) === filePath &&
      filePath !== "/" &&
      !/[\x00-\x1f\x7f]/.test(filePath),
    code,
  );
  return filePath;
}

function parsePdnsPlan(value: unknown): HnsEntrancePdnsPlan {
  const row = object(value);
  const allowedKeys = [
    "apiBaseUrl",
    "authEnvVar",
    ...(Object.hasOwn(row, "serverId") ? ["serverId"] : []),
  ];
  exact(row, allowedKeys);
  const apiBaseUrl = text(row.apiBaseUrl, 512).trim();
  const parsedUrl = new URL(apiBaseUrl);
  const host = parsedUrl.hostname.toLowerCase();
  const allowedScheme =
    parsedUrl.protocol === "https:" ||
    (parsedUrl.protocol === "http:" && LOOPBACK_PDNS_HOSTS.has(host));
  assert(
    allowedScheme &&
      !parsedUrl.username &&
      !parsedUrl.password &&
      !parsedUrl.search &&
      !parsedUrl.hash &&
      !apiBaseUrl.includes("?") &&
      !apiBaseUrl.includes("#"),
    "hns_entrance_plan_pdns_url_invalid",
  );
  const authEnvVar = text(row.authEnvVar, 64).trim();
  assert(
    ENV_VAR_PATTERN.test(authEnvVar),
    "hns_entrance_plan_pdns_env_var_invalid",
  );
  const serverId = Object.hasOwn(row, "serverId")
    ? text(row.serverId, 128).trim()
    : undefined;
  if (serverId !== undefined) {
    assert(serverId.length > 0, "hns_entrance_plan_pdns_server_id_invalid");
  }
  return {
    apiBaseUrl,
    authEnvVar,
    ...(serverId !== undefined ? { serverId } : {}),
  };
}

function parseVerifyOptionsPlan(value: unknown): HnsEntranceCliVerifyOptionsPlan {
  const row = object(value);
  const optionalKeys = ["connectHost", "connectPort", "destinationCaFile", "destinationConnectHost", "timeoutMs"];
  exact(row, optionalKeys.filter((k) => Object.hasOwn(row, k)));
  const out: HnsEntranceCliVerifyOptionsPlan = {};
  if (Object.hasOwn(row, "connectHost")) {
    out.connectHost = text(row.connectHost, 256).trim();
    assert(out.connectHost.length > 0, "hns_entrance_plan_verify_opt_invalid");
  }
  if (Object.hasOwn(row, "connectPort")) out.connectPort = integer(row.connectPort, 1, 65535);
  if (Object.hasOwn(row, "destinationCaFile")) {
    out.destinationCaFile = text(row.destinationCaFile, 1024).trim();
    assert(out.destinationCaFile.length > 0, "hns_entrance_plan_verify_opt_invalid");
  }
  if (Object.hasOwn(row, "destinationConnectHost")) {
    out.destinationConnectHost = text(row.destinationConnectHost, 256).trim();
    assert(out.destinationConnectHost.length > 0, "hns_entrance_plan_verify_opt_invalid");
  }
  if (Object.hasOwn(row, "timeoutMs")) out.timeoutMs = integer(row.timeoutMs, 100, 60000);
  return out;
}

export function parseHnsEntrancePlan(value: unknown): HnsEntrancePlan {
  const row = object(value);
  const optionalKeys = [
    "pdns", "custodyEvidenceFile", "anchoredCustody", "ttl", "rotationCertFiles",
    "minRrsigMarginSeconds", "minCertRemainingValidityMs", "maxConcurrentRetries", "verifyOptions",
  ];
  const expectedKeys = [
    "schema", "entrance", "dnsAuthority", "expectedIpv4", "expectedIpv6",
    ...optionalKeys.filter((k) => Object.hasOwn(row, k)),
  ];
  exact(row, expectedKeys);
  assert(row.schema === HNS_ENTRANCE_PLAN_SCHEMA, "unknown_hns_entrance_plan_schema");

  const hasFile = Object.hasOwn(row, "custodyEvidenceFile");
  const hasAnchored = Object.hasOwn(row, "anchoredCustody");
  assert(hasFile || hasAnchored, "hns_entrance_plan_custody_required");
  assert(!(hasFile && hasAnchored), "hns_entrance_plan_custody_ambiguous");

  const entrance = hnsRedirectEntranceFrom(row.entrance);
  const dnsRow = object(row.dnsAuthority);
  exact(dnsRow, ["host", "port"]);
  const dnsHost = text(dnsRow.host, 256).trim();
  assert(dnsHost.length > 0, "hns_entrance_plan_dns_host_invalid");
  const dnsAuthority: HnsEntranceDnsAuthority = { host: dnsHost, port: integer(dnsRow.port, 1, 65535) };

  const custodyEvidenceFile = hasFile
    ? parseCanonicalFilePath(row.custodyEvidenceFile, "hns_entrance_plan_custody_file_invalid")
    : undefined;
  const anchoredCustody = hasAnchored ? parseHnsAnchoredCustodyPlan(row.anchoredCustody) : undefined;
  const expectedIpv4 = parseStringList(row.expectedIpv4, "hns_entrance_plan_ipv4_invalid");
  const expectedIpv6 = parseStringList(row.expectedIpv6, "hns_entrance_plan_ipv6_invalid");
  assert(expectedIpv4.length > 0 || expectedIpv6.length > 0, "hns_entrance_plan_address_required");

  const pdns = Object.hasOwn(row, "pdns") ? parsePdnsPlan(row.pdns) : undefined;
  const ttl = Object.hasOwn(row, "ttl") ? integer(row.ttl, 1, 86400) : undefined;
  const rotationCertFiles = Object.hasOwn(row, "rotationCertFiles")
    ? parseStringList(row.rotationCertFiles, "hns_entrance_plan_rotation_certs_invalid")
    : undefined;
  const minRrsigMarginSeconds = Object.hasOwn(row, "minRrsigMarginSeconds")
    ? integer(row.minRrsigMarginSeconds, 0, 86400 * 30)
    : undefined;
  const minCertRemainingValidityMs = Object.hasOwn(row, "minCertRemainingValidityMs")
    ? integer(row.minCertRemainingValidityMs, 0, 86400 * 365 * 1000)
    : undefined;
  const maxConcurrentRetries = Object.hasOwn(row, "maxConcurrentRetries")
    ? integer(row.maxConcurrentRetries, 0, 5)
    : undefined;
  const verifyOptions = Object.hasOwn(row, "verifyOptions") ? parseVerifyOptionsPlan(row.verifyOptions) : undefined;

  return {
    schema: HNS_ENTRANCE_PLAN_SCHEMA,
    entrance,
    ...(pdns !== undefined ? { pdns } : {}),
    dnsAuthority,
    ...(custodyEvidenceFile !== undefined ? { custodyEvidenceFile } : {}),
    ...(anchoredCustody !== undefined ? { anchoredCustody } : {}),
    expectedIpv4,
    expectedIpv6,
    ...(ttl !== undefined ? { ttl } : {}),
    ...(rotationCertFiles !== undefined ? { rotationCertFiles } : {}),
    ...(minRrsigMarginSeconds !== undefined ? { minRrsigMarginSeconds } : {}),
    ...(minCertRemainingValidityMs !== undefined ? { minCertRemainingValidityMs } : {}),
    ...(maxConcurrentRetries !== undefined ? { maxConcurrentRetries } : {}),
    ...(verifyOptions !== undefined ? { verifyOptions } : {}),
  };
}

function parseCliArgs(argv: readonly string[]): {
  mode: HnsEntranceCliMode;
  planFile: string;
} {
  let mode: string | undefined;
  let planFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    assert(flag.startsWith("--"), `hns_entrance_cli_unexpected_arg:${flag}`);
    assert(
      value !== undefined && !value.startsWith("--"),
      `hns_entrance_cli_missing_value:${flag}`,
    );
    i += 1;
    if (flag === "--mode") mode = value;
    else if (flag === "--plan") planFile = value;
    else throw new Error(`hns_entrance_cli_unknown_option:${flag}`);
  }
  assert(
    mode === "verify" || mode === "reconcile-and-verify",
    "hns_entrance_cli_invalid_mode",
  );
  assert(
    typeof planFile === "string" && planFile.length > 0,
    "hns_entrance_cli_plan_required",
  );
  return { mode, planFile };
}

function makePowerDnsClient(pdnsPlan: HnsEntrancePdnsPlan, authValue: string): PowerDnsClient {
  return new PowerDnsClient({
    apiBaseUrl: pdnsPlan.apiBaseUrl,
    apiKey: authValue,
    ...(pdnsPlan.serverId !== undefined ? { serverId: pdnsPlan.serverId } : {}),
  });
}

async function resolveVerifyOptions(
  planOpt: HnsEntranceCliVerifyOptionsPlan | undefined,
): Promise<VerifyHnsRedirectEntranceOptions | undefined> {
  if (!planOpt) return undefined;
  const destinationCa = planOpt.destinationCaFile
    ? await readFile(planOpt.destinationCaFile)
    : undefined;
  return {
    ...(planOpt.connectHost !== undefined
      ? { connectHost: planOpt.connectHost }
      : {}),
    ...(planOpt.connectPort !== undefined
      ? { connectPort: planOpt.connectPort }
      : {}),
    ...(destinationCa !== undefined ? { destinationCa } : {}),
    ...(planOpt.destinationConnectHost !== undefined
      ? { destinationConnectHost: planOpt.destinationConnectHost }
      : {}),
    ...(planOpt.timeoutMs !== undefined ? { timeoutMs: planOpt.timeoutMs } : {}),
  };
}

function conciseErrorCode(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim().split(/\r?\n/, 1)[0]!;
  }
  return "hns_entrance_cli_failed";
}

export async function runHnsEntranceCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  hooks?: HnsEntranceCliCustodyHooks,
): Promise<HnsEntranceCliResult> {
  let parsedArgs: { mode: HnsEntranceCliMode; planFile: string };
  try {
    parsedArgs = parseCliArgs(argv);
  } catch (error) {
    return { exitCode: 2, stdout: "", stderr: `${conciseErrorCode(error)}\n` };
  }

  try {
    const rawPlan = await readFile(parsedArgs.planFile, "utf8");
    const plan = parseHnsEntrancePlan(JSON.parse(rawPlan) as unknown);
    const verifyOptions = await resolveVerifyOptions(plan.verifyOptions);

    let receipt: Readonly<HnsEntranceE2eReceipt>;
    if (parsedArgs.mode === "verify") {
      assert(plan.anchoredCustody === undefined, "hns_entrance_verify_readonly_anchored_disallowed");
      const custodyEvidence = JSON.parse(
        await readFile(plan.custodyEvidenceFile!, "utf8"),
      ) as HnsEntranceCustodyEvidenceInput;
      receipt = await verifyJoinedHnsEntrance({
        entrance: plan.entrance,
        rotationCertFiles: plan.rotationCertFiles,
        dnsAuthority: plan.dnsAuthority,
        custodyEvidence,
        expectedIpv4: plan.expectedIpv4,
        expectedIpv6: plan.expectedIpv6,
        verifyOptions,
        minRrsigMarginSeconds: plan.minRrsigMarginSeconds,
        minCertRemainingValidityMs: plan.minCertRemainingValidityMs,
      });
    } else {
      assert(plan.pdns !== undefined, "hns_entrance_plan_pdns_required");
      const authValue = env[plan.pdns.authEnvVar]?.trim();
      assert(typeof authValue === "string" && authValue.length > 0, `hns_entrance_pdns_env_missing:${plan.pdns.authEnvVar}`);
      const pdns = makePowerDnsClient(plan.pdns, authValue);
      let retainChallengePdns: { pdns: PowerDnsClient; expectedZone: string; ttl?: number; journalFile?: string } | undefined;
      if (plan.anchoredCustody?.mode === "retain") {
        const expectedZone = parseEntranceHostname(plan.entrance.hnsHostname).zone;
        const journalFile = custodyChallengeJournalPathForPlan(parsedArgs.planFile);
        if (!hooks?.publishChallenge) await readHnsCustodyChallengeJournal(journalFile, expectedZone);
        retainChallengePdns = { pdns, expectedZone, journalFile, ...(plan.ttl !== undefined ? { ttl: plan.ttl } : {}) };
      }
      const custodyArgs = plan.anchoredCustody
        ? { anchoredCustody: buildAnchoredCustodyOptionsFromPlan(plan.anchoredCustody, env, hooks, retainChallengePdns) }
        : { custodyEvidence: JSON.parse(await readFile(plan.custodyEvidenceFile!, "utf8")) as HnsEntranceCustodyEvidenceInput };
      receipt = await reconcileAndVerifyHnsEntrance({
        entrance: plan.entrance,
        rotationCertFiles: plan.rotationCertFiles,
        pdns,
        ipv4Addresses: plan.expectedIpv4,
        ipv6Addresses: plan.expectedIpv6,
        ttl: plan.ttl,
        dnsAuthority: plan.dnsAuthority,
        ...custodyArgs,
        expectedIpv4: plan.expectedIpv4,
        expectedIpv6: plan.expectedIpv6,
        verifyOptions,
        minRrsigMarginSeconds: plan.minRrsigMarginSeconds,
        minCertRemainingValidityMs: plan.minCertRemainingValidityMs,
        maxConcurrentRetries: plan.maxConcurrentRetries,
      });
    }

    const warningLines = receipt.reconcile?.warnings ?? [];
    const stderr =
      warningLines.length > 0
        ? `${warningLines.map((w) => `warning:${w}`).join("\n")}\n`
        : "";
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(receipt, null, 2)}\n`,
      stderr,
      receipt,
    };
  } catch (error) {
    const reconcile =
      error instanceof HnsEntranceJoinError ? error.reconcile : undefined;
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${conciseErrorCode(error)}\n`,
      ...(reconcile !== undefined ? { reconcile } : {}),
    };
  }
}

if (import.meta.main) {
  const result = await runHnsEntranceCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
