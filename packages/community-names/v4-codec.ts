// Independently owned V5 identity, DNS record codecs, and error types.
// Provenance: adapted from pirate-social-club/pirate-registry feat/shared-names-v5-20261228
// (contract src/ approved at 0fda099b731dda51c98dba9dbf46e4e52a7b737c, finalized PR #5 at
// 617c63a12b7d20cb345aae0497c8a9a101868547, tree 8834420c5cc3d516e769457cac94847bb1f33c59,
// packages/resolver/src/{shared-keys-v5,encoding,delegation}.ts and packages/sdk/src/shared-names-v5.ts);
// no workspace link back to pirate-registry.
import {
  bytesToHex,
  encodeAbiParameters,
  getAddress,
  hexToBytes,
  keccak256,
  stringToBytes,
  stringToHex,
  type Address,
  type Hex,
} from "viem";

export class V4RegistryError extends Error {
  readonly code: string;
  readonly detail?: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(`${code}: ${message}`);
    this.name = "V4RegistryError";
    this.code = code;
    this.detail = detail;
  }
}

export function requireV4(condition: unknown, code: string, message = code): asserts condition {
  if (!condition) throw new V4RegistryError(code, message);
}

export const SHARED_IDENTITY_DOMAINS = Object.freeze({
  namespace: keccak256(stringToHex("pirate.namespace/1")),
  name: keccak256(stringToHex("pirate.name/1")),
  token: keccak256(stringToHex("pirate.name-token/1")),
});

export const MAX_AUTHORITY_LIFETIME_V5 = 30n * 86400n;
export const MAX_ATTESTATION_SUBMIT_WINDOW_V5 = 86400n;

export const AttestationActionV5 = Object.freeze({
  None: 0,
  Open: 1,
  Refresh: 2,
  Rebind: 3,
  Pause: 4,
} as const);

export type AttestationActionCodeV5 = (typeof AttestationActionV5)[keyof typeof AttestationActionV5];

export const NameStatusV5 = Object.freeze({
  Unknown: 0,
  Active: 1,
  Grace: 2,
  Released: 3,
  Superseded: 4,
  Exported: 5,
} as const);

export type NameStatusCodeV5 = (typeof NameStatusV5)[keyof typeof NameStatusV5];

const MAX_PUNYCODE = 0x7fffffff;

// Exact 18-page emoji bitmap table mirrored from SharedNameRegistryV5 (NameLabel.sol).
const EMOJI_PAGES = new Map<number, bigint>([
  [0x0, 0x0000000000000000000042000000000000000000000000000000000000000000n],
  [0x21, 0x00000000000000000000060003f0000000000000000000000000000000000000n],
  [0x23, 0x070ffe000000800000000000000000000000000000000000000001000c000000n],
  [0x25, 0x780000000000000100400c000000000000000000000000000000000000000000n],
  [0x26, 0x27bf0600001ac13060030c831afc0000c8000169800fff050700c44d2132401fn],
  [0x27, 0x00000000000000008001000200e000000000001800b85090001801022054bf24n],
  [0x29, 0x0000000000000000000000000000000000000000000000000030000000000000n],
  [0x2b, 0x00000000000000000000000000000000000000000021000000000000180000e0n],
  [0x30, 0x0000000000000000000000000000000000000000000000002001000000000000n],
  [0x1f0, 0x0000000000008000000000000000000000000000000000000000000000000010n],
  [0x1f1, 0x00000000000000000000000007fe4000c0030000000000000000000000000000n],
  [0x1f3, 0x07b9ffffffffffffffffffffcecffffffffffffffffffffffffffff3ffffffffn],
  [0x1f4, 0xbfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn],
  [0x1f5, 0xfc08810a700e001c1006013000613c8007f980ffffff7e003fffffffffffffffn],
  [0x1f6, 0xfff9fa3fffe7f83fffffffffffffffff000000000000ffffffffffffffffffffn],
  [0x1f7, 0xffffffff00000000000000000000000000000000000000000000000000000000n],
  [0x1f9, 0xffffffffffffffffffffffffffffffffffffffffffffffbff7fffffffffff000n],
  [0x1fa, 0xffffffffffffffffffffffffffffffffffffc000ff0000000000000000000000n],
]);

const isToneCp = (c: number) => c >= 0x1f3fb && c <= 0x1f3ff;
const isFlagCp = (c: number) => c >= 0x1f1e6 && c <= 0x1f1ff;
const isEmojiSignCp = (c: number) => (((EMOJI_PAGES.get(c >> 8) ?? 0n) >> BigInt(c & 0xff)) & 1n) === 1n;

