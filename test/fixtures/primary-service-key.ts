// Preload only in the isolated installation test, before loading the service.
import { generateKeyPairSync } from "node:crypto";
import { registerHooks } from "node:module";
import { signRecord } from "../../deploy/linux/installed-records.ts";

const pair = generateKeyPairSync("ed25519");
export const trust = { keyId: "registrar", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
export const issue = (body: object) => signRecord(body, trust, pair.privateKey.export({ type: "pkcs8", format: "der" }));
// The separate upgrade process needs only the running fixture's public pin.
const pin = { ...trust, spki: process.env.TEST_REGISTRAR_SPKI ?? trust.spki };
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([pin])) };
  return resolve(name, context);
} });
