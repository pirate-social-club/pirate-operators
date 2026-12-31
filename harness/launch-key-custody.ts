// Runs one of the stock signing commands with a temporary key file. The key
// exists as a file only in one fixed folder under /dev/shm, and only while that
// command runs. Output is one fixed receipt or code. Nothing the command prints
// is passed on.
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rmdir, statfs, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { bytes32, canonical, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";
import { parseRolePlan } from "./create-install-roles.ts";
import { destination, options, pinnedJSON } from "./launch-cli.ts";
import { openInfisicalCli, type SecretLocator } from "./launch-deploy.ts";

/** One fixed place for both roles. Its existence blocks every later start, and
 * the operator knows where to look after a forced kill. */
const MEMORY = "/dev/shm", NAME = "pirate-launch-signing", KEY_NAME = "key.der";
const TMPFS = 0x01021994;
const MAX_OUTPUT = 65_536;
/** How long processes may take to stop after SIGTERM, and again after SIGKILL. */
const STOP_MS = 5_000;
/** The key read covers the login. Closing covers an output pipe that a process
 * outside the group still holds. */
const KEY_MS = 120_000, CLOSE_MS = 5_000, LOCAL_SIGN_MS = 120_000;
/** managed-machine.ts stops its own child 15 minutes after its login. The extra
 * five minutes are for the package check and login before that. */
const SEAL_MS = 1_200_000;

const LOGIN_ENV = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS", "INFISICAL_PROFILE"];
/** The stock launcher's own login. It is never used to read the key. */
const MACHINE_ENV = ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET"];

const PINS = ["role-plan", "role-plan-digest", "identities", "identities-sha256"] as const;
const PATHS = ["role-plan", "identities", "input", "trust", "output", "registration", "body", "config"];
type Command = "registration" | "collector" | "recognition" | "seal" | "init-seal";
interface Stock {
  role: "serviceIssuer" | "managedInputs";
  script: string;
  first: readonly string[];
  key: string;
  options: readonly string[];
  /** The one public field of the command's reply that the receipt keeps. */
  digest: string;
  limitMs: number;
}
const COMMANDS: Record<Command, Stock> = {
  registration: { role: "serviceIssuer", script: "managed-registration-cli.ts", first: ["generate"], key: "--key",
    options: ["input", "trust", "output"], digest: "recordDigest", limitMs: LOCAL_SIGN_MS },
  collector: { role: "serviceIssuer", script: "launch-break-rules.ts", first: ["collector"], key: "--key",
    options: ["trust", "trust-digest", "registration", "registration-digest", "input", "input-sha256", "output"],
    digest: "recordDigest", limitMs: LOCAL_SIGN_MS },
  recognition: { role: "serviceIssuer", script: "managed-recognition-signer-cli.ts", first: [], key: "--key",
    options: ["trust", "trust-digest", "registration", "registration-digest", "body", "body-digest",
      "binding-digest", "community", "project-id", "bucket-id", "output"], digest: "recordDigest", limitMs: LOCAL_SIGN_MS },
  seal: { role: "managedInputs", script: "managed-machine.ts", first: ["--action", "seal"], key: "--signer",
    options: ["config", "commitment", "project"], digest: "sealDigest", limitMs: SEAL_MS },
  // Prepares the empty databases first, in the same process and with one login.
  "init-seal": { role: "managedInputs", script: "managed-machine.ts", first: ["--action", "init-seal"], key: "--signer",
    options: ["config", "commitment", "project"], digest: "sealDigest", limitMs: SEAL_MS },
};
const seals = (command: Command) => COMMANDS[command].script === "managed-machine.ts";

const codes = {
  command: "custody_command_unknown",
  environment: "custody_environment_refused",
  input: "custody_input_invalid",
  trust: "custody_trust_mismatch",
  output: "custody_output_refused",
  memory: "custody_memory_folder_unavailable",
  dumps: "custody_core_dumps_not_disabled",
  previous: "custody_previous_files_present",
  key: "custody_key_unavailable",
  mismatch: "custody_key_mismatch",
  failed: "custody_command_failed",
  unclear: "custody_outcome_unconfirmed",
  interrupted: "custody_interrupted",
  limit: "custody_time_limit",
  cleanup: "custody_cleanup_unconfirmed",
} as const;

export type OpenStore = (siteUrl: string, env: NodeJS.ProcessEnv) => Promise<(at: SecretLocator) => Promise<string>>;

/** For the disposable test client only. No option or variable can supply it. The
 * store and the place come together, and the stock reader itself is refused. That
 * stops accidental use, not code that wraps the stock reader. A null parent means
 * the live place, with its tmpfs check. Only the separate tmpfs proof passes null. */
export interface Lab {
  open: OpenStore;
  parent: string | null;
  limits?: { keyMs?: number; commandMs?: number; closeMs?: number };
}

async function step<T>(code: string, run: () => T | Promise<T>): Promise<T> {
  // The original error may quote a path, a request or a value.
  try { return await run(); } catch { throw new CommunityError(code, 409); }
}

const late = (ms: number) => delay(ms).then((): never => { throw new CommunityError(codes.limit, 409); });

const pick = (env: NodeJS.ProcessEnv, names: readonly string[]) =>
  Object.fromEntries(names.filter((name) => env[name]).map((name) => [name, env[name]!]));

/** Optional for seal. The approved role plan already names the site and environment.
 * A caller that read the launcher's login states where, and another place is refused. */
const TARGET_OPTIONS = ["infisical-url", "infisical-environment"] as const;

/** Everything that can be checked before a login or a file exists. */
async function reviewed(argv: readonly string[], env: NodeJS.ProcessEnv, folder: string) {
  const [name, ...rest] = argv;
  insist(name !== undefined && Object.hasOwn(COMMANDS, name), codes.command);
  const command = name as Command, stock = COMMANDS[command];
  const stated = seals(command) ? TARGET_OPTIONS.filter((key) => rest.includes("--" + key)) : [];
  const args: Record<string, string> = options(rest, [...PINS, ...stock.options, ...stated]);
  insist(Object.entries(args).every(([key, value]) => !PATHS.includes(key) || value.startsWith("/")), codes.input);

  // Proxy, loader and site settings would otherwise apply while a key is read.
  const machine = seals(command) ? MACHINE_ENV : [];
  insist(Object.keys(env).every((key) => LOGIN_ENV.includes(key) || machine.includes(key)) &&
    machine.every((key) => env[key]), codes.environment);
  const profile = env.INFISICAL_PROFILE;
  insist(profile && profile.trim() === profile && profile.length <= 512 && !/[\x00-\x1f]/.test(profile), codes.environment);

  const run = await step(codes.input, async () => {
    const raw = await readPrivateJSON<unknown>(args["role-plan"]!), plan = parseRolePlan(raw);
    insist(canonical(plan) === canonical(raw) && hashJson(plan) === bytes32(args["role-plan-digest"]), codes.input);
    // The role command stored its keys at this site, in this environment.
    const { siteUrl, environment } = infisicalTarget(plan.siteUrl, plan.environment);
    const target: Record<typeof TARGET_OPTIONS[number], string> = { "infisical-url": siteUrl, "infisical-environment": environment };
    insist(stated.every((key) => args[key] === target[key]), codes.input);
    const saved = await pinnedJSON(args.identities!, args["identities-sha256"]!);
    exact(saved, ["schema", "approval", "roles"]);
    insist(saved.schema === "pirate.install-role-identities/1" && saved.approval === hashJson(plan), codes.input);
    const trust = object(object(object(saved.roles)[stock.role]).trust);
    exact(trust, ["keyId", "spki"]);
    const { secretPath, secretName, keyId } = plan.roles[stock.role];
    insist(trust.keyId === keyId && typeof trust.spki === "string", codes.input);

    const script = fileURLToPath(new URL("./" + stock.script, import.meta.url));
    insist((await realpath(script)) === script, codes.input);
    return {
      command, stock, trust: trust as unknown as TrustAnchor,
      siteUrl, at: { projectId: plan.projectId, environment, secretPath, secretName },
      argv: [script, ...stock.first, ...stock.options.flatMap((key) => ["--" + key, args[key]!]),
        ...(seals(command) ? TARGET_OPTIONS.flatMap((key) => ["--" + key, target[key]]) : []), stock.key, folder + "/" + KEY_NAME],
      loginEnv: pick(env, LOGIN_ENV),
      childEnv: { ...pick(env, ["TMPDIR", ...machine]), PATH: "/usr/bin:/bin" },
    };
  });

  // The stock signers prove the key but would sign a wrong keyId. Seal takes its
  // trust from inputsTrust in the install config, and --commitment is the digest
  // of that config.
  const output = await step(codes.trust, async () => {
    const same = (value: unknown) => insist(canonical(value) === canonical(run.trust), codes.trust);
    if (seals(command)) {
      const config = object(await readPrivateJSON<unknown>(args.config!));
      insist(hashJson(config) === args.commitment, codes.trust);
      same(config.inputsTrust);
      return typeof config.stateDir === "string" ? config.stateDir + "/sealed.json" : "";
    }
    same(await readPrivateJSON<unknown>(args.trust!));
    if (command === "recognition" || command === "collector") insist(args["trust-digest"] === hashJson(run.trust), codes.trust);
    return args.output!;
  });
  // Registration checks its output only after it signs. With an existing sealed
  // packet, seal would not use the key at all.
  await step(codes.output, async () => {
    insist(!output.startsWith(folder + "/"), codes.output);
    await destination(output);
  });
  return run;
}

/** The live place must be memory. A test place must be a private folder, which
 * also refuses /dev/shm itself because other users can write there. */
async function checkParent(parent: string, live: boolean) {
  await step(codes.memory, async () => {
    if (live) return insist((await statfs(parent)).type === TMPFS, codes.memory);
    insist(!(parent + "/").startsWith(MEMORY + "/"), codes.memory);
    await privateDirectory(parent);
  });
}

/** The role command stores base64 text of the PKCS8 DER key. Both halves of the
 * comparison use the encoding that the role command recorded. */
function decodeKey(value: string, trust: TrustAnchor) {
  const der = Buffer.from(value, "base64");
  try {
    insist(der.toString("base64") === value, codes.mismatch);
    const key = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
    insist(key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).toString("base64") === trust.spki, codes.mismatch);
    return der;
  } catch {
    der.fill(0);
    throw new CommunityError(codes.mismatch, 409);
  }
}

