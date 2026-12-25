import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Writable } from "node:stream";
import { createJSON, privateDirectory, privateFile, processIdentity, sameProcess, safeId, type OperationLease } from "./backend-state.ts";

const HASH_CHUNK_BYTES = 1024 * 1024;

/** Stream-hash an open file handle with a bounded 1 MiB chunk buffer instead of
 * buffering entire executables (workerd ~159 MB, docker ~80 MB, caddy ~50 MB)
 * into process RAM. */
export async function streamHandleSha256(handle: FileHandle): Promise<string> {
  const hasher = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset);
    if (bytesRead === 0) break;
    hasher.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hasher.digest("hex");
}

export async function streamFileSha256(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await streamHandleSha256(handle);
  } finally {
    await handle.close();
  }
}

/** Bounded cache of verified executable SHA-256 digests keyed by canonical path
 * and full 64-bit bigint kernel stat identity (dev, ino, size, mode, nlink,
 * mtimeNs, ctimeNs). Only used for non-mutating, non-key-bearing commands. */
const verifiedExecutableDigests = new Map<string, string>();
const VERIFIED_EXECUTABLE_CACHE_LIMIT = 64;

/** Actual bounded command runner. Raw output stays private. No shell or
 * detached Promise.race: timeout/cancel must await actual owned-child exit. */
export interface OwnedCommandInput {
  lease: OperationLease; executable: string; executableSha256: string; argv: string[];
  environment: NodeJS.ProcessEnv; cwd: string; outputDirectory: string; name: string;
  seconds: number; signal: AbortSignal;
  keyMaterial?: Uint8Array;
  /** Pinned read-only build metadata only. A terminal child may finish before
   * /proc observation; its actual exit/output are evidence, never a live ID. */
  completedMetadataChild?: true;
  /** Pinned local compiler writing only fresh build artifacts. Actual terminal
   * completion may precede /proc observation; no key or current-authority use. */
  completedArtifactChild?: true;
  /** Says in plain words what a slow command waits for. Reporting only. */
  progress?: { everyMs: number; waiting(what: "answer" | "disk", elapsedMs: number): void;
    ended(facts: { code: number | null; timedOut: boolean; cancelled: boolean; custodyUncertain: boolean }, answerMs: number): void };
}
/** Scans `/proc/<pid>/stat` for live processes belonging to `sessionId`.
 * Treats only `ENOENT` and `ESRCH` as a process that exited after enumeration,
 * preserving all other read errors and live-descendant checks. */
