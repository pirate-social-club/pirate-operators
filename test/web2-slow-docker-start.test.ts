/** After a reboot the disk can be so slow that a read-only Docker question
 * outlasts its old limit. Ways the start can go wrong, written before the fix:
 * - Docker answered in time, but saving the evidence outlasts the limit and the
 *   good answer is thrown away (what the saved guest record shows);
 * - Docker itself answers late and the start begins again from nothing;
 * - a Docker that never answers is waited for without end, or left running;
 * - a Docker that refuses is waited for or asked again;
 * - a service stop has to wait for a slow answer;
 * - one slow check uses up the time the application has to start;
 * - the journal does not say what is being waited for;
 * - a command that was stopped is reported as lost because its record is slow;
 * - the wait for the index or for the capabilities ends because of a slow check. */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer as createHttpsServer } from "node:https";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { createLocalController, type InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import { waitForCommunityIngress, waitForPrivatePracticeCapabilities, waitForPublishingCapabilities,
  type PublicIngress } from "../deploy/linux/public-ingress.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";

async function fixture(t: TestContext, info: { delayMs?: number; exitCode?: number }) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "slow-docker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["control", "docker-config", "resources", "output"])
    await mkdir(join(root, name), { mode: 0o700 });
  const socket = join(root, "docker.sock"), server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const script = join(root, "docker.mjs"), pidFile = join(root, "docker.pid");
  await writeFile(script, `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (process.argv.includes("info")) {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  await new Promise((resolve) => setTimeout(resolve, ${info.delayMs ?? 0}));
  if (${info.exitCode ?? 0}) process.exit(${info.exitCode ?? 0});
  process.stdout.write(JSON.stringify({ ID: "fixture-daemon", Name: ${JSON.stringify(hostname())},
    OSType: "linux", Architecture: "x86_64", Driver: "overlay2" }));
}
`, { mode: 0o700 });
  const holder = await processIdentity(process.pid);
  assert(holder);
  const control = join(root, "control");
  const lease = await acquireOperation(control, "slow-docker", "slow-docker", {}, holder.pidNamespace);
  const target: InstalledTarget = {
    installationId: "slow-docker", daemonId: "fixture-daemon", docker: script,
    dockerSha256: hash(await readFile(script)), socket, dockerConfig: join(root, "docker-config"),
    stateRoot: root, maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"), outputDirectory: join(root, "output"), cwd: root,
    environment: { HOME: process.env.HOME }, hostWriters: [],
    allowedReadOnlyRoots: [], allowedWritableRoots: [],
    containers: [{ key: "application", name: "fixture-app", imageId: "sha256:" + hash("image"),
      configurationDigest: hash("configuration"), ingress: false, user: "1000:1000", argv: ["fixture"],
      roles: ["application"], network: hash("network"), ports: [], mounts: [] }],
  };
  const journal: string[] = [];
  const limits = { answerSeconds: 30, noticeMs: 200, notice: (line: string) => { journal.push(line); } };
  const exitRecord = async () => {
    for (const name of await readdir(control)) {
      const row = JSON.parse(await readFile(join(control, name), "utf8"));
      if (row.phase === "target-000001-exit") return row.facts;
    }
  };
  return { lease, target, journal, limits, exitRecord,
    dockerGone: async () => (await processIdentity(Number(await readFile(pidFile, "utf8")))) === null };
}
const never = () => new AbortController().signal;

test("a slow Docker answer is waited for inside the same start and the journal says so", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, { delayMs: 1500 });
  const controller = await createLocalController(f.target, f.lease, f.limits);
  try {
    const host = await controller.inspectHost(never());
    assert.equal(host.runtime.storageDriver, "overlay2");
    assert.match(f.journal.join("\n"), /Waiting for Docker to answer "docker info"/);
    assert.match(f.journal.join("\n"), /Docker answered "docker info" after \d+ s/);
  } finally { await controller.dispose(); }
});