/** Live members of the run's process group. A finished process that nobody has
 * collected yet holds no memory or open file. If the check itself fails, the
 * group counts as alive. */
function groupAlive(group: number) {
  try {
    return readdirSync("/proc").some((name) => {
      if (!/^[0-9]+$/.test(name)) return false;
      let stat: string;
      try { stat = readFileSync(`/proc/${name}/stat`, "utf8"); }
      catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; // It has ended.
        throw error;
      }
      const [state, , owner] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(owner) === group && state !== "Z" && state !== "X";
    });
  } catch { return true; }
}

async function stopGroup(group: number) {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!groupAlive(group)) return true;
    try { process.kill(-group, signal); } catch { /* Checked below. */ }
    for (const end = Date.now() + STOP_MS; Date.now() < end && groupAlive(group);) await delay(50);
  }
  return !groupAlive(group);
}

/** Start the command in its own process group and wait until no process of that
 * group is left, whether it ended, was interrupted or ran too long. */
async function runStock(argv: string[], env: Record<string, string>, interrupted: Promise<never>, limitMs: number, closeMs: number) {
  const child = spawn(process.execPath, argv,
    { cwd: fileURLToPath(new URL("../", import.meta.url)), env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const)
    child[name].setEncoding("utf8").on("data", (text: string) => { if (output[name].length < MAX_OUTPUT) output[name] += text; });
  const ended = (event: "exit" | "close") => new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once(event, (code: number | null) => resolve(code));
  });
  const exited = ended("exit"), closed = ended("close").then(() => true);
  let early: string | null = null;
  try { await Promise.race([exited, interrupted, late(limitMs)]); }
  catch (error) { early = error instanceof CommunityError ? error.code : codes.unclear; }
  const groupStopped = child.pid === undefined || await stopGroup(child.pid);
  // If the output stays open, a process outside the group still holds it.
  const outputClosed = await Promise.race([closed, delay(closeMs, false)]);
  const code = groupStopped ? await Promise.race([exited, delay(closeMs, null)]) : null;
  return { stopped: groupStopped && outputClosed, early, code, ...output };
}

