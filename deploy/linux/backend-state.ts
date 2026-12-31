import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { installationReference } from "../../packages/community/installation-reference.ts";

export { installationReference };

export const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
export const safeId = (value: string) => value.length > 0 && value.length <= 128 && !/[^a-zA-Z0-9_-]/.test(value);
export const rawDigest = (value: string) => value.length === 64 && !/[^a-f0-9]/.test(value);
export async function privateDirectory(path: string) {
  assert.equal(await realpath(path), path, "backend_path_not_canonical");
  const info = await lstat(path);
  assert(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid!() && !(info.mode & 0o077), "backend_private_directory_required");
}
export async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
/** The names under which `writePrivateFileOnce` prepares a file. They differ from
 * the `.web2-*.tmp` names that an upgrade takes for an unsettled renewal. */
const unfinishedPrefix = (path: string) => `.unfinished-${basename(path)}.`;
/** Create a private file whole or not at all, and never replace one. A full disk
 * leaves nothing. A power cut can leave the unfinished name, never a part of the
 * file at its own path. Fails with EEXIST if the path is taken. `proceed` runs
 * right before the file gets its name, and may still throw to prevent that.
 * With `after`, the file gets its name only once that has ended either way,
 * and `named` is told when it has it. */
export async function writePrivateFileOnce(path: string, bytes: Uint8Array, proceed?: () => void, after?: Promise<unknown>, named?: () => void) {
  const temporary = join(dirname(path), unfinishedPrefix(path) + randomUUID());
  try {
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await after?.catch(() => {});
    proceed?.();
    await link(temporary, path);
    named?.();
  } finally {
    await unlink(temporary).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
  await syncDirectory(dirname(path));
}
/** A cut between the link and the unlink above leaves a finished file with two
 * names. Remove that one name. Any other second name stays, and is refused. */
export async function dropUnfinishedName(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 2 || info.uid !== process.getuid!()) return info;
  const directory = dirname(path), prefix = unfinishedPrefix(path);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix)) continue;
    const other = join(directory, name), found = await lstat(other).catch(() => null);
    if (found?.dev !== info.dev || found.ino !== info.ino) continue;
    // Its writer may be removing it at this moment.
    await unlink(other).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    await syncDirectory(directory);
  }
  return lstat(path);
}
export async function privateFile(path: string, maxBytes: number) {
  assert.equal(await realpath(path), path, "backend_file_not_canonical");
  const before = await dropUnfinishedName(path);
  assert(before.isFile() && before.nlink === 1 && before.uid === process.getuid!() && !(before.mode & 0o077), "backend_private_file_required");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const actual = await handle.stat();
    assert(actual.dev === before.dev && actual.ino === before.ino && actual.isFile() && actual.nlink === 1 &&
      actual.size <= maxBytes && actual.uid === process.getuid!() && !(actual.mode & 0o077), "backend_file_changed");
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
const jsonBody = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");
export async function createJSON(directory: string, name: string, value: unknown, named?: { after: Promise<unknown>; done(): void }) {
  const body = jsonBody(value), path = join(directory, name + ".json");
  await privateDirectory(directory); assert(safeId(name), "backend_evidence_name_invalid");
  await writePrivateFileOnce(path, body, undefined, named?.after, named?.done); return { relativePath: name + ".json", sha256: hash(body) };
}
export async function processIdentity(pid: number, mode?: "spawned-child") {
  const prefix = "/proc/" + pid;
  let raw: string;
  try { raw = await (await import("node:fs/promises")).readFile(prefix + "/stat", "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  const fields = raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
  const fs = await import("node:fs/promises");
  // Linux proc_ns_readlink can also return EACCES if the task is reaped
  // during lookup. Keep just these two local reads on the spawning event
  // loop so it cannot reap its child mid-syscall. A denial remains fatal.
  const readNamespace = mode === "spawned-child" ? (await import("node:fs")).readlinkSync : fs.readlink;
  const observed = { hostPid: pid, hostStartTicks: fields[19]!, hostGroup: Number(fields[2]), hostSession: Number(fields[3]),
    uid: (await lstat(prefix)).uid, pidNamespace: await readNamespace(prefix + "/ns/pid"),
    networkNamespace: await readNamespace(prefix + "/ns/net") };
  const after = await fs.readFile(prefix + "/stat", "utf8");
  const next = after.slice(after.lastIndexOf(")") + 2).split(/\s+/);
  assert.equal(next[19], observed.hostStartTicks, "backend_process_lifetime_changed_during_observation");
  return observed;
}
export type ProcessIdentity = NonNullable<Awaited<ReturnType<typeof processIdentity>>>;
export function sameProcess(a: ProcessIdentity, b: ProcessIdentity | null) {
  return b !== null && ["hostPid", "hostStartTicks", "hostGroup", "hostSession", "uid", "pidNamespace", "networkNamespace"]
    .every((key) => a[key as keyof ProcessIdentity] === b[key as keyof ProcessIdentity]);
}

// The lease check runs several times around every guarded step. It makes the
// same reads as processIdentity and privateFile, in the same order, but on this
// thread. With all processors busy each of these small calls would otherwise
// wait for a worker thread, and together they outlast the work they guard.
function ownIdentity(): ProcessIdentity {
  const prefix = "/proc/" + process.pid;
  const fields = () => {
    const raw = readFileSync(prefix + "/stat", "utf8");
    return raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
  };
  const own = fields();
  const observed = { hostPid: process.pid, hostStartTicks: own[19]!, hostGroup: Number(own[2]), hostSession: Number(own[3]),
    uid: lstatSync(prefix).uid, pidNamespace: readlinkSync(prefix + "/ns/pid"), networkNamespace: readlinkSync(prefix + "/ns/net") };
  assert.equal(fields()[19], observed.hostStartTicks, "backend_process_lifetime_changed_during_observation");
  return observed;
}
function readLease(path: string, identity: { dev: number; ino: number }) {
  const mine = (info: ReturnType<typeof fstatSync>) =>
    info.isFile() && info.nlink === 1 && info.uid === process.getuid!() && !(info.mode & 0o077);
  assert.equal(realpathSync(path), path, "backend_file_not_canonical");
  const before = lstatSync(path);
  assert(mine(before), "backend_private_file_required");
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const actual = fstatSync(file);
    assert(mine(actual) && actual.dev === before.dev && actual.ino === before.ino && actual.size <= 65536, "backend_file_changed");
    assert(actual.dev === identity.dev && actual.ino === identity.ino, "backend_custody_file_changed");
    return readFileSync(file);
  } finally { closeSync(file); }
}

/** Persistent exclusive operation lease. A crash leaves a recoverable barrier.
 * No stale-lock stealing, permission repair, adoption or automatic retry. */
export async function acquireOperation(directory: string, operationId: string, installationId: string, intent: unknown,
  hostPidNamespace: string) {
  await privateDirectory(directory); assert(safeId(operationId) && installationReference(installationId));
  const observedHolder = await processIdentity(process.pid); assert(observedHolder && observedHolder.pidNamespace === hostPidNamespace, "backend_host_frame_unproved");
  const holder: ProcessIdentity = observedHolder;
  const leasePath = join(directory, "active-operation.json");
  const lease = await open(leasePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  const identity = await lease.stat(), intentDigest = hash(JSON.stringify(intent));
  const bytes = Buffer.from(JSON.stringify({ operationId, installationId, intentDigest, holder }) + "\n");
  try { await lease.writeFile(bytes); await lease.sync(); } finally { await lease.close(); }
  await syncDirectory(directory);
  const fileId = hash(operationId);
  const intentRef = await createJSON(directory, "intent-" + fileId, { operationId, installationId, intentDigest, intent });
  let sequence = 0, previous = intentRef.sha256, released = false;
  let lastNamed: Promise<unknown> = Promise.resolve();
  async function assertHeld() {
    assert(!released && sameProcess(holder, ownIdentity()), "backend_custody_changed");
    assert.equal(hash(readLease(leasePath, identity)), hash(bytes), "backend_custody_file_changed");
  }
  return {
    directory, operationId, installationId, holder, intentRef, assertHeld,
    async record(phase: string, facts: unknown) {
      await assertHeld(); assert(safeId(phase));
      // Records of commands that run side by side are flushed side by side. Each
      // takes its place in the chain here and gets its name only after the one
      // before it, so a crash still leaves an unbroken history.
      const value = { operationId, installationId, sequence: ++sequence, previous, phase, at: Date.now(), facts };
      previous = hash(jsonBody(value));
      const after = lastNamed; let done!: () => void;
      lastNamed = new Promise<void>((resolve) => { done = resolve; });
      try {
        return await createJSON(directory, fileId + "-" + String(value.sequence).padStart(4, "0") + "-" + hash(phase).slice(0, 16),
          value, { after, done });
      } finally { done(); }
    },
    async release(): Promise<never> {
      await assertHeld();
      // A void callback cannot prove independent custody/resource/domain
      // admission. That actual owning join does not exist in these inputs yet.
      throw new Error("backend_release_authority_join_missing_preserve_original_operation");
    },
  };
}
export type OperationLease = Awaited<ReturnType<typeof acquireOperation>>;
