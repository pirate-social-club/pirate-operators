// Standalone 30-day TLD attestation refresh runner.
//
// Runtime requirements (needed to decide where this service runs):
//  1. A synced Handshake node (`hsd.nodeUrl` + optional `PIRATE_HSD_API_KEY`) to read
//     the TLD owner bech32 address, NS targets, glue, DS records, and remaining HNS blocks.
//  2. Network access to the authoritative DNS server endpoints to verify live DNSSEC RRSIGs.
//  3. An EVM RPC endpoint for SharedNameRegistryV4 safe-block reads.
//  4. For non-mainnet `--execute`: the registry `refresher` private key (`PIRATE_REGISTRY_REFRESHER_KEY`).
//     On mainnet (chainId 4326), this program refuses `--execute` and env private keys and ONLY
//     outputs verified `refreshNamespace` calldata for external/hardware signing.
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import { probeAuthoritativeZoneHealth } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  executePlannedRegistryActions,
  observeHsdTldHolder,
  planTldRefresh,
  type PlannedRegistryAction,
  type TldRefreshPlan,
} from "../packages/community-names/tld-admission.ts";
import {
  parseSharedRegistrySourceV4,
  sharedSourceSha256V4,
  type SharedRegistrySourceV4,
} from "../packages/community-names/v4-source.ts";
import { DEFAULT_MAX_SOURCE_AGE_SECONDS } from "./pirate-zone-sync-runner.ts";

export interface TldRefreshEntryConfig {
  tld: string;
  expectedAuthorizationHash: Hex;
  expectedHolderAddress: string;
  expectedNsTargets: string[];
  expectedGlueAddresses: string[];
  authorityEndpoints: Array<{ host: string; port: number; delegatedAddress?: string }>;
  allowLocalForwardingOverride?: boolean;
  renewBeforeExpirySeconds?: bigint;
  refreshLifetimeSeconds?: bigint;
}

export interface TldRefreshRunnerConfig {
  mode: "once" | "interval";
  intervalSeconds: number;
  rpcUrl: string;
  source: SharedRegistrySourceV4;
  expectedSourceSha256: string;
  maxSourceAgeSeconds: number;
  hsd: { nodeUrl: string; apiKey?: string; expectedNetwork: "main" | "regtest" };
  tlds: TldRefreshEntryConfig[];
}

export interface TldRefreshCycleItem {
  tld: string;
  status: TldRefreshPlan["status"] | "error";
  plan?: TldRefreshPlan;
  transactionHash?: Hex;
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
  const intervalSeconds = Number(obj.intervalSeconds ?? 3600);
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
  const hsdRaw = obj.hsd as Record<string, unknown> | undefined;
  if (!hsdRaw || typeof hsdRaw.nodeUrl !== "string" || (hsdRaw.expectedNetwork !== "main" && hsdRaw.expectedNetwork !== "regtest")) {
    throw new Error("invalid_config: hsd { nodeUrl, expectedNetwork } is required");
  }
  if (!Array.isArray(obj.tlds) || obj.tlds.length === 0) {
    throw new Error("invalid_config: tlds must contain at least one TLD entry");
  }
  const tlds: TldRefreshEntryConfig[] = obj.tlds.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`invalid_config: tlds[${idx}] must be an object`);
    }
    const e = item as Record<string, unknown>;
    const tld = String(e.tld ?? "").trim().toLowerCase();
    const expectedHolderAddress = String(e.expectedHolderAddress ?? e.expectedHolderId ?? "").trim().toLowerCase();
    if (!tld || !expectedHolderAddress) {
      throw new Error(`invalid_config: tlds[${idx}] requires tld and expectedHolderAddress`);
    }
    return {
      tld,
      expectedAuthorizationHash: e.expectedAuthorizationHash as Hex,
      expectedHolderAddress,
      expectedNsTargets: Array.isArray(e.expectedNsTargets) ? e.expectedNsTargets.map(String) : [],
      expectedGlueAddresses: Array.isArray(e.expectedGlueAddresses) ? e.expectedGlueAddresses.map(String) : [],
      authorityEndpoints: (e.authorityEndpoints as TldRefreshEntryConfig["authorityEndpoints"]) ?? [],
      ...(e.allowLocalForwardingOverride !== undefined
        ? { allowLocalForwardingOverride: Boolean(e.allowLocalForwardingOverride) }
        : {}),
      ...(e.renewBeforeExpirySeconds !== undefined
        ? { renewBeforeExpirySeconds: BigInt(String(e.renewBeforeExpirySeconds)) }
        : {}),
      ...(e.refreshLifetimeSeconds !== undefined
        ? { refreshLifetimeSeconds: BigInt(String(e.refreshLifetimeSeconds)) }
        : {}),
    };
  });
  return {
    mode,
    intervalSeconds,
    rpcUrl,
    source,
    expectedSourceSha256,
    maxSourceAgeSeconds,
    hsd: {
      nodeUrl: hsdRaw.nodeUrl,
      ...(typeof hsdRaw.apiKey === "string" ? { apiKey: hsdRaw.apiKey } : {}),
      expectedNetwork: hsdRaw.expectedNetwork,
    },
    tlds,
  };
}

