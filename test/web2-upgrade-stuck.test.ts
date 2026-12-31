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
 *    the old service does not take over a lock of the upgrade tool.
 * 8. A job waited in the queue at the stop, or the old version works again when
 *    the restore is cut once more. Every restore then refuses.
 * 9. A cut comes between Docker and the record of the old container: it is
 *    removed or created, and its record still says otherwise.
 * 10. A cut comes inside Docker's own removal. Docker then lists the container
 *    as dead for ever, and every repeat refuses that state.
 * 11. The machine stops after the receipt and before the journal, and the new
 *    container is lost. The upgrade refuses, and the way back calls it opened.
 * 12. The community has stored so many files that their list in the backup is
 *    larger than 16 MiB. Giving up a restore then refuses to read it.
 * 13. It stored as many files since the upgrade. The restore lists them in its
 *    own journal and receipt, and no later command reads those.
 * 14. Power fails after a restore by hand started the old version and before it
 *    saved that. A job that waits then belongs to the old version, and every
 *    repeat of the restore refuses it.
 * 15. Power fails after the receipt and the new boot files, while the journal
 *    still says `starting`, and the new key agent never starts again. The status
 *    hides that the upgrade can finish without it, or finishing needs it, or the
 *    way back leaves the new boot files. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { assertNoInProgressRenewalOrActivationRestart } from "../deploy/linux/web2-renewal-upgrade.ts";
import { createJSON, hash } from "../deploy/linux/backend-state.ts";
import { evidenceId, readPrivateJSON, signRecord } from "../deploy/linux/installed-records.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { remember } from "../deploy/linux/web2-managed-record.ts";
import { retainPublicIngress, type PublicIngress } from "../deploy/linux/public-ingress.ts";
import { retainWeb2Record } from "../deploy/linux/web2-runtime-binding.ts";
import { resolveWeb2ServiceBootCommand } from "../deploy/linux/web2-service-boot.ts";
import { executeWeb2StatePreservingUpgrade, restoreWeb2PreMigrationBackup, type Web2UpgradeJournal } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { createInstalledBootEntry } from "./fixtures/web2-upgrade-boot-entry.ts";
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
  await loseContainer(f);
  await inject(f, { containers: [] });
  const missing = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(missing.exitCode, 0);
  assert.match(missing.stderr, /web2_upgrade_completed_container_not_running/);

  // The site served requests after the upgrade. Replaying the old journal
  // cannot undo the durable record of opening this generation.
  await writeFile(paths.journal, journal, { mode: 0o600 });
  assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);
  const claimed = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened"]);
  assert.notEqual(claimed.exitCode, 0);
  assert.match(claimed.stderr, /web2_restore_successor_was_opened/);
  await assert.rejects(lstat(paths.restoring), { code: "ENOENT" });
});

test("an upgrade cut after its receipt but before opening can restore a lost new container", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
  const sign = async <T>(body: T) => signRecord(body, f.trust, f.signingKey);
  try {
    await assert.rejects(executeWeb2StatePreservingUpgrade({
      lease: control.lease, trust: f.trust, chain: f.chain, now: Date.now,
      priorPolicy: f.priorPolicy, successorBootstrap: f.gen2Bootstrap, successorPolicy: f.successorPolicy,
      controllerApproval: f.gen2Approval, allowHeadlessWithoutServiceBoot: true,
      readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
      onPhasePersisted(phase) { if (phase === "completed") throw new Error("cut_before_opening"); },
      signRelease: sign, signApplicationRelease: sign, signAdmission: sign, signProfile: sign,
    }), /cut_before_opening/);
  } finally { await control.closeControl(); }
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(paths.journal)).phase, "completed");
  assert.ok((await lstat(paths.completed)).isFile());
  // This checkpoint follows the release of the maintenance guard.
  await assert.rejects(lstat(paths.guard), { code: "ENOENT" });
  await loseContainer(f);
  await inject(f, { containers: [] });
  const missing = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(missing.exitCode, 0);
  assert.match(missing.stderr, /web2_upgrade_completed_container_not_running/);
  const begun = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened"]);
  assert.doesNotMatch(begun.stderr, /web2_restore_successor_was_opened/);
  if (begun.exitCode !== 0) {
    const back = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened", "--allow-absent-pre-swap-successor"]);
    assert.equal(back.exitCode, 0, back.stderr);
  }
  for (const path of [paths.journal, paths.completed, paths.restoring, paths.guard]) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.deepEqual((await f.docker.readState()).containers.map((row) => [row.Name, row.State.Running]),
    [["/" + f.priorPolicy.body.target.containers[0]!.name, true]]);
  await serves(f);
});

