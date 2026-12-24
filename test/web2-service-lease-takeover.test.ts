/** Failure modes written down before the code:
 * 1. A service that was killed can never start again, because its lock remains.
 * 2. A start takes the lock of a service that is running or only stopped (T).
 * 3. Two starts after one crash both believe they own the installation.
 * 4. After a reboot another process has the old PID and start time, so the dead
 *    service looks alive for as long as that process runs.
 * 5. A lock from another PID namespace is judged by the wrong process table. A
 *    container can present its own boot ID, so a changed one is no proof there.
 * 6. A start takes a dead lock that belongs to an upgrade or an offline tool, or
 *    an upgrade or an ordinary acquisition takes a dead service's lock.
 * 7. An older untagged lock is taken without its matching boot journal.
 * 8. A takeover runs while a maintenance guard is present.
 * 9. The installed backend does not pass the service start through, or lets an
 *    offline tool take over.
 * 10. The PID of a dead upgrade now belongs to root, whose namespaces nobody
 *    else can read, and no later upgrade gets the lock.
 * 11. A lost terminal ends the service or its boot wrapper without cleanup, or
 *    a write to that terminal aborts the cleanup.
 * 12. A full disk refuses the last record of a stopped service, so it keeps the
 *    lock and hangs without serving. Any other failure must still keep the lock.
 *
 * Holders are real processes ended by real signals. A reboot, a foreign
 * namespace and PID reuse are made by editing the lock such a process left. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as backend from "../backend-production-web2.ts";
import { processIdentity } from "../deploy/linux/backend-state.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { assertStartAllowed, RETURN_GUARD } from "../deploy/linux/maintenance-guard.ts";
import {
  acquireWeb2ServiceControl,
  type AcquireWeb2ServiceControlOptions,
} from "../deploy/linux/web2-service-lease.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { fixtureOriginSigner, pairedNamedOrigin } from "./fixtures/paired-named-origin.ts";
import { hostedOriginFixture } from "./fixtures/web2-hosted-origin.ts";

const INSTALLATION = "takeover-fixture";
const LEASE = new URL("../deploy/linux/web2-service-lease.ts", import.meta.url).href;
const OTHER_BOOT = "00000000-0000-4000-8000-000000000000";
const STILL_ACTIVE = /web2_service_control_owner_still_active/;
const NOT_RECLAIMABLE = /web2_service_control_lock_not_reclaimable/;

type Lock = Record<string, unknown> & { operationId: string; holder: Record<string, unknown> };

async function control(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "web2-takeover-")));
  const directory = join(root, "control"), maintenanceDirectory = join(root, "maintenance");
  for (const path of [directory, maintenanceDirectory]) await mkdir(path, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(directory, "active-web2-service.json");
  const service: AcquireWeb2ServiceControlOptions = {
    ownerKind: "web2-service",
    reclaimDeadService: { maintenanceDirectory },
  };
  return {
    root, directory, maintenanceDirectory, path, service,
    read: async () => JSON.parse(await readFile(path, "utf8")) as Lock,
    /** Change what a real holder left behind. */
    async edit(change: (lock: Lock) => void) {
      const lock = JSON.parse(await readFile(path, "utf8")) as Lock;
      change(lock);
      await writeFile(path, JSON.stringify(lock) + "\n");
    },
    start: (installationId = INSTALLATION) => acquireWeb2ServiceControl(directory, installationId, service),
    async refuses(reason: RegExp | { code: string }, options = service, installationId = INSTALLATION) {
      const before = await readFile(path);
      await assert.rejects(acquireWeb2ServiceControl(directory, installationId, options), reason);
      assert.deepEqual(await readFile(path), before, "a refused takeover leaves the lock as it was");
    },
  };
}

