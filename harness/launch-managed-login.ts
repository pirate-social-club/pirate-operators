// Run from the reviewed checkout. The operator login opens only the reader.
// POSIX exec replaces this process, preserving the command's streams and status.
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { openInfisicalCli } from "./launch-deploy.ts";

const readerDirectory = new URL("./", import.meta.url);
const projectId = "59d553ea-3f63-42e1-8a52-ba00c64ae8ed";
const loginNames = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "INFISICAL_PROFILE"];
const machine = ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET"] as const;
const config = ["config", "commitment", "project"];
const direct = "managed-machine.ts";
const routes = {
  init: [direct, ["--action", "init"], config],
  attach: [direct, ["--action", "attach"], config],
  health: [direct, ["--action", "health"], config],
  "rehearsal-seal": [direct, ["--action", "seal"], [...config, "signer"]],
  seal: ["launch-key-custody.ts", ["seal"],
    [...config, "role-plan", "role-plan-digest", "identities", "identities-sha256"]],
} as const;

async function launchManagedLogin(argv: string[], env: NodeJS.ProcessEnv) {
  const [flag, install, route, ...values] = argv;
  if (flag !== "--installation" || !/^pirate-v1-[0-9a-f]{12}$/.test(install) ||
      !Object.hasOwn(routes, route)) return "managed_login_arguments_refused";
  if (route === "rehearsal-seal" && install !== "pirate-v1-126bd51b6c6e")
    return "managed_login_rehearsal_only";
  const [script, fixed, names] = routes[route as keyof typeof routes];
  // Validate the child option names without rewriting or forwarding an action.
  const remaining = new Set(names.map(name => "--" + name));
  const parsed = new Map<string, string>();
  for (let i = 0; i < values.length; i += 2) {
    const key = values[i], value = values[i + 1];
    if (!remaining.delete(key) || !value || value.startsWith("-")) return "managed_login_arguments_refused";
    parsed.set(key, value);
  }
  if (remaining.size) return "managed_login_arguments_refused";
  const file = parsed.get("--config")!, commitment = parsed.get("--commitment")!;
  if (!isAbsolute(file)) return "managed_login_arguments_refused";

  const profile = env.INFISICAL_PROFILE;
  if (machine.some(key => key in env) || Object.keys(env).some(key => !loginNames.includes(key)) ||
      !env.PATH || !env.HOME || !profile || profile.trim() !== profile ||
      profile.length > 512 || /[\x00-\x1f]/.test(profile)) return "managed_login_environment_refused";
  const login: Record<string, string> = {};
  for (const key of loginNames) if (env[key] !== undefined) login[key] = env[key];
  const reader = new URL("launch-deploy.ts", readerDirectory);
  const command = fileURLToPath(new URL("../harness/" + script, readerDirectory));
  const args = [process.execPath, command, ...fixed, ...values];
  let open: typeof openInfisicalCli;
  try {
    if (!process.execve || await realpath(reader) !== fileURLToPath(reader) || await realpath(command) !== command)
      return "managed_login_checkout_refused";
    const { readPrivateJSON } = await import(new URL("../deploy/linux/installed-records.ts", readerDirectory).href);
    const { hashJson } = await import(new URL("../packages/community/common.ts", readerDirectory).href);
    const input = await readPrivateJSON(file).catch(() => undefined);
    if (!input) return "managed_login_config_refused";
    if (input.installationId !== install) return "managed_login_installation_mismatch";
    if (hashJson(input) !== commitment) return "managed_login_commitment_mismatch";
    open = (await import(reader.href)).openInfisicalCli;
  } catch { return "managed_login_checkout_refused"; }

  const child: Record<string, string> = {};
  if (route === "seal") Object.assign(child, login);
  else {
    child.PATH = "/usr/bin:/bin";
    if (login.TMPDIR) child.TMPDIR = login.TMPDIR;
  }
  try {
    const read = await open("https://app.infisical.com", login);
    const secretPath = "/services/" + install + "-publish/bootstrap";
    for (const secretName of machine) {
      const value = await read({ projectId, environment: "staging", secretPath, secretName });
      if (!value || value.length > 16384 || value.trim() !== value || /[\x00-\x1f]/.test(value)) return "managed_login_unavailable";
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
