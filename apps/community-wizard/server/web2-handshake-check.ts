/** Read-only public-zone check for a signed Handshake redirect name.
 * Queries an explicitly configured Handshake-capable DNS resolver over wire
 * UDP/TCP (never an unconfigured ICANN stub resolver) for the exact A and TLSA
 * records the server expects, plus conflicting AAAA, CNAME and extra A/TLSA
 * records. Only recursive DNS responses (QR=1, RA=1) count, DNSSEC AD=1 is
 * required to mark a record matched (otherwise it stays unconfirmed without a
 * tick), absent records without conflicting values are "not-found", and any
 * transport, truncation, malformed-RR or non-definitive RCODE error fails
 * closed as "unavailable". */
import {
  DNS_TYPE_CODES,
  canonicalizeIpAddress,
  isValidDnsHostname,
  queryDnsTcp,
  queryDnsUdp,
  type DnsQueryResult,
  type DnsWireQueryOptions,
  type ParsedDnsRecord,
  type ParsedTlsa,
  type QueryDnsType,
} from "../../../packages/community-names/hns-regtest-dns.ts";
import { encodeName } from "../../../packages/community-names/v4-codec.ts";
import type {
  Web2HandshakeCheckResult,
  Web2HandshakeCheckedRecord,
  Web2HandshakeRecords,
} from "./web2-handshake-records.ts";

export interface HandshakeDnsResolver {
  host: string;
  port: number;
  timeoutMs?: number;
  /** Injectable wire query transport for tests; defaults to UDP with TCP fallback on TC. */
  queryDns?: (options: DnsWireQueryOptions) => Promise<DnsQueryResult>;
}

const DEFAULT_TIMEOUT_MS = 4_000;

const stripDot = (name: string) => name.trim().toLowerCase().replace(/\.+$/, "");
const fqdn = (name: string) => `${stripDot(name)}.`;

/** Validate a configured Handshake resolver at startup so malformed hosts or
 * ports are refused immediately rather than silently timing out on Check. */
export function validateHandshakeResolver(resolver: HandshakeDnsResolver): HandshakeDnsResolver {
  if (!resolver || typeof resolver !== "object") {
    throw new Error("Handshake DNS resolver must be an object");
  }
  const host = typeof resolver.host === "string" ? resolver.host.trim() : "";
  if (!host || (!canonicalizeIpAddress(host) && !isValidDnsHostname(host))) {
    throw new Error(`Invalid Handshake DNS resolver host: ${String(resolver.host)}`);
  }
  if (!Number.isInteger(resolver.port) || resolver.port < 1 || resolver.port > 65535) {
    throw new Error(`Invalid Handshake DNS resolver port: ${String(resolver.port)}`);
  }
  if (
    resolver.timeoutMs !== undefined &&
    (typeof resolver.timeoutMs !== "number" ||
      !Number.isFinite(resolver.timeoutMs) ||
      resolver.timeoutMs <= 0)
  ) {
    throw new Error(`Invalid Handshake DNS resolver timeout: ${String(resolver.timeoutMs)}`);
  }
  return {
    ...resolver,
    host,
  };
}

function isValidWireName(name: string): boolean {
  try {
    encodeName(name.toLowerCase());
    return true;
  } catch {
    return false;
  }
}

function isParsedTlsa(value: unknown): value is ParsedTlsa {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.usage === "number" &&
    typeof candidate.selector === "number" &&
    typeof candidate.matchingType === "number" &&
    typeof candidate.certificateAssociationData === "string"
  );
}

function formatTlsa(value: ParsedTlsa): string {
  return `${value.usage} ${value.selector} ${value.matchingType} ${value.certificateAssociationData.toLowerCase()}`;
}

