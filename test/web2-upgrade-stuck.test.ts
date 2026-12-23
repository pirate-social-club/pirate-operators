/** Ways an interrupted upgrade could never be finished or undone, written before
 * the fixes:
 * 1. The machine stops after the completion receipt is written and before the
 *    journal is gone. Docker does not restart the new container, the service
 *    refuses because of the journal, and a repeat refuses a stopped container.
 * 2. After a reboot the old PID belongs to a process of root. Reading its
 *    namespaces is refused, so neither the lock nor the guard is taken over.
 * 3. A full disk or a power cut leaves half a record at its final path, and
 *    every later run compares with it or fails to parse it. A cut between link
 *    and unlink leaves a second name, and every later read refuses the file.
 * 4. The new version never changed the database. The restore then calls the
 *    state ambiguous, and neither the restore nor its abort can go on.
 * 5. The old container was killed because it stopped too slowly. Every repeat
 *    then refuses its exit code.
 * 6. Power fails while the restored old version is being checked. Nobody starts
 *    its container again, and every repeat waits for it in vain.
 * 7. The tool was killed after its last journal was gone. Its lock stays, and
 *    the old service does not take over a lock of the upgrade tool. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { assertNoInProgressRenewalOrActivationRestart } from "../deploy/linux/web2-renewal-upgrade.ts";
import { createJSON, hash } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { remember } from "../deploy/linux/web2-managed-record.ts";
import { retainPublicIngress, type PublicIngress } from "../deploy/linux/public-ingress.ts";
import { retainWeb2Record } from "../deploy/linux/web2-runtime-binding.ts";
import { restoreWeb2PreMigrationBackup, type Web2UpgradeJournal } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import {
  assertInjectedDockerFailureReached,
  createDisposableInstallationFixture,
  runOperatorCli,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";

type Fixture = Awaited<ReturnType<typeof createDisposableInstallationFixture>>;
const at = (f: Fixture) => ({
  journal: join(f.dirs.plan, "web2-upgrade-journal.json"),
  completed: join(f.dirs.plan, "web2-upgrade-completed.json"),
  restoring: join(f.dirs.plan, "web2-restore-journal.json"),
  guard: join(f.dirs.maintenance, "maintenance-guard.json"),
  lock: join(f.dirs.control, "active-web2-service.json"),
});
const inject = async (f: Fixture, change: Partial<Awaited<ReturnType<Fixture["docker"]["readState"]>>>) =>
  f.docker.writeState({ ...await f.docker.readState(), ...change });
const serves = (f: Fixture) => waitForUpstreamReady(f.upstreamPort, f.upstreamCa, f.upstreamServerName, f.originHost, 60_000);

/** The machine lost power: the application is gone and Docker reports 137. */
async function loseContainer(f: Fixture) {
  const state = await f.docker.readState();
  for (const row of state.containers.filter((row) => row.State.Running)) {
    if (row.State.Pid > 0) try { process.kill(row.State.Pid, "SIGKILL"); } catch {}
    Object.assign(row.State, { Status: "exited", Running: false, Pid: 0, ExitCode: 137 });
  }
  await f.docker.writeState(state);
}

test("an upgrade cut during the stop finishes although the old container was killed and root now has the old PID", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  await inject(f, { injectStopExitCode: 137, injectLostReply: "stop" });
  await assertInjectedDockerFailureReached({ label: "cut stop", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker, injectedField: "injectLostReply", journalPath: paths.journal, expectedJournalPhase: "stopping" });

  // PID 1 belongs to root and started at another time than the recorded owner.
  const guard = JSON.parse(await readFile(paths.guard, "utf8"));
  guard.holder.hostPid = 1;
  await writeFile(paths.guard, JSON.stringify(guard) + "\n");
  await writeFile(paths.lock, JSON.stringify({ schema: "pirate.web2-service-control/1", installationId: f.installationId,
    operationId: "web2-service-cut", ownerKind: "web2-upgrade-cli", holder: guard.holder }) + "\n", { mode: 0o600 });

  const again = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(again.exitCode, 0, again.stderr);
  await assert.rejects(lstat(paths.journal), { code: "ENOENT" });
  await assert.rejects(lstat(paths.guard), { code: "ENOENT" });
  await serves(f);
});

