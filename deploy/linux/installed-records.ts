import assert from "node:assert/strict";
import {createPublicKey, sign, createPrivateKey} from "node:crypto";
import {join} from "node:path";
import {privateFile, createJSON, hash, type OperationLease} from "./backend-state.ts";
import {profileDigest} from "./profile-canonical.ts";
import {verifyRecord, type SignedRecord, type TrustAnchor} from "./record-verification.ts";

export {verifyRecord, type SignedRecord, type TrustAnchor};
export const canonicalDigest = profileDigest;
export async function readPrivateText(path: string,maxBytes=2**20): Promise<string> {
  return (await readPrivateBytes(path,maxBytes)).toString("utf8");
}
export async function readPrivateBytes(path: string,maxBytes=2**20): Promise<Buffer> {
  // A record that grows with the stored files has no limit, and its reader says so.
  assert(maxBytes===Number.POSITIVE_INFINITY || (Number.isSafeInteger(maxBytes) && maxBytes>0 && maxBytes<=16*1024**2),"private_record_bound_invalid");
  const file = await privateFile(path,maxBytes);
  try {
    const a = await file.stat({bigint:true}), bytes = await file.readFile(), b = await file.stat({bigint:true});
    assert(a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs, "record_changed");
    return bytes;
  } finally { await file.close(); }
}
export async function readPrivateJSON<T>(path: string,maxBytes=2**20): Promise<T> {
  return JSON.parse(await readPrivateText(path,maxBytes)) as T;
}
export function signRecord<T>(body:T, trust:TrustAnchor, privateKey:Uint8Array):SignedRecord<T> {
  const key=createPrivateKey({key:Buffer.from(privateKey),format:"der",type:"pkcs8"});
  assert(key.asymmetricKeyType==="ed25519");
  const result:SignedRecord<T>={schema:"pirate.local-signed-record/1",keyId:trust.keyId,body,
    signature:sign(null,Buffer.from(canonicalDigest(body),"hex"),key).toString("base64url")};
  verifyRecord(result,trust); return result;
}
export async function immutableRecord<T>(directory:string, name:string, body:T, lease:OperationLease) {
  await lease.assertHeld(); const ref=await createJSON(directory,name,body);
  const actual=await readPrivateJSON<T>(join(directory,ref.relativePath));
  assert.equal(canonicalDigest(actual),canonicalDigest(body)); return ref;
}
export const evidenceId=(value:string)=>hash(value).slice(0,40);


/** Same accepted SPKI transport as verifyRecord; canonical export discards
 * base64 spelling/whitespace and DER encoding aliases. Key IDs are not identity. */
export function canonicalPublicKeyIdentity(trust:TrustAnchor) {
  const key=createPublicKey({key:Buffer.from(trust.spki,"base64"),format:"der",type:"spki"});
  assert(key.asymmetricKeyType==="ed25519","record_key_type_invalid");
  return hash(key.export({format:"der",type:"spki"}));
}
export function assertIndependentTrustAnchors(profile:TrustAnchor,custody:TrustAnchor) {
  assert(profile.keyId!==custody.keyId,"separate_independent_custody_issuer_required");
  assert(canonicalPublicKeyIdentity(profile)!==canonicalPublicKeyIdentity(custody),
    "separate_independent_custody_key_required");
}