/** Run one 30-day refresh check across every configured TLD independently. */
export async function runTldRefreshCycle(options: {
  config: TldRefreshRunnerConfig;
  execute?: boolean;
  submitAction?: (action: PlannedRegistryAction) => Promise<Hex>;
  nowSeconds?: () => number;
}): Promise<TldRefreshCycleItem[]> {
  const { config } = options;
  if (options.execute && config.source.chainId === 4326) {
    throw new Error("mainnet_execution_forbidden: mainnet refresh runner only emits calldata for external signing");
  }
  const hsd = new HsdRpcClient({
    nodeUrl: config.hsd.nodeUrl,
    ...(config.hsd.apiKey ? { apiKey: config.hsd.apiKey } : {}),
    expectedNetwork: config.hsd.expectedNetwork,
  });
  const nowSec = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const sourceOptions = {
    source: config.source,
    expectedSourceSha256: config.expectedSourceSha256,
    rpcUrl: config.rpcUrl,
    maxAgeSeconds: config.maxSourceAgeSeconds,
    cacheVerifiedDeployment: true,
  };

  const results: TldRefreshCycleItem[] = [];
  for (const entry of config.tlds) {
    try {
      const [parentObservation, holder, zoneHealth] = await Promise.all([
        hsd.observeParent(entry.tld, nowSec),
        observeHsdTldHolder(hsd, entry.tld),
        probeAuthoritativeZoneHealth({
          endpoints: entry.authorityEndpoints,
          allowLocalForwardingOverride: entry.allowLocalForwardingOverride,
          zone: `${entry.tld}.`,
          requiredPayloads: [{ name: `${entry.tld}.`, type: "NS" }],
          nowSeconds: nowSec,
        }),
      ]);
      const plan = await planTldRefresh(sourceOptions, {
        tld: entry.tld,
        network: config.hsd.expectedNetwork,
        expectedAuthorizationHash: entry.expectedAuthorizationHash,
        expectedHolderId: entry.expectedHolderAddress,
        observedHolderId: holder?.holderAddress ?? null,
        expectedNsTargets: entry.expectedNsTargets,
        expectedGlueAddresses: entry.expectedGlueAddresses,
        parentObservation,
        zoneHealth,
        ...(entry.renewBeforeExpirySeconds !== undefined
          ? { renewBeforeExpirySeconds: entry.renewBeforeExpirySeconds }
          : {}),
        ...(entry.refreshLifetimeSeconds !== undefined
          ? { refreshLifetimeSeconds: entry.refreshLifetimeSeconds }
          : {}),
      });
      let txHash: Hex | undefined;
      if (options.execute && plan.status === "refresh_ready" && plan.actions.length > 0) {
        if (!options.submitAction) throw new Error("missing_refresher_submitter");
        const receipts = await executePlannedRegistryActions(plan.actions, options.submitAction);
        txHash = receipts[0]?.transactionHash;
      }
      results.push({
        tld: entry.tld,
        status: plan.status,
        plan,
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
  if (values.once) raw.mode = "once";
  if (values.interval) {
    raw.mode = "interval";
    raw.intervalSeconds = Number(values.interval);
  }
  if (raw.hsd && typeof raw.hsd === "object" && !Array.isArray(raw.hsd) && process.env.PIRATE_HSD_API_KEY) {
    raw.hsd = { ...(raw.hsd as Record<string, unknown>), apiKey: process.env.PIRATE_HSD_API_KEY };
  }
  const config = parseRefreshRunnerConfig(raw);
  if (config.source.chainId === 4326 && (values.execute || process.env.PIRATE_REGISTRY_REFRESHER_KEY)) {
    throw new Error("mainnet_execution_forbidden: mainnet refresh runner does not accept --execute or env keys");
  }

  let submitAction: ((action: PlannedRegistryAction) => Promise<Hex>) | undefined;
  if (values.execute) {
    const key = process.env.PIRATE_REGISTRY_REFRESHER_KEY as Hex | undefined;
    if (!key) throw new Error("missing_refresher_key: set PIRATE_REGISTRY_REFRESHER_KEY when using --execute");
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
      if (receipt.status !== "success") throw new Error(`refresh_tx_reverted: ${hash}`);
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
