// Zero-dependency DNS wire query client (EDNS0 DO=1, canonical RDATA for RFC 4034
// DNSSEC RRSIG verification) and authenticated hsd JSON-RPC parent observer.
import { randomInt } from "node:crypto";
import { lookup } from "node:dns/promises";
import dgram from "node:dgram";
import { createConnection, isIP } from "node:net";
import type { DsRecord, ParentChainObservation } from "./hns-ds-lifecycle.ts";
import { decodeA, decodeAAAA, decodeTXT, encodeName } from "./v4-codec.ts";
import type { Hex } from "viem";

export const DNS_TYPE_CODES = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  TXT: 16,
  AAAA: 28,
  OPT: 41,
  DS: 43,
  RRSIG: 46,
  DNSKEY: 48,
  NSEC3: 50,
  TLSA: 52,
} as const;

export type QueryDnsType = "A" | "NS" | "CNAME" | "SOA" | "TXT" | "AAAA" | "DS" | "DNSKEY" | "TLSA";

const RCODE_NAMES: Record<number, string> = {
  0: "NOERROR",
  1: "FORMERR",
  2: "SERVFAIL",
  3: "NXDOMAIN",
  4: "NOTIMP",
  5: "REFUSED",
};

export interface ParsedRrsig {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  /** Raw cryptographic signature bytes (RFC 4034 section 3.1.8). */
  signature: Uint8Array;
}

export interface ParsedTlsa {
  usage: number;
  selector: number;
  matchingType: number;
  certificateAssociationData: string;
}

export interface ParsedDnsRecord {
  name: string;
  type: number;
  ttl: number;
  rdata: Uint8Array;
  /** RFC 4034 section 6.2 canonical uncompressed lowercased RDATA for RRSIG verification. */
  canonicalRdata: Uint8Array;
  decoded?:
    | string
    | string[]
    | ParsedRrsig
    | ParsedTlsa
    | DsRecord
    | { flags: number; protocol: number; algorithm: number; publicKeyBase64: string };
}

export interface DnsQueryResult {
  rcode: string;
  rcodeNum: number;
  aa: boolean;
  tc: boolean;
  rd: boolean;
  ra: boolean;
  ad: boolean;
  cd: boolean;
  answers: ParsedDnsRecord[];
  authorities: ParsedDnsRecord[];
  additionals: ParsedDnsRecord[];
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function readDnsName(buf: Uint8Array, startOffset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let offset = startOffset;
  let jumped = false;
  let endOffset = startOffset;
  let steps = 0;
  let wireLength = 0;
  while (true) {
    if (++steps > 128 || offset >= buf.length) throw new Error("malformed DNS name pointer");
    const len = buf[offset]!;
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) throw new Error("truncated DNS compression pointer");
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1]!;
      if (!jumped) endOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    if (len === 0) {
      wireLength += 1;
      if (wireLength > 255) throw new Error("DNS name exceeds 255 bytes");
      if (!jumped) endOffset = offset + 1;
      break;
    }
    if (len > 63) throw new Error(`invalid DNS label length ${len}`);
    wireLength += 1 + len;
    if (wireLength > 255) throw new Error("DNS name exceeds 255 bytes");
    if (offset + 1 + len > buf.length) throw new Error("truncated DNS label");
    labels.push(new TextDecoder().decode(buf.subarray(offset + 1, offset + 1 + len)));
    offset += 1 + len;
  }
  return { name: labels.length ? `${labels.join(".")}.` : ".", nextOffset: endOffset };
}

function canonicalizeRdata(buf: Uint8Array, type: number, rdataOffset: number, rdlength: number): Uint8Array {
  const end = rdataOffset + rdlength;
  switch (type) {
    case DNS_TYPE_CODES.NS:
    case DNS_TYPE_CODES.CNAME: {
      const target = readDnsName(buf, rdataOffset);
      return encodeName(target.name.toLowerCase());
    }
    case DNS_TYPE_CODES.SOA: {
      const mname = readDnsName(buf, rdataOffset);
      const rname = readDnsName(buf, mname.nextOffset);
      const timers = buf.subarray(rname.nextOffset, end);
      if (timers.length !== 20) throw new Error("malformed SOA RDATA length");
      return concatBytes([encodeName(mname.name.toLowerCase()), encodeName(rname.name.toLowerCase()), timers]);
    }
    default:
      return buf.slice(rdataOffset, end);
  }
}

function decodeRecordValue(buf: Uint8Array, type: number, rdataOffset: number, rdlength: number) {
  const slice = buf.subarray(rdataOffset, rdataOffset + rdlength);
  const view = new DataView(buf.buffer, buf.byteOffset + rdataOffset, rdlength);
  switch (type) {
    case DNS_TYPE_CODES.A:
      return decodeA(slice);
    case DNS_TYPE_CODES.AAAA:
      return decodeAAAA(slice);
    case DNS_TYPE_CODES.TXT:
      return decodeTXT(slice);
    case DNS_TYPE_CODES.NS:
    case DNS_TYPE_CODES.CNAME:
      return readDnsName(buf, rdataOffset).name;
    case DNS_TYPE_CODES.DNSKEY: {
      if (rdlength < 4) return undefined;
      return {
        flags: view.getUint16(0),
        protocol: slice[2]!,
        algorithm: slice[3]!,
        publicKeyBase64: Buffer.from(slice.subarray(4)).toString("base64"),
      };
    }
    case DNS_TYPE_CODES.DS: {
      if (rdlength < 5) return undefined;
      return {
        keyTag: view.getUint16(0),
        algorithm: slice[2]!,
        digestType: slice[3]!,
        digest: Buffer.from(slice.subarray(4)).toString("hex"),
      };
    }
    case DNS_TYPE_CODES.RRSIG: {
      if (rdlength < 19) return undefined;
      const signer = readDnsName(buf, rdataOffset + 18);
      const sigEnd = rdataOffset + rdlength;
      if (signer.nextOffset > sigEnd) throw new Error("truncated RRSIG signature");
      return {
        typeCovered: view.getUint16(0),
        algorithm: slice[2]!,
        labels: slice[3]!,
        originalTtl: view.getUint32(4),
        expiration: view.getUint32(8),
        inception: view.getUint32(12),
        keyTag: view.getUint16(16),
        signerName: signer.name.toLowerCase(),
        signature: buf.slice(signer.nextOffset, sigEnd),
      };
    }
    case DNS_TYPE_CODES.TLSA: {
      if (rdlength < 4) return undefined;
      return {
        usage: slice[0]!,
        selector: slice[1]!,
        matchingType: slice[2]!,
        certificateAssociationData: Buffer.from(slice.subarray(3)).toString("hex"),
      };
    }
    default:
      return undefined;
  }
}

