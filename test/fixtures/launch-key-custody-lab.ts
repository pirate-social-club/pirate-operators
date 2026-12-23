// Lab only. Setup and cases shared by the normal custody tests, which use their
// own private folder, and the separate tmpfs proof, which uses the live place.
import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalPublicKeyIdentity } from "../../deploy/linux/installed-records.ts";
import { clearLeftKey, type Lab } from "../../harness/launch-key-custody.ts";
import { hashJson } from "../../packages/community/common.ts";
import { disposableIssuer, finished, privateFiles, root, type Finished } from "./synthetic-launch-signing.ts";

type StartedChild = ChildProcessByStdio<null, Readable, Readable>;
const project = "11111111-1111-4111-8111-111111111111", automation = "22222222-2222-4222-8222-222222222222";
const bootstrap = "/services/pirate-synthetic/bootstrap";
export const sealDigest = "0x" + "4".repeat(64); // The stand-in's fixed answer.
export const loginEnv = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", INFISICAL_PROFILE: "synthetic" };
export const machineEnv = { ...loginEnv, INFISICAL_CLIENT_ID: "synthetic-client", INFISICAL_CLIENT_SECRET: "synthetic-client-secret" };

export const missing = (path: string) => lstat(path).then(() => false, (error) => error.code === "ENOENT");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** A finished process that nobody has collected yet no longer holds memory. */
export async function running(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat !== "" && !"ZX".includes(stat.slice(stat.lastIndexOf(")") + 2)[0]!);
}

interface Rest { digest?: string; keyRemoved?: boolean; commandProcesses?: "none" | "stopped" | "unconfirmed" }
export const receipt = (command: string, role: string, digest: string) =>
  JSON.stringify({ ok: true, command, role, digest, keyRemoved: true, commandProcesses: "stopped" }) + "\n";
/** A key that does not match never starts a command. */
export const failure = (error: string, command: string, role: string, stockCode: string | null = null, rest: Rest = {}) =>
  JSON.stringify({ ok: false, error, command, role, digest: null, stockCode, keyRemoved: true,
    commandProcesses: error === "custody_key_mismatch" ? "none" : "stopped", ...rest }) + "\n";
export const refused = (error: string) => JSON.stringify({ error }) + "\n";
export const opened = async (store: string) => JSON.parse(await readFile(store + ".opened", "utf8"));
export const openedWithLogin = { site: "https://app.infisical.com", env: Object.keys(loginEnv).sort() };

/** The repository with real harness files, so the command finds the stand-in
 * beside itself. It has no option for another program. */
async function temporaryTree(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), "custody-tree-")));
  t.after(() => rm(tree, { recursive: true, force: true }));
  for (const name of await readdir(root))
    if (!["harness", "test", ".git"].includes(name)) await symlink(join(root, name), join(tree, name));
  await cp(join(root, "harness"), join(tree, "harness"), { recursive: true });
  await mkdir(join(tree, "test/fixtures"), { recursive: true });
  await copyFile(join(root, "test/fixtures/launch-key-custody-driver.ts"), join(tree, "test/fixtures/launch-key-custody-driver.ts"));
  await copyFile(join(root, "test/fixtures/managed-machine-stand-in.ts"), join(tree, "harness/managed-machine.ts"));
  return tree;
}

