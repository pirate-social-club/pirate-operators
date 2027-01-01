/** Pure Worker-safe Ed25519 record signing and canonical digest helpers.
 * Matches deploy/linux/installed-records.ts and record-verification.ts byte for
 * byte without importing host-only filesystem or startup modules into workerd. */
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

export interface SignedRecord<T> {
  schema: "pirate.local-signed-record/1";
  keyId: string;
  body: T;
  signature: string;
}

export interface TrustAnchor {
  keyId: string;
  spki: string;
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalProfile(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalProfile).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => JSON.stringify(key) + ":" + canonicalProfile(item))
      .join(",") + "}";
  }
  assert(
    value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)),
    "backup_profile_preimage_invalid",
  );
  return JSON.stringify(value);
}

export const canonicalDigest = (value: unknown) => sha256Hex(canonicalProfile(value));

export function verifyRecord<T>(record: SignedRecord<T>, trust: TrustAnchor): T {
  assert(record?.schema === "pirate.local-signed-record/1" && record.keyId === trust.keyId, "record_issuer_mismatch");
  const signature = Buffer.from(record.signature, "base64url");
  assert(signature.length === 64 && signature.toString("base64url") === record.signature, "record_signature_encoding");
  const key = createPublicKey({ key: Buffer.from(trust.spki, "base64"), format: "der", type: "spki" });
  assert(
    key.asymmetricKeyType === "ed25519" && verify(null, Buffer.from(canonicalDigest(record.body), "hex"), key, signature),
    "record_signature_invalid",
  );
  return record.body;
}

export function signRecord<T>(body: T, trust: TrustAnchor, privateKey: Uint8Array): SignedRecord<T> {
  const key = createPrivateKey({ key: Buffer.from(privateKey), format: "der", type: "pkcs8" });
  assert(key.asymmetricKeyType === "ed25519");
  const result: SignedRecord<T> = {
    schema: "pirate.local-signed-record/1",
    keyId: trust.keyId,
    body,
    signature: sign(null, Buffer.from(canonicalDigest(body), "hex"), key).toString("base64url"),
  };
  verifyRecord(result, trust);
  return result;
}

export function canonicalPublicKeyIdentity(trust: TrustAnchor): string {
  const key = createPublicKey({ key: Buffer.from(trust.spki, "base64"), format: "der", type: "spki" });
  assert(key.asymmetricKeyType === "ed25519", "record_key_type_invalid");
  return sha256Hex(key.export({ format: "der", type: "spki" }));
}
