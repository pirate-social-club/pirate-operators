import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { hashJson } from "../packages/community/common.ts";

const install = "pirate-v1-123456789abc";
const rehearsal = "pirate-v1-126bd51b6c6e";
const project = "11111111-2222-3333-4444-555555555555";
const source = "22222222-3333-4444-5555-666666666666";
const site = ["--infisical-url", "https://app.infisical.com"], environment = ["--infisical-environment", "staging"];
const digest = "a".repeat(64);
const config = (name: string) => ({ installationId: name, purpose: "test" });
const options = (name: string) => ["--config", "/input/config", "--commitment", hashJson(config(name)), "--project", project];
const from = ["--login-project", source];
const inputs = [...options(install), ...from];
const pins = ["--role-plan", "/input/plan", "--role-plan-digest", "0x" + "b".repeat(64),
  "--identities", "/input/identities", "--identities-sha256", digest];
const login: NodeJS.ProcessEnv = {
  PATH: "/bin", HOME: "/home/fixture", TMPDIR: "/tmp", INFISICAL_PROFILE: "fixture",
  XDG_CONFIG_HOME: "/input/config-home", XDG_DATA_HOME: "/input/data",
  XDG_RUNTIME_DIR: "/input/run", DBUS_SESSION_BUS_ADDRESS: "fixture",
};
const keys = ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET"];

