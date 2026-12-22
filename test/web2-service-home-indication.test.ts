/** Failure modes written down before the code:
 * 1. The proxy reports a match when the service compared nothing, for example
 *    because the signed target has no HOME or the policy file is missing.
 * 2. The proxy forwards a claim made by the Wizard behind it.
 * 3. A caller without the current session sees the indication.
 * 4. The indication appears on another route or method.
 * 5. The preflight passes on a working session alone, or on its own HOME.
 * 6. The preflight accepts a value it does not know, or repeats it.
 * 7. Stage one, which has no Wizard origin, gains a row.
 * 8. A reply or report contains the HOME value.
 * 9. The policy file changes after the HOME check and before the backend reads
 *    it, so the service runs on, and reports a match for, an unchecked policy.
 * 10. The same, when the first read found no file.
 * 11. Only the signed body is compared, so a changed envelope passes.
 * 12. The refusal keeps the control lease, or comes after startup has begun.
 *
 * The launch, HOME guard, paired proxy and preflight are real. Release
 * verification, the runtime binder and the backend are local stand-ins, because
 * none of them decides the indication. The stand-in backend reads its policy
 * from backend.json, as the installed one does. The stand-in Wizard claims a
 * match on every reply. */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { signRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { evaluateProvisioningInputsPreflight } from "../deploy/linux/web2-provisioning-preflight.ts";
import type { Web2LocalInstallationConfiguration } from "../deploy/linux/web2-service.ts";

const HEADER = "x-pirate-service-home";
const INSTALLATION = "home-indication";
const RECEIVED_HOME = "/fixture-received-home";
const BACKENDS = "__pirateHomeIndicationBackends";

async function freePorts(): Promise<[number, number]> {
  const servers = [createServer(), createServer()];
  for (const server of servers) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const [front, inner] = servers.map((server) => (server.address() as AddressInfo).port);
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  return [front!, inner!];
}

interface LaunchOptions {
  /** The policy record that replaces the first one just before the backend reads it. */
  replacement?: (sign: (body: unknown) => SignedRecord<unknown>) => unknown;
  /** Filled with what the start did after the backend opened, in order. */
  effects?: string[];
}

/** Launch the real service in this process, which received RECEIVED_HOME. */
async function launch(t: TestContext, policyBody: unknown, { replacement, effects = [] }: LaunchOptions = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "web2-home-indication-")));
  const previous = { HOME: process.env.HOME, NODE_PATH: process.env.NODE_PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
  const previousArgv = process.execArgv;
  const restore = () => {
    process.execArgv = previousArgv;
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "home-indication", spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const privateKey = new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" }));
  const sign = (body: unknown) => signRecord(body, trust, privateKey);
  const wizardDirectory = join(root, "wizard"), pairingNonceDirectory = join(root, "pairing");
  for (const path of [wizardDirectory, pairingNonceDirectory, join(root, "service-secrets")])
    await mkdir(path, { mode: 0o700 });
  const savePolicy = (bindingPolicy: unknown) =>
    writeFile(join(root, "service-secrets", "backend.json"), JSON.stringify({ bindingPolicy }), { mode: 0o600 });
  if (policyBody !== undefined) await savePolicy(sign(policyBody));

  const release = signRecord({}, trust, privateKey);
  const registry = ((globalThis as Record<string, unknown>)[BACKENDS] ??= new Map()) as Map<string, unknown>;
  const createWizard = async () => {
    effects.push("wizard");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", [HEADER]: "matched" });
      res.end(JSON.stringify({ view: {} }));
    });
    return {
      server,
      listen: async (port: number) => { server.listen(port, "127.0.0.1"); await once(server, "listening"); },
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  };
  registry.set(root, {
    effects,
    async open(backendFile: string) {
      if (replacement) await savePolicy(replacement(sign));
      const { bindingPolicy } = JSON.parse(await readFile(backendFile, "utf8"));
      return {
        binding: {
          bootstrap: release, trust, policy: bindingPolicy,
          lease: { installationId: INSTALLATION, assertHeld: async () => {} },
        },
        // Renewal recovery is the first step that can change the installation.
        ...(replacement ? { resumeRenewalCutover: async () => { effects.push("renewal"); } } : {}),
        closeControl: async () => { effects.push("closeControl"); },
        createWizard,
      };
    },
  });
  const entry = `globalThis[${JSON.stringify(BACKENDS)}].get(${JSON.stringify(root)})`;
  const backend = join(root, "backend.mjs"), releaseShim = join(root, "release.mjs"), binderShim = join(root, "binder.mjs");
  await writeFile(backend, `export const createWeb2BootstrapInputs = async (backendFile) => ${entry}.open(backendFile);\n`);
  await writeFile(releaseShim, `export const verifyWeb2BootstrapRelease = async () =>
  (${JSON.stringify({ root: join(root, "release"), execution: { nodeVersion: process.version } })});
export const installedExecutionPaths = () =>
  (${JSON.stringify({ backend, node: await realpath(process.execPath), loader: "fixture-loader", wizardDist: root })});\n`);
  await writeFile(binderShim, `export * from ${JSON.stringify(new URL("../deploy/linux/web2-runtime-binding.ts", import.meta.url).href)};
export const createWeb2RuntimeBinder = async () => {
  ${entry}.effects.push("binder");
  return { retained: async () => null };
};\n`);

  const [frontPort, innerPort] = await freePorts();
  const runtimeProfileFile = join(root, "web2-runtime-profile.json");
  await writeFile(runtimeProfileFile, JSON.stringify({
    schema: "pirate.linux-web2-runtime/1", installationId: INSTALLATION, backendConfigurationFile: backend,
    wizardDirectory, pairingNonceDirectory, frontPort, innerPort,
  }), { mode: 0o600 });
  const config = {
    schema: "pirate.web2-local-installation/1", release, trust, runtimeProfileFile,
  } as unknown as Web2LocalInstallationConfiguration;

  const serviceUrl = new URL(`../deploy/linux/web2-service.ts?home-indication=${randomUUID()}`, import.meta.url).href;
  const shims = new Map([
    ["./installed-release.ts", pathToFileURL(releaseShim).href],
    ["./web2-runtime-binding.ts", pathToFileURL(binderShim).href],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const url = context.parentURL === serviceUrl ? shims.get(specifier) : undefined;
      return url ? { shortCircuit: true, url } : next(specifier, context);
    },
  });
  let session: { origin: string; pairingCode: string; reissuePairing(): Promise<unknown>; shutdownService(): Promise<void> } | undefined;
  t.after(async () => {
    await session?.shutdownService();
    registry.delete(root);
    await rm(root, { recursive: true, force: true });
  });
  try {
    const service = (await import(serviceUrl)) as typeof import("../deploy/linux/web2-service.ts");
    process.env.HOME = RECEIVED_HOME;
    delete process.env.NODE_PATH;
    delete process.env.NODE_OPTIONS;
    process.execArgv = ["--import", "fixture-loader"];
    session = await service.launchWeb2LocalInstallation(config, join(root, "web2-local-installation.json"));
  } finally {
    restore();
    hooks.deregister();
  }
  const started = session;
  const origin = new URL(started.origin).origin;
  const paired = await fetch(origin + "/pair", {
    method: "POST", redirect: "manual",
    headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: started.pairingCode }),
  });
  assert.equal(paired.status, 303);
  assert.equal(paired.headers.get(HEADER), null);
  const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
  return {
    origin, cookie,
    reissue: () => started.reissuePairing(),
    async read(path = "/api/web2/state", method = "GET", session: string | undefined = cookie) {
      const response = await fetch(origin + path, { method, headers: { Origin: origin, ...(session ? { cookie: session } : {}) } });
      const text = await response.text();
      assert(!(text + JSON.stringify([...response.headers])).includes(RECEIVED_HOME));
      return { status: response.status, home: response.headers.get(HEADER) };
    },
  };
}

