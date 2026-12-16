// Handshake entrance DNS record derivation, deterministic zone reconciliation,
// and offline RFC 4034/4035 DS -> DNSKEY -> SOA/NS/A/TLSA chain verification.
import { createHash, X509Certificate } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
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
import { isCanonicalSharedLabel } from "./v4-codec.ts";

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
}

export interface BuiltEntranceTlsaSet {
  owner: string;
  records: DaneEeSpkiSha256Tlsa[];
  formatted: string[];
}

export interface EntranceReconcileInput {
  hostname: string;
  ipv4Addresses?: readonly string[];
  ipv6Addresses?: readonly string[];
  /** One active leaf certificate or two overlapping rotation leaf certificates. */
  certs: readonly (string | Buffer | Uint8Array | X509Certificate)[];
  ttl?: number;
  nowMs?: number;
  requireExistingZone?: true;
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
}

export interface EntranceDnssecSnapshot {
  zone: string;
  hostname: string;
  parentDs: readonly DsRecord[];
  expectedSpkiSha256: readonly string[];
  expectedIpv4?: readonly string[];
  expectedIpv6?: readonly string[];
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
  errors: string[];
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

/** Parse and validate a strict two-label Handshake entrance hostname `<label>.<tld>`. */
export function parseEntranceHostname(rawHostname: string): ParsedEntranceHostname {
  const trimmed = rawHostname.trim().toLowerCase().replace(/\.$/, "");
  const parts = trimmed.split(".");
  if (parts.length !== 2) {
    throw new Error(`invalid_entrance_hostname: expected strict <label>.<tld>, got ${rawHostname}`);
  }
  const [label, tld] = parts as [string, string];
  if (!isCanonicalSharedLabel(label, 1) || !isCanonicalSharedLabel(tld, 1)) {
    throw new Error(`invalid_entrance_hostname: non-canonical LDH label in ${rawHostname}`);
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
}): ValidatedLeafCertificate {
  const parsed = parseEntranceHostname(options.expectedHostname);
  const x509 = toX509Certificate(options.cert);
  if (x509.ca) {
    throw new Error("leaf_cert_is_ca: entrance certificate must be a leaf certificate, not a CA");
  }
  const nowMs = options.nowMs ?? Date.now();
  const validFromMs = Date.parse(x509.validFrom);
  const validToMs = Date.parse(x509.validTo);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) {
    throw new Error("leaf_cert_invalid_validity_window");
  }
  if (nowMs < validFromMs || nowMs > validToMs) {
    throw new Error("leaf_cert_not_valid_at_time");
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
  };
}

