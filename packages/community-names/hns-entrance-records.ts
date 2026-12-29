// Handshake entrance DNS record derivation, deterministic zone reconciliation,
// and offline RFC 4034/4035 DS -> DNSKEY -> SOA/NS/A/TLSA chain verification.
import { createHash, X509Certificate } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import {
  deriveCustodyChallengeDnskey,
  type CustodyChallengeMarker,
} from "./hns-custody-verifier.ts";
import {
  computeDsFromDnskey,
  formatDsString,
  parseDnskeyString,
  parseDsString,
  sameDs,
  verifyRrsetRrsig,
  type DnskeyRecord,
  type DsRecord,
} from "./hns-ds-lifecycle.ts";
import {
  DNS_TYPE_CODES,
  queryDnsTcp,
  queryDnsUdp,
  type DnsQueryResult,
  type ParsedRrsig,
  type ParsedTlsa,
} from "./hns-regtest-dns.ts";
import {
  normalizeFqdn,
  type PowerDnsClient,
  type PowerDnsCryptokey,
  type ZoneRrset,
} from "./pirate-zone-publisher.ts";
import { decodeA, decodeAAAA, encodeA, isCanonicalSharedLabel, isCanonicalTldLabel } from "./v4-codec.ts";

export interface ParsedEntranceHostname {
  label: string;
  tld: string;
  hostname: string;
  fqdn: string;
  zone: string;
  tlsaOwner: string;
}

export interface DaneEeSpkiSha256Tlsa {
  usage: 3;
  selector: 1;
  matchingType: 1;
  certificateAssociationData: string;
}

export interface ValidatedLeafCertificate {
  hostname: string;
  spkiSha256: string;
  dnsNames: string[];
  validFromMs: number;
  validToMs: number;
  validToIso: string;
}

export interface BuiltEntranceTlsaSet {
  owner: string;
  records: DaneEeSpkiSha256Tlsa[];
  formatted: string[];
  minCertValidToMs: number;
  minCertValidToIso: string;
}

export interface EntranceReconcileInput {
  hostname: string;
  /** Explicit IPv4 target list (pass `[]` for IPv6-only). */
  ipv4Addresses: readonly string[];
  /** Explicit IPv6 target list (pass `[]` for IPv4-only). */
  ipv6Addresses: readonly string[];
  /** One active leaf certificate or two overlapping rotation leaf certificates. */
  certs: readonly (string | Buffer | Uint8Array | X509Certificate)[];
  ttl?: number;
  port?: number;
  nowMs?: number;
  minCertRemainingValidityMs?: number;
  maxConcurrentRetries?: number;
  requireExistingZone?: true;
}

export interface EntranceReconcileChangedRecord {
  name: string;
  type: string;
  change: "added" | "removed" | "modified";
  beforeTtl?: number;
  afterTtl?: number;
  beforeRecords?: string[];
  afterRecords?: string[];
}

export interface EntranceReconcileRetryRecord {
  attempt: number;
  action: "patched" | "unchanged";
  beforeSerial: number;
  afterSerial: number;
  reason: string;
  changedRecords: EntranceReconcileChangedRecord[];
}

export interface EntranceReconcileReceipt {
  zone: string;
  hostname: string;
  fqdn: string;
  tlsaOwner: string;
  action: "patched" | "unchanged";
  serial: number;
  changedRrsetCount: number;
  publishedRrsets: ZoneRrset[];
  preservedRrsetCount: number;
  dsRecords: DsRecord[];
  activeKeyTags: number[];
  attempts: number;
  retryEvidence: EntranceReconcileRetryRecord[];
  warnings: string[];
  minCertValidToMs: number;
  minCertValidToIso: string;
}

export class EntranceReconcileError extends Error {
  readonly code: string;
  readonly zone: string;
  readonly action: "patched" | "unchanged" | "preflight";
  readonly writeAttempted: boolean;
  readonly beforeSerial: number | null;
  readonly afterSerial: number | null;
  readonly attempts: number;
  readonly retryEvidence: EntranceReconcileRetryRecord[];

  constructor(options: {
    code: string;
    detail: string;
    zone: string;
    action: "patched" | "unchanged" | "preflight";
    writeAttempted: boolean;
    beforeSerial: number | null;
    afterSerial: number | null;
    attempts: number;
    retryEvidence?: EntranceReconcileRetryRecord[];
  }) {
    super(
      `${options.code}: ${options.detail} (action=${options.action}, writeAttempted=${options.writeAttempted}, beforeSerial=${String(options.beforeSerial)}, afterSerial=${String(options.afterSerial)}, attempts=${options.attempts})`,
    );
    this.name = "EntranceReconcileError";
    this.code = options.code;
    this.zone = options.zone;
    this.action = options.action;
    this.writeAttempted = options.writeAttempted;
    this.beforeSerial = options.beforeSerial;
    this.afterSerial = options.afterSerial;
    this.attempts = options.attempts;
    this.retryEvidence = options.retryEvidence ? [...options.retryEvidence] : [];
  }
}

export interface EntranceDnssecSnapshot {
  zone: string;
  hostname: string;
  port?: number;
  parentDs: readonly DsRecord[];
  expectedSpkiSha256: readonly string[];
  /** Explicit IPv4 expectations (pass `[]` for IPv6-only). */
  expectedIpv4: readonly string[];
  /** Explicit IPv6 expectations (pass `[]` for IPv4-only). */
  expectedIpv6: readonly string[];
  responses: {
    dnskey: DnsQueryResult;
    soa: DnsQueryResult;
    ns: DnsQueryResult;
    a?: DnsQueryResult;
    aaaa?: DnsQueryResult;
    tlsa: DnsQueryResult;
  };
  nowSeconds: number;
  minRrsigMarginSeconds?: number;
  requireAuthoritativeFlags?: boolean;
}

export interface EntranceDnssecVerificationResult {
  valid: boolean;
  zone: string;
  hostname: string;
  tlsaOwner: string;
  matchedDsCount: number;
  verifiedDnskeyKeyTags: number[];
  verifiedSoaKeyTags: number[];
  verifiedNsKeyTags: number[];
  verifiedAddressKeyTags: number[];
  verifiedTlsaKeyTags: number[];
  observedTlsa: DaneEeSpkiSha256Tlsa[];
  observedIpv4: string[];
  observedIpv6: string[];
  minRrsigExpiration: number | null;
  minRrsigValidToIso: string | null;
  errors: string[];
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

function canonicalizeIpv4(raw: string): string {
  const trimmed = raw.trim();
  if (!isIPv4(trimmed)) {
    throw new Error(`invalid_entrance_ipv4: ${raw}`);
  }
  try {
    return decodeA(encodeA(trimmed));
  } catch {
    throw new Error(`invalid_entrance_ipv4: ${raw}`);
  }
}

function canonicalizeIpv6(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("%") || !isIPv6(trimmed)) {
    throw new Error(`invalid_entrance_ipv6: ${raw}`);
  }
  let normalized = trimmed;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon === -1) {
      throw new Error(`invalid_entrance_ipv6: ${raw}`);
    }
    const ipv4Suffix = normalized.slice(lastColon + 1);
    if (!isIPv4(ipv4Suffix)) {
      throw new Error(`invalid_entrance_ipv6: ${raw}`);
    }
    let ipv4Bytes: Uint8Array;
    try {
      ipv4Bytes = encodeA(ipv4Suffix);
    } catch {
      throw new Error(`invalid_entrance_ipv6: ${raw}`);
    }
    const hi = ((ipv4Bytes[0]! << 8) | ipv4Bytes[1]!).toString(16);
    const lo = ((ipv4Bytes[2]! << 8) | ipv4Bytes[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) {
    throw new Error(`invalid_entrance_ipv6: ${raw}`);
  }
  const parsePart = (part: string): string[] => (part === "" ? [] : part.split(":"));
  const head = parsePart(halves[0]!);
  const tail = halves.length === 2 ? parsePart(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) {
    throw new Error(`invalid_entrance_ipv6: ${raw}`);
  }
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8) {
    throw new Error(`invalid_entrance_ipv6: ${raw}`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const group = groups[i]!;
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      throw new Error(`invalid_entrance_ipv6: ${raw}`);
    }
    const value = Number.parseInt(group, 16);
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return decodeAAAA(bytes);
}

/** Parse and validate a strict two-label Handshake entrance hostname `<label>.<tld>`. */
export function parseEntranceHostname(rawHostname: string): ParsedEntranceHostname {
  const trimmed = rawHostname.trim().toLowerCase().replace(/\.$/, "");
  const parts = trimmed.split(".");
  if (parts.length !== 2) {
    throw new Error(`invalid_entrance_hostname: expected strict <label>.<tld>, got ${rawHostname}`);
  }
  const [label, tld] = parts as [string, string];
  if (!isCanonicalSharedLabel(label, 1) || !isCanonicalTldLabel(tld)) {
    throw new Error(`invalid_entrance_hostname: non-canonical label or TLD in ${rawHostname}`);
  }
  const hostname = `${label}.${tld}`;
  const fqdn = `${hostname}.`;
  const zone = `${tld}.`;
  return {
    label,
    tld,
    hostname,
    fqdn,
    zone,
    tlsaOwner: `_443._tcp.${fqdn}`,
  };
}