test("a good answer survives when saving its evidence outlasts the limit", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, {});
  const originalOpen = fs.promises.open;
  fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
    const file = await originalOpen(...args);
    if (String(args[0]).endsWith("target-000001.stdout")) {
      const sync = file.sync.bind(file);
      file.sync = async () => { await new Promise((resolve) => setTimeout(resolve, 3500)); await sync(); };
    }
    return file;
  }) as typeof originalOpen;
  syncBuiltinESMExports();
  t.after(() => { fs.promises.open = originalOpen; syncBuiltinESMExports(); });
  const controller = await createLocalController(f.target, f.lease, { ...f.limits, answerSeconds: 3 });
  try {
    assert.equal((await controller.inspectHost(never())).supported, true);
    const facts = await f.exitRecord();
    assert.deepEqual([facts.code, facts.timedOut, facts.cancelled, facts.custodyUncertain], [0, false, false, false]);
    assert.match(f.journal.join("\n"), /Waiting for the disk/);
  } finally { await controller.dispose(); }
});

test("a Docker that never answers is stopped at the limit and the start fails", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, { delayMs: 60_000 });
  const controller = await createLocalController(f.target, f.lease, { ...f.limits, answerSeconds: 2 });
  try {
    await assert.rejects(controller.inspectHost(never()), /backend_command_failed_or_custody_uncertain/);
    assert.equal((await f.exitRecord()).timedOut, true);
    assert.equal(await f.dockerGone(), true);
    assert.match(f.journal.at(-1)!, /Docker did not answer "docker info" within 2 s/);
  } finally { await controller.dispose(); }
});

test("a Docker error stops the start at once", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, { exitCode: 7 });
  const controller = await createLocalController(f.target, f.lease, f.limits);
  try {
    await assert.rejects(controller.inspectHost(never()), /backend_command_failed_or_custody_uncertain/);
    assert.equal((await f.exitRecord()).code, 7);
    // The concurrent container listing can report its own result after info fails.
    const lastInfo = f.journal.filter(line => line.includes('"docker info"')).at(-1);
    assert.equal(lastInfo, '"docker info" failed with exit code 7. Stopping here.');
  } finally { await controller.dispose(); }
});

test("a service stop does not wait for a slow Docker answer", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, { delayMs: 60_000 });
  const controller = await createLocalController(f.target, f.lease, f.limits);
  const stop = new AbortController();
  try {
    setTimeout(() => stop.abort(), 1500);
    await assert.rejects(controller.inspectHost(stop.signal), /backend_command_failed_or_custody_uncertain/);
    assert.equal((await f.exitRecord()).cancelled, true);
    assert.equal(await f.dockerGone(), true);
  } finally { await controller.dispose(); }
});

test("one slow check does not use up the application's own start time", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "slow-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const upstreamCaFile = join(root, "ca.pem");
  await writeFile(upstreamCaFile, "");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve)); // Nothing listens here.
  const wait = async (slowMs: number) => {
    let checks = 0, attempts = 0;
    await assert.rejects(waitForCommunityIngress(
      { upstream: `https://127.0.0.1:${port}`, upstreamServerName: "upstream.test", upstreamCaFile,
        origin: "https://community.test" } as PublicIngress,
      "0x" + "55".repeat(32),
      async () => { if (checks++ === 0) await new Promise((resolve) => setTimeout(resolve, slowMs)); },
      undefined,
      { observe: (seen) => { attempts = seen.attempts; },
        waitBudget: { startupWaitMs: 1000, catchUpWaitMs: 1000, slowCheckMs: 100 } },
    ), { name: "TimeoutError" });
    return attempts;
  };
  assert((await wait(2000)) >= 2, "the application must still be asked after a slow check");
});

