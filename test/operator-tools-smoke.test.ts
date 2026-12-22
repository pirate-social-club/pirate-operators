import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { hash } from "../deploy/linux/backend-state.ts";
import { inlineModules, operatorCommands, packOperatorTools, pinnedNode, workerEntries } from "../harness/linux-full-target/operator-tools.ts";

// The real pack downloads the locked packages and takes minutes and over 2 GB, so it runs only where all inputs are named:
// OPERATOR_TOOLS_NODE       the pinned Node 24.18.1 binary
// OPERATOR_TOOLS_NPM        npm-cli.js
// OPERATOR_TOOLS_CONTRACTS  the `out` folder of `forge build` for this source
// OPERATOR_TOOLS_ARCHIVE    optional. An archive packed earlier, tested instead of a new one.
const { OPERATOR_TOOLS_NODE: node, OPERATOR_TOOLS_NPM: npm, OPERATOR_TOOLS_CONTRACTS: contracts,
  OPERATOR_TOOLS_ARCHIVE: packed } = process.env;
const ready = packed || node && npm && contracts;
const run = promisify(execFile), root = join(import.meta.dirname, "..");

/** The first stop of each command when it is started without arguments. */
const stops: Record<string, [code: number, reason: string]> = {
  "launch-contracts": [1, "launch_contract_usage"],
  "megaeth/deploy-community-activation": [1, "activation_deploy_directory_and_posts_required"],
  "create-install-roles": [1, '{"error":"roles_environment_refused"}'],
  "launch-evidence-capture": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-journal-values": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-key-custody": [1, '{"error":"custody_command_unknown"}'],
  "launch-digest": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-terms": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-safe-block": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-registration-export": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-recognition-check": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-approval4": [1, '{"error":"launch_arguments_invalid"}'],
  "launch-deploy": [1, '{"error":"bootstrap_input_invalid"}'],
  "launch-managed-login": [1, '{"error":"managed_login_arguments_refused"}'],
  "managed-machine": [1, '{"error":"machine_existing_operation_required"}'],
  "managed-install-cli": [1, '{"error":"install_arguments_required"}'],
  "managed-registration-cli": [1, '{"ok":false,"error":"registration_command_required"}'],
  "managed-recognition-signer-cli": [1, '{"error":"recognition_sign_arguments_refused"}'],
  "recognition-recovery-cli": [1, '{"error":"recognition_recovery_arguments_required"}'],
  "enrollment-bootstrap": [2, '{"error":"bootstrap_arguments_invalid"}'],
  "enrollment-origin-cli": [2, '{"error":"origin_arguments_invalid"}'],
};

async function walk(folder: string): Promise<string[]> {
  const rows = await readdir(join(root, folder), { withFileTypes: true });
  return (await Promise.all(rows.map(row => {
    const path = folder ? `${folder}/${row.name}` : row.name;
    return ["node_modules", ".git", "out"].includes(row.name) ? [] : row.isDirectory() ? walk(path) : [path];
  }))).flat();
}

test("the smoke table names every packaged command", () => {
  assert.deepEqual(Object.keys(stops).map(name => `harness/${name}.ts`).sort(), [...operatorCommands].sort());
});

