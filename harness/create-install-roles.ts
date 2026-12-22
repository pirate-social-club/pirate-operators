// Creates the four private keys of one new installation, once, straight into
// the secret store. Files and output carry role names, public identities and
// digests only. Nothing here can update, delete or retry a secret.
import { createPrivateKey, createPublicKey, generateKeyPairSync, timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { parseArgs } from "node:util";
import type { Address, Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { createJSON, hash, privateDirectory, safeId } from "../deploy/linux/backend-state.ts";
import { canonicalPublicKeyIdentity, readPrivateJSON, signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { canonical, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { infisicalEnvironment, infisicalTarget, infisicalUrl, type InfisicalTarget } from "../packages/community/infisical-target.ts";
import { managedDigest, requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import { managedPrefix } from "./managed-package.ts";

export const ROLES = ["managedInputs", "serviceIssuer", "moderationSigner", "recognitionSigner"] as const;
export type Role = typeof ROLES[number];
const ISSUERS: readonly Role[] = ["managedInputs", "serviceIssuer"];

const IDENTITIES = "role-identities";
const OUTCOME = "role-outcome";
const REQUEST_MS = 20_000;
const MAX_REPLY_BYTES = 65_536;

/** What the stock login helper passes to its CLI, plus the profile it selects.
 * Proxy, debug, loader and site settings would otherwise apply while keys are sent. */
const ENV_NAMES = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS", "INFISICAL_PROFILE"];

const codes = {
  environment: "roles_environment_refused",
  profile: "roles_profile_required",
  input: "roles_input_invalid",
  approval: "roles_approval_changed",
  claimed: "roles_already_claimed",
  store: "roles_store_unavailable",
  exists: "roles_name_exists",
  generate: "roles_generation_failed",
  record: "roles_record_unconfirmed",
  outcome: "roles_outcome_unconfirmed",
} as const;

export interface RoleLocation { secretPath: string; secretName: string }
export interface RolePlan {
  schema: "pirate.install-role-plan/2";
  prefix: string;
  projectId: string;
  automationProjectId: string;
  /** Where the keys are stored. Both are part of the approved digest. When a
   * field is absent the default site or environment is used. */
  siteUrl?: string;
  environment?: string;
  roles: Record<Role, RoleLocation & { keyId?: string }>;
}

/** Deliberately has no update or delete. */
export interface RoleStore {
  has(at: RoleLocation): Promise<boolean>;
  /** One attempt. Must reject unless a new secret was definitely created. */
  create(at: RoleLocation, value: string): Promise<void>;
  read(at: RoleLocation): Promise<{ value: string; version: number }>;
}

type Identity = { trust: TrustAnchor; publicKeyDigest: string; trustDigest: Hex } | { address: Address };
type RoleState = "verified" | "unconfirmed" | "not-attempted";

async function step<T>(code: string, run: () => T | Promise<T>): Promise<T> {
  // The original error may quote a request or a value, so it is never kept.
  try { return await run(); } catch { throw new CommunityError(code, 409); }
}

const matches = (value: unknown, pattern: RegExp) => {
  insist(typeof value === "string" && pattern.test(value), codes.input);
  return value;
};

export function parseRolePlan(value: unknown): RolePlan {
  const v = object(value), roles = object(v.roles);
  // An absent field stays absent, so the digest of an earlier plan is unchanged.
  const target = {
    ...("siteUrl" in v ? { siteUrl: infisicalUrl(v.siteUrl) } : {}),
    ...("environment" in v ? { environment: infisicalEnvironment(v.environment) } : {}),
  };
  exact(v, ["schema", "prefix", "projectId", "automationProjectId", ...Object.keys(target), "roles"]);
  exact(roles, ROLES);
  insist(v.schema === "pirate.install-role-plan/2", codes.input);
  // The same limits as managedFreshStackIdentity in managed-package.ts.
  const prefix = matches(v.prefix, /^pirate-[a-z0-9-]{1,48}(?![\s\S])/);
  insist(!prefix.startsWith(managedPrefix), codes.input);
  const project = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
  const projectId = matches(v.projectId, project), automationProjectId = matches(v.automationProjectId, project);
  insist(projectId !== automationProjectId, codes.input);

  const folder = "/services/" + prefix + "/bootstrap";
  const locations = new Set<string>(), keyIds = new Set<string>();
  const entries = ROLES.map((role) => {
    const at = object(roles[role]), issuer = ISSUERS.includes(role);
    exact(at, issuer ? ["secretPath", "secretName", "keyId"] : ["secretPath", "secretName"]);
    // The same location formats as launch-deploy.ts.
    const location = {
      secretPath: matches(at.secretPath, /^(?:\/[A-Za-z0-9_-]{1,128}){1,16}(?![\s\S])/),
      secretName: matches(at.secretName, /^[A-Z][A-Z0-9_]{0,127}(?![\s\S])/),
    };
    insist((location.secretPath + "/").startsWith(folder + "/"), codes.input);
    locations.add(location.secretPath + "/" + location.secretName);
    if (!issuer) return [role, location] as const;
    insist(typeof at.keyId === "string" && safeId(at.keyId), codes.input);
    keyIds.add(at.keyId);
    return [role, { ...location, keyId: at.keyId }] as const;
  });
  insist(locations.size === ROLES.length && keyIds.size === ISSUERS.length, codes.input);
  return { schema: v.schema, prefix, projectId, automationProjectId, ...target,
    roles: Object.fromEntries(entries) as RolePlan["roles"] };
}

/** Ed25519 keys are the base64 text of the stock PKCS8 DER key file. */
function generate(role: Role): string {
  if (!ISSUERS.includes(role)) return generatePrivateKey();
  const der = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" });
  try { return der.toString("base64"); } finally { der.fill(0); }
}

/** Derive the public identity from the exact text that will be stored, using
 * the checks its stock consumer applies. */
function identify(value: string, keyId: string | undefined): Identity {
  if (keyId === undefined) {
    // The URL only selects the public fixture key refusal. Nothing is contacted.
    const account = requireDedicatedManagedSigner(managedDigest(value), "https://unused.invalid");
    return { address: account.address.toLowerCase() as Address };
  }
  const der = Buffer.from(value, "base64");
  try {
    const key = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
    const trust = { keyId, spki: key.export({ format: "der", type: "spki" }).toString("base64") };
    signRecord({ schema: "pirate.install-role-check/1" }, trust, der);
    return { trust, publicKeyDigest: canonicalPublicKeyIdentity(trust), trustDigest: hashJson(trust) };
  } finally { der.fill(0); }
}

const sameHash = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a), "hex"), Buffer.from(hash(b), "hex"));

export async function createInstallRoles(
  request: { plan: string; approval: string; output: string },
  open: (projectId: string, target: InfisicalTarget) => Promise<RoleStore>,
) {
  const { approval, output } = request;
  const plan = await step(codes.input, async () => {
    const raw = await readPrivateJSON<unknown>(request.plan), parsed = parseRolePlan(raw);
    insist(canonical(parsed) === canonical(raw), codes.input);
    await privateDirectory(output);
    return parsed;
  });
  insist(hashJson(plan) === approval, codes.approval, 409);
  insist((await step(codes.input, () => readdir(output))).length === 0, codes.claimed, 409);

  const store = await step(codes.store, () => open(plan.projectId, infisicalTarget(plan.siteUrl, plan.environment)));
  for (const role of ROLES)
    insist(await step(codes.store, () => store.has(plan.roles[role])) === false, codes.exists, 409);

  const keys = await step(codes.generate, () => ROLES.map((role) => {
    const value = generate(role);
    return { role, value, identity: identify(value, plan.roles[role].keyId) };
  }));

  // Saved before the first create, so an interrupted run still shows which
  // public identity belongs to each role. It also claims the output directory.
  const identities = await step(codes.record, () => createJSON(output, IDENTITIES, {
    schema: "pirate.install-role-identities/1", approval,
    roles: Object.fromEntries(keys.map(({ role, identity }) => [role, identity])),
  }));

  const states = Object.fromEntries(ROLES.map((role) => [role, "not-attempted"])) as Record<Role, RoleState>;
  let verified = false;
  try {
    for (const { role, value } of keys) {
      const at = plan.roles[role];
      states[role] = "unconfirmed";
      await store.create(at, value);
      const saved = await store.read(at);
      // A higher version would mean that an existing secret was replaced.
      insist(saved.version === 1 && sameHash(saved.value, value), codes.outcome);
      states[role] = "verified";
    }
    verified = true;
  } catch { /* Stop at the first failure. The states below show where. */ }

  const outcome = await step(codes.record, () => createJSON(output, OUTCOME, {
    schema: "pirate.install-role-outcome/1", approval, identitiesSha256: identities.sha256,
    state: verified ? "verified" : "unconfirmed", roles: states,
  }));
  insist(verified, codes.outcome, 409);
  return { action: "create-install-roles", approval, identitiesSha256: identities.sha256, outcomeSha256: outcome.sha256 };
}

/** The part of the installed SDK used here. Its createSecret is left out because
 * the SDK repeats a failed POST. */
export interface RoleSdk {
  auth(): { getAccessToken(): string | null };
  secrets(): {
    listSecrets(options: {
      projectId: string; environment: string; secretPath: string; viewSecretValue: boolean;
      recursive: boolean; includeImports: boolean; expandSecretReferences: boolean;
    }): Promise<unknown>;
    getSecret(options: {
      projectId: string; environment: string; secretPath: string; secretName: string;
      viewSecretValue: boolean; includeImports: boolean; expandSecretReferences: boolean;
    }): Promise<unknown>;
  };
}

/** Must send the request once and follow no redirect. */
export type PostOnce = (url: string, headers: Record<string, string>, body: string) =>
  Promise<{ status: number; body: string }>;

/** node:https neither follows redirects nor resends. fetch can resend a 421. */
export const postOnce: PostOnce = (url, headers, body) => new Promise((resolve, reject) => {
  const request = httpsRequest(url, {
    method: "POST", agent: false, signal: AbortSignal.timeout(REQUEST_MS),
    headers: { ...headers, "content-length": Buffer.byteLength(body) },
  }, (response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) response.destroy(new Error("reply_too_large"));
      else chunks.push(chunk);
    });
    response.on("error", reject);
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
  });
  request.on("error", reject);
  request.end(body);
});

