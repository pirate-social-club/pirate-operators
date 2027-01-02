import { createHash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { canonicalizeIpAddress } from "../../packages/community-names/hns-ds-lifecycle.ts";
import {
  parseEntranceHostname,
  validateEntranceLeafCertificate,
} from "../../packages/community-names/hns-entrance-records.ts";
import { isCanonicalSharedLabel } from "../../packages/community-names/v4-codec.ts";
import { namedHost } from "../../packages/community/named-host.ts";
import { publicPhoneAddress } from "../../packages/community/phone-address.ts";

export const MAX_READBACK_BYTES = 128 * 1024;
export const MAX_REQUEST_BYTES = 4096;
export const MAX_OBSERVATION_LINE_BYTES = 1024;

export class VerifierRefusal extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

export function refuse(condition: unknown, status: number, reason: string): asserts condition {
  if (!condition) throw new VerifierRefusal(status, reason);
}

/** Validate a canonical public IPv4 address, refusing all private, loopback,
 * link-local, CGNAT, documentation, benchmarking and reserved ranges. */
export function assertPublicIpv4(value: unknown, reason = "destination_not_public"): string {
  refuse(
    typeof value === "string" &&
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) &&
      isIP(value) === 4 &&
      new URL("https://" + value).hostname === value,
    503,
    reason,
  );
  const canonicalIp = canonicalizeIpAddress(value);
  refuse(canonicalIp === value && publicPhoneAddress(value), 503, reason);
  const [a, b, c] = value.split(".").map(Number);
  // Reject RFC 5737 TEST-NET ranges and special-use blocks in addition to publicPhoneAddress.
  refuse(
    !(a === 192 && b === 0 && c === 2) &&
      !(a === 198 && b === 51 && c === 100) &&
      !(a === 203 && b === 0 && c === 113),
    503,
    reason,
  );
  return value;
}

export function assertSpkiSha256(value: unknown, reason = "peer_spki_invalid"): string {
  refuse(
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value),
    503,
    reason,
  );
  return value;
}

export function assertPublicOrigin(origin: unknown, primary: boolean): string {
  refuse(typeof origin === "string" && origin.startsWith("https://"), 400, "origin_invalid");
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new VerifierRefusal(400, "origin_invalid");
  }
  const hostname = url.hostname;
  const labels = hostname.split(".");
  refuse(
    origin === "https://" + hostname &&
      namedHost(hostname) &&
      labels.length >= 2 &&
      !/(^|\.)(localhost|local|internal|home\.arpa|onion)$/.test(hostname),
    400,
    "origin_invalid",
  );
  if (primary) {
    refuse(
      labels.length === 2 && labels.every((label) => isCanonicalSharedLabel(label)),
      400,
      "hns_origin_invalid",
    );
    const parsed = parseEntranceHostname(hostname);
    refuse(parsed.hostname === hostname, 400, "hns_origin_invalid");
  }
  return hostname;
}

export function assertServiceOrigin(origin: unknown): string {
  refuse(typeof origin === "string" && origin.startsWith("https://"), 400, "service_origin_invalid");
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new VerifierRefusal(400, "service_origin_invalid");
  }
  refuse(
    url.protocol === "https:" &&
      url.origin === origin &&
      !url.username &&
      !url.password &&
      namedHost(url.hostname),
    400,
    "service_origin_invalid",
  );
  return origin;
}

export function spkiSha256FromX509(cert: X509Certificate): string {
  const spki = cert.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex");
}

/** Verify a leaf X.509 certificate for either Handshake primary (reusing
 * validateEntranceLeafCertificate) or Web2 HTTPS (exact non-wildcard DNS SAN). */
export function verifyPeerLeafCertificate(options: {
  cert: string | Buffer | Uint8Array | X509Certificate;
  hostname: string;
  primary: boolean;
  nowMs: number;
  minRemainingValidityMs?: number;
}): { spkiSha256: string } {
  const x509 = options.cert instanceof X509Certificate ? options.cert : new X509Certificate(options.cert);
  if (options.primary) {
    try {
      const validated = validateEntranceLeafCertificate({
        cert: x509,
        expectedHostname: options.hostname,
        nowMs: options.nowMs,
        minRemainingValidityMs: options.minRemainingValidityMs ?? 0,
      });
      return { spkiSha256: assertSpkiSha256(validated.spkiSha256) };
    } catch {
      throw new VerifierRefusal(503, "tls_certificate_invalid");
    }
  }
  refuse(!x509.ca, 503, "tls_certificate_is_ca");
  const validFromMs = Date.parse(x509.validFrom);
  const validToMs = Date.parse(x509.validTo);
  const margin = options.minRemainingValidityMs ?? 0;
  refuse(
    Number.isFinite(validFromMs) &&
      Number.isFinite(validToMs) &&
      options.nowMs >= validFromMs &&
      options.nowMs <= validToMs &&
      validToMs - options.nowMs >= margin,
    503,
    "tls_certificate_expired",
  );
  const matched = x509.checkHost(options.hostname, { wildcards: false, subject: "never" });
  refuse(matched !== undefined, 503, "tls_hostname_mismatch");
  return { spkiSha256: assertSpkiSha256(spkiSha256FromX509(x509)) };
}
