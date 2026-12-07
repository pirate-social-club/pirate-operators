// Standalone PowerDNS Authoritative 5.1 signed `.pirate` zone publisher.
// Projects active V4 claimed names alongside static apex/glue records and
// separately delegated subzones while preserving DNSSEC keys (never rotating
// keys underneath a published DS) and preventing registry claims from
// colliding with or shadowing separate delegations.
import {
  computeDsFromDnskey,
  formatDsString,
  parseDnskeyString,
  parseDsString,
  sameDs,
  type AuthoritativeZoneHealth,
  type DnskeyRecord,
  type DsRecord,
} from "./hns-ds-lifecycle.ts";
import { DNS_TYPE_CODES, queryDnsUdp, type ParsedRrsig } from "./hns-regtest-dns.ts";
import { resolveSharedNameV4, type V4NamespaceProofPort } from "./v4-claims.ts";
import { isCanonicalSharedLabel, type DnsType } from "./v4-codec.ts";
import type { SharedV4SourceOptions } from "./v4-source.ts";

export interface ZoneRrset {
  name: string; // FQDN with trailing dot
  type: string; // A, AAAA, TXT, CNAME, NS, DS, TLSA
  ttl: number;
  records: string[]; // PowerDNS record content strings
}

export interface DelegatedSubzoneSpec {
  /** Subdomain label or FQDN under the managed zone (e.g. "partner" or "partner.pirate."). */
  name: string;
  nameservers: string[];
  glue?: Array<{ name: string; type: "A" | "AAAA"; address: string }>;
  ds?: DsRecord[];
  ttl?: number;
}

export interface StaticZonePolicy {
  zone: string; // e.g. "pirate."
  nameservers: string[];
  glue: Array<{ name: string; type: "A" | "AAAA"; address: string }>;
  extraStaticRrsets?: ZoneRrset[];
  delegations: DelegatedSubzoneSpec[];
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

export interface PowerDnsConfig {
  apiBaseUrl: string; // e.g. http://127.0.0.1:8081
  apiKey: string;
  serverId?: string; // defaults to "localhost"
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
  activeKeyTags: number[];
  dsRecords: DsRecord[];
  dnskeys: DnskeyRecord[];
  publishedClaimedLabels: string[];
  preservedDelegations: string[];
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

  // 1. Static infrastructure glue and extra static records
  const protectedOwners = new Set<string>([zone]);
  for (const ns of policy.nameservers) protectedOwners.add(normalizeFqdn(ns));
  for (const glue of policy.glue) {
    const owner = normalizeFqdn(glue.name);
    protectedOwners.add(owner);
    addRrset({ name: owner, type: glue.type, ttl: 300, records: [glue.address] });
  }
  for (const extra of policy.extraStaticRrsets ?? []) {
    protectedOwners.add(normalizeFqdn(extra.name));
    addRrset(extra);
  }
  for (const reserved of policy.reservedLabels ?? []) {
    protectedOwners.add(normalizeFqdn(reserved.includes(".") ? reserved : `${reserved}.${zone}`));
  }

  // 2. Separately delegated subzones (strictly preserved; never overwritten by registry claims)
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