test("an upgrade cut after its receipt starts the stopped new container and finishes", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  await inject(f, { injectLostReply: "start" });
  await assertInjectedDockerFailureReached({ label: "cut start", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker, injectedField: "injectLostReply", journalPath: paths.journal, expectedJournalPhase: "starting" });
  const journal = await readFile(paths.journal, "utf8");
  const first = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(first.exitCode, 0, first.stderr);

  // The journal as it was before the receipt, then as it was after it.
  for (const phase of ["starting", "completed"] as const) {
    await writeFile(paths.journal, JSON.stringify({ ...JSON.parse(journal) as Web2UpgradeJournal, phase }), { mode: 0o600 });
    await loseContainer(f);
    const before = (await f.docker.readState()).counts;
    const again = await runOperatorCli(f.cliConfigPath, "upgrade");
    assert.equal(again.exitCode, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout), JSON.parse(first.stdout));
    assert.deepEqual((await f.docker.readState()).counts, { ...before, start: before.start + 1 });
    await assert.rejects(lstat(paths.journal), { code: "ENOENT" });
    await serves(f);
  }

  // A container that is gone is never replaced here.
  await inject(f, { containers: [] });
  const missing = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(missing.exitCode, 0);
  assert.match(missing.stderr, /web2_upgrade_completed_container_not_running/);
});

/** The new version never started, and the restore was cut before the swap. */
async function restoreCutBeforeSwap(t: TestContext) {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  await inject(f, { injectRefusalNoEffect: "start" });
  await assertInjectedDockerFailureReached({ label: "failed start", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker, injectedField: "injectRefusalNoEffect", journalPath: paths.journal, expectedJournalPhase: "starting" });
  const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
  try {
    await assert.rejects(restoreWeb2PreMigrationBackup({
      lease: control.lease, trust: f.trust, priorPolicy: f.priorPolicy, successorPolicy: f.successorPolicy, now: Date.now,
      onRestorePhasePersisted: (phase) => { if (phase === "swapping_database") throw new Error("restore_cut"); },
    }), /restore_cut/);
  } finally { await control.closeControl(); }
  // This process stood in for the command that was cut. After a reboot its PID
  // can belong to root.
  const guard = await readPrivateJSON<{ holder: { hostPid: number } }>(paths.guard);
  guard.holder.hostPid = 1;
  await writeFile(paths.guard, JSON.stringify(guard));
  assert.equal((await readPrivateJSON<{ phase: string }>(paths.restoring)).phase, "swapping_database");
  return { f, paths };
}

test("a restore cut before the swap can be given up when the new version never changed the database", async (t) => {
  const { f, paths } = await restoreCutBeforeSwap(t);
  const aborted = await runOperatorCli(f.cliConfigPath, "abort-restore-pre-swap");
  assert.equal(aborted.exitCode, 0, aborted.stderr);
  await assert.rejects(lstat(paths.restoring), { code: "ENOENT" });
  const finished = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(finished.exitCode, 0, finished.stderr);
  await serves(f);
});

test("a restore cut before the swap finishes when the unused new container is gone", async (t) => {
  const { f, paths } = await restoreCutBeforeSwap(t);
  await inject(f, { containers: [] });
  const restored = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--allow-absent-pre-swap-successor"]);
  assert.equal(restored.exitCode, 0, restored.stderr);
  for (const path of [paths.restoring, paths.journal, paths.guard]) await assert.rejects(lstat(path), { code: "ENOENT" });
  const { containers } = await f.docker.readState();
  assert.deepEqual(containers.map((row) => [row.Name, row.State.Running]), [["/" + f.priorPolicy.body.target.containers[0]!.name, true]]);
  await serves(f);
});