test("a command stopped at its limit is recorded as gone although saving its evidence is slow", { timeout: 40_000 }, async (t) => {
  const f = await fixture(t, { delayMs: 60_000 });
  const originalOpen = fs.promises.open;
  fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
    const file = await originalOpen(...args);
    if (String(args[0]).endsWith("target-000001.stdout")) {
      const sync = file.sync.bind(file);
      // Longer than the ten seconds after which a process that ignores the stop is killed.
      file.sync = async () => { await new Promise((resolve) => setTimeout(resolve, 11_000)); await sync(); };
    }
    return file;
  }) as typeof originalOpen;
  syncBuiltinESMExports();
  t.after(() => { fs.promises.open = originalOpen; syncBuiltinESMExports(); });
  const controller = await createLocalController(f.target, f.lease, { ...f.limits, answerSeconds: 1 });
  try {
    await assert.rejects(controller.inspectHost(never()), /backend_command_failed_or_custody_uncertain/);
    const facts = await f.exitRecord();
    assert.deepEqual([facts.timedOut, facts.custodyUncertain, facts.descendants], [true, false, []]);
  } finally { await controller.dispose(); }
});

/** A local HTTPS application that answers each request with the next reply. */
async function application(t: TestContext, reply: (path: string, count: number) => { status: number; body: unknown } | "reset") {
  const root = await mkdtemp(join(await realpath(tmpdir()), "slow-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const leaf = await sharedLeaf(root, "DNS:localhost", "localhost");
  let count = 0;
  const server = createHttpsServer({ key: await readFile(leaf.tlsKeyFile), cert: await readFile(leaf.tlsCertFile) }, (req, res) => {
    const next = reply(req.url!, ++count);
    if (next === "reset") { res.socket!.destroy(); return; }
    res.writeHead(next.status, { "content-type": "application/json" }).end(JSON.stringify(next.body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const { port } = server.address() as { port: number };
  await mkdir(join(root, "pki/authorities/local"), { recursive: true });
  await writeFile(join(root, "pki/authorities/local/root.crt"), await readFile(leaf.tlsCertFile));
  return { requests: () => count, ingress: { upstream: `https://127.0.0.1:${port}`, upstreamServerName: "localhost",
    upstreamCaFile: leaf.tlsCertFile, origin: `https://localhost:${port}`, httpsPort: port, dataDirectory: root,
    tls: { kind: "local-fixture-ca" } } as PublicIngress };
}

test("a slow check after the index wait was interrupted does not end the start", { timeout: 30_000 }, async (t) => {
  const communityId = "0x" + "55".repeat(32);
  const app = await application(t, (_path, count) => count === 1
    ? { status: 503, body: { error: "public_index_catching_up" } }
    : count === 2 ? "reset" : { status: 200, body: { communityId } });
  let checks = 0;
  const seen = await waitForCommunityIngress(app.ingress, communityId, async () => {
    if (++checks === 3) await new Promise((resolve) => setTimeout(resolve, 2_500));
  }, undefined, { waitBudget: { startupWaitMs: 1_500, catchUpWaitMs: 4_000, slowCheckMs: 100 } });
  assert.equal(seen.outcome, "ready");
  assert.equal(app.requests(), 3);
});

for (const [name, wait] of [
  ["publishing", (ingress: PublicIngress, check: () => Promise<void>) =>
    waitForPublishingCapabilities(ingress, check, 1_000, undefined, undefined, 100)],
  ["private practice", (ingress: PublicIngress, check: () => Promise<void>) =>
    waitForPrivatePracticeCapabilities(ingress, check, { study: false, karaoke: false, dance: false }, 1_000, undefined, 100)],
] as const) test(`one slow check does not use up the time for the ${name} capabilities`, { timeout: 30_000 }, async (t) => {
  const app = await application(t, (path) => ({ status: 200, body: path === "/health"
    ? { schema: "pirate.community-application/1" } : { schema: "pirate.community-capabilities/1", upload: true, publication: true } }));
  let checks = 0;
  await wait(app.ingress, async () => { if (++checks === 1) await new Promise((resolve) => setTimeout(resolve, 2_000)); });
  assert(app.requests() >= 1);
  // Without a slow check the limit still ends the wait.
  const never = await application(t, () => ({ status: 200, body: { schema: "pirate.community-capabilities/1", upload: false, publication: false } }));
  const began = performance.now();
  await assert.rejects(wait(never.ingress, async () => {}), /capabilities_inactive/);
  assert(performance.now() - began < 5_000);
});