/** Build the canonical DANE TLSA owner name `_443._tcp.<label>.<tld>.`. */
export function entranceTlsaOwner(rawHostname: string, port = 443): string {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid_tlsa_port: ${port}`);
  }
  const parsed = parseEntranceHostname(rawHostname);
  return `_${port}._tcp.${parsed.fqdn}`;
}

function parseStrictUint8(raw: string, field: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`malformed_tlsa_${field}: ${raw}`);
  const val = Number(raw);
  if (!Number.isSafeInteger(val) || val < 0 || val > 255) {
    throw new Error(`out_of_range_tlsa_${field}: ${raw}`);
  }
  return val;
}

/** Parse presentation-format TLSA RDATA (`usage selector matchingType hex`). */
export function parseTlsaString(raw: string): ParsedTlsa {
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 4) throw new Error(`malformed_tlsa_string: ${raw}`);
  const usage = parseStrictUint8(parts[0]!, "usage");
  const selector = parseStrictUint8(parts[1]!, "selector");
  const matchingType = parseStrictUint8(parts[2]!, "matching_type");
  const hex = parts.slice(3).join("").toLowerCase();
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
    throw new Error(`malformed_tlsa_digest_hex: ${raw}`);
  }
  return {
    usage,
    selector,
    matchingType,
    certificateAssociationData: hex,
  };
}

/** Format a TLSA record into canonical presentation syntax. */
export function formatTlsaString(record: ParsedTlsa): string {
  return `${record.usage} ${record.selector} ${record.matchingType} ${record.certificateAssociationData.toLowerCase()}`;
}

/** Validate that a TLSA record is strictly DANE-EE SPKI SHA-256 (`3 1 1` + 64-hex digest). */
export function validateDaneEeSpkiSha256Tlsa(record: ParsedTlsa): DaneEeSpkiSha256Tlsa {
  if (record.usage !== 3) {
    throw new Error(`invalid_tlsa_usage: expected 3 (DANE-EE), got ${record.usage}`);
  }
  if (record.selector !== 1) {
    throw new Error(`invalid_tlsa_selector: expected 1 (SPKI), got ${record.selector}`);
  }
  if (record.matchingType !== 1) {
    throw new Error(`invalid_tlsa_matching_type: expected 1 (SHA-256), got ${record.matchingType}`);
  }
  const digest = record.certificateAssociationData.toLowerCase();
  if (!HEX_SHA256_RE.test(digest)) {
    throw new Error("invalid_tlsa_digest: expected 64-character lowercase hex SHA-256 digest");
  }
  return {
    usage: 3,
    selector: 1,
    matchingType: 1,
    certificateAssociationData: digest,
  };
}

function toX509Certificate(input: string | Buffer | Uint8Array | X509Certificate): X509Certificate {
  if (input instanceof X509Certificate) return input;
  if (typeof input === "string") return new X509Certificate(input);
  return new X509Certificate(Buffer.from(input));
}

/** Derive lowercase hex SHA-256 of the DER SubjectPublicKeyInfo (SPKI) from an X.509 certificate. */
export function deriveSpkiSha256FromCert(cert: string | Buffer | Uint8Array | X509Certificate): string {
  const x509 = toX509Certificate(cert);
  const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("hex");
}

function parseDnsSans(subjectAltName: string | undefined): string[] {
  if (!subjectAltName) return [];
  const names: string[] = [];
  for (const part of subjectAltName.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("DNS:")) {
      const value = trimmed.slice(4).trim().toLowerCase().replace(/\.$/, "");
      if (value) names.push(value);
    }
  }
  return names;
}

/** Validate a leaf X.509 certificate for exact `<label>.<tld>` DNS SAN and derive its SPKI SHA-256. */
export function validateEntranceLeafCertificate(options: {
  cert: string | Buffer | Uint8Array | X509Certificate;
  expectedHostname: string;
  nowMs?: number;
  minRemainingValidityMs?: number;
}): ValidatedLeafCertificate {
  const parsed = parseEntranceHostname(options.expectedHostname);
  const x509 = toX509Certificate(options.cert);
  if (x509.ca) {
    throw new Error("leaf_cert_is_ca: entrance certificate must be a leaf certificate, not a CA");
  }
  const nowMs = options.nowMs ?? Date.now();
  const minRemainingMs = options.minRemainingValidityMs ?? 0;
  if (!Number.isFinite(minRemainingMs) || minRemainingMs < 0) {
    throw new Error("leaf_cert_invalid_min_remaining_validity");
  }
  const validFromMs = Date.parse(x509.validFrom);
  const validToMs = Date.parse(x509.validTo);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) {
    throw new Error("leaf_cert_invalid_validity_window");
  }
  if (nowMs < validFromMs || nowMs > validToMs) {
    throw new Error("leaf_cert_not_valid_at_time");
  }
  if (minRemainingMs > 0 && validToMs - nowMs < minRemainingMs) {
    throw new Error(
      `leaf_cert_validity_margin_too_short: validTo=${new Date(validToMs).toISOString()} remainingMs=${validToMs - nowMs} requiredMs=${minRemainingMs}`,
    );
  }
  const dnsNames = parseDnsSans(x509.subjectAltName);
  if (dnsNames.length === 0) {
    throw new Error("leaf_cert_san_missing: certificate has no DNS Subject Alternative Name");
  }
  const exactMatch =
    dnsNames.includes(parsed.hostname) &&
    x509.checkHost(parsed.hostname, { wildcards: false, subject: "never" }) !== undefined;
  if (!exactMatch) {
    throw new Error(`leaf_cert_san_mismatch: expected exact DNS SAN ${parsed.hostname}, got [${dnsNames.join(", ")}]`);
  }
  return {
    hostname: parsed.hostname,
    spkiSha256: deriveSpkiSha256FromCert(x509),
    dnsNames,
    validFromMs,
    validToMs,
    validToIso: new Date(validToMs).toISOString(),
  };
}

/** Build deterministic `TLSA 3 1 1` RRset values from 1 active or 2 overlapping rotation leaf certificates. */
export function buildEntranceTlsaRecords(options: {
  expectedHostname: string;
  certs: readonly (string | Buffer | Uint8Array | X509Certificate)[];
  port?: number;
  nowMs?: number;
  minRemainingValidityMs?: number;
}): BuiltEntranceTlsaSet {
  const parsed = parseEntranceHostname(options.expectedHostname);
  const owner = entranceTlsaOwner(parsed.hostname, options.port ?? 443);
  if (options.certs.length < 1 || options.certs.length > 2) {
    throw new Error(`invalid_tlsa_pin_count: expected 1 or 2 leaf certificates, got ${options.certs.length}`);
  }
  const byDigest = new Map<string, DaneEeSpkiSha256Tlsa>();
  let minCertValidToMs = Number.POSITIVE_INFINITY;
  for (const cert of options.certs) {
    const validated = validateEntranceLeafCertificate({
      cert,
      expectedHostname: parsed.hostname,
      nowMs: options.nowMs,
      minRemainingValidityMs: options.minRemainingValidityMs,
    });
    if (validated.validToMs < minCertValidToMs) {
      minCertValidToMs = validated.validToMs;
    }
    byDigest.set(validated.spkiSha256, {
      usage: 3,
      selector: 1,
      matchingType: 1,
      certificateAssociationData: validated.spkiSha256,
    });
  }
  const records = Array.from(byDigest.values()).sort((a, b) =>
    a.certificateAssociationData.localeCompare(b.certificateAssociationData),
  );
  return {
    owner,
    records,
    formatted: records.map(formatTlsaString),
    minCertValidToMs,
    minCertValidToIso: new Date(minCertValidToMs).toISOString(),
  };
}

function extractVerifiedActiveDs(zone: string, keys: readonly PowerDnsCryptokey[]): {
  dsRecords: DsRecord[];
  activeKeyTags: number[];
} {
  const active = keys.filter((k) => k.active && (k.flags === 257 || k.keytype === "ksk" || k.keytype === "csk"));
  if (active.length === 0) throw new Error(`no_active_signing_keys: ${zone}`);
  const dsRecords: DsRecord[] = [];
  const activeKeyTags: number[] = [];
  for (const key of active) {
    const parsedKey = parseDnskeyString(key.dnskey);
    const ds2 = computeDsFromDnskey(zone, parsedKey, 2);
    const ds4 = computeDsFromDnskey(zone, parsedKey, 4);
    activeKeyTags.push(ds2.keyTag);
    const pdnsDs = (key.ds ?? []).map(parseDsString);
    if (pdnsDs.length > 0 && !pdnsDs.some((d) => sameDs(d, ds2))) {
      throw new Error(`pdns_ds_mismatch: PowerDNS DS disagrees with recomputed SHA-256 DS for ${zone}`);
    }
    if (pdnsDs.length > 0 && !pdnsDs.some((d) => sameDs(d, ds4))) {
      throw new Error(`pdns_ds_mismatch: PowerDNS DS disagrees with recomputed SHA-384 DS for ${zone}`);
    }
    dsRecords.push(ds2, ds4);
  }
  return { dsRecords, activeKeyTags: activeKeyTags.sort((a, b) => a - b) };
}

interface ParsedSoaFields {
  mname: string;
  rname: string;
  serial: string;
  refresh: string;
  retry: string;
  expire: string;
  minimum: string;
}

function parseSoaContent(raw: string): ParsedSoaFields | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length !== 7) return null;
  const [mname, rname, serial, refresh, retry, expire, minimum] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (![serial, refresh, retry, expire, minimum].every((n) => /^\d+$/.test(n))) return null;
  return {
    mname: normalizeFqdn(mname),
    rname: normalizeFqdn(rname),
    serial,
    refresh,
    retry,
    expire,
    minimum,
  };
}

interface RawPdnsRrset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
}

function canonicalizeManagedRecord(type: string, raw: string, strict: boolean): string {
  try {
    if (type === "A") return canonicalizeIpv4(raw);
    if (type === "AAAA") return canonicalizeIpv6(raw);
    if (type === "TLSA") return formatTlsaString(parseTlsaString(raw));
  } catch (err) {
    if (strict) {
      throw new Error(
        `post_reconcile_rrset_mismatch: malformed ${type} record on readback (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    return raw.trim();
  }
  return raw;
}

function classifyZoneRrsets(options: {
  rrsets: readonly RawPdnsRrset[];
  parsed: ParsedEntranceHostname;
  tlsaOwner: string;
  wildcardOwners: ReadonlySet<string>;
  strictManaged: boolean;
}): {
  managed: Map<string, ZoneRrset>;
  soa: ZoneRrset | undefined;
  preservedNonSoa: Map<string, ZoneRrset>;
} {
  const { rrsets, parsed, tlsaOwner, wildcardOwners, strictManaged } = options;
  const managed = new Map<string, ZoneRrset>();
  const preservedNonSoa = new Map<string, ZoneRrset>();
  let soa: ZoneRrset | undefined;

  for (const rr of rrsets) {
    const owner = normalizeFqdn(rr.name);
    const type = rr.type.toUpperCase();
    const activeRaw = rr.records.filter((r) => !r.disabled).map((r) => r.content);
    if (activeRaw.length === 0) continue;

    if (type === "CNAME" && (owner === parsed.fqdn || owner === tlsaOwner)) {
      throw new Error(`entrance_cname_collision: existing CNAME at ${owner} blocks entrance records`);
    }
    if (wildcardOwners.has(owner)) {
      throw new Error(`entrance_wildcard_collision: existing wildcard ${owner} ${type} conflicts with ${parsed.fqdn}`);
    }
    if (
      (type === "NS" || type === "DS") &&
      (owner === parsed.fqdn || owner.endsWith(`.${parsed.fqdn}`))
    ) {
      throw new Error(`entrance_delegation_collision: existing ${type} delegation at ${owner} blocks ${parsed.fqdn}`);
    }

    const isManagedTarget =
      (owner === parsed.fqdn && (type === "A" || type === "AAAA")) ||
      (owner === tlsaOwner && type === "TLSA");
    if (isManagedTarget) {
      const key = `${owner}|${type}`;
      if (strictManaged && managed.has(key)) {
        throw new Error(`post_reconcile_rrset_mismatch: duplicate managed RRset ${key} on readback`);
      }
      const records = activeRaw.map((raw) => canonicalizeManagedRecord(type, raw, strictManaged)).sort();
      managed.set(key, { name: owner, type, ttl: rr.ttl, records });
    } else if (owner === parsed.zone && type === "SOA") {
      if (strictManaged && soa !== undefined) {
        throw new Error(`post_reconcile_soa_changed: duplicate SOA RRset at ${parsed.zone} on readback`);
      }
      soa = { name: owner, type, ttl: rr.ttl, records: [...activeRaw].sort() };
    } else {
      const key = `${owner}|${type}`;
      if (strictManaged && preservedNonSoa.has(key)) {
        throw new Error(`post_reconcile_preserved_rrset_changed: duplicate unrelated RRset ${key} on readback`);
      }
      preservedNonSoa.set(key, { name: owner, type, ttl: rr.ttl, records: [...activeRaw].sort() });
    }
  }

  return { managed, soa, preservedNonSoa };
}

