import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { base58btc } from "multiformats/bases/base58";
import { decode as decodeDigest } from "multiformats/hashes/digest";
import { concatHex, hexToBytes, sha256, toHex, type Hex } from "viem";
import { namehash, normalize } from "viem/ens";

const LIBP2P_KEY_CODEC = 0x72;
const IDENTITY_HASH_CODE = 0x00;
const SHA2_256_HASH_CODE = 0x12;
const SHA2_256_DIGEST_LENGTH = 32;
const ED25519_PROTOBUF_PREFIX = new Uint8Array([0x08, 0x01, 0x12, 0x20]);
const ED25519_PROTOBUF_LENGTH = 36;
const IPNS_NS_PREFIX: Hex = "0xe501";
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const KEY_LABEL_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SHA256_HEX_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;

function isValidLibp2pKeyMultihash(multihash: {
  code: number;
  size: number;
  digest: Uint8Array;
}): boolean {
  if (multihash.code === SHA2_256_HASH_CODE) {
    return (
      multihash.size === SHA2_256_DIGEST_LENGTH &&
      multihash.digest.byteLength === SHA2_256_DIGEST_LENGTH
    );
  }
  if (multihash.code === IDENTITY_HASH_CODE) {
    if (
      multihash.size !== ED25519_PROTOBUF_LENGTH ||
      multihash.digest.byteLength !== ED25519_PROTOBUF_LENGTH
    ) {
      return false;
    }
    for (let i = 0; i < ED25519_PROTOBUF_PREFIX.length; i += 1) {
      if (multihash.digest[i] !== ED25519_PROTOBUF_PREFIX[i]) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function parseCanonicalIpns(raw: string): { ipns: string; cid: CID } {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    CONTROL_OR_SPACE_RE.test(raw) ||
    (!raw.startsWith("k51") && !raw.startsWith("k2k4"))
  ) {
    throw new Error("ens_ipns_invalid");
  }
  let cid: CID;
  try {
    cid = CID.parse(raw, base36);
  } catch {
    throw new Error("ens_ipns_invalid");
  }
  if (
    cid.version !== 1 ||
    cid.code !== LIBP2P_KEY_CODEC ||
    !isValidLibp2pKeyMultihash(cid.multihash) ||
    cid.toString(base36) !== raw
  ) {
    throw new Error("ens_ipns_invalid");
  }
  return { ipns: raw, cid };
}

export function canonicalizeProviderIpns(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    CONTROL_OR_SPACE_RE.test(raw) ||
    raw.includes("/")
  ) {
    throw new Error("ens_ipns_invalid");
  }
  if (raw.startsWith("k")) {
    return parseCanonicalIpns(raw).ipns;
  }
  if (raw.startsWith("b")) {
    let cid: CID;
    try {
      cid = CID.parse(raw);
    } catch {
      throw new Error("ens_ipns_invalid");
    }
    if (cid.version !== 1 || cid.code !== LIBP2P_KEY_CODEC) {
      throw new Error("ens_ipns_invalid");
    }
    return parseCanonicalIpns(cid.toString(base36)).ipns;
  }
  let mhBytes: Uint8Array;
  try {
    mhBytes = base58btc.baseDecode(raw);
  } catch {
    throw new Error("ens_ipns_invalid");
  }
  let digest: ReturnType<typeof decodeDigest>;
  try {
    digest = decodeDigest(mhBytes);
  } catch {
    throw new Error("ens_ipns_invalid");
  }
  if (
    digest.bytes.byteLength !== mhBytes.byteLength ||
    base58btc.baseEncode(mhBytes) !== raw ||
    !isValidLibp2pKeyMultihash(digest)
  ) {
    throw new Error("ens_ipns_invalid");
  }
  const canonical = CID.createV1(LIBP2P_KEY_CODEC, digest).toString(base36);
  return parseCanonicalIpns(canonical).ipns;
}

export function encodeIpnsContenthash(ipns: string): Hex {
  const { cid } = parseCanonicalIpns(ipns);
  return concatHex([IPNS_NS_PREFIX, toHex(cid.bytes)]).toLowerCase() as Hex;
}

/** The key of an ens contenthash in the IPNS namespace, or null for any other
 * content. A damaged key throws, so it never counts as "no key". */
export function decodeIpnsContenthash(contenthash: Hex): string | null {
  const value = contenthash.toLowerCase();
  if (!value.startsWith(IPNS_NS_PREFIX)) return null;
  let cid: CID;
  try {
    cid = CID.decode(hexToBytes(`0x${value.slice(IPNS_NS_PREFIX.length)}`));
  } catch {
    throw new Error("ens_ipns_invalid");
  }
  return parseCanonicalIpns(cid.toString(base36)).ipns;
}

export function parseCanonicalRootCid(raw: string): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    CONTROL_OR_SPACE_RE.test(raw) ||
    raw.includes("/")
  ) {
    throw new Error("ens_root_cid_invalid");
  }
  let cid: CID;
  try {
    cid = CID.parse(raw);
  } catch {
    throw new Error("ens_root_cid_invalid");
  }
  if (cid.toString() !== raw) {
    throw new Error("ens_root_cid_invalid");
  }
  return raw;
}

