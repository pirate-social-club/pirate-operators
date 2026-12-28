// Idempotent CLI for SharedNameRegistryV4 TLD admission, 30-day attestation refresh,
// and safe pre-cutover verification when moving a TLD that carries `club.<tld>`.
// Dry-run by default across ALL subcommands (including `prepare-move` — zero writes to DNS or chain).
// Execution requires `--execute` and is unconditionally forbidden on mainnet (chainId 4326),
// where this tool only prints verified calldata for offline/hardware signing and refuses mainnet admin keys in env.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import { PowerDnsClient, probeAuthoritativeZoneHealth } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  executePlannedRegistryActions,
  observeHsdTldHolder,
  planTldAdmission,
  planTldRefresh,
  prepareLiveTldMove,
  prepareNewTldZone,
  type HnsContinuityVerificationInput,
  type PlannedRegistryAction,
  type RegistryCallerRole,
} from "../packages/community-names/tld-admission.ts";
import { parseSharedRegistrySourceV4, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { DEFAULT_MAX_SOURCE_AGE_SECONDS } from "../services/pirate-zone-sync-runner.ts";

function jsonStringifyBigInt(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}

function makeRoleSubmitter(opts: {
  chainId: number;
  rpcUrl: string;
  keys: Partial<Record<RegistryCallerRole, Hex>>;
}) {
  const chain = defineChain({
    id: opts.chainId,
    name: `pirate-chain-${opts.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [opts.rpcUrl] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(opts.rpcUrl, { retryCount: 0 }) });
  return async (action: PlannedRegistryAction): Promise<Hex> => {
    const key = opts.keys[action.callerRole] ?? (action.callerRole === "refresher" ? opts.keys.admin : undefined);
    if (!key) {
      throw new Error(`missing_private_key_for_role: ${action.callerRole}`);
    }
    const account = privateKeyToAccount(key);
    const wallet = createWalletClient({ chain, account, transport: http(opts.rpcUrl) });
    const hash = await wallet.sendTransaction({
      to: action.to,
      data: action.calldata,
      value: 0n,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      throw new Error(`registry_tx_reverted: ${action.functionName} (${hash})`);
    }
    return hash;
  };
}

async function observeHnsForCli(raw: Record<string, unknown>, tld: string): Promise<HnsContinuityVerificationInput> {
  const hsdRaw = raw.hsd as { nodeUrl?: string; apiKey?: string; expectedNetwork?: string } | undefined;
  if (!hsdRaw || typeof hsdRaw.nodeUrl !== "string" || (hsdRaw.expectedNetwork !== "main" && hsdRaw.expectedNetwork !== "regtest")) {
    throw new Error("invalid_config: hsd { nodeUrl, expectedNetwork } is required to verify Handshake ownership before admission or refresh");
  }
  if (!Array.isArray(raw.authorityEndpoints) || raw.authorityEndpoints.length === 0) {
    throw new Error("invalid_config: authorityEndpoints is required to verify live authoritative DNSSEC");
  }
  const hsd = new HsdRpcClient({
    nodeUrl: hsdRaw.nodeUrl,
    apiKey: process.env.PIRATE_HSD_API_KEY ?? hsdRaw.apiKey,
    expectedNetwork: hsdRaw.expectedNetwork,
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const [parentObservation, holder, zoneHealth] = await Promise.all([
    hsd.observeParent(tld, nowSec),
    observeHsdTldHolder(hsd, tld),
    probeAuthoritativeZoneHealth({
      endpoints: raw.authorityEndpoints as Array<{ host: string; port: number; delegatedAddress?: string }>,
      allowLocalForwardingOverride: Boolean(raw.allowLocalForwardingOverride),
      zone: `${tld}.`,
      requiredPayloads: [{ name: `${tld}.`, type: "NS" }],
      nowSeconds: nowSec,
    }),
  ]);
  return {
    network: hsdRaw.expectedNetwork,
    ...(typeof raw.expectedHolderId === "string" && raw.expectedHolderId.trim()
      ? { expectedHolderAddress: raw.expectedHolderId.trim() }
      : {}),
    ...(typeof raw.expectedHolderAddress === "string" && raw.expectedHolderAddress.trim()
      ? { expectedHolderAddress: raw.expectedHolderAddress.trim() }
      : {}),
    observedHolderAddress: holder?.holderAddress ?? null,
    expectedNsTargets: (raw.expectedNsTargets as string[]) ?? [],
    expectedGlueAddresses: (raw.expectedGlueAddresses as string[]) ?? [],
    parentObservation,
    zoneHealth,
  };
}

async function runCli(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || !["prepare", "admit", "refresh", "prepare-move"].includes(command)) {
    throw new Error(
      "usage: node harness/hns-tld-admission-cli.ts <prepare|admit|refresh|prepare-move> --config <path.json> [--execute] [--force-policy] [--save-holder <path.json>]",
    );
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      config: { type: "string" },
      execute: { type: "boolean" },
      "force-policy": { type: "boolean" },
      "save-holder": { type: "string" },
    },
  });
  if (!values.config) {
    throw new Error("--config <path.json> is required");
  }
  const raw = JSON.parse(readFileSync(values.config, "utf8")) as Record<string, unknown>;

  if (command === "prepare") {
    const pdnsRaw = raw.pdns as { apiBaseUrl: string; apiKey?: string; serverId?: string } | undefined;
    if (!pdnsRaw || typeof pdnsRaw.apiBaseUrl !== "string") {
      throw new Error("pdns { apiBaseUrl } is required");
    }
    const apiKey = process.env.PIRATE_PDNS_API_KEY ?? pdnsRaw.apiKey ?? "";
    if (!apiKey) throw new Error("pdns apiKey required (config or PIRATE_PDNS_API_KEY)");
    const dryRun = !values.execute;
    const result = await prepareNewTldZone({
      dryRun,
      tld: String(raw.tld ?? ""),
      pdns: new PowerDnsClient({ apiBaseUrl: pdnsRaw.apiBaseUrl, apiKey, serverId: pdnsRaw.serverId }),
      nameservers: (raw.nameservers as string[]) ?? [],
      glue: (raw.glue as never) ?? [],
      ...(Array.isArray(raw.extraStaticRrsets) ? { extraStaticRrsets: raw.extraStaticRrsets as never } : {}),
      ...(Array.isArray(raw.reservedLabels) ? { reservedLabels: raw.reservedLabels.map(String) } : {}),
      ...(typeof raw.nsec3Param === "string" ? { nsec3Param: raw.nsec3Param } : {}),
    });
    process.stdout.write(`${jsonStringifyBigInt(result)}\n`);
    return;
  }

  if (command === "prepare-move") {
    const pdnsRaw = raw.pdns as { apiBaseUrl: string; apiKey?: string; serverId?: string };
    const apiKey = process.env.PIRATE_PDNS_API_KEY ?? pdnsRaw.apiKey ?? "";
    if (!apiKey) throw new Error("pdns apiKey required (config or PIRATE_PDNS_API_KEY)");
    const dryRun = !values.execute;
    const result = await prepareLiveTldMove({
      dryRun,
      tld: String(raw.tld),
      entranceHostname: String(raw.entranceHostname),
      entranceIpv4: (raw.entranceIpv4 as string[]) ?? [],
      entranceIpv6: (raw.entranceIpv6 as string[]) ?? [],
      entranceTlsaRecords: (raw.entranceTlsaRecords as string[]) ?? [],
      existingZoneRecords: (raw.existingZoneRecords as never) ?? [],
      oldHnsResource: raw.oldHnsResource as never,
      pdns: new PowerDnsClient({ apiBaseUrl: pdnsRaw.apiBaseUrl, apiKey, serverId: pdnsRaw.serverId }),
      nameservers: (raw.nameservers as string[]) ?? [],
      glue: (raw.glue as never) ?? [],
      newServerEndpoints: (raw.newServerEndpoints as never) ?? [],
      ...(Array.isArray(raw.oldServerEndpoints) ? { oldServerEndpoints: raw.oldServerEndpoints as never } : {}),
      allowLocalForwardingOverride: Boolean(raw.allowLocalForwardingOverride),
    });
    process.stdout.write(`${jsonStringifyBigInt(result)}\n`);
    if (!dryRun && !result.cutoverReady) process.exitCode = 1;
    return;
  }

  const source = parseSharedRegistrySourceV4(raw.source);
  const expectedSourceSha256 = sharedSourceSha256V4(source);
  const rpcUrl = String(raw.rpcUrl ?? "");
  const maxAgeSeconds = Number(raw.maxSourceAgeSeconds ?? DEFAULT_MAX_SOURCE_AGE_SECONDS);
  const sourceOptions = { source, expectedSourceSha256, rpcUrl, maxAgeSeconds, cacheVerifiedDeployment: true };

  // Mainnet is strictly read-only: refuse both --execute and mainnet admin keys in environment variables.
  if (source.chainId === 4326) {
    if (values.execute) {
      throw new Error("mainnet_execution_forbidden: mainnet commands only print verified calldata for external signing");
    }
    if (process.env.PIRATE_REGISTRY_ADMIN_KEY) {
      throw new Error("mainnet_admin_key_forbidden: never place a mainnet admin key in PIRATE_REGISTRY_ADMIN_KEY");
    }
  }

  const keys: Partial<Record<RegistryCallerRole, Hex>> = {
    ...(process.env.PIRATE_REGISTRY_ADMIN_KEY ? { admin: process.env.PIRATE_REGISTRY_ADMIN_KEY as Hex } : {}),
    ...(process.env.PIRATE_REGISTRY_OPERATOR_KEY ? { operator: process.env.PIRATE_REGISTRY_OPERATOR_KEY as Hex } : {}),
    ...(process.env.PIRATE_REGISTRY_REFRESHER_KEY ? { refresher: process.env.PIRATE_REGISTRY_REFRESHER_KEY as Hex } : {}),
  };

  if (command === "admit") {
    if (
      typeof raw.pirateFeeBps !== "number" ||
      !Number.isInteger(raw.pirateFeeBps) ||
      raw.pirateFeeBps < 0 ||
      raw.pirateFeeBps > 10_000
    ) {
      throw new Error("invalid_config: pirateFeeBps is required as an explicit integer number in 0..10000 (no default)");
    }
    const pirateFeeBps = raw.pirateFeeBps;
    const tld = String(raw.tld).trim().toLowerCase();
    const hnsVerification = await observeHnsForCli(raw, tld);
    const scope = raw.scope as Record<string, unknown>;
    const parsePriceAtom = (val: unknown): bigint => {
      const text = String(val ?? "").trim();
      if (text === "NOT_FOR_SALE") return (1n << 256n) - 1n;
      return BigInt(text);
    };
    const plan = await planTldAdmission(sourceOptions, {
      tld,
      operator: raw.operator as Address,
      payee: raw.payee as Address,
      pirateFeeBps,
      maxAuthorityLifetimeSeconds: BigInt(String(raw.maxAuthorityLifetimeSeconds ?? 30 * 86400)),
      attestationLifetimeSeconds: BigInt(String(raw.attestationLifetimeSeconds ?? 30 * 86400)),
      annualRenewalPrice: BigInt(String(raw.annualRenewalPrice)),
      ...(raw.reservedRenewalPrice !== undefined
        ? { reservedRenewalPrice: BigInt(String(raw.reservedRenewalPrice)) }
        : {}),
      namespaceClaimLimit: BigInt(String(raw.namespaceClaimLimit)),
      minFreeLabelLength: raw.minFreeLabelLength !== undefined ? Number(raw.minFreeLabelLength) : 8,
      ...(Array.isArray(raw.lengthTiers)
        ? {
            lengthTiers: (raw.lengthTiers as Array<Record<string, unknown>>).map((row) => ({
              primaryPrice: parsePriceAtom(row.primaryPrice),
              annualRenewalPrice: BigInt(String(row.annualRenewalPrice)),
            })),
          }
        : {}),
      ...(Array.isArray(raw.shorterTierPrices)
        ? { shorterTierPrices: raw.shorterTierPrices.map(parsePriceAtom) }
        : {}),
      ...(Array.isArray(raw.lengthRenewalPrices)
        ? { lengthRenewalPrices: raw.lengthRenewalPrices.map((v) => BigInt(String(v))) }
        : {}),
      ...(typeof raw.entranceHostname === "string" ? { entranceHostname: raw.entranceHostname } : {}),
      ...(Array.isArray(raw.reservedLabels) ? { reservedLabels: raw.reservedLabels.map(String) } : {}),
      ...(Array.isArray(raw.specialNameRules)
        ? {
            specialNameRules: (raw.specialNameRules as Array<Record<string, unknown>>).map((r) => ({
              label: String(r.label ?? ""),
              kind: String(r.kind ?? ""),
              ...(r.annualRenewalPrice !== undefined
                ? { annualRenewalPrice: BigInt(String(r.annualRenewalPrice)) }
                : {}),
            })),
          }
        : {}),
      ...(raw.rulesPerBatch !== undefined ? { rulesPerBatch: Number(raw.rulesPerBatch) } : {}),
      ...(values["force-policy"] ? { forceUpdateOpenedPolicy: true } : {}),
      hnsVerification,
      authorizationHash: raw.authorizationHash as Hex,
      evidenceHash: raw.evidenceHash as Hex,
      scope: {
        communityId: scope.communityId as Hex,
        installationId: scope.installationId as Hex,
        controller: scope.controller as Address,
        evidenceHash: scope.evidenceHash as Hex,
        submitter: scope.submitter as Address,
        grantSigner: scope.grantSigner as Address,
        totalClaimLimit: BigInt(String(scope.totalClaimLimit)),
      },
    });
    if (values["save-holder"] && plan.observedHolderAddress) {
      const outPath = values["save-holder"];
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(
        outPath,
        `${JSON.stringify({ tld, expectedHolderAddress: plan.observedHolderAddress, observedAtIso: new Date().toISOString() }, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
    if (values.execute && plan.status === "ready" && plan.actions.length > 0) {
      const receipts = await executePlannedRegistryActions(
        plan.actions,
        makeRoleSubmitter({ chainId: source.chainId, rpcUrl, keys }),
      );
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: false, plan, receipts })}\n`);
    } else {
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: true, plan })}\n`);
      if (plan.status === "blocked") process.exitCode = 1;
    }
    return;
  }

  // command === "refresh"
  const tld = String(raw.tld).trim().toLowerCase();
  const hnsVerification = await observeHnsForCli(raw, tld);
  const expectedHolder = hnsVerification.expectedHolderAddress ?? "";
  const plan = await planTldRefresh(sourceOptions, {
    tld,
    network: hnsVerification.network,
    expectedAuthorizationHash: raw.expectedAuthorizationHash as Hex,
    expectedHolderId: expectedHolder,
    observedHolderId: hnsVerification.observedHolderAddress,
    expectedNsTargets: hnsVerification.expectedNsTargets,
    expectedGlueAddresses: hnsVerification.expectedGlueAddresses,
    parentObservation: hnsVerification.parentObservation,
    zoneHealth: hnsVerification.zoneHealth,
    ...(raw.renewBeforeExpirySeconds !== undefined
      ? { renewBeforeExpirySeconds: BigInt(String(raw.renewBeforeExpirySeconds)) }
      : {}),
    ...(raw.refreshLifetimeSeconds !== undefined
      ? { refreshLifetimeSeconds: BigInt(String(raw.refreshLifetimeSeconds)) }
      : {}),
  });
  if (values.execute && plan.status === "refresh_ready" && plan.actions.length > 0) {
    const receipts = await executePlannedRegistryActions(
      plan.actions,
      makeRoleSubmitter({ chainId: source.chainId, rpcUrl, keys }),
    );
    process.stdout.write(`${jsonStringifyBigInt({ dryRun: false, plan, receipts })}\n`);
  } else {
    process.stdout.write(`${jsonStringifyBigInt({ dryRun: true, plan })}\n`);
    if (plan.status === "blocked") process.exitCode = 1;
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
