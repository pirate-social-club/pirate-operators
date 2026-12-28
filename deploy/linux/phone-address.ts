import { addressBytes, addressSchema, publicPhoneAddress } from "../../packages/community/phone-address.ts";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { dirname, join } from "node:path";
import { exact, object } from "../../packages/community/common.ts";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import { namedHost } from "../../packages/community/named-host.ts";
import { privateDirectory, privateFile, syncDirectory, writePrivateFileOnce } from "./backend-state.ts";

export interface PhoneAddress {
  ipv4: string;
  origins: string[];
  revision: number;
  publicKey: string;
}

export function phoneAddressFrom(input: unknown): PhoneAddress {
  const row = object(input);
  exact(row, ["ipv4", "origins", "revision", "publicKey"]);
  const { ipv4, revision, publicKey } = row;
  assert(typeof ipv4 === "string" && isIPv4(ipv4), "phone_ipv4_required");
  assert(publicPhoneAddress(ipv4), "phone_public_ipv4_required");
  assert(Array.isArray(row.origins) && row.origins.length > 0);
  const origins = Array.from(row.origins, value => {
    const origin = httpsOrigin(value);
    const { hostname } = new URL(origin);
    assert(hostname.includes(".") && namedHost(hostname));
    return origin;
  });
  assert(new Set(origins).size === origins.length);
  assert(typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0);
  assert(typeof publicKey === "string" && /^[\w-]{43}$/.test(publicKey) &&
    Buffer.from(publicKey, "base64url").toString("base64url") === publicKey);
  return { ipv4, origins, revision, publicKey };
}

export const phoneKeyFile = (dataDirectory: string) => join(dirname(dataDirectory), "phone/address-ed25519.pkcs8.der");

async function readKey(file: string) {
  await privateDirectory(dirname(file));
  const fd = await privateFile(file, 128);
  try {
    const bytes = await fd.readFile();
    try {
      const key = createPrivateKey({ key: bytes, type: "pkcs8", format: "der" });
      assert(key.asymmetricKeyType === "ed25519");
      return { key, publicKey: createPublicKey(key).export({ format: "jwk" }).x! };
    } finally { bytes.fill(0); }
  } finally { await fd.close(); }
}

/** Resume a pending review without provisioning a replacement. */
export async function installedPhonePublicKey(dataDirectory: string) {
  return (await readKey(phoneKeyFile(dataDirectory)).catch(() => { throw Error("host_setup_ens_phone_changed"); })).publicKey;
}

/** Setup may check the installed key, but never create or replace it. */
export async function requirePhoneKey(dataDirectory: string, expected: string) {
  assert(await installedPhonePublicKey(dataDirectory) === expected, "host_setup_ens_phone_changed");
}

/** Explicit provisioning only. A read or a restart can never replace a lost key. */
export async function createPhoneKey(dataDirectory: string) {
  const file = phoneKeyFile(dataDirectory);
  await privateDirectory(dirname(dataDirectory));
  await mkdir(dirname(file), { mode: 0o700, recursive: true });
  await privateDirectory(dirname(file));
  await syncDirectory(dirname(dataDirectory));
  const bytes = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });
  try { await writePrivateFileOnce(file, bytes); } finally { bytes.fill(0); }
  return (await readKey(file)).publicKey;
}

export async function addressAnswer(dataDirectory: string, phone: PhoneAddress, communityId: string, nonce: string) {
  const { key, publicKey } = await readKey(phoneKeyFile(dataDirectory));
  assert(publicKey === phone.publicKey && /^0x[0-9a-f]{64}$/.test(communityId) && /^[0-9a-f]{64}$/.test(nonce));
  const { revision, ipv4 } = phone;
  assert(Number.isSafeInteger(revision) && revision > 0 && isIPv4(ipv4));
  const schema = addressSchema, origin = "https://" + ipv4;
  const text = addressBytes(communityId, revision, origin, nonce);
  return { schema, communityId, revision, origin, nonce, signature: sign(null, text, key).toString("base64url") };
}
