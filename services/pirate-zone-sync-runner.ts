// Standalone runnable signed `.pirate` zone sync runner entrypoint.
// Drives `projectV4ClaimsForZone` -> `publishSignedZone` -> `applyParentAndZoneObservation`
// cleanly in one-shot (`once`) and serialized non-overlapping `interval` modes,
// preserving pre-existing signed zone DNSSEC keys, apex/NS/glue, static hosts,
// and separately delegated subzones.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { D1Database } from "@cloudflare/workers-types";
import type { Hex } from "viem";
import {
  applyParentAndZoneObservation,
  createInitialDsLifecycle,
  evaluateDsDelegationState,
  recordIssuedKeyset,
  recordObservationOutage,
  type ApplyObservationOptions,
  type AuthoritativeZoneHealth,
  type DsLifecycleRecord,
  type EvaluatedDsSecurityView,
  type ParentChainObservation,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { HsdRpcClient, type QueryDnsType } from "../packages/community-names/hns-regtest-dns.ts";
import {
  normalizeFqdn,
  PowerDnsClient,
  probeAuthoritativeZoneHealth,
  projectV4ClaimsForZone,
  publishSignedZone,
  type DefaultProfileHostPolicy,
  type PowerDnsConfig,
  type PublishZoneOptions,
  type StaticZonePolicy,
  type ZonePublishReceipt,
} from "../packages/community-names/pirate-zone-publisher.ts";
import type { V4NamespaceProofPort } from "../packages/community-names/v4-claims.ts";
import {
  listStoredTlds,
  openReadOnlyClaimsDb,
  readHostedOwnersFromClaimsDb,
} from "../packages/community-names/tld-store.ts";
import {
  isCanonicalTldLabel,
  requireNonzeroBytes32,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  parseSharedRegistrySourceV4,
  sharedSourceSha256V4,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";

export const DEFAULT_MAX_SOURCE_AGE_SECONDS = 900;
export const MIN_PUBLIC_NETWORK_SOURCE_AGE_SECONDS = 900;

export interface ZoneSyncHsdConfig {
  nodeUrl: string;
  apiKey?: string;
  expectedNetwork: "main" | "regtest";
  expectedNamespaceAuthorizationHash?: Hex;
  proofValiditySeconds?: number;
}

export interface ZoneSyncAuthorityProbeConfig {
  endpoints: Array<{ host: string; port: number; delegatedAddress?: string }>;
  allowLocalForwardingOverride?: boolean;
  requiredPayloads?: Array<{ name: string; type: QueryDnsType }>;
  minRrsigMarginSeconds?: number;
}

export interface ZoneSyncDsLifecycleConfig {
  network: "main" | "regtest";
  maxObservationAgeSeconds: number;
  maxTipAgeSeconds?: number;
  maxPendingAgeSeconds?: number;
  minCommittedTreeDepth?: number;
  treeCommitIntervalBlocks?: number;
  resolvedDelegatedNsAddresses?: Record<string, string[]>;
  stateFilePath?: string;
}

export interface ZoneSyncConfig {
  mode: "once" | "interval";
  intervalSeconds: number;
  tld: string;
  /** Path to the claims SQLite database (required when `zonePolicy.defaultProfileHost` is configured and no hostedOwners/claimsDb port is injected). */
  claimsDbPath?: string;
  rpcUrl: string;
  source: SharedRegistrySourceV4;
  expectedSourceSha256: string;
  maxSourceAgeSeconds: number;
  enumerateFromChain: boolean;
  labels?: string[];
  pdns: PowerDnsConfig;
  zonePolicy: StaticZonePolicy;
  publishOptions: PublishZoneOptions;
  hsd?: ZoneSyncHsdConfig;
  authorityProbe?: ZoneSyncAuthorityProbeConfig;
  dsLifecycle: ZoneSyncDsLifecycleConfig;
}

export interface ZoneSyncCycleResult {
  schema: "pirate.v4-zone-sync-cycle/1";
  status: "synced" | "waiting_fresh_source";
  waitingReason?: "stale_state";
  retryAfterSeconds?: number;
  cycle: number;
  startedAtIso: string;
  finishedAtIso: string;
  durationMs: number;
  projection: {
    tld: string;
    coverage: "complete" | "partial";
    blockNumber: string;
    blockHash: Hex;
    coveredLabelCount: number;
    activeRecordCount: number;
  };
  publish: ZonePublishReceipt;
  lifecycle: DsLifecycleRecord;
  evaluation?: EvaluatedDsSecurityView;
  observationError?: string;
}

export interface MultiTldZoneSyncConfig {
  mode: "once" | "interval";
  intervalSeconds: number;
  claimsDbPath?: string;
  zones: ZoneSyncConfig[];
}

export interface ZoneSyncErrorResult {
  schema: "pirate.v4-zone-sync-cycle/1";
  status: "error";
  tld: string;
  error: string;
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid_config: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function parseHttpUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`invalid_config: ${label} must be a non-empty URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid_config: ${label} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid_config: ${label} must use http or https`);
  }
  return value;
}

const VALID_PROBE_TYPES = new Set<QueryDnsType>(["A", "NS", "CNAME", "SOA", "TXT", "AAAA", "DS", "DNSKEY", "TLSA"]);

