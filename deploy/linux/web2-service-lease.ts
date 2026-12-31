/** Foreground installation-control ownership only. Persistent app containers
 * and data survive a clean stop. This never clears a backup/writer barrier.
 * A crash retains the lock. A service start or the upgrade CLI may take it
 * over, each from a proven-dead owner of its own kind. A host agent may do the
 * same in its own control directory. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdtemp, open, readdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  acquireOperation,
  installationReference,
  privateDirectory,
  privateFile,
  processIdentity,
  sameProcess,
  syncDirectory,
  type OperationLease,
  type ProcessIdentity,
} from "./backend-state.ts";
import { assertStartAllowed } from "./maintenance-guard.ts";
import { withFileNow } from "./private-files-now.ts";
import { assertDeadServiceLock, assertProcessAbsent, serviceBootId } from "./web2-service-takeover.ts";

export interface AcquireWeb2ServiceControlOptions {
  ownerKind?: "web2-upgrade-cli" | "web2-service" | "web2-host-agent" | "web2-offline-tool";
  reclaimDeadOwnerKind?: "web2-upgrade-cli";
  /** Service or host agent start only. Take over from a dead owner of the same
   * ownerKind, or from the untagged lock an older release left, unless this
   * directory holds a guard. Only a host agent may pass null for no guard. */
  reclaimDeadService?: { maintenanceDirectory: string | null };
  /** Optional directory-sync override for failure-injection testing. */
  syncDirectory?: (dir: string) => Promise<void>;
}

/** Serialize dead-owner control-lock reclamation across competing OS processes
 * using a kernel-managed exclusive flock(2) on a private sibling mutex file.
 * If the holder is SIGKILLed at any point, the OS immediately closes the pipe
 * and releases flock(2) with zero stale mutex files left behind. */
async function withExclusiveReclaimLock<T>(
  directory: string,
  fn: (assertMutexHeld: () => void) => Promise<T>,
): Promise<T> {
  const mutexPath = join(directory, "active-web2-service.reclaim.lock");
  const fh = await open(
    mutexPath,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  await fh.close();
  const child = spawn(
    "/usr/bin/flock",
    [
      "--exclusive",
      "--timeout",
      "15",
      mutexPath,
      "/bin/sh",
      "-c",
      "printf 'LOCKED\\n'; IFS= read -r _ || true",
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin" },
      detached: true,
    },
  );
  let stderr = "";
  let mutexLost = false;
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  await new Promise<void>((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      if (buf.includes("LOCKED\n")) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      mutexLost = true;
      cleanup();
      reject(
        new Error(
          `web2_service_control_reclaim_mutex_failed (code=${code}, signal=${signal}, stderr=${stderr.trim()})`,
        ),
      );
    };
    const onError = (err: Error) => {
      mutexLost = true;
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
  const onRuntimeExit = () => {
    mutexLost = true;
  };
  child.once("exit", onRuntimeExit);
  const assertMutexHeld = () => {
    assert(
      !mutexLost && child.exitCode === null && child.signalCode === null,
      "web2_service_control_reclaim_mutex_lost",
    );
  };
  const killMutexGroup = () => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // fall through to direct kill
      }
    }
    child.kill("SIGKILL");
  };
  try {
    return await fn(assertMutexHeld);
  } finally {
    child.off("exit", onRuntimeExit);
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        killMutexGroup();
        resolve();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      child.stdin?.end("\n");
    } catch {
      killMutexGroup();
    }
    await exited;
  }
}

export function acquireWeb2BootstrapControl(
  directory: string,
  installationId: string,
  maintenanceDirectory: string,
  start?: { serviceStart: boolean },
) {
  return acquireWeb2ServiceControl(directory, installationId, start?.serviceStart
    ? { ownerKind: "web2-service", reclaimDeadService: { maintenanceDirectory } }
    : { ownerKind: "web2-offline-tool" });
}

