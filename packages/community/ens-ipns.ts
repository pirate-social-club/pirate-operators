import { normalize as normalizeEns, namehash } from "viem/ens";
import { sha256, stringToHex, type Address, type Hex } from "viem";
import {
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  integer,
  object,
  text,
} from "./common.ts";
import { address, httpsOrigin, schema } from "./manifest-core.ts";
import { sharedBytes32 } from "./shared-identity.ts";

export interface EnsIpnsAssignment {
  schema: "pirate.web2-ens-ipns-assignment/1";
  installationId: string;
  generation: number;
  origin: string;
  ipnsName: string;
  issuedAt: number;
}
export interface LocallySignedRecord<T> {
  schema: "pirate.local-signed-record/1";
  keyId: string;
  body: T;
  signature: string;
}
export interface AssignmentTrustAnchor { keyId: string; spki: string }
export interface EnsVerificationRequest {
  schema: "pirate.web2-ens-verification-request/1";
  ensName: string;
  node: Hex;
  assignmentDigest: Hex;
  assignment: LocallySignedRecord<EnsIpnsAssignment>;
  hostInstallationId: string;
  installationId: Hex;
  communityId: Hex;
  controller: Address;
  origin: string;
  ipnsName: string;
  expectedContenthash: Hex;
  commitment: Hex;
}

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
function uvarint(value: number): number[] {
  insist(Number.isSafeInteger(value) && value >= 0 && value < 2 ** 32, "invalid_varint");
  const out: number[] = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest) byte += 128;
    out.push(byte);
  } while (rest);
  return out;
}
function readUvarint(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0, shift = 0;
  for (let index = offset; index < bytes.length && index < offset + 5; index++) {
    const byte = bytes[index];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 128) {
      insist(uvarint(value).length === index - offset + 1, "noncanonical_varint");
      return [value, index + 1];
    }
    shift += 7;
  }
  insist(false, "truncated_varint");
}
function variableBytes(value: unknown, max: number): Hex {
  const encoded = text(value, max * 2 + 2);
  insist(/^0x(?:[0-9a-f]{2})+$/.test(encoded) && encoded.length <= max * 2 + 2, "invalid_bytes");
  return encoded as Hex;
}
function base36Bytes(value: string): Uint8Array {
  insist(/^k[0-9a-z]+$/.test(value) && value.length <= 96, "invalid_ipns_name");
  let n = 0n;
  for (const char of value.slice(1)) {
    const digit = BASE36.indexOf(char);
    insist(digit >= 0, "invalid_ipns_name");
    n = n * 36n + BigInt(digit);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}
function base36Text(bytes: Uint8Array): string {
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  let out = "";
  do {
    out = BASE36[Number(n % 36n)] + out;
    n /= 36n;
  } while (n);
  return `k${out}`;
}
function parseIpnsCidBytes(bytes: Uint8Array) {
  insist(bytes.length >= 8 && bytes.length <= 64, "invalid_ipns_name");
  const [version, afterVersion] = readUvarint(bytes, 0);
  const [codec, afterCodec] = readUvarint(bytes, afterVersion);
  const [hashCode, afterHash] = readUvarint(bytes, afterCodec);
  const [length, afterLength] = readUvarint(bytes, afterHash);
  insist(
    version === 1 && codec === 0x72 && afterLength + length === bytes.length &&
      ((hashCode === 0x00 && length >= 1 && length <= 42) || (hashCode === 0x12 && length === 32)),
    "invalid_ipns_name",
  );
}
export function parseIpnsPublicName(value: unknown): string {
  const name = text(value, 128);
  try {
    const bytes = base36Bytes(name);
    parseIpnsCidBytes(bytes);
    insist(base36Text(bytes) === name, "invalid_ipns_name");
    return name;
  } catch (error) {
    if (error instanceof CommunityError) throw new CommunityError("invalid_ipns_name");
    throw error;
  }
}
export function encodeIpnsContenthash(value: unknown): Hex {
  const bytes = base36Bytes(parseIpnsPublicName(value));
  const out = new Uint8Array(2 + bytes.length);
  out.set(uvarint(0xe5), 0);
  out.set(bytes, 2);
  let hex = "0x";
  for (const byte of out) hex += byte.toString(16).padStart(2, "0");
  return hex as Hex;
}
export function decodeIpnsContenthash(value: unknown): string {
  const encoded = variableBytes(value, 96);
  const bytes = new Uint8Array((encoded.length - 2) / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(encoded.slice(2 + index * 2, 4 + index * 2), 16);
  const [protocol, offset] = readUvarint(bytes, 0);
  insist(protocol === 0xe5, "unsupported_contenthash_protocol");
  const cid = bytes.slice(offset);
  parseIpnsCidBytes(cid);
  const name = base36Text(cid);
  insist(encodeIpnsContenthash(name) === encoded, "noncanonical_contenthash");
  return name;
}
export function normalizeEnsName(value: unknown): { normalizedName: string; node: Hex } {
  const inputName = text(value, 512).trim();
  insist(inputName.length > 0, "ens_name_required");
  let normalizedName: string;
  try { normalizedName = normalizeEns(inputName); }
  catch { throw new CommunityError("ens_name_invalid"); }
  insist(
    normalizedName.length <= 253 && normalizedName.endsWith(".eth") && normalizedName !== ".eth" &&
      normalizedName.split(".").every((label) => label.length > 0),
    "ens_name_invalid",
  );
  return { normalizedName, node: namehash(normalizedName) };
}
export function parseEnsIpnsAssignment(value: unknown): EnsIpnsAssignment {
  const body = schema(value, "pirate.web2-ens-ipns-assignment/1", [
    "installationId", "generation", "origin", "ipnsName", "issuedAt",
  ]);
  return {
    schema: "pirate.web2-ens-ipns-assignment/1",
    installationId: text(body.installationId, 128),
    generation: integer(body.generation, 1, 2 ** 31 - 1),
    origin: httpsOrigin(body.origin),
    ipnsName: parseIpnsPublicName(body.ipnsName),
    issuedAt: integer(body.issuedAt, 1, 2 ** 53 - 1),
  };
}
export function parseEnsVerificationRequest(value: unknown): EnsVerificationRequest {
  const request = schema(value, "pirate.web2-ens-verification-request/1", [
    "ensName", "node", "assignmentDigest", "assignment", "hostInstallationId", "installationId",
    "communityId", "controller", "origin", "ipnsName", "expectedContenthash", "commitment",
  ]);
  const normalized = normalizeEnsName(request.ensName);
  insist(normalized.normalizedName === request.ensName, "invalid_ens_verification_request");
  const assignmentRecord = object(request.assignment);
  exact(assignmentRecord, ["schema", "keyId", "body", "signature"]);
  const assignment = parseEnsIpnsAssignment(assignmentRecord.body);
  const contenthash = encodeIpnsContenthash(assignment.ipnsName);
  const result: EnsVerificationRequest = {
    schema: "pirate.web2-ens-verification-request/1",
    ensName: normalized.normalizedName,
    node: sharedBytes32(request.node),
    assignmentDigest: sharedBytes32(request.assignmentDigest),
    assignment: assignmentRecord as unknown as LocallySignedRecord<EnsIpnsAssignment>,
    hostInstallationId: text(request.hostInstallationId, 128),
    installationId: sharedBytes32(request.installationId),
    communityId: sharedBytes32(request.communityId),
    controller: address(request.controller),
    origin: httpsOrigin(request.origin),
    ipnsName: parseIpnsPublicName(request.ipnsName),
    expectedContenthash: variableBytes(request.expectedContenthash, 96),
    commitment: sharedBytes32(request.commitment),
  };
  insist(
    result.node === normalized.node && result.ipnsName === assignment.ipnsName &&
      result.origin === assignment.origin && result.expectedContenthash === contenthash &&
      result.assignmentDigest === hashJson(assignmentRecord),
    "invalid_ens_verification_request",
  );
  return result;
}
function canonicalProfile(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalProfile).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ":" + canonicalProfile(item)).join(",") + "}";
  }
  insist(value === null || typeof value === "string" || typeof value === "boolean" ||
    typeof value === "number" && Number.isFinite(value), "record_body_invalid");
  return JSON.stringify(value);
}
function base64Bytes(value: string, urlsafe: boolean): Uint8Array {
  const alphabet = urlsafe ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" :
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  insist(typeof value === "string" && value.length > 0 && value.length % 4 !== 1, "record_encoding_invalid");
  let bits = 0, length = 0;
  const out: number[] = [];
  for (const char of value.replace(/=+$/, "")) {
    const digit = alphabet.indexOf(char);
    insist(digit >= 0, "record_encoding_invalid");
    bits = bits * 64 + digit;
    length += 6;
    if (length >= 8) {
      length -= 8;
      out.push(Math.floor(bits / 2 ** length) & 0xff);
      bits %= 2 ** length;
    }
  }
  return new Uint8Array(out);
}
function hexBytes(value: Hex): Uint8Array {
  const out = new Uint8Array((value.length - 2) / 2);
  for (let index = 0; index < out.length; index++)
    out[index] = Number.parseInt(value.slice(2 + index * 2, 4 + index * 2), 16);
  return out;
}
function byteBuffer(value: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(value.length);
  new Uint8Array(out).set(value);
  return out;
}
export async function verifySignedEnsAssignment(
  value: unknown,
  trust: AssignmentTrustAnchor,
): Promise<{
  assignment: EnsIpnsAssignment;
  receipt: LocallySignedRecord<EnsIpnsAssignment>;
  digest: Hex;
  contenthash: Hex;
}> {
  const record = object(value);
  exact(record, ["schema", "keyId", "body", "signature"]);
  insist(record.schema === "pirate.local-signed-record/1" && record.keyId === trust.keyId, "ens_assignment_issuer_mismatch", 409);
  const assignment = parseEnsIpnsAssignment(record.body);
  insist(canonical(record.body) === canonical(assignment), "ens_assignment_invalid", 409);
  insist(typeof record.signature === "string", "ens_assignment_invalid", 409);
  insist(/^[A-Za-z0-9_-]{86}$/.test(record.signature), "ens_assignment_invalid", 409);
  const signature = base64Bytes(record.signature, true);
  insist(signature.length === 64, "ens_assignment_invalid", 409);
  const spki = base64Bytes(text(trust.spki, 4096), false);
  const preimageDigest = sha256(stringToHex(canonicalProfile(assignment)));
  let valid = false;
  try {
    const algorithm = { name: "Ed25519" } as AlgorithmIdentifier;
    const key = await crypto.subtle.importKey("spki", byteBuffer(spki), algorithm, false, ["verify"]);
    valid = await crypto.subtle.verify(algorithm, key, byteBuffer(signature), byteBuffer(hexBytes(preimageDigest)));
  } catch {
    valid = false;
  }
  insist(valid, "ens_assignment_signature_invalid", 409);
  return {
    assignment,
    receipt: record as unknown as LocallySignedRecord<EnsIpnsAssignment>,
    digest: hashJson(record),
    contenthash: encodeIpnsContenthash(assignment.ipnsName),
  };
}
