import { checkPrimaryRoutes, primaryConfiguration, primaryRuntime, type PrimaryConfiguration } from "./hosted-primary-runtime.ts";
import { createPublicClient, http, type Hex } from "viem";
import { readRetryingFetch } from "../packages/community/chain.ts";
import { requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";
import { canonical, exact, hashText, insist, object } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { ownHostedSchemaContext, type HostedSchemaContext } from "../packages/community/hosted-enrollment-store.ts";
import type { HostedRuntime, HostedSigner } from "../packages/community/hosted-topup-chain.ts";

export interface HostedCommunityConfiguration {
  schema: "pirate.hosted-community-runtime/1";
  policy: ReturnType<typeof policyDocument>;
  rpcUrl: string;
  configurationGateway: string;
  schemaContext: HostedSchemaContext;
  primary?: PrimaryConfiguration;
}
type PrimaryEnv = Parameters<typeof primaryRuntime>[1];
export interface HostedCommunityEnv extends PrimaryEnv {
  DB: D1Database;
  HOSTED_COMMUNITY_PROFILE: "hosted-enrollment";
  HOSTED_COMMUNITY_CONFIGURATION_JSON: string;
  HOSTED_COMMUNITY_CONFIGURATION_SHA256: string;
  HOSTED_REGISTRAR_PRIVATE_KEY?: string;
  /** Unix seconds, written beside the key when registration is opened. The key
   * is not used from this second on, nor without it. */
  HOSTED_REGISTRAR_UNTIL?: string;
  HOSTED_FUNDER_PRIVATE_KEY?: string;
}
export function hostedCommunityConfiguration(input: unknown): Readonly<HostedCommunityConfiguration> {
  const config = parseConfiguration(input);
  if (config.primary) checkPrimaryRoutes(config.primary);
  return config;
}

// Refuse inconsistent packages above. If a running table loses a row, keep
// ordinary sites and saved replies available and refuse new checks per site.
function parseConfiguration(input: unknown): Readonly<HostedCommunityConfiguration> {
  const value = object(structuredClone(input));
  exact(value, ["schema", "policy", "rpcUrl", "configurationGateway", "schemaContext", ...("primary" in value ? ["primary"] : [])]);
  const schemaContext = ownHostedSchemaContext(value.schemaContext);
  insist(schemaContext.migrations.length === ("primary" in value ? 2 : 1), "hosted_schema_mismatch", 503);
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
  return Object.freeze({ schema: "pirate.hosted-community-runtime/1", policy: Object.freeze(policyDocument(policy)),
    rpcUrl: endpoint(value.rpcUrl, false), configurationGateway: endpoint(value.configurationGateway, true),
    schemaContext, ...("primary" in value ? { primary: primaryConfiguration(value.primary) } : {}) });
}
/** Request-owned ports. Public role identity never requires a current effect key.
 * A role secret is read/decoded only to sign or to check that signing is
 * possible, never returned or logged. */
export function configuredHostedRuntime(env: HostedCommunityEnv): HostedRuntime {
  insist(env.HOSTED_COMMUNITY_PROFILE === "hosted-enrollment" && typeof env.HOSTED_COMMUNITY_CONFIGURATION_JSON === "string" &&
    env.HOSTED_COMMUNITY_CONFIGURATION_JSON.length <= 256 * 1024 &&
    /^0x[0-9a-f]{64}(?![\s\S])/.test(env.HOSTED_COMMUNITY_CONFIGURATION_SHA256) &&
    hashText(env.HOSTED_COMMUNITY_CONFIGURATION_JSON) === env.HOSTED_COMMUNITY_CONFIGURATION_SHA256,
    "hosted_configuration_unavailable", 503);
  let config: Readonly<HostedCommunityConfiguration>;
  try { config = parseConfiguration(JSON.parse(env.HOSTED_COMMUNITY_CONFIGURATION_JSON)); }
  catch { insist(false, "hosted_configuration_unavailable", 503); }
  const policy = parsePolicyDocument(config.policy);
  insist(env.DB && typeof env.DB.prepare === "function", "hosted_database_unavailable", 503);
  const signer = (role: "registrar" | "funder"): HostedSigner => {
    const selected = () => role === "registrar" ? env.HOSTED_REGISTRAR_PRIVATE_KEY : env.HOSTED_FUNDER_PRIVATE_KEY;
    // Keep the deadline paired with this request's registrar through both
    // availability and signing. Decode only canonical ten-digit wire seconds.
    const opening = role === "registrar" ? env.HOSTED_REGISTRAR_UNTIL : undefined;
    const inTime = () => {
      if (role === "funder") return;
      insist(typeof opening === "string" && /^[1-9][0-9]{9}(?![\s\S])/.test(opening) &&
        env.HOSTED_REGISTRAR_UNTIL === opening, "hosted_effect_key_unavailable", 503);
      const until = Number(opening);
      insist(Number.isSafeInteger(until) && Date.now() < until * 1000, "hosted_effect_key_unavailable", 503);
      return until;
    };
    const usable = () => {
      const secret = selected();
      inTime();
      insist(typeof secret === "string" && /^0x[0-9a-fA-F]{64}(?![\s\S])/.test(secret), "hosted_effect_key_unavailable", 503);
      const account = requireDedicatedManagedSigner(secret.toLowerCase() as Hex, config.rpcUrl);
      insist(account.address.toLowerCase() === policy[role], "hosted_effect_key_mismatch", 503);
      return { account, assertUnchanged: () => {
        const until = inTime();
        insist(selected() === secret &&
          env.HOSTED_COMMUNITY_CONFIGURATION_SHA256 === hashText(canonical(config)), "hosted_effect_binding_changed", 503);
        return until;
      } };
    };
    return Object.freeze<HostedSigner>({
      address: policy[role],
      async assertCanSign() { return usable().assertUnchanged(); },
      async signTransaction(transaction) {
        const frozen = Object.freeze({ ...transaction });
        const { account, assertUnchanged } = usable();
        const raw = await account.signTransaction(frozen);
        assertUnchanged();
        return raw;
      },
    });
  };
  return { db: env.DB, policy, schemaContext: config.schemaContext,
    ...(config.primary ? primaryRuntime(config.primary, env) : {}),
    client: createPublicClient({ transport: http(config.rpcUrl, { retryCount: 0, timeout: 10000, fetchOptions: { redirect: "manual" }, fetchFn: readRetryingFetch() }) }),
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
