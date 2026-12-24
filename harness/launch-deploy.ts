// Proposal r2 for review. Starts the stock fresh managed deploy once, and no
// other action. Secrets are read by name into memory and passed only to that child.
import { execFile } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import type { Hex } from "viem";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { preflightManagedInfisicalGate } from "../harness/managed-gate-lifetime.ts";
import { loadManagedWeb2Package, validateManagedWeb2Plan, type LoadedManagedWeb2Package, type ManagedWeb2PlanSummary } from "../harness/managed-web2-operations.ts";
import { bytes32, canonical, CommunityError, exact, hashJson, insist, integer, object, text } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { infisicalEnvironment, infisicalUrl } from "../packages/community/infisical-target.ts";
import { managedDigest, requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";

/** The stock child refuses a deadline further away than this. */
const WINDOW_MS = 900_000;
/** Extra time for a child that is already creating. The stock child checks its
 * own deadline immediately before it applies, so this cannot start creation late. */
const CHILD_GRACE_MS = 600_000;
/** The token must stay valid until the child would be stopped, plus a margin. */
const TOKEN_MARGIN_MS = CHILD_GRACE_MS + 30_000;
const CLAIM = "bootstrap-dispatch";
const OUTCOME = "bootstrap-outcome";

/** Every secret the stock deploy requires, by its child variable name. */
export const SECRET_ROLES = [
  "CLOUDFLARE_API_TOKEN", "PIRATE_WIZARD_STATE_PASSWORD", "MODERATION_SIGNER_PRIVATE_KEY",
  "RECOGNITION_SIGNER_PRIVATE_KEY", "ACRCLOUD_ACCESS_KEY", "ACRCLOUD_ACCESS_SECRET", "ACRCLOUD_CATALOG_TOKEN",
] as const;
export type SecretRole = typeof SECRET_ROLES[number];

const codes = {
  input: "bootstrap_input_invalid",
  approval: "bootstrap_approval_changed",
  target: "bootstrap_target_changed",
  intent: "bootstrap_change_intent_changed",
  state: "bootstrap_fresh_state_required",
  expired: "bootstrap_approval_expired",
  secret: "bootstrap_secret_unavailable",
  token: "bootstrap_token_unverified",
  used: "bootstrap_already_claimed",
  journal: "bootstrap_claim_unconfirmed",
  unknown: "bootstrap_outcome_unknown",
} as const;

export interface SecretLocator { projectId: string; environment: string; secretPath: string; secretName: string }

/** The public document that the reviewer approves by digest. */
export interface BootstrapPlan {
  schema: "pirate.managed-bootstrap-plan/1";
  operation: "deploy";
  config: string;
  commitment: Hex;
  planDigest: Hex;
  target: {
    accountId: string; bootstrapTokenId: string; prefix: string;
    profileHash: Hex; packageDir: string; stateDir: string; bindingDigest: Hex;
  };
  /** The last time creation may start. The child may finish after it. */
  validUntilMs: number;
  secrets: {
    siteUrl: string; projectId: string; automationProjectId: string; environment: string;
    locations: Record<SecretRole, { secretPath: string; secretName: string }>;
  };
}

export interface BootstrapRequest { plan: string; approval: string; commitment: string }

export interface ChildResult {
  /** True only for exit status zero. */
  ok: boolean;
  /** False when the child was killed or its exit was not observed. */
  exited: boolean;
  stdout: string;
  stderr: string;
}

export interface BootstrapPorts {
  now(): number;
  /** Open one secret session. The returned reader gives a value for one locator. */
  open(siteUrl: string): Promise<(locator: SecretLocator) => Promise<string>>;
  verify(url: string, options: RequestInit): Promise<Response>;
  /** Run the stock deploy command once. Must never retry. */
  dispatch(config: string, commitment: Hex, env: Record<string, string>, timeoutMs: number): Promise<ChildResult>;
}

async function step<T>(code: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch { throw new CommunityError(code, 409); }
}

const matches = (value: unknown, pattern: RegExp) => {
  insist(typeof value === "string" && pattern.test(value), codes.input);
  return value;
};

export function parseBootstrapPlan(value: unknown): BootstrapPlan {
  const v = object(value), target = object(v.target), secrets = object(v.secrets), locations = object(secrets.locations);
  exact(v, ["schema", "operation", "config", "commitment", "planDigest", "target", "validUntilMs", "secrets"]);
  exact(target, ["accountId", "bootstrapTokenId", "prefix", "profileHash", "packageDir", "stateDir", "bindingDigest"]);
  exact(secrets, ["siteUrl", "projectId", "automationProjectId", "environment", "locations"]);
  exact(locations, SECRET_ROLES);
  insist(v.schema === "pirate.managed-bootstrap-plan/1" && v.operation === "deploy", codes.input);
  const id = /^[a-f0-9]{32}(?![\s\S])/, path = /^\/[^\x00-\x1f]{1,4095}(?![\s\S])/;
  const seen = new Set<string>();
  const entries = SECRET_ROLES.map((role) => {
    const at = object(locations[role]);
    exact(at, ["secretPath", "secretName"]);
    const location = {
      secretPath: matches(at.secretPath, /^(?:\/[A-Za-z0-9_-]{1,128}){1,16}(?![\s\S])/),
      secretName: matches(at.secretName, /^[A-Z][A-Z0-9_]{0,127}(?![\s\S])/),
    };
    seen.add(location.secretPath + "/" + location.secretName);
    return [role, location] as const;
  });
  insist(seen.size === SECRET_ROLES.length, codes.input);
  return {
    schema: v.schema, operation: v.operation, config: matches(v.config, path),
    commitment: bytes32(v.commitment), planDigest: bytes32(v.planDigest),
    target: {
      accountId: matches(target.accountId, id), bootstrapTokenId: matches(target.bootstrapTokenId, id),
      prefix: text(target.prefix, 128), profileHash: bytes32(target.profileHash),
      packageDir: matches(target.packageDir, path), stateDir: matches(target.stateDir, path),
      bindingDigest: bytes32(target.bindingDigest),
    },
    validUntilMs: integer(v.validUntilMs, 1, Number.MAX_SAFE_INTEGER),
    secrets: {
      siteUrl: infisicalUrl(secrets.siteUrl),
      projectId: matches(secrets.projectId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/),
      automationProjectId: matches(secrets.automationProjectId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/),
      environment: infisicalEnvironment(secrets.environment),
      locations: Object.fromEntries(entries) as BootstrapPlan["secrets"]["locations"],
    },
  };
}

/** The existing-only launcher has fixed locations (harness/managed-machine.ts).
 * Give it the site and environment of this plan.
 * Deploy must use the same state password and catalog token, or no later action
 * can read the state. The create token must stay out of that launcher's folder. */
function sharedCustody({ target, secrets }: BootstrapPlan) {
  const { locations } = secrets;
  insist(secrets.projectId !== secrets.automationProjectId, codes.target);
  const folder = "/services/" + target.prefix + "/automation";
  for (const role of ["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"] as const)
    insist(locations[role].secretPath === folder && locations[role].secretName === role, codes.target);
  insist(!(locations.CLOUDFLARE_API_TOKEN.secretPath + "/").startsWith(folder + "/"), codes.target);
}

/** Read the approved plan, then prove that the config, package and saved stock
 * intent are the ones it names. Local files only. */
async function reviewed(request: BootstrapRequest): Promise<{ plan: BootstrapPlan; loaded: LoadedManagedWeb2Package }> {
  const plan = await step(codes.input, async () => {
    const raw = await readPrivateJSON<unknown>(request.plan), parsed = parseBootstrapPlan(raw);
    insist(canonical(parsed) === canonical(raw), codes.input);
    return parsed;
  });
  insist(hashJson(plan) === request.approval && plan.commitment === request.commitment, codes.approval, 409);
  const { target } = plan;
  await step(codes.target, async () => {
    const config = object(await readPrivateJSON<unknown>(plan.config));
    insist(hashJson(config) === plan.commitment, codes.target);
    insist(config.bootstrapTokenId !== config.cloudTokenId, codes.target);
    for (const key of ["accountId", "bootstrapTokenId", "profileHash", "packageDir", "stateDir"] as const)
      insist(config[key] === target[key], codes.target);
    insist(object(config.custody).bindingDigest === target.bindingDigest, codes.target);
    sharedCustody(plan);
    await privateDirectory(target.packageDir);
    await privateDirectory(target.stateDir);
  });
  await freshState(target.stateDir);
  const loaded = await step(codes.intent, async () => {
    const loaded = await loadManagedWeb2Package(target.packageDir, target.profileHash);
    insist(loaded.profile.prefix === target.prefix && hashJson(loaded.recognition.binding) === target.bindingDigest, codes.intent);
    // installation.json was written by the stock intent action.
    const saved = object(await readPrivateJSON<unknown>(join(target.stateDir, "installation.json")));
    exact(saved, ["commitment", "planDigest", "plan"]);
    const change = object(saved.plan) as unknown as ManagedWeb2PlanSummary;
    const { planDigest } = validateManagedWeb2Plan(loaded, change);
    insist(saved.commitment === plan.commitment && saved.planDigest === plan.planDigest &&
      planDigest === plan.planDigest && change.resources.every((entry) => entry.action === "create"), codes.intent);
    return loaded;
  });
  return { plan, loaded };
}

/** Only the two files left by custody review and intent may be present. */
async function freshState(stateDir: string) {
  const entries = await step(codes.state, () => readdir(stateDir));
  insist(!entries.includes(CLAIM + ".json"), codes.used, 409);
  insist(canonical(entries.sort()) === canonical(["catalog-custody.json", "installation.json"]), codes.state, 409);
}

async function readSecrets(plan: BootstrapPlan, ports: BootstrapPorts) {
  return step(codes.secret, async () => {
    const { siteUrl, projectId, automationProjectId, environment, locations } = plan.secrets;
    const read = await ports.open(siteUrl);
    const values = {} as Record<SecretRole, string>;
    // Read beside each other. All have ended before one refusal is reported.
    const reads = await Promise.allSettled(SECRET_ROLES.map(async role => {
      const shared = role === "PIRATE_WIZARD_STATE_PASSWORD" || role === "ACRCLOUD_CATALOG_TOKEN";
      const value = await read({ projectId: shared ? automationProjectId : projectId, environment, ...locations[role] });
      insist(typeof value === "string" && value.length > 0 && value.length <= 16_384 &&
        value.trim() === value && !/[\x00-\x1f]/.test(value), codes.secret);
      values[role] = value;
    }));
    for (const read of reads) if (read.status === "rejected") throw read.reason;
    insist(Buffer.byteLength(values.PIRATE_WIZARD_STATE_PASSWORD) >= 32, codes.secret);
    return values;
  });
}

/** The same signer comparison as the stock deploy, made before the claim so a
 * wrong key cannot spend it. Neither the key nor the address is reported. */
async function checkSigners(loaded: LoadedManagedWeb2Package, secrets: Record<SecretRole, string>) {
  await step(codes.secret, async () => {
    insist(loaded.publishing.registrations.length === 1, codes.secret);
    const r = loaded.publishing.registrations[0]!.body;
    const expected = [
      ["MODERATION_SIGNER_PRIVATE_KEY", parsePlan(r.registrationOriginal.plan).config.policies.moderationSigner],
      ["RECOGNITION_SIGNER_PRIVATE_KEY", loaded.recognition.profile.signer],
    ] as const;
    for (const [role, address] of expected) {
      const account = requireDedicatedManagedSigner(managedDigest(secrets[role]), r.deployment.rpcUrl);
      insist(account.address.toLowerCase() === address, codes.secret);
    }
  });
}

/** Proves identity and lifetime. It does not prove permission to create. */
async function verifyToken(plan: BootstrapPlan, token: string, deadline: number, ports: BootstrapPorts) {
  await step(codes.token, async () => {
    const response = await ports.verify(
      "https://api.cloudflare.com/client/v4/accounts/" + plan.target.accountId + "/tokens/verify", {
        method: "GET", headers: { authorization: "Bearer " + token, accept: "application/json" },
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
      });
    insist(response.status === 200 && !response.redirected, codes.token);
    const body = object(await response.json()), item = object(body.result);
    insist(body.success === true && Array.isArray(body.errors) && !body.errors.length &&
      item.status === "active" && item.id === plan.target.bootstrapTokenId &&
      (item.not_before === undefined || item.not_before === null ||
        (typeof item.not_before === "string" && Date.parse(item.not_before) <= ports.now())) &&
      typeof item.expires_on === "string" && Date.parse(item.expires_on) > deadline + TOKEN_MARGIN_MS, codes.token);
  });
}

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** The stock CLI writes one sanitized code. Anything else is discarded. */
function stockCode(stderr: string) {
  try {
    const value = object(JSON.parse(stderr));
    exact(value, ["error"]);
    return typeof value.error === "string" && /^[a-z0-9_]{1,80}(?![\s\S])/.test(value.error) ? value.error : null;
  } catch { return null; }
}

export type RefusalReason = "child_killed" | "nonzero_exit" | "stderr_not_empty" |
  "stdout_not_single_json_line" | "receipt_mismatch";

/** Null only for the exact receipt. Otherwise the first structural check that
 * failed, as a fixed code that never includes any child output. */
export function refusalReason(child: ChildResult, commitment: Hex): RefusalReason | null {
  if (!child.exited) return "child_killed";
  if (!child.ok) return "nonzero_exit";
  if (child.stderr) return "stderr_not_empty";
  let value: unknown;
  try { value = JSON.parse(child.stdout); } catch { return "stdout_not_single_json_line"; }
  try {
    const receipt = object(value);
    exact(receipt, ["action", "commitment"]);
    return receipt.action === "deploy" && receipt.commitment === commitment ? null : "receipt_mismatch";
  } catch { return "receipt_mismatch"; }
}

export async function launchBootstrapDeploy(request: BootstrapRequest, ports: BootstrapPorts) {
  const { plan, loaded } = await reviewed(request);
  const { target, commitment, planDigest } = plan;
  insist(ports.now() + WINDOW_MS <= plan.validUntilMs, codes.expired, 409);
  const secrets = await readSecrets(plan, ports);
  await checkSigners(loaded, secrets);

  // Start the window after the secret reads, so the child gets nearly all of it.
  const start = ports.now(), deadline = start + WINDOW_MS;
  insist(deadline <= plan.validUntilMs, codes.expired, 409);
  await verifyToken(plan, secrets.CLOUDFLARE_API_TOKEN, deadline, ports);
  const env: Record<string, string> = {
    ...secrets,
    CLOUDFLARE_ACCOUNT_ID: target.accountId,
    PIRATE_BOOTSTRAP_TOKEN_ID: target.bootstrapTokenId,
    PIRATE_BOOTSTRAP_PLAN_DIGEST: planDigest,
    PIRATE_BOOTSTRAP_COMMITMENT: commitment,
    PIRATE_BOOTSTRAP_DEADLINE_MS: String(deadline),
  };

  // Nothing above has an effect. Recheck the local inputs after the slow reads.
  insist(canonical((await reviewed(request)).plan) === canonical(plan), codes.approval, 409);
  const claimedAt = ports.now();
  insist(claimedAt >= start && claimedAt < deadline, codes.expired, 409);

  // This durable exclusive file is the only permission to dispatch. stateDir is
  // inside the commitment, so another directory cannot supply a second claim.
  try {
    await createJSON(target.stateDir, CLAIM, {
      schema: "pirate.managed-bootstrap-dispatch/1", operation: "deploy",
      approval: request.approval, commitment, planDigest, deadlineMs: deadline, claimedAt,
    });
  } catch (error) {
    throw new CommunityError((error as NodeJS.ErrnoException).code === "EEXIST" ? codes.used : codes.journal, 409);
  }

  // From here the claim is spent. Every failure is reported as unknown.
  return step(codes.unknown, async () => {
    const remaining = deadline - ports.now();
    insist(remaining > 0, codes.unknown);
    const child = await ports.dispatch(plan.config, commitment, env, remaining + CHILD_GRACE_MS);
    const refusal = refusalReason(child, commitment), verified = refusal === null;
    await createJSON(target.stateDir, OUTCOME, {
      schema: "pirate.managed-bootstrap-outcome/1", approval: request.approval, commitment,
      state: verified ? "verified" : "unknown", childExited: child.exited, stockCode: stockCode(child.stderr),
      ...(refusal ? { refusal } : {}),
      // The stock journal writes this before it can create anything.
      deployIntentPresent: await exists(join(target.stateDir, "deploy-intent.json")), recordedAt: ports.now(),
    });
    insist(verified, codes.unknown);
    return { action: "deploy", commitment, planDigest, approval: request.approval };
  });
}

/** Read through the existing Infisical CLI login. Every project field present
 * must match, and a personal override of a shared secret refuses. */
export async function openInfisicalCli(siteUrl: string, env: NodeJS.ProcessEnv) {
  const sdk = await preflightManagedInfisicalGate({
    env: { ...env, INFISICAL_AUTH_MODE: "cli", INFISICAL_SITE_URL: siteUrl },
  });
  return (at: SecretLocator) => readSecret(sdk, at);
}

export async function readSecret(sdk: Awaited<ReturnType<typeof preflightManagedInfisicalGate>>, at: SecretLocator) {
  const item = await sdk.secrets().getSecret({
    ...at, includeImports: false, expandSecretReferences: false, viewSecretValue: true,
  }) as unknown as Record<string, unknown>;
  const projects = ["workspaceId", "workspace"].filter((key) => key in item);
  insist(item.secretKey === at.secretName && item.environment === at.environment && item.secretPath === at.secretPath &&
    item.type === "shared" && projects.length > 0 && projects.every((key) => item[key] === at.projectId) &&
    !item.secretValueHidden && typeof item.secretValue === "string", codes.secret);
  return item.secretValue;
}

async function main() {
  process.umask(0o077);
  const { values } = parseArgs({ options: {
    plan: { type: "string" }, approval: { type: "string" }, commitment: { type: "string" },
  } });
  const { plan, approval, commitment } = values;
  insist(plan && approval && commitment, codes.input);
  const cli = fileURLToPath(new URL("../harness/managed-install-cli.ts", import.meta.url));
  const root = fileURLToPath(new URL("../", import.meta.url));
  insist((await realpath(cli)) === cli, codes.input);
  const parent = process.env;
  return launchBootstrapDeploy({ plan, approval, commitment }, {
    now: Date.now,
    open: (siteUrl) => openInfisicalCli(siteUrl, parent),
    verify: (url, options) => fetch(url, options),
    async dispatch(config, expected, env, timeout) {
      try {
        const { stdout, stderr } = await promisify(execFile)(process.execPath,
          [cli, "--action", "deploy", "--config", config, "--commitment", expected],
          { cwd: root, timeout, maxBuffer: 16_384, env: { ...env, PATH: "/usr/bin:/bin",
            ...(parent.TMPDIR?.trim() ? { TMPDIR: parent.TMPDIR } : {}) } });
        return { ok: true, exited: true, stdout, stderr };
      } catch (error) {
        const e = error as { code?: unknown; signal?: unknown; stderr?: unknown };
        return { ok: false, exited: typeof e.code === "number" && !e.signal, stdout: "",
          stderr: typeof e.stderr === "string" ? e.stderr : "" };
      }
    },
  });
}

if (import.meta.main) {
  main().then((result) => process.stdout.write(JSON.stringify(result) + "\n")).catch((error) => {
    const known: readonly string[] = Object.values(codes);
    const code = error instanceof CommunityError && known.includes(error.code) ? error.code : codes.input;
    process.stderr.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  });
}
