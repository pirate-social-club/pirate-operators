// Fresh-only Alchemy plan and encrypted state readback, based on the staging
// Stage 4 adapter. Run in a dedicated CLI process, never inside a host service.
import { readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ownedManagedPackageDependencies } from "./managed-install-dependencies.ts";
import { hash, privateDirectory } from "../deploy/linux/backend-state.ts";
import { canonical, hashText, insist, object } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { requireDedicatedManagedSigner, managedDigest } from "../packages/release/managed-publishing-admission.ts";
import { validateProviderBinding } from "../packages/recognition/provider-binding.ts";
import { recognitionMigrations, type LoadedManagedWeb2Package, type ManagedWeb2PlanSummary } from "./managed-web2-operations.ts";
import type { InstallConfig } from "./managed-install.ts";

export function required(name: string) {
  const value = process.env[name];
  insist(value && value.trim() === value, "install_binding_required", 409);
  return value;
}

export interface Stack {
  database: string; recognitionDatabase: string;
  queue: string; recognitionQueue: string;
  workers: { name: string; workerId: string; versionId: string; mailboxNamespaceId?: string }[];
}

// Alchemy persists the resolved rows without their plan actions. Check both
// forms, then bind the namespace from encrypted state to the version read.
export function verifyMailboxStack(selected: boolean, source: { plan: unknown } | { bindings: unknown; namespaces: unknown }):
  { mailboxNamespaceId?: string } {
  const error = "install_mailbox_stack_changed";
  const rows = "plan" in source ? source.plan : source.bindings;
  insist(Array.isArray(rows), error, 409);
  const matches = rows.flatMap(row => {
    // The provider collects containers independently, including rows with no bindings.
    const { bindings = [], containers = [] } = row.data;
    insist(Array.isArray(containers) && !containers.length && Array.isArray(bindings), error, 409);
    const found = bindings.filter(item => item.name === "RECOGNITION_MAILBOX" || item.type === "durable_object_namespace");
    if (found.length) insist(row.action === ("plan" in source ? "create" : undefined), error, 409);
    return found;
  });
  insist(matches.length === Number(selected), error, 409);
  const binding = matches[0];
  if (selected) insist(binding.name === "RECOGNITION_MAILBOX" && binding.type === "durable_object_namespace" &&
    binding.className === "Mailbox" && binding.storage === "sqlite" &&
    Object.entries(binding).every(([key, value]) => value === undefined || ["name", "type", "className", "storage"].includes(key)),
    error, 409);
  if ("plan" in source) return {};
  const namespaces = object(source.namespaces);
  insist(Object.keys(namespaces).length === Number(selected), error, 409);
  if (!selected) return {};
  const id = namespaces.Mailbox;
  insist(typeof id === "string" && id.length > 0 && id.trim() === id, error, 409);
  return { mailboxNamespaceId: id };
}

const types: Record<string, string> = {
  Database: "D1Database", Media: "R2.Bucket", Jobs: "Queues.Queue", App: "Worker", Consumer: "Queues.Consumer",
  RecognitionDatabase: "D1Database", RecognitionJobs: "Queues.Queue", RecognitionApp: "Worker", RecognitionConsumer: "Queues.Consumer",
};

// Preflight, creation and inspection of a single loaded package can share a
// dependency graph. Each phase still checks every file and resolution edge.
const selections = new WeakMap<LoadedManagedWeb2Package, Awaited<ReturnType<typeof ownedManagedPackageDependencies>>>();

async function packageFiles(loaded: LoadedManagedWeb2Package) {
  const { profile: p, packageDir: dir } = loaded;
  await privateDirectory(dir);
  const modules = await realpath(join(dir, "node_modules"));
  let dependencies = selections.get(loaded);
  if (dependencies) await dependencies.verify();
  else dependencies = await ownedManagedPackageDependencies();
  const pins = (p as typeof p & {dependencies: {selection: unknown}}).dependencies.selection;
  insist(modules === dependencies.modules && canonical(pins) === canonical(dependencies.provenance),
    "install_dependency_root_changed", 409);
  for (const file of ["alchemy.run.ts", "encrypted-state.ts", "protected-data.ts", "package.json", "package-lock.json"]) {
    const origin = "apps/managed-moderation/" + file;
    const bytes = await readFile(origin);
    insist("0x" + hash(bytes) === p.sourceHashes[origin], "install_stack_source_changed", 409);
    if (file.endsWith(".ts")) insist((await readFile(join(dir, file))).equals(bytes), "install_stack_source_changed", 409);
  }
  const ledger = { migrations: [...p.migrations, p.admissionMigrationName, p.admissionWindowRotationMigrationName],
    "recognition-migrations": recognitionMigrations(p).map(m => m.name) };
  for (const [subdir, names] of Object.entries(ledger)) {
    const actual = await readdir(join(dir, subdir));
    insist(canonical(actual.sort()) === canonical([...names].sort()), "install_migration_changed", 409);
    for (const name of names) {
      const source = subdir === "recognition-migrations" ? recognitionMigrations(p).find(m => m.name === name)!.source
        : name === p.admissionMigrationName ? "packages/release/schema/managed-publishing-admission.sql"
        : name === p.admissionWindowRotationMigrationName ? "packages/release/schema/managed-publishing-admission-window-rotation.sql"
        : "apps/managed-moderation/migrations/" + name;
      const local = await readFile(join(dir, subdir, name));
      insist(local.equals(await readFile(source)) && "0x" + hash(local) === p.sourceHashes[source], "install_migration_changed", 409);
    }
  }
  insist(await readFile(join(dir, "managed-web2-package.json"), "utf8") === canonical(p), "install_package_changed", 409);
  selections.set(loaded, dependencies);
  return modules;
}

