import { generateKeyPairSync } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalPublicKeyIdentity } from "../../deploy/linux/installed-records.ts";

const raw = (name: string) => `${name}-key`.padEnd(32, ".");
const hex = (name: string) => `0x${Buffer.from(raw(name)).toString("hex")}` as const;
const ACCOUNTS = ["publisher", "operator", "live-feed"] as const;

/** Public test keys in the exact form of the ones that setup makes, all of them text. */
export const siteKeys: Record<string, string> = {
  ...Object.fromEntries(["channel", "media", "speech", "publisher"].map((name) => [`keys/roles/${name}.bin`, raw(name)])),
  ...Object.fromEntries(ACCOUNTS.map((name) => [`state/inputs/${name}.hex`, hex(name)])),
};
/** As `identities.json` names them. */
export const siteAddresses = Object.fromEntries(ACCOUNTS.map((name) => [name, privateKeyToAccount(hex(name)).address.toLowerCase()])) as
  Record<(typeof ACCOUNTS)[number], string>;

/** A new issuer's key and public record, in the form that setup gives them. */
export function siteIssuer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "test-issuer", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  return {
    "keys/issuer/issuer-ed25519.pkcs8.der": privateKey.export({ format: "der", type: "pkcs8" }),
    "keys/issuer/issuer-public.json": JSON.stringify({ schema: "pirate.web2-host-issuer-public/1", trust,
      issuerDigest: canonicalPublicKeyIdentity(trust) }) + "\n",
  };
}
