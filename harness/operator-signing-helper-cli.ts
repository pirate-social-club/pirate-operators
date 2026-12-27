import "./node-network.ts";
// Isolated operator signing-helper package/deploy/verify CLI.
// Targets ONLY stock apps/managed-moderation/alchemy.run.ts "operator-signing-only"
// (single Cloudflare.Worker("SigningHelper"), zero D1/R2/Queues/schedules/signing keys).
import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sha256, type Hex } from "viem";
import { unseal } from "../apps/managed-moderation/protected-data.ts";
import { operatorEnvironment } from "../apps/community-wizard/server/operator.ts";
import { createJSON, privateDirectory, privateFile } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, readPrivateText } from "../deploy/linux/installed-records.ts";
import { bytes32, canonical, CommunityError, exact, hashText, insist, object, text } from "../packages/community/common.ts";
import { OPERATOR_SIGNING_CONTENT_SECURITY_POLICY, OPERATOR_SIGNING_MANIFEST_PATH, verifyOperatorSigningHelperPreflight } from "../packages/community-setup/operator-signing-preflight.ts";
import { operatorSigningClosure, operatorSigningClosureSha256, type OperatorSigningClosure } from "../services/managed-publishing-worker.ts";
import { runnerCloudflareToken, RUNNER_SECRET_ENVIRONMENT, RUNNER_SECRET_PATH, type RunnerCloudflareTokenPorts, type RunnerInfisicalSdk } from "./cloudflare-runner-token.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import { managedFreshStackIdentity, managedSigningHelperPackage, writeManagedSigningHelperPackage, type ManagedPackageDependencyInput, type OperatorSigningBuildInputs } from "./managed-package.ts";
import { withPrivateTemporaryFolder } from "./private-temporary-folder.ts";

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/;
const PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_OPENER_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):[1-9][0-9]{0,4}$/;
const STATE_PASSWORD_NAME = "PIRATE_WIZARD_STATE_PASSWORD";
const POST_DEPLOY_PREFLIGHT_ATTEMPTS = 6;
const POST_DEPLOY_PREFLIGHT_WAIT_MS = 5_000;

export interface SigningHelperRequestConfig {
  identity: Parameters<typeof managedFreshStackIdentity>[0];
  assets: OperatorSigningBuildInputs;
  directory: string;
  journal: string;
  target: { accountId: string; projectId: string };
  openerOrigin: string;
}