/** Build deterministic `TLSA 3 1 1` RRset values from 1 active or 2 overlapping rotation leaf certificates. */
export function buildEntranceTlsaRecords(options: {
  expectedHostname: string;
  certs: readonly (string | Buffer | Uint8Array | X509Certificate)[];
  nowMs?: number;
}): BuiltEntranceTlsaSet {
  const parsed = parseEntranceHostname(options.expectedHostname);
  if (options.certs.length < 1 || options.certs.length > 2) {
    throw new Error(`invalid_tlsa_pin_count: expected 1 or 2 leaf certificates, got ${options.certs.length}`);
  }
  const byDigest = new Map<string, DaneEeSpkiSha256Tlsa>();
  for (const cert of options.certs) {
    const validated = validateEntranceLeafCertificate({
      cert,
      expectedHostname: parsed.hostname,
      nowMs: options.nowMs,
    });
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
    owner: parsed.tlsaOwner,
    records,
    formatted: records.map(formatTlsaString),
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

function sameRrset(a: ZoneRrset | undefined, b: ZoneRrset): boolean {
  if (!a || a.ttl !== b.ttl || a.records.length !== b.records.length) return false;
  return a.records.every((val, idx) => val === b.records[idx]);
}

/** Deterministically reconcile ONLY `<label>.<tld>.` A/AAAA and `_443._tcp.<label>.<tld>.` TLSA
 * on a pre-existing signed zone, preserving SOA/NS/unrelated records and asserting unchanged DS pair. */
export async function reconcileEntranceRecords(
  pdns: PowerDnsClient,
  input: EntranceReconcileInput,
): Promise<EntranceReconcileReceipt> {
  const parsed = parseEntranceHostname(input.hostname);
  const ttl = input.ttl ?? 300;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400) {
    throw new Error(`invalid_entrance_ttl: ${ttl}`);
  }

  const ipv4 = Array.from(new Set((input.ipv4Addresses ?? []).map((ip) => ip.trim()).filter(Boolean))).sort();
  const ipv6 = Array.from(new Set((input.ipv6Addresses ?? []).map((ip) => ip.trim()).filter(Boolean))).sort();
  for (const ip of ipv4) {
    if (!isIPv4(ip)) throw new Error(`invalid_entrance_ipv4: ${ip}`);
  }
  for (const ip of ipv6) {
    if (!isIPv6(ip)) throw new Error(`invalid_entrance_ipv6: ${ip}`);
  }
  if (ipv4.length === 0 && ipv6.length === 0) {
    throw new Error("entrance_address_required: at least one IPv4 or IPv6 address is required");
  }

  const builtTlsa = buildEntranceTlsaRecords({
    expectedHostname: parsed.hostname,
    certs: input.certs,
    nowMs: input.nowMs,
  });

  const existing = await pdns.getZone(parsed.zone);
  if (existing.status === 404 || !existing.data) {
    throw new Error(`existing_zone_required: refusing to auto-create missing signed zone ${parsed.zone}`);
  }
  if (!existing.data.dnssec) {
    throw new Error(`unsigned_existing_zone_refused: existing zone ${parsed.zone} does not have DNSSEC enabled`);
  }

  const beforeKeys = extractVerifiedActiveDs(parsed.zone, await pdns.getCryptokeys(parsed.zone));

  const wildcardOwners = new Set<string>([
    `*.${parsed.zone}`,
    `*.${parsed.fqdn}`,
    `*._tcp.${parsed.fqdn}`,
  ]);

  const currentManaged = new Map<string, ZoneRrset>();
  let preservedRrsetCount = 0;

  for (const rr of existing.data.rrsets ?? []) {
    const owner = normalizeFqdn(rr.name);
    const type = rr.type.toUpperCase();
    const activeRecords = rr.records.filter((r) => !r.disabled).map((r) => r.content).sort();
    if (activeRecords.length === 0) continue;

    if (type === "CNAME" && (owner === parsed.fqdn || owner === parsed.tlsaOwner)) {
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
      (owner === parsed.tlsaOwner && type === "TLSA");
    if (isManagedTarget) {
      currentManaged.set(`${owner}|${type}`, { name: owner, type, ttl: rr.ttl, records: activeRecords });
    } else {
      preservedRrsetCount += 1;
    }
  }

  const desiredRrsets: ZoneRrset[] = [];
  if (ipv4.length > 0) {
    desiredRrsets.push({ name: parsed.fqdn, type: "A", ttl, records: ipv4 });
  }
  if (ipv6.length > 0) {
    desiredRrsets.push({ name: parsed.fqdn, type: "AAAA", ttl, records: ipv6 });
  }
  desiredRrsets.push({ name: parsed.tlsaOwner, type: "TLSA", ttl, records: builtTlsa.formatted });

  const desiredByKey = new Map<string, ZoneRrset>();
  for (const rr of desiredRrsets) desiredByKey.set(`${rr.name}|${rr.type}`, rr);

  const patchRrsets: Array<{
    name: string;
    type: string;
    ttl?: number;
    changetype: "REPLACE" | "DELETE";
    records: Array<{ content: string; disabled: boolean }>;
  }> = [];

  for (const [key, desired] of desiredByKey) {
    if (!sameRrset(currentManaged.get(key), desired)) {
      patchRrsets.push({
        name: desired.name,
        type: desired.type,
        ttl: desired.ttl,
        changetype: "REPLACE",
        records: desired.records.map((content) => ({ content, disabled: false })),
      });
    }
  }

  for (const [key, current] of currentManaged) {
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
    throw new Error(`key_rotation_invariant_violated: active DS pair changed during entrance reconcile for ${parsed.zone}`);
  }

  const updated = await pdns.getZone(parsed.zone);
  return {
    zone: parsed.zone,
    hostname: parsed.hostname,
    fqdn: parsed.fqdn,
    tlsaOwner: parsed.tlsaOwner,
    action: patchRrsets.length > 0 ? "patched" : "unchanged",
    serial: updated.data?.serial ?? existing.data.serial,
    changedRrsetCount: patchRrsets.length,
    publishedRrsets: desiredRrsets,
    preservedRrsetCount,
    dsRecords: afterKeys.dsRecords,
    activeKeyTags: afterKeys.activeKeyTags,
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
}): { verifiedKeyTags: number[]; verifiedSigners: DnskeyRecord[]; errors: string[] } {
  const { label, response, owner, rrtype, dnskeys, zone, nowSeconds, margin } = options;
  const matchingRrs = response.answers.filter((r) => r.name === owner && r.type === rrtype);
  const sigs = response.answers
    .filter((r) => r.name === owner && r.type === DNS_TYPE_CODES.RRSIG && r.decoded && typeof r.decoded === "object")
    .map((r) => r.decoded as ParsedRrsig)
    .filter((sig) => sig.typeCovered === rrtype);

  if (matchingRrs.length === 0) {
    return { verifiedKeyTags: [], verifiedSigners: [], errors: [`${label}_rrset_missing`] };
  }
  if (sigs.length === 0) {
    return { verifiedKeyTags: [], verifiedSigners: [], errors: [`${label}_rrsig_missing`] };
  }

  const verifiedKeyTags: number[] = [];
  const verifiedSigners: DnskeyRecord[] = [];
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
    } else if (check.reason) {
      lastReason = check.reason;
    }
  }

  if (verifiedKeyTags.length === 0) {
    return { verifiedKeyTags: [], verifiedSigners: [], errors: [`${label}_rrsig_invalid:${lastReason}`] };
  }
  return {
    verifiedKeyTags: Array.from(new Set(verifiedKeyTags)).sort((a, b) => a - b),
    verifiedSigners,
    errors: [],
  };
}

