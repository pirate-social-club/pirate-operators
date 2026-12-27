// Exact-name self-signed X.509 v3 leaf certificate minting from ONE fixed
// ECDSA P-256 keypair for the standalone HNS profile host.
//
// Why exact-name certs instead of `DNS:*.<tld>`:
// OpenSSL 3.0.13 and Node 24 (`X509Certificate.checkHost` / `tls.checkServerIdentity`)
// refuse single-label TLD wildcards (`*.tld`) for `<label>.<tld>`. Minting one
// exact-name self-signed certificate per `<label>.<tld>` from ONE fixed private key
// passes both hostname verification and DANE-EE (`TLSA 3 1 1 <spkiSha256>`) using
// a single identical SPKI SHA-256 digest across every name and every TLD.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { createSecureContext, type SecureContext } from "node:tls";
import { isCanonicalSharedLabel, isCanonicalTldLabel } from "./v4-codec.ts";

export interface ProfileHostKeyMaterial {
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly spkiDer: Buffer;
  readonly spkiSha256: string;
  readonly tlsaRecord: string;
}

export interface MintedExactNameCert {
  readonly hostname: string;
  readonly certPem: string;
  readonly spkiSha256: string;
  readonly validFromMs: number;
  readonly validToMs: number;
}

// --- Minimal strict DER ASN.1 primitives for X.509 v3 ECDSA-SHA256 ---

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const derSequence = (...items: Buffer[]): Buffer => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]): Buffer => derTag(0x31, Buffer.concat(items));
const derOctetString = (buf: Buffer): Buffer => derTag(0x04, buf);
const derBitString = (buf: Buffer, unusedBits = 0): Buffer =>
  derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) {
    start++;
  }
  const sliced = bytes.subarray(start);
  if ((sliced[0]! & 0x80) !== 0) {
    return derTag(0x02, Buffer.concat([Buffer.from([0x00]), sliced]));
  }
  return derTag(0x02, sliced);
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split(".").map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    throw new Error(`invalid_oid: ${dotted}`);
  }
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    if (val === 0) {
      out.push(0);
      continue;
    }
    const encoded: number[] = [];
    while (val > 0) {
      encoded.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < encoded.length - 1; j++) {
      encoded[j] = encoded[j]! | 0x80;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(ms: number): Buffer {
  const d = new Date(ms);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const year = d.getUTCFullYear();
  const body =
    `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad(year % 100)}${body}`, "ascii"));
  }
  return derTag(0x18, Buffer.from(`${pad(year, 4)}${body}`, "ascii"));
}

function derToPem(der: Buffer, label: string): string {
  const b64 = der.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

// OIDs
const OID_ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const OID_COMMON_NAME = "2.5.4.3";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_KEY_USAGE = "2.5.29.15";
const OID_EXT_KEY_USAGE = "2.5.29.37";
const OID_SUBJECT_ALT_NAME = "2.5.29.17";
const OID_EKU_SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

function derExtension(oid: string, critical: boolean, extnValue: Buffer): Buffer {
  const fields: Buffer[] = [derOid(oid)];
  if (critical) fields.push(derTag(0x01, Buffer.from([0xff])));
  fields.push(derOctetString(extnValue));
  return derSequence(...fields);
}

/** Normalize and strictly validate a two-label `<label>.<tld>` hostname for exact-name certs. */
export function parseProfileHostname(rawHostname: string): { label: string; tld: string; hostname: string } | null {
  if (typeof rawHostname !== "string") return null;
  const cleaned = rawHostname.trim().toLowerCase().replace(/\.$/, "");
  const parts = cleaned.split(".");
  if (parts.length !== 2) return null;
  const [label, tld] = parts as [string, string];
  if (!isCanonicalSharedLabel(label, 1, { allowEmojiPunycode: true }) || !isCanonicalTldLabel(tld)) return null;
  if (!/[a-z]/.test(tld) || /^0x[0-9a-f]*$/.test(tld) || tld === "localhost") return null;
  return { label, tld, hostname: `${label}.${tld}` };
}

/** Generate a fresh fixed ECDSA P-256 keypair and derive its canonical DANE-EE TLSA `3 1 1` record. */
export function generateProfileHostKeyPair(): ProfileHostKeyMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return {
    privateKeyPem,
    publicKeyPem,
    spkiDer,
    spkiSha256,
    tlsaRecord: `3 1 1 ${spkiSha256}`,
  };
}

/** Load and validate an existing fixed ECDSA P-256 private key PEM for the profile host. */
export function loadProfileHostKeyPair(privateKeyPem: string): ProfileHostKeyMaterial {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("profile_host_key_unsupported: expected ECDSA P-256 (prime256v1) private key");
  }
  const publicKey = createPublicKey(privateKey);
  const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    spkiDer,
    spkiSha256,
    tlsaRecord: `3 1 1 ${spkiSha256}`,
  };
}

/** Mint a self-signed X.509 v3 leaf certificate for one exact `<label>.<tld>` hostname
 * using the profile host's fixed ECDSA P-256 keypair. Every minted cert carries the exact
 * same SPKI and therefore matches the identical `TLSA 3 1 1 <spkiSha256>` record. */