export function serviceEnvironment(loaded: LoadedManagedWeb2Package) {
  const r = loaded.publishing.registrations[0]!.body;
  return {
    MANAGED_SERVICE_PACKAGE_PROFILE: "managed-web2", MANAGED_WEB2_PREFIX: loaded.profile.prefix,
    MANAGED_WEB2_PACKAGE_DIGEST: loaded.profileHash, MANAGED_WEB2_PLAN_ID: loaded.profile.identity.planId,
    SERVICE_ORIGIN: r.serviceOrigin, SERVICE_PROFILE_HASH: loaded.profileHash,
    PAIRINGS_JSON: "[]", DIRECTORY_PROFILES_JSON: "[]", SERVICE_BUDGET_PERIOD: r.moderation.budgetPeriod,
    SERVICE_REQUEST_CAP: String(r.moderation.requestCap), ACRCLOUD_HOST: loaded.recognition.binding.identifyHost,
  };
}

function deploymentRoles(loaded: LoadedManagedWeb2Package) {
  const r = loaded.publishing.registrations[0]!.body, rec = loaded.recognition;
  const roles = ["MODERATION_SIGNER_PRIVATE_KEY", "RECOGNITION_SIGNER_PRIVATE_KEY", "ACRCLOUD_ACCESS_KEY",
    "ACRCLOUD_ACCESS_SECRET", "ACRCLOUD_CATALOG_TOKEN"];
  const env = Object.fromEntries(roles.map(name => [name, required(name)]));
  const addresses = [parsePlan(r.registrationOriginal.plan).config.policies.moderationSigner, rec.profile.signer];
  for (const [i, address] of addresses.entries()) {
    const account = requireDedicatedManagedSigner(managedDigest(env[roles[i]!]), r.deployment.rpcUrl);
    insist(account.address.toLowerCase() === address, "install_signer_changed", 409);
  }
  validateProviderBinding(rec.binding, rec.profile, { host: rec.binding.identifyHost,
    accessKey: env.ACRCLOUD_ACCESS_KEY!, accessSecret: env.ACRCLOUD_ACCESS_SECRET! });
  return env;
}

export async function preflightStack(loaded: LoadedManagedWeb2Package) {
  insist(Buffer.byteLength(required("PIRATE_WIZARD_STATE_PASSWORD")) >= 32, "install_state_binding_required");
  deploymentRoles(loaded);
  await packageFiles(loaded);
}

/** Alchemist's layer adds a console logger beside the caller's loggers, and the
 * launcher refuses a reply with any other output. The inner silent logger
 * replaces that set for the program. The outer one covers layer setup and
 * cleanup. Log text is dropped, because it could contain private values. */
export function runQuiet<T>(E: any, Logger: any, library: any, program: any): Promise<T> {
  const quiet = Logger.layer([Logger.make(() => {})]);
  return E.runPromise(program.pipe(E.provide(quiet), E.provide(library), E.scoped, E.provide(quiet)));
}

