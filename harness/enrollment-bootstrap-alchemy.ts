// Single-use operator process. Mirrors enrollment-origin-alchemy's SDK and
// custody boundaries. The optional private verifier also needs its own secret.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { primarySecrets } from "../services/hosted-primary-runtime.ts";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual as same } from "node:util";
import { createPublicClient, http } from "viem";
import { operatorEnvironment } from "../apps/community-wizard/server/operator.ts";
import { canonical, CommunityError, hashJson, hashText, insist, object } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";
import { readBounded } from "../packages/community/ipfs.ts";
import { runnerCloudflareToken, type RunnerCloudflareTokenPorts } from "./cloudflare-runner-token.ts";
import { checkPrivateServices, enrollmentNames, managedCustody } from "./enrollment-origin-alchemy.ts";
import { originProvider } from "./enrollment-origin-provider.ts";
import type { StockPackage } from "./enrollment-origin-package.ts";
import type { BootstrapTransport, Scope } from "./enrollment-bootstrap.ts";

const ids = ["HostedDatabase", "HostedService"];

// Alchemy is loaded from the selected installation, outside root resolution.
export interface OutputGuards {
  isResourceExpr(value: unknown): boolean;
  isPropExpr(value: unknown): boolean;
}
export function requireCreatePlan(snapshot: any, pkg: StockPackage, Output: OutputGuards) {
  const { native } = snapshot;
  const names = enrollmentNames(pkg, false);
  insist(same(snapshot.stack, { name: pkg.prefix, stage: "managed" }) &&
    same(snapshot.summary, { create: 2, update: 0, adopted: 0, replace: 0, delete: 0, orphaned: 0, run: 0, noop: 0 }) &&
    same(Object.keys(native.resources).sort(), ids) && native.defaultMode === "live" &&
    native.selectedFqns === undefined && native.cycleMembers.size === 0 &&
    [native.actions, native.deletions, native.actionDeletions].every(map => Reflect.ownKeys(map).length === 0),
    "bootstrap_alchemy_operations");
  for (const [index, id] of ids.entries()) {
    const node = native.resources[id], resource = node.resource;
    insist(node.action === "create" && node.mode === "live" && resource.FQN === id &&
      resource.Type === (index ? "Cloudflare.Worker" : "Cloudflare.D1Database") &&
      resource.Adopt === false && !resource.FormerFqns?.length && !node.state && !node.renamedFrom && !node.adopting &&
      // Only the Worker has unresolved props. The DB reference is checked below.
      // beta.85 must refuse adoption when it resolves that reference at apply.
      (index ? same(node.deferredAdoption, { adopt: false }) : node.deferredAdoption === undefined) &&
      !node.adoptionBlocked, "bootstrap_alchemy_resource");
  }
  const db = native.resources.HostedDatabase, app = native.resources.HostedService;
  const database = { name: pkg.prefix + "-hosted-db", migrations: "./migrations" };
  insist(!db.bindings.length && [db.resource.Props, db.props].every(props =>
    same(JSON.parse(JSON.stringify(props)), database)), "bootstrap_alchemy_database");
  const config = canonical(pkg.configuration);
  const plain: Record<string, string> = {
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: config,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(config),
  };
  // Never accept a concrete ID on a create. Check both the declared resource
  // and the actual plan, retaining the SDK reference until apply resolves it.
  const referencesDatabase = (expr: any) => Output.isResourceExpr(expr) && expr.src === db.resource;
  insist(app.resource.Props.env.DB === db.resource && referencesDatabase(app.props.env.DB),
    "bootstrap_binding_reference");
  for (const props of [app.resource.Props, app.props]) {
    insist(props.name === pkg.prefix && props.main === "./worker/worker.mjs" && props.bundle === false &&
      props.workersDev.enabled === true && props.workersDev.previewsEnabled === false &&
      props.compatibility.date === pkg.compatibilityDate && !props.assets && !props.crons,
      "bootstrap_alchemy_profile");
    checkPrivateServices(pkg, props.env);
    insist(same(Object.keys(props.env).sort(), names) &&
      Object.entries(plain).every(([key, value]) => props.env[key] === value), "bootstrap_binding_changed");
  }
  insist(same(app.bindings.map((item: any) => item.sid).sort(), names), "bootstrap_binding_changed");
  for (const item of app.bindings) {
    const name = item.sid;
    insist(item.action === "create", "bootstrap_binding_action");
    // beta.85 WorkerAsyncBindings can emit these unset options on a raw
    // row. Do not serialize away unknown fields or accept any extra effect.
    const data = item.data;
    insist(data && Object.hasOwn(data, "bindings") && Reflect.ownKeys(data).every(key =>
      key === "bindings" || (key === "containers" || key === "hyperdrives" || key === "devRemote") &&
        data[key] === undefined), "bootstrap_binding_metadata");
    insist(Array.isArray(data.bindings) && data.bindings.length === 1, "bootstrap_binding_count");
    if (name === "DB") {
      const binding = data.bindings[0];
      insist(binding?.name === "DB" && binding.type === "d1" &&
        same(Object.keys(binding).sort(), ["databaseId", "name", "type"]), "bootstrap_binding_database");
      const id = binding.databaseId;
      insist(Output.isPropExpr(id), "bootstrap_binding_expression");
      insist(id.identifier === "databaseId", "bootstrap_binding_property");
      insist(referencesDatabase(id.expr), "bootstrap_binding_source");
    } else if (name === "HOSTED_PRIMARY_KEYS") {
      const secret = data.bindings[0]?.text;
      insist(pkg.configuration.primary && typeof secret === "string" && secret.length >= 32 &&
        same(data.bindings, [{ name, type: "secret_text", text: secret }]), "bootstrap_binding_payload");
      try {
        const { privateKey } = primarySecrets(pkg.configuration.primary, secret);
        insist(typeof privateKey === "string", "bootstrap_binding_payload");
        const key = createPrivateKey({ key: Buffer.from(privateKey, "base64"), type: "pkcs8", format: "der" });
        insist(createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64") ===
          pkg.configuration.primary.spki, "bootstrap_binding_payload");
      } catch { throw new CommunityError("bootstrap_binding_payload"); }
    } else if (name.startsWith("HNS_")) {
      const route = pkg.configuration.primary?.routes.find(row => row.binding === name);
      insist(route && same(data.bindings, [{ name, type: "vpc_service", serviceId: route.serviceId }]), "bootstrap_binding_payload");
    } else {
      insist(same(data.bindings, [{ name, type: "plain_text", text: plain[name] }]), "bootstrap_binding_payload");
    }
  }
}