for (const [action, flags, release] of [["upgrade", [], "gen2Release"], ["restore-backup", ["--successor-never-opened"], "gen1Release"]] as const) {
  test(`an upgrade cut between its new boot files and the end of its journal needs no key agent for ${action}`, async (t) => {
    const f = await createDisposableInstallationFixture(t), paths = at(f);
    const { serviceConfigPath } = await createInstalledBootEntry(f);
    const service = { serviceConfigurationFile: serviceConfigPath, serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 } };
    await f.writeCliConfig(service);
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    const lease = { ...control.lease, async record(name: string, value: unknown) {
      if (name === "web2-state-preserving-upgrade-completed") throw new Error("cut_after_boot_files");
      return control.lease.record(name, value);
    } };
    const sign = async <T>(body: T) => signRecord(body, f.trust, f.signingKey);
    try {
      await assert.rejects(executeWeb2StatePreservingUpgrade({
        lease, trust: f.trust, chain: f.chain, now: Date.now, ...service,
        priorPolicy: f.priorPolicy, successorBootstrap: f.gen2Bootstrap, successorPolicy: f.successorPolicy,
        controllerApproval: f.gen2Approval, readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
        signRelease: sign, signApplicationRelease: sign, signAdmission: sign, signProfile: sign,
      }), /cut_after_boot_files/);
    } finally { await control.closeControl(); }
    await f.keyServer.close();
    await loseContainer(f);
    assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs.gen2Release);

    // web2-upgrade-host/switch.py finishes the upgrade first because of this outcome.
    const status = JSON.parse((await runOperatorCli(f.cliConfigPath, "status")).stdout);
    assert.deepEqual([status.state, status.journalPhase, status.completedOutcome?.generation], ["in_progress", "starting", 2]);
    const ended = await runOperatorCli(f.cliConfigPath, action, [...flags]);
    assert.equal(ended.exitCode, 0, ended.stderr);
    for (const path of [paths.journal, paths.restoring, paths.guard]) await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs[release]);
    await serves(f);
  });
}

/** The new version never started, and the restore was cut before the swap. */
async function restoreCutBeforeSwap(t: TestContext, seedObjects: Record<string, string> = {}) {
  const f = await createDisposableInstallationFixture(t, { seedObjects }), paths = at(f);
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
  // The new version holds its work while the journal is there.
  await lstat(paths.journal);
  const finished = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(finished.exitCode, 0, finished.stderr);
  await assert.rejects(lstat(paths.journal), { code: "ENOENT" });
  await serves(f);
});

test("a restore cut before the swap can be given up with 40,000 stored objects", async (t) => {
  const { f, paths } = await restoreCutBeforeSwap(t, Object.fromEntries(
    Array.from({ length: 40_000 }, (_, i) => [
      `live/${"c".repeat(64)}/broadcast/${"b".repeat(64)}/media/segment-${String(i).padStart(8, "0")}.m4s`,
      `piece ${i}`,
    ]),
  ));
  const { backupManifestPath } = await readPrivateJSON<{ backupManifestPath: string }>(paths.restoring);
  assert((await lstat(backupManifestPath)).size > 16 * 1024 ** 2);
  const aborted = await runOperatorCli(f.cliConfigPath, "abort-restore-pre-swap");
  assert.equal(aborted.exitCode, 0, aborted.stderr);
  await assert.rejects(lstat(paths.restoring), { code: "ENOENT" });
  const finished = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(finished.exitCode, 0, finished.stderr);
  await serves(f);
});