test("every packaged command starts from the unpacked archive with no checkout, network, HOME content or other Node",
  { skip: !ready && "the inputs of a real pack are not named", timeout: 3_600_000 }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "operator-smoke-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  let archive = packed;
  if (!archive) {
    const output = join(base, "pack");
    const result = await packOperatorTools({ root, head: "0".repeat(40), tree: "0".repeat(40), tracked: await walk(""),
      contracts: contracts!, output, node: node!, npm: npm! });
    assert.deepEqual([result.nodeVersion, result.nodeSha256], [pinnedNode.version, pinnedNode.sha256]);
    assert.deepEqual((await readdir(output)).sort(), ["operator-tools", "operator-tools.json", "operator-tools.tar.gz"]);
    archive = join(output, "operator-tools.tar.gz");
    t.diagnostic(JSON.stringify(result));
    await rm(join(output, "operator-tools"), { recursive: true });
  }
  const empty = join(base, "unpacked"), work = join(base, "work");
  await mkdir(empty);
  await mkdir(work, { mode: 0o700 });
  await run("/usr/bin/tar", ["-xzf", archive, "-C", empty]);
  const tools = join(empty, "operator-tools");
  await run("/usr/bin/sha256sum", ["-c", "--quiet", "--strict", "SHA256SUMS"], { cwd: tools });
  assert.equal(hash(await readFile(join(tools, "bin/node"))), pinnedNode.sha256);

  // Only the system folders, the unpacked archive and one work folder exist here.
  const inside = async (...args: string[]) => {
    const command = ["--unshare-net", "--unshare-pid", "--die-with-parent", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
      ...(existsSync("/usr/bin/git") ? ["--ro-bind", "/dev/null", "/usr/bin/git"] : []),
      "--dir", "/home/operator", "--ro-bind", tools, "/opt/operator-tools", "--bind", work, "/work", "--chdir", "/opt/operator-tools",
      "--clearenv", "--setenv", "PATH", "/opt/operator-tools/bin:/usr/bin:/bin", "--setenv", "HOME", "/home/operator", ...args];
    return run("/usr/bin/bwrap", command, { timeout: 300_000, maxBuffer: 64 * 1024 ** 2 }).then(o => ({ ...o, code: 0 }),
      (e: { stdout: string; stderr: string; code: number }) => e);
  };
  const seen = await inside("/bin/sh", "-c", "command -v node; node -v; ls -A /home/operator; ls -d /opt/operator-tools/.git /media /root 2>/dev/null; cat /proc/net/dev | grep -c :");
  assert.deepEqual(seen.stdout.trim().split("\n"), ["/opt/operator-tools/bin/node", pinnedNode.version, "1"], "only loopback, and no checkout");

  const failed: string[] = [];
  for (const path of operatorCommands) {
    const { code, stdout, stderr } = await inside("node", path), name = path.slice(8, -3);
    const first = (stderr + stdout).trim().split("\n")[0]!;
    const ok = code === stops[name]![0] && (stderr + stdout).trim() === stops[name]![1];
    t.diagnostic(JSON.stringify({ command: "node " + path, code, first, ok }));
    if (!ok) failed.push(`${path}: ${code} ${(stderr + stdout).slice(0, 2000)}`);
  }
  assert.deepEqual(failed, []);

  // Starting is not enough for the parts that load or read files later.
  const succeed = async (label: string, ...args: string[]) => {
    const done = await inside(...args);
    t.diagnostic(JSON.stringify({ check: label, code: done.code }));
    assert.equal(done.code, 0, label + "\n" + done.stderr);
    return done.stdout;
  };
  await succeed("inline script modules", "node", "--input-type=module", "-e",
    `for (const path of ${JSON.stringify(inlineModules)}) await import("/opt/operator-tools/" + path); await import("viem");`);
  const bundles = await succeed("three Workers bundle", "node", "--input-type=module", "-e", `import { build } from "esbuild";
for (const entry of ${JSON.stringify(workerEntries)}) {
  const made = await build({ entryPoints: [entry], bundle: true, write: false, platform: "browser", format: "esm", target: "es2024", external: ["node:*"], logLevel: "silent" });
  console.log(made.outputFiles[0].contents.length > 1000);
}`);
  assert.equal(bundles, "true\n".repeat(3));
  assert.equal(await succeed("deployment packages match the lock", "node", "--input-type=module", "-e",
    `import { ownedManagedPackageDependencies as read } from "/opt/operator-tools/harness/managed-install-dependencies.ts";
const install = await read(); await install.verify(); console.log(install.provenance.kind);`), "owned-committed-lock\n");
  await writeFile(join(work, "record.json"), "{}", { mode: 0o600 });
  assert.equal(JSON.parse(await succeed("launch-digest record", "node", "harness/launch-digest.ts", "record",
    "--file", "/work/record.json", "--sha256", hash(Buffer.from("{}")))).ok, true);
  await succeed("managed-install-cli prebundle", "node", "harness/managed-install-cli.ts", "--action", "prebundle", "--workers", "/work/workers.json");
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(work, "workers.json"), "utf8")).workers), ["publishing", "recognition"]);
});