/** A separate process that takes the lock and keeps it until it is signalled. */
async function hold(
  t: TestContext,
  directory: string,
  options?: AcquireWeb2ServiceControlOptions,
  installationId = INSTALLATION,
) {
  const script = `import { acquireWeb2ServiceControl } from ${JSON.stringify(LEASE)};
    const [directory, installationId, options] = process.argv.slice(1);
    const { lease } = await acquireWeb2ServiceControl(directory, installationId, JSON.parse(options));
    process.stdout.write(lease.directory + "\\n");
    setInterval(() => {}, 1000);`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, directory, installationId, JSON.stringify(options ?? {})],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const ended = once(child, "exit");
  let errors = "";
  child.stderr!.on("data", (chunk) => { errors += chunk; });
  const end = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  };
  t.after(end);
  const journal = await Promise.race([
    once(child.stdout!, "data").then(([line]) => String(line).trim()),
    ended.then(() => null),
  ]);
  return { child, journal, kill: end, errors: () => errors };
}

test("a service killed with SIGKILL starts again, once, and keeps the killed boot's journal", async (t) => {
  const f = await control(t);
  const first = await hold(t, f.directory, f.service);
  assert(first.journal, first.errors());
  const killed = await f.read();
  const original = await readFile(join(first.journal, "active-operation.json"));
  await first.kill();

  const starts = await Promise.all([hold(t, f.directory, f.service), hold(t, f.directory, f.service)]);
  const won = starts.filter((start) => start.journal), lost = starts.filter((start) => !start.journal);
  assert.equal(won.length, 1, starts.map((start) => start.errors()).join("\n"));
  assert.match(lost[0]!.errors(), STILL_ACTIVE);
  assert.equal((await f.read()).holder.hostPid, won[0]!.child.pid);
  assert.deepEqual(await readFile(join(first.journal, "active-operation.json")), original);
  const records = await Promise.all((await readdir(won[0]!.journal!)).map(async (name) =>
    JSON.parse(await readFile(join(won[0]!.journal!, name), "utf8"))));
  const takeover = records.find((record) => record.phase === "web2-service-control-dead-service-lock-reclaimed");
  assert.equal(takeover?.facts.previousOperationId, killed.operationId);
  assert.equal(takeover?.facts.proof, "process-absent");

  await won[0]!.kill();
  const again = await f.start();
  await again.closeControl();
  await assert.rejects(lstat(f.path), { code: "ENOENT" });
});

test("a live service keeps its lock, tagged or untagged, running or stopped", async (t) => {
  for (const tagged of [true, false]) {
    const f = await control(t);
    const owner = await hold(t, f.directory, tagged ? f.service : undefined);
    assert(owner.journal, owner.errors());
    await f.refuses(STILL_ACTIVE);
    owner.child.kill("SIGSTOP");
    await f.refuses(STILL_ACTIVE);
  }
});

test("a reboot frees the lock even when another process now has the old PID and start time", async (t) => {
  const f = await control(t);
  await (await hold(t, f.directory, f.service)).kill();
  const reused = await processIdentity(process.pid);
  // On the same boot the same facts mean the owner is this live process.
  await f.edit((lock) => { lock.holder = { ...reused }; });
  await f.refuses(STILL_ACTIVE);
  await f.edit((lock) => { lock.bootId = "unknown"; });
  await f.refuses(NOT_RECLAIMABLE);
  await f.edit((lock) => { lock.bootId = OTHER_BOOT; });
  await (await f.start()).closeControl();
});