test("giving up a restore can be repeated after a cut between Docker and the record of the new container", async (t) => {
  const { f, paths } = await restoreCutBeforeSwap(t);
  await inject(f, { containers: [], injectLostReply: "create" });
  await rm(join(f.dirs.resources, evidenceId(f.successorPolicy.body.target.containers[0]!.key) + ".json"));
  assert.notEqual((await runOperatorCli(f.cliConfigPath, "abort-restore-pre-swap")).exitCode, 0);
  assert.equal((await f.docker.readState()).injectLostReply, null, "the new container was never created");
  const aborted = await runOperatorCli(f.cliConfigPath, "abort-restore-pre-swap");
  assert.equal(aborted.exitCode, 0, aborted.stderr);
  await assert.rejects(lstat(paths.restoring), { code: "ENOENT" });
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

/** A job that a running version left in its queue. */
async function queueJob(f: Fixture, name: string, key = "m:" + name) {
  const queue = join(f.dirs.jobs, "queue");
  await mkdir(queue, { recursive: true, mode: 0o700 });
  const jobs = new DatabaseSync(join(queue, "a.sqlite"), { timeout: 5_000 });
  try {
    jobs.exec("CREATE TABLE IF NOT EXISTS _cf_KV(key TEXT PRIMARY KEY, value BLOB); CREATE TABLE IF NOT EXISTS _cf_ALARM(id INTEGER PRIMARY KEY, time INTEGER)");
    jobs.prepare("INSERT OR REPLACE INTO _cf_KV VALUES(?,?)").run(key, Buffer.from("job"));
    jobs.prepare("INSERT OR REPLACE INTO _cf_ALARM VALUES(1,1796600000000)").run();
  } finally { jobs.close(); }
}

/** Rewrite one stored object. Returns what puts the old bytes back. */
async function rewriteObject(f: Fixture) {
  const files = await readdir(f.dirs.objects, { recursive: true });
  for (const file of files.filter((file) => file.endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(f.dirs.objects, file), { timeout: 5_000 });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_mf_objects'").get()) continue;
      const row = db.prepare("SELECT blob_id FROM _mf_objects WHERE key='public-checked-state/v1/site.json'").get();
      const blob = row && files.find((path) => path.endsWith("/" + row.blob_id));
      if (!blob) continue;
      const path = join(f.dirs.objects, blob), before = await readFile(path);
      await writeFile(path, "changed");
      return () => writeFile(path, before);
    } finally { db.close(); }
  }
  return assert.fail("no stored objects");
}

/** This process stands in for a restore that is cut after `at` was saved. */
async function cutRestore(f: Fixture, at: string, successorNeverOpened: boolean) {
  const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
  try {
    await assert.rejects(restoreWeb2PreMigrationBackup({
      lease: control.lease, trust: f.trust, priorPolicy: f.priorPolicy, successorPolicy: f.successorPolicy, now: Date.now, successorNeverOpened,
      onRestorePhasePersisted: (phase) => { if (phase === at) throw new Error("restore_cut"); },
    }), /restore_cut/);
  } finally { await control.closeControl(); }
  const guard = join(f.dirs.maintenance, "maintenance-guard.json");
  const held = await readPrivateJSON<{ holder: { hostPid: number } }>(guard).catch(() => null);
  if (held) await writeFile(guard, JSON.stringify({ ...held, holder: { ...held.holder, hostPid: 1 } }));
}

test("a restore after 48,000 new objects can be given up, goes on after a cut, and a later upgrade can go back", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  const receipt = join(f.dirs.plan, "web2-restore-completed.json"), large = 16 * 1024 ** 2;
  const succeeds = async (action: Parameters<typeof runOperatorCli>[1]) => {
    const result = await runOperatorCli(f.cliConfigPath, action);
    assert.equal(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  await succeeds("upgrade");
  // Long names, so that each record is about as large as one of a Live piece.
  const added = join(f.dirs.objects, "added", "n".repeat(120));
  await mkdir(added, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 48_000; i++) writeFileSync(join(added, `${"p".repeat(120)}-${i}`), String(i), { mode: 0o600 });

  await cutRestore(f, "swapping_database", false);
  assert((await lstat(paths.restoring)).size > large);
  await succeeds("abort-restore-pre-swap");
  await serves(f);

  await cutRestore(f, "swapping_database", false);
  assert((await lstat(paths.restoring)).size > large);
  assert.equal((await succeeds("status")).state, "restoring");
  const refused = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.match(refused.stderr, /web2_restore_in_progress/);
  const restored = await succeeds("restore-backup");
  // The new version also stored an object of its own when it started.
  assert(restored.postUpgradeAddedObjectsCount >= 48_000);
  await assert.rejects(lstat(paths.restoring), { code: "ENOENT" });
  assert((await lstat(receipt)).size > large);
  await serves(f);

  // The receipt is still there when the next upgrade fails to start.
  await inject(f, { injectRefusalNoEffect: "start" });
  await assertInjectedDockerFailureReached({ label: "failed start", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker, injectedField: "injectRefusalNoEffect", journalPath: paths.journal, expectedJournalPhase: "starting" });
  assert((await lstat(receipt)).size > large);
  await succeeds("restore-backup");
  await serves(f);
});

test("a job that waited at the stop goes back to the old version, and a damaged object still refuses", async (t) => {
  const f = await createDisposableInstallationFixture(t, {
    seedObjects: { "public-checked-state/v1/site.json": "before the upgrade" } }), paths = at(f);
  await inject(f, { injectLostReply: "start" });
  await assertInjectedDockerFailureReached({ label: "cut start", result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker, injectedField: "injectLostReply", journalPath: paths.journal, expectedJournalPhase: "starting" });
  await queueJob(f, "of-the-old");
  // By hand it still refuses. Only the caller knows that it kept the site closed.
  const careful = await runOperatorCli(f.cliConfigPath, "restore-backup");
  assert.match(careful.stderr, /web2_restore_queue_state_incompatible/);
  // A job beside it does not hide what nobody recognizes.
  await queueJob(f, "", "unknown");
  const unknown = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened"]);
  assert.match(unknown.stderr, /web2_restore_queue_state_incompatible/);
  const queue = new DatabaseSync(join(f.dirs.jobs, "queue/a.sqlite"));
  try { queue.exec("DELETE FROM _cf_KV WHERE key='unknown'"); } finally { queue.close(); }
  const repair = await rewriteObject(f);
  const damaged = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened"]);
  assert.match(damaged.stderr, /web2_restore_pre_upgrade_object_missing_or_changed/);
  await repair();

  // The old version already runs again when the next cut comes, and works too.
  await cutRestore(f, "verifying_predecessor", true);
  await queueJob(f, "of-the-old-again");
  await rewriteObject(f);
  const restored = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened", "--allow-absent-pre-swap-successor"]);
  assert.equal(restored.exitCode, 0, restored.stderr);
  for (const path of [paths.restoring, paths.journal, paths.guard]) await assert.rejects(lstat(path), { code: "ENOENT" });
  await serves(f);
  const jobs = new DatabaseSync(join(f.dirs.jobs, "queue/a.sqlite"), { readOnly: true });
  try { assert.equal(jobs.prepare("SELECT count(*) AS n FROM _cf_KV").get()!.n, 2); } finally { jobs.close(); }
});

test("a restore by hand goes on after a power cut at the start of the old version while its job waits", async (t) => {
  const f = await createDisposableInstallationFixture(t), paths = at(f);
  const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  // The old version starts, and the restore ends before it can save that.
  await inject(f, { injectLostReply: "start" });
  assert.notEqual((await runOperatorCli(f.cliConfigPath, "restore-backup")).exitCode, 0);
  const state = await f.docker.readState();
  assert.equal(state.injectLostReply, null, "the old version was never started");
  assert.deepEqual(state.containers.map((row) => [row.Name, row.State.Running]), [["/" + f.priorPolicy.body.target.containers[0]!.name, true]]);
  assert.equal((await readPrivateJSON<{ phase: string }>(paths.restoring)).phase, "starting_predecessor");
  await queueJob(f, "of-the-old");
  await loseContainer(f);
  const half = paths.restoring + ".tmp-" + "a1".repeat(12);
  await writeFile(half, "{", { mode: 0o600 });

  // What nobody recognizes still refuses.
  await queueJob(f, "", "unknown");
  const unknown = await runOperatorCli(f.cliConfigPath, "restore-backup");
  assert.match(unknown.stderr, /web2_restore_queue_state_incompatible/);
  const queue = new DatabaseSync(join(f.dirs.jobs, "queue/a.sqlite"));
  try { queue.exec("DELETE FROM _cf_KV WHERE key='unknown'"); } finally { queue.close(); }

  const restored = await runOperatorCli(f.cliConfigPath, "restore-backup");
  assert.equal(restored.exitCode, 0, restored.stderr);
  for (const path of [paths.restoring, paths.journal, paths.guard, half]) await assert.rejects(lstat(path), { code: "ENOENT" });
  await serves(f);
  const jobs = new DatabaseSync(join(f.dirs.jobs, "queue/a.sqlite"), { readOnly: true });
  try { assert.equal(jobs.prepare("SELECT count(*) AS n FROM _cf_KV").get()!.n, 1); } finally { jobs.close(); }
});

test("a finished upgrade never counts as unopened, also when a restore by hand was cut", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const upgraded = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  await cutRestore(f, "stopping_successor", false);
  const claimed = await runOperatorCli(f.cliConfigPath, "restore-backup", ["--successor-never-opened", "--allow-absent-pre-swap-successor"]);
  assert.match(claimed.stderr, /web2_restore_successor_was_opened/);
});

test("a cut between Docker and the record of the old container can be repeated", async (t) => {
  for (const back of ["rollback", "restore-backup"] as const) {
    const f = await createDisposableInstallationFixture(t), paths = at(f);
    const [change, phase] = back === "rollback" ? [{ injectLostReply: "rm" as const }, "retiring_prior"] : [{ injectRefusalNoEffect: "start" as const }, "starting"];
    await inject(f, change);
    assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);
    assert.equal((await readPrivateJSON<Web2UpgradeJournal>(paths.journal)).phase, phase);
    await inject(f, { injectLostReply: "create" });
    assert.notEqual((await runOperatorCli(f.cliConfigPath, back)).exitCode, 0);
    const state = await f.docker.readState(), name = "/" + f.priorPolicy.body.target.containers[0]!.name;
    assert.equal(state.injectLostReply, null, "the old container was never created");
    assert.deepEqual(state.containers.map((row) => [row.Name, row.State.Status]), [[name, "created"]]);
    // Its name and image alone do not make a container the lost one.
    const { NetworkMode, PortBindings } = state.containers[0]!.HostConfig;
    for (const other of [{ NetworkMode: "f".repeat(64) }, { PortBindings: JSON.parse(JSON.stringify(PortBindings).replaceAll("127.0.0.1", "0.0.0.0")) }]) {
      const changed = await f.docker.readState();
      Object.assign(changed.containers[0]!.HostConfig, { NetworkMode, PortBindings }, other);
      assert.notDeepEqual(changed.containers[0]!.HostConfig, state.containers[0]!.HostConfig);
      await f.docker.writeState(changed);
      const refused = await runOperatorCli(f.cliConfigPath, back);
      assert.match(refused.stderr, /container_network_or_ports_changed/);
    }
    await inject(f, { containers: state.containers });
    const again = await runOperatorCli(f.cliConfigPath, back);
    assert.equal(again.exitCode, 0, again.stderr);
    await assert.rejects(lstat(paths.journal), { code: "ENOENT" });
    assert.deepEqual((await f.docker.readState()).containers.map((row) => [row.Name, row.State.Running]), [[name, true]]);
    await serves(f);
  }
});