async function homeRows(origin: string | undefined, cookie?: string) {
  const report = await evaluateProvisioningInputsPreflight(
    origin ? { wizard: { origin } } : {},
    cookie ? { wizardCookie: cookie } : {},
  );
  assert(!JSON.stringify(report).includes(RECEIVED_HOME));
  return {
    rows: report.rows.filter((row) => row.section === "paired_service"),
    providers: report.rows.filter((row) => row.section === "wizard_providers"),
  };
}

const targetWith = (home: string) => ({ target: { environment: { HOME: home } } });

test("a service that matched its signed HOME says so once, to its paired session only, and the preflight passes that row", async (t) => {
  const service = await launch(t, targetWith(RECEIVED_HOME));
  assert.deepEqual(await service.read(), { status: 200, home: "matched" });
  assert.deepEqual(await service.read("/api/web2/state", "GET", ""), { status: 403, home: null });
  assert.deepEqual(await service.read("/api/linux/state"), { status: 200, home: null });
  assert.deepEqual(await service.read("/api/web2/state", "POST"), { status: 200, home: null });

  const { rows } = await homeRows(service.origin, service.cookie);
  assert.deepEqual(rows.map((row) => [row.check, row.status]), [["signed_home", "PASS"]]);
  assert.deepEqual((await homeRows(service.origin)).rows.map((row) => row.status), ["REFUSE_MISSING_EVIDENCE"]);

  await service.reissue();
  assert.deepEqual(await service.read(), { status: 403, home: null });
});