export function parseDnsResponse(buf: Uint8Array, expectedId: number): DnsQueryResult {
  if (buf.length < 12) throw new Error("truncated DNS header");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const id = view.getUint16(0);
  if (id !== expectedId) throw new Error(`DNS response ID mismatch: ${id} != ${expectedId}`);
  const flags = view.getUint16(2);
  if ((flags & 0x8000) === 0) throw new Error("DNS packet is not a response (QR=0)");
  const qdcount = view.getUint16(4);
  const ancount = view.getUint16(6);
  const nscount = view.getUint16(8);
  const arcount = view.getUint16(10);
  let offset = 12;
  for (let i = 0; i < qdcount; i++) {
    const q = readDnsName(buf, offset);
    if (q.nextOffset + 4 > buf.length) throw new Error("truncated DNS question");
    offset = q.nextOffset + 4;
  }
  const readSection = (count: number): ParsedDnsRecord[] => {
    const out: ParsedDnsRecord[] = [];
    for (let i = 0; i < count; i++) {
      const owner = readDnsName(buf, offset);
      offset = owner.nextOffset;
      if (offset + 10 > buf.length) throw new Error("truncated DNS record header");
      const type = view.getUint16(offset);
      const ttl = view.getUint32(offset + 4);
      const rdlength = view.getUint16(offset + 8);
      const rdataOffset = offset + 10;
      if (rdataOffset + rdlength > buf.length) throw new Error("truncated DNS record RDATA");
      const rdata = buf.slice(rdataOffset, rdataOffset + rdlength);
      offset = rdataOffset + rdlength;
      if (type === DNS_TYPE_CODES.OPT) continue;
      out.push({
        name: owner.name.toLowerCase(),
        type,
        ttl,
        rdata,
        canonicalRdata: canonicalizeRdata(buf, type, rdataOffset, rdlength),
        decoded: decodeRecordValue(buf, type, rdataOffset, rdlength),
      });
    }
    return out;
  };
  const rcodeNum = flags & 0x0f;
  return {
    rcode: RCODE_NAMES[rcodeNum] ?? `RCODE_${rcodeNum}`,
    rcodeNum,
    aa: Boolean(flags & 0x0400),
    tc: Boolean(flags & 0x0200),
    rd: Boolean(flags & 0x0100),
    ra: Boolean(flags & 0x0080),
    ad: Boolean(flags & 0x0020),
    cd: Boolean(flags & 0x0010),
    answers: readSection(ancount),
    authorities: readSection(nscount),
    additionals: readSection(arcount),
  };
}

