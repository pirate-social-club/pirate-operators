import { isCanonicalSharedLabel } from "../packages/community-names/v4-codec.ts";
import { Buffer } from "node:buffer";
import { exact, hashJson, insist, object, text } from "../packages/community/common.ts";
import { verifierKeys } from "../packages/community/hns-verifier-exchange.ts";
import { registrarInstallationTransport } from "./hns-verifier-client.ts";

const invalid = "hosted_primary_configuration_invalid";
export function primaryConfiguration(input: unknown) {
  const row = object(input);
  exact(row, ["keyId", "spki", "routes"]);
  const keyId = text(row.keyId, 128), spki = text(row.spki, 128);
  const der = Buffer.from(spki, "base64");
  insist(/^[a-zA-Z0-9_.-]+$/.test(keyId) && der.toString("base64") === spki && der.length === 44 &&
    der.subarray(0, 12).toString("hex") === "302a300506032b6570032100", invalid);
  insist(Array.isArray(row.routes) && row.routes.length > 0 && row.routes.length <= 8, invalid);
  const routes = row.routes.map(value => {
    const route = object(value);
    exact(route, ["origin", "endpoint", "binding", "serviceId"]);
    const origin = text(route.origin, 261), endpoint = text(route.endpoint, 300);
    const binding = text(route.binding, 64), serviceId = text(route.serviceId, 36);
    const site = new URL(origin), target = new URL(endpoint);
    const hostname = (name: string) => name.length <= 253 && !/^[0-9.]+$/.test(name) &&
      name.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
    const labels = site.hostname.split(".");
    insist(origin === "https://" + site.hostname && labels.length === 2 &&
      labels.every(label => isCanonicalSharedLabel(label)) &&
      target.protocol === "https:" && endpoint === target.origin + "/check" &&
      hostname(target.hostname) && target.hostname !== site.hostname &&
      /^HNS_[A-Z0-9_]+$/.test(binding) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(serviceId), invalid);
    return Object.freeze({ origin, endpoint, binding, serviceId });
  });
  for (const field of ["origin", "binding", "serviceId"] as const)
    insist(new Set(routes.map(route => route[field])).size === routes.length, invalid);
  return Object.freeze({ keyId, spki, routes: Object.freeze(routes) });
}

export type PrimaryConfiguration = ReturnType<typeof primaryConfiguration>;
export function primarySecrets(config: PrimaryConfiguration, input: unknown) {
  const keys = object(JSON.parse(text(input, 16384)));
  exact(keys, ["privateKey", "routes"]);
  const secrets = object(keys.routes);
  exact(secrets, config.routes.map(route => route.binding));
  const used = new Set<string>();
  const routes = config.routes.map(route => {
    const pair = object(secrets[route.binding]);
    exact(pair, ["requestKey", "answerKey"]);
    const requestKey = text(pair.requestKey), answerKey = text(pair.answerKey);
    verifierKeys({ requestKey, answerKey });
    insist(!used.has(requestKey) && !used.has(answerKey), invalid);
    used.add(requestKey);
    used.add(answerKey);
    return { ...route, requestKey, answerKey };
  });
  return { privateKey: keys.privateKey, routes };
}

export function primaryRuntime(config: PrimaryConfiguration, env: {
  HOSTED_PRIMARY_KEYS?: string;
  [key: `HNS_${string}`]: { fetch(url: string, init: RequestInit): Promise<Response> } | undefined;
}) {
  const { keyId, spki, routes } = config;
  const listed = (origin: string) => routes.some(route => route.origin === origin);
  const keys = primarySecrets(config, env.HOSTED_PRIMARY_KEYS);
  const readInstallation = registrarInstallationTransport(keys.routes.map(route => ({
    kind: "hns-primary", origin: route.origin, endpoint: route.endpoint,
    requestKey: route.requestKey, answerKey: route.answerKey,
    binding: env[route.binding as `HNS_${string}`],
  })));
  // A temporarily unavailable approval key must not lose a registration or
  // prevent retrieval of a previously signed approval.
  const primary = Object.freeze({
    listed,
    async sign(body: object) {
      const privateKey = await crypto.subtle.importKey("pkcs8",
        new Uint8Array(Buffer.from(text(keys.privateKey, 256), "base64")), "Ed25519", false, ["sign"]);
      const publicKey = await crypto.subtle.importKey("spki",
        new Uint8Array(Buffer.from(spki, "base64")), "Ed25519", false, ["verify"]);
      const digest = new Uint8Array(Buffer.from(hashJson(body).slice(2), "hex"));
      const bytes = await crypto.subtle.sign("Ed25519", privateKey, digest);
      insist(await crypto.subtle.verify("Ed25519", publicKey, bytes, digest), invalid);
      return { schema: "pirate.local-signed-record/1", keyId, body, signature: Buffer.from(bytes).toString("base64url") };
    },
  });
  return { primary, readInstallation };
}
