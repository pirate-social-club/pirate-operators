// Standalone V5 TLD refresh and pause runner.
//
// Checks ALL enrolled TLDs (from `claimsDbPath` and/or `tlds`) immediately on startup and
// on each bounded interval (default 300s):
//  1. Checks confirmed Handshake loss for `pauseNamespace` FIRST on every cycle,
//     completely independently of DNS health and the refresh window.
//  2. Surfaces an `owner_warning` (never pausing) when `names-v5=` TXT is missing/unreadable
//     with < 144 confirmations.
//  3. Refreshes well before the 30-day authority window ends — including while `issuanceEnabled` is false.
//  4. Mainnet (chainId 4326) is strictly calldata-only: refuses `--execute` and private keys
//     and emits verified `pauseNamespace`/`refreshNamespace` calldata for operator broadcast.
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { collectCheckerQuorumV5 } from "../packages/community-names/hns-binding.ts";
import {
  executePlannedRegistryActions,
  planTldPauseV5,
  planTldRefreshV5,
  type PlannedRegistryAction,
  type TldPausePlanV5,
  type TldRefreshPlanV5,
} from "../packages/community-names/tld-admission.ts";
import { openReadOnlyClaimsDb } from "../packages/community-names/tld-store.ts";
import { isCanonicalTldLabel, requireNonzeroBytes32 } from "../packages/community-names/v4-codec.ts";
import {
  parseSharedRegistrySourceV4,
  sharedSourceSha256V4,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";
import { DEFAULT_MAX_SOURCE_AGE_SECONDS } from "./pirate-zone-sync-runner.ts";

export const DEFAULT_REFRESH_RUNNER_INTERVAL_SECONDS = 300;

export interface TldRefreshEntryConfig {
  tld: string;
  renewBeforeExpirySeconds?: bigint;
}

export interface TldRefreshRunnerConfig {
  mode: "once" | "interval";
  intervalSeconds: number;
  rpcUrl: string;
  source: SharedRegistrySourceV4;
  expectedSourceSha256: string;
  maxSourceAgeSeconds: number;
  checkerUrls: string[];
  checkerTimeoutMs?: number;
  /** Expected community ID when reading enrolled TLDs from `claimsDbPath`. */
  communityId?: Hex;
  /** Optional SQLite claims DB path; all enrolled TLDs from `pirate_v4_tlds` are checked on every cycle. */
  claimsDbPath?: string;
  tlds: TldRefreshEntryConfig[];
}

export interface TldRefreshCycleItem {
  tld: string;
  status:
    | "pause_ready"
    | "paused_executed"
    | "already_paused"
    | "owner_warning"
    | "refresh_ready"
    | "refreshed_executed"
    | "fresh"
    | "waiting"
    | "no_quorum"
    | "blocked"
    | "waiting_fresh_source"
    | "error";
  pausePlan?: TldPausePlanV5;
  refreshPlan?: TldRefreshPlanV5;
  transactionHash?: Hex;
  ownerWarning?: TldPausePlanV5["ownerWarning"];
  error?: string;
}

export function parseRefreshRunnerConfig(raw: unknown): TldRefreshRunnerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_config: config must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const mode = (obj.mode ?? "once") as "once" | "interval";
  if (mode !== "once" && mode !== "interval") {
    throw new Error("invalid_config: mode must be 'once' or 'interval'");
  }
  const intervalSeconds = Number(obj.intervalSeconds ?? DEFAULT_REFRESH_RUNNER_INTERVAL_SECONDS);
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 10 || intervalSeconds > 86_400) {
    throw new Error("invalid_config: intervalSeconds must be between 10 and 86400");
  }
  const source = parseSharedRegistrySourceV4(obj.source);
  const expectedSourceSha256 = sharedSourceSha256V4(source);
  const rpcUrl = String(obj.rpcUrl ?? "").trim();
  if (!rpcUrl) throw new Error("invalid_config: rpcUrl is required");
  const maxSourceAgeSeconds = Number(obj.maxSourceAgeSeconds ?? DEFAULT_MAX_SOURCE_AGE_SECONDS);
  if ((source.chainId === 6343 || source.chainId === 4326) && maxSourceAgeSeconds < DEFAULT_MAX_SOURCE_AGE_SECONDS) {
    throw new Error(`invalid_config: maxSourceAgeSeconds must be >= ${DEFAULT_MAX_SOURCE_AGE_SECONDS} on MegaETH`);
  }
  if (!Array.isArray(obj.checkerUrls) || obj.checkerUrls.length === 0) {
    throw new Error("invalid_config: checkerUrls must contain at least one checker URL");
  }
  const checkerUrls = obj.checkerUrls.map((u) => String(u ?? "").trim()).filter(Boolean);
  if (checkerUrls.length === 0) {
    throw new Error("invalid_config: checkerUrls must contain at least one non-empty URL");
  }
  const claimsDbPath =
    typeof obj.claimsDbPath === "string" && obj.claimsDbPath.trim().length > 0 ? obj.claimsDbPath.trim() : undefined;
  const communityId =
    obj.communityId === undefined
      ? undefined
      : (requireNonzeroBytes32(obj.communityId, "invalid_config"), String(obj.communityId).toLowerCase() as Hex);

  const tlds: TldRefreshEntryConfig[] = [];
  if (Array.isArray(obj.tlds)) {
    for (let idx = 0; idx < obj.tlds.length; idx++) {
      const item = obj.tlds[idx];
      if (typeof item === "string") {
        const tld = item.trim().toLowerCase();
        if (!isCanonicalTldLabel(tld)) throw new Error(`invalid_config: tlds[${idx}] invalid tld ${item}`);
        tlds.push({ tld });
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const e = item as Record<string, unknown>;
        const tld = String(e.tld ?? "").trim().toLowerCase();
        if (!isCanonicalTldLabel(tld)) throw new Error(`invalid_config: tlds[${idx}] invalid tld`);
        tlds.push({
          tld,
          ...(e.renewBeforeExpirySeconds !== undefined
            ? { renewBeforeExpirySeconds: BigInt(String(e.renewBeforeExpirySeconds)) }
            : {}),
        });
      } else {
        throw new Error(`invalid_config: tlds[${idx}] must be a string or object`);
      }
    }
  }
  if (tlds.length === 0 && !claimsDbPath) {
    throw new Error("invalid_config: provide at least one TLD in tlds or configure claimsDbPath");
  }
  return {
    mode,
    intervalSeconds,
    rpcUrl,
    source,
    expectedSourceSha256,
    maxSourceAgeSeconds,
    checkerUrls,
    ...(typeof obj.checkerTimeoutMs === "number" ? { checkerTimeoutMs: obj.checkerTimeoutMs } : {}),
    ...(communityId ? { communityId } : {}),
    ...(claimsDbPath ? { claimsDbPath } : {}),
    tlds,
  };
}