function sameRrset(a: ZoneRrset | undefined, b: ZoneRrset): boolean {
  if (!a || a.ttl !== b.ttl || a.records.length !== b.records.length) return false;
  return a.records.every((val, idx) => val === b.records[idx]);
}

function diffPreservedRrsets(
  before: ReadonlyMap<string, ZoneRrset>,
  after: ReadonlyMap<string, ZoneRrset>,
): EntranceReconcileChangedRecord[] {
  const changes: EntranceReconcileChangedRecord[] = [];
  const allKeys = Array.from(new Set([...before.keys(), ...after.keys()])).sort();
  for (const key of allKeys) {
    const prev = before.get(key);
    const next = after.get(key);
    if (!prev && next) {
      changes.push({
        name: next.name,
        type: next.type,
        change: "added",
        afterTtl: next.ttl,
        afterRecords: [...next.records],
      });
    } else if (prev && !next) {
      changes.push({
        name: prev.name,
        type: prev.type,
        change: "removed",
        beforeTtl: prev.ttl,
        beforeRecords: [...prev.records],
      });
    } else if (prev && next && !sameRrset(prev, next)) {
      changes.push({
        name: prev.name,
        type: prev.type,
        change: "modified",
        beforeTtl: prev.ttl,
        afterTtl: next.ttl,
        beforeRecords: [...prev.records],
        afterRecords: [...next.records],
      });
    }
  }
  return changes;
}

/** Deterministically reconcile ONLY `<label>.<tld>.` A/AAAA and `_<port>._tcp.<label>.<tld>.` TLSA
 * on a pre-existing signed zone, preserving SOA/NS/unrelated records and asserting unchanged DS pair
 * plus fresh post-reconcile readback verification. */
export async function reconcileEntranceRecords(
  sharedPdns: PowerDnsClient,
  input: EntranceReconcileInput,
): Promise<EntranceReconcileReceipt> {
  const pdns = withCustodyPdnsDeadlines(sharedPdns);
  const parsed = parseEntranceHostname(input.hostname);
  const tlsaOwner = entranceTlsaOwner(parsed.hostname, input.port ?? 443);
  const ttl = input.ttl ?? 300;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400) {
    throw new Error(`invalid_entrance_ttl: ${ttl}`);
  }
  const maxRetries = input.maxConcurrentRetries ?? 2;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new Error(`invalid_max_concurrent_retries: ${maxRetries}`);
  }
  if (!Array.isArray(input.ipv4Addresses) || !Array.isArray(input.ipv6Addresses)) {
    throw new Error("explicit_address_families_required: both ipv4Addresses and ipv6Addresses arrays are required");
  }

  const ipv4 = Array.from(
    new Set(input.ipv4Addresses.map((ip) => ip.trim()).filter(Boolean).map(canonicalizeIpv4)),
  ).sort();
  const ipv6 = Array.from(
    new Set(input.ipv6Addresses.map((ip) => ip.trim()).filter(Boolean).map(canonicalizeIpv6)),
  ).sort();
  if (ipv4.length === 0 && ipv6.length === 0) {
    throw new Error("entrance_address_required: at least one IPv4 or IPv6 address is required");
  }

  const builtTlsa = buildEntranceTlsaRecords({
    expectedHostname: parsed.hostname,
    certs: input.certs,
    port: input.port,
    nowMs: input.nowMs,
    minRemainingValidityMs: input.minCertRemainingValidityMs,
  });

  const wildcardOwners = new Set<string>([
    `*.${parsed.zone}`,
    `*.${parsed.fqdn}`,
    `*._tcp.${parsed.fqdn}`,
  ]);

  const desiredRrsets: ZoneRrset[] = [];
  if (ipv4.length > 0) {
    desiredRrsets.push({ name: parsed.fqdn, type: "A", ttl, records: ipv4 });
  }
  if (ipv6.length > 0) {
    desiredRrsets.push({ name: parsed.fqdn, type: "AAAA", ttl, records: ipv6 });
  }
  desiredRrsets.push({ name: tlsaOwner, type: "TLSA", ttl, records: builtTlsa.formatted });

  const desiredByKey = new Map<string, ZoneRrset>();
  for (const rr of desiredRrsets) desiredByKey.set(`${rr.name}|${rr.type}`, rr);

  let writeAttempted = false;
  let lastAction: "patched" | "unchanged" | "preflight" = "preflight";
  let lastBeforeSerial: number | null = null;
  let lastAfterSerial: number | null = null;
  const retryEvidence: EntranceReconcileRetryRecord[] = [];

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const existing = await pdns.getZone(parsed.zone);
    if (existing.status === 404 || !existing.data) {
      throw new EntranceReconcileError({
        code: "existing_zone_required",
        detail: `refusing to auto-create missing signed zone ${parsed.zone}`,
        zone: parsed.zone,
        action: lastAction,
        writeAttempted,
        beforeSerial: lastBeforeSerial,
        afterSerial: lastAfterSerial,
        attempts: attempt,
      });
    }
    if (!existing.data.dnssec) {
      throw new EntranceReconcileError({
        code: "unsigned_existing_zone_refused",
        detail: `existing zone ${parsed.zone} does not have DNSSEC enabled`,
        zone: parsed.zone,
        action: lastAction,
        writeAttempted,
        beforeSerial: existing.data.serial ?? null,
        afterSerial: lastAfterSerial,
        attempts: attempt,
      });
    }

    const beforeSerial = existing.data.serial;
    lastBeforeSerial = beforeSerial;
    const beforeKeys = extractVerifiedActiveDs(parsed.zone, await pdns.getCryptokeys(parsed.zone));
    const beforeState = classifyZoneRrsets({
      rrsets: existing.data.rrsets ?? [],
      parsed,
      tlsaOwner,
      wildcardOwners,
      strictManaged: false,
    });

    const patchRrsets: Array<{
      name: string;
      type: string;
      ttl?: number;
      changetype: "REPLACE" | "DELETE";
      records: Array<{ content: string; disabled: boolean }>;
    }> = [];

    for (const [key, desired] of desiredByKey) {
      if (!sameRrset(beforeState.managed.get(key), desired)) {
        patchRrsets.push({
          name: desired.name,
          type: desired.type,
          ttl: desired.ttl,
          changetype: "REPLACE",
          records: desired.records.map((content) => ({ content, disabled: false })),
        });
      }
    }
    for (const [key, current] of beforeState.managed) {
      if (!desiredByKey.has(key)) {
        patchRrsets.push({
          name: current.name,
          type: current.type,
          changetype: "DELETE",
          records: [],
        });
      }
    }

    const action: "patched" | "unchanged" = patchRrsets.length > 0 ? "patched" : "unchanged";
    lastAction = action;

    if (action === "patched") {
      writeAttempted = true;
      await pdns.patchZone(parsed.zone, patchRrsets);
      await pdns.rectifyZone(parsed.zone);
    }

    const afterKeys = extractVerifiedActiveDs(parsed.zone, await pdns.getCryptokeys(parsed.zone));
    const beforeDsStrings = beforeKeys.dsRecords.map(formatDsString).sort();
    const afterDsStrings = afterKeys.dsRecords.map(formatDsString).sort();
    if (
      beforeDsStrings.length !== afterDsStrings.length ||
      beforeDsStrings.some((val, idx) => val !== afterDsStrings[idx])
    ) {
      throw new EntranceReconcileError({
        code: "key_rotation_invariant_violated",
        detail: `active DS pair changed during entrance reconcile for ${parsed.zone}`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial: null,
        attempts: attempt,
      });
    }

    const updated = await pdns.getZone(parsed.zone);
    if (updated.status === 404 || !updated.data) {
      throw new EntranceReconcileError({
        code: "post_reconcile_readback_missing",
        detail: `zone ${parsed.zone} missing on post-reconcile readback`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial: null,
        attempts: attempt,
      });
    }
    const afterSerial = typeof updated.data.serial === "number" ? updated.data.serial : null;
    lastAfterSerial = afterSerial;

    if (!updated.data.dnssec) {
      throw new EntranceReconcileError({
        code: "post_reconcile_dnssec_disabled",
        detail: `DNSSEC disabled on ${parsed.zone} after reconcile`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
      });
    }
    if (afterSerial === null || !Number.isSafeInteger(afterSerial) || afterSerial < beforeSerial) {
      throw new EntranceReconcileError({
        code: "post_reconcile_serial_invalid",
        detail: `invalid post-reconcile serial ${String(updated.data.serial)} (before ${beforeSerial}) for ${parsed.zone}`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
      });
    }
    if (action === "patched" && afterSerial <= beforeSerial) {
      throw new EntranceReconcileError({
        code: "post_reconcile_stale_serial",
        detail: `serial did not advance after patch (${afterSerial} <= ${beforeSerial}) for ${parsed.zone}`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
      });
    }

    const afterState = classifyZoneRrsets({
      rrsets: updated.data.rrsets ?? [],
      parsed,
      tlsaOwner,
      wildcardOwners,
      strictManaged: true,
    });

    const beforeSoaRr = beforeState.soa;
    const afterSoaRr = afterState.soa;
    if (
      !beforeSoaRr ||
      !afterSoaRr ||
      beforeSoaRr.ttl !== afterSoaRr.ttl ||
      beforeSoaRr.records.length !== 1 ||
      afterSoaRr.records.length !== 1
    ) {
      throw new EntranceReconcileError({
        code: "post_reconcile_soa_changed",
        detail: `zone SOA missing or TTL/record count changed in ${parsed.zone}`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
      });
    }
    const beforeSoa = parseSoaContent(beforeSoaRr.records[0]!);
    const afterSoa = parseSoaContent(afterSoaRr.records[0]!);
    if (
      !beforeSoa ||
      !afterSoa ||
      beforeSoa.mname !== afterSoa.mname ||
      beforeSoa.rname !== afterSoa.rname ||
      beforeSoa.refresh !== afterSoa.refresh ||
      beforeSoa.retry !== afterSoa.retry ||
      beforeSoa.expire !== afterSoa.expire ||
      beforeSoa.minimum !== afterSoa.minimum
    ) {
      throw new EntranceReconcileError({
        code: "post_reconcile_soa_changed",
        detail: `zone SOA fields changed unexpectedly in ${parsed.zone}`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
      });
    }

    let managedMatched = true;
    let managedMismatchDetail = "";
    for (const [key, desired] of desiredByKey) {
      if (!sameRrset(afterState.managed.get(key), desired)) {
        managedMatched = false;
        managedMismatchDetail = `managed RRset ${key} did not match desired state on readback`;
        break;
      }
    }
    if (managedMatched) {
      for (const key of afterState.managed.keys()) {
        if (!desiredByKey.has(key)) {
          throw new EntranceReconcileError({
            code: "post_reconcile_unexpected_managed_rrset",
            detail: `unexpected managed RRset ${key} remained after reconcile`,
            zone: parsed.zone,
            action,
            writeAttempted,
            beforeSerial,
            afterSerial,
            attempts: attempt,
          });
        }
      }
    }

    const changedRecords = diffPreservedRrsets(beforeState.preservedNonSoa, afterState.preservedNonSoa);
    const preservedMatched = changedRecords.length === 0;
    const preservedMismatchDetail = preservedMatched
      ? ""
      : `unrelated RRsets changed (${changedRecords.map((c) => `${c.change}:${c.name}:${c.type}`).join(",")}) in ${parsed.zone}`;

    // Detect concurrent external zone changes purely from record comparison (and
    // serial advance on unchanged) without assuming serial increments by 1 under
    // PowerDNS SOA-EDIT-API date/EPOCH policies.
    const serialDriftedOnUnchanged = action === "unchanged" && afterSerial !== beforeSerial;
    const soaSerialDriftedOnUnchanged = action === "unchanged" && beforeSoa.serial !== afterSoa.serial;
    const concurrentChangeReason =
      action === "patched" && !preservedMatched
        ? "concurrent_unrelated_rrset_change"
        : action === "unchanged" && (serialDriftedOnUnchanged || soaSerialDriftedOnUnchanged || !preservedMatched || !managedMatched)
          ? !preservedMatched
            ? "concurrent_unrelated_rrset_change"
            : !managedMatched
              ? "concurrent_managed_rrset_change"
              : "concurrent_serial_advance"
          : null;

    if (concurrentChangeReason !== null) {
      retryEvidence.push({
        attempt,
        action,
        beforeSerial,
        afterSerial,
        reason: concurrentChangeReason,
        changedRecords,
      });
      if (attempt <= maxRetries) {
        continue;
      }
      throw new EntranceReconcileError({
        code: serialDriftedOnUnchanged && preservedMatched && managedMatched
          ? "post_reconcile_unexpected_serial_change"
          : !preservedMatched
            ? "post_reconcile_preserved_rrset_changed"
            : "post_reconcile_concurrent_change_exhausted",
        detail: `${concurrentChangeReason} persisted after ${attempt} attempts in ${parsed.zone}`,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
        retryEvidence,
      });
    }

    if (!managedMatched) {
      throw new EntranceReconcileError({
        code: "post_reconcile_rrset_mismatch",
        detail: managedMismatchDetail,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
        retryEvidence,
      });
    }
    if (!preservedMatched) {
      throw new EntranceReconcileError({
        code: "post_reconcile_preserved_rrset_changed",
        detail: preservedMismatchDetail,
        zone: parsed.zone,
        action,
        writeAttempted,
        beforeSerial,
        afterSerial,
        attempts: attempt,
        retryEvidence,
      });
    }

    const verifiedPublishedRrsets = desiredRrsets.map(
      (desired) => afterState.managed.get(`${desired.name}|${desired.type}`)!,
    );
    const verifiedPreservedCount = afterState.preservedNonSoa.size + 1;

    const warnings = retryEvidence.map((entry) => {
      const changed =
        entry.changedRecords.length > 0
          ? entry.changedRecords
              .map((c) => `${c.change}:${c.name}:${c.type}`)
              .join(",")
          : "none";
      return `concurrent_zone_change_retried:attempt=${entry.attempt}:serial=${entry.beforeSerial}->${entry.afterSerial}:reason=${entry.reason}:changed=${changed}`;
    });

    return {
      zone: parsed.zone,
      hostname: parsed.hostname,
      fqdn: parsed.fqdn,
      tlsaOwner,
      action: writeAttempted ? "patched" : action,
      serial: afterSerial,
      changedRrsetCount: patchRrsets.length,
      publishedRrsets: verifiedPublishedRrsets,
      preservedRrsetCount: verifiedPreservedCount,
      dsRecords: afterKeys.dsRecords,
      activeKeyTags: afterKeys.activeKeyTags,
      attempts: attempt,
      retryEvidence: [...retryEvidence],
      warnings,
      minCertValidToMs: builtTlsa.minCertValidToMs,
      minCertValidToIso: builtTlsa.minCertValidToIso,
    };
  }

  throw new EntranceReconcileError({
    code: "post_reconcile_concurrent_change_exhausted",
    detail: `reconcile did not converge for ${parsed.zone}`,
    zone: parsed.zone,
    action: lastAction,
    writeAttempted,
    beforeSerial: lastBeforeSerial,
    afterSerial: lastAfterSerial,
    attempts: maxRetries + 1,
    retryEvidence,
  });
}