function decodePunycodeLabel(label: string): number[] | null {
  const len = label.length;
  const out: number[] = [];
  let d = len;
  while (d > 4 && label.charCodeAt(d - 1) !== 45) --d;
  let p = 4;
  if (d > 4) {
    for (let j = 4; j < d - 1; ++j) out.push(label.charCodeAt(j));
    p = out.length === 0 ? 4 : d;
  }
  let cur = 128;
  let at = 0;
  let bias = 72;
  let first = true;
  while (p < len) {
    const old = at;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (p >= len) return null;
      const c = label.charCodeAt(p++);
      const v = c >= 97 && c <= 122 ? c - 97 : c >= 48 && c <= 57 ? c - 22 : 99;
      if (v >= 36) return null;
      at += v * w;
      if (at > MAX_PUNYCODE) return null;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (v < t) break;
      w *= 36 - t;
      if (w > MAX_PUNYCODE) return null;
    }
    const n1 = out.length + 1;
    let delta = first ? Math.floor((at - old) / 700) : Math.floor((at - old) / 2);
    first = false;
    delta += Math.floor(delta / n1);
    let kk = 0;
    while (delta > 455) {
      delta = Math.floor(delta / 35);
      kk += 36;
    }
    bias = kk + Math.floor((36 * delta) / (delta + 38));
    cur += Math.floor(at / n1);
    at %= n1;
    if (cur > 0x10ffff || (cur >= 0xd800 && cur <= 0xdfff)) return null;
    out.splice(at++, 0, cur);
  }
  return out;
}

function countEmojiCodePoints(cp: number[]): number {
  const n = cp.length;
  if (n === 0 || cp[0] === 45 || cp[n - 1] === 45 || (n > 3 && cp[2] === 45 && cp[3] === 45)) return 0;
  let count = 0;
  let emoji = false;
  for (let i = 0; i < n; ++i) {
    const c = cp[i]!;
    ++count;
    if (c < 0x80) {
      if (c >= 48 && c <= 57 && i + 1 < n && cp[i + 1] === 0x20e3) {
        ++i;
        emoji = true;
      }
      continue;
    }
    emoji = true;
    if (isFlagCp(c)) {
      if (i + 1 >= n || !isFlagCp(cp[i + 1]!)) return 0;
      ++i;
      continue;
    }
    if (!isEmojiSignCp(c)) return 0;
    if (i + 1 < n && isToneCp(cp[i + 1]!)) ++i;
  }
  return emoji ? count : 0;
}

/** Exact mirror of `SharedNameRegistryV5.visibleLength(label)`: returns visible length, or 0 if refused. */
export function visibleLengthV5(label: string): number {
  if (typeof label !== "string" || label.length < 1 || label.length > 63) return 0;
  if (/[^a-z0-9-]/.test(label) || label.startsWith("-") || label.endsWith("-")) return 0;
  if (label.length < 4 || label[2] !== "-" || label[3] !== "-") return label.length;
  if (!label.startsWith("xn--") || label.length === 4) return 0;
  const cp = decodePunycodeLabel(label);
  return cp ? countEmojiCodePoints(cp) : 0;
}

export function isCanonicalSharedLabel(
  label: string,
  minLength = 1,
  options?: { allowEmojiPunycode?: boolean },
): boolean {
  const vis = visibleLengthV5(label);
  if (vis < minLength) return false;
  if (options?.allowEmojiPunycode === false && label.startsWith("xn--")) return false;
  return true;
}

export function isCanonicalTldLabel(tld: string): boolean {
  if (typeof tld !== "string" || tld.length < 1 || tld.length > 63) return false;
  if (/[^a-z0-9-]/.test(tld)) return false;
  if (tld.startsWith("-") || tld.endsWith("-")) return false;
  if (tld.length >= 4 && tld[2] === "-" && tld[3] === "-") {
    return tld.startsWith("xn--") && tld.length > 4;
  }
  return true;
}

export function requireCanonicalTldLabel(tld: string): string {
  requireV4(
    isCanonicalTldLabel(tld),
    "label_invalid",
    "expected canonical lowercase ASCII or xn-- punycode TLD label (1-63 chars)",
  );
  return tld;
}

