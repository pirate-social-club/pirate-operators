/** Foreground installation-control ownership only. Persistent app containers
 * and data survive a clean stop. This never clears a backup/writer barrier.
 * A crash retains the lock and requires explicit reconciliation, never stealing. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, open, unlink } from "node:fs/promises";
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

export interface AcquireWeb2ServiceControlOptions {
  ownerKind?: "web2-upgrade-cli";
  reclaimDeadOwnerKind?: "web2-upgrade-cli";
}

/** Serialize dead-CLI control-lock reclamation across competing OS processes
 * using a kernel-managed exclusive flock(2) on a private sibling mutex file.
 * If the holder is SIGKILLed at any point, the OS immediately closes the pipe
 * and releases flock(2) with zero stale mutex files left behind. */
async function withExclusiveReclaimLock<T>(
  directory: string,
  fn: () => Promise<T>,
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
    },
  );
  let stderr = "";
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
      cleanup();
      reject(
        new Error(
          `web2_service_control_reclaim_mutex_failed (code=${code}, signal=${signal}, stderr=${stderr.trim()})`,
        ),
      );
    };
    const onError = (err: Error) => {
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
  try {
    return await fn();
  } finally {
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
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
      child.kill("SIGKILL");
    }
    await exited;
  }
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
  const operationId = "web2-service-" + randomUUID();
  const path = join(directory, "active-web2-service.json");
  const bytes = Buffer.from(
    JSON.stringify({
      schema: "pirate.web2-service-control/1",
      installationId,
      operationId,
      ...(options?.ownerKind ? { ownerKind: options.ownerKind } : {}),
      holder,
    }) + "\n",
  );
  let reclaimedPrior: {
    previousOperationId: string | null;
    previousOwnerKind: string;
    previousHostPid: number;
  } | null = null;
  const openExclusive = () =>
    open(
      path,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
  const acquireLockFile = async () => {
    let lock: Awaited<ReturnType<typeof open>>;
    try {
      lock = await openExclusive();
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException)?.code !== "EEXIST" ||
        !options?.reclaimDeadOwnerKind
      ) {
        throw err;
      }
      let existingFile: Awaited<ReturnType<typeof privateFile>>;
      try {
        existingFile = await privateFile(path, 65536);
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") {
          lock = await openExclusive();
          const idStat = await lock.stat();
          try {
            await lock.writeFile(bytes);
            await lock.sync();
          } finally {
            await lock.close();
          }
          await syncDirectory(directory);
          return idStat;
        }
        throw readErr;
      }
      let existingInfo: Awaited<ReturnType<typeof existingFile.stat>>;
      let prior: {
        schema?: string;
        installationId?: string;
        operationId?: string;
        ownerKind?: string;
        holder?: ProcessIdentity;
      };
      try {
        existingInfo = await existingFile.stat();
        prior = JSON.parse((await existingFile.readFile()).toString("utf8"));
      } finally {
        await existingFile.close();
      }
      assert(
        prior.schema === "pirate.web2-service-control/1" &&
          prior.installationId === installationId &&
          prior.ownerKind === options.reclaimDeadOwnerKind &&
          prior.holder !== undefined &&
          prior.holder.pidNamespace === holder.pidNamespace,
        "web2_service_control_lock_not_reclaimable",
      );
      assert(
        prior.holder.hostPid !== process.pid,
        "web2_service_control_owner_still_active",
      );
      const live = await processIdentity(prior.holder.hostPid);
      assert(
        !sameProcess(prior.holder, live),
        "web2_service_control_owner_still_active",
      );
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
        previousOwnerKind: prior.ownerKind,
        previousHostPid: prior.holder.hostPid,
      };
      lock = await openExclusive();
    }
    const idStat = await lock.stat();
    try {
      await lock.writeFile(bytes);
      await lock.sync();
    } finally {
      await lock.close();
    }
    await syncDirectory(directory);
    return idStat;
  };
  const identity = options?.reclaimDeadOwnerKind
    ? await withExclusiveReclaimLock(directory, acquireLockFile)
    : await acquireLockFile();
  // Every boot owns a fresh append-only evidence namespace. Existing install
  // originals, resource IDs and backup barriers are not rebound or removed.
  const boot = await mkdtemp(join(directory, "service-boot-"));
  await syncDirectory(directory);
  const original = await acquireOperation(
    boot,
    operationId,
    installationId,
    { kind: "web2-service-control", controlDirectory: directory },
    holder.pidNamespace,
  );
  if (reclaimedPrior) {
    await original.record(
      "web2-service-control-dead-cli-lock-reclaimed",
      reclaimedPrior,
    );
  }
  let closed = false,
    closing = false,
    unlinked = false;
  async function assertHeld() {
    assert(!closed, "web2_service_control_closed");
    await original.assertHeld();
    const current = await privateFile(path, 65536);
    try {
      const info = await current.stat();
      assert(
        info.dev === identity.dev &&
          info.ino === identity.ino &&
          (await current.readFile()).equals(bytes),
        "web2_service_control_changed",
      );
    } finally {
      await current.close();
    }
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
        await original.record("web2-service-control-stopped", {
          controlDirectory: directory,
          persistentResourcesRetained: true,
          backupAndWriterBarriersReleased: false,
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