test("a paired service that compared nothing gives no indication, even when its Wizard claims one", async (t) => {
  for (const body of [{}, { target: {} }, { target: { environment: {} } }, targetWith("")]) {
    const service = await launch(t, body);
    assert.deepEqual(await service.read(), { status: 200, home: null }, JSON.stringify(body));
    const { rows } = await homeRows(service.origin, service.cookie);
    assert.deepEqual(rows.map((row) => row.status), ["REFUSE_MISSING_EVIDENCE"], JSON.stringify(body));
  }
});

test("a policy that differs from the one the HOME check read stops the start, which releases its control lease and does nothing else", async (t) => {
  const matching = targetWith(RECEIVED_HOME);
  const cases: Array<[string, unknown, NonNullable<LaunchOptions["replacement"]>]> = [
    ["another signed HOME", matching, (sign) => sign(targetWith("/fixture-unchecked-home"))],
    ["the same HOME in another signed policy", matching, (sign) => sign({ ...matching, generation: 2 })],
    ["the same signed body in another envelope", matching, (sign) => ({ ...sign(matching), note: "changed" })],
    ["a signed HOME where the first policy had none", {}, (sign) => sign(matching)],
    ["a policy where the first read found no file", undefined, (sign) => sign(matching)],
  ];
  for (const [name, first, replacement] of cases) {
    const effects: string[] = [];
    await assert.rejects(launch(t, first, { replacement, effects }), { message: "web2_service_policy_changed" }, name);
    assert.deepEqual(effects, ["closeControl"], name);
  }
});

test("a policy file missing at both reads keeps the backend's own error", async (t) => {
  const effects: string[] = [];
  await assert.rejects(launch(t, undefined, { effects }), { code: "ENOENT" });
  assert.deepEqual(effects, []);
});

test("the preflight refuses an unknown value without repeating it, and an unreachable service", async (t) => {
  let value = "";
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", [HEADER]: value });
    res.end(JSON.stringify({ view: {} }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  t.after(close);
  for (value of ["MATCHED", "matched, matched", "fixture-unknown-value"]) {
    const { rows } = await homeRows(origin);
    assert.deepEqual(rows.map((row) => row.status), ["REFUSE_MISMATCH"], value);
    assert(!rows[0]!.detail.includes(value));
  }
  await close();
  assert.deepEqual((await homeRows(origin)).rows.map((row) => row.status), ["REFUSE_UNREACHABLE"]);
});

test("stage one, without a Wizard origin, keeps exactly its two provider refusals", async () => {
  const { rows, providers } = await homeRows(undefined);
  assert.deepEqual(rows, []);
  assert.deepEqual(providers.map((row) => [row.check, row.status]), [
    ["storage_provider", "REFUSE_MISSING_EVIDENCE"],
    ["speech_provider", "REFUSE_MISSING_EVIDENCE"],
  ]);
});