const field = (text: string, name: string, pattern: RegExp) => {
  try {
    const value = object(JSON.parse(text))[name];
    return typeof value === "string" && pattern.test(value) ? value : null;
  } catch { return null; }
};

/** Remove only what this run created. An unexpected extra file keeps the folder,
 * and the result is then false. */
async function removeKey(folder: string) {
  for (const remove of [() => unlink(folder + "/" + KEY_NAME), () => rmdir(folder)])
    try { await remove(); } catch { /* Checked below. */ }
  return lstat(folder).then(() => false, (error) => error.code === "ENOENT");
}

/** What a killed run left. The folder is removed only if it is this user's, holds
 * nothing but the key and no signing process is left that could still need it. */
export async function clearLeftKey(parent: string = MEMORY): Promise<"none" | "removed" | "in-use" | "unknown"> {
  const folder = parent + "/" + NAME, found = await lstat(folder).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!found) return "none";
  const mine = (info: typeof found) => info.uid === process.getuid!() && !(info.mode & 0o077);
  if (!found.isDirectory() || !mine(found)) return "unknown";
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    let line = "";
    try { line = readFileSync(`/proc/${name}/cmdline`, "utf8"); }
    catch (error) { if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return "in-use"; }
    if (line.includes(folder + "/") || line.includes("/launch-key-custody.ts\0")) return "in-use";
  }
  for (const name of await readdir(folder)) {
    const key = await lstat(folder + "/" + name);
    if (name !== KEY_NAME || !key.isFile() || key.nlink !== 1 || !mine(key)) return "unknown";
  }
  return await removeKey(folder) ? "removed" : "unknown";
}

