// Run from the reviewed checkout. The operator login opens only the reader.
// POSIX exec replaces this process, preserving the command's streams and status.
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InfisicalTarget } from "../packages/community/infisical-target.ts";
import type { openInfisicalCli } from "./launch-deploy.ts";

const readerDirectory = new URL("./", import.meta.url);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
// The host setup makes this name from the hostname, with "-" for each dot, so it
// need not start with "pirate-" and may hold "--". It is at most 47 characters.
// A name that ends in "-publish" is a publishing prefix, not an installation.
const installation = /^(?=[a-z0-9-]{1,47}(?![\s\S]))[a-z0-9]+(?:-+[a-z0-9]+)*(?![\s\S])/;
// The same form as in stock packages. The machine login is saved under it.
const publishingPrefix = /^pirate-[a-z0-9-]{1,48}(?![\s\S])/;
const writerSuffix = "-recognition";
const loginNames = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "INFISICAL_PROFILE"];
const machine = ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET"] as const;
const config = ["config", "commitment", "project"];
/** Read here and never forwarded: the project that holds the machine login. */
const loginProject = "--login-project";
/** Optional. The checked values are always forwarded, so the command that gets
 * the machine login cannot send it to another site. */
const siteOption = "--infisical-url", environmentOption = "--infisical-environment";
const direct = "managed-machine.ts";
const routes = {
  init: [direct, ["--action", "init"], config],
  attach: [direct, ["--action", "attach"], config],
  health: [direct, ["--action", "health"], config],
  recover: [direct, ["--action", "recover"], config],
  "rehearsal-seal": [direct, ["--action", "seal"], [...config, "signer"]],
  seal: ["launch-key-custody.ts", ["seal"],
    [...config, "role-plan", "role-plan-digest", "identities", "identities-sha256"]],
} as const;

/** The one recognition writer in the approved config names the prefix. */
function configPrefix(input: { custody?: { writers?: unknown } }): string | undefined {
  const writers = input.custody?.writers;
  if (!Array.isArray(writers) || writers.length !== 1) return;
  const writer: unknown = writers[0];
  if (typeof writer !== "string" || !writer.endsWith(writerSuffix)) return;
  const prefix = writer.slice(0, -writerSuffix.length);
  return publishingPrefix.test(prefix) ? prefix : undefined;
}

