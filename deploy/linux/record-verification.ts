import assert from "node:assert/strict";
import {createPublicKey, verify} from "node:crypto";
import {profileDigest as canonicalDigest} from "./profile-canonical.ts";

export interface SignedRecord<T> { schema: "pirate.local-signed-record/1"; keyId: string; body: T; signature: string }
export interface TrustAnchor { keyId: string; spki: string }

export function verifyRecord<T>(record: SignedRecord<T>, trust: TrustAnchor): T {
  assert(record?.schema==="pirate.local-signed-record/1" && record.keyId===trust.keyId, "record_issuer_mismatch");
  const signature=Buffer.from(record.signature,"base64url");
  assert(signature.length===64 && signature.toString("base64url")===record.signature, "record_signature_encoding");
  const key=createPublicKey({key:Buffer.from(trust.spki,"base64"),format:"der",type:"spki"});
  assert(key.asymmetricKeyType==="ed25519" && verify(null,Buffer.from(canonicalDigest(record.body),"hex"),key,signature), "record_signature_invalid");
  return record.body;
}
