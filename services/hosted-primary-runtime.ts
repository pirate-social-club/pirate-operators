import { isCanonicalSharedLabel } from "../packages/community-names/v4-codec.ts";
import { Buffer } from "node:buffer";
import { address } from "../packages/community/manifest-core.ts";
import { bytes32, exact, hashJson, insist, integer, object, text } from "../packages/community/common.ts";
import { verifierKeys } from "../packages/community/hns-verifier-exchange.ts";
import { registrarInstallationTransport } from "./hns-verifier-client.ts";

const invalid = "hosted_primary_configuration_invalid";

function primaryOrigin(input: unknown) {
  const origin = text(input, 261), site = new URL(origin);
  const labels = site.hostname.split(".");
  insist(origin === "https://" + site.hostname && labels.length === 2 &&
    labels.every(label => isCanonicalSharedLabel(label)), invalid);
  return origin;
}

function intendedInstallations(input: unknown) {
  insist(Array.isArray(input) && input.length <= 8, invalid);
  const sites = input.map(value => {
    const site = object(value);
    exact(site, ["origin", "communityId", "installationId", "enrollmentId", "routeHash",
      "previousSequence", "hostFingerprint", "ipv4", "ipv6", "spkiSha256"]);
    const ipv4 = text(site.ipv4, 15), hostFingerprint = text(site.hostFingerprint, 64), spkiSha256 = text(site.spkiSha256, 64);
    insist(site.ipv6 === null && /^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ipv4) &&
      new URL("https://" + ipv4).hostname === ipv4 && /^[a-f0-9]{64}$/.test(hostFingerprint) &&
      /^[a-f0-9]{64}$/.test(spkiSha256), invalid);
    return Object.freeze({ origin: primaryOrigin(site.origin), communityId: bytes32(site.communityId),
      installationId: bytes32(site.installationId), enrollmentId: bytes32(site.enrollmentId),
      routeHash: bytes32(site.routeHash), previousSequence: integer(site.previousSequence, 0, Number.MAX_SAFE_INTEGER - 1),
      hostFingerprint, ipv4, ipv6: null, spkiSha256 });
  });
  for (const field of ["origin", "communityId", "installationId", "enrollmentId"] as const)
    insist(new Set(sites.map(site => site[field])).size === sites.length, invalid);
  return Object.freeze(sites);
}

export function primaryConfiguration(input: unknown) {
  const row = object(input);
  exact(row, ["keyId", "spki", "routes",
    ...("installations" in row ? ["installations"] : []),
    ...("shared" in row ? ["shared"] : []),
  ]);
  const shared = "shared" in row ? row.shared : undefined;
  const installations = "installations" in row ? intendedInstallations(row.installations) : undefined;
  const keyId = text(row.keyId, 128), spki = text(row.spki, 128);
  const der = Buffer.from(spki, "base64");
  insist(/^[a-zA-Z0-9_.-]+$/.test(keyId) && der.toString("base64") === spki && der.length === 44 &&
    der.subarray(0, 12).toString("hex") === "302a300506032b6570032100", invalid);
  if (shared !== undefined) {
    insist(shared === true && Array.isArray(row.routes) && row.routes.length === 0 && !installations, invalid);
  } else {
    insist(Array.isArray(row.routes) && (row.routes.length > 0 || installations?.length) && row.routes.length <= 8, invalid);
  }
  const routes = row.routes.map(value => {
    const route = object(value);
    exact(route, ["origin", "endpoint", "binding", "serviceId", ...("practice" in route ? ["practice"] : [])]);
    const pin = "practice" in route ? object(route.practice) : undefined;
    if (pin) exact(pin, ["learningRecords", "learningRecordsRuntimeHash"]);
    const practice = pin && Object.freeze({ learningRecords: address(pin.learningRecords),
      learningRecordsRuntimeHash: bytes32(pin.learningRecordsRuntimeHash) });
    const origin = primaryOrigin(route.origin), endpoint = text(route.endpoint, 300);
    const binding = text(route.binding, 64), serviceId = text(route.serviceId, 36);
    const site = new URL(origin), target = new URL(endpoint);
    const hostname = (name: string) => name.length <= 253 && !/^[0-9.]+$/.test(name) &&
      name.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
    insist(target.protocol === "https:" && endpoint === target.origin + "/check" &&
      hostname(target.hostname) && target.hostname !== site.hostname &&
      /^HNS_[A-Z0-9_]+$/.test(binding) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(serviceId), invalid);
    return Object.freeze({ origin, endpoint, binding, serviceId, ...(practice ? { practice } : {}) });
  });
  for (const field of ["origin", "binding", "serviceId"] as const)
    insist(new Set(routes.map(route => route[field])).size === routes.length, invalid);
  return Object.freeze({ keyId, spki, routes: Object.freeze(routes),
    ...(installations ? { installations } : {}),
    ...(shared === true ? { shared: true as const } : {}),
  });
}

