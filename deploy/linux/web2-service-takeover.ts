/** Proof that a crashed Web2 service or host agent no longer holds its control lock. Every
 * fact that cannot be established refuses. The caller holds the reclaim mutex,
 * rechecks the lock's inode and is the only one that removes it. */
import assert from "node:assert/strict";
import { readFile, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { hash, privateDirectory, privateFile, type ProcessIdentity } from "./backend-state.ts";

const REFUSED = "web2_service_control_lock_not_reclaimable";
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OPERATION_ID = /^web2-service-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/** The boot this start belongs to. /proc must also show this process under
 * its own PID, or every later lookup would read another namespace's table. */
export async function serviceBootId(): Promise<string> {
  assert.equal(await readlink("/proc/self"), String(process.pid), "web2_service_process_view_unproved");
  const id = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  assert(BOOT_ID.test(id), "web2_service_boot_identity_unavailable");
  return id;
}

async function privateRecord(path: string): Promise<any> {
  const file = await privateFile(path, 65536);
  try { return JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
}

/** Releases before the owner tag wrote no kind. Accept such a lock only with the
 * one boot journal that the same acquisition wrote in this control directory. */
async function assertUntaggedServiceLock(directory: string, lock: any) {
  assert(OPERATION_ID.test(lock.operationId), REFUSED);
  const boots: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("service-boot-")) continue;
    const boot = join(directory, entry.name);
    await privateDirectory(boot);
    // An interrupted start can leave a boot with no journal or a partial one.
    const active = await privateRecord(join(boot, "active-operation.json")).catch((error) => {
      if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    });
    if (active?.operationId !== lock.operationId) continue;
    assert(active.installationId === lock.installationId, REFUSED);
    assert.deepEqual(active.holder, lock.holder, REFUSED);
    boots.push(boot);
  }
  assert(boots.length === 1, REFUSED);
  const { operationId, intent } = await privateRecord(join(boots[0]!, `intent-${hash(lock.operationId)}.json`));
  assert(operationId === lock.operationId && intent?.kind === "web2-service-control" &&
    intent.controlDirectory === directory, REFUSED);
}

/** The PID is gone, or now belongs to a process that started at another time. A
 * stopped or unreaped owner still counts as active. Reads only what every account
 * may read, because after a reboot the PID can belong to root. */
export async function assertProcessAbsent(holder: ProcessIdentity) {
  let stat: string | undefined;
  try {
    stat = await readFile(`/proc/${holder.hostPid}/stat`, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ESRCH") throw error;
  }
  if (stat !== undefined) {
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    assert(startTicks && /^\d+$/.test(startTicks), "web2_service_control_owner_not_proven_dead");
    assert(startTicks !== holder.hostStartTicks, "web2_service_control_owner_still_active");
    return;
  }
  // /proc can hide a process (hidepid). The kernel must also report none.
  let absent = false;
  try { process.kill(holder.hostPid, 0); } catch (error) { absent = errorCode(error) === "ESRCH"; }
  assert(absent, "web2_service_control_owner_not_proven_dead");
}

/** Prove that the lock belongs to a dead owner of this kind and installation. An
 * untagged lock has no kind: the service and the host agent each accept one only
 * in their own control directory, and those directories must differ. The PID
 * namespace must match even after a reboot: a container can present a boot ID
 * of its own, so a different one proves nothing about another namespace. */
export async function assertDeadServiceLock(input: {
  directory: string;
  installationId: string;
  lock: any;
  holder: ProcessIdentity;
  ownerKind: "web2-service" | "web2-host-agent";
  bootId: string;
}): Promise<"reboot" | "process-absent"> {
  const { directory, installationId, lock, holder, ownerKind, bootId } = input;
  const tagged = lock?.ownerKind === ownerKind;
  assert(lock && typeof lock === "object", REFUSED);
  assert.deepEqual(Object.keys(lock).sort(),
    ["holder", "installationId", "operationId", "schema", ...(tagged ? ["bootId", "ownerKind"] : [])].sort(), REFUSED);
  const prior = lock.holder as ProcessIdentity;
  assert(lock.schema === "pirate.web2-service-control/1" && lock.installationId === installationId &&
    (!tagged || BOOT_ID.test(lock.bootId)) &&
    prior && Number.isSafeInteger(prior.hostPid) && prior.hostPid > 0 &&
    typeof prior.hostStartTicks === "string" && /^\d+$/.test(prior.hostStartTicks) &&
    prior.uid === holder.uid && prior.pidNamespace === holder.pidNamespace, REFUSED);
  if (!tagged) await assertUntaggedServiceLock(directory, lock);
  else if (lock.bootId !== bootId) return "reboot";
  await assertProcessAbsent(prior);
  return "process-absent";
}
