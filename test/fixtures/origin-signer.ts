import { generateKeyPairSync } from "node:crypto";
import { signRecord } from "../../deploy/linux/installed-records.ts";

export function signer(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const key = privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, sign: <T>(body: T) => signRecord(body, trust, key) };
}