function normalizeTlsaValue(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

async function queryPublicZone(
  resolver: HandshakeDnsResolver,
  name: string,
  type: QueryDnsType,
): Promise<DnsQueryResult | null> {
  const options: DnsWireQueryOptions = {
    host: resolver.host,
    port: resolver.port,
    name,
    type,
    rd: true,
    dnssecOk: true,
    timeoutMs: resolver.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  let response: DnsQueryResult;
  try {
    if (resolver.queryDns) {
      response = await resolver.queryDns(options);
    } else {
      response = await queryDnsUdp(options);
      if (response.tc) {
        response = await queryDnsTcp(options);
      }
    }
  } catch {
    return null;
  }
  // Only recursive responses (RA=1) with no remaining truncation count.
  if (response.tc || !response.ra) return null;
  if (response.rcode !== "NOERROR" && response.rcode !== "NXDOMAIN") return null;
  return response;
}

function cnameTargets(answers: readonly ParsedDnsRecord[], ownerFqdn: string): string[] {
  const targets = new Set<string>();
  for (const record of answers) {
    if (
      record.type === DNS_TYPE_CODES.CNAME &&
      record.name.toLowerCase() === ownerFqdn &&
      typeof record.decoded === "string" &&
      record.decoded.trim().length > 0
    ) {
      targets.add(record.decoded.trim().toLowerCase());
    }
  }
  return [...targets].sort();
}

export async function checkHandshakeRecords(
  expected: Web2HandshakeRecords,
  resolver: HandshakeDnsResolver | undefined,
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Promise<Web2HandshakeCheckResult> {
  const checkedAt = nowSeconds();
  if (!resolver || expected.records.length === 0) {
    return { state: "unavailable", checkedAt };
  }
  let validResolver: HandshakeDnsResolver;
  try {
    validResolver = validateHandshakeResolver(resolver);
  } catch {
    return { state: "unavailable", checkedAt };
  }
  const hostname = stripDot(expected.hostname);
  if (!hostname) return { state: "unavailable", checkedAt };
  const hostnameFqdn = fqdn(hostname);
  if (!isValidWireName(hostnameFqdn)) return { state: "unavailable", checkedAt };

  const tlsaOwners = [...new Set(
    expected.records
      .filter((record) => record.type === "TLSA")
      .map((record) => stripDot(record.at))
      .filter(Boolean),
  )];
  if (tlsaOwners.some((owner) => !isValidWireName(fqdn(owner)))) {
    return { state: "unavailable", checkedAt };
  }

  const [aRes, aaaaRes, cnameRes, ...tlsaResponses] = await Promise.all([
    queryPublicZone(validResolver, hostnameFqdn, "A"),
    queryPublicZone(validResolver, hostnameFqdn, "AAAA"),
    queryPublicZone(validResolver, hostnameFqdn, "CNAME"),
    ...tlsaOwners.map((owner) => queryPublicZone(validResolver, fqdn(owner), "TLSA")),
  ]);

  if (!aRes || !aaaaRes || !cnameRes || tlsaResponses.some((res) => !res)) {
    return { state: "unavailable", checkedAt };
  }

  const observedA = new Set<string>();
  if (aRes.rcode === "NOERROR") {
    for (const record of aRes.answers) {
      if (
        record.type === DNS_TYPE_CODES.A &&
        record.name.toLowerCase() === hostnameFqdn &&
        typeof record.decoded === "string"
      ) {
        observedA.add(record.decoded.trim());
      }
    }
  }

  const observedAaaa = new Set<string>();
  if (aaaaRes.rcode === "NOERROR") {
    for (const record of aaaaRes.answers) {
      if (
        record.type === DNS_TYPE_CODES.AAAA &&
        record.name.toLowerCase() === hostnameFqdn &&
        typeof record.decoded === "string"
      ) {
        observedAaaa.add(record.decoded.trim().toLowerCase());
      }
    }
  }

  const observedHostCnames = new Set<string>([
    ...(aRes.rcode === "NOERROR" ? cnameTargets(aRes.answers, hostnameFqdn) : []),
    ...(aaaaRes.rcode === "NOERROR" ? cnameTargets(aaaaRes.answers, hostnameFqdn) : []),
    ...(cnameRes.rcode === "NOERROR" ? cnameTargets(cnameRes.answers, hostnameFqdn) : []),
  ]);

  const observedTlsaByOwner = new Map<string, Set<string>>();
  const tlsaResponseByOwner = new Map<string, DnsQueryResult>();
  const observedTlsaCnames = new Map<string, Set<string>>();
  for (let i = 0; i < tlsaOwners.length; i++) {
    const owner = tlsaOwners[i]!;
    const ownerFqdn = fqdn(owner);
    const res = tlsaResponses[i]!;
    tlsaResponseByOwner.set(owner, res);
    const values = new Set<string>();
    const cnames = new Set<string>();
    if (res.rcode === "NOERROR") {
      for (const record of res.answers) {
        if (record.type === DNS_TYPE_CODES.TLSA && record.name.toLowerCase() === ownerFqdn) {
          if (!isParsedTlsa(record.decoded)) {
            return { state: "unavailable", checkedAt };
          }
          values.add(formatTlsa(record.decoded));
        }
      }
      for (const target of cnameTargets(res.answers, ownerFqdn)) cnames.add(target);
    }
    observedTlsaByOwner.set(owner, values);
    if (cnames.size > 0) observedTlsaCnames.set(owner, cnames);
  }

  const expectedA = new Set(
    expected.records
      .filter((record) => record.type === "A" && stripDot(record.at) === hostname)
      .map((record) => record.value.trim()),
  );
  const unexpectedA = [...observedA].filter((ip) => !expectedA.has(ip)).sort();

  const unexpectedTlsaByOwner = new Map<string, string[]>();
  for (const owner of tlsaOwners) {
    const expectedForOwner = new Set(
      expected.records
        .filter((record) => record.type === "TLSA" && stripDot(record.at) === owner)
        .map((record) => normalizeTlsaValue(record.value)),
    );
    const unexpectedForOwner = [...(observedTlsaByOwner.get(owner) ?? [])]
      .filter((val) => !expectedForOwner.has(val))
      .sort();
    unexpectedTlsaByOwner.set(owner, unexpectedForOwner);
  }

  const checked: Web2HandshakeCheckedRecord[] = expected.records.map((record) => {
    if (record.type === "A") {
      const present = stripDot(record.at) === hostname && observedA.has(record.value.trim());
      if (present) {
        return { ...record, status: aRes.ad ? "matched" : "unconfirmed" };
      }
      return { ...record, status: unexpectedA.length > 0 ? "mismatch" : "not-found" };
    }
    const owner = stripDot(record.at);
    const tlsaRes = tlsaResponseByOwner.get(owner);
    const present = observedTlsaByOwner.get(owner)?.has(normalizeTlsaValue(record.value)) ?? false;
    if (present) {
      return { ...record, status: tlsaRes?.ad ? "matched" : "unconfirmed" };
    }
    const unexpected = unexpectedTlsaByOwner.get(owner) ?? [];
    return { ...record, status: unexpected.length > 0 ? "mismatch" : "not-found" };
  });

  // Conflicting CNAME and AAAA records at the entrance hostname must be removed.
  for (const target of [...observedHostCnames].sort()) {
    checked.push({ type: "CNAME", at: expected.hostname, value: target, status: "remove" });
  }
  for (const owner of [...observedTlsaCnames.keys()].sort()) {
    for (const target of [...observedTlsaCnames.get(owner)!].sort()) {
      checked.push({ type: "CNAME", at: owner, value: target, status: "remove" });
    }
  }
  for (const ipv6 of [...observedAaaa].sort()) {
    checked.push({ type: "AAAA", at: expected.hostname, value: ipv6, status: "remove" });
  }

  // Extra A records that remain alongside expected ones (or exceed mismatched slots).
  const mismatchA = checked.filter(
    (record) => record.type === "A" && record.status === "mismatch",
  ).length;
  if (unexpectedA.length > 0 && (mismatchA === 0 || unexpectedA.length > mismatchA)) {
    for (const ip of unexpectedA) {
      checked.push({ type: "A", at: expected.hostname, value: ip, status: "remove" });
    }
  }

  // Extra TLSA records per owner that remain alongside expected ones (or exceed mismatched slots).
  for (const owner of tlsaOwners) {
    const mismatchForOwner = checked.filter(
      (record) =>
        record.type === "TLSA" &&
        stripDot(record.at) === owner &&
        record.status === "mismatch",
    ).length;
    const unexpectedForOwner = unexpectedTlsaByOwner.get(owner) ?? [];
    if (
      unexpectedForOwner.length > 0 &&
      (mismatchForOwner === 0 || unexpectedForOwner.length > mismatchForOwner)
    ) {
      for (const val of unexpectedForOwner) {
        checked.push({ type: "TLSA", at: owner, value: val, status: "remove" });
      }
    }
  }

  const hasWrong = checked.some(
    (record) => record.status === "mismatch" || record.status === "remove",
  );
  const hasNotFound = checked.some((record) => record.status === "not-found");
  const hasUnconfirmed = checked.some((record) => record.status === "unconfirmed");
  const negativeAuthenticated = aaaaRes.ad && cnameRes.ad;

  const state = hasWrong
    ? "wrong"
    : hasNotFound
      ? "not-found"
      : hasUnconfirmed || !negativeAuthenticated
        ? "unconfirmed"
        : "matched";

  return {
    state,
    checkedAt,
    records: checked,
  };
}