/** Offline RFC 4034/4035 cryptographic verifier for DS -> DNSKEY -> SOA/NS/A(AAA)/TLSA chain. */
export function verifyEntranceDnssecChain(snapshot: EntranceDnssecSnapshot): EntranceDnssecVerificationResult {
  const errors: string[] = [];
  const parsed = parseEntranceHostname(snapshot.hostname);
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
  if (!snapshot.responses.a && !snapshot.responses.aaaa) {
    errors.push("address_response_missing");
  }
  if (snapshot.responses.a) checkAuth("a", snapshot.responses.a);
  if (snapshot.responses.aaaa) checkAuth("aaaa", snapshot.responses.aaaa);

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
  const observedIpv4: string[] = [];
  const observedIpv6: string[] = [];

  if (snapshot.responses.a) {
    if (snapshot.responses.a.answers.some((r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.CNAME)) {
      errors.push("a_cname_collision");
    }
    const aCheck = verifyOneRrset({
      label: "a",
      response: snapshot.responses.a,
      owner: parsed.fqdn,
      rrtype: DNS_TYPE_CODES.A,
      dnskeys: liveDnskeys,
      zone,
      nowSeconds: snapshot.nowSeconds,
      margin,
    });
    errors.push(...aCheck.errors);
    for (const tag of aCheck.verifiedKeyTags) verifiedAddressKeyTags.add(tag);
    for (const rr of snapshot.responses.a.answers) {
      if (rr.name === parsed.fqdn && rr.type === DNS_TYPE_CODES.A && typeof rr.decoded === "string") {
        observedIpv4.push(rr.decoded);
      }
    }
    observedIpv4.sort();
    if (snapshot.expectedIpv4) {
      const exp = Array.from(new Set(snapshot.expectedIpv4)).sort();
      if (exp.length !== observedIpv4.length || exp.some((ip, i) => ip !== observedIpv4[i])) {
        errors.push("a_address_mismatch");
      }
    }
  }

  if (snapshot.responses.aaaa) {
    if (snapshot.responses.aaaa.answers.some((r) => r.name === parsed.fqdn && r.type === DNS_TYPE_CODES.CNAME)) {
      errors.push("aaaa_cname_collision");
    }
    const aaaaCheck = verifyOneRrset({
      label: "aaaa",
      response: snapshot.responses.aaaa,
      owner: parsed.fqdn,
      rrtype: DNS_TYPE_CODES.AAAA,
      dnskeys: liveDnskeys,
      zone,
      nowSeconds: snapshot.nowSeconds,
      margin,
    });
    errors.push(...aaaaCheck.errors);
    for (const tag of aaaaCheck.verifiedKeyTags) verifiedAddressKeyTags.add(tag);
    for (const rr of snapshot.responses.aaaa.answers) {
      if (rr.name === parsed.fqdn && rr.type === DNS_TYPE_CODES.AAAA && typeof rr.decoded === "string") {
        observedIpv6.push(rr.decoded);
      }
    }
    observedIpv6.sort();
    if (snapshot.expectedIpv6) {
      const exp = Array.from(new Set(snapshot.expectedIpv6)).sort();
      if (exp.length !== observedIpv6.length || exp.some((ip, i) => ip !== observedIpv6[i])) {
        errors.push("aaaa_address_mismatch");
      }
    }
  }

  const tlsaAnswerRecords = snapshot.responses.tlsa.answers.filter((r) => r.type === DNS_TYPE_CODES.TLSA);
  const wrongOwnerTlsa = tlsaAnswerRecords.filter((r) => r.name !== parsed.tlsaOwner);
  if (wrongOwnerTlsa.length > 0) {
    errors.push(`tlsa_wrong_owner:${wrongOwnerTlsa.map((r) => r.name).join(",")}`);
  }
  if (snapshot.responses.tlsa.answers.some((r) => r.name === parsed.tlsaOwner && r.type === DNS_TYPE_CODES.CNAME)) {
    errors.push("tlsa_cname_collision");
  }

  const tlsaCheck = verifyOneRrset({
    label: "tlsa",
    response: snapshot.responses.tlsa,
    owner: parsed.tlsaOwner,
    rrtype: DNS_TYPE_CODES.TLSA,
    dnskeys: liveDnskeys,
    zone,
    nowSeconds: snapshot.nowSeconds,
    margin,
  });
  errors.push(...tlsaCheck.errors);

  const observedTlsa: DaneEeSpkiSha256Tlsa[] = [];
  for (const rr of tlsaAnswerRecords) {
    if (rr.name !== parsed.tlsaOwner) continue;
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

  return {
    valid: errors.length === 0,
    zone,
    hostname: parsed.hostname,
    tlsaOwner: parsed.tlsaOwner,
    matchedDsCount,
    verifiedDnskeyKeyTags: dnskeyCheck.verifiedKeyTags,
    verifiedSoaKeyTags: soaCheck.verifiedKeyTags,
    verifiedNsKeyTags: nsCheck.verifiedKeyTags,
    verifiedAddressKeyTags: Array.from(verifiedAddressKeyTags).sort((a, b) => a - b),
    verifiedTlsaKeyTags: tlsaCheck.verifiedKeyTags,
    observedTlsa,
    observedIpv4,
    observedIpv6,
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
  expectedIpv4?: readonly string[];
  expectedIpv6?: readonly string[];
  includeAaaa?: boolean;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
}): Promise<EntranceDnssecVerificationResult> {
  const parsed = parseEntranceHostname(options.hostname);
  const queryFn = options.transport === "tcp" ? queryDnsTcp : queryDnsUdp;
  const [dnskey, soa, ns, a, tlsa, aaaa] = await Promise.all([
    queryFn({ host: options.host, port: options.port, name: parsed.zone, type: "DNSKEY", rd: false, dnssecOk: true }),
    queryFn({ host: options.host, port: options.port, name: parsed.zone, type: "SOA", rd: false, dnssecOk: true }),
    queryFn({ host: options.host, port: options.port, name: parsed.zone, type: "NS", rd: false, dnssecOk: true }),
    queryFn({ host: options.host, port: options.port, name: parsed.fqdn, type: "A", rd: false, dnssecOk: true }),
    queryFn({ host: options.host, port: options.port, name: parsed.tlsaOwner, type: "TLSA", rd: false, dnssecOk: true }),
    options.includeAaaa
      ? queryFn({ host: options.host, port: options.port, name: parsed.fqdn, type: "AAAA", rd: false, dnssecOk: true })
      : Promise.resolve(undefined),
  ]);
  return verifyEntranceDnssecChain({
    zone: parsed.zone,
    hostname: parsed.hostname,
    parentDs: options.parentDs,
    expectedSpkiSha256: options.expectedSpkiSha256,
    ...(options.expectedIpv4 ? { expectedIpv4: options.expectedIpv4 } : {}),
    ...(options.expectedIpv6 ? { expectedIpv6: options.expectedIpv6 } : {}),
    responses: {
      dnskey,
      soa,
      ns,
      a,
      ...(aaaa ? { aaaa } : {}),
      tlsa,
    },
    nowSeconds: options.nowSeconds ?? Math.floor(Date.now() / 1000),
    ...(options.minRrsigMarginSeconds !== undefined ? { minRrsigMarginSeconds: options.minRrsigMarginSeconds } : {}),
  });
}