const STRICT_CHALLENGE_NONCE_RE = /^[0-9a-f]{48}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

export interface PriorCustodyChallengeRef {
  issuedAtSeconds: number;
  nonceHex: string;
}

export interface PowerDnsCustodyChallengeOptions {
  expectedZone: string;
  challenge: CustodyChallengeMarker;
  ttl?: number;
  expectedAnchoredDs?: readonly DsRecord[];
  expectedNsTargets?: readonly string[];
  priorChallenge?: PriorCustodyChallengeRef;
  priorChallenges?: readonly PriorCustodyChallengeRef[];
  beforePatch?: (
    candidate: PriorCustodyChallengeRef,
    matchedPrior: PriorCustodyChallengeRef | null,
  ) => Promise<void> | void;
  afterCommit?: (candidate: PriorCustodyChallengeRef) => Promise<void> | void;
}

export interface PowerDnsCustodyChallengeReceipt {
  zone: string;
  action: "patched" | "unchanged";
  txtOwner: string;
  dnskeyRecord: string;
  txtRecord: string;
  ttl: number;
  beforeSerial: number;
  serial: number;
  preservedRrsetCount: number;
  dsRecords: DsRecord[];
  activeKeyTags: number[];
}

interface ValidatedChallengeZoneSnapshot {
  serial: number;
  soaNonSerial: string;
  apexDnskey: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null;
  custodyTxt: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null;
  preserved: Map<string, ZoneRrset>;
}

function validateChallengeZoneSnapshot(
  data: {
    name?: unknown;
    serial?: unknown;
    dnssec?: unknown;
    rrsets?: unknown;
  } | null,
  zone: string,
  txtOwner: string,
  phase: "pre" | "post",
): ValidatedChallengeZoneSnapshot {
  const snapErr = phase === "pre" ? "pdns_zone_snapshot_invalid" : "post_challenge_zone_snapshot_invalid";
  const soaErr = phase === "pre" ? "pdns_zone_soa_invalid" : "post_challenge_soa_invalid";
  if (!data || typeof data.name !== "string" || normalizeFqdn(data.name) !== zone) {
    throw new Error(`${snapErr}: zone name mismatch for ${zone}`);
  }
  if (data.dnssec !== true) {
    throw new Error(
      phase === "pre"
        ? `unsigned_existing_zone_refused: existing zone ${zone} does not have DNSSEC enabled`
        : `post_challenge_dnssec_disabled: DNSSEC disabled on ${zone} after challenge publish`,
    );
  }
  // Only the pre-write read gets this code, so it always means nothing was written.
  if (phase === "pre" && data.serial === 0) throw new Error(HNS_CUSTODY_PDNS_ZONE_SERIAL_ZERO);
  if (typeof data.serial !== "number" || !Number.isSafeInteger(data.serial) || data.serial <= 0) {
    throw new Error(`${snapErr}: invalid zone serial for ${zone}`);
  }
  if (!Array.isArray(data.rrsets)) {
    throw new Error(`${snapErr}: missing rrsets array for ${zone}`);
  }

  let apexDnskey: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null = null;
  let custodyTxt: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null = null;
  let soaFound = false;
  let soaNonSerial = "";
  const preserved = new Map<string, ZoneRrset>();

  for (const rawRr of data.rrsets) {
    const rr = rawRr as {
      name?: unknown;
      type?: unknown;
      ttl?: unknown;
      records?: unknown;
    };
    if (
      !rr ||
      typeof rr.name !== "string" ||
      typeof rr.type !== "string" ||
      typeof rr.ttl !== "number" ||
      !Number.isSafeInteger(rr.ttl) ||
      rr.ttl < 0 ||
      !Array.isArray(rr.records)
    ) {
      throw new Error(`${snapErr}: malformed rrset entry in ${zone}`);
    }
    const name = normalizeFqdn(rr.name);
    const type = rr.type.toUpperCase();
    const records = rr.records.map((entry) => {
      const rec = entry as { content?: unknown; disabled?: unknown };
      if (!rec || typeof rec.content !== "string" || typeof rec.disabled !== "boolean") {
        throw new Error(`${snapErr}: malformed record entry for ${name} ${type}`);
      }
      return { content: rec.content.trim(), disabled: rec.disabled };
    });

    if (name === zone && type === "DNSKEY") {
      if (apexDnskey !== null) throw new Error(`${snapErr}: duplicate apex DNSKEY rrset`);
      apexDnskey = { ttl: rr.ttl, records };
      continue;
    }
    if (name === txtOwner && type === "TXT") {
      if (custodyTxt !== null) throw new Error(`${snapErr}: duplicate custody TXT rrset`);
      custodyTxt = { ttl: rr.ttl, records };
      continue;
    }
    if (name === zone && type === "SOA") {
      if (soaFound || records.length !== 1 || records[0]!.disabled) {
        throw new Error(`${soaErr}: expected single enabled apex SOA for ${zone}`);
      }
      const parsedSoa = parseSoaContent(records[0]!.content);
      if (!parsedSoa || Number(parsedSoa.serial) !== data.serial) {
        throw new Error(`${soaErr}: apex SOA serial does not match zone serial for ${zone}`);
      }
      soaFound = true;
      soaNonSerial = `${parsedSoa.mname} ${parsedSoa.rname} ${parsedSoa.refresh} ${parsedSoa.retry} ${parsedSoa.expire} ${parsedSoa.minimum}`;
      preserved.set(`${name}|${type}`, { name, type, ttl: rr.ttl, records: [soaNonSerial] });
      continue;
    }
    const key = `${name}|${type}`;
    if (preserved.has(key)) throw new Error(`${snapErr}: duplicate preserved rrset ${key}`);
    preserved.set(key, {
      name,
      type,
      ttl: rr.ttl,
      records: records.map((r) => `${r.disabled ? "1" : "0"}:${r.content}`).sort(),
    });
  }

  if (!soaFound) {
    throw new Error(`${soaErr}: missing apex SOA for ${zone}`);
  }
  return { serial: data.serial, soaNonSerial, apexDnskey, custodyTxt, preserved };
}