export interface SigningHelperCliPorts {
  env?: NodeJS.ProcessEnv;
  dependencies?: ManagedPackageDependencyInput;
  writeDependencies?: Parameters<typeof writeManagedSigningHelperPackage>[2];
  packageHelper?: typeof managedSigningHelperPackage;
  writePackage?: typeof writeManagedSigningHelperPackage;
  openSdk?: (env: Record<string, string>) => Promise<RunnerInfisicalSdk>;
  tokenPorts?: RunnerCloudflareTokenPorts;
  readStatePassword?: () => Promise<string>;
  fetch?: typeof fetch;
  runAlchemy?: (input: { cwd: string; env: Record<string, string>; args: string[] }) => Promise<void>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

async function protectedStep<T>(code: string, status: number, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { if (error instanceof CommunityError) throw error; throw new CommunityError(code, status); }
}

const disjointPaths = (a: string, b: string) => a !== b && !a.startsWith(b + "/") && !b.startsWith(a + "/");

async function loadRequestConfig(configPath: string): Promise<SigningHelperRequestConfig> {
  insist(typeof configPath === "string" && isAbsolute(configPath), "operator_signing_config_path_invalid", 400);
  const raw = object(await readPrivateJSON<unknown>(configPath, 512 * 1024));
  exact(raw, ["identity", "assets", "directory", "journal", "target", "openerOrigin"]);
  const identity = managedFreshStackIdentity(raw.identity as Parameters<typeof managedFreshStackIdentity>[0]);
  insist(identity.packageProfile === "operator-signing-only", "operator_signing_profile_required", 400);
  const rawAssets = object(raw.assets);
  exact(rawAssets, ["directory", "manifestPath", "manifestSha256", "entryKey", "htmlFile", "origin", "contentSecurityPolicy"]);
  const originUrl = new URL(text(rawAssets.origin, 256));
  insist(
    originUrl.protocol === "https:" && rawAssets.origin === originUrl.origin &&
      rawAssets.contentSecurityPolicy === OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    "operator_signing_assets_invalid", 400,
  );
  const assets: OperatorSigningBuildInputs = {
    directory: text(rawAssets.directory, 1024), manifestPath: text(rawAssets.manifestPath, 1024),
    manifestSha256: bytes32(rawAssets.manifestSha256), entryKey: text(rawAssets.entryKey, 1024),
    htmlFile: text(rawAssets.htmlFile, 1024), origin: originUrl.origin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  };
  const directory = text(raw.directory, 1024), journal = text(raw.journal, 1024);
  insist(isAbsolute(directory) && isAbsolute(journal) && disjointPaths(directory, journal), "operator_signing_directories_invalid", 400);
  await privateDirectory(directory);
  await privateDirectory(journal);
  const rawTarget = object(raw.target);
  exact(rawTarget, ["accountId", "projectId"]);
  const accountId = text(rawTarget.accountId, 64), projectId = text(rawTarget.projectId, 64);
  insist(ACCOUNT_ID_RE.test(accountId) && PROJECT_ID_RE.test(projectId), "operator_signing_target_invalid", 400);
  const openerOrigin = text(raw.openerOrigin, 64);
  insist(LOOPBACK_OPENER_RE.test(openerOrigin), "operator_signing_opener_invalid", 400);
  const openerUrl = new URL(openerOrigin);
  insist(openerUrl.origin === openerOrigin && Number(openerUrl.port) <= 65535, "operator_signing_opener_invalid", 400);
  return { identity, assets, directory, journal, target: { accountId, projectId }, openerOrigin };
}

async function readPrivateBytes(path: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await privateFile(path, maxBytes);
  try { return new Uint8Array(await handle.readFile()); } finally { await handle.close(); }
}

async function verifyLocalPackagedClosure(req: SigningHelperRequestConfig, expectedProfile: string) {
  const pinned = bytes32(expectedProfile), deploymentDir = join(req.directory, "deployment");
  await privateDirectory(deploymentDir);
  const rawPackage = await readPrivateText(join(deploymentDir, "managed-web2-package.json"), 2 * 1024 * 1024);
  const packageDigest = hashText(rawPackage) as Hex;
  insist(packageDigest === pinned, "operator_signing_profile_mismatch", 409);
  const profile = object(JSON.parse(rawPackage));
  insist(
    canonical(profile) === rawPackage && profile.schema === "pirate.managed-signing-helper-package/1" &&
      profile.packageProfile === "operator-signing-only" && profile.prefix === req.identity.prefix &&
      canonical(profile.identity) === canonical(req.identity),
    "operator_signing_package_mismatch", 409,
  );
  const closure = operatorSigningClosure(profile.operatorSigning as OperatorSigningClosure);
  insist(closure.origin === req.assets.origin && closure.contentSecurityPolicy === req.assets.contentSecurityPolicy, "operator_signing_closure_mismatch", 409);
  const closureSha256 = operatorSigningClosureSha256(closure), bundleSha256 = bytes32(profile.bundleSha256);
  insist(sha256(await readPrivateBytes(join(deploymentDir, "worker/worker.mjs"), 16 * 1024 * 1024)) === bundleSha256, "operator_signing_bundle_changed", 409);
  for (const file of closure.files) {
    const assetBytes = await readPrivateBytes(join(deploymentDir, "operator-signing", file.path.slice(1)), 2 * 1024 * 1024);
    insist(sha256(assetBytes) === file.sha256, "operator_signing_asset_changed", 409);
  }
  return { deploymentDir, profile, profileHash: packageDigest, packageDigest, bundleSha256, closure, closureSha256 };
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function readCheckedStatePassword(sdk: RunnerInfisicalSdk, projectId: string): Promise<string> {
  const result = object(await sdk.secrets().getSecret({
    projectId, environment: RUNNER_SECRET_ENVIRONMENT, secretPath: RUNNER_SECRET_PATH,
    secretName: STATE_PASSWORD_NAME, includeImports: false, expandSecretReferences: false, viewSecretValue: true,
  }));
  insist(
    result.secretKey === STATE_PASSWORD_NAME && result.type === "shared" && result.environment === RUNNER_SECRET_ENVIRONMENT &&
      (result.workspaceId ?? result.workspace) === projectId &&
      (result.secretPath === undefined || result.secretPath === RUNNER_SECRET_PATH) &&
      result.secretValueHidden === false && typeof result.secretValue === "string" && result.secretValue.length >= 32,
    "operator_signing_state_password_unavailable", 503,
  );
  return result.secretValue;
}

function isDnsNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const row = error as { code?: unknown; cause?: unknown };
  if (row.code === "ENOTFOUND") return true;
  return typeof row.cause === "object" && row.cause !== null && (row.cause as { code?: unknown }).code === "ENOTFOUND";
}

async function assertPriorWorkerAndOriginAbsent(
  accountId: string, prefix: string, origin: string, cfToken: string, send: typeof fetch,
) {
  await protectedStep("operator_signing_prior_worker_check_failed", 503, async () => {
    const resp = await send(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${prefix}`, {
      method: "GET", headers: { authorization: `Bearer ${cfToken}`, accept: "application/json" },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
    });
    await resp.body?.cancel().catch(() => {});
    if (resp.status === 200) throw new CommunityError("operator_signing_worker_already_exists", 409);
    insist(resp.status === 404 && !resp.redirected, "operator_signing_prior_worker_check_failed", 503);
  });
  let probe: Response | null = null;
  try {
    probe = await send(origin + OPERATOR_SIGNING_MANIFEST_PATH, {
      method: "GET", redirect: "manual", cache: "no-store",
      headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    if (!isDnsNotFound(error)) throw new CommunityError("operator_signing_prior_origin_check_failed", 503);
    probe = null;
  }
  if (probe !== null) {
    await probe.body?.cancel().catch(() => {});
    insist(probe.status === 404 && !probe.redirected, "operator_signing_origin_already_responds", 409);
  }
}

async function verifyEncryptedStateReadback(
  deploymentDir: string, req: SigningHelperRequestConfig, closure: OperatorSigningClosure,
  rawSigningProfile: unknown, statePassword: string,
) {
  const load = async (name: string) => {
    const rel = `${req.identity.prefix}/managed/${name}.json`;
    const sealed = await readPrivateText(join(deploymentDir, ".alchemy/state", rel), 4 * 1024 * 1024);
    return object(JSON.parse(unseal(sealed, statePassword, `alchemy-state:${rel}`)));
  };
  const output = await load("__stack_output__"), worker = await load("SigningHelper");
  exact(output, ["origin", "profile", "planId"]);
  insist(output.origin === closure.origin && output.profile === "operator-signing-only" && output.planId === req.identity.planId, "operator_signing_state_output_mismatch", 409);
  const attr = object(worker.attr), env = object(object(worker.props).env);
  exact(env, ["MANAGED_PUBLISHING_PROFILE", "OPERATOR_SIGNING_PROFILE_JSON"]);
  insist(
    worker.providerMode === "live" && worker.status === "created" &&
      !worker.old && !worker.drift && worker.logicalId === "SigningHelper" &&
      worker.resourceType === "Cloudflare.Worker" &&
      attr.accountId === req.target.accountId && attr.workerName === req.identity.prefix &&
      attr.url === closure.origin && env.MANAGED_PUBLISHING_PROFILE === "operator-signing-only" &&
      env.OPERATOR_SIGNING_PROFILE_JSON === JSON.stringify(rawSigningProfile),
    "operator_signing_state_worker_mismatch", 409,
  );
  return { origin: String(output.origin), workerName: String(attr.workerName), accountId: String(attr.accountId) };
}

function defaultRunAlchemy(input: { cwd: string; env: Record<string, string>; args: string[] }): Promise<void> {
  return new Promise((done, fail) => {
    let settled = false;
    const err = () => new CommunityError("operator_signing_deploy_uncertain_preserve_intent", 502);
    const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error ? fail(error) : done(); };
    const child = spawn(join(input.cwd, "node_modules/.bin/alchemy"), input.args, { cwd: input.cwd, env: input.env, stdio: "ignore" });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(err()); }, 600_000);
    child.once("error", () => finish(err()));
    child.once("close", (code, signal) => finish(code === 0 && signal === null ? undefined : err()));
  });
}

/** A new Worker origin can take a moment to answer. Repeat only the read-only
 * preflight, only while the manifest is unavailable, and only a fixed number of times. */
async function preflightAfterDeploy(
  input: Parameters<typeof verifyOperatorSigningHelperPreflight>[0], wait: (ms: number) => Promise<void>,
) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await verifyOperatorSigningHelperPreflight(input); }
    catch (error) {
      const unavailable = error instanceof CommunityError && error.code === "operator_signing_manifest_unavailable";
      if (!unavailable || attempt >= POST_DEPLOY_PREFLIGHT_ATTEMPTS) throw error;
    }
    await wait(POST_DEPLOY_PREFLIGHT_WAIT_MS);
  }
}

export function runOperatorSigningHelperCli(argv = process.argv.slice(2), ports: SigningHelperCliPorts = {}) {
  return withPrivateTemporaryFolder(() => runAction(argv, ports));
}

async function runAction(argv: string[], ports: SigningHelperCliPorts) {
  const { values } = parseArgs({
    args: argv, strict: true, allowPositionals: false,
    options: { action: { type: "string" }, config: { type: "string" }, "expected-profile": { type: "string" } },
  });
  const action = values.action, configPath = values.config;
  insist(action === "package" || action === "deploy" || action === "verify", "operator_signing_action_invalid", 400);
  insist(typeof configPath === "string" && configPath.length > 0, "operator_signing_config_required", 400);
  const req = await loadRequestConfig(configPath);

  if (action === "package") {
    insist(values["expected-profile"] === undefined, "operator_signing_unexpected_profile_flag", 400);
    const pkg = await (ports.packageHelper ?? managedSigningHelperPackage)({ identity: req.identity, assets: req.assets }, ports.dependencies);
    const cwd = await (ports.writePackage ?? writeManagedSigningHelperPackage)(req.directory, pkg, ports.writeDependencies);
    const closureSha256 = operatorSigningClosureSha256(pkg.profile.operatorSigning);
    return {
      action, profileHash: pkg.profileHash, packageDigest: pkg.profileHash, closureSha256,
      bundleSha256: pkg.profile.bundleSha256, prefix: pkg.profile.prefix, planId: pkg.profile.identity.planId,
      origin: pkg.profile.operatorSigning.origin, assetCount: pkg.profile.operatorSigning.files.length, directory: cwd,
    };
  }

  const expectedProfile = values["expected-profile"];
  insist(typeof expectedProfile === "string" && expectedProfile.length > 0, "operator_signing_expected_profile_required", 400);
  const local = await verifyLocalPackagedClosure(req, expectedProfile);
  const clean = operatorEnvironment(ports.env ?? process.env);
  const send: typeof fetch = ports.fetch ?? ((resource, init) => globalThis.fetch(resource, init));
  const openSdk: (env: Record<string, string>) => Promise<RunnerInfisicalSdk> =
    ports.openSdk ?? ((env) => preflightManagedInfisicalGate({ env }));
  const loadStatePassword = async (sdk?: RunnerInfisicalSdk): Promise<string> => {
    const raw = await protectedStep("operator_signing_state_password_unavailable", 503, async () => {
      if (ports.readStatePassword) return ports.readStatePassword();
      const client = sdk ?? await openSdk(clean);
      return readCheckedStatePassword(client, req.target.projectId);
    });
    insist(typeof raw === "string" && raw.length >= 32 && !/[\x00-\x1f\x7f]/.test(raw), "operator_signing_state_password_unavailable", 503);
    return raw;
  };

  const intentName = `signing-helper-intent-${local.profileHash.slice(2)}`;
  const completeName = `signing-helper-complete-${local.profileHash.slice(2)}`;
  const intentPath = join(req.journal, `${intentName}.json`);
  const completePath = join(req.journal, `${completeName}.json`);

  if (action === "verify") {
    const statePassword = await loadStatePassword();
    const state = await verifyEncryptedStateReadback(local.deploymentDir, req, local.closure, local.profile.operatorSigning, statePassword);
    const preflight = await verifyOperatorSigningHelperPreflight({
      signingOrigin: local.closure.origin, expectedClosureSha256: local.closureSha256, openerOrigin: req.openerOrigin, fetch: send,
    });
    let completeFile: string | undefined;
    if ((await pathExists(intentPath)) && !(await pathExists(completePath))) {
      const rawIntent = await readPrivateText(intentPath, 64 * 1024);
      let intent: Record<string, unknown>;
      try {
        intent = object(JSON.parse(rawIntent));
        exact(intent, ["schema", "prefix", "planId", "profileHash", "packageDigest", "closureSha256", "origin", "accountId", "recordedAt"]);
      } catch {
        throw new CommunityError("operator_signing_intent_mismatch", 409);
      }
      const expectedRaw = JSON.stringify({
        schema: intent.schema, prefix: intent.prefix, planId: intent.planId,
        profileHash: intent.profileHash, packageDigest: intent.packageDigest, closureSha256: intent.closureSha256,
        origin: intent.origin, accountId: intent.accountId, recordedAt: intent.recordedAt,
      }) + "\n";
      insist(
        intent.schema === "pirate.operator-signing-helper-intent/1" && intent.prefix === req.identity.prefix &&
          intent.planId === req.identity.planId && intent.profileHash === local.profileHash &&
          intent.packageDigest === local.packageDigest && intent.closureSha256 === local.closureSha256 &&
          intent.origin === local.closure.origin && intent.accountId === req.target.accountId &&
          typeof intent.recordedAt === "number" && Number.isSafeInteger(intent.recordedAt) && intent.recordedAt > 0 &&
          rawIntent === expectedRaw,
        "operator_signing_intent_mismatch", 409,
      );
      const completeRef = await createJSON(req.journal, completeName, {
        schema: "pirate.operator-signing-helper-complete/1", intentSha256: hashText(rawIntent),
        profileHash: local.profileHash, closureSha256: preflight.closureSha256, origin: preflight.origin,
        workerName: state.workerName, accountId: state.accountId, htmlSha256: preflight.htmlSha256, completedAt: (ports.now ?? Date.now)(),
      });
      completeFile = join(req.journal, completeRef.relativePath);
    }
    return {
      action, profileHash: local.profileHash, packageDigest: local.packageDigest, closureSha256: preflight.closureSha256,
      origin: preflight.origin, workerName: state.workerName, accountId: state.accountId, htmlSha256: preflight.htmlSha256,
      ...(completeFile ? { completeFile } : {}),
    };
  }

  insist(clean.PATH && clean.TMPDIR, "operator_environment_required", 400);
  insist(!(await pathExists(intentPath)), "operator_signing_prior_intent_exists", 409);
  insist(!(await pathExists(join(local.deploymentDir, ".alchemy/state", req.identity.prefix, "managed/SigningHelper.json"))), "operator_signing_state_already_exists", 409);

  const sharedSdk = ports.tokenPorts?.readSecret || ports.tokenPorts?.custody || ports.readStatePassword
    ? undefined
    : await protectedStep("operator_signing_infisical_unavailable", 503, () => openSdk(clean));
  const cfToken = await runnerCloudflareToken(
    { projectId: req.target.projectId, accountId: req.target.accountId, env: clean, ...(sharedSdk ? { sdk: sharedSdk } : {}) },
    ports.tokenPorts,
  );
  const statePassword = await loadStatePassword(sharedSdk);
  await assertPriorWorkerAndOriginAbsent(req.target.accountId, req.identity.prefix, local.closure.origin, cfToken, send);

  const intentRef = await createJSON(req.journal, intentName, {
    schema: "pirate.operator-signing-helper-intent/1", prefix: req.identity.prefix, planId: req.identity.planId,
    profileHash: local.profileHash, packageDigest: local.packageDigest, closureSha256: local.closureSha256,
    origin: local.closure.origin, accountId: req.target.accountId, recordedAt: (ports.now ?? Date.now)(),
  });
  const alchemyEnv: Record<string, string> = {
    PATH: clean.PATH!, HOME: local.deploymentDir, ALCHEMY_HOME: local.deploymentDir, TMPDIR: clean.TMPDIR!,
    CI: "true", NO_COLOR: "1", BROWSER: "false", DO_NOT_TRACK: "1",
    MANAGED_SERVICE_PACKAGE_PROFILE: "operator-signing-only", MANAGED_WEB2_PREFIX: req.identity.prefix,
    MANAGED_WEB2_PLAN_ID: req.identity.planId, MANAGED_WEB2_PACKAGE_DIGEST: local.packageDigest,
    CLOUDFLARE_ACCOUNT_ID: req.target.accountId, CLOUDFLARE_API_TOKEN: cfToken, PIRATE_WIZARD_STATE_PASSWORD: statePassword,
  };
  await protectedStep("operator_signing_deploy_uncertain_preserve_intent", 502, () =>
    (ports.runAlchemy ?? defaultRunAlchemy)({ cwd: local.deploymentDir, env: alchemyEnv, args: ["deploy", "--stage", "managed", "--no-input", "--yes"] }),
  );
  const state = await verifyEncryptedStateReadback(local.deploymentDir, req, local.closure, local.profile.operatorSigning, statePassword);
  const preflight = await preflightAfterDeploy({
    signingOrigin: local.closure.origin, expectedClosureSha256: local.closureSha256, openerOrigin: req.openerOrigin, fetch: send,
  }, ports.wait ?? ((ms) => delay(ms)));
  const completeRef = await createJSON(req.journal, completeName, {
    schema: "pirate.operator-signing-helper-complete/1", intentSha256: `0x${intentRef.sha256}`,
    profileHash: local.profileHash, closureSha256: preflight.closureSha256, origin: preflight.origin,
    workerName: state.workerName, accountId: state.accountId, htmlSha256: preflight.htmlSha256, completedAt: (ports.now ?? Date.now)(),
  });
  return {
    action, profileHash: local.profileHash, packageDigest: local.packageDigest, closureSha256: preflight.closureSha256,
    origin: preflight.origin, workerName: state.workerName, accountId: state.accountId, htmlSha256: preflight.htmlSha256,
    intentFile: join(req.journal, intentRef.relativePath), completeFile: join(req.journal, completeRef.relativePath),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runOperatorSigningHelperCli().then(
    (result) => { process.stdout.write(JSON.stringify(result, null, 2) + "\n"); },
    (error) => {
      process.stderr.write(JSON.stringify({ error: error instanceof CommunityError ? error.code : "operator_signing_helper_cli_failed" }) + "\n");
      process.exitCode = 1;
    },
  );
}