  // 3. Registry-claimed V4 names (fail-closed on collisions and CNAME exclusivity)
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
    if (delegatedSubzones.some((sub) => isSameOrDescendant(owner, sub))) {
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
      const records = set.values.map((val) => {
        if (type === "TXT") return formatTxtRecordContent(val);
        if (type === "CNAME") return normalizeFqdn(String(val));
        return String(val);
      });
      addRrset({ name: owner, type, ttl: Math.max(30, Math.min(set.ttl, 86400)), records });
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

/** Read active claimed V4 names from the chain at one verified safe block. */
export async function projectV4ClaimsForZone(options: {
  sourceOptions: SharedV4SourceOptions;
  tld: string;
  labels: readonly string[];
  proofs: V4NamespaceProofPort;
}): Promise<RegistryClaimedRecordInput[]> {
  const results: RegistryClaimedRecordInput[] = [];
  for (const label of options.labels) {
    try {
      const resolved = await resolveSharedNameV4(
        options.sourceOptions,
        { name: `${label}.${options.tld}`, dnsTypes: ["A", "AAAA", "TXT", "CNAME"] },
        options.proofs,
      );
      results.push({
        label,
        dns: resolved.records.dns,
        holder: resolved.token.holder,
        tokenId: resolved.token.tokenId.toString(),
        recordVersion: resolved.token.recordVersion.toString(),
      });
    } catch (error) {
      // Inactive/expired/unregistered labels are omitted from the published zone.
      if (error instanceof Error && error.message.startsWith("not_active:")) continue;
      throw error;
    }
  }
  return results;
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
    // Cross-check PowerDNS reported DS against our independent RFC 4034 computation.
    const pdnsDs = (key.ds ?? []).map(parseDsString);
    if (pdnsDs.length > 0 && !pdnsDs.some((d) => sameDs(d, computedSha256))) {
      throw new Error(`PowerDNS DS mismatch against independently recomputed SHA-256 DS for ${zone}`);
    }
    dsRecords.push(computedSha256, computedSha384);
  }
  return { dnskeys, dsRecords, activeKeyTags: activeKeyTags.sort((a, b) => a - b) };
}

/** Publish or incrementally update a DNSSEC-signed zone without ever rotating keys. */
export async function publishSignedZone(
  pdns: PowerDnsClient,
  policy: StaticZonePolicy,
  claimedRecords: readonly RegistryClaimedRecordInput[],
): Promise<ZonePublishReceipt> {
  const plan = buildSignedZonePlan(policy, claimedRecords);
  const existing = await pdns.getZone(plan.zone);

  if (existing.status === 404 || !existing.data) {
    await pdns.createSignedZone(plan, policy.nameservers, policy.nsec3Param ?? "1 0 0 -");
    const created = await pdns.getZone(plan.zone);
    if (!created.data) throw new Error(`created zone ${plan.zone} could not be read back`);
    const keys = extractVerifiedActiveKeys(plan.zone, await pdns.getCryptokeys(plan.zone));
    return {
      zone: plan.zone,
      action: "created",
      serial: created.data.serial,
      ...keys,
      publishedClaimedLabels: plan.publishedClaimedLabels,
      preservedDelegations: plan.preservedDelegations,
      collisionRejections: plan.collisionRejections,
      changedRrsetCount: plan.rrsets.length,
    };
  }

  // Invariant 1 (hns-ds-delegation-lifecycle.md): never silently mint keys or rebuild an unsigned/broken zone.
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
    if (name === plan.zone && type === "NS") continue; // apex NS preserved
    const records = rr.records.filter((r) => !r.disabled).map((r) => r.content).sort();
    currentByKey.set(`${name}|${type}`, { name, type, ttl: rr.ttl, records });
  }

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
    if (!desiredByKey.has(key)) {
      patchRrsets.push({
        name: current.name,
        type: current.type,
        changetype: "DELETE",
        records: [],
      });
    }
  }

  if (patchRrsets.length > 0) {
    await pdns.patchZone(plan.zone, patchRrsets);
    await pdns.rectifyZone(plan.zone);
  }

  // Verify keys were NOT rotated during update.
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
    ...afterKeys,
    publishedClaimedLabels: plan.publishedClaimedLabels,
    preservedDelegations: plan.preservedDelegations,
    collisionRejections: plan.collisionRejections,
    changedRrsetCount: patchRrsets.length,
  };
}

/** Verify authoritative DNSSEC health directly against a serving nameserver (conditions 2-5). */
export async function probeAuthoritativeZoneHealth(options: {
  host: string;
  port: number;
  zone: string;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
}): Promise<AuthoritativeZoneHealth> {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const margin = options.minRrsigMarginSeconds ?? 3600;
  const zone = normalizeFqdn(options.zone);
  const [dnskeyRes, soaRes] = await Promise.all([
    queryDnsUdp({ host: options.host, port: options.port, name: zone, type: "DNSKEY", rd: false, dnssecOk: true }),
    queryDnsUdp({ host: options.host, port: options.port, name: zone, type: "SOA", rd: false, dnssecOk: true }),
  ]);
  const liveDnskeys = dnskeyRes.answers
    .filter((r) => r.type === DNS_TYPE_CODES.DNSKEY && r.decoded && typeof r.decoded === "object")
    .map((r) => r.decoded as DnskeyRecord);
  const dnskeySigs = dnskeyRes.answers
    .filter((r) => r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
    .map((r) => r.decoded as ParsedRrsig)
    .filter((sig) => sig.typeCovered === DNS_TYPE_CODES.DNSKEY);
  const soaSigs = soaRes.answers
    .filter((r) => r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
    .map((r) => r.decoded as ParsedRrsig)
    .filter((sig) => sig.typeCovered === DNS_TYPE_CODES.SOA);
  const validWindow = (sig: ParsedRrsig) => sig.inception <= nowSeconds && sig.expiration > nowSeconds + margin;
  const dnssecValid =
    dnskeyRes.rcode === "NOERROR" &&
    soaRes.rcode === "NOERROR" &&
    liveDnskeys.length > 0 &&
    dnskeySigs.some(validWindow) &&
    soaSigs.some(validWindow);
  return {
    checkedAtSeconds: nowSeconds,
    liveDnskeys,
    dnssecValid,
    detail: dnssecValid
      ? `verified ${liveDnskeys.length} DNSKEY(s) and valid DNSKEY/SOA RRSIG windows`
      : `authoritative DNSSEC check failed (DNSKEY=${dnskeyRes.rcode}, SOA=${soaRes.rcode}, keys=${liveDnskeys.length}, keySigs=${dnskeySigs.length}, soaSigs=${soaSigs.length})`,
  };
}