test("a restore cut by a power loss after every step ends with the old version alone", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  await inject(f, { injectRefusalNoEffect: "start" });
  await assertInjectedDockerFailureReached({ label: "failed start", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker, injectedField: "injectRefusalNoEffect", journalPath: paths.journal, expectedJournalPhase: "starting" });
  for (const cut of ["validating", "stopping_successor", "preserving_successor", "swapping_database", "removing_successor",
    "restoring_control_files", "starting_predecessor", "verifying_predecessor", "completed"]) {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await assert.rejects(restoreWeb2PreMigrationBackup({
        lease: control.lease, trust: f.trust, priorPolicy: f.priorPolicy, successorPolicy: f.successorPolicy, now: Date.now,
        onRestorePhasePersisted: (phase) => { if (phase === cut) throw new Error("restore_cut"); },
      }), /restore_cut/, cut);
    } finally { await control.closeControl(); }
    assert.equal((await readPrivateJSON<{ phase: string }>(paths.restoring)).phase, cut);
    await loseContainer(f);
    // This process stood in for the command that was cut.
    const guard = await readPrivateJSON<{ holder: { hostPid: number } }>(paths.guard).catch(() => null);
    if (guard) await writeFile(paths.guard, JSON.stringify({ ...guard, holder: { ...guard.holder, hostPid: 1 } }));
  }
  const restored = await runOperatorCli(f.cliConfigPath, "restore-backup");
  assert.equal(restored.exitCode, 0, restored.stderr);
  for (const path of [paths.restoring, paths.journal, paths.guard, paths.lock]) await assert.rejects(lstat(path), { code: "ENOENT" });
  const { containers } = await f.docker.readState();
  assert.deepEqual(containers.map((row) => [row.Name, row.State.Running]), [["/" + f.priorPolicy.body.target.containers[0]!.name, true]]);
  await serves(f);
});

test("the lock of a killed upgrade tool is released only when its owner is gone", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  const release = () => runOperatorCli(f.cliConfigPath, "release-control");
  const answer = async (released: boolean) => {
    const result = await release();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { controlReleased: released });
  };
  await answer(false);

  const running = await acquireWeb2ServiceControl(f.dirs.control, f.installationId, { ownerKind: "web2-upgrade-cli" });
  const lock = await readPrivateJSON<{ holder: { hostPid: number } }>(paths.lock);
  assert.notEqual((await release()).exitCode, 0, "its owner still runs");
  await running.lease.assertHeld();
  await running.closeControl();

  await writeFile(paths.lock, JSON.stringify({ ...lock, holder: { ...lock.holder, hostPid: 1 } }) + "\n", { mode: 0o600 });
  await answer(true);
  await assert.rejects(lstat(paths.lock), { code: "ENOENT" });

  const service = JSON.stringify({ ...lock, ownerKind: "web2-service" });
  await writeFile(paths.lock, service, { mode: 0o600 });
  await answer(false);
  assert.equal(await readFile(paths.lock, "utf8"), service, "a service takes over its own lock");
});