/** The server must refuse an existing name. USAGE.md lists what is unproven.
 * Only tests supply another post. The command always uses postOnce. */
export function infisicalRoleStore(sdk: RoleSdk, projectId: string, post: PostOnce,
  { siteUrl, environment }: InfisicalTarget = infisicalTarget()): RoleStore {
  const scope = { projectId, environment }, direct = { includeImports: false, expandSecretReferences: false };
  return {
    async has({ secretPath, secretName }) {
      const { secrets } = object(await sdk.secrets().listSecrets({
        ...scope, ...direct, secretPath, viewSecretValue: false, recursive: false,
      }));
      insist(Array.isArray(secrets), codes.store);
      return secrets.some((item) => {
        insist(typeof item?.secretKey === "string", codes.store);
        return item.secretKey === secretName;
      });
    },
    async create({ secretPath, secretName }, secretValue) {
      const token = sdk.auth().getAccessToken();
      insist(token, codes.store);
      const { status, body } = await post(siteUrl + "/api/v4/secrets/" + secretName, {
        authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json",
      }, JSON.stringify({ ...scope, secretPath, type: "shared", secretValue }));
      insist(status === 200, codes.outcome);
      // A change held for approval also answers 200, without a new secret.
      const reply = object(JSON.parse(body));
      insist(!("approval" in reply), codes.outcome);
      const secret = object(reply.secret);
      insist(secret.secretKey === secretName && secret.version === 1, codes.outcome);
    },
    async read({ secretPath, secretName }) {
      const item = object(await sdk.secrets().getSecret({
        ...scope, ...direct, secretPath, secretName, viewSecretValue: true,
      }));
      // The same record checks as the launch-deploy.ts reader.
      const projects = ["workspaceId", "workspace"].filter((key) => key in item);
      insist(item.secretKey === secretName && item.environment === environment && item.secretPath === secretPath &&
        item.type === "shared" && projects.length > 0 && projects.every((key) => item[key] === projectId) &&
        !item.secretValueHidden && typeof item.secretValue === "string" && typeof item.version === "number", codes.store);
      return { value: item.secretValue, version: item.version };
    },
  };
}

