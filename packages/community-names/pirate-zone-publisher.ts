// Standalone PowerDNS Authoritative 5.1 signed `.pirate` zone publisher.
// Projects active V4 claimed names from ONE pinned safe block alongside static
// apex/glue records and separately delegated subzones, preserves DNSSEC keys
// (never rotating keys underneath a published DS), enforces ownership- and
// coverage-aware deletion (preserving unlisted delegations and uncovered labels),
// and cryptographically verifies served DNSKEY/SOA/payload RRSIGs.
import type { Hex } from "viem";
import {
  computeDsFromDnskey,
  formatDsString,
  parseDnskeyString,
  parseDsString,
  sameDs,
  verifyRrsetRrsig,
  type AuthoritativeZoneHealth,
  type DnskeyRecord,
  type DsRecord,
} from "./hns-ds-lifecycle.ts";
import { DNS_TYPE_CODES, queryDnsTcp, queryDnsUdp, type ParsedRrsig, type QueryDnsType } from "./hns-regtest-dns.ts";
import { resolveSharedNamesV4, type V4NamespaceProofPort } from "./v4-claims.ts";
import { isCanonicalSharedLabel, sharedNamespaceIdFor, type DnsType } from "./v4-codec.ts";
import type { PinnedBlock, SharedV4SourceOptions } from "./v4-source.ts";

export interface ZoneRrset {
  name: string;
  type: string;
  ttl: number;
  records: string[];
}

export interface DelegatedSubzoneSpec {
  name: string;
  nameservers: string[];
  glue?: Array<{ name: string; type: "A" | "AAAA"; address: string }>;
  ds?: DsRecord[];
  ttl?: number;
}

export interface StaticZonePolicy {
  zone: string;
  /** Optional explicit V4 namespaceId binding; defaults to sharedNamespaceIdFor(zone). */
  expectedNamespaceId?: Hex;
  nameservers: string[];
  glue: Array<{ name: string; type: "A" | "AAAA"; address: string; ttl?: number }>;
  extraStaticRrsets?: ZoneRrset[];
  delegations: DelegatedSubzoneSpec[];
  /** Delegations explicitly scheduled for retirement; any other existing subzone delegation
   * found in PowerDNS is preserved untouched rather than silently deleted. */
  retireDelegations?: string[];
  reservedLabels?: string[];
  nsec3Param?: string;
}

export interface RegistryClaimedRecordInput {
  label: string;
  dns: Partial<Record<DnsType, { ttl: number; values: (string | string[])[] }>>;
  holder?: string;
  tokenId?: string;
  recordVersion?: string;
}

export interface ZoneProjectionSnapshot {
  tld: string;
  namespaceId?: Hex;
  coverage: "complete" | "partial";
  blockNumber: string;
  blockHash: Hex;
  blockTimestamp: string;
  coveredLabels: string[];
  records: RegistryClaimedRecordInput[];
}

export interface PublishZoneOptions {
  /** "managed-only" (default) only deletes stale RRsets for coveredLabels and never deletes
   * uncovered labels, unrelated static hosts, or unlisted delegations.
   * "authoritative-full-zone" requires coverage === "complete" and still protects unlisted
   * subzone delegations unless explicitly named in policy.retireDelegations. */
  deletionPolicy?: "managed-only" | "authoritative-full-zone";
  /** When true, refuse to auto-create a missing zone (protects pre-existing signed live zones
   * such as ns1.pirate/ns2.pirate from accidentally minting new DNSSEC keys on a 404). */
  requireExistingZone?: boolean;
}

export interface PowerDnsConfig {
  apiBaseUrl: string;
  apiKey: string;
  serverId?: string;
}

export interface PowerDnsCryptokey {
  id: number;
  keytype: string;
  active: boolean;
  published?: boolean;
  flags: number;
  algorithm: string;
  bits: number;
  dnskey: string;
  ds?: string[];
}

export interface ZonePlanResult {
  zone: string;
  rrsets: ZoneRrset[];
  publishedClaimedLabels: string[];
  preservedDelegations: string[];
  collisionRejections: Array<{ label: string; reason: string }>;
}

export interface ZonePublishReceipt {
  zone: string;
  action: "created" | "patched" | "unchanged";
  serial: number;
  coverage: "complete" | "partial";
  projectionBlockNumber?: string;
  projectionBlockHash?: Hex;
  activeKeyTags: number[];
  dsRecords: DsRecord[];
  dnskeys: DnskeyRecord[];
  publishedClaimedLabels: string[];
  preservedDelegations: string[];
  preservedUnlistedDelegations: string[];
  preservedUncoveredOwners: string[];
  collisionRejections: Array<{ label: string; reason: string }>;
  changedRrsetCount: number;
}

export function normalizeFqdn(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) throw new Error("empty DNS owner name");
  return trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
}