test("an untagged lock from an older release needs its own boot journal", async (t) => {
  const f = await control(t);
  const old = await hold(t, f.directory);
  assert(old.journal, old.errors());
  await old.kill();
  const lock = await f.read();
  assert.deepEqual(Object.keys(lock), ["schema", "installationId", "operationId", "holder"]);

  const active = join(old.journal, "active-operation.json"), saved = await readFile(active);
  await writeFile(active, JSON.stringify({ ...JSON.parse(saved.toString()), operationId: "web2-service-other" }));
  await f.refuses(NOT_RECLAIMABLE);
  await writeFile(active, saved);

  const intent = join(old.journal, (await readdir(old.journal)).find((name) => name.startsWith("intent-"))!);
  const recorded = await readFile(intent);
  const elsewhere = JSON.parse(recorded.toString());
  elsewhere.intent.controlDirectory = join(f.root, "agent-control");
  await writeFile(intent, JSON.stringify(elsewhere));
  await f.refuses(NOT_RECLAIMABLE);
  await writeFile(intent, recorded);

  // The lock and its journal must also name the same owner.
  await f.edit((edited) => { edited.holder = { ...edited.holder, hostGroup: 1 }; });
  await f.refuses(NOT_RECLAIMABLE);
  await writeFile(f.path, JSON.stringify(lock) + "\n");
  await (await f.start()).closeControl();
});

test("a lock from another PID namespace is refused, whatever boot it names", async (t) => {
  for (const tagged of [true, false]) {
    const f = await control(t);
    await (await hold(t, f.directory, tagged ? f.service : undefined)).kill();
    await f.edit((lock) => { lock.holder.pidNamespace = "pid:[1]"; });
    await f.refuses(NOT_RECLAIMABLE);
    if (!tagged) continue;
    await f.edit((lock) => { lock.bootId = OTHER_BOOT; });
    await f.refuses(NOT_RECLAIMABLE);
  }
});

test("a maintenance guard stops the takeover until it is gone", async (t) => {
  const f = await control(t);
  await (await hold(t, f.directory, f.service)).kill();
  const guard = join(f.maintenanceDirectory, "maintenance-guard.json");
  await writeFile(guard, "{}\n", { mode: 0o600 });
  await f.refuses(/deployment_in_maintenance_reconcile_original_operation/);
  await rm(guard);
  await (await f.start()).closeControl();
});

test("after a power cut in a return the Wizard opens again, and the site still cannot start", async (t) => {
  const f = await control(t);
  await (await hold(t, f.directory, f.service)).kill();
  await f.edit((lock) => { lock.bootId = OTHER_BOOT; });
  const guard = join(f.maintenanceDirectory, "maintenance-guard.json");
  await writeFile(guard, JSON.stringify({ schema: RETURN_GUARD, copySha256: "a".repeat(64) }), { mode: 0o600 });
  await (await f.start()).closeControl();
  await assert.rejects(assertStartAllowed(f.maintenanceDirectory), /deployment_in_maintenance/);
  // A guard that the cut left half written says nothing, so it stops everything.
  await (await hold(t, f.directory, f.service)).kill();
  await writeFile(guard, '{"schema":"pirate.comm');
  await f.refuses(/JSON/);
});

test("each owner takes over only its own kind", async (t) => {
  const upgrade: AcquireWeb2ServiceControlOptions = {
    ownerKind: "web2-upgrade-cli", reclaimDeadOwnerKind: "web2-upgrade-cli",
  };
  for (const options of [upgrade, { ownerKind: "web2-offline-tool" } as const]) {
    const f = await control(t);
    await (await hold(t, f.directory, options)).kill();
    await f.refuses(NOT_RECLAIMABLE);
    if (options === upgrade)
      await (await acquireWeb2ServiceControl(f.directory, INSTALLATION, upgrade)).closeControl();
  }
  const f = await control(t);
  await (await hold(t, f.directory, f.service)).kill();
  await f.refuses(NOT_RECLAIMABLE, upgrade);
  // The host agent and every other plain acquisition still never take over.
  await f.refuses({ code: "EEXIST" }, {});
  await f.refuses(NOT_RECLAIMABLE, f.service, "another-installation");
  await (await f.start()).closeControl();
});