// Includes undeployed Workers, which reserve a name without having a script. The page number follows.
export const workersList = "/workers/workers?per_page=100&page=";

// Read-only. Every failure becomes a fixed code, without provider or parser text.
export function cloudflareReader(accountId: string, access: string, send: typeof fetch = fetch):
  Pick<BootstrapTransport, "get" | "scriptAbsent" | "originAbsent"> {
  const api = "https://api.cloudflare.com/client/v4/accounts/" + accountId;
  const absence = "bootstrap_absence_unconfirmed";
  async function read(url: string, expected: number, limit: number, code: string, headers?: Record<string, string>) {
    try {
      const response = await send(url, { method: "GET", headers, signal: AbortSignal.timeout(20000),
        redirect: "error", credentials: "omit", cache: "no-store" });
      if (response.status !== expected || response.redirected || response.headers.has("content-range")) {
        await response.body?.cancel().catch(() => {});
        return { status: response.status };
      }
      return { status: response.status, body: await readBounded(response, limit, expected !== 404) };
    } catch { throw new CommunityError(code); }
  }
  async function json(path: string, expected: number, limit: number, unavailable: string, invalid: string) {
    const { status, body } = await read(api + path, expected, limit, unavailable, { authorization: "Bearer " + access });
    insist(expected !== 404 || status !== 200, "bootstrap_resource_collision");
    insist(body, unavailable);
    try {
      return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    } catch { throw new CommunityError(invalid); }
  }
  return {
    async get(path) {
      const data = await json(path, 200, 8388608, "bootstrap_inventory_unavailable", "bootstrap_inventory_incomplete");
      insist(data.success === true && (path.startsWith(workersList) ? data.errors === null : same(data.errors, [])),
        "bootstrap_inventory_incomplete");
      return data;
    },
    async scriptAbsent(prefix) {
      const data = await json("/workers/scripts/" + prefix, 404, 65536, absence, absence);
      const message = Array.isArray(data.errors) ? data.errors[0]?.message : undefined;
      insist(data.success === false && typeof message === "string" && same(data.errors, [{ code: 10007, message }]) &&
        data.result == null, absence);
    },
    async originAbsent(origin) {
      const { body } = await read(origin + "/", 404, 65536, absence);
      insist(body && body.byteLength > 0, absence);
    },
  };
}