export async function scanSessionDescendants(
  sessionId: number,
  fsOps: {
    readdir: (path: string) => Promise<string[]>;
    readFile: (path: string, encoding: "utf8") => Promise<string>;
  } = {
    readdir: (path) => readdir(path),
    readFile: (path, encoding) => readFile(path, encoding),
  },
): Promise<number[]> {
  const descendants: number[] = [];
  for (const id of await fsOps.readdir("/proc")) {
    if (!/^[0-9]+$/.test(id)) continue;
    let text: string;
    try {
      text = await fsOps.readFile("/proc/" + id + "/stat", "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      throw error;
    }
    const fields = text.slice(text.lastIndexOf(")") + 2).split(/\s+/);
    if (Number(fields[3]) === sessionId) descendants.push(Number(id));
  }
  return descendants;
}

export async function runOwnedCommand(input:OwnedCommandInput) {return runCommand(input);}
export async function runCurrentAuthorityCommand(input:OwnedCommandInput,assertCurrent:()=>Promise<unknown>){
  assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
  return runCommand(input,assertCurrent);
}
async function runCommand(input:OwnedCommandInput,assertCurrent?:()=>Promise<unknown>) {
  const began = performance.now(), wait: { what: "answer" | "disk" } = { what: "disk" }, progress = input.progress;
  const ticker = progress && setInterval(() => progress.waiting(wait.what, performance.now() - began), progress.everyMs);
  try { return await runBoundedCommand(input, wait, assertCurrent); } finally { clearInterval(ticker); }
}
async function runBoundedCommand(input:OwnedCommandInput,wait:{what:"answer"|"disk"},assertCurrent?:()=>Promise<unknown>) {
  await input.lease.assertHeld(); assert(!input.signal.aborted,"native_effect_cancelled");
  assert(!input.completedMetadataChild || !assertCurrent,"metadata_completion_cannot_authorize_mutation");
  assert(!input.completedArtifactChild || (!assertCurrent && !input.keyMaterial),"artifact_completion_cannot_authorize_mutation_or_keys");
  assert(safeId(input.name), "backend_command_name_invalid");
  assert(input.environment.HOME === process.env.HOME, "backend_HOME_changed");
  assert(Object.keys(input.environment).every((key) => ["HOME", "PATH", "TMPDIR", "TZ", "LANG", "NODE_COMPILE_CACHE"].includes(key)),
    "backend_ambient_or_secret_environment_refused");
  assert(Number.isSafeInteger(input.seconds) && input.seconds > 0 && input.seconds <= 300);
  if (input.keyMaterial) assert.equal(input.keyMaterial.byteLength, 32);
  await privateDirectory(input.outputDirectory);
  const fs = await import("node:fs/promises");
  assert.equal(await fs.realpath(input.executable), input.executable);
  const before = await fs.lstat(input.executable, { bigint: true });
  assert(
    before.isFile() &&
      !before.isSymbolicLink() &&
      before.size <= 256n * 1024n * 1024n &&
      (before.mode & 0o111n) !== 0n,
  );
  const executable = await open(input.executable, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await executable.stat({ bigint: true });
    assert(current.ino === before.ino && current.dev === before.dev && current.isFile());
    const statIdentity = (s: typeof current) =>
      `${input.executable}\0${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.nlink}:${s.mtimeNs}:${s.ctimeNs}`;
    const statKey = statIdentity(current);
    const cacheable = !assertCurrent && !input.keyMaterial;
    let actualSha = cacheable ? verifiedExecutableDigests.get(statKey) : undefined;
    if (actualSha === undefined) {
      actualSha = await streamHandleSha256(executable);
      if (cacheable) {
        const after = await executable.stat({ bigint: true });
        if (statIdentity(after) === statKey) {
          if (verifiedExecutableDigests.size >= VERIFIED_EXECUTABLE_CACHE_LIMIT) {
            const oldest = verifiedExecutableDigests.keys().next().value;
            if (oldest !== undefined) verifiedExecutableDigests.delete(oldest);
          }
          verifiedExecutableDigests.set(statKey, actualSha);
        }
      }
    }
    assert.equal(actualSha, input.executableSha256);
  }
  finally { await executable.close(); }
  const stdoutPath = join(input.outputDirectory, input.name + ".stdout"), stderrPath = join(input.outputDirectory, input.name + ".stderr");
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
  const stdout = await open(stdoutPath, flags, 0o600);
  let stderr: Awaited<ReturnType<typeof open>>;
  try { stderr = await open(stderrPath, flags, 0o600); } catch (error) { await stdout.close(); throw error; }
  let child: ReturnType<typeof spawn>;
  let spawnStartedAt = 0;
  try {
    // Source/hash/private-output acquisition may await. The actual V2 native
    // mutator revalidates its ORIGINAL/current authority at the last boundary,
    // not only before entering this command runner.
    if(assertCurrent)await assertCurrent();
    assert(!input.signal.aborted,"native_effect_cancelled");
    spawnStartedAt = performance.now();
    child = spawn(input.executable, input.argv, { shell: false, detached: true, cwd: input.cwd,
      env: input.environment, stdio: ["ignore", stdout.fd, stderr.fd, input.keyMaterial ? "pipe" : "ignore"] });
  } catch (error) { await stdout.close(); await stderr.close(); throw error; }
  let timer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false, cancelled = false, owned: Awaited<ReturnType<typeof processIdentity>> = null, custodyError: unknown;
  let answerMs = 0;
  wait.what = "answer";
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => { wait.what = "disk"; answerMs = performance.now() - spawnStartedAt; resolve({ code, signal }); });
  });
  void exit.catch(() => {}); // The same raw failure is awaited/reported below.
  const spawned = new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  async function stop() {
    try {
      assert(owned && sameProcess(owned, await processIdentity(owned.hostPid)), "backend_child_identity_uncertain");
      process.kill(owned.hostPid, "SIGTERM");
      killTimer = setTimeout(() => { void (async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try { assert(owned && sameProcess(owned, await processIdentity(owned.hostPid))); process.kill(owned.hostPid, "SIGKILL"); }
        catch (error) { custodyError = error; }
      })(); }, 10000);
    } catch (error) { custodyError = error; }
  }
  // The limit and a cancellation apply to the child, not to saving its evidence
  // afterwards: on a slow disk that can take longer than the command itself.
  // Timers run before a pending exit is delivered, so look once more after it.
  const interrupt = (mark: () => void) => { setImmediate(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    mark(); void stop();
  }); };
  const cancel = () => interrupt(() => { cancelled = true; });
  try {
    await spawned;
    let observationThrew = false, observationError: unknown;
    try { owned = await processIdentity(child.pid!, "spawned-child"); }
    catch (error) { observationThrew = true; observationError = error; }
    if(owned)assert(owned.pidNamespace === input.lease.holder.pidNamespace && owned.hostGroup === child.pid && owned.hostSession === child.pid);
    else{
      // A fast-exiting child may finish before /proc observation completes.
      // Accept only actual terminal child state on ENOENT/ESRCH absence without
      // key handoff, never a live child, permission error, or changed lifetime.
      await new Promise<void>(resolve=>setImmediate(resolve));
      const code = typeof observationError === "object" && observationError !== null
        ? (observationError as NodeJS.ErrnoException).code ?? ""
        : "";
      const gone = !observationThrew || code === "ENOENT" || code === "ESRCH";
      type WaitOutcome = "exit" | "error" | "cancelled" | "wait_timeout";
      let reason: "key_material_disallowed" | "observation_error" | "cancelled" | "wait_timeout" | "error" | "not_terminal" =
        input.keyMaterial ? "key_material_disallowed" : !gone ? "observation_error" : "not_terminal";
      let confirmedWait = true;
      if (!input.keyMaterial && gone && child.exitCode === null && child.signalCode === null) {
        const waitMs = input.completedArtifactChild
          ? Math.max(0, Math.ceil(spawnStartedAt + input.seconds * 1000 - performance.now()))
          : Math.min(250, input.seconds * 1000);
        if (input.signal.aborted) {
          confirmedWait = false;
          reason = "cancelled";
        } else if (waitMs <= 0) {
          confirmedWait = false;
          reason = "wait_timeout";
        } else {
          let exitWait: ReturnType<typeof setTimeout> | undefined;
          let settleWait: ((outcome: WaitOutcome) => void) | undefined;
          const onAbortWait = () => settleWait?.("cancelled");
          let outcome: WaitOutcome;
          try {
            outcome = await Promise.race<WaitOutcome>([
              exit.then((): WaitOutcome => "exit", (): WaitOutcome => "error"),
              new Promise<WaitOutcome>((resolve) => {
                settleWait = resolve;
                exitWait = setTimeout(() => resolve("wait_timeout"), waitMs);
                input.signal.addEventListener("abort", onAbortWait, { once: true });
                if (input.signal.aborted) onAbortWait();
              }),
            ]);
          } finally {
            if (exitWait) clearTimeout(exitWait);
            input.signal.removeEventListener("abort", onAbortWait);
          }
          if (outcome !== "exit") {
            confirmedWait = false;
            reason = outcome;
          }
        }
      }
      const terminal = child.exitCode !== null || child.signalCode !== null;
      const errno = ["EACCES", "EPERM", "EIO", "EINVAL"].find(allowed => allowed === code) ?? "unknown";
      const detail = reason === "observation_error" ? " errno=" + errno : "";
      assert(
        !input.keyMaterial && gone && confirmedWait && terminal,
        `backend_live_child_identity_unproved reason=${reason} terminal=${terminal} exitCode=${child.exitCode ?? "null"} signalCode=${child.signalCode ?? "null"}${detail}`,
      );
    }
    // The record is written while the command runs. If it cannot be saved the
    // command is stopped, and no key is handed over before it is saved.
    const recorded = input.lease.record(input.name + "-launch", { executable: input.executable, argv: input.argv, owned,
      ...(owned?{}:{completedBeforeNativeObservation:true,childPid:child.pid}) });
    void recorded.catch(() => {}); // The same failure is awaited below.
    timer = setTimeout(() => interrupt(() => { timedOut = true; }), input.seconds * 1000);
    input.signal.addEventListener("abort", cancel, { once: true });
    if (input.signal.aborted) cancel();
    if (input.keyMaterial) {
      await recorded;
      assert.equal(input.keyMaterial.byteLength, 32);
      const copy = Buffer.from(input.keyMaterial), pipe = child.stdio[3] as Writable;
      try { await new Promise<void>((resolve, reject) => { pipe.once("error", reject); pipe.end(copy, resolve); }); }
      finally { copy.fill(0); }
    }
    const result = await Promise.race([exit, recorded.then(() => exit)]);
    // Nothing is left to stop, however long saving the evidence takes.
    clearTimeout(timer); clearTimeout(killTimer);
    const [descendants] = await Promise.all([scanSessionDescendants(owned?.hostSession ?? child.pid!),
      stdout.sync(), stderr.sync(), recorded]);
    const facts = { ...result, timedOut, cancelled, owned, descendants,
      ...(owned?{}:{completedBeforeNativeObservation:true,childPid:child.pid}),
      custodyUncertain: custodyError !== undefined || descendants.length > 0 };
    await input.lease.record(input.name + "-exit", facts);
    input.progress?.ended(facts, answerMs);
    assert(!facts.custodyUncertain && !timedOut && !cancelled && result.code === 0 && result.signal === null, "backend_command_failed_or_custody_uncertain");
    return { stdoutPath, stderrPath, facts };
  } finally {
    if (child.exitCode === null && child.signalCode === null && owned) {
      // Cleanup is real signalling and an awaited exit. If matching fails the
      // outer owner retains custody; this function does not invent disposal.
      try { await stop(); await exit; } catch (error) { custodyError = error; }
    }
    if (timer) clearTimeout(timer); if (killTimer) clearTimeout(killTimer);
    input.signal.removeEventListener("abort", cancel); await stdout.close(); await stderr.close();
    // Caller must retain the operation lease on any uncertainty. No broad kill,
    // descendant adoption, lock release or claimed cleanup on an exception.
  }
}