test("an upgrade takes over a dead upgrade's lock although root now has its PID", async (t) => {
  const upgrade: AcquireWeb2ServiceControlOptions = {
    ownerKind: "web2-upgrade-cli", reclaimDeadOwnerKind: "web2-upgrade-cli",
  };
  const f = await control(t);
  const owner = await hold(t, f.directory, upgrade);
  assert(owner.journal, owner.errors());
  await f.refuses(STILL_ACTIVE, upgrade);
  await owner.kill();
  await f.edit((lock) => { lock.holder.hostPid = 1; });
  await (await acquireWeb2ServiceControl(f.directory, INSTALLATION, upgrade)).closeControl();

  // After a reboot the same PID and start time prove nothing about the owner.
  await (await hold(t, f.directory, upgrade)).kill();
  const reused = await processIdentity(process.ppid);
  await f.edit((lock) => { lock.holder = { ...reused }; });
  await f.refuses(STILL_ACTIVE, upgrade);
  await f.edit((lock) => { lock.bootId = OTHER_BOOT; });
  await (await acquireWeb2ServiceControl(f.directory, INSTALLATION, upgrade)).closeControl();
});

test("a host agent takes over only an agent's lock and may start under a maintenance guard", async (t) => {
  const f = await control(t);
  const agent: AcquireWeb2ServiceControlOptions = {
    ownerKind: "web2-host-agent", reclaimDeadService: { maintenanceDirectory: null },
  };
  await writeFile(join(f.maintenanceDirectory, "maintenance-guard.json"), "{}\n", { mode: 0o600 });
  const owner = await hold(t, f.directory, agent);
  assert(owner.journal, owner.errors());
  await f.refuses(STILL_ACTIVE, agent);
  await owner.kill();
  await f.refuses(NOT_RECLAIMABLE);
  await (await acquireWeb2ServiceControl(f.directory, INSTALLATION, agent)).closeControl();

  await (await hold(t, f.directory, f.service)).kill();
  await f.refuses(NOT_RECLAIMABLE, agent);
  // A service cannot leave out the guard.
  await f.refuses(/web2_service_control_options_invalid/, { ...agent, ownerKind: "web2-service" });
});

test("the installed backend takes over for a service start only", async (t) => {
  const f = await control(t), origin = await hostedOriginFixture(t);
  const installationId = origin.inputs.hostInstallationId!;
  const named = await pairedNamedOrigin(origin.directory, origin.inputs.policy, installationId, "ens", origin.inputs.clock);
  const { trust, sign } = fixtureOriginSigner("release");
  const artifactDigest = "1".repeat(64), sourceDigest = "2".repeat(64);
  const file = join(f.root, "backend.json");
  await writeFile(file, JSON.stringify({
    schema: "pirate.production-web2-bootstrap/1", installationId, trust,
    bootstrap: sign({ schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest }),
    bindingPolicy: sign({
      schema: "pirate.web2-runtime-binding-policy/1", installationId,
      graph: { installationId, applicationBindings: [], secretBindings: [], actors: [] },
      target: { installationId, maintenanceDirectory: f.maintenanceDirectory },
      bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest,
      origin: named.origin, ingress: named.ingress,
    }),
    controlDirectory: f.directory,
    // Startup stops at this missing file, just after it has taken the lock.
    keyAuthenticationFile: join(f.root, "absent-key"),
    keyAgent: { socket: "/unused", web2SigningDirectory: "/unused" },
    managedInputsFile: "/unused", managedInputsTrust: trust,
    rpcTransportUrl: origin.inputs.deployment.rpcUrl, signingOrigin: "https://signing.example",
    wizardDirectory: origin.directory,
    media: { keyRef: "media", keyGeneration: 1 }, speech: { keyRef: "speech", keyGeneration: 1 },
    dns: { serverIpv4: "203.0.113.10" }, canonicalIngress: { port: 443, caFile: "/unused" },
    wizard: { policy: policyDocument(origin.inputs.policy) },
  }), { mode: 0o600 });
  const past = { code: "ENOENT", path: join(f.root, "absent-key") };
  const opens = [
    (start?: { serviceStart: boolean }) => backend.createWeb2BootstrapInputs(file, start),
    (start?: { serviceStart: boolean }) => backend.createHostedWeb2BootstrapInputs(file, named.forInstallation, start),
  ];
  for (const open of opens) {
    await (await hold(t, f.directory, f.service, installationId)).kill();
    await assert.rejects(open(), { code: "EEXIST" });
    await assert.rejects(open({ serviceStart: false }), { code: "EEXIST" });
    const guard = join(f.maintenanceDirectory, "maintenance-guard.json");
    await writeFile(guard, "{}\n", { mode: 0o600 });
    await assert.rejects(open({ serviceStart: true }), /deployment_in_maintenance/);
    await rm(guard);
    await assert.rejects(open({ serviceStart: true }), past);
    await assert.rejects(lstat(f.path), { code: "ENOENT" });
  }
});