export interface DnsWireQueryOptions {
  host: string;
  port: number;
  name: string;
  type: QueryDnsType;
  rd?: boolean;
  dnssecOk?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function buildDnsQueryPacket(options: {
  name: string;
  type: QueryDnsType;
  rd: boolean;
  dnssecOk: boolean;
}): { id: number; packet: Uint8Array } {
  const { name, type, rd, dnssecOk } = options;
  const id = randomInt(1, 0xffff);
  const qname = encodeName(name.toLowerCase());
  const packet = new Uint8Array(12 + qname.length + 4 + 11);
  const view = new DataView(packet.buffer);
  view.setUint16(0, id);
  view.setUint16(2, (rd ? 0x0100 : 0) | (dnssecOk ? 0x0020 : 0));
  view.setUint16(4, 1);
  view.setUint16(10, 1);
  packet.set(qname, 12);
  const qend = 12 + qname.length;
  view.setUint16(qend, DNS_TYPE_CODES[type]);
  view.setUint16(qend + 2, 1);
  const opt = qend + 4;
  packet[opt] = 0;
  view.setUint16(opt + 1, DNS_TYPE_CODES.OPT);
  view.setUint16(opt + 3, 4096);
  view.setUint16(opt + 5, 0);
  view.setUint16(opt + 7, dnssecOk ? 0x8000 : 0);
  view.setUint16(opt + 9, 0);
  return { id, packet };
}

/** Canonicalize an IPv4 or IPv6 literal (including long IPv6 forms), or return null if not an IP. */
export function canonicalizeIpAddress(host: string): { address: string; family: 4 | 6 } | null {
  const trimmed = host.trim();
  if (!trimmed) return null;
  const percent = trimmed.indexOf("%");
  if (percent !== -1) {
    const ipPart = trimmed.slice(0, percent);
    const zone = trimmed.slice(percent + 1);
    if (isIP(ipPart) !== 6 || !/^[a-zA-Z0-9_.-]+$/.test(zone)) return null;
    return { address: `${new URL(`http://[${ipPart}]`).hostname.slice(1, -1)}%${zone}`, family: 6 };
  }
  const family = isIP(trimmed);
  if (family === 4) {
    return { address: new URL(`http://${trimmed}`).hostname, family: 4 };
  }
  if (family === 6) {
    return { address: new URL(`http://[${trimmed}]`).hostname.slice(1, -1), family: 6 };
  }
  return null;
}

/** True when host is a syntactically valid DNS hostname (labels <= 63, wire length <= 255). */
export function isValidDnsHostname(host: string): boolean {
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes(":") || trimmed.includes("[") || trimmed.includes("]")) return false;
  const withoutTrailingDot = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (!withoutTrailingDot) return false;
  const labels = withoutTrailingDot.split(".");
  let wireLength = 1;
  for (const label of labels) {
    if (label.length < 1 || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) return false;
    wireLength += 1 + label.length;
    if (wireLength > 255) return false;
  }
  // Refuse all-numeric final labels (e.g. malformed dotted quads like 999.999.999.999).
  return !/^\d+$/.test(labels[labels.length - 1]!);
}

function assertValidDnsPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DNS port: ${port}`);
  }
}

async function resolveDnsTarget(
  host: string,
): Promise<{ sendAddress: string; canonicalAddress: string; family: 4 | 6 }> {
  const trimmed = host.trim();
  if (!trimmed) throw new Error("DNS resolver host is empty");
  const ip = canonicalizeIpAddress(trimmed);
  if (ip) {
    return { sendAddress: trimmed, canonicalAddress: ip.address, family: ip.family };
  }
  if (!isValidDnsHostname(trimmed)) {
    throw new Error(`Invalid DNS resolver host: ${host}`);
  }
  if (trimmed.toLowerCase() === "localhost" || trimmed.toLowerCase() === "localhost.") {
    return { sendAddress: "127.0.0.1", canonicalAddress: "127.0.0.1", family: 4 };
  }
  const resolved = await lookup(trimmed);
  const resolvedIp = canonicalizeIpAddress(resolved.address);
  if (!resolvedIp) {
    throw new Error(`Resolved DNS host is not an IP address: ${resolved.address}`);
  }
  return {
    sendAddress: resolved.address,
    canonicalAddress: resolvedIp.address,
    family: resolvedIp.family,
  };
}

/** Send one UDP DNS query with EDNS0 DO=1 (DNSSEC OK) and parse the full wire response. */
export async function queryDnsUdp(options: DnsWireQueryOptions): Promise<DnsQueryResult> {
  const { host, port, name, type, rd = true, dnssecOk = true, timeoutMs = 4000 } = options;
  assertValidDnsPort(port);
  const { signal } = options;
  signal?.throwIfAborted();
  const target = await resolveDnsTarget(host);
  signal?.throwIfAborted();
  const { id, packet } = buildDnsQueryPacket({ name, type, rd, dnssecOk });

  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(target.family === 6 ? "udp6" : "udp4");
    const errors: string[] = [];
    let settled = false;
    const finish = (err: Error | null, result?: DnsQueryResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.close();
      if (err) reject(err);
      else resolve(result!);
    };
    const abort = () => finish(new Error("DNS UDP query cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      const detail = errors.length > 0 ? ` (parse errors: ${errors.join("; ")})` : "";
      finish(new Error(`DNS UDP timeout querying ${name} ${type} at ${target.canonicalAddress}:${port}${detail}`));
    }, timeoutMs);
    socket.on("message", (msg, rinfo) => {
      const sender = canonicalizeIpAddress(rinfo.address);
      if (!sender || sender.address !== target.canonicalAddress || rinfo.port !== port) return;
      try {
        const parsed = parseDnsResponse(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength), id);
        finish(null, parsed);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    });
    socket.on("error", finish);
    socket.send(packet, port, target.sendAddress);
  });
}

/** Send one RFC 1035 Section 4.2.2 2-byte-framed TCP DNS query with EDNS0 DO=1 and parse the full wire response. */
export async function queryDnsTcp(options: DnsWireQueryOptions): Promise<DnsQueryResult> {
  const { host, port, name, type, rd = true, dnssecOk = true, timeoutMs = 4000 } = options;
  assertValidDnsPort(port);
  const { signal } = options;
  signal?.throwIfAborted();
  const target = await resolveDnsTarget(host);
  signal?.throwIfAborted();
  const { id, packet } = buildDnsQueryPacket({ name, type, rd, dnssecOk });
  const framed = new Uint8Array(2 + packet.length);
  new DataView(framed.buffer).setUint16(0, packet.length);
  framed.set(packet, 2);

  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: target.sendAddress, port, family: target.family });
    let settled = false;
    let received: Buffer = Buffer.alloc(0);

    const finish = (err: Error | null, result?: DnsQueryResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (err) reject(err);
      else resolve(result!);
    };

    const abort = () => finish(new Error("DNS TCP query cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      finish(new Error(`DNS TCP timeout querying ${name} ${type} at ${target.canonicalAddress}:${port}`));
    }, timeoutMs);

    socket.on("connect", () => {
      if (!settled) socket.write(framed);
    });
    socket.on("data", (chunk: Buffer) => {
      received = received.length === 0 ? Buffer.from(chunk) : Buffer.concat([received, chunk]);
      if (received.length < 2) return;
      const expectedLength = received.readUInt16BE(0);
      if (expectedLength < 12) {
        finish(new Error(`malformed DNS TCP frame length ${expectedLength} querying ${name} ${type}`));
        return;
      }
      if (received.length < 2 + expectedLength) return;
      const payload = received.subarray(2, 2 + expectedLength);
      try {
        const parsed = parseDnsResponse(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength), id);
        finish(null, parsed);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on("error", (err) => {
      finish(err);
    });
    socket.on("close", () => {
      if (!settled) {
        finish(new Error(`DNS TCP connection closed before full response querying ${name} ${type} at ${target.canonicalAddress}:${port}`));
      }
    });
  });
}

// --- Authenticated hsd JSON-RPC parent observer & regtest wallet helper ------

export interface HsdRpcConfig {
  nodeUrl: string;
  walletUrl?: string;
  apiKey?: string;
  expectedNetwork: "regtest" | "main";
  providerName?: string;
  requestTimeoutMs?: number;
}

export type HnsObservationUnavailableCode =
  | "rpc_error"
  | "network_mismatch"
  | "node_not_synced"
  | "tip_moving"
  | "invalid_response"
  | "utxo_not_live"
  | "unconfirmed_utxo"
  | "unknown_covenant"
  | "holder_missing";

export class HnsObservationUnavailableError extends Error {
  readonly code: HnsObservationUnavailableCode;
  constructor(code: HnsObservationUnavailableCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "HnsObservationUnavailableError";
    this.code = code;
  }
}

export const KNOWN_HNS_COVENANTS = Object.freeze([
  "CLAIM",
  "REVEAL",
  "REGISTER",
  "UPDATE",
  "RENEW",
  "TRANSFER",
  "FINALIZE",
  "REVOKE",
] as const);

export type KnownHnsCovenant = (typeof KNOWN_HNS_COVENANTS)[number];

const KNOWN_HNS_COVENANT_SET = new Set<string>(KNOWN_HNS_COVENANTS);

/** Exact Handshake covenant type numbers matching `hsd/lib/covenants/rules.js`. */
export const HNS_COVENANT_TYPE_BY_ACTION: Readonly<Record<KnownHnsCovenant, number>> = Object.freeze({
  CLAIM: 1,
  REVEAL: 4,
  REGISTER: 6,
  UPDATE: 7,
  RENEW: 8,
  TRANSFER: 9,
  FINALIZE: 10,
  REVOKE: 11,
});

export interface HnsNameBindingObservation {
  readonly network: "regtest" | "main";
  readonly tld: string;
  readonly chainHeight: number;
  readonly bestBlockHash: Hex;
  readonly blockTimeSeconds: number;
  readonly synced: boolean;
  readonly nameState: string;
  readonly expired: boolean;
  readonly transferHeight: number;
  readonly revokedHeight: number | null;
  readonly renewalPeriodEnd: number | null;
  readonly remainingBlocks: number | null;
  /** Present when nameState === "CLOSED" and live UTXO was verified at bestBlockHash. */
  readonly outpoint: string | null;
  readonly holderAddress: string | null;
  readonly confirmations: number | null;
  readonly covenant: KnownHnsCovenant | null;
  /** TXT records preserving per-RR boundaries (each outer item is one TXT RR's character strings). */
  readonly txtRecords: readonly (readonly string[])[];
  readonly nsTargets: readonly string[];
  readonly glue4: readonly { ns: string; address: string }[];
  readonly glue6: readonly { ns: string; address: string }[];
  readonly dsRecords: readonly DsRecord[];
}

function extractHsdAddressField(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim().toLowerCase();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const str = (raw as { string?: unknown }).string;
    if (typeof str === "string" && str.trim().length > 0) return str.trim().toLowerCase();
  }
  return null;
}

function normalizeBlockHashHex(raw: unknown): Hex {
  if (typeof raw !== "string") {
    throw new HnsObservationUnavailableError("invalid_response", "hsd block hash is not a string");
  }
  const stripped = raw.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(stripped)) {
    throw new HnsObservationUnavailableError("invalid_response", `invalid hsd block hash: ${raw}`);
  }
  return `0x${stripped}` as Hex;
}

export class HsdRpcClient {
  readonly config: HsdRpcConfig;
  constructor(config: HsdRpcConfig) {
    this.config = config;
  }

  async call<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.config.apiKey) {
      headers.authorization = `Basic ${Buffer.from(`x:${this.config.apiKey}`).toString("base64")}`;
    }
    const timeoutMs = this.config.requestTimeoutMs ?? 5_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
    } catch (error) {
      throw new HnsObservationUnavailableError(
        "rpc_error",
        `hsd RPC ${method} transport error: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`hsd RPC ${method} HTTP ${response.status}`);
    const body = (await response.json()) as { result?: T; error?: { message?: string } };
    if (body.error) throw new Error(`hsd RPC ${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
    if (!Object.hasOwn(body, "result")) {
      throw new HnsObservationUnavailableError("invalid_response", `hsd RPC ${method} omitted result`);
    }
    return body.result as T;
  }

  node<T>(method: string, params: unknown[] = []): Promise<T> {
    return this.call<T>(this.config.nodeUrl, method, params);
  }

  /** Fetch live UTXO coin metadata (including `covenant`) from hsd's REST endpoint `GET /coin/:hash/:index`.
   * Real `hsd` omits `covenant` from JSON-RPC `gettxout` (`hsd/lib/node/rpc.js:947-960`) while exposing the
   * exact live coin including `covenant`, `address`, `height`, `hash`, and `index` on `/coin/:hash/:index`. */
  async getCoin(txHash: string, index: number): Promise<{
    version?: unknown;
    height?: unknown;
    value?: unknown;
    address?: unknown;
    covenant?: { type?: unknown; action?: unknown; items?: unknown } | null;
    coinbase?: unknown;
    hash?: unknown;
    index?: unknown;
  } | null> {
    const cleanHash = txHash.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanHash) || !Number.isSafeInteger(index) || index < 0) {
      throw new HnsObservationUnavailableError("invalid_response", `invalid coin outpoint ${txHash}:${String(index)}`);
    }
    const base = this.config.nodeUrl.replace(/\/+$/, "");
    const url = `${base}/coin/${cleanHash}/${index}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.config.apiKey) {
      headers.authorization = `Basic ${Buffer.from(`x:${this.config.apiKey}`).toString("base64")}`;
    }
    const timeoutMs = this.config.requestTimeoutMs ?? 5_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, { method: "GET", headers, signal: controller.signal });
    } catch (error) {
      throw new HnsObservationUnavailableError(
        "rpc_error",
        `hsd GET /coin/${cleanHash}/${index} transport error: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new HnsObservationUnavailableError(
        "rpc_error",
        `hsd GET /coin/${cleanHash}/${index} HTTP ${response.status}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new HnsObservationUnavailableError("invalid_response", `hsd GET /coin/${cleanHash}/${index} returned non-JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HnsObservationUnavailableError("invalid_response", `hsd GET /coin/${cleanHash}/${index} did not return an object`);
    }
    return parsed as {
      version?: unknown;
      height?: unknown;
      value?: unknown;
      address?: unknown;
      covenant?: { type?: unknown; action?: unknown; items?: unknown } | null;
      coinbase?: unknown;
      hash?: unknown;
      index?: unknown;
    };
  }

  wallet<T>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.config.walletUrl) throw new Error("hsd walletUrl is not configured");
    return this.call<T>(this.config.walletUrl, method, params);
  }

  /** Tip-bracketed, fail-closed Handshake observation for V5 checkers and live proof ports.
   * Never defaults missing RPC fields to NONE/empty records, never uses `getrawtransaction`
   * to fake UTXO liveness when `gettxout` returns null, and preserves per-RR TXT boundaries. */
  async observeNameBinding(tld: string): Promise<HnsNameBindingObservation> {
    const normalized = tld.trim().toLowerCase().replace(/\.$/, "");
    if (!normalized) {
      throw new HnsObservationUnavailableError("invalid_response", "empty tld");
    }
    type ChainInfo = {
      chain?: unknown;
      blocks?: unknown;
      bestblockhash?: unknown;
      verificationprogress?: unknown;
      initialblockdownload?: unknown;
    };
    type HeaderInfo = { hash?: unknown; height?: unknown; time?: unknown };
    type NameInfo = {
      info?: {
        state?: unknown;
        expired?: unknown;
        transfer?: unknown;
        revoked?: unknown;
        owner?: { hash?: unknown; index?: unknown } | null;
        stats?: { renewalPeriodEnd?: unknown } | null;
      } | null;
    } | null;
    type ResourceInfo = {
      records?: Array<{
        type?: unknown;
        ns?: unknown;
        address?: unknown;
        txt?: unknown;
        keyTag?: unknown;
        algorithm?: unknown;
        digestType?: unknown;
        digest?: unknown;
      }>;
    } | null;
    type TxOutInfo = {
      bestblock?: unknown;
      confirmations?: unknown;
      address?: unknown;
      scriptPubKey?: { address?: unknown; addresses?: unknown[] };
      covenant?: { action?: unknown; type?: unknown } | null;
    } | null;

    let lastTransientError: HnsObservationUnavailableError | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let before: ChainInfo;
      let hdr: HeaderInfo;
      let nInfo: NameInfo;
      let res: ResourceInfo;
      let utxo: TxOutInfo = null;
      let after: ChainInfo;
      try {
        before = await this.node<ChainInfo>("getblockchaininfo");
      } catch (error) {
        if (error instanceof HnsObservationUnavailableError) throw error;
        throw new HnsObservationUnavailableError("rpc_error", error instanceof Error ? error.message : String(error));
      }
      if (!before || typeof before !== "object" || Array.isArray(before)) {
        throw new HnsObservationUnavailableError("invalid_response", "getblockchaininfo did not return an object");
      }
      if (before.chain !== this.config.expectedNetwork) {
        throw new HnsObservationUnavailableError(
          "network_mismatch",
          `hsd network mismatch: expected ${this.config.expectedNetwork}, got ${String(before.chain)}`,
        );
      }
      if (typeof before.blocks !== "number" || !Number.isSafeInteger(before.blocks) || before.blocks < 0) {
        throw new HnsObservationUnavailableError("invalid_response", "invalid hsd chain height");
      }
      const bestHashHex = normalizeBlockHashHex(before.bestblockhash);
      const bestHashRaw = String(before.bestblockhash).trim().toLowerCase();
      const verificationProgress =
        typeof before.verificationprogress === "number" ? before.verificationprogress : undefined;
      const synced =
        before.initialblockdownload === true
          ? false
          : verificationProgress !== undefined
            ? verificationProgress >= 0.9999 || (before.chain === "regtest" && before.blocks > 0)
            : before.chain === "regtest" && before.blocks > 0;
      if (!synced) {
        throw new HnsObservationUnavailableError("node_not_synced", `hsd node for ${normalized} is not synced`);
      }

      try {
        hdr = await this.node<HeaderInfo>("getblockheader", [bestHashRaw, true]);
        nInfo = await this.node<NameInfo>("getnameinfo", [normalized, false]);
      } catch (error) {
        if (error instanceof HnsObservationUnavailableError) throw error;
        throw new HnsObservationUnavailableError("rpc_error", error instanceof Error ? error.message : String(error));
      }
      if (!hdr || typeof hdr !== "object" || Array.isArray(hdr)) {
        throw new HnsObservationUnavailableError("invalid_response", "getblockheader did not return an object");
      }
      if (
        typeof hdr.height !== "number" ||
        !Number.isSafeInteger(hdr.height) ||
        typeof hdr.time !== "number" ||
        !Number.isSafeInteger(hdr.time) ||
        hdr.time <= 0
      ) {
        throw new HnsObservationUnavailableError("invalid_response", "getblockheader missing height or time");
      }
      const hdrHashHex = normalizeBlockHashHex(hdr.hash);
      if (hdrHashHex !== bestHashHex || hdr.height !== before.blocks) {
        lastTransientError = new HnsObservationUnavailableError("tip_moving", "getblockheader did not match chain tip");
        continue;
      }
      if (!nInfo || typeof nInfo !== "object" || Array.isArray(nInfo)) {
        throw new HnsObservationUnavailableError("invalid_response", "getnameinfo did not return an object");
      }

      const info = nInfo.info;
      const nameState =
        info && typeof info === "object" && typeof info.state === "string" && info.state.trim().length > 0
          ? info.state.trim().toUpperCase()
          : info === null
            ? "OPENING"
            : null;
      if (!nameState) {
        throw new HnsObservationUnavailableError("invalid_response", "getnameinfo missing info.state");
      }

      let outpoint: string | null = null;
      let holderAddress: string | null = null;
      let confirmations: number | null = null;
      let covenant: KnownHnsCovenant | null = null;
      let transferHeight = 0;
      try {
        res = await this.node<ResourceInfo>("getnameresource", [normalized, false]);
      } catch (error) {
        if (error instanceof HnsObservationUnavailableError) throw error;
        throw new HnsObservationUnavailableError("rpc_error", error instanceof Error ? error.message : String(error));
      }

      if (nameState === "CLOSED") {
        if (
          typeof info?.transfer !== "number" ||
          !Number.isSafeInteger(info.transfer) ||
          info.transfer < 0
        ) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `CLOSED name ${normalized} missing valid transfer height`,
          );
        }
        transferHeight = info.transfer;
        const owner = info?.owner;
        if (
          !owner ||
          typeof owner.hash !== "string" ||
          !/^[0-9a-fA-F]{64}$/.test(owner.hash.trim()) ||
          typeof owner.index !== "number" ||
          !Number.isSafeInteger(owner.index) ||
          owner.index < 0
        ) {
          throw new HnsObservationUnavailableError("invalid_response", `CLOSED name ${normalized} missing valid owner outpoint`);
        }
        const ownerHash = owner.hash.trim().toLowerCase();
        const ownerIndex = owner.index;
        try {
          utxo = await this.node<TxOutInfo>("gettxout", [ownerHash, ownerIndex, false]);
        } catch (error) {
          if (error instanceof HnsObservationUnavailableError) throw error;
          throw new HnsObservationUnavailableError("rpc_error", error instanceof Error ? error.message : String(error));
        }
        if (!utxo || typeof utxo !== "object") {
          // Never fall back to getrawtransaction to fake liveness when the UTXO is absent/spent.
          lastTransientError = new HnsObservationUnavailableError(
            "utxo_not_live",
            `gettxout returned null for CLOSED name ${normalized} outpoint ${ownerHash}:${ownerIndex}`,
          );
          continue;
        }
        if (typeof utxo.bestblock !== "string" || utxo.bestblock.trim().length === 0) {
          throw new HnsObservationUnavailableError("invalid_response", `gettxout missing bestblock for ${normalized}`);
        }
        if (normalizeBlockHashHex(utxo.bestblock) !== bestHashHex) {
          lastTransientError = new HnsObservationUnavailableError("tip_moving", "gettxout bestblock differed from chain tip");
          continue;
        }
        if (
          typeof utxo.confirmations !== "number" ||
          !Number.isSafeInteger(utxo.confirmations) ||
          utxo.confirmations < 1
        ) {
          throw new HnsObservationUnavailableError(
            "unconfirmed_utxo",
            `UTXO for ${normalized} has ${String(utxo.confirmations)} confirmations`,
          );
        }
        const addr =
          extractHsdAddressField(utxo.address) ??
          extractHsdAddressField(utxo.scriptPubKey?.address) ??
          extractHsdAddressField(utxo.scriptPubKey?.addresses?.[0]);
        if (!addr) {
          throw new HnsObservationUnavailableError("holder_missing", `live UTXO for ${normalized} has no holder address`);
        }

        // Read the exact live coin from REST `GET /coin/:hash/:index` within the same tip bracket
        // (real hsd omits `covenant` from JSON-RPC `gettxout`), and verify identity, holder, height,
        // covenant type/action, and transfer height agree.
        const coin = await this.getCoin(ownerHash, ownerIndex);
        if (!coin) {
          lastTransientError = new HnsObservationUnavailableError(
            "utxo_not_live",
            `GET /coin/${ownerHash}/${ownerIndex} returned 404 for CLOSED name ${normalized}`,
          );
          continue;
        }
        if (typeof coin.hash !== "string" || coin.hash.trim().toLowerCase() !== ownerHash) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `coin hash missing or mismatch for ${normalized}: expected ${ownerHash}, got ${String(coin.hash)}`,
          );
        }
        if (typeof coin.index !== "number" || !Number.isSafeInteger(coin.index) || coin.index !== ownerIndex) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `coin index missing or mismatch for ${normalized}: expected ${ownerIndex}, got ${String(coin.index)}`,
          );
        }
        const coinAddr = extractHsdAddressField(coin.address);
        if (!coinAddr || coinAddr !== addr) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `coin holder address mismatch for ${normalized}: gettxout=${addr}, /coin=${String(coinAddr)}`,
          );
        }
        if (typeof coin.height !== "number" || !Number.isSafeInteger(coin.height) || coin.height < 0) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `coin missing valid confirmation height for ${normalized}`,
          );
        }
        const expectedCoinConfirmations = before.blocks - coin.height + 1;
        if (expectedCoinConfirmations !== utxo.confirmations) {
          lastTransientError = new HnsObservationUnavailableError(
            "tip_moving",
            `coin height ${coin.height} at tip ${before.blocks} (${expectedCoinConfirmations} conf) disagreed with gettxout confirmations (${utxo.confirmations})`,
          );
          continue;
        }
        const rawCovenant =
          coin.covenant && typeof coin.covenant === "object" && typeof coin.covenant.action === "string"
            ? coin.covenant.action.trim().toUpperCase()
            : "";
        if (!KNOWN_HNS_COVENANT_SET.has(rawCovenant)) {
          throw new HnsObservationUnavailableError(
            "unknown_covenant",
            `unknown or missing HNS covenant action '${rawCovenant}' for ${normalized}`,
          );
        }
        const knownCov = rawCovenant as KnownHnsCovenant;
        const expectedCovType = HNS_COVENANT_TYPE_BY_ACTION[knownCov];
        if (
          !coin.covenant ||
          typeof coin.covenant.type !== "number" ||
          !Number.isSafeInteger(coin.covenant.type) ||
          coin.covenant.type !== expectedCovType
        ) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `coin covenant type mismatch for ${normalized}: action=${knownCov} expected type=${expectedCovType}, got ${String(coin.covenant?.type)}`,
          );
        }
        // In Handshake consensus (`hsd/lib/blockchain/chain.js`), TRANSFER sets owner and transfer height together;
        // every non-TRANSFER CLOSED covenant (CLAIM/REVEAL/REGISTER/UPDATE/RENEW/FINALIZE/REVOKE) has transfer === 0.
        if (knownCov === "TRANSFER") {
          if (transferHeight <= 0 || transferHeight !== coin.height) {
            throw new HnsObservationUnavailableError(
              "invalid_response",
              `inconsistent TRANSFER observation for ${normalized}: transferHeight=${transferHeight}, coin.height=${coin.height}`,
            );
          }
        } else if (transferHeight > 0) {
          throw new HnsObservationUnavailableError(
            "invalid_response",
            `inconsistent transfer height for ${normalized}: covenant=${knownCov} but info.transfer=${transferHeight}`,
          );
        }
        outpoint = `${ownerHash}:${ownerIndex}`;
        holderAddress = addr;
        confirmations = utxo.confirmations;
        covenant = knownCov;
      }

      try {
        after = await this.node<ChainInfo>("getblockchaininfo");
      } catch (error) {
        if (error instanceof HnsObservationUnavailableError) throw error;
        throw new HnsObservationUnavailableError("rpc_error", error instanceof Error ? error.message : String(error));
      }
      if (
        !after ||
        typeof after !== "object" ||
        after.chain !== before.chain ||
        after.blocks !== before.blocks ||
        normalizeBlockHashHex(after.bestblockhash) !== bestHashHex
      ) {
        lastTransientError = new HnsObservationUnavailableError(
          "tip_moving",
          `hsd tip changed during binding observation for ${normalized}`,
        );
        continue;
      }

      if (res !== null && (typeof res !== "object" || Array.isArray(res) || (res.records !== undefined && !Array.isArray(res.records)))) {
        throw new HnsObservationUnavailableError("invalid_response", "getnameresource returned malformed payload");
      }
      const rawRecords = res && typeof res === "object" && Array.isArray(res.records) ? res.records : [];
      const txtRecords: string[][] = [];
      const nsTargets: string[] = [];
      const glue4: Array<{ ns: string; address: string }> = [];
      const glue6: Array<{ ns: string; address: string }> = [];
      const dsRecords: DsRecord[] = [];
      for (const rec of rawRecords) {
        if (!rec || typeof rec !== "object" || Array.isArray(rec) || typeof rec.type !== "string" || rec.type.trim().length === 0) {
          throw new HnsObservationUnavailableError("invalid_response", "getnameresource contained malformed record entry");
        }
        const type = rec.type.trim().toUpperCase();
        if (type === "TXT") {
          if (!Array.isArray(rec.txt) || rec.txt.some((item) => typeof item !== "string")) {
            throw new HnsObservationUnavailableError("invalid_response", "getnameresource contained malformed TXT record");
          }
          txtRecords.push(rec.txt);
        } else if (type === "NS") {
          if (typeof rec.ns !== "string" || rec.ns.trim().length === 0) {
            throw new HnsObservationUnavailableError("invalid_response", "getnameresource contained malformed NS record");
          }
          nsTargets.push(rec.ns);
        } else if (type === "GLUE4") {
          if (typeof rec.ns !== "string" || typeof rec.address !== "string") {
            throw new HnsObservationUnavailableError("invalid_response", "getnameresource contained malformed GLUE4 record");
          }
          glue4.push({ ns: rec.ns, address: rec.address });
        } else if (type === "GLUE6") {
          if (typeof rec.ns !== "string" || typeof rec.address !== "string") {
            throw new HnsObservationUnavailableError("invalid_response", "getnameresource contained malformed GLUE6 record");
          }
          glue6.push({ ns: rec.ns, address: rec.address });
        } else if (type === "DS") {
          if (
            typeof rec.keyTag !== "number" ||
            !Number.isSafeInteger(rec.keyTag) ||
            typeof rec.algorithm !== "number" ||
            !Number.isSafeInteger(rec.algorithm) ||
            typeof rec.digestType !== "number" ||
            !Number.isSafeInteger(rec.digestType) ||
            typeof rec.digest !== "string"
          ) {
            throw new HnsObservationUnavailableError("invalid_response", "getnameresource contained malformed DS record");
          }
          dsRecords.push({
            keyTag: rec.keyTag,
            algorithm: rec.algorithm,
            digestType: rec.digestType,
            digest: rec.digest.toLowerCase(),
          });
        }
      }

      if (nameState !== "CLOSED") {
        transferHeight =
          typeof info?.transfer === "number" && Number.isSafeInteger(info.transfer) && info.transfer >= 0
            ? info.transfer
            : 0;
      }
      const revokedHeight =
        typeof info?.revoked === "number" && Number.isSafeInteger(info.revoked) && info.revoked > 0
          ? info.revoked
          : null;
      const renewalPeriodEnd =
        typeof info?.stats?.renewalPeriodEnd === "number" && Number.isSafeInteger(info.stats.renewalPeriodEnd)
          ? info.stats.renewalPeriodEnd
          : null;
      const remainingBlocks = renewalPeriodEnd !== null ? renewalPeriodEnd - before.blocks : null;
      const expired =
        Boolean(info?.expired) || (remainingBlocks !== null && remainingBlocks <= 0);

      return {
        network: before.chain as "regtest" | "main",
        tld: normalized,
        chainHeight: before.blocks,
        bestBlockHash: bestHashHex,
        blockTimeSeconds: hdr.time,
        synced: true,
        nameState,
        expired,
        transferHeight,
        revokedHeight,
        renewalPeriodEnd,
        remainingBlocks,
        outpoint,
        holderAddress,
        confirmations,
        covenant,
        txtRecords,
        nsTargets,
        glue4,
        glue6,
        dsRecords,
      };
    }
    throw (
      lastTransientError ??
      new HnsObservationUnavailableError("tip_moving", `hsd tip unstable during binding observation for ${normalized}`)
    );
  }

  async observeParent(tld: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<ParentChainObservation> {
    const normalized = tld.toLowerCase().replace(/\.$/, "");
    type ChainInfo = {
      chain: string;
      blocks: number;
      bestblockhash: string;
      verificationprogress?: number;
      initialblockdownload?: boolean;
    };
    type HeaderInfo = { hash: string; height: number; time: number };
    type NameInfo = { info?: { state?: string; stats?: { renewalPeriodEnd?: number } } | null } | null;
    type ResourceInfo = {
      records?: Array<{
        type?: string;
        ns?: string;
        address?: string;
        txt?: string[];
        keyTag?: number;
        algorithm?: number;
        digestType?: number;
        digest?: string;
      }>;
    } | null;

    let chainInfo: ChainInfo | undefined;
    let header: HeaderInfo | undefined;
    let nameInfo: NameInfo = null;
    let resource: ResourceInfo = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.node<ChainInfo>("getblockchaininfo");
      if (before.chain !== this.config.expectedNetwork) {
        throw new Error(`hsd network mismatch: expected ${this.config.expectedNetwork}, got ${before.chain}`);
      }
      const hdr = await this.node<HeaderInfo>("getblockheader", [before.bestblockhash, true]);
      const nInfo = await this.node<NameInfo>("getnameinfo", [normalized, false]);
      const res = await this.node<ResourceInfo>("getnameresource", [normalized, false]);
      const after = await this.node<ChainInfo>("getblockchaininfo");
      if (
        after.chain === before.chain &&
        after.blocks === before.blocks &&
        after.bestblockhash === before.bestblockhash &&
        hdr.hash === before.bestblockhash &&
        hdr.height === before.blocks
      ) {
        chainInfo = before;
        header = hdr;
        nameInfo = nInfo;
        resource = res;
        break;
      }
    }
    if (!chainInfo || !header) {
      throw new Error(`hsd tip changed during parent observation snapshot for ${normalized}`);
    }
    const verificationProgress =
      typeof chainInfo.verificationprogress === "number" ? chainInfo.verificationprogress : undefined;
    const synced =
      chainInfo.initialblockdownload === true
        ? false
        : verificationProgress !== undefined
          ? verificationProgress >= 0.9999 || (chainInfo.chain === "regtest" && chainInfo.blocks > 0)
          : chainInfo.chain === "regtest" && chainInfo.blocks > 0;

    const state = nameInfo?.info?.state ?? "NONE";
    const renewalPeriodEnd =
      typeof nameInfo?.info?.stats?.renewalPeriodEnd === "number" ? nameInfo.info.stats.renewalPeriodEnd : null;
    const records = resource?.records ?? [];
    const nsTargets: string[] = [];
    const glue4: Array<{ ns: string; address: string }> = [];
    const glue6: Array<{ ns: string; address: string }> = [];
    const synth4: string[] = [];
    const synth6: string[] = [];
    const txtValues: string[] = [];
    const dsRecords: DsRecord[] = [];
    const unparsedRecordTypes: string[] = [];
    for (const rec of records) {
      if (rec.type === "NS" && rec.ns) nsTargets.push(rec.ns);
      else if (rec.type === "GLUE4" && rec.ns && rec.address) glue4.push({ ns: rec.ns, address: rec.address });
      else if (rec.type === "GLUE6" && rec.ns && rec.address) glue6.push({ ns: rec.ns, address: rec.address });
      else if (rec.type === "SYNTH4" && rec.address) synth4.push(rec.address);
      else if (rec.type === "SYNTH6" && rec.address) synth6.push(rec.address);
      else if (rec.type === "TXT" && Array.isArray(rec.txt)) txtValues.push(...rec.txt);
      else if (
        rec.type === "DS" &&
        typeof rec.keyTag === "number" &&
        typeof rec.algorithm === "number" &&
        typeof rec.digestType === "number" &&
        typeof rec.digest === "string"
      ) {
        dsRecords.push({
          keyTag: rec.keyTag,
          algorithm: rec.algorithm,
          digestType: rec.digestType,
          digest: rec.digest.toLowerCase(),
        });
      } else {
        unparsedRecordTypes.push(rec.type ?? "UNKNOWN");
      }
    }
    const treeCommitIntervalBlocks = chainInfo.chain === "main" ? 36 : 5;
    const committedTreeHeight =
      Math.floor(chainInfo.blocks / treeCommitIntervalBlocks) * treeCommitIntervalBlocks;
    return {
      provider: this.config.providerName ?? `hsd_json_rpc:${this.config.nodeUrl}`,
      network: chainInfo.chain,
      tld: normalized,
      chainHeight: chainInfo.blocks,
      bestBlockHash: chainInfo.bestblockhash,
      blockTimeSeconds: header.time,
      observedAtSeconds: nowSeconds,
      ...(verificationProgress !== undefined ? { verificationProgress } : {}),
      synced,
      rootExists: state === "CLOSED",
      nameState: state,
      renewalPeriodEnd,
      remainingBlocks: renewalPeriodEnd !== null ? renewalPeriodEnd - chainInfo.blocks : null,
      nsTargets,
      glue4,
      glue6,
      synth4,
      synth6,
      txtValues,
      dsRecords,
      unparsedRecordTypes,
      committedTreeHeight,
      treeCommitIntervalBlocks,
    };
  }
}