export function requireCanonicalSharedLabel(label: string, minLength = 1): string {
  requireV4(
    isCanonicalSharedLabel(label, minLength),
    "label_invalid",
    `expected canonical V5 label (${minLength}-63 visible chars, plain ASCII LDH or xn-- emoji)`,
  );
  return label;
}

export function requireNonzeroBytes32(value: unknown, code = "identity_invalid"): asserts value is Hex {
  requireV4(
    typeof value === "string" &&
      value.length === 66 &&
      /^0x[0-9a-f]{64}$/.test(value) &&
      value !== `0x${"0".repeat(64)}`,
    code,
    "expected canonical nonzero bytes32",
  );
}

export function requireNonzeroAddress(value: unknown, code = "invalid_address"): Address {
  requireV4(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value), code, "expected 20-byte address");
  let canonical: Address;
  try {
    canonical = getAddress(value);
  } catch {
    throw new V4RegistryError(code, "invalid EIP-55 address checksum");
  }
  requireV4(
    value === value.toLowerCase() || value === canonical,
    code,
    "wrong address checksum",
  );
  requireV4(canonical !== "0x0000000000000000000000000000000000000000", code, "zero address forbidden");
  return canonical;
}

export function requireUint64(value: bigint, positive = false, code = "invalid_uint64"): void {
  requireV4(
    typeof value === "bigint" && value >= (positive ? 1n : 0n) && value <= 0xffffffffffffffffn,
    code,
    "expected uint64",
  );
}

export function sharedNamespaceIdFor(tld: string): Hex {
  requireCanonicalTldLabel(tld);
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }],
      [SHARED_IDENTITY_DOMAINS.namespace, keccak256(stringToHex(tld))],
    ),
  );
}

export function sharedNameKeyFor(namespaceId: Hex, label: string): Hex {
  requireNonzeroBytes32(namespaceId);
  requireCanonicalSharedLabel(label);
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
      [SHARED_IDENTITY_DOMAINS.name, namespaceId, keccak256(stringToHex(label))],
    ),
  );
}

export function sharedTokenIdFor(nameKey: Hex, generation: bigint): bigint {
  requireNonzeroBytes32(nameKey);
  requireUint64(generation, true);
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }],
        [SHARED_IDENTITY_DOMAINS.token, nameKey, generation],
      ),
    ),
  );
}

/** Launch default annual renewal rate (~$0.10/year) in a dollar-denominated token's native units. */
export function launchDefaultAnnualRenewalPrice(tokenDecimals: number): bigint {
  requireV4(
    Number.isInteger(tokenDecimals) && tokenDecimals >= 1 && tokenDecimals <= 18,
    "v4_token_decimals",
    "expected token decimals between 1 and 18",
  );
  return 10n ** BigInt(tokenDecimals - 1);
}

// --- Record keys and DNS RRset wire codecs -----------------------------------

export const dnsKey = (relativeName: string, rrtype: number): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "string" }, { type: "uint16" }],
      ["dns", relativeName, rrtype],
    ),
  );

export const addrKey = (coinType: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }], ["addr", coinType]));

export const textKey = (key: string): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }, { type: "string" }], ["text", key]));

export const contenthashKey = (): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }], ["contenthash"]));

export const RRTYPE = { A: 1, CNAME: 5, TXT: 16, AAAA: 28, TLSA: 52 } as const;
export type DnsType = keyof typeof RRTYPE;
export const DNS_TYPES = Object.keys(RRTYPE) as DnsType[];

/** Canonical relative owner name in SharedNameRegistryV4 for a DNS RR type.
 * HTTPS port-443 TLSA records live under `_443._tcp` relative to the SLD (or sub-label). */
export function dnsRecordRelativeName(type: DnsType, relative = ""): string {
  if (type !== "TLSA") return relative;
  return relative.length > 0 ? `_443._tcp.${relative}` : "_443._tcp";
}

export interface RRset {
  ttl: number;
  rdatas: Uint8Array[];
}

export function encodeRRset(set: RRset): Hex {
  requireV4(set.rdatas.length > 0, "record_malformed", "RRset needs at least one RDATA");
  const total = 4 + set.rdatas.reduce((sum, r) => sum + 2 + r.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, set.ttl);
  let offset = 4;
  for (const rdata of set.rdatas) {
    requireV4(rdata.length <= 0xffff, "record_malformed", "RDATA exceeds uint16 length");
    view.setUint16(offset, rdata.length);
    out.set(rdata, offset + 2);
    offset += 2 + rdata.length;
  }
  return bytesToHex(out);
}