export function verifyCarSha256(car: Uint8Array, expectedSha256: string): void {
  if (!(car instanceof Uint8Array) || car.byteLength === 0) {
    throw new Error("ens_car_empty");
  }
  if (typeof expectedSha256 !== "string" || !SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error("ens_car_sha256_invalid");
  }
  const normalizedExpected = (
    expectedSha256.startsWith("0x")
      ? expectedSha256.toLowerCase()
      : `0x${expectedSha256.toLowerCase()}`
  ) as Hex;
  const actual = sha256(car).toLowerCase();
  if (actual !== normalizedExpected) {
    throw new Error("ens_car_sha256_mismatch");
  }
}

export function validateFilebaseToken(token: string): string {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    CONTROL_OR_SPACE_RE.test(token)
  ) {
    throw new Error("ens_filebase_token_invalid");
  }
  return token;
}

export function validateKeyLabel(keyLabel: string): string {
  if (
    typeof keyLabel !== "string" ||
    !KEY_LABEL_RE.test(keyLabel) ||
    keyLabel === "self" ||
    keyLabel === "." ||
    keyLabel === ".."
  ) {
    throw new Error("ens_key_label_invalid");
  }
  return keyLabel;
}

export function normalizeEthName(ens: string): { normalized: string; node: Hex } {
  if (
    typeof ens !== "string" ||
    ens.length === 0 ||
    ens !== ens.trim() ||
    CONTROL_OR_SPACE_RE.test(ens) ||
    ens.includes("://") ||
    ens.endsWith(".")
  ) {
    throw new Error("ens_invalid_name");
  }
  let normalized: string;
  try {
    normalized = normalize(ens);
  } catch {
    throw new Error("ens_invalid_name");
  }
  if (!normalized.endsWith(".eth")) {
    throw new Error("ens_invalid_name");
  }
  const labels = normalized.split(".");
  if (labels.length < 2 || labels.some((label) => label.length === 0)) {
    throw new Error("ens_invalid_name");
  }
  return {
    normalized,
    node: namehash(normalized),
  };
}

export function validateRpcUrl(rpcUrl: string): string {
  if (
    typeof rpcUrl !== "string" ||
    rpcUrl.length === 0 ||
    rpcUrl !== rpcUrl.trim() ||
    CONTROL_OR_SPACE_RE.test(rpcUrl)
  ) {
    throw new Error("ens_rpc_url_invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new Error("ens_rpc_url_invalid");
  }
  if (parsed.protocol !== "https:" || parsed.hostname.length === 0) {
    throw new Error("ens_rpc_url_invalid");
  }
  return rpcUrl;
}