async function main() {
  process.umask(0o077);
  insist(Object.keys(process.env).every((name) => ENV_NAMES.includes(name)), codes.environment);
  // With no profile the login helper would pick the only signed-in user itself.
  const profile = process.env.INFISICAL_PROFILE;
  insist(profile && profile.trim() === profile && profile.length <= 512 && !/[\x00-\x1f]/.test(profile), codes.profile);
  const request = await step(codes.input, () => {
    const { values } = parseArgs({ options: {
      plan: { type: "string" }, approval: { type: "string" }, output: { type: "string" },
    } });
    const { plan, approval, output } = values;
    insist(plan && approval && output, codes.input);
    return { plan, approval, output };
  });
  return createInstallRoles(request, async (projectId, target) => infisicalRoleStore(await preflightManagedInfisicalGate({
    env: { ...process.env, INFISICAL_AUTH_MODE: "cli", INFISICAL_SITE_URL: target.siteUrl },
  }), projectId, postOnce, target));
}

if (import.meta.main) {
  main().then((result) => process.stdout.write(JSON.stringify(result) + "\n")).catch((error) => {
    const known: readonly string[] = Object.values(codes);
    const code = error instanceof CommunityError && known.includes(error.code) ? error.code : "roles_failed";
    process.stderr.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  });
}