export function decodeRRset(value: Hex): RRset {
  const bytes = hexToBytes(value);
  requireV4(bytes.length >= 6, "record_malformed", "RRset shorter than ttl plus one RDATA header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ttl = view.getUint32(0);
  const rdatas: Uint8Array[] = [];
  let offset = 4;
  while (offset < bytes.length) {
    requireV4(offset + 2 <= bytes.length, "record_malformed", "truncated RDATA length");
    const length = view.getUint16(offset);
    requireV4(offset + 2 + length <= bytes.length, "record_malformed", "truncated RDATA");
    rdatas.push(bytes.slice(offset + 2, offset + 2 + length));
    offset += 2 + length;
  }
  return { ttl, rdatas };
}

export function encodeA(address: string): Uint8Array {
  const parts = address.split(".");
  requireV4(
    parts.length === 4 && parts.every((p) => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255),
    "record_malformed",
    `invalid IPv4 address: ${address}`,
  );
  return Uint8Array.from(parts.map(Number));
}

export function decodeA(rdata: Uint8Array): string {
  requireV4(rdata.length === 4, "record_malformed", "A RDATA must be 4 bytes");
  return Array.from(rdata).join(".");
}

export function encodeAAAA(address: string): Uint8Array {
  const halves = address.split("::");
  requireV4(halves.length <= 2, "record_malformed", `invalid IPv6 address: ${address}`);
  const parse = (s: string) => (s === "" ? [] : s.split(":"));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  requireV4(!((halves.length === 1 && missing !== 0) || missing < 0), "record_malformed", `invalid IPv6 address: ${address}`);
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const out = new Uint8Array(16);
  groups.forEach((g, i) => {
    requireV4(/^[0-9a-fA-F]{1,4}$/.test(g), "record_malformed", `invalid IPv6 address: ${address}`);
    const value = Number.parseInt(g, 16);
    out[i * 2] = value >> 8;
    out[i * 2 + 1] = value & 0xff;
  });
  return out;
}

export function decodeAAAA(rdata: Uint8Array): string {
  requireV4(rdata.length === 16, "record_malformed", "AAAA RDATA must be 16 bytes");
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((rdata[i]! << 8) | rdata[i + 1]!);
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLength && j - i > 1) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
}

