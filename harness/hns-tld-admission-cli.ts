// Idempotent CLI for SharedNameRegistryV5 TLD opening (1-tx openNamespace with durable restart
// recovery), checker-quorum refresh/pause/rebind, operator-only gift, zone prep, and safe live TLD move.
// Dry-run by default across ALL subcommands (zero writes to DNS or chain).
// Execution requires `--execute` and is unconditionally forbidden on mainnet (chainId 4326),
// where this tool only prints verified calldata for offline/hardware signing and refuses env keys.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { collectCheckerQuorumV5 } from "../packages/community-names/hns-binding.ts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import { PowerDnsClient } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  executePlannedRegistryActions,
  observeHsdTldHolder,
  openTldWithRecoveryV5,
  planOperatorGiftV5,
  planTldPauseV5,
  planTldRebindV5,
  planTldRefreshV5,
  prepareLiveTldMove,
  prepareNewTldZone,
  type PlannedRegistryAction,
  type RegistryCallerRole,
} from "../packages/community-names/tld-admission.ts";
import { parseSharedRegistrySourceV4, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { DEFAULT_MAX_SOURCE_AGE_SECONDS } from "../services/pirate-zone-sync-runner.ts";

function jsonStringifyBigInt(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}

function makeRoleBroadcaster(opts: {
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
  const resolveKey = (role: RegistryCallerRole): Hex => {
    const key =
      opts.keys[role] ??
      (role === "anyone" ? opts.keys.refresher ?? opts.keys.controller ?? opts.keys.operator : undefined);
    if (!key) throw new Error(`missing_private_key_for_role: ${role}`);
    return key;
  };
  return {
    broadcast: async (action: PlannedRegistryAction): Promise<Hex> => {
      const account = privateKeyToAccount(resolveKey(action.callerRole));
      const wallet = createWalletClient({ chain, account, transport: http(opts.rpcUrl) });
      return wallet.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
    },
    waitForConfirmation: async (hash: Hex): Promise<void> => {
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`registry_tx_reverted: ${hash}`);
    },
    submitAndWait: async (action: PlannedRegistryAction): Promise<Hex> => {
      const account = privateKeyToAccount(resolveKey(action.callerRole));
      const wallet = createWalletClient({ chain, account, transport: http(opts.rpcUrl) });
      const hash = await wallet.sendTransaction({ to: action.to, data: action.calldata, value: 0n });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`registry_tx_reverted: ${action.functionName} (${hash})`);
      return hash;
    },
  };
}