export async function nativeTransport(
  scope: Scope,
  ports?: RunnerCloudflareTokenPorts & {
    openCustody?: typeof managedCustody;
  },
): Promise<BootstrapTransport> {
  const { accountId, projectId, prefix } = scope;
  const clean = operatorEnvironment(process.env);
  insist(clean.PATH && clean.TMPDIR, "operator_environment_required");
  const custody = await (ports?.openCustody ?? managedCustody)(projectId, clean,
    infisicalTarget(scope.infisicalUrl, scope.infisicalEnvironment));
  const access = await runnerCloudflareToken(
    { projectId, accountId, env: clean, custody },
    ports,
  );
  const { state } = custody;
  return {
    state, now: () => Math.floor(Date.now() / 1000),
    client: createPublicClient({ cacheTime: 0, transport: http(scope.rpcUrl, {
      retryCount: 0, timeout: 10000, fetchOptions: { redirect: "error" },
    }) }),
    ...cloudflareReader(accountId, access),
    origin: (deployment, target) => originProvider(deployment, target, true),
    async create(deployment, pkg, authorize) {
      const privateKeys = pkg.configuration.primary
        ? { HOSTED_PRIMARY_KEYS: await custody.read("/services/hosted-enrollment", "HOSTED_PRIMARY_KEYS") } : {};
      const modules = await realpath(join(deployment, "node_modules"));
      const load = (name: string) => import(pathToFileURL(join(modules, name)).href);
      const cwd = process.cwd(), outer = process.env;
      const enter = () => {
        process.chdir(deployment);
        process.env = {
          PATH: clean.PATH, TMPDIR: clean.TMPDIR, HOME: deployment, ALCHEMY_HOME: deployment,
          CI: "true", NO_COLOR: "1", BROWSER: "false", DO_NOT_TRACK: "1",
          CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: access,
          MANAGED_SERVICE_PACKAGE_PROFILE: "hosted-enrollment", MANAGED_WEB2_PREFIX: prefix,
          MANAGED_WEB2_PLAN_ID: pkg.identity.planId, MANAGED_WEB2_PACKAGE_DIGEST: hashJson(pkg),
          PIRATE_WIZARD_STATE_PASSWORD: state, ...privateKeys,
        };
      };
      const restore = () => { process.env = outer; process.chdir(cwd); };
      try {
        enter();
        const A = await load("alchemy/lib/Alchemist/index.js");
        const E = await load("effect/dist/Effect.js");
        const { State } = await load("alchemy/lib/State/index.js");
        const Output = await load("alchemy/lib/Output.js");
        const { initialCwd } = await load("alchemy/lib/Util/Node.js");
        insist(initialCwd === deployment, "alchemy_directory_changed");
        const program = E.gen(function* (): Generator<any, void, any> {
          const stack = yield* A.importStack("alchemy.run.ts");
          insist(stack.stackName === prefix, "bootstrap_alchemy_stack");
          const snapshot = yield* A.plan({ stack, stage: "managed", operation: "deploy", dev: false,
            adopt: false, force: false, updateStateStore: false });
          const store = yield* E.provide(E.flatten(State), snapshot.context);
          const expected = { stack: prefix, stage: "managed" };
          insist(store.id === "pirate-encrypted-local" && [...(yield* store.list(expected))].length === 0 &&
            (yield* store.getOutput(expected)) == null, "bootstrap_alchemy_state");
          yield* E.promise(async () => {
            restore();
            try { await authorize(snapshot, Output); } finally { enter(); }
          });
          requireCreatePlan(snapshot, pkg, Output);
          yield* A.apply(snapshot);
        });
        await E.runPromise(program.pipe(E.provide(A.layer()), E.scoped));
      } finally { restore(); }
    },
  };
}
