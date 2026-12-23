import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { isStaleSafeError } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { executeWeb2StatePreservingUpgrade } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import {
  dockerFolders,
  readFilesystemSpace,
  requireUpgradeSpace,
  type ReadFilesystemSpace,
} from "../deploy/linux/web2-upgrade-space.ts";
import { createDisposableInstallationFixture } from "./fixtures/web2-upgrade-installation.ts";

const MIB = 1024 ** 2, GIB = 1024 ** 3;

// Ways this check can fail:
// 1. A filesystem is missed, or folders that share one are each compared alone.
// 2. The operator cannot see how much is free, needed or missing.
// 3. A folder that does not exist yet stops the check.
// 4. There is room to go forward, but not to go back.
test("an upgrade adds up what each filesystem needs and names every short one", async t => {
  const base = await mkdtemp(join(await realpath(tmpdir()), "upgrade-space-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const at = (name: string) => join(base, name);
  await mkdir(join(at("state"), "db/nested"), { recursive: true });
  await writeFile(join(at("state"), "db/app.sqlite"), Buffer.alloc(3 * MIB));
  await writeFile(join(at("state"), "db/nested/app.sqlite-wal"), Buffer.alloc(MIB));
  const database = join(at("state"), "db"), docker = [at("docker"), at("containerd")];
  const prior = { target: { maintenanceDirectory: at("maintenance"), stateRoot: at("state") },
    graph: { stateRoots: { database } } } as unknown as Web2RuntimeBindingPolicy;
  const successor = { bindingDirectory: at("plans"), graph: { releaseRoot: at("release") } } as unknown as Web2RuntimeBindingPolicy;
  const check = async (space: (path: string) => [device: number, free: number]) => {
    const lines: string[] = [];
    const error = await requireUpgradeSpace({ prior, successor, dockerFolders: docker, print: line => void lines.push(line),
      readSpace: async path => { const [device, free] = space(path); return { device, free }; } })
      .then(() => undefined, (e: Error) => e.message);
    return { lines, error };
  };
  const everything = [at("maintenance"), database, at("state"), at("plans"), at("release"), ...docker].join(", ");
  // Of 4 MiB: the backup, the state that a restore keeps and its trial copy, then
  // the growth of the migration and the old database beside it. And 2 GiB to spare.
  assert.deepEqual(await check(() => [1, 2 * GIB + 20 * MIB]),
    { lines: [`Disk space on ${everything}: 2.0 GiB free, 2.0 GiB required.`], error: undefined });
  assert.deepEqual(await check(() => [1, 2 * GIB + 19 * MIB]), { error: "web2_upgrade_disk_space_insufficient",
    lines: [`Disk space on ${everything}: 2.0 GiB free, 2.0 GiB required, 1 MiB short. Free or add space, then run the upgrade again.`] });

  for (const [folder, copies] of [[at("maintenance"), 3], [database, 2]] as const) {
    const alone = (free: number) => check(path => path === folder ? [2, free] : [1, 50 * GIB]);
    assert.equal((await alone(2 * GIB + copies * 4 * MIB)).error, undefined, folder);
    assert.equal((await alone(2 * GIB + copies * 4 * MIB - 1)).error, "web2_upgrade_disk_space_insufficient", folder);
  }

  // Every folder on a filesystem of its own, and each of them short in turn.
  const folders = everything.split(", ");
  for (const low of folders) {
    const { lines, error } = await check(path => [folders.indexOf(path), path === low ? GIB : 50 * GIB]);
    assert.equal(error, "web2_upgrade_disk_space_insufficient", low);
    assert.equal(lines.length, folders.length);
    assert.deepEqual(lines.filter(line => line.includes(" short.")).map(line => line.split(":")[0]), ["Disk space on " + low]);
  }

  const real = await readFilesystemSpace(join(base, "not/there/yet"));
  assert.equal(real.device, (await stat(base)).dev);
  assert(real.free > 0);
  assert.deepEqual(dockerFolders({ DockerRootDir: "/data/docker", Driver: "overlay2" }), ["/data/docker"]);
  assert.deepEqual(dockerFolders({ DockerRootDir: "/data/docker", Driver: "overlayfs" }), ["/data/docker", "/var/lib/containerd"]);
  assert.deepEqual(dockerFolders({}), ["/var/lib/docker", "/var/lib/containerd"]);
});

// Ways this check can fail:
// 1. The refusal comes after a journal, a stop or another change.
// 2. An upgrade that paused before the stop goes on without a check.
// 3. A retry after the stop is refused, so the site stays down.
test("the upgrade refuses a full disk before it changes anything, and never once the predecessor is stopped", async t => {
  const f = await createDisposableInstallationFixture(t);
  const journal = join(f.dirs.plan, "web2-upgrade-journal.json");
  const phase = async () => JSON.parse(await readFile(journal, "utf8")).phase as string;
  const running = async () => {
    const { containers, counts } = await f.docker.readState();
    return { counts, containers: containers.map(row => [row.Id, row.State.Running]) };
  };
  const full: ReadFilesystemSpace = async () => ({ device: 1, free: GIB });
  const roomy: ReadFilesystemSpace = async () => ({ device: 1, free: 1024 * GIB });
  const sign = async <T>(body: T) => signRecord(body, f.trust, f.signingKey);
  const upgrade = async (readSpace: ReadFilesystemSpace, crashAt?: string) => {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      return await executeWeb2StatePreservingUpgrade({
        lease: control.lease, trust: f.trust, chain: f.chain, now: Date.now, readSpace,
        priorPolicy: f.priorPolicy, successorBootstrap: f.gen2Bootstrap, successorPolicy: f.successorPolicy,
        controllerApproval: f.gen2Approval, allowHeadlessWithoutServiceBoot: true,
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
        onPhasePersisted: reached => {
          if (reached === crashAt) throw new Error("injected_crash");
        },
        signRelease: sign, signApplicationRelease: sign, signAdmission: sign, signProfile: sign,
      });
    } finally {
      await control.closeControl();
    }
  };
  const before = await running();
  assert.equal(before.counts.stop, 0);

  await assert.rejects(upgrade(full), /web2_upgrade_disk_space_insufficient/);
  assert.deepEqual(await running(), before);
  for (const path of [journal, join(f.dirs.maintenance, "maintenance-guard.json"), join(f.dirs.maintenance, "backups")])
    await assert.rejects(lstat(path), { code: "ENOENT" }, path);

  // Paused before the stop: checked again, and the predecessor keeps running.
  await assert.rejects(upgrade(roomy, "staged"), /injected_crash/);
  await assert.rejects(upgrade(full), /web2_upgrade_disk_space_insufficient/);
  assert.equal(await phase(), "staged");
  assert.deepEqual(await running(), before);

  // Stopped: only finishing or rolling back brings the site back.
  await assert.rejects(upgrade(roomy, "stopped"), /injected_crash/);
  assert.equal(await phase(), "stopped");
  assert.equal((await upgrade(full)).generation, 2);
});

// Ways the wait for a late network can fail:
// 1. A late safe block ends the upgrade at once, although there is time.
// 2. The wait goes past the last moment that was signed, or begins unasked.
// 3. Something changed on the server before the network was recent enough.
test("the upgrade waits for a late safe block before it changes anything, and only within its time", async t => {
  const f = await createDisposableInstallationFixture(t);
  const sign = async <T>(body: T) => signRecord(body, f.trust, f.signingKey);
  const upgrade = async (waitForChainUntil?: number) => {
    // The clock is ahead of the chain for three seconds from the first question,
    // so the newest safe block is too old. Whoever asks again after five gets in.
    let asked: number | undefined;
    const now = () => f.chain.now() + (Date.now() - (asked ??= Date.now()) < 3000 ? 10_000n : 0n);
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      return await executeWeb2StatePreservingUpgrade({
        lease: control.lease, trust: f.trust, now: Date.now,
        chain: { ...f.chain, now },
        ...(waitForChainUntil === undefined ? {} : { waitForChainUntil }),
        priorPolicy: f.priorPolicy, successorBootstrap: f.gen2Bootstrap, successorPolicy: f.successorPolicy,
        controllerApproval: f.gen2Approval, allowHeadlessWithoutServiceBoot: true,
        readback: { expectedPostId: f.postId, timeoutMs: 25_000 },
        signRelease: sign, signApplicationRelease: sign, signAdmission: sign, signProfile: sign,
      });
    } finally {
      await control.closeControl();
    }
  };
  const before = (await f.docker.readState()).counts;
  for (const until of [undefined, Date.now()]) {
    await assert.rejects(upgrade(until), isStaleSafeError);
    assert.deepEqual((await f.docker.readState()).counts, before);
    await assert.rejects(lstat(join(f.dirs.plan, "web2-upgrade-journal.json")), { code: "ENOENT" });
  }
  assert.equal((await upgrade(Date.now() + 120_000)).generation, 2);
});
