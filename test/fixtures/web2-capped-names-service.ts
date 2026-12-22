// A real service lease, ENS open and Caddy start on ports 80 and 443, held by a
// process with the capability of the installed unit. Everything that reads it is a
// separate process of the same user without any capability. The parent test gives
// this file a private network namespace, a port floor and that capability. The host
// is made here, so an ordinary user owns it even when the parent test is root.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { processIdentity } from "../../deploy/linux/backend-state.ts";
import { startPublicIngress } from "../../deploy/linux/public-ingress.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { withoutCapabilities } from "../../deploy/linux/shared-ingress.ts";
import { openWeb2EnsMirrorOrDisable } from "../../deploy/linux/web2-ens-mirror.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { sharedLeaf } from "./shared-ingress.ts";
import { createInstalledHostFixture, SAMPLE_COMMUNITY_ID, sha256Hex } from "./web2-installed-host.ts";

export interface CappedNamesOptions { badLeaf?: boolean; badAdmission?: boolean }
interface CappedNamesInput {
  control: string;
  maintenance: string;
  configurationFile: string;
  installationId: string;
  badLeaf: boolean;
  ens: { wizardDirectory: string; admissionFile: string; expectedSha256: string; trust: { keyId: string; spki: string }; origin: string };
}
const [mode, raw] = process.argv.slice(2);
assert.notEqual(process.getuid!(), 0, "an ordinary user runs the service and owns the host");
const host = mode === "service" ? null : await installedHost(JSON.parse(raw!) as CappedNamesOptions);
const input = host?.input ?? JSON.parse(raw!) as CappedNamesInput;

async function installedHost(options: CappedNamesOptions) {
  const approved = generateKeyPairSync("ed25519"), origin = "https://community.example.test";
  const trust = { keyId: "ens-key", spki: approved.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const admission = JSON.stringify(signRecord({
    schema: "pirate.web2-ens-mirror-admission/1", installationId: "inst-web2-inspect-01", canonicalOrigin: origin,
    receipt: { schema: "pirate.listener-offline-check/1", canonicalOrigin: origin, expectedCommunityId: SAMPLE_COMMUNITY_ID,
      sourceCommit: "c".repeat(40), rootCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      carSha256: "d".repeat(64), releaseManifestSha256: "e".repeat(64) },
    carFile: "/unused/site.car",
    ensConfig: { rpcUrl: "https://ens-rpc.example", keyLabel: "approved-listener",
      expectedIpns: "k51qzi5uqu5dgjzqhjs5bljlzxk4xmj5qbpu8rlpt9lfqmvs9aqlwmgczp8ry0", allowCreate: false },
  }, trust, approved.privateKey.export({ format: "der", type: "pkcs8" }))) + "\n";
  const fx = await createInstalledHostFixture({ names: { hnsRedirect: { hnsHostname: "club.18p" }, ensMirrorAdmissionSha256: sha256Hex(admission) } });
  const control = join(fx.root, "control"), admissionFile = join(fx.root, "ens-admission.json");
  // Only the real service below writes the lease records.
  await rm(control, { recursive: true });
  await mkdir(control, { mode: 0o700 });
  await writeFile(admissionFile, admission + (options.badAdmission ? " " : ""), { mode: 0o600 });
  const input: CappedNamesInput = { control, maintenance: join(fx.root, "maintenance"), configurationFile: fx.configFile,
    installationId: "inst-web2-inspect-01", badLeaf: options.badLeaf === true,
    ens: { wizardDirectory: join(fx.root, "wizard"), admissionFile, expectedSha256: sha256Hex(admission), trust, origin } };
  return { input, cleanup: fx.cleanup };
}

async function service() {
  const f = await ingressFixture();
  try {
    const control = await acquireWeb2ServiceControl(input.control, input.installationId,
      { ownerKind: "web2-service", reclaimDeadService: { maintenanceDirectory: input.maintenance } });
    const mirror = await openWeb2EnsMirrorOrDisable({
      wizardDirectory: input.ens.wizardDirectory, admissionFile: input.ens.admissionFile, trust: input.ens.trust,
      installationId: input.installationId, canonicalIngress: { port: 443, caFile: "/unused" }, lease: control.lease,
      bindingPolicy: { origin: input.ens.origin, ensMirrorAdmissionSha256: input.ens.expectedSha256, graph: {} } as never,
    });
    const hnsRedirect = await sharedLeaf(f.root, "DNS:club.18p", "club.18p");
    if (input.badLeaf) await rm(hnsRedirect.tlsCertFile);
    const edge = await startPublicIngress({ ...f.ingress, hnsRedirect, origin: "https://community.test", httpPort: 80, httpsPort: 443,
      tls: { kind: "public-acme", directory: "https://127.0.0.1:1/directory" } }, control.lease, () => control.lease.assertHeld());
    process.stdout.write(JSON.stringify({ boot: control.lease.directory, mirror: Boolean(mirror), caddy: edge.identity.hostPid }) + "\n");
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === "release") {
        await edge.stop();
        await control.closeControl();
      }
      process.stdout.write(line + "\n");
    }
  } finally { await f.close(); }
}