/** For this process and all that it starts. A crash handler that takes dumps
 * through a pipe ignores the limit, so the filter leaves it no memory either. */
export const noCoreDumps = () => step(codes.dumps, async () => {
  execFileSync("/usr/bin/prlimit", ["--pid", String(process.pid), "--core=0:0"], { env: {}, stdio: "ignore" });
  await writeFile("/proc/self/coredump_filter", "0");
  insist(/^Max core file size +0 +0 /m.test(readFileSync("/proc/self/limits", "utf8")) &&
    Number.parseInt(readFileSync("/proc/self/coredump_filter", "utf8"), 16) === 0, codes.dumps);
});

async function runCustody(argv: readonly string[], env: NodeJS.ProcessEnv, lab: Lab | undefined) {
  insist(lab?.open !== openInfisicalCli, codes.environment);
  const open = lab?.open ?? openInfisicalCli, parent = lab?.parent ?? MEMORY, folder = parent + "/" + NAME;
  const run = await reviewed(argv, env, folder);
  const stop = new AbortController();
  // These stay installed until the process ends, so a second signal cannot
  // interrupt the cleanup. SIGTSTP would otherwise leave the key in place while
  // the command continues.
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGTSTP", "SIGALRM", "SIGUSR2",
    "uncaughtException", "unhandledRejection"])
    (process as NodeJS.EventEmitter).on(event, () => stop.abort());
  const interrupted = new Promise<never>((_, reject) => stop.signal.addEventListener("abort",
    () => reject(new CommunityError(codes.interrupted, 409)), { once: true }));
  interrupted.catch(() => {});

  await checkParent(parent, lab === undefined || lab.parent === null);
  await noCoreDumps();
  try { await mkdir(folder, { mode: 0o700 }); }
  catch (error) {
    throw new CommunityError((error as NodeJS.ErrnoException).code === "EEXIST" ? codes.previous : codes.memory, 409);
  }

  // From here the folder belongs to this run and every path below removes it.
  let error: string | null = null, digest: string | null = null, stockCode: string | null = null;
  /** The stock command's processes only. The login helper's child is not covered. */
  let commandProcesses: "none" | "stopped" | "unconfirmed" = "none";
  try {
    await step(codes.memory, () => privateDirectory(folder));
    const value = await Promise.race([interrupted, late(lab?.limits?.keyMs ?? KEY_MS),
      step(codes.key, async () => (await open(run.siteUrl, run.loginEnv))(run.at))]);
    const der = decodeKey(value, run.trust);
    try { await step(codes.memory, () => writeFile(folder + "/" + KEY_NAME, der, { mode: 0o600, flag: "wx" })); }
    finally { der.fill(0); }
    // No signal can arrive between this line and the start of the command.
    insist(!stop.signal.aborted, codes.interrupted, 409);
    commandProcesses = "unconfirmed";
    const result = await runStock(run.argv, run.childEnv, interrupted,
      lab?.limits?.commandMs ?? run.stock.limitMs, lab?.limits?.closeMs ?? CLOSE_MS);
    if (result.stopped) commandProcesses = "stopped";
    // Kept on every path. A digest means that the command reported a signature,
    // whatever happened next.
    digest = field(result.stdout, run.stock.digest, /^0x[0-9a-f]{64}$/);
    if (result.early !== null) throw new CommunityError(result.early, 409);
    if (result.code !== 0) stockCode = field(result.stderr, "error", /^[a-z0-9_]{1,80}$/);
    insist(result.code === 0, codes.failed, 409);
    insist(digest, codes.unclear, 409);
  } catch (caught) {
    error = caught instanceof CommunityError ? caught.code : codes.unclear;
  }
  const keyRemoved = await removeKey(folder);
  if (!keyRemoved || commandProcesses === "unconfirmed") error = codes.cleanup;

  const about = { command: run.command, role: run.stock.role, digest };
  return error === null ? { ok: true, ...about, keyRemoved, commandProcesses }
    : { ok: false, error, ...about, stockCode, keyRemoved, commandProcesses };
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, lab?: Lab) {
  process.umask(0o077);
  const known: readonly string[] = [...Object.values(codes), "launch_arguments_invalid"];
  const receipt = await runCustody(argv, env, lab).catch((error: unknown) => ({
    error: error instanceof CommunityError && known.includes(error.code) ? error.code : codes.input }));
  const ok = "ok" in receipt && receipt.ok;
  // An interrupted login may still be pending, so end the process explicitly.
  (ok ? process.stdout : process.stderr).write(JSON.stringify(receipt) + "\n", () => process.exit(ok ? 0 : 1));
}

// The real command always uses the stock reader, the live place and the limits above.
if (import.meta.main) await main(process.argv.slice(2), process.env);