export type PrimaryConfiguration = ReturnType<typeof primaryConfiguration>;
// Practice may change independently of the verifier used by this installation.
function matchingInstallation(config: PrimaryConfiguration, origin: string) {
  const site = config.installations?.find(site => site.origin === origin);
  const route = config.routes.find(route => route.origin === origin);
  if (!site || !route) return;
  const { endpoint, binding, serviceId } = route;
  if (site.routeHash === hashJson({ origin, endpoint, binding, serviceId })) return site;
}

export function checkPrimaryRoutes(config: PrimaryConfiguration) {
  for (const site of config.installations ?? []) insist(matchingInstallation(config, site.origin), invalid);
}

function keyDocument(input: unknown) {
  return object(JSON.parse(text(input, 16384)));
}

function routeKeys(secrets: Record<string, unknown>, binding: string) {
  const pair = object(secrets[binding]);
  exact(pair, ["requestKey", "answerKey"]);
  const requestKey = text(pair.requestKey), answerKey = text(pair.answerKey);
  verifierKeys({ requestKey, answerKey });
  for (const [name, other] of Object.entries(secrets)) {
    if (name === binding || !other || typeof other !== "object") continue;
    const values = [Reflect.get(other, "requestKey"), Reflect.get(other, "answerKey")];
    insist(!values.includes(requestKey) && !values.includes(answerKey), invalid);
  }
  return { requestKey, answerKey };
}

// Provisioning requires the complete set. A running Worker only needs
// the keys for the selected operation.
export function primarySecrets(config: PrimaryConfiguration, input: unknown) {
  const keys = keyDocument(input);
  exact(keys, ["privateKey", "routes"]);
  const secrets = object(keys.routes);
  exact(secrets, config.routes.map(route => route.binding));
  const routes = config.routes.map(route => ({ ...route, ...routeKeys(secrets, route.binding) }));
  return { privateKey: keys.privateKey, routes };
}

export function primaryRuntime(config: PrimaryConfiguration, env: {
  HOSTED_PRIMARY_KEYS?: string;
  [key: `HNS_${string}`]: { fetch(url: string, init: RequestInit): Promise<Response> } | undefined;
}) {
  const { keyId, spki, routes } = config;
  const listed = (origin: string) => {
    if (config.installations?.some(site => site.origin === origin))
      insist(matchingInstallation(config, origin), "hns_verifier_unavailable", 503);
    return routes.some(route => route.origin === origin);
  };
  // Select from the public table even when custody is unavailable. Only
  // the private transport reads credentials, after selecting its route.
  const readInstallation = registrarInstallationTransport(routes.map(route => {
    let pair: ReturnType<typeof routeKeys> | undefined;
    const credentials = () => pair ??= routeKeys(object(keyDocument(env.HOSTED_PRIMARY_KEYS).routes), route.binding);
    return {
      kind: "hns-primary" as const, origin: route.origin, endpoint: route.endpoint,
      get requestKey() { return credentials().requestKey; },
      get answerKey() { return credentials().answerKey; },
      get binding() { return env[route.binding as `HNS_${string}`]; },
    };
  }));
  // A temporarily unavailable approval key must not lose a registration or
  // prevent retrieval of a previously signed approval.
  const primary = Object.freeze({
    listed,
    installation: (origin: string) => matchingInstallation(config, origin),
    practice: (origin: string) => routes.find(route => route.origin === origin)?.practice,
    async sign(body: object) {
      const keys = keyDocument(env.HOSTED_PRIMARY_KEYS);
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