export async function acquireWeb2ServiceControl(
  directory: string,
  installationId: string,
  options?: AcquireWeb2ServiceControlOptions,
) {
  await privateDirectory(directory);
  assert(installationReference(installationId));
  const holder = await processIdentity(process.pid);
  assert(holder, "web2_service_holder_unavailable");
  const bootOwner = options?.ownerKind === "web2-service" || options?.ownerKind === "web2-host-agent"
    ? options.ownerKind : undefined;
  const bootId = bootOwner || options?.ownerKind === "web2-upgrade-cli" ? await serviceBootId() : undefined;
  const reclaimService = options?.reclaimDeadService;
  assert(!reclaimService || (bootOwner && !options?.reclaimDeadOwnerKind &&
    (bootOwner === "web2-host-agent" || reclaimService.maintenanceDirectory)), "web2_service_control_options_invalid");
  const operationId = "web2-service-" + randomUUID();
  const path = join(directory, "active-web2-service.json");
  const bytes = Buffer.from(
    JSON.stringify({
      schema: "pirate.web2-service-control/1",
      installationId,
      operationId,
      ...(options?.ownerKind ? { ownerKind: options.ownerKind } : {}),
      ...(bootId ? { bootId } : {}),
      holder,
    }) + "\n",
  );
  let reclaimedPrior: {
    previousOperationId: string | null;
    previousOwnerKind: string | null;
    previousHostPid: number;
    proof?: "reboot" | "process-absent";
  } | null = null;
  /** Publish the complete, fsynced owner record atomically with exclusive-create
   * semantics (`link(2)` fails with `EEXIST` if `path` exists), so process loss
   * never leaves an empty or half-written `active-web2-service.json`. */
  const syncDir = options?.syncDirectory ?? syncDirectory;
  const publishLockFileAtomically = async (assertMutexHeld: () => void) => {
    assertMutexHeld();
    const tmpPath = join(
      directory,
      `.active-web2-service.${process.pid}.${randomUUID()}.tmp`,
    );
    const tmp = await open(
      tmpPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    let idStat: Awaited<ReturnType<typeof tmp.stat>>;
    try {
      await tmp.writeFile(bytes);
      await tmp.sync();
      idStat = await tmp.stat();
    } catch (writeErr) {
      await tmp.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw writeErr;
    }
    await tmp.close();
    assertMutexHeld();
    let linked = false;
    try {
      await link(tmpPath, path);
      linked = true;
    } catch (linkErr) {
      await unlink(tmpPath).catch(() => {});
      throw linkErr;
    }
    try {
      await unlink(tmpPath);
      await syncDir(directory);
    } catch (postLinkErr) {
      if (linked) {
        const cur = await lstat(path).catch(() => null);
        if (cur && cur.dev === idStat.dev && cur.ino === idStat.ino) {
          await unlink(path).catch(() => {});
        }
        await syncDirectory(directory).catch(() => {});
      }
      throw postLinkErr;
    }
    return idStat;
  };
  /** If a previous publisher was SIGKILLed between `link(tmpPath, path)` and
   * `unlink(tmpPath)`, `path` already holds complete fsynced JSON with
   * `nlink === 2` while a matching `.active-web2-service.*.tmp` sibling shares
   * its exact `(dev, ino)`. Unlink only that orphaned sibling under flock(2) so
   * `privateFile(path)` (`nlink === 1`) can inspect and validate the owner. */
  const cleanupOrphanedTempLink = async () => {
    let lockStat: Awaited<ReturnType<typeof lstat>>;
    try {
      lockStat = await lstat(path);
    } catch {
      return;
    }
    if (!lockStat.isFile() || lockStat.nlink !== 2) return;
    const entries = await readdir(directory);
    for (const entry of entries) {
      if (
        !entry.startsWith(".active-web2-service.") ||
        !entry.endsWith(".tmp")
      ) {
        continue;
      }
      const candidate = join(directory, entry);
      let candStat: Awaited<ReturnType<typeof lstat>>;
      try {
        candStat = await lstat(candidate);
      } catch {
        continue;
      }
      if (
        candStat.isFile() &&
        !candStat.isSymbolicLink() &&
        candStat.dev === lockStat.dev &&
        candStat.ino === lockStat.ino
      ) {
        await unlink(candidate);
        await syncDirectory(directory);
        return;
      }
    }
  };
  const acquireLockFile = async (assertMutexHeld: () => void) => {
    try {
      return await publishLockFileAtomically(assertMutexHeld);
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException)?.code !== "EEXIST" ||
        (!options?.reclaimDeadOwnerKind && !reclaimService)
      ) {
        throw err;
      }
      assertMutexHeld();
      await cleanupOrphanedTempLink();
      let existingFile: Awaited<ReturnType<typeof privateFile>>;
      try {
        existingFile = await privateFile(path, 65536);
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") {
          return await publishLockFileAtomically(assertMutexHeld);
        }
        throw readErr;
      }
      let existingInfo: Awaited<ReturnType<typeof existingFile.stat>>;
      let prior: {
        schema?: string;
        installationId?: string;
        operationId?: string;
        ownerKind?: string;
        bootId?: string;
        holder?: ProcessIdentity;
      };
      try {
        existingInfo = await existingFile.stat();
        prior = JSON.parse((await existingFile.readFile()).toString("utf8"));
      } finally {
        await existingFile.close();
      }
      let proof: "reboot" | "process-absent" | undefined;
      if (reclaimService) {
        proof = await assertDeadServiceLock({ directory, installationId, lock: prior, holder,
          ownerKind: bootOwner!, bootId: bootId! });
        if (reclaimService.maintenanceDirectory !== null)
          await assertStartAllowed(reclaimService.maintenanceDirectory, { returning: true });
      } else {
        assert(
          prior.schema === "pirate.web2-service-control/1" &&
            prior.installationId === installationId &&
            prior.ownerKind === options.reclaimDeadOwnerKind &&
            prior.holder !== undefined &&
            prior.holder.pidNamespace === holder.pidNamespace,
          "web2_service_control_lock_not_reclaimable",
        );
        assert(
          !sameProcess(prior.holder, holder),
          "web2_service_control_owner_still_active",
        );
        // Releases before the boot ID left it out. Then only the process counts.
        if (bootId && prior.bootId && prior.bootId !== bootId) proof = "reboot";
        else {
          await assertProcessAbsent(prior.holder);
          proof = "process-absent";
        }
      }
      assertMutexHeld();
      const current = await lstat(path);
      assert(
        current.dev === existingInfo.dev &&
          current.ino === existingInfo.ino &&
          current.nlink === 1,
        "web2_service_control_changed_before_reclaim",
      );
      await unlink(path);
      await syncDirectory(directory);
      reclaimedPrior = {
        previousOperationId: prior.operationId ?? null,
        previousOwnerKind: prior.ownerKind ?? null,
        previousHostPid: prior.holder!.hostPid,
        ...(proof ? { proof } : {}),
      };
      return await publishLockFileAtomically(assertMutexHeld);
    }
  };
  const identity = await withExclusiveReclaimLock(directory, acquireLockFile);
  // Every boot owns a fresh append-only evidence namespace. Existing install
  // originals, resource IDs and backup barriers are not rebound or removed.
  // If any post-publication setup throws, remove our published lock inode so
  // a transient I/O error never leaks a permanently un-reclaimable service lock.
  let boot: string | undefined;
  let original: OperationLease;
  try {
    boot = await mkdtemp(join(directory, "service-boot-"));
    await syncDirectory(directory);
    original = await acquireOperation(
      boot,
      operationId,
      installationId,
      { kind: "web2-service-control", controlDirectory: directory },
      holder.pidNamespace,
    );
    if (reclaimedPrior) {
      await original.record(
        reclaimService
          ? "web2-service-control-dead-service-lock-reclaimed"
          : "web2-service-control-dead-cli-lock-reclaimed",
        reclaimedPrior,
      );
    }
  } catch (setupErr) {
    const cur = await lstat(path).catch(() => null);
    if (
      cur &&
      cur.dev === identity.dev &&
      cur.ino === identity.ino &&
      cur.nlink === 1
    ) {
      await unlink(path).catch(() => {});
      await syncDirectory(directory).catch(() => {});
    }
    if (boot) {
      await rm(boot, { recursive: true, force: true }).catch(() => {});
    }
    throw setupErr;
  }
  let closed = false,
    closing = false,
    unlinked = false;
  async function assertHeld() {
    assert(!closed, "web2_service_control_closed");
    await original.assertHeld();
    // On this thread, like the operation lease above. Waiting for a worker
    // thread at each small call outlasted the work that this check guards.
    withFileNow(path, 65536, (file, info) => assert(
      info.dev === identity.dev && info.ino === identity.ino && readFileSync(file).equals(bytes),
      "web2_service_control_changed",
    ));
  }
  const lease: OperationLease = {
    ...original,
    assertHeld,
    async record(phase, facts) {
      assert(!closing, "web2_service_control_stopping");
      await assertHeld();
      return original.record(phase, facts);
    },
  };
  return {
    lease,
    /** Call only after this foreground owner's paired listener and ingress have
     * stopped. This does not stop/release/adopt any persistent container. */
    async closeControl() {
      if (closed) return;
      assert(!closing, "web2_service_control_stopping");
      closing = true;
      try {
        if (unlinked) {
          // A failed final directory sync is not a successful close. The same
          // owner may retry that sync, without deleting any successor's lock.
          await syncDirectory(directory);
          closed = true;
          return;
        }
        await assertHeld();
        // Everything this owner ran has stopped. A full disk must not keep the
        // lock, or the service hangs without serving until it is killed.
        await original.record("web2-service-control-stopped", {
          controlDirectory: directory,
          persistentResourcesRetained: true,
          backupAndWriterBarriersReleased: false,
        }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOSPC" && error.code !== "EDQUOT") throw error;
          process.stderr.write("The disk is full. The service stopped without its last record.\n");
        });
        await assertHeld();
        const current = await lstat(path);
        assert(
          current.dev === identity.dev &&
            current.ino === identity.ino &&
            current.nlink === 1,
          "web2_service_control_changed_before_close",
        );
        await unlink(path);
        unlinked = true;
        await syncDirectory(directory);
        closed = true;
      } finally {
        closing = false;
      }
    },
  };
}