test("a container that a cut removal left dead is removed by the next run", async (t) => {
  type Change = Parameters<typeof inject>[1];
  const cases: { name: string; phase: string; first: Change; cut: "upgrade" | "rollback" | "restore-backup"; next: "upgrade" | "rollback" | "restore-backup"; dead: 1 | 2 }[] = [
    { name: "the old one, then forward", phase: "retiring_prior", first: {}, cut: "upgrade", next: "upgrade", dead: 1 },
    { name: "the old one, then back", phase: "retiring_prior", first: {}, cut: "upgrade", next: "rollback", dead: 1 },
    { name: "the new one before its start", phase: "creating", first: { injectLostReply: "create" }, cut: "rollback", next: "rollback", dead: 2 },
    { name: "the new one after its start", phase: "starting", first: { injectLostReply: "start" }, cut: "restore-backup", next: "restore-backup", dead: 2 },
  ];
  for (const { name, phase, first, cut, next, dead } of cases) await t.test(name, async (t) => {
    const f = await createDisposableInstallationFixture(t), paths = at(f);
    const [older, newer] = [f.priorPolicy, f.successorPolicy].map((policy) => "/" + policy.body.target.containers[0]!.name);
    await inject(f, cut === "upgrade" ? { injectCutRemoval: true } : first);
    assert.notEqual((await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode, 0);
    assert.equal((await readPrivateJSON<Web2UpgradeJournal>(paths.journal)).phase, phase);
    if (cut !== "upgrade") {
      await inject(f, { injectCutRemoval: true });
      assert.notEqual((await runOperatorCli(f.cliConfigPath, cut)).exitCode, 0);
    }
    assert.deepEqual((await f.docker.readState()).containers.map((row) => [row.Name, row.State.Status]), [[dead === 1 ? older : newer, "dead"]]);
    const again = await runOperatorCli(f.cliConfigPath, next);
    assert.equal(again.exitCode, 0, again.stderr);
    for (const path of [paths.journal, paths.restoring, paths.guard]) await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.deepEqual((await f.docker.readState()).containers.map((row) => [row.Name, row.State.Running]), [[next === "upgrade" ? newer : older, true]]);
    await serves(f);
  });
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