const execute = promisify(execFile);
const flags = process.execArgv.filter(flag => !flag.startsWith("--test"));
const plain = async (...args: string[]) => {
  const [command, ...rest] = withoutCapabilities(process.execPath, [...flags, ...args]);
  return JSON.parse((await execute(command, rest, { timeout: 20000, maxBuffer: 2 ** 22 })).stdout);
};
const inspect = async () => {
  const report = await plain("deploy/linux/web2-host-inspect-cli.ts", input.configurationFile);
  return { ...report.names, holder: report.leases.controlLock.holder?.lifetime ?? null,
    notices: report.explanations.filter((row: { stage: string }) => row.stage === "names").map((row: { code: string }) => row.code) };
};
/** What a process of the same user without capabilities learns and may take. */
const outsider = (pid: number, options: object) => plain("--input-type=module", "-e", `
  const { processIdentity } = await import(process.cwd() + "/deploy/linux/backend-state.ts");
  const { acquireWeb2ServiceControl } = await import(process.cwd() + "/deploy/linux/web2-service-lease.ts");
  const failure = error => error.code === "ERR_ASSERTION" || !error.code ? error.message.split("\\n")[0] : error.code;
  const [pid, control, installationId, options] = process.argv.slice(1);
  const identity = await processIdentity(Number(pid)).then(() => "read", failure);
  const takeover = await acquireWeb2ServiceControl(control, installationId, JSON.parse(options)).then(() => "taken", failure);
  console.log(JSON.stringify({ identity, takeover }));`, String(pid), input.control, input.installationId, JSON.stringify(options));

async function start() {
  const child = spawn(process.execPath, [...flags, import.meta.filename, "service", JSON.stringify(input)], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const first = await lines.next();
  assert(!first.done, "the service did not start");
  return { child, ready: JSON.parse(first.value) as { boot: string; mirror: boolean; caddy: number },
    async say(line: string) { child.stdin!.write(line + "\n"); assert.equal((await lines.next()).value, line); },
    async kill() { const ended = once(child, "exit"); child.kill("SIGKILL"); await ended; } };
}

async function observe() {
  const lockFile = join(input.control, "active-web2-service.json");
  const seen: Record<string, unknown> = {};
  let current = await start();
  try {
    const operationFile = join(current.ready.boot, "active-operation.json");
    seen.mirrorOpened = current.ready.mirror;
    seen.running = await inspect();
    const lock = await readFile(lockFile, "utf8"), operation = await readFile(operationFile, "utf8");
    const service = { ownerKind: "web2-service", reclaimDeadService: { maintenanceDirectory: input.maintenance } };
    seen.serviceStart = await outsider(current.child.pid!, service);
    // The other takeover path compares whole identities, so it meets the refusal itself.
    await writeFile(lockFile, JSON.stringify({ ...JSON.parse(lock), ownerKind: "web2-upgrade-cli" }) + "\n");
    seen.upgradeStart = await outsider(current.child.pid!, { ownerKind: "web2-upgrade-cli", reclaimDeadOwnerKind: "web2-upgrade-cli" });
    seen.lockKept = JSON.parse(await readFile(lockFile, "utf8")).operationId === JSON.parse(lock).operationId;

    await writeFile(lockFile, JSON.stringify({ ...JSON.parse(lock), bootId: "00000000-0000-4000-8000-000000000000" }) + "\n");
    seen.otherBoot = await inspect();
    await rm(lockFile);
    seen.noLock = await inspect();
    await writeFile(lockFile, lock, { mode: 0o600 });
    const elsewhere = JSON.parse(operation);
    elsewhere.holder.pidNamespace = "pid:[1]";
    await writeFile(operationFile, JSON.stringify(elsewhere) + "\n");
    seen.otherNamespace = await inspect();
    await writeFile(operationFile, operation);

    // The service runs, but what it recorded about its names is gone.
    const aside = join(input.maintenance, "aside");
    await mkdir(aside, { mode: 0o700 });
    for (const name of await readdir(current.ready.boot)) {
      const { phase } = JSON.parse(await readFile(join(current.ready.boot, name), "utf8"));
      if (/^(?:public-ingress-|ens-mirror-)/.test(phase ?? "")) await rename(join(current.ready.boot, name), join(aside, name));
    }
    seen.unrecorded = await inspect();
    // Without any boot folder only the lock shows that a service runs.
    await rename(current.ready.boot, join(aside, "boot"));
    seen.noBoot = await inspect();
    await rename(join(aside, "boot"), current.ready.boot);
    await rm(aside, { recursive: true });
  } finally { await current.kill(); process.kill(current.ready.caddy, "SIGKILL"); }
  seen.killed = await inspect();

  current = await start();
  try {
    await current.say("release");
    assert(await processIdentity(current.child.pid!), "the released service process still runs");
    seen.released = await inspect();
  } finally { await current.kill(); }
  process.stdout.write(JSON.stringify(seen) + "\n");
}

try {
  assert.equal(await realpath(input.control), input.control);
  await (host ? observe() : service());
} finally { await host?.cleanup(); }
