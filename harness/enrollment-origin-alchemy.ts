// Native stack inspection follows the reviewed staging arm/removal procedure.
// Use only the product stack and the installed encrypted state. No resource
// creation, adoption, replacement, migration or second provider writer.
import { isDeepStrictEqual as same } from "node:util";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { canonical, hashText, insist, object } from "../packages/community/common.ts";
import { infisicalTarget, type InfisicalTarget } from "../packages/community/infisical-target.ts";
import { requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";
import { unseal } from "../apps/managed-moderation/protected-data.ts";
import { readPrivateText } from "../deploy/linux/installed-records.ts";
import type { RunnerInfisicalSdk } from "./cloudflare-runner-token.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import { verifyStockPackage, type StockPackage } from "./enrollment-origin-package.ts";
import type { OriginPorts, WorkerState } from "./enrollment-origin.ts";

export const registrarBinding = "HOSTED_REGISTRAR_PRIVATE_KEY";
export const untilBinding = "HOSTED_REGISTRAR_UNTIL";
/** The Worker itself stops using the key after this, also when nobody can reach it. */
const OPEN_SECONDS = 15 * 60;
/** An end time long ago. It stands beside a worthless value in place of the key. */
export const EMPTIED = "1000000000";
const plain = ["DB", "HOSTED_COMMUNITY_CONFIGURATION_JSON", "HOSTED_COMMUNITY_CONFIGURATION_SHA256",
  "HOSTED_COMMUNITY_PROFILE"];
export function enrollmentNames(pkg: StockPackage, armed: boolean) {
  const primary = pkg.configuration.primary;
  return [...plain, ...(armed ? [registrarBinding, untilBinding] : []),
    ...(primary ? ["HOSTED_PRIMARY_KEYS", ...primary.routes.map(route => route.binding)] : [])].sort();
}

export function checkPrivateServices(pkg: StockPackage, env: Record<string, unknown>) {
  for (const { binding, serviceId } of pkg.configuration.primary?.routes ?? [])
    insist(same(env[binding], { Type: "Cloudflare.VpcService.VpcService", serviceId }), "unexpected_private_service");
}
const ids = ["HostedDatabase", "HostedService"];
const persisted = (value: unknown) => JSON.parse(JSON.stringify(value));

interface Change {
  directory: string;
  pkg: StockPackage;
  target: OriginPorts["target"] & { projectId: string; registrarReference: string };
  access: string;
  clean: Record<string, string>;
  armed: boolean;
  before: WorkerState;
  /** Set to change the site list and leave the key alone: the package that Alchemy recorded last. */
  recorded?: StockPackage;
  authorize(): Promise<void>;
  custody: Awaited<ReturnType<typeof managedCustody>>;
}

export async function managedCustody(projectId: string, clean: Record<string, string>,
  { siteUrl, environment }: InfisicalTarget = infisicalTarget(),
  open: (options: { env: NodeJS.ProcessEnv }) => Promise<RunnerInfisicalSdk> = preflightManagedInfisicalGate) {
  const sdk = await open({ env: { ...clean, INFISICAL_SITE_URL: siteUrl } });
  async function read(secretPath: string, secretName: string) {
    const result = object(await sdk.secrets().getSecret({ projectId, environment,
      secretPath, secretName, includeImports: false, expandSecretReferences: false, viewSecretValue: true }));
    insist(result.secretKey === secretName && result.type === "shared" && result.environment === environment &&
      (result.workspaceId ?? result.workspace) === projectId &&
      (result.secretPath === undefined || result.secretPath === secretPath) &&
      result.secretValueHidden === false && typeof result.secretValue === "string" &&
      result.secretValue.length >= 32, "enrollment_reference_mismatch");
    return result.secretValue;
  }
  return { read, state: await read("/runner", "PIRATE_WIZARD_STATE_PASSWORD") };
}

async function storedResource(directory: string, prefix: string, material: string, name: string) {
  const relative = prefix + "/managed/" + name + ".json";
  const bytes = await readPrivateText(join(directory, ".alchemy/state", relative), 4 * 1024 * 1024);
  return object(JSON.parse(unseal(bytes, material, "alchemy-state:" + relative)));
}

/** Which of these packages Alchemy recorded, also in a change that broke off. */
export async function storedPackage(directory: string, prefix: string, material: string, packages: StockPackage[]) {
  const [only, ...others] = packages;
  if (!others.length) return only!;
  const { props } = await storedResource(directory, prefix, material, "HostedService");
  const raw = object(object(props).env).HOSTED_COMMUNITY_CONFIGURATION_JSON;
  const found = packages.find(pkg => canonical(pkg.configuration) === raw);
  insist(found, "alchemy_readback_mismatch");
  return found;
}

// A matching public version alone cannot prove completion after a lost reply.
// Join both live resources and the exact encrypted output before advancing.
// Returns true when the last change of the service broke off. Alchemy then holds
// the state it wanted, and the last confirmed one as `old`.
export async function checkStoredService(directory: string, target: OriginPorts["target"],
  pkg: StockPackage, material: string, observed: WorkerState) {
  const load = (name: string) => storedResource(directory, target.prefix, material, name);
  const db = await load("HostedDatabase"), service = await load("HostedService");
  const output = await load("__stack_output__");
  const attr = object(service.attr), database = object(db.attr), env = object(object(service.props).env);
  const config = canonical(pkg.configuration);
  checkPrivateServices(pkg, env);
  const interrupted = service.status === "updating";
  const confirmed = interrupted ? object(service.old) : service;
  insist([db, confirmed].every(row => row.providerMode === "live" &&
    ["created", "updated"].includes(String(row.status)) && !row.old && !row.drift) && !service.drift &&
    db.logicalId === ids[0] && db.resourceType === "Cloudflare.D1Database" &&
    database.accountId === target.accountId && database.databaseId === target.databaseId &&
    database.databaseName === target.prefix + "-hosted-db" &&
    service.logicalId === ids[1] && service.resourceType === "Cloudflare.Worker" &&
    attr.accountId === target.accountId && attr.workerId === target.workerId && attr.workerName === target.prefix &&
    attr.url === pkg.configuration.policy.serviceOrigin && (interrupted || attr.versionId === observed.versionId) &&
    (interrupted ? [true, false] : [observed.armed]).some(armed => same(Object.keys(env).sort(), enrollmentNames(pkg, armed))) &&
    env.HOSTED_COMMUNITY_PROFILE === "hosted-enrollment" && env.HOSTED_COMMUNITY_CONFIGURATION_JSON === config &&
    env.HOSTED_COMMUNITY_CONFIGURATION_SHA256 === hashText(config) && object(env.DB).databaseId === target.databaseId &&
    same(output, { profile: "hosted-enrollment", database: target.databaseId, origin: attr.url,
      planId: pkg.identity.planId }), "alchemy_readback_mismatch");
  return interrupted;
}

// Removing the registrar must preserve the installed approval secret even
// during a custody rotation. The plan below still requires an exact noop.
function installedApproval(service: Record<string, unknown>) {
  const name = "HOSTED_PRIMARY_KEYS";
  insist(Array.isArray(service.bindings), "unexpected_binding_set");
  const matches = service.bindings.map(object).filter(row => row.sid === name);
  insist(matches.length === 1, "unexpected_binding_set");
  const entries = object(matches[0]!.data).bindings;
  insist(Array.isArray(entries) && entries.length === 1, "unexpected_binding_set");
  const value = object(entries[0]).text;
  insist(typeof value === "string" && value.length >= 32 &&
    same(entries, [{ name, type: "secret_text", text: value }]), "unexpected_binding_set");
  return value;
}

async function environment(change: Change) {
  const { target, armed, clean, pkg, custody } = change;
  insist(clean.PATH && clean.TMPDIR, "operator_environment_required");
  const env: Record<string, string> = {
    PATH: clean.PATH!, HOME: change.directory, ALCHEMY_HOME: change.directory, TMPDIR: clean.TMPDIR!,
    CI: "true", NO_COLOR: "1", BROWSER: "false", DO_NOT_TRACK: "1",
    CLOUDFLARE_ACCOUNT_ID: target.accountId, CLOUDFLARE_API_TOKEN: change.access,
    MANAGED_SERVICE_PACKAGE_PROFILE: pkg.packageProfile, MANAGED_WEB2_PREFIX: target.prefix,
    MANAGED_WEB2_PLAN_ID: pkg.identity.planId, MANAGED_WEB2_PACKAGE_DIGEST: target.packageDigest,
    PIRATE_WIZARD_STATE_PASSWORD: custody.state,
  };
  if (pkg.configuration.primary) {
    if (armed) env.HOSTED_PRIMARY_KEYS = await custody.read("/services/hosted-enrollment", "HOSTED_PRIMARY_KEYS");
    else {
      const service = await storedResource(change.directory, target.prefix, custody.state, "HostedService");
      const installed = installedApproval(service);
      if (service.status === "updating")
        insist(installedApproval(object(service.old)) === installed, "unexpected_binding_update");
      env.HOSTED_PRIMARY_KEYS = installed;
    }
  }
  if (armed) {
    const material = await custody.read("/services/hosted-enrollment", target.registrarReference);
    insist(/^0x[a-f0-9]{64}(?![\s\S])/.test(material) &&
      requireDedicatedManagedSigner(material as `0x${string}`, pkg.configuration.rpcUrl).address.toLowerCase() ===
        pkg.configuration.policy.registrar, "enrollment_registrar_mismatch");
    env[registrarBinding] = material;
    env[untilBinding] = String(Math.floor(Date.now() / 1000) + OPEN_SECONDS);
  }
  return env;
}

// The CLI is single-use. Scope the installed SDK to the selected deployment
// and keep provider diagnostics out of both the journal and terminal.
export async function changeRegistrar(change: Change) {
  const { directory, target, armed, before, pkg, recorded } = change;
  const expected = { stack: target.prefix, stage: "managed" };
  const modules = await realpath(join(directory, "node_modules"));
  const load = (name: string) => import(pathToFileURL(join(modules, name)).href);
  const env = await environment(change);
  // Only a removal of the key may go on from a change that broke off. Alchemy
  // deletes a secret only if it recorded the upload, and that record can be
  // missing. So the first change puts a worthless value in place of the key.
  // That one is recorded, and the next change removes it like any other key.
  // A change of the site list never had a key in the service.
  const interrupted = before.interrupted === "broken", bound = !recorded && (armed || interrupted);
  insist(!before.interrupted || !armed, "enrollment_change_interrupted");
  insist(!recorded || !armed && !before.armed, "site_registrar_open");
  if (interrupted && !recorded) {
    env[registrarBinding] = "removed";
    env[untilBinding] = EMPTIED;
  }
  const cwd = process.cwd(), outer = process.env;
  const enter = () => { process.chdir(directory); process.env = { ...env }; };
  const restore = () => { process.env = outer; process.chdir(cwd); };
  const verify = () => verifyStockPackage(directory, target.packageDigest, false);
  await verify();
  try {
    enter();
    // These dependencies belong to the deployment, not the root project.
    const A = await load("alchemy/lib/Alchemist/index.js");
    const E = await load("effect/dist/Effect.js");
    const R = await load("effect/dist/Redacted.js");
    const { State } = await load("alchemy/lib/State/index.js");
    const { initialCwd } = await load("alchemy/lib/Util/Node.js");
    insist(initialCwd === directory, "alchemy_directory_changed");
    const program = E.gen(function* (): Generator<any, void, any> {
      const stack = yield* A.importStack("alchemy.run.ts");
      insist(stack.stackName === target.prefix, "enrollment_stack_changed");
      const snapshot = yield* A.plan({ stack, stage: "managed", operation: "deploy", dev: false,
        adopt: false, force: false, updateStateStore: false });
      const store = yield* E.provide(E.flatten(State), snapshot.context);
      insist(store.id === "pirate-encrypted-local" && same([...(yield* store.list(expected))].sort(), ids),
        "enrollment_state_changed");
      const rows = () => E.forEach(ids, (fqn: string) => store.get({ ...expected, fqn }));
      const [db, service] = yield* rows();
      const output = yield* store.getOutput(expected);
      const config = canonical(pkg.configuration), last = canonical((recorded ?? pkg).configuration);
      insist(same(output, { profile: "hosted-enrollment", planId: pkg.identity.planId,
        database: target.databaseId, origin: pkg.configuration.policy.serviceOrigin }) &&
        db.attr.databaseId === target.databaseId && db.attr.databaseName === target.prefix + "-hosted-db" &&
        service.attr.workerId === target.workerId && service.attr.workerName === target.prefix &&
        (interrupted || service.attr.versionId === before.versionId) && service.attr.url === output.origin &&
        service.attr.hash.bundle === hashText(JSON.stringify([{ hash: pkg.bundleSha256.slice(2), path: "worker.mjs" }])).slice(2),
        "enrollment_stack_identity_changed");
      const native = snapshot.native, app = native.resources.HostedService;
      function validate() {
        insist(same(snapshot.stack, { name: target.prefix, stage: "managed" }) &&
          same(snapshot.summary, { create: 0, update: 1, adopted: 0,
          replace: 0, delete: 0, orphaned: 0, run: 0, noop: 1 }) &&
          same(Object.keys(native.resources).sort(), ids) && native.defaultMode === "live" &&
          native.selectedFqns === undefined && native.cycleMembers.size === 0 &&
          [native.actions, native.deletions, native.actionDeletions].every(map => Reflect.ownKeys(map).length === 0),
          "unexpected_alchemy_operations");
        for (const [index, row] of [db, service].entries()) {
          const node = native.resources[ids[index]!];
          const broken = interrupted && index === 1;
          insist(row.attr.accountId === target.accountId && (broken ? row.status === "updating" && row.old && !row.old.old :
            ["created", "updated"].includes(row.status) && !row.old) &&
            row.providerMode === "live" && row.fqn === ids[index] && row.logicalId === row.fqn &&
            row.resourceType === (index ? "Cloudflare.Worker" : "Cloudflare.D1Database") &&
            node.resource.FQN === row.fqn && node.resource.Type === row.resourceType && node.resource.Adopt === false &&
            !node.renamedFrom && !node.adoptionBlocked && !node.adopting && !node.deferredAdoption &&
            node.action === (index ? "update" : "noop") && node.mode === "live" && same(node.state, row) &&
            !row.drift && !row.propsIncomplete, "unexpected_alchemy_resource");
        }
        insist(native.resources.HostedDatabase.bindings.length === 0 &&
          same(db.props, { name: db.attr.databaseName, migrations: "./migrations" }) &&
          same(persisted(native.resources.HostedDatabase.resource.Props), db.props), "database_change_refused");
        const previous = service.props.env;
        checkPrivateServices(pkg, previous);
        checkPrivateServices(pkg, app.props.env);
        // What Alchemy last wanted. After a break it can differ from what serves.
        const wanted = Object.hasOwn(previous, registrarBinding);
        insist((recorded ? !wanted : interrupted || wanted === before.armed && before.armed !== armed) &&
          same(Object.keys(previous).sort(), enrollmentNames(pkg, wanted)) &&
          same(previous.DB, db.attr) && previous.HOSTED_COMMUNITY_CONFIGURATION_JSON === last &&
          previous.HOSTED_COMMUNITY_CONFIGURATION_SHA256 === hashText(last) &&
          previous.HOSTED_COMMUNITY_PROFILE === "hosted-enrollment" &&
          same(Object.keys(app.props.env).sort(), enrollmentNames(pkg, bound)), "unexpected_binding_set");
        const site: Record<string, string> = { HOSTED_COMMUNITY_CONFIGURATION_JSON: config,
          HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(config) };
        const strip = (value: unknown) => {
          const props = persisted(value);
          delete props.env[registrarBinding];
          delete props.env[untilBinding];
          if (recorded) for (const name of Object.keys(site)) delete props.env[name];
          return props;
        };
        insist(same(strip(app.props), strip(service.props)) && app.props.main === "./worker/worker.mjs" &&
          app.props.bundle === false && app.props.name === target.prefix, "unexpected_service_change");
        const namesOf = (items: { sid: string }[]) => items.map(item => item.sid).sort();
        insist(same(namesOf(app.bindings), enrollmentNames(pkg, wanted || bound)) && same(namesOf(service.bindings), enrollmentNames(pkg, wanted)),
          "unexpected_binding_delta");
        for (const item of app.bindings) {
          const old = service.bindings.find((b: { sid: string }) => b.sid === item.sid);
          // A repeated repair finds its own worthless value and end time already recorded.
          const written = !interrupted || !old ? "create" : same(persisted(item.data), old.data) ? "noop" : "update";
          if (item.sid === registrarBinding && bound) {
            const next = app.props.env[registrarBinding];
            insist(item.action === written && R.isRedacted(next) && R.value(next) === env[registrarBinding] &&
              same(persisted(item.data), { bindings: [{ name: registrarBinding, type: "secret_text",
                text: env[registrarBinding] }] }), "unexpected_registrar_binding");
          } else if (item.sid === untilBinding && bound) {
            insist(item.action === written && app.props.env[untilBinding] === env[untilBinding] &&
              same(persisted(item.data), { bindings: [{ name: untilBinding, type: "plain_text",
                text: env[untilBinding] }] }), "unexpected_registrar_binding");
          } else if (recorded && Object.hasOwn(site, item.sid)) {
            const text = site[item.sid]!;
            insist(old && item.action === (same(persisted(item.data), old.data) ? "noop" : "update") && app.props.env[item.sid] === text &&
              same(persisted(item.data), { bindings: [{ name: item.sid, type: "plain_text", text }] }), "unexpected_binding_update");
          } else insist(item.action === ([registrarBinding, untilBinding].includes(item.sid) ? "delete" : "noop") &&
            same(persisted(item.data), old.data), "unexpected_binding_update");
        }
      }
      validate();
      yield* E.promise(async () => {
        restore();
        try { await verify(); await change.authorize(); }
        finally { enter(); }
      });
      validate();
      yield* A.apply(snapshot);
      const [unchanged, next] = yield* rows();
      insist(same(unchanged, db) && next.instanceId === service.instanceId && next.attr.workerId === target.workerId &&
        next.attr.versionId !== before.versionId && Object.hasOwn(next.props.env, registrarBinding) === bound &&
        next.props.env.HOSTED_COMMUNITY_CONFIGURATION_JSON === config &&
        same(output, yield* store.getOutput(expected)), "enrollment_update_unconfirmed");
    });
    await E.runPromise(program.pipe(E.provide(A.layer()), E.scoped));
  } finally { restore(); }
}