async function resolveEnrolledTlds(config: TldRefreshRunnerConfig): Promise<TldRefreshEntryConfig[]> {
  const byTld = new Map<string, TldRefreshEntryConfig>();
  for (const entry of config.tlds) {
    byTld.set(entry.tld, entry);
  }
  if (config.claimsDbPath) {
    const handle = openReadOnlyClaimsDb(config.claimsDbPath);
    try {
      handle.assertScopeMatches({
        ...(config.communityId ? { communityId: config.communityId } : {}),
        chainId: config.source.chainId,
        registry: config.source.registry,
        deploymentBlock: config.source.deployment.blockNumber,
      });
      const stored = handle.listTlds();
      for (const row of stored) {
        if (!byTld.has(row.tld)) {
          byTld.set(row.tld, { tld: row.tld });
        }
      }
    } finally {
      handle.close();
    }
  }
  return Array.from(byTld.values());
}

/** Run one V5 pause-and-refresh check across every enrolled TLD independently.
 * Checks confirmed Handshake loss for `pauseNamespace` FIRST on every TLD, completely
 * independently of DNS health and the refresh window, then checks `refreshNamespace`
 * (including when `issuanceEnabled` is false). */
export async function runTldRefreshCycle(options: {
  config: TldRefreshRunnerConfig;
  execute?: boolean;
  submitAction?: (action: PlannedRegistryAction) => Promise<Hex>;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  nowSeconds?: () => bigint;
  fetchImpl?: typeof fetch;
}): Promise<TldRefreshCycleItem[]> {
  const { config } = options;
  if (options.execute && config.source.chainId === 4326) {
    throw new Error("mainnet_execution_forbidden: mainnet refresh/pause runner only emits calldata for operator broadcast");
  }
  const getSourceOptions =
    options.sourceOptions ??
    (async (): Promise<SharedV4SourceOptions> => ({
      source: config.source,
      expectedSourceSha256: config.expectedSourceSha256,
      rpcUrl: config.rpcUrl,
      maxAgeSeconds: config.maxSourceAgeSeconds,
      cacheVerifiedDeployment: true,
      ...(options.nowSeconds ? { now: options.nowSeconds } : {}),
    }));

  const entries = await resolveEnrolledTlds(config);
  const results: TldRefreshCycleItem[] = [];

  for (const entry of entries) {
    try {
      const sourceOptions = await getSourceOptions();

      // 1. Check Pause FIRST, independent of DNS health and refresh window.
      const pausePlan = await planTldPauseV5(sourceOptions, {
        tld: entry.tld,
        collectPauseQuorum: () =>
          collectCheckerQuorumV5({
            sourceOptions,
            checkerUrls: config.checkerUrls,
            action: "pause",
            tld: entry.tld,
            timeoutMs: config.checkerTimeoutMs,
            nowSeconds: options.nowSeconds,
            fetchImpl: options.fetchImpl,
          }),
      });

      if (pausePlan.status === "already_paused") {
        results.push({ tld: entry.tld, status: "already_paused", pausePlan });
        continue;
      }
      if (pausePlan.status === "waiting_fresh_source") {
        results.push({ tld: entry.tld, status: "waiting_fresh_source", pausePlan });
        continue;
      }
      if (pausePlan.status === "blocked") {
        results.push({ tld: entry.tld, status: "blocked", pausePlan });
        continue;
      }
      if (pausePlan.status === "pause_ready") {
        let txHash: Hex | undefined;
        if (options.execute && pausePlan.actions.length > 0) {
          if (!options.submitAction) throw new Error("missing_submitter");
          const receipts = await executePlannedRegistryActions(pausePlan.actions, options.submitAction);
          txHash = receipts[0]?.transactionHash;
        }
        results.push({
          tld: entry.tld,
          status: txHash ? "paused_executed" : "pause_ready",
          pausePlan,
          ...(txHash ? { transactionHash: txHash } : {}),
        });
        continue;
      }

      // 2. No pause quorum: ALWAYS ask checkers for 30-day refresh (even if one checker was
      //    unreachable during pause check!). Checkers themselves refuse refresh if the binding
      //    is missing or invalid, so one unreachable checker never blocks a healthy 2-of-3 refresh.
      //    Keep any owner warning attached alongside the refresh result.
      const refreshPlan = await planTldRefreshV5(sourceOptions, {
        tld: entry.tld,
        ...(entry.renewBeforeExpirySeconds !== undefined
          ? { renewBeforeExpirySeconds: entry.renewBeforeExpirySeconds }
          : {}),
        collectRefreshQuorum: () =>
          collectCheckerQuorumV5({
            sourceOptions,
            checkerUrls: config.checkerUrls,
            action: "refresh",
            tld: entry.tld,
            timeoutMs: config.checkerTimeoutMs,
            nowSeconds: options.nowSeconds,
            fetchImpl: options.fetchImpl,
          }),
      });
      let txHash: Hex | undefined;
      if (options.execute && refreshPlan.status === "refresh_ready" && refreshPlan.actions.length > 0) {
        if (!options.submitAction) throw new Error("missing_submitter");
        const receipts = await executePlannedRegistryActions(refreshPlan.actions, options.submitAction);
        txHash = receipts[0]?.transactionHash;
      }
      const resolvedStatus = txHash
        ? "refreshed_executed"
        : refreshPlan.status === "refresh_ready"
          ? "refresh_ready"
          : refreshPlan.status === "paused"
            ? "already_paused"
            : pausePlan.status === "owner_warning"
              ? "owner_warning"
              : pausePlan.status === "waiting" && refreshPlan.status === "fresh"
                ? "waiting"
                : refreshPlan.status;
      results.push({
        tld: entry.tld,
        status: resolvedStatus,
        pausePlan,
        refreshPlan,
        ...(pausePlan.ownerWarning ? { ownerWarning: pausePlan.ownerWarning } : {}),
        ...(txHash ? { transactionHash: txHash } : {}),
      });
    } catch (error) {
      results.push({
        tld: entry.tld,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

export function isMainEntrypoint(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      once: { type: "boolean" },
      interval: { type: "string" },
      execute: { type: "boolean" },
    },
  });
  const configPath = values.config ?? process.env.PIRATE_REFRESH_CONFIG_PATH;
  if (!configPath) {
    throw new Error(
      "usage: node services/pirate-tld-refresh-runner.ts --config <path.json> [--once | --interval <sec>] [--execute]",
    );
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  if (process.env.PIRATE_CLAIMS_DB_PATH && !raw.claimsDbPath) {
    raw.claimsDbPath = process.env.PIRATE_CLAIMS_DB_PATH;
  }
  if (process.env.PIRATE_COMMUNITY_ID && raw.communityId === undefined) {
    raw.communityId = process.env.PIRATE_COMMUNITY_ID;
  }
  if (values.once) raw.mode = "once";
  if (values.interval) {
    raw.mode = "interval";
    raw.intervalSeconds = Number(values.interval);
  }
  const config = parseRefreshRunnerConfig(raw);
  if (config.claimsDbPath) {
    if (!config.communityId) {
      throw new Error("invalid_config: communityId is required when claimsDbPath is configured");
    }
    // Fail closed at startup on any claims DB scope mismatch or unreadable DB.
    const startupCheck = openReadOnlyClaimsDb(config.claimsDbPath);
    try {
      startupCheck.assertScopeMatches({
        communityId: config.communityId,
        chainId: config.source.chainId,
        registry: config.source.registry,
        deploymentBlock: config.source.deployment.blockNumber,
      });
    } finally {
      startupCheck.close();
    }
  }
  if (
    config.source.chainId === 4326 &&
    (values.execute || process.env.PIRATE_REGISTRY_SUBMITTER_KEY || process.env.PIRATE_REGISTRY_REFRESHER_KEY)
  ) {
    throw new Error("mainnet_execution_forbidden: mainnet refresh/pause runner does not accept --execute or env keys");
  }

  let submitAction: ((action: PlannedRegistryAction) => Promise<Hex>) | undefined;
  if (values.execute) {
    const key = (process.env.PIRATE_REGISTRY_SUBMITTER_KEY ?? process.env.PIRATE_REGISTRY_REFRESHER_KEY) as
      | Hex
      | undefined;
    if (!key) {
      throw new Error(
        "missing_submitter_key: set PIRATE_REGISTRY_SUBMITTER_KEY (or PIRATE_REGISTRY_REFRESHER_KEY) when using --execute",
      );
    }
    const chain = defineChain({
      id: config.source.chainId,
      name: `pirate-chain-${config.source.chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [config.rpcUrl] } },
    });
    const publicClient = createPublicClient({ chain, transport: http(config.rpcUrl, { retryCount: 0 }) });
    const wallet = createWalletClient({ chain, account: privateKeyToAccount(key), transport: http(config.rpcUrl) });
    submitAction = async (action) => {
      const hash = await wallet.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`registry_tx_reverted: ${action.functionName} (${hash})`);
      return hash;
    };
  }

  const formatJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
  const emitCycle = async () => {
    const items = await runTldRefreshCycle({ config, execute: Boolean(values.execute), submitAction });
    process.stdout.write(`${formatJson({ event: "tld_refresh_cycle", execute: Boolean(values.execute), items })}\n`);
    return items;
  };

  if (config.mode === "once") {
    const items = await emitCycle();
    if (items.some((i) => i.status === "blocked" || i.status === "error")) process.exitCode = 1;
    return;
  }

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  while (!stopped) {
    await emitCycle();
    if (stopped) break;
    await new Promise<void>((r) => {
      timer = setTimeout(r, config.intervalSeconds * 1000);
    });
  }
}

if (isMainEntrypoint()) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