/** "private" makes a new folder for this test and removes it afterwards. */
export async function custodyLab(t: TestContext, place: "private" | "live-tmpfs", target?: { siteUrl: string; environment: string }) {
  const files = await privateFiles(t), parent = files.path("memory");
  if (place === "private") await mkdir(parent, { mode: 0o700 });
  const folder = join(place === "private" ? parent : "/dev/shm", "pirate-launch-signing"), keyFile = join(folder, "key.der");
  // Never touch a folder that this run did not create.
  assert(await missing(folder), "a custody folder already exists");
  const tree = await temporaryTree(t);

  const service = disposableIssuer("synthetic-service"), inputs = disposableIssuer("synthetic-inputs");
  const at = (secretName: string) => ({ secretPath: bootstrap, secretName });
  const plan = { schema: "pirate.install-role-plan/2", prefix: "pirate-synthetic", projectId: project, automationProjectId: automation, ...target,
    roles: { managedInputs: { ...at("MANAGED_INPUTS_KEY"), keyId: inputs.trust.keyId },
      serviceIssuer: { ...at("SERVICE_ISSUER_KEY"), keyId: service.trust.keyId },
      moderationSigner: at("MODERATION_KEY"), recognitionSigner: at("RECOGNITION_KEY") } };
  const identity = ({ trust }: typeof service) =>
    ({ trust, publicKeyDigest: canonicalPublicKeyIdentity(trust), trustDigest: hashJson(trust) });
  const identities = { schema: "pirate.install-role-identities/1", approval: hashJson(plan),
    roles: { managedInputs: identity(inputs), serviceIssuer: identity(service),
      moderationSigner: { address: "0x" + "6".repeat(40) }, recognitionSigner: { address: "0x" + "7".repeat(40) } } };
  const pins = ["--role-plan", await files.save("plan.json", plan), "--role-plan-digest", hashJson(plan),
    "--identities", await files.save("identities.json", identities), "--identities-sha256", sha256(JSON.stringify(identities))];
  const keys = { SERVICE_ISSUER_KEY: service.der.toString("base64"), MANAGED_INPUTS_KEY: inputs.der.toString("base64") };
  const hidden = [...Object.values(keys), service.der.toString("hex"), inputs.der.toString("hex"),
    machineEnv.INFISICAL_CLIENT_SECRET, files.directory];

  let count = 0;
  async function prepare(command: string, args: string[], stored: Partial<typeof keys> = {}, limits?: Lab["limits"]) {
    const store = await files.save(`store-${++count}.json`, Object.fromEntries(Object.entries({ ...keys, ...stored })
      .map(([name, value]) => [JSON.stringify([project, target?.environment ?? "staging", bootstrap, name]), value])));
    return { store, env: command.endsWith("seal") ? machineEnv : loginEnv,
      argv: [join(tree, "test/fixtures/launch-key-custody-driver.ts"),
        JSON.stringify({ store, parent: place === "private" ? parent : null, limits }), command, ...pins, ...args] };
  }
  const clean = (result: Finished) => {
    for (const value of hidden) assert(!(result.stdout + result.stderr).includes(value), "a key, login or path was printed");
    return result;
  };
  async function run(command: string, args: string[], stored?: Partial<typeof keys>, limits?: Lab["limits"]) {
    const p = await prepare(command, args, stored, limits);
    return { ...clean(await finished(process.execPath, p.argv, { cwd: tree, env: p.env })), store: p.store };
  }
  /** The fields of InstallConfig that the command reads, plus the stand-in's own. */
  async function sealArgs(mode: string, change: Record<string, unknown> = {}) {
    const log = files.path(`log-${++count}.json`), stateDir = files.path(`state-${count}`);
    await mkdir(stateDir, { mode: 0o700 });
    // Through JSON, so that a field changed to undefined is absent everywhere.
    const config: unknown = JSON.parse(JSON.stringify({ inputsTrust: inputs.trust, stateDir, mode, log, ...change }));
    const commitment = hashJson(config);
    return { log, stateDir, commitment,
      args: ["--config", await files.save(`config-${count}.json`, config), "--commitment", commitment, "--project", automation] };
  }

  /** Case 1 for seal. The stand-in leaves its own child running. */
  async function sealSucceeds(stated: string[] = [], command = "seal") {
    const success = await sealArgs("success"), result = await run(command, [...success.args, ...stated]);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, receipt(command, "managedInputs", sealDigest));
    const { pids, env, ...seen } = JSON.parse(await readFile(success.log, "utf8"));
    assert.deepEqual(seen, { action: command, commitment: success.commitment, project: automation, signer: keyFile,
      site: target?.siteUrl ?? "https://app.infisical.com", environment: target?.environment ?? "staging",
      keySha256: sha256(inputs.der), fileMode: 0o600, folderMode: 0o700,
      // Neither a file nor a crash handler gets the memory of a process with the key.
      dumps: ["0", "0", "00000000"] });
    assert.deepEqual(env, ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET", "PATH"]);
    for (const pid of pids) assert.equal(await running(pid), false);
    assert(await missing(folder));
    assert.deepEqual(await opened(result.store), { ...openedWithLogin, ...(target ? { site: target.siteUrl } : {}) });
  }

  /** Case 4. SIGHUP is what a closed terminal sends. No real terminal is used. */
  async function interrupt(signal: NodeJS.Signals, mode: string, stored?: { MANAGED_INPUTS_KEY: string }) {
    const { log, args } = await sealArgs(mode), p = await prepare("seal", args, stored);
    const child = spawn(process.execPath, p.argv, { cwd: tree, env: p.env, stdio: ["ignore", "pipe", "pipe"] });
    try { await observe(child, signal, log, p.store, stored); }
    finally { await endRun(child, log); }
  }

  /** The wrapper is killed, so nobody removes the key, and its command goes on. */
  async function killed() {
    const { log, args } = await sealArgs("wait"), p = await prepare("seal", args);
    const child = spawn(process.execPath, p.argv, { cwd: tree, env: p.env, stdio: "ignore" });
    const gone = new Promise(resolve => child.once("close", resolve));
    for (let i = 0; i < 300 && await missing(log) && child.exitCode === null; i++) await delay(100);
    const { pids } = JSON.parse(await readFile(log, "utf8"));
    try {
      child.kill("SIGKILL");
      await gone;
      assert.equal(await clearLeftKey(parent), "in-use");
      assert(!await missing(keyFile));
    } finally { for (const pid of pids) process.kill(pid, "SIGKILL"); }
    for (let i = 0; i < 100 && (await Promise.all(pids.map(running))).some(Boolean); i++) await delay(50);
    await writeFile(join(folder, "unexpected"), "synthetic", { mode: 0o600 });
    assert.equal(await clearLeftKey(parent), "unknown");
    assert(!await missing(keyFile));
    await rm(join(folder, "unexpected"));
    assert.equal(await clearLeftKey(parent), "removed");
    assert(await missing(folder));
    assert.equal(await clearLeftKey(parent), "none");
  }

  async function observe(child: StartedChild, signal: NodeJS.Signals, log: string, store: string,
    stored: { MANAGED_INPUTS_KEY: string } | undefined) {
    const result: Finished = { code: null, signal: null, stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (text: string) => { result.stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { result.stderr += text; });
    const closed = new Promise<void>((resolve) => child.once("close", (code, by) => {
      Object.assign(result, { code, signal: by });
      resolve();
    }));
    const ready = stored ? store + ".opened" : log;
    for (let i = 0; i < 300 && await missing(ready) && child.exitCode === null; i++) await delay(100);
    assert(!await missing(ready), result.stderr);
    assert.equal((await lstat(folder)).mode & 0o777, 0o700);
    // Watch for the key disappearing while a process could still use it.
    const pids: number[] = stored ? [] : JSON.parse(await readFile(log, "utf8")).pids;
    assert.equal(await missing(keyFile), stored !== undefined);
    child.kill(signal);
    let early = false, done = false;
    void closed.then(() => { done = true; });
    // The wrapper needs at most about 20 seconds to stop everything.
    for (const end = Date.now() + 60_000; !done && Date.now() < end;) {
      // In this order, a live process seen second was also alive at the first look.
      const gone = await missing(folder);
      if (gone) for (const pid of pids) early ||= await running(pid);
      await delay(20);
    }
    assert.equal(done, true, "the wrapper did not end after the signal");
    assert.equal(early, false, "the key was removed before the processes stopped");
    assert.deepEqual(clean(result), { code: 1, signal: null, stdout: "", stderr: failure("custody_interrupted", "seal",
      "managedInputs", null, { commandProcesses: stored ? "none" : "stopped" }) });
    for (const pid of pids) assert.equal(await running(pid), false);
    assert(await missing(folder));
    if (stored) assert(await missing(log), "the command started after the interruption");
  }

  /** After a failed assertion the wrapper may still be running. Let it clean up
   * first. A forced kill leaves its folder behind, and this never removes it. */
  async function endRun(child: StartedChild, log: string) {
    const ended = () => child.exitCode !== null || child.signalCode !== null;
    if (!ended()) child.kill("SIGTERM");
    for (const end = Date.now() + 30_000; !ended() && Date.now() < end;) await delay(50);
    if (!ended()) child.kill("SIGKILL");
    const { pids = [] } = JSON.parse(await readFile(log, "utf8").catch(() => "{}")) as { pids?: number[] };
    for (const pid of pids) {
      // A number may have been reused, so check that it is still the stand-in.
      const line = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (line.includes(tree) || line.includes("console.log('ready')")) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
    }
  }

  /** Case 5, only as the refusal of the next start. */
  async function leftoverBlocks() {
    const seal = await sealArgs("success"), output = files.path("blocked.json");
    const trust = await files.save("blocked-trust.json", service.trust);
    const starts: [string, string[]][] = [["registration", ["--input", trust, "--trust", trust, "--output", output]], ["seal", seal.args]];
    async function blocked() {
      for (const [command, args] of starts) {
        const result = await run(command, args);
        assert.deepEqual([result.code, result.stdout, result.stderr], [1, "", refused("custody_previous_files_present")], command);
        assert(await missing(result.store + ".opened"), "the secret store was opened");
      }
      assert(await missing(output) && await missing(seal.log));
    }
    await mkdir(folder, { mode: 0o700 }); // Fails if the folder is not ours.
    try {
      await writeFile(keyFile, "disposable leftover", { mode: 0o600, flag: "wx" });
      await blocked();
      assert.equal(await readFile(keyFile, "utf8"), "disposable leftover");
    } finally { await rm(folder, { recursive: true, force: true }); }
    await symlink(files.path("absent"), folder);
    try { await blocked(); } finally { await rm(folder); }
  }

  return { files, tree, folder, keyFile, service, inputs, pins, run, clean, sealArgs, sealSucceeds, interrupt, killed, leftoverBlocks };
}