export async function stack(config: InstallConfig, loaded: LoadedManagedWeb2Package, auth: string,
  bootstrap?: {plan: ManagedWeb2PlanSummary; active(): void}): Promise<Stack> {
  const create = bootstrap?.plan;
  const { profile, packageDir } = loaded;
  const selected = profile.recognitionPolicy !== undefined;
  const root = await packageFiles(loaded);
  const prior = process.env, cwd = process.cwd();
  const runtime = { PATH: prior.PATH, TMPDIR: prior.TMPDIR, HOME: join(packageDir, ".alchemy"),
    ALCHEMY_HOME: join(packageDir, ".alchemy"), CI: "true", DO_NOT_TRACK: "1", NO_COLOR: "1",
    CLOUDFLARE_ACCOUNT_ID: config.accountId, CLOUDFLARE_API_TOKEN: auth,
    PIRATE_WIZARD_STATE_PASSWORD: required("PIRATE_WIZARD_STATE_PASSWORD"),
    ...serviceEnvironment(loaded), ...(create ? deploymentRoles(loaded) : {}) };
  try {
    process.chdir(packageDir);
    process.env = runtime;
    const A = await import(root + "/alchemy/lib/Alchemist/index.js");
    const E = await import(root + "/effect/dist/Effect.js");
    const Logger = await import(root + "/effect/dist/Logger.js");
    const { State } = await import(root + "/alchemy/lib/State/index.js");
    const target = { stack: profile.prefix, stage: "managed" };
    const program = E.gen(function* (): Generator<any, Stack, any> {
      let store;
      if (create) {
        const definition = yield* A.importStack("alchemy.run.ts");
        const plan = yield* A.plan({ stack: definition, stage: target.stage, operation: "deploy",
          dev: false, adopt: false, force: false, updateStateStore: false });
        store = yield* E.provide(E.flatten(State), plan.context);
        const existing = yield* store.list(target);
        const n = plan.native;
        insist(store.id === "pirate-encrypted-local" && !existing.length && definition.stackName === target.stack &&
          plan.stack.stage === target.stage && n.defaultMode === "live" && !n.cycleMembers.size &&
          !n.selectedFqns && [n.actions, n.deletions, n.actionDeletions].every(x => !Object.keys(x).length) &&
          Object.keys(n.resources).length === create.resources.length && plan.summary.create === 9,
          "install_fresh_stack_required", 409);
        for (const entry of create.resources) {
          const node = n.resources[entry.id], p = node.props;
          insist(node.action === "create" && node.mode === "live" && !node.state && !node.adopting && !node.adoptionBlocked &&
            !node.renamedFrom && !node.deferredAdoption?.adopt && !node.resource.Adopt && !node.resource.FormerFqns?.length &&
            node.resource.FQN === entry.id && node.resource.Type === "Cloudflare." + types[entry.id] &&
            (entry.id.endsWith("Consumer") || p.name === entry.name) &&
            (entry.id !== "Media" || p.publicAccess === false) &&
            (!entry.id.endsWith("App") || (p.bundle === false && p.main === (entry.id === "App" ? "./worker/worker.mjs" : "./worker/recognition.mjs"))),
            "install_fresh_stack_required", 409);
          if (entry.id.endsWith("App"))
            verifyMailboxStack(selected && entry.id === "RecognitionApp", { plan: node.bindings });
        }
        bootstrap!.active();
        yield* A.apply(plan);
      } else {
        store = yield* A.State.store({ type: "configured", entrypoint: "alchemy.run.ts", stage: target.stage });
      }
      const ids = yield* store.list(target);
      insist(store.id === "pirate-encrypted-local" && canonical([...ids].sort()) === canonical(Object.keys(types).sort()),
        "install_stack_incomplete", 409);
      const out = yield* store.getOutput(target);
      insist(out.origin === loaded.publishing.origin && out.recognitionOrigin === loaded.recognition.profile.origin &&
        out.database !== out.recognitionDatabase && out.queue !== out.recognitionQueue, "install_stack_scope_changed", 409);
      const workers: Stack["workers"] = [];
      for (const id of Object.keys(types)) {
        const row = yield* store.get({ ...target, fqn: id });
        const rec = id.startsWith("Recognition"), name = profile.prefix + (rec ? "-recognition" : ""), a = row.attr;
        const db = rec ? out.recognitionDatabase : out.database, queue = rec ? out.recognitionQueue : out.queue;
        insist(row.fqn === id && row.logicalId === id && row.resourceType === "Cloudflare." + types[id] &&
          row.status === "created" && row.providerMode === "live" && !row.old && !row.adopting && !row.drift &&
          !row.adoptionBlocked && !row.propsIncomplete && row.instanceId && a.accountId === config.accountId &&
          (!id.endsWith("Database") || (a.databaseId === db && a.databaseName === name + "-db")) &&
          (!id.endsWith("Jobs") || (a.queueId === queue && a.queueName === name + "-jobs")) &&
          (!id.endsWith("Consumer") || (a.queueId === queue && a.scriptName === name)) &&
          (id !== "Media" || a.bucketName === name + "-media"), "install_stack_resource_changed", 409);
        if (id.endsWith("App")) {
          const bundle = profile.bundles[Number(rec)]!;
          insist(a.workerName === name && a.url === (rec ? out.recognitionOrigin : out.origin) &&
            a.hash.bundle === hashText(JSON.stringify([{hash: bundle.sha256.slice(2), path: rec ? "recognition.mjs" : "worker.mjs"}])).slice(2),
            "install_stack_worker_changed", 409);
          workers.push({ name, workerId: a.workerId, versionId: a.versionId,
            ...verifyMailboxStack(selected && rec, { bindings: row.bindings, namespaces: a.durableObjectNamespaces }) });
        }
      }
      return { database: out.database, recognitionDatabase: out.recognitionDatabase, queue: out.queue, recognitionQueue: out.recognitionQueue, workers };
    });
    return await runQuiet<Stack>(E, Logger, A.layer(), program);
  } finally { process.env = prior; process.chdir(cwd); }
}