async function runCli(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || !["prepare", "open", "admit", "refresh", "pause", "rebind", "gift", "prepare-move"].includes(command)) {
    throw new Error(
      "usage: node harness/hns-tld-admission-cli.ts <prepare|open|refresh|pause|rebind|gift|prepare-move> --config <path.json> [--execute] [--journal <path.json>] [--save-holder <path.json>]",
    );
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      config: { type: "string" },
      execute: { type: "boolean" },
      journal: { type: "string" },
      "save-holder": { type: "string" },
      "dns-only": { type: "boolean" },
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
    const tld = String(raw.tld ?? "");
    const dnsOnly = values["dns-only"] === true;
    let hsdClient: HsdRpcClient | undefined;
    let binding:
      | {
          chainId: number;
          registry: Address;
          controller: Address;
          holder?: string;
          nonce?: string;
          expectedNetwork?: "main" | "regtest";
        }
      | undefined;

    if (!dnsOnly) {
      if (!raw.binding || typeof raw.binding !== "object" || Array.isArray(raw.binding)) {
        throw new Error(
          "invalid_config: V5 prepare requires config.binding (chainId, registry, controller) and config.hsd; pass --dns-only only for DNS-only zone preparation without a names-v5 binding",
        );
      }
      if (!raw.hsd || typeof raw.hsd !== "object" || Array.isArray(raw.hsd)) {
        throw new Error(
          "invalid_config: V5 prepare requires config.hsd so the live Handshake holder and any existing names-v5 nonce are read from the node",
        );
      }
      const hsdRaw = raw.hsd as Record<string, unknown>;
      if (typeof hsdRaw.nodeUrl !== "string" || hsdRaw.nodeUrl.trim().length === 0) {
        throw new Error("invalid_config: hsd.nodeUrl is required for V5 prepare");
      }
      if (hsdRaw.expectedNetwork !== "main" && hsdRaw.expectedNetwork !== "regtest") {
        throw new Error("invalid_config: hsd.expectedNetwork must be 'main' or 'regtest'");
      }
      hsdClient = new HsdRpcClient({
        nodeUrl: hsdRaw.nodeUrl,
        ...(process.env.PIRATE_HSD_API_KEY || hsdRaw.apiKey
          ? { apiKey: String(process.env.PIRATE_HSD_API_KEY ?? hsdRaw.apiKey) }
          : {}),
        expectedNetwork: hsdRaw.expectedNetwork,
      });
      const b = raw.binding as Record<string, unknown>;
      const expectedNetwork =
        b.expectedNetwork === "main" || b.expectedNetwork === "regtest" ? b.expectedNetwork : undefined;
      if (b.expectedNetwork !== undefined && !expectedNetwork) {
        throw new Error("invalid_config: binding.expectedNetwork must be 'main' or 'regtest'");
      }
      if (b.holder !== undefined && typeof b.holder !== "string") {
        throw new Error("invalid_config: binding.holder must be a string when provided");
      }
      if (b.nonce !== undefined && typeof b.nonce !== "string") {
        throw new Error("invalid_config: binding.nonce must be a 32-hex-character string when provided");
      }
      binding = {
        chainId: Number(b.chainId),
        registry: String(b.registry) as Address,
        controller: String(b.controller) as Address,
        ...(typeof b.holder === "string" && b.holder.trim().length > 0 ? { holder: b.holder.trim() } : {}),
        ...(typeof b.nonce === "string" ? { nonce: b.nonce } : {}),
        ...(expectedNetwork ? { expectedNetwork } : {}),
      };
    }

    const result = await prepareNewTldZone({
      dryRun: !values.execute,
      tld,
      pdns: new PowerDnsClient({ apiBaseUrl: pdnsRaw.apiBaseUrl, apiKey, serverId: pdnsRaw.serverId }),
      ...(hsdClient ? { hsd: hsdClient } : {}),
      nameservers: (raw.nameservers as string[]) ?? [],
      glue: (raw.glue as never) ?? [],
      ...(Array.isArray(raw.extraStaticRrsets) ? { extraStaticRrsets: raw.extraStaticRrsets as never } : {}),
      ...(Array.isArray(raw.reservedLabels) ? { reservedLabels: raw.reservedLabels.map(String) } : {}),
      ...(typeof raw.nsec3Param === "string" ? { nsec3Param: raw.nsec3Param } : {}),
      ...(binding ? { binding } : {}),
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

  if (source.chainId === 4326) {
    if (values.execute) {
      throw new Error("mainnet_execution_forbidden: mainnet commands only print verified calldata for external signing");
    }
    if (
      process.env.PIRATE_REGISTRY_CONTROLLER_KEY ||
      process.env.PIRATE_REGISTRY_OPERATOR_KEY ||
      process.env.PIRATE_REGISTRY_ADMIN_KEY
    ) {
      throw new Error("mainnet_key_forbidden: never place mainnet private keys in env variables");
    }
  }

  const keys: Partial<Record<RegistryCallerRole, Hex>> = {
    ...(process.env.PIRATE_REGISTRY_CONTROLLER_KEY ? { controller: process.env.PIRATE_REGISTRY_CONTROLLER_KEY as Hex } : {}),
    ...(process.env.PIRATE_REGISTRY_OPERATOR_KEY ? { operator: process.env.PIRATE_REGISTRY_OPERATOR_KEY as Hex } : {}),
    ...(process.env.PIRATE_REGISTRY_SUBMITTER_KEY ? { anyone: process.env.PIRATE_REGISTRY_SUBMITTER_KEY as Hex } : {}),
    ...(process.env.PIRATE_REGISTRY_REFRESHER_KEY ? { refresher: process.env.PIRATE_REGISTRY_REFRESHER_KEY as Hex } : {}),
    ...(process.env.PIRATE_REGISTRY_ADMIN_KEY ? { admin: process.env.PIRATE_REGISTRY_ADMIN_KEY as Hex } : {}),
  };
  const txHelper = makeRoleBroadcaster({ chainId: source.chainId, rpcUrl, keys });
  const checkerUrls = Array.isArray(raw.checkerUrls) ? raw.checkerUrls.map(String) : [];

  if (command === "open" || command === "admit") {
    if (checkerUrls.length === 0) throw new Error("invalid_config: checkerUrls is required to open a V5 TLD");
    const rawMaxFee = raw.maxPirateFeeBps ?? raw.pirateFeeBps;
    if (typeof rawMaxFee !== "number" || !Number.isInteger(rawMaxFee) || rawMaxFee < 0 || rawMaxFee > 10_000) {
      throw new Error("invalid_config: maxPirateFeeBps is required as an explicit integer in 0..10000 (no default)");
    }
    const tld = String(raw.tld).trim().toLowerCase();
    const controller = (raw.controller ?? (raw.scope as Record<string, unknown> | undefined)?.controller) as Address;
    const parsePriceAtom = (val: unknown): bigint => {
      const text = String(val ?? "").trim();
      if (text === "NOT_FOR_SALE") return (1n << 256n) - 1n;
      return BigInt(text);
    };
    const scopeRaw = raw.scope as Record<string, unknown> | undefined;
    const journalPath = values.journal ?? (typeof raw.journalPath === "string" ? raw.journalPath : undefined);
    if (values.execute && (!journalPath || journalPath.trim().length === 0)) {
      throw new Error("opening_journal_required: --journal <path.json> (or config.journalPath) is required with --execute");
    }
    if (raw.issuanceEnabled !== undefined && typeof raw.issuanceEnabled !== "boolean") {
      throw new Error("invalid_config: issuanceEnabled must be a boolean");
    }
    if (raw.salesEnabled !== undefined && typeof raw.salesEnabled !== "boolean") {
      throw new Error("invalid_config: salesEnabled must be a boolean");
    }
    let reservations: Array<{ label: string; claimant: Address }> | undefined;
    if (raw.reservations !== undefined) {
      if (!Array.isArray(raw.reservations)) {
        throw new Error("invalid_config: reservations must be an array of { label, claimant }");
      }
      reservations = raw.reservations.map((entry, idx) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new Error(`invalid_config: reservations[${idx}] must be an object`);
        }
        const rec = entry as Record<string, unknown>;
        if (typeof rec.label !== "string" || rec.label.trim().length === 0) {
          throw new Error(`invalid_config: reservations[${idx}].label must be a non-empty string`);
        }
        if (typeof rec.claimant !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(rec.claimant)) {
          throw new Error(`invalid_config: reservations[${idx}].claimant must be a valid EVM address`);
        }
        return { label: rec.label, claimant: rec.claimant as Address };
      });
    }
    const result = await openTldWithRecoveryV5({
      sourceOptions,
      dryRun: !values.execute,
      journalPath,
      ...(typeof raw.expectedAuthorizationHash === "string"
        ? { expectedAuthorizationHash: raw.expectedAuthorizationHash as Hex }
        : {}),
      ...(typeof raw.expectedHolderAddress === "string"
        ? { expectedHolderAddress: raw.expectedHolderAddress }
        : {}),
      openConfig: {
        tld,
        controller,
        operator: raw.operator as Address,
        payee: raw.payee as Address,
        maxPirateFeeBps: rawMaxFee,
        ...(raw.royaltyBps !== undefined ? { royaltyBps: Number(raw.royaltyBps) } : {}),
        annualRenewalPrice: BigInt(String(raw.annualRenewalPrice)),
        ...(raw.reservedRenewalPrice !== undefined
          ? { reservedRenewalPrice: BigInt(String(raw.reservedRenewalPrice)) }
          : {}),
        namespaceClaimLimit: BigInt(String(raw.namespaceClaimLimit)),
        minFreeLabelLength: raw.minFreeLabelLength !== undefined ? Number(raw.minFreeLabelLength) : 8,
        ...(raw.issuanceEnabled !== undefined ? { issuanceEnabled: raw.issuanceEnabled } : {}),
        ...(raw.salesEnabled !== undefined ? { salesEnabled: raw.salesEnabled } : {}),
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
        ...(reservations ? { reservations } : {}),
        ...(raw.rulesPerBatch !== undefined ? { rulesPerBatch: Number(raw.rulesPerBatch) } : {}),
        ...(scopeRaw
          ? {
              scope: {
                communityId: scopeRaw.communityId as Hex,
                installationId: scopeRaw.installationId as Hex,
                evidenceHash: scopeRaw.evidenceHash as Hex,
                submitter: scopeRaw.submitter as Address,
                grantSigner: scopeRaw.grantSigner as Address,
                totalClaimLimit: BigInt(String(scopeRaw.totalClaimLimit)),
              },
            }
          : {}),
      },
      collectOpenQuorum: () =>
        collectCheckerQuorumV5({ sourceOptions, checkerUrls, action: "open", tld, controller }),
      submitTransaction: txHelper.broadcast,
      waitForConfirmation: txHelper.waitForConfirmation,
      completeLocalSetup: async (info) => {
        if (values["save-holder"]) {
          if (!info.holderAddress || info.holderAddress.trim().length === 0) {
            throw new Error("missing_holder_address: --save-holder requires a verified Handshake holder address");
          }
          const targetPath = values["save-holder"];
          mkdirSync(dirname(targetPath), { recursive: true });
          const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
          writeFileSync(
            tmpPath,
            `${JSON.stringify({ tld: info.tld, expectedHolderAddress: info.holderAddress, authorizationHash: info.authorizationHash, observedAtIso: new Date().toISOString() }, null, 2)}\n`,
            { mode: 0o600 },
          );
          renameSync(tmpPath, targetPath);
          if (!existsSync(targetPath)) {
            throw new Error(`save_holder_failed: holder file was not created at ${targetPath}`);
          }
          const verified = JSON.parse(readFileSync(targetPath, "utf8")) as { expectedHolderAddress?: string };
          if (verified.expectedHolderAddress !== info.holderAddress) {
            throw new Error(`save_holder_failed: saved holder file at ${targetPath} did not match expected holder`);
          }
        }
      },
    });
    process.stdout.write(`${jsonStringifyBigInt(result)}\n`);
    if (
      result.status === "blocked" ||
      result.status === "conflict" ||
      result.status === "no_quorum" ||
      (values["save-holder"] && result.reasons.some((r) => r.startsWith("missing_holder_address")))
    ) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "refresh") {
    const tld = String(raw.tld).trim().toLowerCase();
    const plan = await planTldRefreshV5(sourceOptions, {
      tld,
      ...(raw.renewBeforeExpirySeconds !== undefined
        ? { renewBeforeExpirySeconds: BigInt(String(raw.renewBeforeExpirySeconds)) }
        : {}),
      collectRefreshQuorum: () => collectCheckerQuorumV5({ sourceOptions, checkerUrls, action: "refresh", tld }),
    });
    if (values.execute && plan.status === "refresh_ready" && plan.actions.length > 0) {
      const receipts = await executePlannedRegistryActions(plan.actions, txHelper.submitAndWait);
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: false, plan, receipts })}\n`);
    } else {
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: true, plan })}\n`);
      if (plan.status === "blocked" || plan.status === "no_quorum") process.exitCode = 1;
    }
    return;
  }

  if (command === "pause") {
    const tld = String(raw.tld).trim().toLowerCase();
    const plan = await planTldPauseV5(sourceOptions, {
      tld,
      collectPauseQuorum: () => collectCheckerQuorumV5({ sourceOptions, checkerUrls, action: "pause", tld }),
    });
    if (values.execute && plan.status === "pause_ready" && plan.actions.length > 0) {
      const receipts = await executePlannedRegistryActions(plan.actions, txHelper.submitAndWait);
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: false, plan, receipts })}\n`);
    } else {
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: true, plan })}\n`);
      if (plan.status === "blocked") process.exitCode = 1;
    }
    return;
  }

  if (command === "rebind") {
    const tld = String(raw.tld).trim().toLowerCase();
    const controller = raw.controller as Address;
    const plan = await planTldRebindV5(sourceOptions, {
      tld,
      controller,
      newOperator: raw.newOperator as Address,
      newPayee: raw.newPayee as Address,
      resetAnnualRenewalPrice: BigInt(String(raw.resetAnnualRenewalPrice)),
      collectRebindQuorum: () =>
        collectCheckerQuorumV5({ sourceOptions, checkerUrls, action: "rebind", tld, controller }),
    });
    if (values.execute && plan.status === "rebind_ready" && plan.actions.length > 0) {
      const receipts = await executePlannedRegistryActions(plan.actions, txHelper.submitAndWait);
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: false, plan, receipts })}\n`);
    } else {
      process.stdout.write(`${jsonStringifyBigInt({ dryRun: true, plan })}\n`);
      if (plan.status === "blocked" || plan.status === "no_quorum") process.exitCode = 1;
    }
    return;
  }

  // command === "gift" (operator-only)
  const plan = await planOperatorGiftV5(sourceOptions, {
    tld: String(raw.tld ?? ""),
    label: String(raw.label ?? ""),
    recipient: raw.recipient as Address,
  });
  if (values.execute && plan.status === "gift_ready" && plan.actions.length > 0) {
    const receipts = await executePlannedRegistryActions(plan.actions, txHelper.submitAndWait);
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