function escapeTxtSegment(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function formatTxtRecordContent(entry: string | string[]): string {
  const parts = Array.isArray(entry) ? entry : [entry];
  return parts.map(escapeTxtSegment).join(" ");
}

function isSameOrDescendant(candidateFqdn: string, ancestorFqdn: string): boolean {
  const c = normalizeFqdn(candidateFqdn);
  const a = normalizeFqdn(ancestorFqdn);
  return c === a || c.endsWith(`.${a}`);
}

/** Deterministic zone compiler merging static apex/glue, preserved delegations, and V4 claimed records. */
export function buildSignedZonePlan(
  policy: StaticZonePolicy,
  claimedRecords: readonly RegistryClaimedRecordInput[],
  extraProtectedDelegations: readonly string[] = [],
): ZonePlanResult {
  const zone = normalizeFqdn(policy.zone);
  const byKey = new Map<string, ZoneRrset>();
  const addRrset = (rrset: ZoneRrset) => {
    const name = normalizeFqdn(rrset.name);
    const type = rrset.type.toUpperCase();
    const key = `${name}|${type}`;
    const existing = byKey.get(key);
    const sortedRecords = Array.from(new Set([...(existing?.records ?? []), ...rrset.records])).sort();
    byKey.set(key, { name, type, ttl: rrset.ttl, records: sortedRecords });
  };

  const protectedOwners = new Set<string>([zone]);
  for (const ns of policy.nameservers) protectedOwners.add(normalizeFqdn(ns));
  for (const glue of policy.glue) {
    const owner = normalizeFqdn(glue.name);
    protectedOwners.add(owner);
    addRrset({ name: owner, type: glue.type, ttl: glue.ttl ?? 300, records: [glue.address] });
  }
  for (const extra of policy.extraStaticRrsets ?? []) {
    protectedOwners.add(normalizeFqdn(extra.name));
    addRrset(extra);
  }
  for (const reserved of policy.reservedLabels ?? []) {
    protectedOwners.add(normalizeFqdn(reserved.includes(".") ? reserved : `${reserved}.${zone}`));
  }

  const delegatedSubzones: string[] = [];
  for (const del of policy.delegations) {
    const subzone = normalizeFqdn(del.name.includes(".") ? del.name : `${del.name}.${zone}`);
    if (!subzone.endsWith(`.${zone}`) || subzone === zone) {
      throw new Error(`delegated subzone ${subzone} must be a strict child of ${zone}`);
    }
    const ttl = del.ttl ?? 300;
    delegatedSubzones.push(subzone);
    addRrset({ name: subzone, type: "NS", ttl, records: del.nameservers.map(normalizeFqdn) });
    for (const g of del.glue ?? []) {
      const glueOwner = normalizeFqdn(g.name);
      if (!isSameOrDescendant(glueOwner, subzone)) {
        throw new Error(`delegation glue ${glueOwner} must live under ${subzone}`);
      }
      addRrset({ name: glueOwner, type: g.type, ttl, records: [g.address] });
    }
    if (del.ds && del.ds.length > 0) {
      addRrset({ name: subzone, type: "DS", ttl, records: del.ds.map(formatDsString) });
    }
  }
  const allProtectedSubzones = Array.from(
    new Set([...delegatedSubzones, ...extraProtectedDelegations.map(normalizeFqdn)]),
  );

  const publishedClaimedLabels: string[] = [];
  const collisionRejections: Array<{ label: string; reason: string }> = [];
  const seenLabels = new Set<string>();

  for (const entry of claimedRecords) {
    const label = entry.label.toLowerCase();
    if (!isCanonicalSharedLabel(label, 8)) {
      collisionRejections.push({ label, reason: "invalid_label_below_free_policy" });
      continue;
    }
    if (seenLabels.has(label)) {
      collisionRejections.push({ label, reason: "duplicate_registry_label" });
      continue;
    }
    seenLabels.add(label);
    const owner = `${label}.${zone}`;
    if (protectedOwners.has(owner)) {
      collisionRejections.push({ label, reason: "collides_with_reserved_or_static_host" });
      continue;
    }
    if (allProtectedSubzones.some((sub) => isSameOrDescendant(owner, sub))) {
      collisionRejections.push({ label, reason: "collides_with_separately_delegated_subzone" });
      continue;
    }
    const dnsTypes = (Object.keys(entry.dns) as DnsType[]).filter((t) => {
      const set = entry.dns[t];
      return set && set.values.length > 0;
    });
    if (dnsTypes.length === 0) continue;
    if (dnsTypes.includes("CNAME") && dnsTypes.length > 1) {
      collisionRejections.push({ label, reason: "cname_exclusivity_violation" });
      continue;
    }
    for (const type of dnsTypes) {
      const set = entry.dns[type]!;
      const boundedTtl = Math.floor(set.ttl);
      if (!Number.isFinite(boundedTtl) || boundedTtl <= 0) {
        collisionRejections.push({ label, reason: "ttl_expired" });
        continue;
      }
      const records = set.values.map((val) => {
        if (type === "TXT") return formatTxtRecordContent(val);
        if (type === "CNAME") return normalizeFqdn(String(val));
        return String(val);
      });
      // Never raise a resolver-bounded TTL (e.g., 7s near expiry) above its remaining lifetime.
      addRrset({ name: owner, type, ttl: Math.min(boundedTtl, 86400), records });
    }
    publishedClaimedLabels.push(label);
  }

  const rrsets = Array.from(byKey.values()).sort((a, b) =>
    a.name === b.name ? a.type.localeCompare(b.type) : a.name.localeCompare(b.name),
  );
  return {
    zone,
    rrsets,
    publishedClaimedLabels: publishedClaimedLabels.sort(),
    preservedDelegations: delegatedSubzones.sort(),
    collisionRejections,
  };
}

/** Read V4 claims at ONE single canonical safe block (complete on-chain enumeration by default). */
export async function projectV4ClaimsForZone(options: {
  sourceOptions: SharedV4SourceOptions;
  tld: string;
  labels?: readonly string[];
  enumerateFromChain?: boolean;
  proofs: V4NamespaceProofPort;
  onAfterOpen?: (block: PinnedBlock) => Promise<void>;
}): Promise<ZoneProjectionSnapshot> {
  const resolved = await resolveSharedNamesV4(
    options.sourceOptions,
    {
      tld: options.tld,
      labels: options.labels,
      enumerateFromChain: options.enumerateFromChain ?? options.labels === undefined,
      dnsTypes: ["A", "AAAA", "TXT", "CNAME"],
      onAfterOpen: options.onAfterOpen,
    },
    options.proofs,
  );
  return {
    tld: resolved.tld,
    namespaceId: resolved.namespaceId,
    coverage: resolved.coverage,
    blockNumber: resolved.block.number.toString(),
    blockHash: resolved.block.hash,
    blockTimestamp: resolved.block.timestamp.toString(),
    coveredLabels: resolved.coveredLabels,
    records: resolved.activeEntries.map((entry) => ({
      label: entry.label,
      dns: entry.records.dns,
      holder: entry.token.holder,
      tokenId: entry.token.tokenId.toString(),
      recordVersion: entry.token.recordVersion.toString(),
    })),
  };
}

const PDNS_PROTECTED_TYPES = new Set(["SOA", "DNSKEY", "NSEC3PARAM"]);

interface PowerDnsZoneResponse {
  name: string;
  serial: number;
  dnssec: boolean;
  rrsets?: Array<{
    name: string;
    type: string;
    ttl: number;
    records: Array<{ content: string; disabled: boolean }>;
  }>;
}

export class PowerDnsClient {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly serverId: string;

  constructor(config: PowerDnsConfig) {
    this.baseUrl = config.apiBaseUrl.replace(/\/$/, "");
    this.apiKey = config.apiKey;
    this.serverId = config.serverId ?? "localhost";
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T | null }> {
    const response = await fetch(`${this.baseUrl}/api/v1/servers/${this.serverId}${path}`, {
      ...init,
      headers: {
        "X-API-Key": this.apiKey,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (response.status === 404) return { status: 404, data: null };
    if (response.status === 204) return { status: 204, data: null };
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`PowerDNS API ${init.method ?? "GET"} ${path} failed (${response.status}): ${text}`);
    }
    return { status: response.status, data: text ? (JSON.parse(text) as T) : null };
  }

  getZone(zone: string) {
    return this.request<PowerDnsZoneResponse>(`/zones/${encodeURIComponent(normalizeFqdn(zone))}`);
  }

  async getCryptokeys(zone: string): Promise<PowerDnsCryptokey[]> {
    const res = await this.request<PowerDnsCryptokey[]>(`/zones/${encodeURIComponent(normalizeFqdn(zone))}/cryptokeys`);
    if (!res.data) throw new Error(`cryptokeys not found for ${zone}`);
    return res.data;
  }

  async createSignedZone(plan: ZonePlanResult, nameservers: readonly string[], nsec3Param = "1 0 0 -"): Promise<void> {
    await this.request("/zones", {
      method: "POST",
      body: JSON.stringify({
        name: plan.zone,
        kind: "Native",
        nameservers: nameservers.map(normalizeFqdn),
        dnssec: true,
        nsec3param: nsec3Param,
        rrsets: plan.rrsets.map((rr) => ({
          name: rr.name,
          type: rr.type,
          ttl: rr.ttl,
          records: rr.records.map((content) => ({ content, disabled: false })),
        })),
      }),
    });
    await this.rectifyZone(plan.zone);
  }

  async patchZone(
    zone: string,
    rrsets: Array<{ name: string; type: string; ttl?: number; changetype: "REPLACE" | "DELETE"; records: Array<{ content: string; disabled: boolean }> }>,
  ): Promise<void> {
    await this.request(`/zones/${encodeURIComponent(normalizeFqdn(zone))}`, {
      method: "PATCH",
      body: JSON.stringify({ rrsets }),
    });
  }

  async rectifyZone(zone: string): Promise<void> {
    await this.request(`/zones/${encodeURIComponent(normalizeFqdn(zone))}/rectify`, { method: "PUT" });
  }
}

function extractVerifiedActiveKeys(zone: string, keys: readonly PowerDnsCryptokey[]): {
  dnskeys: DnskeyRecord[];
  dsRecords: DsRecord[];
  activeKeyTags: number[];
} {
  const active = keys.filter((k) => k.active && (k.flags === 257 || k.keytype === "ksk" || k.keytype === "csk"));
  if (active.length === 0) throw new Error(`no active KSK/CSK signing keys for ${zone}`);
  const dnskeys: DnskeyRecord[] = [];
  const dsRecords: DsRecord[] = [];
  const activeKeyTags: number[] = [];
  for (const key of active) {
    const parsedKey = parseDnskeyString(key.dnskey);
    dnskeys.push(parsedKey);
    const computedSha256 = computeDsFromDnskey(zone, parsedKey, 2);
    const computedSha384 = computeDsFromDnskey(zone, parsedKey, 4);
    activeKeyTags.push(computedSha256.keyTag);
    const pdnsDs = (key.ds ?? []).map(parseDsString);
    if (pdnsDs.length > 0 && !pdnsDs.some((d) => sameDs(d, computedSha256))) {
      throw new Error(`PowerDNS DS mismatch against independently recomputed SHA-256 DS for ${zone}`);
    }
    dsRecords.push(computedSha256, computedSha384);
  }
  return { dnskeys, dsRecords, activeKeyTags: activeKeyTags.sort((a, b) => a - b) };
}

function isZoneProjectionSnapshot(input: ZoneProjectionSnapshot | readonly RegistryClaimedRecordInput[]): input is ZoneProjectionSnapshot {
  return !Array.isArray(input) && typeof input === "object" && input !== null && "coverage" in input && "records" in input;
}

/** Publish or incrementally update a DNSSEC-signed zone without rotating keys or deleting
 * unlisted subzone delegations or uncovered owners. */
export async function publishSignedZone(
  pdns: PowerDnsClient,
  policy: StaticZonePolicy,
  input: ZoneProjectionSnapshot | readonly RegistryClaimedRecordInput[],
  options: PublishZoneOptions = {},
): Promise<ZonePublishReceipt> {
  const zone = normalizeFqdn(policy.zone);
  const policyTld = zone.slice(0, -1);
  const expectedNamespaceId = (
    policy.expectedNamespaceId ??
    (isCanonicalSharedLabel(policyTld, 1) ? sharedNamespaceIdFor(policyTld) : undefined)
  )?.toLowerCase();
  if (isZoneProjectionSnapshot(input)) {
    const snapshotZone = normalizeFqdn(input.tld);
    if (snapshotZone !== zone) {
      throw new Error(
        `projection_zone_mismatch: snapshot tld ${snapshotZone} does not match policy zone ${zone}`,
      );
    }
    if (input.namespaceId && expectedNamespaceId && input.namespaceId.toLowerCase() !== expectedNamespaceId) {
      throw new Error(
        `projection_namespace_mismatch: snapshot namespaceId ${input.namespaceId} does not match policy zone ${zone} (${expectedNamespaceId})`,
      );
    }
  }
  const deletionPolicy = options.deletionPolicy ?? "managed-only";
  const snapshot: ZoneProjectionSnapshot = isZoneProjectionSnapshot(input)
    ? input
    : {
        tld: policyTld,
        ...(expectedNamespaceId ? { namespaceId: expectedNamespaceId as Hex } : {}),
        coverage: "partial",
        blockNumber: "0",
        blockHash: `0x${"0".repeat(64)}`,
        blockTimestamp: "0",
        coveredLabels: input.map((r) => r.label.toLowerCase()),
        records: [...input],
      };

  if (deletionPolicy === "authoritative-full-zone" && snapshot.coverage !== "complete") {
    throw new Error("incomplete_projection_refused: authoritative-full-zone requires complete single-block coverage");
  }

  const existing = await pdns.getZone(zone);
  const retireDelegations = new Set(
    (policy.retireDelegations ?? []).map((d) => normalizeFqdn(d.includes(".") ? d : `${d}.${zone}`)),
  );
  const listedDelegations = new Set(
    policy.delegations.map((d) => normalizeFqdn(d.name.includes(".") ? d.name : `${d.name}.${zone}`)),
  );

  // Discover existing unlisted subzone delegations in PowerDNS so they are NEVER silently deleted or shadowed.
  const unlistedDelegations = new Set<string>();
  if (existing.data) {
    for (const rr of existing.data.rrsets ?? []) {
      const owner = normalizeFqdn(rr.name);
      if (rr.type.toUpperCase() === "NS" && owner !== zone && owner.endsWith(`.${zone}`)) {
        if (!listedDelegations.has(owner) && !retireDelegations.has(owner)) {
          unlistedDelegations.add(owner);
        }
      }
    }
  }
  const preservedUnlistedDelegations = Array.from(unlistedDelegations).sort();

  const plan = buildSignedZonePlan(policy, snapshot.records, preservedUnlistedDelegations);

  if (existing.status === 404 || !existing.data) {
    if (options.requireExistingZone) {
      throw new Error(`existing_zone_required: refusing to auto-create missing signed zone ${plan.zone}`);
    }
    await pdns.createSignedZone(plan, policy.nameservers, policy.nsec3Param ?? "1 0 0 -");
    const created = await pdns.getZone(plan.zone);
    if (!created.data) throw new Error(`created zone ${plan.zone} could not be read back`);
    const keys = extractVerifiedActiveKeys(plan.zone, await pdns.getCryptokeys(plan.zone));
    return {
      zone: plan.zone,
      action: "created",
      serial: created.data.serial,
      coverage: snapshot.coverage,
      ...(snapshot.blockNumber !== "0" ? { projectionBlockNumber: snapshot.blockNumber, projectionBlockHash: snapshot.blockHash } : {}),
      ...keys,
      publishedClaimedLabels: plan.publishedClaimedLabels,
      preservedDelegations: plan.preservedDelegations,
      preservedUnlistedDelegations: [],
      preservedUncoveredOwners: [],
      collisionRejections: plan.collisionRejections,
      changedRrsetCount: plan.rrsets.length,
    };
  }

  if (!existing.data.dnssec) {
    throw new Error(`unsigned_existing_zone_refused: existing zone ${plan.zone} does not have DNSSEC enabled`);
  }
  const beforeKeys = extractVerifiedActiveKeys(plan.zone, await pdns.getCryptokeys(plan.zone));

  const desiredByKey = new Map<string, ZoneRrset>();
  for (const rr of plan.rrsets) desiredByKey.set(`${rr.name}|${rr.type}`, rr);

  const currentByKey = new Map<string, ZoneRrset>();
  for (const rr of existing.data.rrsets ?? []) {
    const name = normalizeFqdn(rr.name);
    const type = rr.type.toUpperCase();
    if (PDNS_PROTECTED_TYPES.has(type)) continue;
    if (name === plan.zone && type === "NS") continue;
    const records = rr.records.filter((r) => !r.disabled).map((r) => r.content).sort();
    currentByKey.set(`${name}|${type}`, { name, type, ttl: rr.ttl, records });
  }

  const coveredOwners = new Set(snapshot.coveredLabels.map((label) => normalizeFqdn(`${label}.${zone}`)));
  const preservedUncoveredOwners = new Set<string>();

  const patchRrsets: Array<{
    name: string;
    type: string;
    ttl?: number;
    changetype: "REPLACE" | "DELETE";
    records: Array<{ content: string; disabled: boolean }>;
  }> = [];

  for (const [key, desired] of desiredByKey) {
    const current = currentByKey.get(key);
    if (
      !current ||
      current.ttl !== desired.ttl ||
      current.records.length !== desired.records.length ||
      current.records.some((val, idx) => val !== desired.records[idx])
    ) {
      patchRrsets.push({
        name: desired.name,
        type: desired.type,
        ttl: desired.ttl,
        changetype: "REPLACE",
        records: desired.records.map((content) => ({ content, disabled: false })),
      });
    }
  }

  for (const [key, current] of currentByKey) {
    if (desiredByKey.has(key)) continue;
    // Always preserve unlisted delegations (NS, DS, and in-bailiwick glue) unless explicitly retired!
    if (preservedUnlistedDelegations.some((sub) => isSameOrDescendant(current.name, sub))) {
      continue;
    }
    const explicitlyRetiredDelegation = Array.from(retireDelegations).some((sub) => isSameOrDescendant(current.name, sub));
    if (explicitlyRetiredDelegation) {
      patchRrsets.push({ name: current.name, type: current.type, changetype: "DELETE", records: [] });
      continue;
    }
    if (deletionPolicy === "managed-only") {
      // Only delete stale RRsets for labels explicitly covered by this projection snapshot.
      if (coveredOwners.has(current.name)) {
        patchRrsets.push({ name: current.name, type: current.type, changetype: "DELETE", records: [] });
      } else {
        preservedUncoveredOwners.add(current.name);
      }
    } else {
      // authoritative-full-zone (already verified coverage === "complete"): delete non-delegation orphans.
      patchRrsets.push({ name: current.name, type: current.type, changetype: "DELETE", records: [] });
    }
  }

  if (patchRrsets.length > 0) {
    await pdns.patchZone(plan.zone, patchRrsets);
    await pdns.rectifyZone(plan.zone);
  }

  const afterKeys = extractVerifiedActiveKeys(plan.zone, await pdns.getCryptokeys(plan.zone));
  const beforeDs = beforeKeys.dsRecords.map(formatDsString).sort();
  const afterDs = afterKeys.dsRecords.map(formatDsString).sort();
  if (beforeDs.length !== afterDs.length || beforeDs.some((d, i) => d !== afterDs[i])) {
    throw new Error(`key_rotation_invariant_violated: active DS set changed during zone publish for ${plan.zone}`);
  }
  const updated = await pdns.getZone(plan.zone);
  return {
    zone: plan.zone,
    action: patchRrsets.length > 0 ? "patched" : "unchanged",
    serial: updated.data?.serial ?? existing.data.serial,
    coverage: snapshot.coverage,
    ...(snapshot.blockNumber !== "0" ? { projectionBlockNumber: snapshot.blockNumber, projectionBlockHash: snapshot.blockHash } : {}),
    ...afterKeys,
    publishedClaimedLabels: plan.publishedClaimedLabels,
    preservedDelegations: plan.preservedDelegations,
    preservedUnlistedDelegations,
    preservedUncoveredOwners: Array.from(preservedUncoveredOwners).sort(),
    collisionRejections: plan.collisionRejections,
    changedRrsetCount: patchRrsets.length,
  };
}

/** Cryptographically verify authoritative DNSSEC health directly against serving nameserver endpoint(s).
 * Validates DNSKEY self-signature, SOA signature, and required payload RRset signatures
 * using RFC 4034/4035 canonical wire construction and node:crypto verification, retaining full
 * verifying DNSKEY identities and the delegated endpoint addresses that passed. */
export async function probeAuthoritativeZoneHealth(options: {
  host?: string;
  port?: number;
  /** Delegated IP address represented by a local loopback port-forward fixture.
   * Refused unless `allowLocalForwardingOverride === true` AND `host` is loopback. */
  delegatedAddress?: string;
  /** Explicitly opt into fixture-scoped loopback forwarding address override (disallowed in production). */
  allowLocalForwardingOverride?: boolean;
  /** Optional list of all delegated authoritative endpoints to probe; every endpoint must verify. */
  endpoints?: Array<{ host: string; port: number; delegatedAddress?: string }>;
  zone: string;
  requiredPayloads?: Array<{ name: string; type: QueryDnsType }>;
  /** DNS wire transports to probe on every endpoint (defaults to ["udp"]). */
  transports?: readonly ("udp" | "tcp")[];
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
}): Promise<AuthoritativeZoneHealth> {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const margin = options.minRrsigMarginSeconds ?? 3600;
  const zone = normalizeFqdn(options.zone);
  const transports: readonly ("udp" | "tcp")[] = options.transports ?? ["udp"];
  if (transports.length === 0) {
    throw new Error("probeAuthoritativeZoneHealth requires at least one transport");
  }
  const endpoints =
    options.endpoints && options.endpoints.length > 0
      ? options.endpoints
      : options.host && options.port !== undefined
        ? [{ host: options.host, port: options.port, delegatedAddress: options.delegatedAddress }]
        : [];
  if (endpoints.length === 0) {
    throw new Error("probeAuthoritativeZoneHealth requires at least one authoritative endpoint");
  }

  const authoritativeError = (res: { rcode: string; aa: boolean; ra: boolean }): string | undefined => {
    if (res.rcode !== "NOERROR") return `rcode_${res.rcode.toLowerCase()}`;
    if (!res.aa) return "missing_aa_flag";
    if (res.ra) return "unexpected_ra_flag";
    return undefined;
  };

  const dnskeyId = (k: DnskeyRecord) =>
    `${k.flags}|${k.protocol}|${k.algorithm}|${k.publicKeyBase64.replace(/\s+/g, "")}`;

  let combinedLiveDnskeys: DnskeyRecord[] | null = null;
  let combinedVerifiedDnskeySigners: Map<string, DnskeyRecord> | null = null;
  let combinedVerifiedSoaSigners: Map<string, DnskeyRecord> | null = null;
  const allPayloadChecks: Array<{ name: string; type: string; valid: boolean; keyTag?: number; reason?: string }> = [];
  const probedAddresses: string[] = [];
  const endpointFailures: string[] = [];
  let allEndpointsValid = true;

  for (const endpoint of endpoints) {
    const isLoopbackHost =
      endpoint.host === "127.0.0.1" || endpoint.host === "::1" || endpoint.host.toLowerCase() === "localhost";
    if (endpoint.delegatedAddress !== undefined && endpoint.delegatedAddress !== endpoint.host) {
      if (options.allowLocalForwardingOverride !== true || !isLoopbackHost) {
        throw new Error(
          `delegated_address_override_refused: delegatedAddress override (${endpoint.delegatedAddress}) is only permitted for explicit local loopback forwarding fixtures`,
        );
      }
    }
    const endpointLabel = endpoint.delegatedAddress ?? endpoint.host;
    let endpointValid = true;

    for (const transport of transports) {
      const queryFn = transport === "tcp" ? queryDnsTcp : queryDnsUdp;
      const [dnskeyRes, soaRes] = await Promise.all([
        queryFn({ host: endpoint.host, port: endpoint.port, name: zone, type: "DNSKEY", rd: false, dnssecOk: true }),
        queryFn({ host: endpoint.host, port: endpoint.port, name: zone, type: "SOA", rd: false, dnssecOk: true }),
      ]);

      const dnskeyAuthErr = authoritativeError(dnskeyRes);
      const soaAuthErr = authoritativeError(soaRes);

      const dnskeyRrs = dnskeyRes.answers.filter((r) => r.name === zone && r.type === DNS_TYPE_CODES.DNSKEY);
      const liveDnskeys = dnskeyRrs
        .filter((r) => r.decoded && typeof r.decoded === "object")
        .map((r) => r.decoded as DnskeyRecord);
      const dnskeySigs = dnskeyRes.answers
        .filter((r) => r.name === zone && r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
        .map((r) => r.decoded as ParsedRrsig)
        .filter((sig) => sig.typeCovered === DNS_TYPE_CODES.DNSKEY);

      const verifiedDnskeySigners = new Map<string, DnskeyRecord>();
      for (const sig of dnskeySigs) {
        const check = verifyRrsetRrsig({
          ownerName: zone,
          rrtype: DNS_TYPE_CODES.DNSKEY,
          rrsetCanonicalRdatas: dnskeyRrs.map((r) => r.canonicalRdata),
          rrsig: sig,
          dnskeys: liveDnskeys,
          expectedSignerZone: zone,
          nowSeconds,
          minMarginSeconds: margin,
        });
        if (check.valid && check.verifiedDnskey) {
          verifiedDnskeySigners.set(dnskeyId(check.verifiedDnskey), check.verifiedDnskey);
        }
      }

      const soaRrs = soaRes.answers.filter((r) => r.name === zone && r.type === DNS_TYPE_CODES.SOA);
      const soaSigs = soaRes.answers
        .filter((r) => r.name === zone && r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
        .map((r) => r.decoded as ParsedRrsig)
        .filter((sig) => sig.typeCovered === DNS_TYPE_CODES.SOA);

      const verifiedSoaSigners = new Map<string, DnskeyRecord>();
      for (const sig of soaSigs) {
        const check = verifyRrsetRrsig({
          ownerName: zone,
          rrtype: DNS_TYPE_CODES.SOA,
          rrsetCanonicalRdatas: soaRrs.map((r) => r.canonicalRdata),
          rrsig: sig,
          dnskeys: liveDnskeys,
          expectedSignerZone: zone,
          nowSeconds,
          minMarginSeconds: margin,
        });
        if (check.valid && check.verifiedDnskey) {
          verifiedSoaSigners.set(dnskeyId(check.verifiedDnskey), check.verifiedDnskey);
        }
      }

      const transportPayloadChecks: Array<{ name: string; type: string; valid: boolean; keyTag?: number; reason?: string }> = [];
      for (const payload of options.requiredPayloads ?? []) {
        const owner = normalizeFqdn(payload.name);
        const rrtype = DNS_TYPE_CODES[payload.type];
        const res = await queryFn({ host: endpoint.host, port: endpoint.port, name: owner, type: payload.type, rd: false, dnssecOk: true });
        const payloadAuthErr = authoritativeError(res);
        const matchingRrs = res.answers.filter((r) => r.name === owner && r.type === rrtype);
        const sigs = res.answers
          .filter((r) => r.name === owner && r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
          .map((r) => r.decoded as ParsedRrsig)
          .filter((sig) => sig.typeCovered === rrtype);
        let passedKeyTag: number | undefined;
        let lastReason =
          payloadAuthErr ??
          (matchingRrs.length === 0 ? "rrset_missing" : sigs.length === 0 ? "rrsig_missing" : "verification_failed");
        if (payloadAuthErr === undefined) {
          for (const sig of sigs) {
            const check = verifyRrsetRrsig({
              ownerName: owner,
              rrtype,
              rrsetCanonicalRdatas: matchingRrs.map((r) => r.canonicalRdata),
              rrsig: sig,
              dnskeys: liveDnskeys,
              expectedSignerZone: zone,
              nowSeconds,
              minMarginSeconds: margin,
            });
            if (check.valid) {
              passedKeyTag = check.verifiedKeyTag;
              break;
            }
            if (check.reason) lastReason = check.reason;
          }
        }
        transportPayloadChecks.push({
          name: owner,
          type: payload.type,
          valid: payloadAuthErr === undefined && passedKeyTag !== undefined,
          ...(payloadAuthErr === undefined && passedKeyTag !== undefined ? { keyTag: passedKeyTag } : { reason: lastReason }),
        });
      }

      const transportValid =
        dnskeyAuthErr === undefined &&
        soaAuthErr === undefined &&
        liveDnskeys.length > 0 &&
        verifiedDnskeySigners.size > 0 &&
        verifiedSoaSigners.size > 0 &&
        transportPayloadChecks.every((c) => c.valid);

      if (!transportValid) {
        endpointValid = false;
        endpointFailures.push(
          `${endpointLabel}/${transport}(DNSKEY=${dnskeyAuthErr ?? dnskeyRes.rcode},SOA=${soaAuthErr ?? soaRes.rcode},aa=${dnskeyRes.aa}/${soaRes.aa},ra=${dnskeyRes.ra}/${soaRes.ra},dnskeySigners=${verifiedDnskeySigners.size},soaSigners=${verifiedSoaSigners.size})`,
        );
      }

      if (combinedLiveDnskeys === null) {
        combinedLiveDnskeys = liveDnskeys;
      } else {
        const liveSet = new Set(liveDnskeys.map(dnskeyId));
        combinedLiveDnskeys = combinedLiveDnskeys.filter((k) => liveSet.has(dnskeyId(k)));
      }
      if (combinedVerifiedDnskeySigners === null) {
        combinedVerifiedDnskeySigners = verifiedDnskeySigners;
      } else {
        for (const id of Array.from(combinedVerifiedDnskeySigners.keys())) {
          if (!verifiedDnskeySigners.has(id)) combinedVerifiedDnskeySigners.delete(id);
        }
      }
      if (combinedVerifiedSoaSigners === null) {
        combinedVerifiedSoaSigners = verifiedSoaSigners;
      } else {
        for (const id of Array.from(combinedVerifiedSoaSigners.keys())) {
          if (!verifiedSoaSigners.has(id)) combinedVerifiedSoaSigners.delete(id);
        }
      }
      allPayloadChecks.push(...transportPayloadChecks);
    }

    if (endpointValid) {
      probedAddresses.push(endpointLabel);
    } else {
      allEndpointsValid = false;
    }
  }

  const finalLiveDnskeys = combinedLiveDnskeys ?? [];
  const finalVerifiedDnskeySigners = Array.from(combinedVerifiedDnskeySigners?.values() ?? []);
  const finalVerifiedSoaSigners = Array.from(combinedVerifiedSoaSigners?.values() ?? []);
  const verifiedDnskeySigningKeyTags = Array.from(
    new Set(finalVerifiedDnskeySigners.map((k) => computeDsFromDnskey(zone, k, 2).keyTag)),
  ).sort((a, b) => a - b);
  const verifiedSoaKeyTags = Array.from(
    new Set(finalVerifiedSoaSigners.map((k) => computeDsFromDnskey(zone, k, 2).keyTag)),
  ).sort((a, b) => a - b);
  const dnssecValid =
    allEndpointsValid &&
    finalLiveDnskeys.length > 0 &&
    finalVerifiedDnskeySigners.length > 0 &&
    finalVerifiedSoaSigners.length > 0 &&
    allPayloadChecks.every((c) => c.valid);

  return {
    checkedAtSeconds: nowSeconds,
    probedZone: zone,
    probedAddresses,
    liveDnskeys: finalLiveDnskeys,
    verifiedDnskeySigners: finalVerifiedDnskeySigners,
    verifiedDnskeySigningKeyTags,
    verifiedSoaSigners: finalVerifiedSoaSigners,
    verifiedSoaKeyTags,
    ...(allPayloadChecks.length > 0 ? { verifiedPayloadChecks: allPayloadChecks } : {}),
    dnssecValid,
    detail: dnssecValid
      ? `cryptographically verified DNSKEY (keyTags=${verifiedDnskeySigningKeyTags.join(",")}), SOA (keyTags=${verifiedSoaKeyTags.join(",")}), and ${allPayloadChecks.length} payload check(s) across [${probedAddresses.join(",")}]`
      : `cryptographic DNSSEC verification failed (${endpointFailures.join("; ")}, payloadFailures=${allPayloadChecks.filter((c) => !c.valid).map((c) => `${c.name}/${c.type}:${c.reason}`).join(",")})`,
  };
}
