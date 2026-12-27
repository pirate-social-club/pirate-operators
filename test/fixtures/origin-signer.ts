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

export function registrationIngress(origin: string, primary = false) {
  const hostname = new URL(origin).hostname;
  const entrance = { hnsHostname: hostname, tlsCertFile: "/manual/leaf", tlsKeyFile: "/manual/key",
    tlsCertSha256: "2".repeat(64), allowedSpkiSha256: ["3".repeat(64)] };
  return {
    schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:43443", upstreamServerName: hostname,
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy",
    executableSha256: "1".repeat(64), configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy",
    httpPort: 80, httpsPort: 443, tls: primary ? { kind: "hns-primary", entrance } : { kind: "local-fixture-ca" },
  };
}