async function launchManagedLogin(argv: string[], env: NodeJS.ProcessEnv) {
  const [flag, install, route, ...values] = argv;
  if (flag !== "--installation" || !installation.test(install) || install.endsWith("-publish") ||
      !Object.hasOwn(routes, route)) return "managed_login_arguments_refused";
  // This route takes a signer file from the caller. Every other installation
  // seals through the custody command, which keeps the key in memory only.
  if (route === "rehearsal-seal" && install !== "pirate-v1-126bd51b6c6e")
    return "managed_login_rehearsal_only";
  const [script, fixed, names] = routes[route as keyof typeof routes];
  // Validate the child option names without rewriting or forwarding an action.
  const remaining = new Set([loginProject, ...names.map(name => "--" + name)]);
  const clientPin = "--client-id-sha256";
  const toolsPin = "--tested-tools-list-sha256";
  const optional = new Set([siteOption, environmentOption, clientPin, toolsPin]);
  const parsed = new Map<string, string>();
  const forwarded: string[] = [];
  for (let i = 0; i < values.length; i += 2) {
    const key = values[i], value = values[i + 1];
    if (!(remaining.delete(key) || optional.delete(key)) || !value || value.startsWith("-"))
      return "managed_login_arguments_refused";
    parsed.set(key, value);
    if (key !== toolsPin && key !== clientPin && key !== loginProject && key !== siteOption && key !== environmentOption) forwarded.push(key, value);
  }
  if (remaining.size) return "managed_login_arguments_refused";
  const file = parsed.get("--config")!, commitment = parsed.get("--commitment")!;
  const projectId = parsed.get(loginProject)!;
  if (!isAbsolute(file) || !uuid.test(projectId)) return "managed_login_arguments_refused";
  // The machine login must not be kept in the project that it opens.
  const targetProject = parsed.get("--project")!;
  if (targetProject.toLowerCase() === projectId) return "managed_login_project_reused";
  if (!uuid.test(targetProject)) return "managed_login_arguments_refused";

  const profile = env.INFISICAL_PROFILE;
  if (machine.some(key => key in env) || Object.keys(env).some(key => !loginNames.includes(key)) ||
      !env.PATH || !env.HOME || !profile || profile.trim() !== profile ||
      profile.length > 512 || /[\x00-\x1f]/.test(profile)) return "managed_login_environment_refused";
  const login: Record<string, string> = {};
  for (const key of loginNames) if (env[key] !== undefined) login[key] = env[key];
  const reader = new URL("launch-deploy.ts", readerDirectory);
  let command = fileURLToPath(new URL("../harness/" + script, readerDirectory));
  let open: typeof openInfisicalCli;
  let target: InfisicalTarget;
  let prefix: string | undefined;
  try {
    // The package and the later health check both depend on the original
    // absolute dependency directory. The break checks the complete archive.
    // Recheck its pinned list and the fixed command here before opening login.
    if (parsed.has(toolsPin)) {
      const root = process.cwd(), path = "harness/" + script;
      if (!parsed.has(clientPin) || await realpath(root) !== root || process.execPath !== join(root, "bin/node"))
        return "managed_login_checkout_refused";
      const list = await readFile(join(root, "SHA256SUMS"));
      if (createHash("sha256").update(list).digest("hex") !== parsed.get(toolsPin))
        return "managed_login_checkout_refused";
      const entries = list.toString("utf8").split("\n");
      for (const name of [path, "bin/node"]) {
        const file = join(root, name);
        const digest = createHash("sha256").update(await readFile(file)).digest("hex");
        if (await realpath(file) !== file || !entries.includes(digest + "  " + name))
          return "managed_login_checkout_refused";
      }
      command = join(root, path);
    }
    if (!process.execve || await realpath(reader) !== fileURLToPath(reader) || await realpath(command) !== command)
      return "managed_login_checkout_refused";
    const { readPrivateJSON } = await import(new URL("../deploy/linux/installed-records.ts", readerDirectory).href);
    const { hashJson } = await import(new URL("../packages/community/common.ts", readerDirectory).href);
    const { infisicalTarget } = await import(new URL("../packages/community/infisical-target.ts", readerDirectory).href);
    try { target = infisicalTarget(parsed.get(siteOption), parsed.get(environmentOption)); }
    catch { return "managed_login_arguments_refused"; }
    const input = await readPrivateJSON(file).catch(() => undefined);
    if (!input) return "managed_login_config_refused";
    if (input.installationId !== install) return "managed_login_installation_mismatch";
    if (hashJson(input) !== commitment) return "managed_login_commitment_mismatch";
    // Read only after the commitment matches, so the caller cannot choose it.
    prefix = configPrefix(input);
    if (!prefix) return "managed_login_prefix_refused";
    open = (await import(reader.href)).openInfisicalCli;
  } catch { return "managed_login_checkout_refused"; }

  const { siteUrl, environment } = target;
  const args = [process.execPath, command, ...fixed, ...forwarded, siteOption, siteUrl, environmentOption, environment];
  const child: Record<string, string> = {};
  if (route === "seal") Object.assign(child, login);
  else {
    child.PATH = "/usr/bin:/bin";
    if (login.TMPDIR) child.TMPDIR = login.TMPDIR;
  }
  try {
    const read = await open(siteUrl, login);
    const secretPath = "/services/" + prefix + "/bootstrap";
    for (const secretName of machine) {
      const value = await read({ projectId, environment, secretPath, secretName });
      if (!value || value.length > 16384 || value.trim() !== value || /[\x00-\x1f]/.test(value)) return "managed_login_unavailable";
      if (secretName === "INFISICAL_CLIENT_ID" && parsed.has(clientPin) &&
        createHash("sha256").update(value).digest("hex") !== parsed.get(clientPin)) return "managed_login_identity_changed";
      child[secretName] = value;
    }
  } catch { return "managed_login_unavailable"; }
  try {
    process.execve(process.execPath, args, child);
  } catch { return "managed_login_exec_failed"; }
}

if (import.meta.main) {
  process.umask(0o077);
  const error = await launchManagedLogin(process.argv.slice(2), process.env).catch(() => "managed_login_refused");
  process.stderr.write(JSON.stringify({ error: error ?? "managed_login_exec_failed" }) + "\n");
  process.exitCode = 1;
}