const source = (name: string) => JSON.stringify(new URL("../deploy/linux/" + name, import.meta.url).href);
const CUT = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.promises.open;
fs.promises.open = async (...args) => {
  const file = await open(...args);
  file.writeFile = async (bytes) => { await file.write(bytes.subarray(0, 100)); process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); };
  return file;
};
syncBuiltinESMExports();
`;
const run = (args: string[]) => new Promise<{ signal: string | null; stderr: string }>((resolve) => {
  execFile("/bin/bash", args, (error, _out, stderr) => resolve({ signal: error?.signal ?? null, stderr }));
});

test("a record cut by a full disk or a power loss is written whole by the next run", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "whole-record-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const value = { text: "x".repeat(8000) };
  const ca = Buffer.from("fixture ca\n");
  await writeFile(join(root, "ca.pem"), ca, { mode: 0o600 });
  await mkdir(join(root, "caddy"), { mode: 0o700 });
  const ingress: PublicIngress = { schema: "pirate.linux-public-ingress/1", origin: "https://community.test",
    upstream: "https://127.0.0.1:9443", upstreamServerName: "upstream.test", upstreamCaFile: join(root, "ca.pem"),
    upstreamCaSha256: hash(ca), executable: "/usr/bin/true", executableSha256: "0".repeat(64),
    configurationFile: join(root, "Caddyfile"), dataDirectory: join(root, "caddy"), httpPort: 80, httpsPort: 443,
    tls: { kind: "local-fixture-ca" } };
  const writers = {
    evidence: { file: "evidence.json", write: () => createJSON(root, "evidence", value),
      child: `(await import(${source("backend-state.ts")})).createJSON(${JSON.stringify(root)}, "evidence", ${JSON.stringify(value)})` },
    record: { file: "web2-record.json", write: () => retainWeb2Record(root, "web2-record", value),
      child: `(await import(${source("web2-runtime-binding.ts")})).retainWeb2Record(${JSON.stringify(root)}, "web2-record", ${JSON.stringify(value)})` },
    ingress: { file: "Caddyfile", write: () => retainPublicIngress(ingress, { directory: root, assertHeld: async () => {} } as never),
      child: `(await import(${source("public-ingress.ts")})).retainPublicIngress(${JSON.stringify(ingress)}, { directory: ${JSON.stringify(root)}, assertHeld: async () => {} })` },
  };
  for (const [name, { file, write, child }] of Object.entries(writers)) {
    // The kernel refuses a write past 1 KiB, as a full disk does.
    const full = await run(["-c", "ulimit -f 1; exec \"$@\"", "bash", process.execPath, "--input-type=module", "-e", `await ${child}`]);
    assert.match(full.stderr, /EFBIG/, name);
    assert.deepEqual((await readdir(root)).filter((entry) => entry.includes(file)), [], `${name} leaves nothing on a full disk`);
    // The process ends in the middle of the write, as in a power cut.
    const cut = await run(["-c", "exec \"$@\"", "bash", process.execPath, "--input-type=module", "-e", CUT + `await ${child}`]);
    assert.equal(cut.signal, "SIGKILL", cut.stderr);
    await assert.rejects(lstat(join(root, file)), { code: "ENOENT" }, `${name} has no half file at its path`);
    await assertNoInProgressRenewalOrActivationRestart(root);
    await write();
    const whole = await readFile(join(root, file));
    assert(whole.length > 1024);
    // Cut between link and unlink: the finished file still has its second name.
    await link(join(root, file), join(root, `.unfinished-${file}.cut`));
    if (name === "evidence") assert.deepEqual(await readPrivateJSON(join(root, file)), value);
    else await write();
    assert.equal((await lstat(join(root, file))).nlink, 1);
    assert.deepEqual(await readFile(join(root, file)), whole);
  }
  // The installation records of setup are cut at the same place, by a real kill.
  const saved = join(root, "record.json"), module = new URL("../deploy/linux/web2-managed-record.ts", import.meta.url).href;
  const cut = await run(["-c", "exec \"$@\"", "bash", process.execPath, "--input-type=module", "-e", `import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";
    fs.unlink = () => process.kill(process.pid, "SIGKILL"); syncBuiltinESMExports();
    await (await import(${JSON.stringify(module)})).remember(${JSON.stringify(saved)}, { a: 1 });`]);
  assert.equal(cut.signal, "SIGKILL", cut.stderr);
  assert.equal((await lstat(saved)).nlink, 2);
  await remember(saved, { a: 1 });
  assert.equal((await lstat(saved)).nlink, 1);
  await assert.rejects(remember(saved, { a: 2 }), { code: "install_destination_conflict" });
  // Any other second name stays a refusal.
  await link(join(root, "evidence.json"), join(root, "somebody-elses-name"));
  await assert.rejects(readPrivateJSON(join(root, "evidence.json")), /backend_private_file_required/);
});