export function parseZoneSyncConfig(raw: unknown): ZoneSyncConfig {
  const obj = assertObject(raw, "config");
  const mode = obj.mode ?? "once";
  if (mode !== "once" && mode !== "interval") {
    throw new Error("invalid_config: mode must be 'once' or 'interval'");
  }
  const intervalSeconds = Number(obj.intervalSeconds ?? 60);
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 86_400) {
    throw new Error("invalid_config: intervalSeconds must be an integer between 1 and 86400");
  }
  const tld = typeof obj.tld === "string" ? obj.tld.trim().toLowerCase() : "pirate";
  if (!isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_config: invalid tld ${tld}`);
  }
  const claimsDbPath =
    obj.claimsDbPath === undefined ? undefined : String(obj.claimsDbPath).trim();
  if (claimsDbPath !== undefined && claimsDbPath.length === 0) {
    throw new Error("invalid_config: claimsDbPath cannot be empty");
  }
  const rpcUrl = parseHttpUrl(obj.rpcUrl, "rpcUrl");
  const source = parseSharedRegistrySourceV4(obj.source);
  const computedSourceSha = sharedSourceSha256V4(source);
  const expectedSourceSha256 = String(obj.expectedSourceSha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedSourceSha256) || expectedSourceSha256 !== computedSourceSha) {
    throw new Error("invalid_config: expectedSourceSha256 does not match parsed V4 source");
  }
  const maxSourceAgeSeconds = Number(obj.maxSourceAgeSeconds ?? DEFAULT_MAX_SOURCE_AGE_SECONDS);
  if (!Number.isSafeInteger(maxSourceAgeSeconds) || maxSourceAgeSeconds < 1 || maxSourceAgeSeconds > 5400) {
    throw new Error("invalid_config: maxSourceAgeSeconds must be an integer between 1 and 5400");
  }
  if ((source.chainId === 6343 || source.chainId === 4326) && maxSourceAgeSeconds < MIN_PUBLIC_NETWORK_SOURCE_AGE_SECONDS) {
    throw new Error(
      `invalid_config: maxSourceAgeSeconds must be >= ${MIN_PUBLIC_NETWORK_SOURCE_AGE_SECONDS} on MegaETH networks`,
    );
  }
  const enumerateFromChain = obj.enumerateFromChain !== undefined ? Boolean(obj.enumerateFromChain) : obj.labels === undefined;
  const labels = Array.isArray(obj.labels)
    ? obj.labels.map((l) => String(l).trim().toLowerCase()).filter(Boolean)
    : undefined;
  if (!enumerateFromChain && (!labels || labels.length === 0)) {
    throw new Error("invalid_config: labels must be non-empty when enumerateFromChain is false");
  }

  const rawPdns = assertObject(obj.pdns, "pdns");
  const pdnsApiKey = typeof rawPdns.apiKey === "string" ? rawPdns.apiKey : "";
  if (pdnsApiKey.trim().length === 0) {
    throw new Error("invalid_config: pdns.apiKey must be non-empty");
  }
  const pdns: PowerDnsConfig = {
    apiBaseUrl: parseHttpUrl(rawPdns.apiBaseUrl, "pdns.apiBaseUrl"),
    apiKey: pdnsApiKey,
    ...(rawPdns.serverId !== undefined ? { serverId: String(rawPdns.serverId) } : {}),
  };

  const rawPolicy = assertObject(obj.zonePolicy, "zonePolicy");
  const policyZone = normalizeFqdn(String(rawPolicy.zone ?? `${tld}.`));
  if (policyZone !== `${tld}.`) {
    throw new Error(`invalid_config: zonePolicy.zone (${policyZone}) must match tld (${tld}.)`);
  }
  if (!Array.isArray(rawPolicy.nameservers) || rawPolicy.nameservers.length === 0) {
    throw new Error("invalid_config: zonePolicy.nameservers must be a non-empty array");
  }
  let defaultProfileHost: DefaultProfileHostPolicy | undefined;
  if (rawPolicy.defaultProfileHost !== undefined) {
    const rawHost = assertObject(rawPolicy.defaultProfileHost, "zonePolicy.defaultProfileHost");
    const parseStringArray = (val: unknown, label: string): string[] | undefined => {
      if (val === undefined) return undefined;
      if (!Array.isArray(val)) throw new Error(`invalid_config: ${label} must be an array`);
      return val.map((item) => String(item).trim()).filter(Boolean);
    };
    const ipv4Addresses = parseStringArray(rawHost.ipv4Addresses, "zonePolicy.defaultProfileHost.ipv4Addresses");
    const ipv6Addresses = parseStringArray(rawHost.ipv6Addresses, "zonePolicy.defaultProfileHost.ipv6Addresses");
    const tlsaSpkiSha256 = parseStringArray(rawHost.tlsaSpkiSha256, "zonePolicy.defaultProfileHost.tlsaSpkiSha256");
    const tlsaRecords = parseStringArray(rawHost.tlsaRecords, "zonePolicy.defaultProfileHost.tlsaRecords");
    const ttl = rawHost.ttl === undefined ? undefined : Number(rawHost.ttl);
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 86400)) {
      throw new Error("invalid_config: zonePolicy.defaultProfileHost.ttl must be an integer between 1 and 86400");
    }
    defaultProfileHost = {
      ...(ipv4Addresses ? { ipv4Addresses } : {}),
      ...(ipv6Addresses ? { ipv6Addresses } : {}),
      ...(tlsaSpkiSha256 ? { tlsaSpkiSha256 } : {}),
      ...(tlsaRecords ? { tlsaRecords } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
    };
  }
  const zonePolicy: StaticZonePolicy = {
    zone: policyZone,
    ...(rawPolicy.expectedNamespaceId !== undefined ? { expectedNamespaceId: rawPolicy.expectedNamespaceId as Hex } : {}),
    nameservers: rawPolicy.nameservers.map((ns) => normalizeFqdn(String(ns))),
    glue: Array.isArray(rawPolicy.glue) ? (rawPolicy.glue as StaticZonePolicy["glue"]) : [],
    ...(Array.isArray(rawPolicy.extraStaticRrsets)
      ? { extraStaticRrsets: rawPolicy.extraStaticRrsets as StaticZonePolicy["extraStaticRrsets"] }
      : {}),
    delegations: Array.isArray(rawPolicy.delegations)
      ? (rawPolicy.delegations as StaticZonePolicy["delegations"])
      : [],
    ...(Array.isArray(rawPolicy.retireDelegations)
      ? { retireDelegations: rawPolicy.retireDelegations.map(String) }
      : {}),
    ...(Array.isArray(rawPolicy.reservedLabels)
      ? { reservedLabels: rawPolicy.reservedLabels.map(String) }
      : {}),
    ...(defaultProfileHost ? { defaultProfileHost } : {}),
    ...(typeof rawPolicy.nsec3Param === "string" ? { nsec3Param: rawPolicy.nsec3Param } : {}),
  };

  const rawPublish = obj.publishOptions ? assertObject(obj.publishOptions, "publishOptions") : {};
  const deletionPolicy = rawPublish.deletionPolicy ?? "managed-only";
  if (deletionPolicy !== "managed-only" && deletionPolicy !== "authoritative-full-zone") {
    throw new Error("invalid_config: publishOptions.deletionPolicy must be 'managed-only' or 'authoritative-full-zone'");
  }
  if (deletionPolicy === "authoritative-full-zone" && !enumerateFromChain) {
    throw new Error("invalid_config: authoritative-full-zone deletion requires enumerateFromChain=true");
  }
  const publishOptions: PublishZoneOptions = {
    deletionPolicy,
    ...(rawPublish.requireExistingZone !== undefined ? { requireExistingZone: Boolean(rawPublish.requireExistingZone) } : {}),
  };

  let hsd: ZoneSyncHsdConfig | undefined;
  if (obj.hsd !== undefined) {
    const rawHsd = assertObject(obj.hsd, "hsd");
    const expectedNetwork = rawHsd.expectedNetwork;
    if (expectedNetwork !== "main" && expectedNetwork !== "regtest") {
      throw new Error("invalid_config: hsd.expectedNetwork must be 'main' or 'regtest'");
    }
    if (rawHsd.expectedNamespaceAuthorizationHash !== undefined) {
      requireNonzeroBytes32(rawHsd.expectedNamespaceAuthorizationHash, "invalid_config");
    }
    const proofValiditySeconds = Number(rawHsd.proofValiditySeconds ?? 3600);
    if (!Number.isSafeInteger(proofValiditySeconds) || proofValiditySeconds < 60 || proofValiditySeconds > 86_400) {
      throw new Error("invalid_config: hsd.proofValiditySeconds must be between 60 and 86400");
    }
    hsd = {
      nodeUrl: parseHttpUrl(rawHsd.nodeUrl, "hsd.nodeUrl"),
      ...(rawHsd.apiKey !== undefined ? { apiKey: String(rawHsd.apiKey) } : {}),
      expectedNetwork,
      ...(rawHsd.expectedNamespaceAuthorizationHash !== undefined
        ? { expectedNamespaceAuthorizationHash: rawHsd.expectedNamespaceAuthorizationHash as Hex }
        : {}),
      proofValiditySeconds,
    };
  }

  let authorityProbe: ZoneSyncAuthorityProbeConfig | undefined;
  if (obj.authorityProbe !== undefined) {
    const rawProbe = assertObject(obj.authorityProbe, "authorityProbe");
    if (!Array.isArray(rawProbe.endpoints) || rawProbe.endpoints.length === 0) {
      throw new Error("invalid_config: authorityProbe.endpoints must be a non-empty array");
    }
    const endpoints = rawProbe.endpoints.map((ep, idx) => {
      const e = assertObject(ep, `authorityProbe.endpoints[${idx}]`);
      const host = String(e.host ?? "").trim();
      const port = Number(e.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`invalid_config: invalid endpoint at authorityProbe.endpoints[${idx}]`);
      }
      return {
        host,
        port,
        ...(e.delegatedAddress !== undefined ? { delegatedAddress: String(e.delegatedAddress).trim() } : {}),
      };
    });
    const requiredPayloads = Array.isArray(rawProbe.requiredPayloads)
      ? rawProbe.requiredPayloads.map((p, idx) => {
          const item = assertObject(p, `authorityProbe.requiredPayloads[${idx}]`);
          const type = String(item.type ?? "").toUpperCase() as QueryDnsType;
          if (!VALID_PROBE_TYPES.has(type)) {
            throw new Error(`invalid_config: unsupported payload type ${type}`);
          }
          return { name: normalizeFqdn(String(item.name ?? "")), type };
        })
      : undefined;
    authorityProbe = {
      endpoints,
      ...(rawProbe.allowLocalForwardingOverride !== undefined
        ? { allowLocalForwardingOverride: Boolean(rawProbe.allowLocalForwardingOverride) }
        : {}),
      ...(requiredPayloads ? { requiredPayloads } : {}),
      ...(rawProbe.minRrsigMarginSeconds !== undefined ? { minRrsigMarginSeconds: Number(rawProbe.minRrsigMarginSeconds) } : {}),
    };
  }

  const rawDs = assertObject(obj.dsLifecycle ?? { network: hsd?.expectedNetwork ?? "main", maxObservationAgeSeconds: 300 }, "dsLifecycle");
  const network = rawDs.network;
  if (network !== "main" && network !== "regtest") {
    throw new Error("invalid_config: dsLifecycle.network must be 'main' or 'regtest'");
  }
  if (hsd && hsd.expectedNetwork !== network) {
    throw new Error("invalid_config: dsLifecycle.network must match hsd.expectedNetwork");
  }
  const maxObservationAgeSeconds = Number(rawDs.maxObservationAgeSeconds ?? 300);
  if (!Number.isSafeInteger(maxObservationAgeSeconds) || maxObservationAgeSeconds < 1) {
    throw new Error("invalid_config: dsLifecycle.maxObservationAgeSeconds must be a positive integer");
  }
  if (rawDs.minCommittedTreeDepth !== undefined) {
    const depth = Number(rawDs.minCommittedTreeDepth);
    if (!Number.isSafeInteger(depth) || depth < 0) {
      throw new Error("invalid_config: dsLifecycle.minCommittedTreeDepth must be a non-negative integer");
    }
  }
  if (rawDs.treeCommitIntervalBlocks !== undefined) {
    const interval = Number(rawDs.treeCommitIntervalBlocks);
    if (!Number.isSafeInteger(interval) || interval < 1) {
      throw new Error("invalid_config: dsLifecycle.treeCommitIntervalBlocks must be a positive integer");
    }
  }
  const dsLifecycle: ZoneSyncDsLifecycleConfig = {
    network,
    maxObservationAgeSeconds,
    ...(rawDs.maxTipAgeSeconds !== undefined ? { maxTipAgeSeconds: Number(rawDs.maxTipAgeSeconds) } : {}),
    ...(rawDs.maxPendingAgeSeconds !== undefined ? { maxPendingAgeSeconds: Number(rawDs.maxPendingAgeSeconds) } : {}),
    ...(rawDs.minCommittedTreeDepth !== undefined ? { minCommittedTreeDepth: Number(rawDs.minCommittedTreeDepth) } : {}),
    ...(rawDs.treeCommitIntervalBlocks !== undefined ? { treeCommitIntervalBlocks: Number(rawDs.treeCommitIntervalBlocks) } : {}),
    ...(rawDs.resolvedDelegatedNsAddresses !== undefined
      ? { resolvedDelegatedNsAddresses: rawDs.resolvedDelegatedNsAddresses as Record<string, string[]> }
      : {}),
    ...(typeof rawDs.stateFilePath === "string" && rawDs.stateFilePath.trim().length > 0
      ? { stateFilePath: rawDs.stateFilePath.trim() }
      : {}),
  };

  return {
    mode,
    intervalSeconds,
    tld,
    ...(claimsDbPath !== undefined ? { claimsDbPath } : {}),
    rpcUrl,
    source,
    expectedSourceSha256,
    maxSourceAgeSeconds,
    enumerateFromChain,
    ...(labels ? { labels } : {}),
    pdns,
    zonePolicy,
    publishOptions,
    ...(hsd ? { hsd } : {}),
    ...(authorityProbe ? { authorityProbe } : {}),
    dsLifecycle,
  };
}

/** Derive a deterministic per-TLD lifecycle state file path from a base path so multiple TLDs
 * never share one file or collide with `lifecycle_state_mismatch` on restart or live discovery. */
export function derivePerTldStateFilePath(baseStateFilePath: string, tld: string): string {
  const cleanTld = tld.trim().toLowerCase().replace(/\.$/, "");
  const trimmed = baseStateFilePath.trim();
  const extMatch = /(\.[a-z0-9]+)$/i.exec(trimmed);
  if (extMatch) {
    const ext = extMatch[1]!;
    const stem = trimmed.slice(0, -ext.length);
    if (stem.endsWith(`.${cleanTld}`)) return trimmed;
    return `${stem}.${cleanTld}${ext}`;
  }
  if (trimmed.endsWith(`.${cleanTld}`)) return trimmed;
  return `${trimmed}.${cleanTld}`;
}

/** Parse either a multi-TLD `{ zones: [...] }` settings object or a legacy single-TLD config.
 * Shared top-level fields (`rpcUrl`, `source`, `expectedSourceSha256`, `maxSourceAgeSeconds`,
 * `pdns`, `hsd`, `mode`, `intervalSeconds`) are inherited by each zone entry unless overridden.
 * Every zone receives its own per-TLD `dsLifecycle.stateFilePath` derived from any configured state path. */
export function parseMultiZoneSyncConfig(raw: unknown): MultiTldZoneSyncConfig {
  const obj = assertObject(raw, "config");
  const scopeStatePath = (cfg: ZoneSyncConfig): ZoneSyncConfig =>
    cfg.dsLifecycle.stateFilePath
      ? {
          ...cfg,
          dsLifecycle: {
            ...cfg.dsLifecycle,
            stateFilePath: derivePerTldStateFilePath(cfg.dsLifecycle.stateFilePath, cfg.tld),
          },
        }
      : cfg;

  if (!Array.isArray(obj.zones)) {
    const single = scopeStatePath(parseZoneSyncConfig(obj));
    return {
      mode: single.mode,
      intervalSeconds: single.intervalSeconds,
      ...(single.claimsDbPath ? { claimsDbPath: single.claimsDbPath } : {}),
      zones: [single],
    };
  }
  if (obj.zones.length === 0) {
    throw new Error("invalid_config: zones must contain at least one TLD configuration");
  }
  const mode = obj.mode ?? "once";
  if (mode !== "once" && mode !== "interval") {
    throw new Error("invalid_config: mode must be 'once' or 'interval'");
  }
  const intervalSeconds = Number(obj.intervalSeconds ?? 60);
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 86_400) {
    throw new Error("invalid_config: intervalSeconds must be an integer between 1 and 86400");
  }
  const claimsDbPath =
    obj.claimsDbPath === undefined ? undefined : String(obj.claimsDbPath).trim();
  if (claimsDbPath !== undefined && claimsDbPath.length === 0) {
    throw new Error("invalid_config: claimsDbPath cannot be empty");
  }
  const shared: Record<string, unknown> = {
    mode,
    intervalSeconds,
    ...(claimsDbPath !== undefined ? { claimsDbPath } : {}),
    ...(obj.rpcUrl !== undefined ? { rpcUrl: obj.rpcUrl } : {}),
    ...(obj.source !== undefined ? { source: obj.source } : {}),
    ...(obj.expectedSourceSha256 !== undefined ? { expectedSourceSha256: obj.expectedSourceSha256 } : {}),
    ...(obj.maxSourceAgeSeconds !== undefined ? { maxSourceAgeSeconds: obj.maxSourceAgeSeconds } : {}),
    ...(obj.pdns !== undefined ? { pdns: obj.pdns } : {}),
    ...(obj.hsd !== undefined ? { hsd: obj.hsd } : {}),
    ...(obj.publishOptions !== undefined ? { publishOptions: obj.publishOptions } : {}),
    ...(obj.dsLifecycle !== undefined ? { dsLifecycle: obj.dsLifecycle } : {}),
  };
  const seenTlds = new Set<string>();
  const zones: ZoneSyncConfig[] = obj.zones.map((item, idx) => {
    const entry = assertObject(item, `zones[${idx}]`);
    const merged: Record<string, unknown> = {
      ...shared,
      ...entry,
      ...(shared.dsLifecycle && entry.dsLifecycle
        ? { dsLifecycle: { ...(shared.dsLifecycle as Record<string, unknown>), ...(entry.dsLifecycle as Record<string, unknown>) } }
        : {}),
      ...(shared.hsd && entry.hsd
        ? { hsd: { ...(shared.hsd as Record<string, unknown>), ...(entry.hsd as Record<string, unknown>) } }
        : {}),
    };
    const parsed = scopeStatePath(parseZoneSyncConfig(merged));
    if (seenTlds.has(parsed.tld)) {
      throw new Error(`invalid_config: duplicate TLD in zones list: ${parsed.tld}`);
    }
    seenTlds.add(parsed.tld);
    return parsed;
  });
  return {
    mode,
    intervalSeconds,
    ...(claimsDbPath !== undefined ? { claimsDbPath } : {}),
    zones,
  };
}

export interface ZoneSyncRunnerPorts {
  config: ZoneSyncConfig;
  proofs?: V4NamespaceProofPort;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  pdnsClient?: PowerDnsClient;
  observeParent?: (tld: string, nowSeconds: number) => Promise<ParentChainObservation>;
  probeZoneHealth?: (
    requiredPayloads: Array<{ name: string; type: QueryDnsType }>,
    nowSeconds: number,
  ) => Promise<AuthoritativeZoneHealth>;
  /** Optional provider returning app-claimed lowercase label -> lowercase owner wallet for default profile DNS. */
  hostedOwners?: () => Promise<ReadonlyMap<string, string> | undefined>;
  /** Optional claims D1 database for reading active app-claimed holders directly. */
  claimsDb?: D1Database;
  nowSeconds?: () => number;
  initialLifecycle?: DsLifecycleRecord;
}

export interface RunningZoneSyncLoop {
  stop: () => Promise<void>;
  done: Promise<void>;
  cycleCount: () => number;
}

function loadPersistedLifecycle(path: string, tld: string, network: "main" | "regtest"): DsLifecycleRecord {
  if (!existsSync(path)) return createInitialDsLifecycle(tld, network);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as DsLifecycleRecord;
  if (parsed.tld !== tld || parsed.network !== network) {
    throw new Error(`lifecycle_state_mismatch: ${path} tracks ${parsed.tld}/${parsed.network}, expected ${tld}/${network}`);
  }
  return parsed;
}

function persistLifecycleAtomic(path: string, state: DsLifecycleRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, path);
}

export class SignedZoneSyncRunner {
  readonly config: ZoneSyncConfig;
  readonly #pdns: PowerDnsClient;
  readonly #proofs: V4NamespaceProofPort;
  readonly #sourceOptions: () => Promise<SharedV4SourceOptions>;
  readonly #observeParent?: (tld: string, nowSeconds: number) => Promise<ParentChainObservation>;
  readonly #probeZoneHealth?: (
    requiredPayloads: Array<{ name: string; type: QueryDnsType }>,
    nowSeconds: number,
  ) => Promise<AuthoritativeZoneHealth>;
  readonly #hostedOwners?: () => Promise<ReadonlyMap<string, string> | undefined>;
  readonly #nowSeconds: () => number;
  #lifecycle: DsLifecycleRecord;
  #cycleCounter = 0;
  #inProgress = false;

  constructor(ports: ZoneSyncRunnerPorts) {
    this.config = parseZoneSyncConfig(ports.config);
    this.#nowSeconds = ports.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.#pdns = ports.pdnsClient ?? new PowerDnsClient(this.config.pdns);
    if (ports.hostedOwners) {
      this.#hostedOwners = ports.hostedOwners;
    } else if (ports.claimsDb) {
      const db = ports.claimsDb;
      const targetTld = this.config.tld;
      this.#hostedOwners = () => readHostedOwnersFromClaimsDb(db, targetTld);
    } else if (this.config.claimsDbPath) {
      const dbPath = this.config.claimsDbPath;
      const targetTld = this.config.tld;
      // Validate read-only access and required claims tables (including pirate_v4_tlds) at startup.
      const startupCheck = openReadOnlyClaimsDb(dbPath);
      startupCheck.close();
      this.#hostedOwners = async () => {
        const handle = openReadOnlyClaimsDb(dbPath);
        try {
          return handle.readHostedOwners(targetTld);
        } finally {
          handle.close();
        }
      };
    }
    if (this.config.zonePolicy.defaultProfileHost && !this.#hostedOwners) {
      throw new Error(
        "invalid_config: zonePolicy.defaultProfileHost requires claimsDbPath, claimsDb, or hostedOwners port",
      );
    }

    const hsdClient = this.config.hsd
      ? new HsdRpcClient({
          nodeUrl: this.config.hsd.nodeUrl,
          ...(this.config.hsd.apiKey ? { apiKey: this.config.hsd.apiKey } : {}),
          expectedNetwork: this.config.hsd.expectedNetwork,
        })
      : undefined;

    if (ports.proofs) {
      this.#proofs = ports.proofs;
    } else if (hsdClient && this.config.hsd?.expectedNamespaceAuthorizationHash) {
      const expectedAuthHash = this.config.hsd.expectedNamespaceAuthorizationHash;
      const validity = BigInt(this.config.hsd.proofValiditySeconds ?? 3600);
      this.#proofs = {
        verifyNamespace: async (ctx) => {
          const parent = await hsdClient.observeParent(ctx.tld, this.#nowSeconds());
          if (!parent.synced || !parent.rootExists) {
            throw new Error(`authority_stale: HNS namespace ${ctx.tld} is not synced and closed`);
          }
          return {
            namespaceAuthorizationHash: expectedAuthHash,
            validUntil: BigInt(this.#nowSeconds()) + validity,
            finish: async () => {},
          };
        },
      };
    } else {
      throw new Error("invalid_config: either injected proofs port or hsd.expectedNamespaceAuthorizationHash is required");
    }

    this.#sourceOptions =
      ports.sourceOptions ??
      (async (): Promise<SharedV4SourceOptions> => ({
        source: this.config.source,
        expectedSourceSha256: this.config.expectedSourceSha256,
        rpcUrl: this.config.rpcUrl,
        maxAgeSeconds: this.config.maxSourceAgeSeconds,
        cacheVerifiedDeployment: true,
      }));

    this.#observeParent =
      ports.observeParent ??
      (hsdClient ? (tld, nowSec) => hsdClient.observeParent(tld, nowSec) : undefined);

    this.#probeZoneHealth =
      ports.probeZoneHealth ??
      (this.config.authorityProbe
        ? (requiredPayloads, nowSec) =>
            probeAuthoritativeZoneHealth({
              endpoints: this.config.authorityProbe!.endpoints,
              ...(this.config.authorityProbe!.allowLocalForwardingOverride !== undefined
                ? { allowLocalForwardingOverride: this.config.authorityProbe!.allowLocalForwardingOverride }
                : {}),
              zone: this.config.zonePolicy.zone,
              requiredPayloads,
              nowSeconds: nowSec,
              ...(this.config.authorityProbe!.minRrsigMarginSeconds !== undefined
                ? { minRrsigMarginSeconds: this.config.authorityProbe!.minRrsigMarginSeconds }
                : {}),
            })
        : undefined);

    if (ports.initialLifecycle) {
      this.#lifecycle = structuredClone(ports.initialLifecycle);
    } else if (this.config.dsLifecycle.stateFilePath) {
      this.#lifecycle = loadPersistedLifecycle(
        this.config.dsLifecycle.stateFilePath,
        this.config.tld,
        this.config.dsLifecycle.network,
      );
    } else {
      this.#lifecycle = createInitialDsLifecycle(this.config.tld, this.config.dsLifecycle.network);
    }
  }

  get lifecycle(): DsLifecycleRecord {
    return structuredClone(this.#lifecycle);
  }

  #deriveRequiredPayloads(publishedLabels: readonly string[]): Array<{ name: string; type: QueryDnsType }> {
    if (this.config.authorityProbe?.requiredPayloads && this.config.authorityProbe.requiredPayloads.length > 0) {
      return this.config.authorityProbe.requiredPayloads;
    }
    const zone = this.config.zonePolicy.zone;
    for (const rr of this.config.zonePolicy.extraStaticRrsets ?? []) {
      const upper = rr.type.toUpperCase() as QueryDnsType;
      if (VALID_PROBE_TYPES.has(upper) && rr.records.length > 0) {
        return [{ name: normalizeFqdn(rr.name), type: upper }];
      }
    }
    if (publishedLabels.length > 0) {
      return [{ name: `${publishedLabels[0]}.${zone}`, type: "A" }];
    }
    return [];
  }

  async runOnce(): Promise<ZoneSyncCycleResult> {
    if (this.#inProgress) {
      throw new Error("sync_already_in_progress");
    }
    this.#inProgress = true;
    const startedMs = Date.now();
    const cycle = ++this.#cycleCounter;
    try {
      let snapshot;
      try {
        snapshot = await projectV4ClaimsForZone({
          sourceOptions: await this.#sourceOptions(),
          tld: this.config.tld,
          ...(this.config.labels ? { labels: this.config.labels } : {}),
          enumerateFromChain: this.config.enumerateFromChain,
          proofs: this.#proofs,
        });
      } catch (error) {
        // Stale safe-block answers on MegaETH are a reason to wait, not a fatal sync error.
        if (error instanceof V4RegistryError && error.code === "stale_state") {
          const finishedMs = Date.now();
          return {
            schema: "pirate.v4-zone-sync-cycle/1",
            status: "waiting_fresh_source",
            waitingReason: "stale_state",
            retryAfterSeconds: this.config.intervalSeconds,
            cycle,
            startedAtIso: new Date(startedMs).toISOString(),
            finishedAtIso: new Date(finishedMs).toISOString(),
            durationMs: finishedMs - startedMs,
            projection: {
              tld: this.config.tld,
              coverage: this.config.enumerateFromChain ? "complete" : "partial",
              blockNumber: "0",
              blockHash: `0x${"0".repeat(64)}`,
              coveredLabelCount: 0,
              activeRecordCount: 0,
            },
            publish: {
              zone: this.config.zonePolicy.zone,
              action: "unchanged",
              serial: 0,
              coverage: this.config.enumerateFromChain ? "complete" : "partial",
              activeKeyTags: [],
              dsRecords: [],
              dnskeys: [],
              publishedClaimedLabels: [],
              preservedDelegations: [],
              preservedUnlistedDelegations: [],
              preservedUncoveredOwners: [],
              collisionRejections: [],
              changedRrsetCount: 0,
            },
            lifecycle: this.lifecycle,
          };
        }
        throw error;
      }

      const hostedOwnerByLabel = this.#hostedOwners ? await this.#hostedOwners() : undefined;
      const effectivePolicy: StaticZonePolicy =
        this.config.zonePolicy.defaultProfileHost && hostedOwnerByLabel
          ? {
              ...this.config.zonePolicy,
              defaultProfileHost: {
                ...this.config.zonePolicy.defaultProfileHost,
                hostedOwnerByLabel,
              },
            }
          : this.config.zonePolicy;

      const publish = await publishSignedZone(
        this.#pdns,
        effectivePolicy,
        snapshot,
        this.config.publishOptions,
      );

      const nowSec = this.#nowSeconds();
      this.#lifecycle = recordIssuedKeyset(this.#lifecycle, this.config.zonePolicy.zone, publish.dnskeys, nowSec);

      let evaluation: EvaluatedDsSecurityView | undefined;
      let observationError: string | undefined;

      if (this.#observeParent && this.#probeZoneHealth) {
        const requiredPayloads = this.#deriveRequiredPayloads(publish.publishedClaimedLabels);
        try {
          const [parent, zoneHealth] = await Promise.all([
            this.#observeParent(this.config.tld, nowSec),
            this.#probeZoneHealth(requiredPayloads, nowSec),
          ]);
          const applyOptions: ApplyObservationOptions = {
            ...(this.config.dsLifecycle.maxTipAgeSeconds !== undefined
              ? { maxTipAgeSeconds: this.config.dsLifecycle.maxTipAgeSeconds }
              : {}),
            ...(this.config.dsLifecycle.maxPendingAgeSeconds !== undefined
              ? { maxPendingAgeSeconds: this.config.dsLifecycle.maxPendingAgeSeconds }
              : {}),
            ...(this.config.dsLifecycle.minCommittedTreeDepth !== undefined
              ? { minCommittedTreeDepth: this.config.dsLifecycle.minCommittedTreeDepth }
              : {}),
            ...(this.config.dsLifecycle.treeCommitIntervalBlocks !== undefined
              ? { treeCommitIntervalBlocks: this.config.dsLifecycle.treeCommitIntervalBlocks }
              : {}),
            ...(this.config.dsLifecycle.resolvedDelegatedNsAddresses
              ? { resolvedDelegatedNsAddresses: this.config.dsLifecycle.resolvedDelegatedNsAddresses }
              : {}),
          };
          this.#lifecycle = applyParentAndZoneObservation(this.#lifecycle, parent, zoneHealth, applyOptions);
          const evalNow = Math.max(nowSec, parent.observedAtSeconds, zoneHealth.checkedAtSeconds);
          evaluation = evaluateDsDelegationState(
            this.#lifecycle,
            evalNow,
            this.config.dsLifecycle.maxObservationAgeSeconds,
          );
        } catch (error) {
          observationError = error instanceof Error ? error.message : String(error);
          this.#lifecycle = recordObservationOutage(
            this.#lifecycle,
            "observe_parent_ds",
            "observation_cycle_failed",
            observationError,
            nowSec,
          );
          evaluation = evaluateDsDelegationState(
            this.#lifecycle,
            nowSec,
            this.config.dsLifecycle.maxObservationAgeSeconds,
          );
        }
      }

      if (this.config.dsLifecycle.stateFilePath) {
        persistLifecycleAtomic(this.config.dsLifecycle.stateFilePath, this.#lifecycle);
      }

      const finishedMs = Date.now();
      return {
        schema: "pirate.v4-zone-sync-cycle/1",
        status: "synced",
        cycle,
        startedAtIso: new Date(startedMs).toISOString(),
        finishedAtIso: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startedMs,
        projection: {
          tld: snapshot.tld,
          coverage: snapshot.coverage,
          blockNumber: snapshot.blockNumber,
          blockHash: snapshot.blockHash,
          coveredLabelCount: snapshot.coveredLabels.length,
          activeRecordCount: snapshot.records.length,
        },
        publish,
        lifecycle: this.lifecycle,
        ...(evaluation ? { evaluation } : {}),
        ...(observationError ? { observationError } : {}),
      };
    } finally {
      this.#inProgress = false;
    }
  }

  startInterval(options: {
    intervalMs?: number;
    runImmediately?: boolean;
    maxCycles?: number;
    onCycle?: (result: ZoneSyncCycleResult) => void | Promise<void>;
    onError?: (error: unknown) => void | Promise<void>;
  } = {}): RunningZoneSyncLoop {
    const intervalMs = options.intervalMs ?? this.config.intervalSeconds * 1000;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
      throw new Error("invalid_config: intervalMs must be a positive integer");
    }
    const runImmediately = options.runImmediately ?? true;
    const maxCycles = options.maxCycles;
    let stopped = false;
    let completedCycles = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wakeSleep: (() => void) | null = null;

    const sleepCancelable = (ms: number) =>
      new Promise<void>((resolveSleep) => {
        if (stopped) {
          resolveSleep();
          return;
        }
        wakeSleep = resolveSleep;
        timer = setTimeout(() => {
          timer = null;
          wakeSleep = null;
          resolveSleep();
        }, ms);
      });

    const done = (async () => {
      if (!runImmediately) {
        await sleepCancelable(intervalMs);
      }
      while (!stopped) {
        try {
          const result = await this.runOnce();
          completedCycles += 1;
          await options.onCycle?.(result);
        } catch (error) {
          completedCycles += 1;
          await options.onError?.(error);
        }
        if (stopped || (maxCycles !== undefined && completedCycles >= maxCycles)) {
          break;
        }
        await sleepCancelable(intervalMs);
      }
    })();

    const stop = async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (wakeSleep) {
        const wake = wakeSleep;
        wakeSleep = null;
        wake();
      }
      await done;
    };

    return {
      stop,
      done,
      cycleCount: () => completedCycles,
    };
  }
}

export interface MultiTldZoneSyncPorts {
  config: MultiTldZoneSyncConfig;
  proofsForTld?: (tld: string) => V4NamespaceProofPort | undefined;
  sourceOptionsForTld?: (tld: string) => (() => Promise<SharedV4SourceOptions>) | undefined;
  pdnsClientForTld?: (tld: string) => PowerDnsClient | undefined;
  observeParent?: (tld: string, nowSeconds: number) => Promise<ParentChainObservation>;
  probeZoneHealthForTld?: (
    tld: string,
  ) => ((requiredPayloads: Array<{ name: string; type: QueryDnsType }>, nowSeconds: number) => Promise<AuthoritativeZoneHealth>) | undefined;
  hostedOwnersForTld?: (tld: string) => Promise<ReadonlyMap<string, string> | undefined>;
  claimsDb?: D1Database;
  nowSeconds?: () => number;
}

interface ActiveIntervalSpec {
  intervalMs: number;
  runImmediately?: boolean;
  maxCycles?: number;
  onCycle?: (tld: string, result: ZoneSyncCycleResult) => void | Promise<void>;
  onError?: (tld: string, error: unknown) => void | Promise<void>;
  loops: Map<string, RunningZoneSyncLoop>;
  stopped: boolean;
}

/** Derive a StaticZonePolicy for a newly discovered TLD from the community's own settings
 * (its nameserver pattern, server glue IP, and fixed profile host address/TLSA pin), merging
 * optional extra records from `pirate_v4_tlds.zone_policy_json` (such as records from a live move). */
export function deriveZonePolicyForTld(
  basePolicy: StaticZonePolicy,
  baseTld: string,
  targetTld: string,
  extraOverrideJson?: string | null,
): StaticZonePolicy {
  const fromSuffix = `.${baseTld.trim().toLowerCase().replace(/\.$/, "")}.`;
  const toSuffix = `.${targetTld.trim().toLowerCase().replace(/\.$/, "")}.`;
  const targetZone = `${targetTld.trim().toLowerCase().replace(/\.$/, "")}.`;
  const rewriteHost = (fqdn: string): string => {
    const norm = normalizeFqdn(fqdn);
    if (norm.endsWith(fromSuffix)) {
      return `${norm.slice(0, -fromSuffix.length)}${toSuffix}`;
    }
    return norm;
  };
  let extra: Partial<StaticZonePolicy> = {};
  if (extraOverrideJson && extraOverrideJson.trim().length > 0) {
    const parsed = JSON.parse(extraOverrideJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`invalid_zone_policy_json for ${targetTld}: must be a JSON object`);
    }
    extra = parsed as Partial<StaticZonePolicy>;
  }
  const nameservers =
    Array.isArray(extra.nameservers) && extra.nameservers.length > 0
      ? extra.nameservers.map((ns) => normalizeFqdn(String(ns)))
      : basePolicy.nameservers.map(rewriteHost);
  const glue =
    Array.isArray(extra.glue)
      ? extra.glue.map((g) => ({ ...g, name: normalizeFqdn(g.name) }))
      : basePolicy.glue.map((g) => ({ ...g, name: rewriteHost(g.name) }));
  const defaultProfileHost = extra.defaultProfileHost ?? basePolicy.defaultProfileHost;
  return {
    zone: targetZone,
    nameservers,
    glue,
    ...(Array.isArray(extra.extraStaticRrsets) ? { extraStaticRrsets: extra.extraStaticRrsets } : {}),
    delegations: Array.isArray(extra.delegations) ? extra.delegations : [],
    ...(Array.isArray(extra.retireDelegations) ? { retireDelegations: extra.retireDelegations } : {}),
    ...(Array.isArray(extra.reservedLabels) ? { reservedLabels: extra.reservedLabels } : {}),
    ...(defaultProfileHost ? { defaultProfileHost } : {}),
    ...(extra.nsec3Param ?? basePolicy.nsec3Param ? { nsec3Param: extra.nsec3Param ?? basePolicy.nsec3Param } : {}),
  };
}

/** Coordinates one independent SignedZoneSyncRunner per configured TLD.
 * Additional TLDs added to the shared `pirate_v4_tlds` table are discovered automatically
 * at the start of every round and derived from the community's settings without restarting. */
export class MultiTldZoneSyncRunner {
  readonly #runners = new Map<string, SignedZoneSyncRunner>();
  readonly #ports: Omit<MultiTldZoneSyncPorts, "config">;
  readonly #intervalSeconds: number;
  readonly #claimsDbPath?: string;
  readonly #baseConfig?: ZoneSyncConfig;
  readonly #activeIntervals = new Set<ActiveIntervalSpec>();

  constructor(ports: MultiTldZoneSyncPorts) {
    const { config, ...rest } = ports;
    this.#ports = rest;
    this.#intervalSeconds = config.intervalSeconds;
    this.#claimsDbPath = config.claimsDbPath;
    this.#baseConfig = config.zones[0];
    if (this.#claimsDbPath) {
      // Fail closed at startup if the claims database is unreadable or missing required tables (e.g. pirate_v4_tlds).
      const startupCheck = openReadOnlyClaimsDb(this.#claimsDbPath);
      startupCheck.close();
    }
    for (const zoneCfg of config.zones) {
      this.addZone(zoneCfg);
    }
  }

  /** Load any newly persisted TLDs from `pirate_v4_tlds`, derive their zone policy from the
   * community's base settings (merging optional `zone_policy_json` extra records), and attach
   * them as active zone runners without restarting. One malformed row never stops other TLDs. */
  async refreshZonesFromClaimsDb(
    onRowError?: (tld: string, error: unknown) => void | Promise<void>,
  ): Promise<string[]> {
    if (!this.#baseConfig) return [];
    let rows;
    if (this.#ports.claimsDb) {
      rows = await listStoredTlds(this.#ports.claimsDb);
    } else if (this.#claimsDbPath) {
      const handle = openReadOnlyClaimsDb(this.#claimsDbPath);
      try {
        rows = handle.listTlds();
      } finally {
        handle.close();
      }
    } else {
      return [];
    }
    const added: string[] = [];
    for (const row of rows) {
      if (this.#runners.has(row.tld)) continue;
      try {
        const zonePolicy = deriveZonePolicyForTld(
          this.#baseConfig.zonePolicy,
          this.#baseConfig.tld,
          row.tld,
          row.zonePolicyJson,
        );
        let hsdCfg = this.#baseConfig.hsd;
        if (hsdCfg && row.authorizationJson) {
          const authObj = JSON.parse(row.authorizationJson) as { namespaceAuthorizationHash?: unknown };
          if (typeof authObj.namespaceAuthorizationHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(authObj.namespaceAuthorizationHash)) {
            hsdCfg = {
              ...hsdCfg,
              expectedNamespaceAuthorizationHash: authObj.namespaceAuthorizationHash as Hex,
            };
          }
        }
        const authorityProbe = this.#baseConfig.authorityProbe
          ? {
              endpoints: this.#baseConfig.authorityProbe.endpoints,
              ...(this.#baseConfig.authorityProbe.allowLocalForwardingOverride !== undefined
                ? { allowLocalForwardingOverride: this.#baseConfig.authorityProbe.allowLocalForwardingOverride }
                : {}),
              ...(this.#baseConfig.authorityProbe.minRrsigMarginSeconds !== undefined
                ? { minRrsigMarginSeconds: this.#baseConfig.authorityProbe.minRrsigMarginSeconds }
                : {}),
            }
          : undefined;
        // Strip baseTld suffix from base stateFilePath before deriving target TLD's own state file.
        let dsLifecycleCfg = this.#baseConfig.dsLifecycle;
        if (dsLifecycleCfg.stateFilePath) {
          const basePath = dsLifecycleCfg.stateFilePath;
          const baseSuffixMatch = new RegExp(`\\.${this.#baseConfig.tld}(\\.[a-z0-9]+)?$`, "i").exec(basePath);
          const unprefixedBase = baseSuffixMatch
            ? `${basePath.slice(0, baseSuffixMatch.index)}${baseSuffixMatch[1] ?? ""}`
            : basePath;
          dsLifecycleCfg = {
            ...dsLifecycleCfg,
            stateFilePath: derivePerTldStateFilePath(unprefixedBase, row.tld),
          };
        }
        this.addZone({
          ...this.#baseConfig,
          tld: row.tld,
          zonePolicy,
          dsLifecycle: dsLifecycleCfg,
          ...(hsdCfg ? { hsd: hsdCfg } : {}),
          ...(authorityProbe ? { authorityProbe } : {}),
          ...(this.#claimsDbPath ? { claimsDbPath: this.#claimsDbPath } : {}),
        });
        added.push(row.tld);
      } catch (rowError) {
        await onRowError?.(row.tld, rowError);
      }
    }
    return added;
  }

  addZone(zoneCfg: ZoneSyncConfig): SignedZoneSyncRunner {
    const mergedCfg =
      !zoneCfg.claimsDbPath && this.#claimsDbPath
        ? { ...zoneCfg, claimsDbPath: this.#claimsDbPath }
        : zoneCfg;
    const rawParsed = parseZoneSyncConfig(mergedCfg);
    const parsed: ZoneSyncConfig = rawParsed.dsLifecycle.stateFilePath
      ? {
          ...rawParsed,
          dsLifecycle: {
            ...rawParsed.dsLifecycle,
            stateFilePath: derivePerTldStateFilePath(rawParsed.dsLifecycle.stateFilePath, rawParsed.tld),
          },
        }
      : rawParsed;
    if (this.#runners.has(parsed.tld)) {
      throw new Error(`duplicate_zone_runner: ${parsed.tld}`);
    }
    const proofs = this.#ports.proofsForTld?.(parsed.tld);
    const sourceOptions = this.#ports.sourceOptionsForTld?.(parsed.tld);
    const pdnsClient = this.#ports.pdnsClientForTld?.(parsed.tld);
    const probeZoneHealth = this.#ports.probeZoneHealthForTld?.(parsed.tld);
    const runner = new SignedZoneSyncRunner({
      config: parsed,
      ...(proofs ? { proofs } : {}),
      ...(sourceOptions ? { sourceOptions } : {}),
      ...(pdnsClient ? { pdnsClient } : {}),
      ...(this.#ports.observeParent ? { observeParent: this.#ports.observeParent } : {}),
      ...(probeZoneHealth ? { probeZoneHealth } : {}),
      ...(this.#ports.hostedOwnersForTld ? { hostedOwners: () => this.#ports.hostedOwnersForTld!(parsed.tld) } : {}),
      ...(this.#ports.claimsDb ? { claimsDb: this.#ports.claimsDb } : {}),
      ...(this.#ports.nowSeconds ? { nowSeconds: this.#ports.nowSeconds } : {}),
    });
    this.#runners.set(parsed.tld, runner);
    for (const spec of this.#activeIntervals) {
      if (spec.stopped || spec.loops.has(parsed.tld)) continue;
      spec.loops.set(
        parsed.tld,
        runner.startInterval({
          intervalMs: spec.intervalMs,
          ...(spec.runImmediately !== undefined ? { runImmediately: spec.runImmediately } : {}),
          ...(spec.maxCycles !== undefined ? { maxCycles: spec.maxCycles } : {}),
          onCycle: (res) => spec.onCycle?.(parsed.tld, res),
          onError: (err) => spec.onError?.(parsed.tld, err),
        }),
      );
    }
    return runner;
  }

  tlds(): string[] {
    return Array.from(this.#runners.keys());
  }

  getRunner(tld: string): SignedZoneSyncRunner | undefined {
    return this.#runners.get(tld.trim().toLowerCase());
  }

  async runOnce(tld: string): Promise<ZoneSyncCycleResult> {
    const runner = this.getRunner(tld);
    if (!runner) throw new Error(`unknown_zone_tld: ${tld}`);
    return runner.runOnce();
  }

  /** Run one sync cycle across every TLD independently; a failure on one TLD (or one malformed
   * row in `pirate_v4_tlds`) is recorded and never prevents subsequent TLDs from syncing. */
  async runOnceAll(): Promise<Record<string, ZoneSyncCycleResult | ZoneSyncErrorResult>> {
    const out: Record<string, ZoneSyncCycleResult | ZoneSyncErrorResult> = {};
    await this.refreshZonesFromClaimsDb((tld, error) => {
      out[tld] = {
        schema: "pirate.v4-zone-sync-cycle/1",
        status: "error",
        tld,
        error: error instanceof Error ? error.message : String(error),
      };
    });
    for (const [tld, runner] of this.#runners) {
      try {
        out[tld] = await runner.runOnce();
      } catch (error) {
        out[tld] = {
          schema: "pirate.v4-zone-sync-cycle/1",
          status: "error",
          tld,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return out;
  }

  startInterval(options: {
    intervalMs?: number;
    runImmediately?: boolean;
    maxCycles?: number;
    onCycle?: (tld: string, result: ZoneSyncCycleResult) => void | Promise<void>;
    onError?: (tld: string, error: unknown) => void | Promise<void>;
  } = {}): RunningZoneSyncLoop {
    const spec: ActiveIntervalSpec = {
      intervalMs: options.intervalMs ?? this.#intervalSeconds * 1000,
      runImmediately: options.runImmediately,
      maxCycles: options.maxCycles,
      onCycle: options.onCycle,
      onError: options.onError,
      loops: new Map<string, RunningZoneSyncLoop>(),
      stopped: false,
    };
    this.#activeIntervals.add(spec);
    for (const [tld, runner] of this.#runners) {
      spec.loops.set(
        tld,
        runner.startInterval({
          intervalMs: spec.intervalMs,
          ...(spec.runImmediately !== undefined ? { runImmediately: spec.runImmediately } : {}),
          ...(spec.maxCycles !== undefined ? { maxCycles: spec.maxCycles } : {}),
          onCycle: (res) => spec.onCycle?.(tld, res),
          onError: (err) => spec.onError?.(tld, err),
        }),
      );
    }

    // Discover newly added TLDs from `pirate_v4_tlds` immediately and at the start of every round.
    let discoveryTimer: ReturnType<typeof setInterval> | null = null;
    const runDiscovery = () => {
      if (spec.stopped) return;
      void this.refreshZonesFromClaimsDb((tld, err) => spec.onError?.(tld, err)).catch((err) => {
        void spec.onError?.("_claims_db", err);
      });
    };
    if (this.#claimsDbPath || this.#ports.claimsDb) {
      runDiscovery();
      discoveryTimer = setInterval(runDiscovery, spec.intervalMs);
      discoveryTimer.unref?.();
    }

    let stopResolve!: () => void;
    const stopSignal = new Promise<void>((resolveStop) => {
      stopResolve = resolveStop;
    });
    const done = (async () => {
      if (spec.maxCycles !== undefined) {
        await Promise.all(Array.from(spec.loops.values(), (l) => l.done));
      } else {
        await stopSignal;
      }
      if (discoveryTimer) {
        clearInterval(discoveryTimer);
        discoveryTimer = null;
      }
      await Promise.all(Array.from(spec.loops.values(), (l) => l.done));
      this.#activeIntervals.delete(spec);
    })();
    return {
      stop: async () => {
        spec.stopped = true;
        if (discoveryTimer) {
          clearInterval(discoveryTimer);
          discoveryTimer = null;
        }
        await Promise.all(Array.from(spec.loops.values(), (l) => l.stop()));
        stopResolve();
        await done;
      },
      done,
      cycleCount: () => Array.from(spec.loops.values()).reduce((sum, l) => sum + l.cycleCount(), 0),
    };
  }
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      once: { type: "boolean" },
      interval: { type: "string" },
    },
  });
  const configPath = values.config ?? process.env.PIRATE_ZONE_SYNC_CONFIG_PATH;
  if (!configPath) {
    throw new Error("usage: node services/pirate-zone-sync-runner.ts --config <path.json> [--once | --interval <sec>]");
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...raw };
  if (values.once) merged.mode = "once";
  if (values.interval) {
    merged.mode = "interval";
    merged.intervalSeconds = Number(values.interval);
  }
  if (merged.pdns && typeof merged.pdns === "object" && !Array.isArray(merged.pdns) && process.env.PIRATE_PDNS_API_KEY) {
    merged.pdns = { ...(merged.pdns as Record<string, unknown>), apiKey: process.env.PIRATE_PDNS_API_KEY };
  }
  if (merged.hsd && typeof merged.hsd === "object" && !Array.isArray(merged.hsd) && process.env.PIRATE_ZONE_HSD_API_KEY) {
    merged.hsd = { ...(merged.hsd as Record<string, unknown>), apiKey: process.env.PIRATE_ZONE_HSD_API_KEY };
  }
  if (process.env.PIRATE_CLAIMS_DB_PATH && !merged.claimsDbPath) {
    merged.claimsDbPath = process.env.PIRATE_CLAIMS_DB_PATH;
  }

  // Always run through MultiTldZoneSyncRunner (for both single-TLD and multi-TLD configs)
  // so newly admitted TLDs in `pirate_v4_tlds` are picked up automatically on every round.
  const multiConfig = parseMultiZoneSyncConfig(merged);
  const multiRunner = new MultiTldZoneSyncRunner({ config: multiConfig });
  if (multiConfig.mode === "once") {
    const results = await multiRunner.runOnceAll();
    const out = !Array.isArray(merged.zones) && multiConfig.zones.length === 1 && Object.keys(results).length === 1
      ? results[multiConfig.zones[0]!.tld]
      : results;
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return;
  }
  const loop = multiRunner.startInterval({
    onCycle: (tld, result) => {
      process.stdout.write(`${JSON.stringify({ tld, ...result })}\n`);
    },
    onError: (tld, error) => {
      console.error(JSON.stringify({ event: "zone_sync_cycle_error", tld, message: error instanceof Error ? error.message : String(error) }));
    },
  });
  const handleSignal = (signal: string) => {
    void loop.stop().then(
      () => {
        process.stdout.write(`${JSON.stringify({ event: "zone_sync_stopped", signal, cycles: loop.cycleCount() })}\n`);
        process.exit(0);
      },
      (err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  await loop.done;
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

const isMain = isMainEntrypoint();
if (isMain) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