export function mintExactNameCertificate(options: {
  hostname: string;
  keyMaterial: ProfileHostKeyMaterial;
  privateKey?: KeyObject;
  nowMs?: number;
  validityDays?: number;
}): MintedExactNameCert {
  const parsed = parseProfileHostname(options.hostname);
  if (!parsed) {
    throw new Error(`invalid_profile_hostname: ${options.hostname}`);
  }
  const validityDays = options.validityDays ?? 365;
  if (!Number.isSafeInteger(validityDays) || validityDays < 1 || validityDays > 825) {
    throw new Error(`invalid_cert_validity_days: ${String(validityDays)}`);
  }
  const nowMs = options.nowMs ?? Date.now();
  // Start certificates two days back so visitors with slightly skewed clocks never see CERT_NOT_YET_VALID.
  const validFromMs = nowMs - 2 * 24 * 60 * 60 * 1000;
  const validToMs = nowMs + validityDays * 24 * 60 * 60 * 1000;

  const privateKey = options.privateKey ?? createPrivateKey(options.keyMaterial.privateKeyPem);
  const serialBytes = randomBytes(16);
  serialBytes[0] = serialBytes[0]! & 0x7f;
  if (serialBytes.every((b) => b === 0)) serialBytes[15] = 1;

  const sigAlg = derSequence(derOid(OID_ECDSA_WITH_SHA256));
  // Common Name max length in RFC 5280 is 64 octets; omit CN if hostname > 64 chars (SAN carries full name).
  const subjectName =
    parsed.hostname.length <= 64
      ? derSequence(derSet(derSequence(derOid(OID_COMMON_NAME), derTag(0x0c, Buffer.from(parsed.hostname, "utf8")))))
      : derSequence();

  const extensions = derSequence(
    // basicConstraints = critical, CA:FALSE
    derExtension(OID_BASIC_CONSTRAINTS, true, derSequence()),
    // keyUsage = critical, digitalSignature (bit 0 => 0x80 with 7 unused bits)
    derExtension(OID_KEY_USAGE, true, derBitString(Buffer.from([0x80]), 7)),
    // extendedKeyUsage = serverAuth
    derExtension(OID_EXT_KEY_USAGE, false, derSequence(derOid(OID_EKU_SERVER_AUTH))),
    // subjectAltName = DNS:<label>.<tld>
    derExtension(OID_SUBJECT_ALT_NAME, false, derSequence(derTag(0x82, Buffer.from(parsed.hostname, "ascii")))),
  );

  const tbsCertificate = derSequence(
    derTag(0xa0, derInteger(Buffer.from([2]))), // version v3 (2)
    derInteger(serialBytes),
    sigAlg,
    subjectName,
    derSequence(derTime(validFromMs), derTime(validToMs)),
    subjectName,
    options.keyMaterial.spkiDer,
    derTag(0xa3, extensions),
  );

  const signature = cryptoSign("sha256", tbsCertificate, privateKey);
  const certDer = derSequence(tbsCertificate, sigAlg, derBitString(signature, 0));
  const certPem = derToPem(certDer, "CERTIFICATE");

  // Self-verify exact hostname match and SPKI pin before returning.
  const x509 = new X509Certificate(certPem);
  const actualSpkiSha256 = createHash("sha256")
    .update(x509.publicKey.export({ format: "der", type: "spki" }))
    .digest("hex");
  if (actualSpkiSha256 !== options.keyMaterial.spkiSha256) {
    throw new Error("minted_cert_spki_mismatch");
  }
  if (x509.checkHost(parsed.hostname, { wildcards: false, subject: "never" }) === undefined) {
    throw new Error("minted_cert_hostname_mismatch");
  }

  return {
    hostname: parsed.hostname,
    certPem,
    spkiSha256: actualSpkiSha256,
    validFromMs,
    validToMs,
  };
}

export interface ExactNameCertCacheOptions {
  keyMaterial: ProfileHostKeyMaterial;
  maxEntries?: number;
  validityDays?: number;
  refreshMarginMs?: number;
  nowMs?: () => number;
}

/** Bounded LRU cache of TLS SecureContexts and PEM certificates, keyed by exact `<label>.<tld>`. */
export class ExactNameCertCache {
  readonly keyMaterial: ProfileHostKeyMaterial;
  readonly #privateKey: KeyObject;
  readonly #maxEntries: number;
  readonly #validityDays: number;
  readonly #refreshMarginMs: number;
  readonly #nowMs: () => number;
  readonly #cache = new Map<string, { minted: MintedExactNameCert; context: SecureContext }>();

  constructor(options: ExactNameCertCacheOptions) {
    this.keyMaterial = options.keyMaterial;
    this.#privateKey = createPrivateKey(options.keyMaterial.privateKeyPem);
    this.#maxEntries = options.maxEntries ?? 2048;
    this.#validityDays = options.validityDays ?? 365;
    this.#refreshMarginMs = options.refreshMarginMs ?? 24 * 60 * 60 * 1000;
    this.#nowMs = options.nowMs ?? Date.now;
  }

  getOrMint(hostname: string): { minted: MintedExactNameCert; context: SecureContext } {
    const parsed = parseProfileHostname(hostname);
    if (!parsed) {
      throw new Error(`invalid_profile_hostname: ${hostname}`);
    }
    const now = this.#nowMs();
    const existing = this.#cache.get(parsed.hostname);
    if (existing && existing.minted.validToMs - now > this.#refreshMarginMs) {
      // Refresh LRU recency.
      this.#cache.delete(parsed.hostname);
      this.#cache.set(parsed.hostname, existing);
      return existing;
    }
    const minted = mintExactNameCertificate({
      hostname: parsed.hostname,
      keyMaterial: this.keyMaterial,
      privateKey: this.#privateKey,
      nowMs: now,
      validityDays: this.#validityDays,
    });
    const context = createSecureContext({
      key: this.keyMaterial.privateKeyPem,
      cert: minted.certPem,
      minVersion: "TLSv1.3",
    });
    if (this.#cache.size >= this.#maxEntries) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey !== undefined) this.#cache.delete(oldestKey);
    }
    const entry = { minted, context };
    this.#cache.set(parsed.hostname, entry);
    return entry;
  }

  size(): number {
    return this.#cache.size;
  }
}