// Use the real private JSON and digest helpers. The only reader and executable
// targets under the disposable root are stand-ins with synthetic inputs.
function probe(args: string[], env: NodeJS.ProcessEnv = login, fault = "", scratch = false) {
  const dir = mkdtempSync(join(tmpdir(), "managed-login-"));
  try {
    const harness = join(dir, "harness"), reader = scratch ? join(dir, "bootstrap") : harness;
    const entry = join(scratch ? dir : harness, "launch-managed-login.ts");
    mkdirSync(harness);
    if (scratch) mkdirSync(reader);
    for (const folder of ["packages", "deploy"])
      symlinkSync(new URL("../" + folder, import.meta.url), join(dir, folder), "dir");
    const sourceText = readFileSync(new URL("../harness/launch-managed-login.ts", import.meta.url), "utf8");
    const line = 'const readerDirectory = new URL("./", import.meta.url);';
    assert.equal(sourceText.split(line).length, 2);
    writeFileSync(entry, scratch
      ? sourceText.replace(line, 'const readerDirectory = new URL("' + pathToFileURL(reader + "/").href + '");')
      : sourceText);
    const file = join(dir, "config.json");
    const input = config(fault === "installation" ? install : args[1]);
    writeFileSync(file, JSON.stringify(input, null, 2), { mode: 0o600 });
    if (fault === "public") chmodSync(file, 0o644);
    const argv = args.map(value => value === "/input/config" ? file : value);
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "events"), "");
    const common = `
      import { appendFileSync } from "node:fs";
      const mark = row => appendFileSync("events", JSON.stringify(row) + "\\n");
      const fault = ${JSON.stringify(fault)};
    `;
    writeFileSync(join(reader, "launch-deploy.ts"), common + `
      export async function openInfisicalCli(site, env) {
        mark({ site, env });
        if (fault === "open") throw Error("discarded fixture detail");
        return async at => {
          mark(at);
          if (fault === at.secretName) throw Error("dummy-login");
          if (fault === "oversize") return "x".repeat(16385);
          if (fault === "control") return "bad" + String.fromCharCode(10) + "value";
          return fault === "empty" ? "" : "dummy-" + at.secretName;
        };
      }
    `);
    for (const command of ["managed-machine.ts", "launch-key-custody.ts"]) {
      if (scratch && command === "launch-key-custody.ts") continue;
      writeFileSync(join(harness, command), common + `
        import { basename } from "node:path";
        const env = { ...process.env };
        for (const key of ${JSON.stringify(keys)}) {
          if (env[key] !== "dummy-" + key) process.exit(88);
          delete env[key];
        }
        mark({ command: basename(process.argv[1]), args: process.argv.slice(2), pid: process.pid, env });
        if (fault === "signal") process.kill(process.pid, "SIGTERM");
        process.stdout.write("child-output");
        process.stderr.write("child-error");
        process.exitCode = 17;
      `);
    }
    if (fault === "link") {
      const command = join(harness, "managed-machine.ts");
      rmSync(command);
      symlinkSync(join(reader, "launch-deploy.ts"), command);
    }
    const result = spawnSync(process.execPath, [entry, ...argv], { env, cwd: dir, encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    const events = readFileSync(join(dir, "events"), "utf8").split("\n").filter(Boolean).map(row => JSON.parse(row));
    return { ...result, events, argv };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function checkRoute(route: string, scratch: boolean, name = route === "rehearsal-seal" || scratch ? rehearsal : install,
  target: string[] = [], siteUrl = site[1]!, slug = environment[1]!) {
  const seal = route === "seal";
  const extra = seal ? pins : route === "rehearsal-seal" ? ["--signer", "/input/signer"] : [];
  const result = probe(["--installation", name, route, ...from, ...target, ...extra, ...options(name)], login, "", scratch);
  assert.equal(result.status, 17, result.stderr);
  assert.equal(result.stdout, "child-output");
  assert.equal(result.stderr, "child-error");
  assert.deepEqual(result.events, [
    { site: siteUrl, env: login },
    ...keys.map(secretName => ({ projectId: source, environment: slug,
      secretPath: "/services/" + name + "-publish/bootstrap", secretName })),
    { command: seal ? "launch-key-custody.ts" : "managed-machine.ts", pid: result.pid,
      args: [...(seal ? ["seal"] : ["--action", route === "rehearsal-seal" ? "seal" : route]), ...result.argv.slice(5 + target.length),
        site[0], siteUrl, environment[0], slug],
      env: seal ? login : { PATH: "/usr/bin:/bin", TMPDIR: login.TMPDIR } },
  ]);
}

for (const route of ["init", "attach", "health", "rehearsal-seal", "seal"]) {
  test(route + " reads the two fixed names once and preserves PID, arguments, streams and status",
    () => checkRoute(route, false));
}

test("another project, installation, site and environment are read and forwarded exactly once", () => {
  for (const route of ["health", "seal"])
    checkRoute(route, false, "pirate-example-community", ["--infisical-environment", "production", "--infisical-url", "https://eu.infisical.com"],
      "https://eu.infisical.com", "production");
  checkRoute("init", false, "pirate-x", ["--infisical-environment", "production"], site[1], "production");
});

function refused(args: string[], error: string, env: NodeJS.ProcessEnv = login, fault = "", count = 0, scratch = false) {
  const result = probe(args, env, fault, scratch);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, JSON.stringify({ error }) + "\n");
  assert.equal(result.events.length, count);
}

const start = ["--installation", install], init = [...start, "init"];
const direct = ["--installation", rehearsal, "rehearsal-seal", ...from, ...options(rehearsal), "--signer", "/input/signer"];
test("scratch parent uses the sibling reader and the stock tree without the launch wrapper", () => {
  for (const route of ["init", "rehearsal-seal"]) checkRoute(route, true);
  refused(["--installation", rehearsal, "seal", ...from, ...pins, ...options(rehearsal)],
    "managed_login_checkout_refused", login, "", 0, true);
  refused(direct, "managed_login_checkout_refused", login, "link", 0, true);
});

test("direct seal for any other installation refuses before login", () => {
  refused([...start, "rehearsal-seal", ...inputs, "--signer", "/input/signer"], "managed_login_rehearsal_only");
});

test("a different installation in the config refuses before login even with the correct commitment", () => {
  refused(["--installation", rehearsal, "rehearsal-seal", ...inputs, "--signer", "/input/signer"],
    "managed_login_installation_mismatch", login, "installation");
});

test("a changed commitment or a non-private config refuses before login", () => {
  refused([...init, ...from, ...options(rehearsal)], "managed_login_commitment_mismatch");
  refused([...init, ...inputs], "managed_login_config_refused", login, "public");
});

test("malformed names, paths, routes, missing or extra options refuse before login", () => {
  for (const args of [
    [], ...[install + "\n", install + "/", install.toUpperCase(), install + "-publish", install + "-", "pirate-", "pirate--x",
      "other-v1-123456789abc", "pirate-../x", "pirate-" + "a".repeat(41)].map(name => ["--installation", name, "init", ...inputs]),
    ["--name", install, "init", ...inputs], [...start, "recover", ...inputs], [...start, "constructor", ...inputs],
    [...start, "/program", ...inputs], [...init, ...inputs, "--signer", "/file"],
    [...init, "--config", "relative", ...inputs.slice(2)], [...init, "--config", "/replace", ...inputs],
    [...init, "--action", "seal", ...inputs.slice(2)], [...init, ...inputs.slice(0, -2), "--config", "/other"],
    [...init, "--config=/one", "--config=/two", ...inputs.slice(2)],
    [...init, "--config=/file", ...inputs.slice(2)],
    [...init, "--config=/file", ...inputs.slice(2), "--"],
    [...start, "seal", ...inputs], [...start, "seal", ...inputs, ...pins, "--signer", "/other"], direct.slice(0, -2),
  ]) refused(args, "managed_login_arguments_refused");
});

test("a missing or malformed login project, site or environment refuses before login", () => {
  const base = [...init, ...options(install)];
  for (const args of [
    base, ...["", "other", source + "\n", source.slice(0, -1), "../" + source, "ABCDEF00-3333-4444-5555-666666666666"]
      .map(value => [...base, "--login-project", value]),
    ...["bad", project + "\n", project.slice(0, -1)].map(value => [...base.slice(0, -1), value, ...from]),
    [...base, ...from, ...from], [...base, ...from, ...site, ...site], [...base, ...from, "--infisical-url"],
    ...["", "http://eu.infisical.com", "https://user:pass@eu.infisical.com", "https://eu.infisical.com/", "https://eu.infisical.com/api",
      "https://eu.infisical.com?x=1", "https://eu.infisical.com#x"].map(value => [...base, ...from, "--infisical-url", value]),
    ...["", "Production", "prod/other", "prod\n", "prod-"].map(value => [...base, ...from, "--infisical-environment", value]),
  ]) refused(args, "managed_login_arguments_refused");
});

test("the project that holds the login must differ from the project it opens", () => {
  const letters = "abcdef00-3333-4444-5555-666666666666";
  const base = [...init, ...options(install).slice(0, 4)];
  for (const [opened, holder] of [[project, project], [letters, letters], [letters.toUpperCase(), letters]] as const)
    for (const order of [["--project", opened, "--login-project", holder], ["--login-project", holder, "--project", opened]])
      refused([...base, ...order], "managed_login_project_reused");
  refused([...start, "seal", ...options(install), ...pins, "--login-project", project], "managed_login_project_reused");
  refused(["--installation", rehearsal, "rehearsal-seal", ...options(rehearsal), "--signer", "/input/signer",
    "--login-project", project], "managed_login_project_reused");
});

test("a well formed name of another installation refuses before login", () => {
  for (const name of [install + "0", install.slice(0, -1), "pirate-v1-123456789abg", "pirate-other"])
    refused(["--installation", name, "init", ...inputs], "managed_login_installation_mismatch", login, "installation");
});

test("an inherited machine login, even empty, or foreign environment refuses before login", () => {
  for (const key of [...keys, "NODE_OPTIONS", "INFISICAL_SITE_URL", "INFISICAL_PROFILE", "HOME", "PATH"])
    refused([...init, ...inputs], "managed_login_environment_refused", { ...login, [key]: "" });
  for (const profile of [" leading", "a\nb", "a".repeat(513)])
    refused([...init, ...inputs], "managed_login_environment_refused", { ...login, INFISICAL_PROFILE: profile });
});

test("one attempt, fixed errors and no dispatch on a failed read", () => {
  for (const [fault, count] of [["open", 1], ["empty", 2], ["oversize", 2], ["control", 2],
    [keys[0], 2], [keys[1], 3]] as const)
    refused([...init, ...inputs], "managed_login_unavailable", login, fault, count);
});

test("termination of the replacement is visible to the caller", () => {
  const result = probe([...init, ...inputs], login, "signal");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.events.length, 4);
});