function isExactSingleEnabledRrset(
  rr: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null,
  expectedContent: string,
  expectedTtl: number,
): boolean {
  return (
    rr !== null &&
    rr.ttl === expectedTtl &&
    rr.records.length === 1 &&
    !rr.records[0]!.disabled &&
    rr.records[0]!.content === expectedContent
  );
}

function findVerifiedPriorCustodyMatch(
  zone: string,
  priorCandidates: readonly PriorCustodyChallengeRef[],
  apexDnskey: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null,
  custodyTxt: { ttl: number; records: Array<{ content: string; disabled: boolean }> } | null,
): PriorCustodyChallengeRef | null {
  if (
    priorCandidates.length === 0 ||
    !apexDnskey ||
    !custodyTxt ||
    apexDnskey.records.length !== 1 ||
    custodyTxt.records.length !== 1 ||
    apexDnskey.records[0]!.disabled ||
    custodyTxt.records[0]!.disabled
  ) {
    return null;
  }
  const seen = new Set<string>();
  for (const priorChallenge of priorCandidates) {
    if (
      !priorChallenge ||
      !Number.isSafeInteger(priorChallenge.issuedAtSeconds) ||
      priorChallenge.issuedAtSeconds <= 0 ||
      typeof priorChallenge.nonceHex !== "string" ||
      !STRICT_CHALLENGE_NONCE_RE.test(priorChallenge.nonceHex)
    ) {
      continue;
    }
    const dedupeKey = `${priorChallenge.issuedAtSeconds}:${priorChallenge.nonceHex}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    let derivedPrior: CustodyChallengeMarker;
    try {
      derivedPrior = deriveCustodyChallengeDnskey({
        root: zone.slice(0, -1),
        issuedAtSeconds: priorChallenge.issuedAtSeconds,
        nonceHex: priorChallenge.nonceHex,
      });
    } catch {
      continue;
    }
    if (
      apexDnskey.records[0]!.content === derivedPrior.dnskeyString &&
      custodyTxt.records[0]!.content === `"${derivedPrior.txtValue}"`
    ) {
      return { issuedAtSeconds: priorChallenge.issuedAtSeconds, nonceHex: priorChallenge.nonceHex };
    }
  }
  return null;
}

function extractEligibleAlg13KskDsPairs(
  zone: string,
  keys: readonly PowerDnsCryptokey[],
): Array<{ dnskey: DnskeyRecord; ds2: DsRecord; ds4: DsRecord }> {
  const pairs: Array<{ dnskey: DnskeyRecord; ds2: DsRecord; ds4: DsRecord }> = [];
  for (const key of keys) {
    if (key.active !== true) continue;
    let parsedKey: DnskeyRecord;
    try {
      parsedKey = parseDnskeyString(key.dnskey);
    } catch {
      continue;
    }
    if (
      parsedKey.flags !== 257 ||
      parsedKey.protocol !== 3 ||
      parsedKey.algorithm !== 13 ||
      Buffer.from(parsedKey.publicKeyBase64, "base64").length !== 64
    ) {
      continue;
    }
    pairs.push({
      dnskey: parsedKey,
      ds2: computeDsFromDnskey(zone, parsedKey, 2),
      ds4: computeDsFromDnskey(zone, parsedKey, 4),
    });
  }
  return pairs;
}

export const HNS_CUSTODY_PDNS_DIRECT_DNSKEY_REQUIRED = "hns_custody_pdns_direct_dnskey_required";
export const HNS_CUSTODY_PDNS_TIMEOUT = "hns_custody_pdns_timeout";
export const HNS_CUSTODY_PDNS_ZONE_SERIAL_ZERO = "hns_custody_pdns_zone_serial_zero";
const CUSTODY_PDNS_REQUEST_TIMEOUT_MS = 5_000;

/** Forward to `pdns` with a fresh deadline on each request, covering headers and
 * body. The caller's client is not modified, its method overrides still apply,
 * and a signal already on the request can still cancel it. Expiry aborts the
 * request itself and reports only the fixed code. */
function withCustodyPdnsDeadlines(pdns: PowerDnsClient): PowerDnsClient {
  const request: PowerDnsClient["request"] = async <T>(path: string, init: RequestInit = {}) => {
    const deadline = AbortSignal.timeout(CUSTODY_PDNS_REQUEST_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    try {
      return await pdns.request<T>(path, { ...init, signal });
    } catch (err) {
      if (deadline.aborted && signal.reason === deadline.reason) throw new Error(HNS_CUSTODY_PDNS_TIMEOUT);
      throw err;
    }
  };
  return Object.create(pdns, { request: { value: request } }) as PowerDnsClient;
}

/** PowerDNS only serves the marker DNSKEY from zone records when `direct-dnskey`
 * is on. Require its sole, exact affirmative setting, and never surface the
 * config, response body or request failure, which can carry credentials. */
async function assertPowerDnsDirectDnskeyEnabled(pdns: PowerDnsClient): Promise<void> {
  let enabled = false;
  try {
    const { status, data } = await pdns.request<unknown>("/config", { redirect: "error" });
    if (status === 200 && Array.isArray(data)) {
      const settings = data as Array<{ type?: unknown; name?: unknown; value?: unknown } | null>;
      const wellFormed = settings.every((entry) => typeof entry?.name === "string");
      const matches = settings.filter((entry) => entry?.name === "direct-dnskey");
      enabled =
        wellFormed &&
        matches.length === 1 &&
        matches[0]?.type === "ConfigSetting" &&
        matches[0].value === "yes";
    }
  } catch (err) {
    if (err instanceof Error && err.message === HNS_CUSTODY_PDNS_TIMEOUT) throw err;
    enabled = false;
  }
  if (!enabled) throw new Error(HNS_CUSTODY_PDNS_DIRECT_DNSKEY_REQUIRED);
}

/** Publish a Handshake custody challenge marker (`flags=0` DNSKEY at zone apex
 * plus `_custody.<root>.` TXT nonce) into the install's own pre-existing signed
 * PowerDNS zone, rectifying DNSSEC and asserting zero key rotation, zero drift,
 * strict ownership/disabled-record refusal, TTL equality, and serial progression. */
export async function publishCustodyChallengeToPowerDns(
  sharedPdns: PowerDnsClient,
  options: PowerDnsCustodyChallengeOptions,
): Promise<PowerDnsCustodyChallengeReceipt> {
  const pdns = withCustodyPdnsDeadlines(sharedPdns);
  const zone = normalizeFqdn(options.expectedZone);
  const ttl = options.ttl ?? 60;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400) {
    throw new Error(`hns_custody_challenge_ttl_invalid: ${ttl}`);
  }
  const challenge = options.challenge;
  const challengeZone = normalizeFqdn(challenge.root);
  if (challengeZone !== zone) {
    throw new Error(`hns_custody_challenge_zone_mismatch: ${challengeZone} != ${zone}`);
  }
  const expectedTxtOwner = `_custody.${zone}`;
  const txtOwner = normalizeFqdn(challenge.txtOwner);
  if (txtOwner !== expectedTxtOwner) {
    throw new Error(`hns_custody_challenge_txt_owner_mismatch: ${txtOwner} != ${expectedTxtOwner}`);
  }
  if (
    typeof challenge.nonceHex !== "string" ||
    typeof challenge.txtValue !== "string" ||
    !STRICT_CHALLENGE_NONCE_RE.test(challenge.nonceHex) ||
    challenge.txtValue !== challenge.nonceHex
  ) {
    throw new Error("hns_custody_challenge_nonce_invalid");
  }
  let expectedChallenge: CustodyChallengeMarker;
  let parsedMarker: DnskeyRecord;
  try {
    expectedChallenge = deriveCustodyChallengeDnskey({
      root: challenge.root,
      issuedAtSeconds: challenge.issuedAtSeconds,
      nonceHex: challenge.nonceHex,
    });
    parsedMarker = parseDnskeyString(challenge.dnskeyString);
  } catch {
    throw new Error("hns_custody_challenge_marker_invalid");
  }
  const keyBytes = Buffer.from(parsedMarker.publicKeyBase64, "base64");
  const markerContent = expectedChallenge.dnskeyString;
  if (
    challenge.counter !== expectedChallenge.counter ||
    challenge.keyTag !== expectedChallenge.keyTag ||
    challenge.dnskey.flags !== 0 ||
    challenge.dnskey.protocol !== 3 ||
    challenge.dnskey.algorithm !== 13 ||
    parsedMarker.flags !== 0 ||
    parsedMarker.protocol !== 3 ||
    parsedMarker.algorithm !== 13 ||
    parsedMarker.publicKeyBase64 !== expectedChallenge.dnskey.publicKeyBase64 ||
    challenge.dnskey.publicKeyBase64 !== expectedChallenge.dnskey.publicKeyBase64 ||
    keyBytes.length !== 64 ||
    challenge.dnskeyString.trim() !== markerContent ||
    txtOwner !== expectedChallenge.txtOwner ||
    challenge.txtValue !== expectedChallenge.txtValue
  ) {
    throw new Error("hns_custody_challenge_marker_invalid");
  }

  await assertPowerDnsDirectDnskeyEnabled(pdns);

  const existing = await pdns.getZone(zone);
  if (existing.status === 404 || !existing.data) {
    throw new Error(`existing_zone_required: refusing to auto-create missing signed zone ${zone}`);
  }
  const before = validateChallengeZoneSnapshot(existing.data, zone, txtOwner, "pre");
  const beforeCryptokeys = await pdns.getCryptokeys(zone);
  const beforeKeys = extractVerifiedActiveDs(zone, beforeCryptokeys);

  if (options.expectedAnchoredDs !== undefined) {
    if (options.expectedAnchoredDs.length === 0) {
      throw new Error(`hns_custody_challenge_anchored_ds_required: empty anchored DS for ${zone}`);
    }
    if (options.expectedAnchoredDs.some((ds) => ds.digestType !== 2 && ds.digestType !== 4)) {
      throw new Error(`hns_custody_challenge_anchored_ds_incomplete: unsupported DS digest type for ${zone}`);
    }
    const hasSha256 = options.expectedAnchoredDs.some((ds) => ds.digestType === 2);
    const hasSha384 = options.expectedAnchoredDs.some((ds) => ds.digestType === 4);
    if (!hasSha256 || !hasSha384) {
      throw new Error(`hns_custody_challenge_anchored_ds_incomplete: both SHA-256 and SHA-384 DS required for ${zone}`);
    }
    const eligiblePairs = extractEligibleAlg13KskDsPairs(zone, beforeCryptokeys);
    const allAnchoredMatch = options.expectedAnchoredDs.every((anchored) =>
      eligiblePairs.some((pair) => sameDs(anchored, pair.ds2) || sameDs(anchored, pair.ds4)),
    );
    const hasCompleteSameKskPair = eligiblePairs.some(
      (pair) =>
        options.expectedAnchoredDs!.some((a) => sameDs(a, pair.ds2)) &&
        options.expectedAnchoredDs!.some((a) => sameDs(a, pair.ds4)),
    );
    if (!allAnchoredMatch || !hasCompleteSameKskPair) {
      throw new Error(`hns_custody_challenge_anchored_ds_mismatch: PowerDNS active eligible alg13 KSK pair does not match anchored parent DS for ${zone}`);
    }
  }
  if (options.expectedNsTargets !== undefined) {
    const expectedNs = options.expectedNsTargets.map(normalizeFqdn).sort();
    const apexNs = before.preserved.get(`${zone}|NS`);
    const actualNs = (apexNs?.records ?? [])
      .filter((r) => r.startsWith("0:"))
      .map((r) => normalizeFqdn(r.slice(2)))
      .sort();
    if (
      expectedNs.length === 0 ||
      actualNs.length !== expectedNs.length ||
      actualNs.some((ns, idx) => ns !== expectedNs[idx])
    ) {
      throw new Error(`hns_custody_challenge_ns_mismatch: PowerDNS apex NS does not match expected NS targets for ${zone}`);
    }
  }

  const desiredTxtRecord = `"${challenge.txtValue}"`;
  if (before.apexDnskey?.records.some((r) => r.disabled) || before.custodyTxt?.records.some((r) => r.disabled)) {
    throw new Error(`hns_custody_challenge_disabled_record_refused: disabled record on target rrset in ${zone}`);
  }
  const dnskeyMatches = isExactSingleEnabledRrset(before.apexDnskey, markerContent, ttl);
  const txtMatches = isExactSingleEnabledRrset(before.custodyTxt, desiredTxtRecord, ttl);
  const priorCandidates: PriorCustodyChallengeRef[] = [
    ...(options.priorChallenge ? [options.priorChallenge] : []),
    ...(options.priorChallenges ?? []),
  ];
  const matchedPrior = findVerifiedPriorCustodyMatch(
    zone,
    priorCandidates,
    before.apexDnskey,
    before.custodyTxt,
  );
  const replaceablePriorPair = matchedPrior !== null;
  if (before.apexDnskey !== null && before.apexDnskey.records.length > 0 && !dnskeyMatches && !replaceablePriorPair) {
    throw new Error("hns_custody_challenge_existing_dnskey_conflict");
  }
  if (before.custodyTxt !== null && before.custodyTxt.records.length > 0 && !txtMatches && !replaceablePriorPair) {
    throw new Error("hns_custody_challenge_existing_txt_conflict");
  }

  const patchRrsets: Array<{
    name: string;
    type: string;
    ttl: number;
    changetype: "REPLACE";
    records: Array<{ content: string; disabled: boolean }>;
  }> = [];
  if (!dnskeyMatches) {
    patchRrsets.push({
      name: zone,
      type: "DNSKEY",
      ttl,
      changetype: "REPLACE",
      records: [{ content: markerContent, disabled: false }],
    });
  }
  if (!txtMatches) {
    patchRrsets.push({
      name: txtOwner,
      type: "TXT",
      ttl,
      changetype: "REPLACE",
      records: [{ content: desiredTxtRecord, disabled: false }],
    });
  }

  const candidateRef: PriorCustodyChallengeRef = {
    issuedAtSeconds: challenge.issuedAtSeconds,
    nonceHex: challenge.nonceHex,
  };
  const action: "patched" | "unchanged" = patchRrsets.length > 0 ? "patched" : "unchanged";
  if (action === "patched") {
    if (options.beforePatch) {
      await options.beforePatch(candidateRef, matchedPrior);
    }
    await pdns.patchZone(zone, patchRrsets);
    await pdns.rectifyZone(zone);
  }

  const afterKeys = extractVerifiedActiveDs(zone, await pdns.getCryptokeys(zone));
  const beforeDsStrings = beforeKeys.dsRecords.map(formatDsString).sort();
  const afterDsStrings = afterKeys.dsRecords.map(formatDsString).sort();
  if (
    beforeDsStrings.length !== afterDsStrings.length ||
    beforeDsStrings.some((val, idx) => val !== afterDsStrings[idx])
  ) {
    throw new Error(`key_rotation_invariant_violated: active DS pair changed during custody challenge publish for ${zone}`);
  }

  const updated = await pdns.getZone(zone);
  if (updated.status === 404 || !updated.data) {
    throw new Error(`post_challenge_readback_missing: zone ${zone} missing on post-publish readback`);
  }
  const after = validateChallengeZoneSnapshot(updated.data, zone, txtOwner, "post");
  if (action === "patched" && after.serial <= before.serial) {
    throw new Error(`post_challenge_serial_did_not_advance: ${before.serial} -> ${after.serial}`);
  }
  if (action === "unchanged" && after.serial !== before.serial) {
    throw new Error(`post_challenge_noop_serial_changed: ${before.serial} -> ${after.serial}`);
  }
  if (after.apexDnskey?.records.some((r) => r.disabled) || after.custodyTxt?.records.some((r) => r.disabled)) {
    throw new Error(`post_challenge_disabled_record_refused: disabled record on target rrset in ${zone}`);
  }
  if (!after.apexDnskey || after.apexDnskey.ttl !== ttl) {
    throw new Error(`post_challenge_dnskey_ttl_mismatch: expected ${ttl}, got ${after.apexDnskey?.ttl ?? "missing"}`);
  }
  if (!isExactSingleEnabledRrset(after.apexDnskey, markerContent, ttl)) {
    throw new Error(`post_challenge_dnskey_readback_mismatch: marker DNSKEY readback mismatch for ${zone}`);
  }
  if (!after.custodyTxt || after.custodyTxt.ttl !== ttl) {
    throw new Error(`post_challenge_txt_ttl_mismatch: expected ${ttl}, got ${after.custodyTxt?.ttl ?? "missing"}`);
  }
  if (!isExactSingleEnabledRrset(after.custodyTxt, desiredTxtRecord, ttl)) {
    throw new Error(`post_challenge_txt_readback_mismatch: ${txtOwner} TXT readback mismatch`);
  }
  const preservedDiff = diffPreservedRrsets(before.preserved, after.preserved);
  if (preservedDiff.length > 0) {
    throw new Error(
      `post_challenge_preserved_rrset_drifted: ${preservedDiff.map((c) => `${c.change}:${c.name}:${c.type}`).join(",")}`,
    );
  }

  if (options.afterCommit) {
    await options.afterCommit(candidateRef);
  }

  return {
    zone,
    action,
    txtOwner,
    dnskeyRecord: markerContent,
    txtRecord: desiredTxtRecord,
    ttl,
    beforeSerial: before.serial,
    serial: after.serial,
    preservedRrsetCount: after.preserved.size,
    dsRecords: afterKeys.dsRecords,
    activeKeyTags: afterKeys.activeKeyTags,
  };
}

/** Build a zone-scoped retain-only `publishChallenge` callback backed by the
 * install's own PowerDNS zone. Requires a valid synced CLOSED anchor and
 * matching retain target evidence (complete eligible alg13 KSK DS pair + NS
 * targets) before any PATCH. Only replaces an existing marker+TXT pair when
 * prior ownership is cryptographically verified via `(zone, issuedAtSeconds, nonceHex)`. */
export function createPowerDnsCustodyChallengePublisher(options: {
  pdns: PowerDnsClient;
  expectedZone: string;
  ttl?: number;
  priorChallenge?: PriorCustodyChallengeRef;
  priorChallenges?: readonly PriorCustodyChallengeRef[];
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  loadPriorChallenges?: () => Promise<readonly PriorCustodyChallengeRef[]>;
  beforePatch?: (
    candidate: PriorCustodyChallengeRef,
    matchedPrior: PriorCustodyChallengeRef | null,
  ) => Promise<void> | void;
  afterCommit?: (candidate: PriorCustodyChallengeRef) => Promise<void> | void;
}): (
  challenge: CustodyChallengeMarker,
  anchor: { synced: boolean; nameState: string; resourceSha256: string },
  target?: {
    mode: "retain" | "replace";
    root: string;
    expectedNsTargets: readonly string[];
    anchoredDs: readonly DsRecord[];
  },
) => Promise<void> {
  const zone = normalizeFqdn(options.expectedZone);
  if (
    options.ttl !== undefined &&
    (!Number.isSafeInteger(options.ttl) || options.ttl < 1 || options.ttl > 86_400)
  ) {
    throw new Error(`hns_custody_challenge_ttl_invalid: ${options.ttl}`);
  }
  let ownedPriorChallenge: PriorCustodyChallengeRef | undefined = options.priorChallenge
    ? { issuedAtSeconds: options.priorChallenge.issuedAtSeconds, nonceHex: options.priorChallenge.nonceHex }
    : undefined;
  return async (challenge, anchor, target): Promise<void> => {
    if (
      !anchor ||
      anchor.synced !== true ||
      anchor.nameState !== "CLOSED" ||
      typeof anchor.resourceSha256 !== "string" ||
      !HEX_64_RE.test(anchor.resourceSha256)
    ) {
      throw new Error("hns_custody_challenge_anchor_invalid");
    }
    if (
      !target ||
      target.mode !== "retain" ||
      normalizeFqdn(target.root) !== zone ||
      !Array.isArray(target.anchoredDs) ||
      target.anchoredDs.length === 0 ||
      !Array.isArray(target.expectedNsTargets) ||
      target.expectedNsTargets.length === 0
    ) {
      throw new Error("hns_custody_challenge_target_invalid");
    }
    const runLocked = async (): Promise<void> => {
      const loadedPriors = options.loadPriorChallenges ? await options.loadPriorChallenges() : [];
      const combinedPriors: PriorCustodyChallengeRef[] = [
        ...(ownedPriorChallenge !== undefined ? [ownedPriorChallenge] : []),
        ...(options.priorChallenges ?? []),
        ...loadedPriors,
      ];
      await publishCustodyChallengeToPowerDns(options.pdns, {
        expectedZone: zone,
        challenge,
        expectedAnchoredDs: target.anchoredDs,
        expectedNsTargets: target.expectedNsTargets,
        ...(combinedPriors.length > 0 ? { priorChallenges: combinedPriors } : {}),
        ...(options.beforePatch ? { beforePatch: options.beforePatch } : {}),
        ...(options.afterCommit ? { afterCommit: options.afterCommit } : {}),
        ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
      });
      ownedPriorChallenge = { issuedAtSeconds: challenge.issuedAtSeconds, nonceHex: challenge.nonceHex };
    };
    if (options.withLock) {
      await options.withLock(runLocked);
    } else {
      await runLocked();
    }
  };
}

function verifyOneRrset(options: {
  label: string;
  response: DnsQueryResult;
  owner: string;
  rrtype: number;
  dnskeys: readonly DnskeyRecord[];
  zone: string;
  nowSeconds: number;
  margin: number;
}): {
  verifiedKeyTags: number[];
  verifiedSigners: DnskeyRecord[];
  minExpiration: number | null;
  errors: string[];
} {
  const { label, response, owner, rrtype, dnskeys, zone, nowSeconds, margin } = options;
  const matchingRrs = response.answers.filter((r) => r.name === owner && r.type === rrtype);
  const sigs = response.answers
    .filter((r) => r.name === owner && r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
    .map((r) => r.decoded as ParsedRrsig)
    .filter((sig) => sig.typeCovered === rrtype);

  if (matchingRrs.length === 0) {
    return { verifiedKeyTags: [], verifiedSigners: [], minExpiration: null, errors: [`${label}_rrset_missing`] };
  }
  if (sigs.length === 0) {
    return { verifiedKeyTags: [], verifiedSigners: [], minExpiration: null, errors: [`${label}_rrsig_missing`] };
  }

  const verifiedKeyTags: number[] = [];
  const verifiedSigners: DnskeyRecord[] = [];
  let minExpiration: number | null = null;
  let lastReason = "verification_failed";

  for (const sig of sigs) {
    const check = verifyRrsetRrsig({
      ownerName: owner,
      rrtype,
      rrsetCanonicalRdatas: matchingRrs.map((r) => r.canonicalRdata),
      rrsig: sig,
      dnskeys,
      expectedSignerZone: zone,
      nowSeconds,
      minMarginSeconds: margin,
    });
    if (check.valid && check.verifiedKeyTag !== undefined && check.verifiedDnskey) {
      verifiedKeyTags.push(check.verifiedKeyTag);
      verifiedSigners.push(check.verifiedDnskey);
      if (minExpiration === null || sig.expiration < minExpiration) {
        minExpiration = sig.expiration;
      }
    } else if (check.reason) {
      lastReason = check.reason;
    }
  }

  if (verifiedKeyTags.length === 0) {
    return {
      verifiedKeyTags: [],
      verifiedSigners: [],
      minExpiration: null,
      errors: [`${label}_rrsig_invalid:${lastReason}`],
    };
  }
  return {
    verifiedKeyTags: Array.from(new Set(verifiedKeyTags)).sort((a, b) => a - b),
    verifiedSigners,
    minExpiration,
    errors: [],
  };
}

/** Offline RFC 4034/4035 cryptographic verifier for DS -> DNSKEY -> SOA/NS/A(AAA)/TLSA chain. */
export function verifyEntranceDnssecChain(snapshot: EntranceDnssecSnapshot): EntranceDnssecVerificationResult {
  const errors: string[] = [];
  const parsed = parseEntranceHostname(snapshot.hostname);
  const tlsaOwner = entranceTlsaOwner(parsed.hostname, snapshot.port ?? 443);
  const zone = normalizeFqdn(snapshot.zone);
  const margin = snapshot.minRrsigMarginSeconds ?? 3600;
  const requireAuth = snapshot.requireAuthoritativeFlags ?? true;

  if (zone !== parsed.zone) {
    errors.push(`zone_hostname_mismatch: expected zone ${parsed.zone}, got ${zone}`);
  }
  if (snapshot.parentDs.length === 0) {
    errors.push("parent_ds_missing");
  }
  const expectedSpki = Array.from(new Set(snapshot.expectedSpkiSha256.map((d) => d.trim().toLowerCase()))).sort();
  if (expectedSpki.length < 1 || expectedSpki.length > 2 || expectedSpki.some((d) => !HEX_SHA256_RE.test(d))) {
    errors.push("expected_spki_invalid");
  }

  if (!Array.isArray(snapshot.expectedIpv4) || !Array.isArray(snapshot.expectedIpv6)) {
    errors.push("expected_address_families_required");
  }

  let canonicalExpectedIpv4: string[] | undefined;
  if (Array.isArray(snapshot.expectedIpv4)) {
    const validV4: string[] = [];
    let hadInvalidV4 = false;
    for (const raw of snapshot.expectedIpv4) {
      try {
        validV4.push(canonicalizeIpv4(raw));
      } catch {
        hadInvalidV4 = true;
      }
    }
    if (hadInvalidV4) {
      errors.push("expected_ipv4_invalid");
    }
    canonicalExpectedIpv4 = Array.from(new Set(validV4)).sort();
  }

  let canonicalExpectedIpv6: string[] | undefined;
  if (Array.isArray(snapshot.expectedIpv6)) {
    const validV6: string[] = [];
    let hadInvalidV6 = false;
    for (const raw of snapshot.expectedIpv6) {
      try {
        validV6.push(canonicalizeIpv6(raw));
      } catch {
        hadInvalidV6 = true;
      }
    }
    if (hadInvalidV6) {
      errors.push("expected_ipv6_invalid");
    }
    canonicalExpectedIpv6 = Array.from(new Set(validV6)).sort();
  }

  const bothExplicitlyEmpty =
    Array.isArray(snapshot.expectedIpv4) &&
    snapshot.expectedIpv4.length === 0 &&
    Array.isArray(snapshot.expectedIpv6) &&
    snapshot.expectedIpv6.length === 0;
  if (bothExplicitlyEmpty) {
    errors.push("expected_address_required");
  }

  const requireA = Array.isArray(snapshot.expectedIpv4) && snapshot.expectedIpv4.length > 0;
  const requireAaaa = Array.isArray(snapshot.expectedIpv6) && snapshot.expectedIpv6.length > 0;
  const forbidA = Array.isArray(snapshot.expectedIpv4) && snapshot.expectedIpv4.length === 0;
  const forbidAaaa = Array.isArray(snapshot.expectedIpv6) && snapshot.expectedIpv6.length === 0;
  const neitherExpected = !Array.isArray(snapshot.expectedIpv4) && !Array.isArray(snapshot.expectedIpv6);

  const checkAuth = (label: string, res: DnsQueryResult) => {
    if (!requireAuth) return;
    if (res.rcode !== "NOERROR") errors.push(`${label}_rcode_${res.rcode.toLowerCase()}`);
    if (!res.aa) errors.push(`${label}_missing_aa_flag`);
    if (res.ra) errors.push(`${label}_unexpected_ra_flag`);
  };

  checkAuth("dnskey", snapshot.responses.dnskey);
  checkAuth("soa", snapshot.responses.soa);
  checkAuth("ns", snapshot.responses.ns);
  checkAuth("tlsa", snapshot.responses.tlsa);

  if (!requireA && !requireAaaa && !bothExplicitlyEmpty) {
    if (forbidA && !snapshot.responses.aaaa) {
      errors.push("address_response_missing");
    } else if (forbidAaaa && !snapshot.responses.a) {
      errors.push("address_response_missing");
    } else if (neitherExpected && !snapshot.responses.a && !snapshot.responses.aaaa) {
      errors.push("address_response_missing");
    }
  }

  const liveDnskeys = snapshot.responses.dnskey.answers
    .filter((r) => r.name === zone && r.type === DNS_TYPE_CODES.DNSKEY && r.decoded && typeof r.decoded === "object")
    .map((r) => r.decoded as DnskeyRecord);

  const dnskeyCheck = verifyOneRrset({
    label: "dnskey",
    response: snapshot.responses.dnskey,
    owner: zone,
    rrtype: DNS_TYPE_CODES.DNSKEY,
    dnskeys: liveDnskeys,
    zone,
    nowSeconds: snapshot.nowSeconds,
    margin,
  });
  errors.push(...dnskeyCheck.errors);

  let matchedDsCount = 0;
  for (const ds of snapshot.parentDs) {
    if (ds.digestType !== 2 && ds.digestType !== 4) {
      errors.push(`unsupported_ds_digest_type:${ds.digestType}`);
      continue;
    }
    const matched = dnskeyCheck.verifiedSigners.some((key) =>
      sameDs(computeDsFromDnskey(zone, key, ds.digestType as 2 | 4), ds),
    );
    if (matched) matchedDsCount += 1;
    else errors.push(`ds_dnskey_mismatch:keyTag=${ds.keyTag},digestType=${ds.digestType}`);
  }

  const soaCheck = verifyOneRrset({
    label: "soa",
    response: snapshot.responses.soa,
    owner: zone,
    rrtype: DNS_TYPE_CODES.SOA,
    dnskeys: liveDnskeys,
    zone,
    nowSeconds: snapshot.nowSeconds,
    margin,
  });
  errors.push(...soaCheck.errors);

  const nsCheck = verifyOneRrset({
    label: "ns",
    response: snapshot.responses.ns,
    owner: zone,
    rrtype: DNS_TYPE_CODES.NS,
    dnskeys: liveDnskeys,
    zone,
    nowSeconds: snapshot.nowSeconds,
    margin,
  });
  errors.push(...nsCheck.errors);

  const verifiedAddressKeyTags = new Set<number>();
  const addressRrsigExpirations: number[] = [];
  const observedIpv4: string[] = [];
  const observedIpv6: string[] = [];

  const verifyPositiveA = (res: DnsQueryResult) => {
    checkAuth("a", res);
    if (res.answers.some((r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.CNAME)) {
      errors.push("a_cname_collision");
    }
    const aCheck = verifyOneRrset({
      label: "a",
      response: res,
      owner: parsed.fqdn,
      rrtype: DNS_TYPE_CODES.A,
      dnskeys: liveDnskeys,
      zone,
      nowSeconds: snapshot.nowSeconds,
      margin,
    });
    errors.push(...aCheck.errors);
    if (aCheck.minExpiration !== null) addressRrsigExpirations.push(aCheck.minExpiration);
    for (const tag of aCheck.verifiedKeyTags) verifiedAddressKeyTags.add(tag);
    for (const rr of res.answers) {
      if (rr.name === parsed.fqdn && rr.type === DNS_TYPE_CODES.A && typeof rr.decoded === "string") {
        try {
          observedIpv4.push(canonicalizeIpv4(rr.decoded));
        } catch {
          errors.push("a_rdata_malformed");
        }
      }
    }
    observedIpv4.sort();
  };

  if (requireA) {
    if (!snapshot.responses.a) {
      errors.push("a_response_missing");
    } else {
      verifyPositiveA(snapshot.responses.a);
      if (
        canonicalExpectedIpv4 &&
        (canonicalExpectedIpv4.length !== observedIpv4.length ||
          canonicalExpectedIpv4.some((ip, i) => ip !== observedIpv4[i]))
      ) {
        errors.push("a_address_mismatch");
      }
    }
  } else if (forbidA) {
    if (snapshot.responses.a) {
      checkAuth("a", snapshot.responses.a);
      if (snapshot.responses.a.answers.some((r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.CNAME)) {
        errors.push("a_cname_collision");
      }
      const unexpectedA = snapshot.responses.a.answers.filter(
        (r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.A,
      );
      for (const rr of unexpectedA) {
        if (typeof rr.decoded === "string") {
          try {
            observedIpv4.push(canonicalizeIpv4(rr.decoded));
          } catch {
            observedIpv4.push(rr.decoded);
          }
        }
      }
      observedIpv4.sort();
      if (unexpectedA.length > 0) {
        errors.push("unexpected_a_records");
      }
    }
  } else if (snapshot.responses.a) {
    verifyPositiveA(snapshot.responses.a);
  }

  const verifyPositiveAaaa = (res: DnsQueryResult) => {
    checkAuth("aaaa", res);
    if (res.answers.some((r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.CNAME)) {
      errors.push("aaaa_cname_collision");
    }
    const aaaaCheck = verifyOneRrset({
      label: "aaaa",
      response: res,
      owner: parsed.fqdn,
      rrtype: DNS_TYPE_CODES.AAAA,
      dnskeys: liveDnskeys,
      zone,
      nowSeconds: snapshot.nowSeconds,
      margin,
    });
    errors.push(...aaaaCheck.errors);
    if (aaaaCheck.minExpiration !== null) addressRrsigExpirations.push(aaaaCheck.minExpiration);
    for (const tag of aaaaCheck.verifiedKeyTags) verifiedAddressKeyTags.add(tag);
    for (const rr of res.answers) {
      if (rr.name === parsed.fqdn && rr.type === DNS_TYPE_CODES.AAAA && typeof rr.decoded === "string") {
        try {
          observedIpv6.push(canonicalizeIpv6(rr.decoded));
        } catch {
          errors.push("aaaa_rdata_malformed");
        }
      }
    }
    observedIpv6.sort();
  };

  if (requireAaaa) {
    if (!snapshot.responses.aaaa) {
      errors.push("aaaa_response_missing");
    } else {
      verifyPositiveAaaa(snapshot.responses.aaaa);
      if (
        canonicalExpectedIpv6 &&
        (canonicalExpectedIpv6.length !== observedIpv6.length ||
          canonicalExpectedIpv6.some((ip, i) => ip !== observedIpv6[i]))
      ) {
        errors.push("aaaa_address_mismatch");
      }
    }
  } else if (forbidAaaa) {
    if (snapshot.responses.aaaa) {
      checkAuth("aaaa", snapshot.responses.aaaa);
      if (snapshot.responses.aaaa.answers.some((r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.CNAME)) {
        errors.push("aaaa_cname_collision");
      }
      const unexpectedAaaa = snapshot.responses.aaaa.answers.filter(
        (r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.AAAA,
      );
      for (const rr of unexpectedAaaa) {
        if (typeof rr.decoded === "string") {
          try {
            observedIpv6.push(canonicalizeIpv6(rr.decoded));
          } catch {
            observedIpv6.push(rr.decoded);
          }
        }
      }
      observedIpv6.sort();
      if (unexpectedAaaa.length > 0) {
        errors.push("unexpected_aaaa_records");
      }
    }
  } else if (snapshot.responses.aaaa) {
    verifyPositiveAaaa(snapshot.responses.aaaa);
  }

  const tlsaAnswerRecords = snapshot.responses.tlsa.answers.filter((r) => r.type === DNS_TYPE_CODES.TLSA);
  const wrongOwnerTlsa = tlsaAnswerRecords.filter((r) => r.name !== tlsaOwner);
  if (wrongOwnerTlsa.length > 0) {
    errors.push(`tlsa_wrong_owner:${wrongOwnerTlsa.map((r) => r.name).join(",")}`);
  }
  if (snapshot.responses.tlsa.answers.some((r) => r.name === tlsaOwner && r.type === DNS_TYPE_CODES.CNAME)) {
    errors.push("tlsa_cname_collision");
  }

  const tlsaCheck = verifyOneRrset({
    label: "tlsa",
    response: snapshot.responses.tlsa,
    owner: tlsaOwner,
    rrtype: DNS_TYPE_CODES.TLSA,
    dnskeys: liveDnskeys,
    zone,
    nowSeconds: snapshot.nowSeconds,
    margin,
  });
  errors.push(...tlsaCheck.errors);

  const observedTlsa: DaneEeSpkiSha256Tlsa[] = [];
  for (const rr of tlsaAnswerRecords) {
    if (rr.name !== tlsaOwner) continue;
    if (!rr.decoded || typeof rr.decoded !== "object" || !("certificateAssociationData" in rr.decoded)) {
      errors.push("tlsa_rdata_malformed");
      continue;
    }
    try {
      observedTlsa.push(validateDaneEeSpkiSha256Tlsa(rr.decoded as ParsedTlsa));
    } catch (err) {
      errors.push(`tlsa_invalid_parameters:${err instanceof Error ? err.message : String(err)}`);
    }
  }
  observedTlsa.sort((a, b) => a.certificateAssociationData.localeCompare(b.certificateAssociationData));

  if (observedTlsa.length < 1 || observedTlsa.length > 2) {
    errors.push(`tlsa_pin_count_invalid:${observedTlsa.length}`);
  } else {
    const observedDigests = observedTlsa.map((r) => r.certificateAssociationData);
    if (
      observedDigests.length !== expectedSpki.length ||
      observedDigests.some((digest, idx) => digest !== expectedSpki[idx])
    ) {
      errors.push("tlsa_spki_mismatch");
    }
  }

  const rrsigExpirations: number[] = [...addressRrsigExpirations];
  const trackExp = (exp: number | null) => {
    if (exp !== null) rrsigExpirations.push(exp);
  };
  trackExp(dnskeyCheck.minExpiration);
  trackExp(soaCheck.minExpiration);
  trackExp(nsCheck.minExpiration);
  trackExp(tlsaCheck.minExpiration);
  const minRrsigExpiration = rrsigExpirations.length > 0 ? Math.min(...rrsigExpirations) : null;

  return {
    valid: errors.length === 0,
    zone,
    hostname: parsed.hostname,
    tlsaOwner,
    matchedDsCount,
    verifiedDnskeyKeyTags: dnskeyCheck.verifiedKeyTags,
    verifiedSoaKeyTags: soaCheck.verifiedKeyTags,
    verifiedNsKeyTags: nsCheck.verifiedKeyTags,
    verifiedAddressKeyTags: Array.from(verifiedAddressKeyTags).sort((a, b) => a - b),
    verifiedTlsaKeyTags: tlsaCheck.verifiedKeyTags,
    observedTlsa,
    observedIpv4,
    observedIpv6,
    minRrsigExpiration,
    minRrsigValidToIso: minRrsigExpiration !== null ? new Date(minRrsigExpiration * 1000).toISOString() : null,
    errors,
  };
}

/** Query an authoritative endpoint over UDP or TCP and run full RFC 4034/4035 entrance chain verification. */
export async function probeEntranceDnssecChain(options: {
  host: string;
  port: number;
  transport: "udp" | "tcp";
  hostname: string;
  parentDs: readonly DsRecord[];
  expectedSpkiSha256: readonly string[];
  /** Explicit IPv4 expectations (pass `[]` for IPv6-only). */
  expectedIpv4: readonly string[];
  /** Explicit IPv6 expectations (pass `[]` for IPv4-only). */
  expectedIpv6: readonly string[];
  includeA?: boolean;
  includeAaaa?: boolean;
  tlsaPort?: number;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
}): Promise<EntranceDnssecVerificationResult> {
  if (!Array.isArray(options.expectedIpv4) || !Array.isArray(options.expectedIpv6)) {
    throw new Error("expected_address_families_required: both expectedIpv4 and expectedIpv6 arrays are required");
  }
  const parsed = parseEntranceHostname(options.hostname);
  const tlsaOwner = entranceTlsaOwner(parsed.hostname, options.tlsaPort ?? 443);
  const queryFn = options.transport === "tcp" ? queryDnsTcp : queryDnsUdp;

  const queryA = options.expectedIpv4.length > 0 ? true : (options.includeA ?? true);
  const queryAaaa = options.expectedIpv6.length > 0 ? true : (options.includeAaaa ?? true);

  const [dnskey, soa, ns, a, aaaa, tlsa] = await Promise.all([
    queryFn({ host: options.host, port: options.port, name: parsed.zone, type: "DNSKEY", rd: false, dnssecOk: true }),
    queryFn({ host: options.host, port: options.port, name: parsed.zone, type: "SOA", rd: false, dnssecOk: true }),
    queryFn({ host: options.host, port: options.port, name: parsed.zone, type: "NS", rd: false, dnssecOk: true }),
    queryA
      ? queryFn({ host: options.host, port: options.port, name: parsed.fqdn, type: "A", rd: false, dnssecOk: true })
      : Promise.resolve(undefined),
    queryAaaa
      ? queryFn({ host: options.host, port: options.port, name: parsed.fqdn, type: "AAAA", rd: false, dnssecOk: true })
      : Promise.resolve(undefined),
    queryFn({ host: options.host, port: options.port, name: tlsaOwner, type: "TLSA", rd: false, dnssecOk: true }),
  ]);

  return verifyEntranceDnssecChain({
    zone: parsed.zone,
    hostname: parsed.hostname,
    ...(options.tlsaPort !== undefined ? { port: options.tlsaPort } : {}),
    parentDs: options.parentDs,
    expectedSpkiSha256: options.expectedSpkiSha256,
    expectedIpv4: options.expectedIpv4,
    expectedIpv6: options.expectedIpv6,
    responses: {
      dnskey,
      soa,
      ns,
      ...(a ? { a } : {}),
      ...(aaaa ? { aaaa } : {}),
      tlsa,
    },
    nowSeconds: options.nowSeconds ?? Math.floor(Date.now() / 1000),
    ...(options.minRrsigMarginSeconds !== undefined ? { minRrsigMarginSeconds: options.minRrsigMarginSeconds } : {}),
  });
}
