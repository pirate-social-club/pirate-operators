import { primaryConfiguration } from "../services/hosted-primary-runtime.ts";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import type { PublicClient } from "viem";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { bytes32, CommunityError, exact, hashJson, insist, object, text } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument, policyHash } from "../packages/community/hosted-enrollment.ts";
import { infisicalEnvironment, infisicalUrl } from "../packages/community/infisical-target.ts";
import { ownedManagedPackageDependencies } from "./managed-install-dependencies.ts";
import { hostedCommunityPackage, managedFreshStackIdentity, writeHostedCommunityPackage } from "./managed-package.ts";
import { verifyStockPackage, type StockPackage } from "./enrollment-origin-package.ts";
import type { OriginPorts } from "./enrollment-origin.ts";
import { nativeTransport, requireCreatePlan, type OutputGuards } from "./enrollment-bootstrap-alchemy.ts";
import { withPrivateTemporaryFolder } from "./private-temporary-folder.ts";
import { stagingEnrollment } from "./staging-enrollment.ts";
import { inventory, permission, readback } from "./enrollment-bootstrap-readback.ts";
import { reviewedNames, reviewedValues } from "./enrollment-bootstrap-review.ts";

export interface Scope {
  directory: string;
  accountId: string;
  projectId: string;
  registrarReference: string;
  prefix: string;
  rpcUrl: string;
  /** Present only when the request names them. */
  infisicalUrl?: string;
  infisicalEnvironment?: string;
}
export interface BootstrapTransport {
  state: string;
  client: PublicClient;
  now(): number;
  get(path: string): Promise<Record<string, unknown>>;
  scriptAbsent(prefix: string): Promise<void>;
  originAbsent(origin: string): Promise<void>;
  create(deployment: string, pkg: StockPackage, authorize: (snapshot: unknown, output: OutputGuards) => Promise<void>): Promise<void>;
  origin(deployment: string, target: Omit<OriginPorts["target"], "prefix"> &
    Pick<Scope, "projectId" | "registrarReference" | "infisicalUrl" | "infisicalEnvironment">): Promise<Pick<OriginPorts, "inspect" | "query">>;
}

function parse(input: unknown) {
  const v = object(input);
  const staging = v.profile === "fresh-staging";
  // An absent field stays absent, so the plan ID of an earlier request is unchanged.
  const infisical = {
    ...("infisicalUrl" in v ? { infisicalUrl: infisicalUrl(v.infisicalUrl) } : {}),
    ...("infisicalEnvironment" in v ? { infisicalEnvironment: infisicalEnvironment(v.infisicalEnvironment) } : {}),
  };
  exact(v, [...(staging ? ["profile"] : []), ...Object.keys(infisical), "directory", "accountId", "projectId", "registrarReference", "prefix", "policy", "rpcUrl", "configurationGateway",
    ...(staging ? [] : reviewedNames(v)), ...(!staging && "primary" in v ? ["primary"] : [])]);
  const directory = text(v.directory), prefix = text(v.prefix);
  const accountId = text(v.accountId), projectId = text(v.projectId), registrarReference = text(v.registrarReference);
  const rpcUrl = text(v.rpcUrl), configurationGateway = text(v.configurationGateway);
  const policy = parsePolicyDocument(v.policy);
  insist(/^[a-f0-9]{32}(?![\s\S])/.test(accountId) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![\s\S])/.test(projectId) &&
    /^[A-Z][A-Z0-9_]{1,95}(?![\s\S])/.test(registrarReference), "bootstrap_target_invalid");
  if (staging) {
    insist(prefix.startsWith("pirate-stage-") && policy.pilotId === prefix &&
      registrarReference.startsWith("STAGING_") &&
      Object.entries(stagingEnrollment).every(([name, value]) => policy[name as keyof typeof stagingEnrollment] === value),
      "bootstrap_staging_policy_invalid");
  }
  // Fresh staging pins revision 1, so it does not admit the field.
  const reviewed = staging ? {} : reviewedValues(v, policy);
  insist(policy.deployment.chainId === 6343 &&
    policy.maxBroadcastAttempts === 1 && policy.controllerInitialWei === "0" && policy.publisherInitialWei === "0" &&
    same(policyDocument(policy), v.policy) && !prefix.endsWith("-") &&
    policy.serviceOrigin.startsWith("https://" + prefix + ".") && policy.serviceOrigin.endsWith(".workers.dev"),
    "bootstrap_policy_invalid");
  for (const raw of [rpcUrl, configurationGateway]) {
    const url = new URL(raw);
    insist(url.protocol === "https:" && raw === url.href && !url.username && !url.password &&
      !url.search && !url.hash && raw.length <= 2048, "bootstrap_endpoint_invalid");
  }
  insist(configurationGateway.endsWith("/"), "bootstrap_gateway_invalid");
  const scope = { directory, accountId, projectId, registrarReference, prefix, rpcUrl, ...infisical };
  const identity = managedFreshStackIdentity({ prefix, packageProfile: "hosted-enrollment",
    planId: hashJson({ request: v, stage: "managed" }), state: { stack: prefix, store: "pirate-encrypted-local" } });
  return { scope, policy, identity, configurationGateway, staging, reviewed, primary: "primary" in v ? primaryConfiguration(v.primary) : undefined };
}