export function encodeTXT(strings: string[]): Uint8Array {
  const chunks = strings.map((s) => {
    const bytes = stringToBytes(s);
    requireV4(bytes.length <= 255, "record_malformed", "TXT character-string longer than 255 bytes");
    return Uint8Array.from([bytes.length, ...bytes]);
  });
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function decodeTXT(rdata: Uint8Array): string[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const out: string[] = [];
  let offset = 0;
  requireV4(rdata.length > 0, "record_malformed", "empty TXT RDATA");
  while (offset < rdata.length) {
    const length = rdata[offset]!;
    requireV4(offset + 1 + length <= rdata.length, "record_malformed", "truncated TXT string");
    try {
      out.push(decoder.decode(rdata.slice(offset + 1, offset + 1 + length)));
    } catch {
      throw new V4RegistryError("record_malformed", "TXT string is not valid UTF-8");
    }
    offset += 1 + length;
  }
  return out;
}

export function encodeName(name: string): Uint8Array {
  const labels = name.replace(/\.$/, "").split(".").filter((l) => l.length > 0);
  const parts: number[] = [];
  for (const label of labels) {
    const bytes = stringToBytes(label);
    requireV4(bytes.length <= 63, "record_malformed", "DNS label longer than 63 bytes");
    parts.push(bytes.length, ...bytes);
  }
  parts.push(0);
  requireV4(parts.length <= 255, "record_malformed", "DNS name longer than 255 bytes");
  return Uint8Array.from(parts);
}

export function decodeName(rdata: Uint8Array): string {
  const labels: string[] = [];
  let offset = 0;
  while (true) {
    requireV4(offset < rdata.length, "record_malformed", "unterminated DNS name");
    const length = rdata[offset]!;
    if (length === 0) {
      requireV4(offset + 1 === rdata.length, "record_malformed", "trailing bytes after DNS name");
      break;
    }
    requireV4(length <= 63, "record_malformed", "compressed or oversized label in DNS name");
    requireV4(offset + 1 + length <= rdata.length, "record_malformed", "truncated DNS label");
    labels.push(new TextDecoder().decode(rdata.slice(offset + 1, offset + 1 + length)));
    offset += 1 + length;
  }
  return `${labels.join(".")}.`;
}

export function encodeTLSA(value: string): Uint8Array {
  const parts = value.trim().split(/\s+/);
  requireV4(parts.length >= 4, "record_malformed", `invalid TLSA record: ${value}`);
  const parseByte = (raw: string, field: string): number => {
    requireV4(/^\d+$/.test(raw), "record_malformed", `invalid TLSA ${field}: ${raw}`);
    const n = Number(raw);
    requireV4(Number.isSafeInteger(n) && n >= 0 && n <= 255, "record_malformed", `out-of-range TLSA ${field}: ${raw}`);
    return n;
  };
  const usage = parseByte(parts[0]!, "usage");
  const selector = parseByte(parts[1]!, "selector");
  const matchingType = parseByte(parts[2]!, "matchingType");
  const hex = parts.slice(3).join("").toLowerCase();
  requireV4(hex.length >= 2 && hex.length % 2 === 0 && /^[0-9a-f]+$/.test(hex), "record_malformed", `invalid TLSA hex: ${value}`);
  if (matchingType === 1) {
    requireV4(hex.length === 64, "record_malformed", "TLSA matchingType 1 (SHA-256) requires 32 bytes");
  } else if (matchingType === 2) {
    requireV4(hex.length === 128, "record_malformed", "TLSA matchingType 2 (SHA-512) requires 64 bytes");
  }
  const assoc = hexToBytes(`0x${hex}`);
  const out = new Uint8Array(3 + assoc.length);
  out[0] = usage;
  out[1] = selector;
  out[2] = matchingType;
  out.set(assoc, 3);
  return out;
}

export function decodeTLSA(rdata: Uint8Array): string {
  requireV4(rdata.length >= 4, "record_malformed", "TLSA RDATA must be at least 4 bytes");
  const usage = rdata[0]!;
  const selector = rdata[1]!;
  const matchingType = rdata[2]!;
  const assoc = rdata.subarray(3);
  if (matchingType === 1) {
    requireV4(assoc.length === 32, "record_malformed", "TLSA matchingType 1 (SHA-256) must have 32-byte digest");
  } else if (matchingType === 2) {
    requireV4(assoc.length === 64, "record_malformed", "TLSA matchingType 2 (SHA-512) must have 64-byte digest");
  }
  const hex = bytesToHex(assoc).slice(2);
  return `${usage} ${selector} ${matchingType} ${hex}`;
}

export function encodeRdata(type: DnsType, value: string): Uint8Array {
  switch (type) {
    case "A":
      return encodeA(value);
    case "AAAA":
      return encodeAAAA(value);
    case "TXT":
      return encodeTXT([value]);
    case "CNAME":
      return encodeName(value);
    case "TLSA":
      return encodeTLSA(value);
  }
}

export function decodeRdata(type: DnsType, rdata: Uint8Array): string | string[] {
  switch (type) {
    case "A":
      return decodeA(rdata);
    case "AAAA":
      return decodeAAAA(rdata);
    case "TXT":
      return decodeTXT(rdata);
    case "CNAME":
      return decodeName(rdata);
    case "TLSA":
      return decodeTLSA(rdata);
  }
}

// --- HIP-5 `_evm` delegation parsing -----------------------------------------

export interface EvmDelegation {
  registry: Address;
  chainId: bigint;
  record: string;
}

const EVM_PROTOCOL = /(^|\.)_evm\.?$/i;
const EVM_RECORD = /^0x([0-9a-f]{40})\.([1-9][0-9]{0,19})\._evm\.?$/i;

export function parseEvmDelegation(nsTargets: readonly string[]): EvmDelegation {
  const candidates = nsTargets.filter((target) => EVM_PROTOCOL.test(target));
  requireV4(candidates.length > 0, "delegation_missing", "TLD has no _evm NS record");
  requireV4(candidates.length === 1, "delegation_ambiguous", `TLD has ${candidates.length} _evm NS records`);
  const record = candidates[0]!;
  const match = EVM_RECORD.exec(record);
  requireV4(match !== null, "delegation_malformed", `cannot parse _evm record ${record}`);
  return {
    registry: getAddress(`0x${match[1]!.toLowerCase()}`),
    chainId: BigInt(match[2]!),
    record,
  };
}

export function formatEvmDelegation(registry: Address, chainId: bigint | number): string {
  return `${registry.toLowerCase()}.${chainId.toString()}._evm.`;
}
