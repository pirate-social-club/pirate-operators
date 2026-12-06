import { createPublicClient, http, type Hex } from "viem";
import { requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";
import { canonical, exact, hashText, insist, integer, object, text } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { ownHostedSchemaContext, type HostedSchemaContext } from "../packages/community/hosted-enrollment-store.ts";
import type { HostedRuntime, HostedSigner } from "../packages/community/hosted-topup-chain.ts";
import { publicClientEnsReader, type HostedEnsConfiguration } from "./hosted-ens-verification.ts";
import { address } from "../packages/community/manifest-core.ts";

export interface HostedCommunityConfiguration {
  schema: "pirate.hosted-community-runtime/1";
  policy: ReturnType<typeof policyDocument>;
  rpcUrl: string;
  configurationGateway: string;
  schemaContext: HostedSchemaContext;
  ens?: HostedEnsConfiguration & { rpcUrl: string };
}
export interface HostedCommunityEnv {
  DB: D1Database;
  HOSTED_COMMUNITY_PROFILE: "hosted-enrollment";
  HOSTED_COMMUNITY_CONFIGURATION_JSON: string;
  HOSTED_COMMUNITY_CONFIGURATION_SHA256: string;
  HOSTED_REGISTRAR_PRIVATE_KEY?: string;
  HOSTED_FUNDER_PRIVATE_KEY?: string;
}
export function hostedCommunityConfiguration(input: unknown): Readonly<HostedCommunityConfiguration> {
  const value = object(structuredClone(input));
  exact(value, ["schema", "policy", "rpcUrl", "configurationGateway", "schemaContext",
    ...(Object.hasOwn(value, "ens") ? ["ens"] : [])]);
  insist(value.schema === "pirate.hosted-community-runtime/1", "hosted_configuration_unavailable", 503);
  const policy = parsePolicyDocument(value.policy);
  const endpoint = (raw: unknown, gateway: boolean) => {
    insist(typeof raw === "string" && raw.length <= 2048 && !/[\x00-\x20\x7f\u2028\u2029]/.test(raw), "hosted_transport_unavailable", 503);
    const url = new URL(raw);
    insist(!url.username && !url.password && !url.search && !url.hash && url.href === raw &&
      (url.protocol === "https:" || policy.deployment.chainId === 31337 && url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port) &&
      (!gateway || url.pathname.endsWith("/")), "hosted_transport_unavailable", 503);
    return raw;
  };
  let ens: (HostedEnsConfiguration & { rpcUrl: string }) | undefined;
  if (Object.hasOwn(value, "ens")) {
    const row = object(value.ens);
    exact(row, Object.hasOwn(row, "universalResolver")
      ? ["registry", "universalResolver", "chainId", "rpcUrl", "assignmentTrust", "maxAssignmentAgeSeconds", "maxBlockAgeSeconds"]
      : ["registry", "chainId", "rpcUrl", "assignmentTrust", "maxAssignmentAgeSeconds", "maxBlockAgeSeconds"]);
    const trust = object(row.assignmentTrust);
    exact(trust, ["keyId", "spki"]);
    ens = Object.freeze({
      registry: address(row.registry),
      ...(Object.hasOwn(row, "universalResolver") ? { universalResolver: address(row.universalResolver) } : {}),
      chainId: integer(row.chainId, 1, 2 ** 31 - 1),
      rpcUrl: endpoint(row.rpcUrl, false),
      assignmentTrust: Object.freeze({ keyId: text(trust.keyId, 128), spki: text(trust.spki, 4096) }),
      maxAssignmentAgeSeconds: integer(row.maxAssignmentAgeSeconds, policy.challengeSeconds, 31 * 24 * 3600),
      maxBlockAgeSeconds: integer(row.maxBlockAgeSeconds, 30, 24 * 3600),
    });
  }
  return Object.freeze({ schema: "pirate.hosted-community-runtime/1", policy: Object.freeze(policyDocument(policy)),
    rpcUrl: endpoint(value.rpcUrl, false), configurationGateway: endpoint(value.configurationGateway, true),
    schemaContext: ownHostedSchemaContext(value.schemaContext), ...(ens ? { ens } : {}) });
}
/** Request-owned ports. Public role identity never requires a current effect key.
 * A role secret is read/decoded only inside signing, never returned or logged. */
export function configuredHostedRuntime(env: HostedCommunityEnv): HostedRuntime {
  insist(env.HOSTED_COMMUNITY_PROFILE === "hosted-enrollment" && typeof env.HOSTED_COMMUNITY_CONFIGURATION_JSON === "string" &&
    env.HOSTED_COMMUNITY_CONFIGURATION_JSON.length <= 256 * 1024 &&
    /^0x[0-9a-f]{64}(?![\s\S])/.test(env.HOSTED_COMMUNITY_CONFIGURATION_SHA256) &&
    hashText(env.HOSTED_COMMUNITY_CONFIGURATION_JSON) === env.HOSTED_COMMUNITY_CONFIGURATION_SHA256,
    "hosted_configuration_unavailable", 503);
  let config: Readonly<HostedCommunityConfiguration>;
  try { config = hostedCommunityConfiguration(JSON.parse(env.HOSTED_COMMUNITY_CONFIGURATION_JSON)); }
  catch { insist(false, "hosted_configuration_unavailable", 503); }
  const policy = parsePolicyDocument(config.policy);
  insist(env.DB && typeof env.DB.prepare === "function", "hosted_database_unavailable", 503);
  const signer = (role: "registrar" | "funder"): HostedSigner => Object.freeze<HostedSigner>({
    address: policy[role],
    async signTransaction(transaction) {
      const frozen = Object.freeze({ ...transaction });
      const secret = role === "registrar" ? env.HOSTED_REGISTRAR_PRIVATE_KEY : env.HOSTED_FUNDER_PRIVATE_KEY;
      insist(typeof secret === "string" && /^0x[0-9a-fA-F]{64}(?![\s\S])/.test(secret), "hosted_effect_key_unavailable", 503);
      const account = requireDedicatedManagedSigner(secret.toLowerCase() as Hex, config.rpcUrl);
      insist(account.address.toLowerCase() === policy[role], "hosted_effect_key_mismatch", 503);
      const raw = await account.signTransaction(frozen);
      insist((role === "registrar" ? env.HOSTED_REGISTRAR_PRIVATE_KEY : env.HOSTED_FUNDER_PRIVATE_KEY) === secret &&
        env.HOSTED_COMMUNITY_CONFIGURATION_SHA256 === hashText(canonical(config)), "hosted_effect_binding_changed", 503);
      return raw;
    },
  });
  const ens = config.ens === undefined ? undefined : {
    config: Object.freeze({
      registry: config.ens.registry,
      ...(config.ens.universalResolver ? { universalResolver: config.ens.universalResolver } : {}),
      chainId: config.ens.chainId,
      assignmentTrust: config.ens.assignmentTrust,
      maxAssignmentAgeSeconds: config.ens.maxAssignmentAgeSeconds,
      maxBlockAgeSeconds: config.ens.maxBlockAgeSeconds,
    }),
    // Offchain resolution is explicitly disabled: a CCIP-read lookup would
    // introduce gateway egress and evidence semantics this verifier does not
    // review, so any resolver requiring it reverts and stays fail-closed.
    reader: publicClientEnsReader(createPublicClient({ ccipRead: false, transport: http(config.ens.rpcUrl, { retryCount: 0, timeout: 10000, fetchOptions: { redirect: "manual" } }) })),
  };
  return { db: env.DB, policy, schemaContext: config.schemaContext, ...(ens ? { ens } : {}),
    client: createPublicClient({ transport: http(config.rpcUrl, { retryCount: 0, timeout: 10000, fetchOptions: { redirect: "manual" } }) }),
    now: () => Math.floor(Date.now() / 1000), registrar: signer("registrar"), funder: signer("funder"),
    readConfiguration: async uri => {
      insist(/^ipfs:\/\/[a-zA-Z0-9]+(?![\s\S])/.test(uri) && uri.length <= 256, "configuration_pin_unavailable", 503);
      const url = new URL(uri.slice(7), config.configurationGateway);
      insist(url.href.startsWith(config.configurationGateway) && url.origin === new URL(config.configurationGateway).origin, "configuration_pin_unavailable", 503);
      const response = await fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(10000) });
      insist(response.ok, "configuration_pin_unavailable", 503);
      return response;
    } };
}