// Hold both the operation directory and #247's deployment lock. No stale
// lock stealing or automatic replay if the process dies during apply.
async function locked<T>(path: string, run: () => Promise<T>) {
  await privateDirectory(path);
  const handle = await open(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try {
      execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    } catch { throw new CommunityError("bootstrap_lock_unavailable"); }
    return await run();
  } finally { await handle.close(); }
}

interface Simulation { transport: BootstrapTransport }

export async function bootstrapCommand(args: string[], simulation?: Simulation) {
  const [action, request, reviewed] = args;
  insist(request?.startsWith("/") && (action === "plan" && args.length === 2 ||
    action === "create" && args.length === 3 && /^0x[a-f0-9]{64}(?![\s\S])/.test(reviewed!)),
    "bootstrap_arguments_invalid");
  const { scope, policy, identity, configurationGateway, staging, reviewed: values, primary } = parse(await readPrivateJSON(request!));
  const { directory, prefix, rpcUrl } = scope;
  // Nothing has begun without this folder, so do not call it an unconfirmed operation.
  if (action === "plan") await privateDirectory(directory).catch(() => { throw new CommunityError("bootstrap_directory_missing_or_not_private"); });
  const deployment = join(directory, "deployment");
  const planId = identity.planId;
  return withPrivateTemporaryFolder(() => locked(directory, async () => {
    const files = await readdir(directory);
    const started = files.includes("intent.json"), completed = files.includes("complete.json");
    insist(files.every(file => ["plan.json", "deployment", "intent.json", "complete.json"].includes(file)) &&
      (!completed || started) && (!started || action === "create"), "bootstrap_preserve_operation");
    const read = (name: string) => readPrivateJSON(join(directory, name + ".json"));
    let connection = simulation?.transport;
    if (action === "plan" && !files.length) {
      // New packages use the Wizard's committed-lock install, as managed-install-stack
      // does. Find a missing install before opening custody or a provider.
      const dependencies = await ownedManagedPackageDependencies().catch(error => {
        throw error instanceof CommunityError ? error : new CommunityError("bootstrap_dependencies_unavailable");
      });
      const io = connection ??= await nativeTransport(scope);
      const grant = await permission(io, policy, staging);
      await inventory(io, scope, policy);
      const built = await hostedCommunityPackage({ identity, policy, rpcUrl, configurationGateway, primary }, dependencies);
      await writeHostedCommunityPackage(directory, built);
      await verifyStockPackage(deployment, built.profileHash, true);
      await createJSON(directory, "plan", { planId, packageDigest: built.profileHash, grant,
        policyHash: policyHash(policy), bundle: built.profile.bundleSha256,
        dependencies: built.profile.dependencies.verifier, stage: "managed", prefix,
        // Omitted for a default request, so its plan keeps the original fields.
        ...(Object.keys(values).length ? { reviewed: values } : {}) });
    }
    const preview = object(await read("plan"));
    const review = hashJson(preview);
    insist(preview.planId === planId && preview.policyHash === policyHash(policy) &&
      same(preview.reviewed ?? {}, values) &&
      (action === "plan" || review === reviewed), "bootstrap_review_changed");
    const packageDigest = bytes32(preview.packageDigest);
    return locked(deployment, async () => {
      const verify = async (rebuild: boolean) => {
        const pkg = await verifyStockPackage(deployment, packageDigest, rebuild);
        insist(same(pkg.identity, identity) && same(pkg.configuration.policy, policyDocument(policy)) &&
          same(pkg.configuration.primary, primary) && pkg.configuration.rpcUrl === rpcUrl && pkg.configuration.configurationGateway === configurationGateway &&
          pkg.bundleSha256 === preview.bundle && pkg.dependencies.verifier === preview.dependencies,
          "bootstrap_package_changed");
        return pkg;
      };
      const pkg = await verify(true);
      const io = connection ?? await nativeTransport(scope);
      const current = async () => insist(same(await permission(io, policy, staging), preview.grant), "bootstrap_permission_changed");
      await current();
      if (!started) {
        insist(!(await readdir(deployment)).includes(".alchemy"), "bootstrap_existing_state");
        await inventory(io, scope, policy);
        if (action === "plan") return { phase: "planned" as const, deployment, review, packageDigest };
        await io.create(deployment, pkg, async (snapshot, output) => {
          requireCreatePlan(snapshot, pkg, output);
          await verify(false);
          await current();
          await inventory(io, scope, policy);
          insist(hashJson(await read("plan")) === review, "bootstrap_review_changed");
          requireCreatePlan(snapshot, pkg, output);
          await createJSON(directory, "intent", { review });
        });
      }
      insist(same(await read("intent"), { review }), "bootstrap_intent_changed");
      if (!started) await verify(false);
      const observed = await readback(io, scope, policy, deployment, pkg, packageDigest).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CommunityError("bootstrap_state_unconfirmed");
        throw error;
      });
      await current();
      const result = { phase: "disarmed" as const, review, deployment, packageDigest, ...observed };
      if (completed) insist(same(await read("complete"), result), "bootstrap_receipt_changed");
      else await createJSON(directory, "complete", result);
      return result;
    });
  }));
}

if (import.meta.main) {
  process.umask(0o077);
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write = () => true;
  try {
    write(JSON.stringify(await bootstrapCommand(process.argv.slice(2))) + "\n");
  } catch (error) {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,96}$/.test(error.code)
      ? error.code : "bootstrap_unconfirmed_preserve_operation";
    write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 2;
  }
}