/** The real boot wrapper and service entrypoints. Release verification, the
 * runtime binder and the backend are stand-ins. The lease is the real one. */
async function bootService(t: TestContext) {
  const f = await control(t);
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "takeover", spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const sign = (body: unknown) =>
    signRecord(body, trust, new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" })));
  const wizardDirectory = join(f.root, "wizard"), pairingNonceDirectory = join(f.root, "pairing");
  for (const path of [wizardDirectory, pairingNonceDirectory, join(f.root, "service-secrets")])
    await mkdir(path, { mode: 0o700 });
  await writeFile(join(f.root, "service-secrets", "backend.json"), JSON.stringify({ bindingPolicy: sign({}) }), { mode: 0o600 });
  const source = (name: string) => new URL("../deploy/linux/" + name, import.meta.url).href;
  const loader = join(f.root, "loader.mjs"), backendFile = join(f.root, "backend.mjs");
  const releaseShim = join(f.root, "release.mjs"), binderShim = join(f.root, "binder.mjs");
  await writeFile(backendFile, `import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { acquireWeb2ServiceControl } from ${JSON.stringify(LEASE)};
export const createWeb2BootstrapInputs = async (backendFile) => {
  const { bindingPolicy } = JSON.parse(await readFile(backendFile, "utf8"));
  const control = await acquireWeb2ServiceControl(${JSON.stringify(f.directory)}, ${JSON.stringify(INSTALLATION)}, ${JSON.stringify(f.service)});
  return {
    binding: { bootstrap: ${JSON.stringify(sign({}))}, trust: ${JSON.stringify(trust)}, policy: bindingPolicy, lease: control.lease },
    async closeControl() {
      process.stderr.write("closing control\\n");
      await new Promise((resolve) => setTimeout(resolve, 50));
      await control.closeControl();
    },
    async createWizard() {
      const server = createServer((_req, res) => res.end("{}"));
      return { server,
        listen: async (port) => { server.listen(port, "127.0.0.1"); await once(server, "listening"); },
        close: () => new Promise((resolve) => server.close(() => resolve())) };
    },
  };
};\n`);
  await writeFile(releaseShim, `export const verifyWeb2BootstrapRelease = async () => (${JSON.stringify({
    root: join(f.root, "release"), sourceHead: "fixture", artifactDigest: "fixture", execution: { nodeVersion: process.version },
  })});
export const installedExecutionPaths = () => (${JSON.stringify({
    backend: backendFile, node: await realpath(process.execPath), loader, wizardDist: f.root,
    main: fileURLToPath(source("web2-service.ts")),
  })});\n`);
  await writeFile(binderShim, `export * from ${JSON.stringify(source("web2-runtime-binding.ts"))};
export const createWeb2RuntimeBinder = async () => ({ retained: async () => null });\n`);
  await writeFile(loader, `import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const parents = ${JSON.stringify([source("web2-service.ts"), source("web2-service-boot.ts")])};
const shims = { "./installed-release.ts": ${JSON.stringify(releaseShim)}, "./web2-runtime-binding.ts": ${JSON.stringify(binderShim)} };
registerHooks({ resolve(specifier, context, next) {
  return parents.includes(context.parentURL) && Object.hasOwn(shims, specifier)
    ? { shortCircuit: true, url: pathToFileURL(shims[specifier]).href } : next(specifier, context);
} });\n`);
  const servers = [createServer(), createServer()];
  for (const server of servers) { server.listen(0, "127.0.0.1"); await once(server, "listening"); }
  const [frontPort, innerPort] = servers.map((server) => (server.address() as AddressInfo).port);
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  const runtimeProfileFile = join(f.root, "web2-runtime-profile.json"), configurationFile = join(f.root, "web2-local-installation.json");
  await writeFile(runtimeProfileFile, JSON.stringify({
    schema: "pirate.linux-web2-runtime/1", installationId: INSTALLATION, backendConfigurationFile: backendFile,
    wizardDirectory, pairingNonceDirectory, frontPort, innerPort,
  }), { mode: 0o600 });
  await writeFile(configurationFile, JSON.stringify({
    schema: "pirate.web2-local-installation/1", release: sign({}), trust, runtimeProfileFile,
  }), { mode: 0o600 });

  const wrapper: ChildProcess = spawn(
    process.execPath, ["--import", loader, fileURLToPath(source("web2-service-boot.ts")), configurationFile],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const ended = once(wrapper, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  let errors = "", service: number | undefined;
  wrapper.stderr!.on("data", (chunk) => { errors += chunk; });
  t.after(() => {
    for (const pid of [wrapper.pid, service]) try { process.kill(pid!, "SIGKILL"); } catch { /* already ended */ }
  });
  await Promise.race([
    once(wrapper.stdout!, "data"),
    ended.then(([code, signal]) => assert.fail(`service ended before pairing: ${code} ${signal} ${errors}`)),
  ]);
  service = (await f.read()).holder.hostPid as number;
  assert.notEqual(service, wrapper.pid);
  return { ...f, wrapper, ended, service };
}

test("SIGTERM and SIGHUP stop the service through its boot wrapper, even when the terminal is gone", async (t) => {
  for (const [signal, terminalLost] of [["SIGTERM", false], ["SIGTERM", true], ["SIGHUP", false], ["SIGHUP", true]] as const) {
    const f = await bootService(t);
    if (terminalLost) for (const stream of [f.wrapper.stdout!, f.wrapper.stderr!]) stream.destroy();
    f.wrapper.kill(signal);
    assert.deepEqual(await f.ended, [0, null], `${signal} ${terminalLost}`);
    await assert.rejects(lstat(f.path), { code: "ENOENT" });
    assert.equal(await processIdentity(f.service), null);
  }
});

test("a stopped service gives up its lock on a full disk, but not on another write failure", async (t) => {
  const originalOpen = fs.promises.open;
  t.after(() => { fs.promises.open = originalOpen; syncBuiltinESMExports(); });
  const failWrites = (code: string) => {
    fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
      const file = await originalOpen(...args);
      if (String(args[0]).includes("/service-boot-") && Number(args[1]) & fs.constants.O_CREAT)
        file.writeFile = async () => { throw Object.assign(new Error(code), { code }); };
      return file;
    }) as typeof originalOpen;
    syncBuiltinESMExports();
  };
  const f = await control(t);
  const broken = await f.start();
  failWrites("EIO");
  await assert.rejects(broken.closeControl(), { code: "EIO" });
  await lstat(f.path);
  failWrites("ENOSPC");
  await broken.closeControl();
  await assert.rejects(lstat(f.path), { code: "ENOENT" });
  fs.promises.open = originalOpen;
  syncBuiltinESMExports();
  await (await f.start()).closeControl();

  // A full disk does not excuse a lock that is no longer this owner's.
  const lost = await f.start();
  await f.edit((lock) => { lock.operationId = "someone-else"; });
  failWrites("ENOSPC");
  await assert.rejects(lost.closeControl(), /web2_service_control_changed/);
  await lstat(f.path);
});
