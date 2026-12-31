import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { hash } from "../deploy/linux/backend-state.ts";
import { importedInputs } from "../harness/linux-full-target/build-local-installation.ts";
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
  "launch-setup": [1, '{"error":"setup_arguments_required"}'],
  "launch-break": [1, '{"error":"break_arguments_required"}'],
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
  "community-copy": [1, '{"error":"copy_arguments_invalid"}'],
  "community-return": [1, '{"error":"return_arguments_invalid","needed":["--copy","--private-key","--work","--server","--site"]}'],
  "workers-update": [1, '{"error":"workers_arguments_invalid","needed":["--install","--workers"]}'],
};

type Ended = { stdout: string; stderr: string; code: number };
async function compareStops(t: TestContext, start: (path: string) => Promise<Ended>) {
  const failed: string[] = [];
  for (const path of operatorCommands) {
    const { code, stdout, stderr } = await start(path), name = path.slice(8, -3);
    const first = (stderr + stdout).trim().split("\n")[0]!;
    const ok = code === stops[name]![0] && (stderr + stdout).trim() === stops[name]![1];
    t.diagnostic(JSON.stringify({ command: "node " + path, code, first, ok }));
    if (!ok) failed.push(`${path}: ${code} ${(stderr + stdout).slice(0, 2000)}`);
  }
  assert.deepEqual(failed, []);
}

/** Modules that a deployment command loads only after its checks, so starting it does not reach them.
 * Each has the exports that the command takes. `load`, `root` and `wizard` show how the command finds a package. */
const lazyModules: Record<string, Record<string, string[]>> = {
  "harness/enrollment-origin-ledger.ts": {
    "packages/community-setup/hosted-enrollment-client.ts": ["checkedHostedPreparation"],
  },
  "harness/launch-setup.ts": {
    "harness/enrollment-origin-ledger.ts": ["checkFirstPreparation"],
  },
  "harness/launch-managed-login.ts": {
    "deploy/linux/installed-records.ts": ["readPrivateJSON"],
    "packages/community/common.ts": ["hashJson"],
    "packages/community/infisical-target.ts": ["infisicalTarget"],
    "harness/launch-deploy.ts": ["openInfisicalCli"],
  },
  // The provider brings in the Alchemy, package and runner token files. They are named so that each is checked.
  "harness/enrollment-origin-cli.ts": {
    "harness/enrollment-origin-provider.ts": ["originProvider"],
    "harness/enrollment-site.ts": ["runSite"],
    "harness/enrollment-origin-alchemy.ts": ["changeRegistrar", "managedCustody"],
    "harness/enrollment-origin-package.ts": ["verifyStockPackage"],
    "harness/cloudflare-runner-token.ts": ["runnerCloudflareToken"],
  },
  "harness/managed-package.ts": { "services/managed-publishing-worker.ts": ["operatorSigningClosure"] },
  "harness/community-copy.ts": { "deploy/linux/community-return-names.ts": ["openedPageProblems"] },
  "harness/launch-break-rules.ts": { "harness/managed-package.ts": ["reviewedWorkerKind"] },
};
const lazyPackages: Record<string, Record<string, string[]>> = {
  "harness/enrollment-bootstrap-alchemy.ts": {
    "alchemy/lib/Alchemist/index.js": ["importStack", "plan", "apply", "layer"],
    "effect/dist/Effect.js": ["gen", "provide", "flatten", "promise", "scoped", "runPromise"],
    "alchemy/lib/State/index.js": ["State"],
    "alchemy/lib/Output.js": ["isResourceExpr", "isPropExpr"],
    "alchemy/lib/Util/Node.js": ["initialCwd"],
  },
  "harness/enrollment-origin-alchemy.ts": {
    "alchemy/lib/Alchemist/index.js": ["importStack", "plan", "apply", "layer"],
    "effect/dist/Effect.js": ["gen", "provide", "flatten", "forEach", "promise", "scoped", "runPromise"],
    "effect/dist/Redacted.js": ["value"],
    "alchemy/lib/State/index.js": ["State"],
    "alchemy/lib/Util/Node.js": ["initialCwd"],
  },
  "harness/managed-install-stack.ts": {
    "alchemy/lib/Alchemist/index.js": ["importStack", "plan", "apply", "layer", "State"],
    "effect/dist/Effect.js": ["gen", "provide", "flatten", "scoped", "runPromise"],
    "effect/dist/Logger.js": ["layer", "make"],
    "alchemy/lib/State/index.js": ["State"],
  },
};
/** `managed-package.ts` resolves these by package name instead. */
const resolvedPackages = ["@alchemy.run/cloudflare/D1/Database", "effect/Effect", "@effect/platform-node/NodeServices", "@alchemy.run/sql/Migrations"];

/** Runs in the unpacked folder with the packed Node. */
const deepCheck = `import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [lazyModules, lazyPackages, resolved] = JSON.parse(process.argv[2]);
const tools = process.cwd(), modules = await realpath("apps/community-wizard/node_modules"), failed = [];
let loaded = 0;
async function take(label, url, names) {
  try {
    const found = await import(url);
    for (const name of names) if (found[name] === undefined) throw new Error("no export " + name);
    loaded++;
    return found;
  } catch (error) { failed.push(label + ": " + error.message); }
}
for (const [base, table] of [[tools, lazyModules], [modules, lazyPackages]])
  for (const [command, rows] of Object.entries(table))
    for (const [path, names] of Object.entries(rows)) await take(command + " -> " + path, pathToFileURL(join(base, path)).href, names);

// The same steps as hostedEnrollmentPackage, up to the parsed migration.
const wizard = createRequire(join(modules, "../package.json"));
const cloud = createRequire(wizard.resolve(resolved[0]));
const byName = (from, name, names) => take("managed-package.ts -> " + name, pathToFileURL(from.resolve(name)).href, names);
const E = await byName(wizard, resolved[1], ["runPromise", "provide"]);
const N = await byName(wizard, resolved[2], ["layer"]);
const M = await byName(cloud, resolved[3], ["readMigrationRecords"]);
let migrations = [];
if (E && N && M) {
  const folder = await mkdtemp("/tmp/schema-");
  await writeFile(join(folder, "0001_hosted_enrollment.sql"), await readFile("packages/community/schema/hosted-enrollment.sql"));
  migrations = (await E.runPromise(M.readMigrationRecords(folder).pipe(E.provide(N.layer)))).map(row => row.name);
}

// Alchemy loads the stack from a deployment folder, whose node_modules is a link to the Wizard's.
const deployment = "/tmp/deployment", bare = new Set();
await mkdir(deployment);
await symlink(modules, join(deployment, "node_modules"));
for (const name of ["alchemy.run.ts", "encrypted-state.ts", "protected-data.ts"])
  for (const [, from] of (await readFile("apps/managed-moderation/" + name, "utf8")).matchAll(/from "([^".][^"]*)"/g))
    if (!from.startsWith("node:")) bare.add(from);
for (const [at, name] of [...bare].entries()) {
  const file = join(deployment, at + ".mjs");
  await writeFile(file, "export * from " + JSON.stringify(name) + ";");
  await take("managed stack -> " + name, pathToFileURL(file).href, []);
}

let artifacts = [];
try {
  const { loadActivationArtifacts } = await import(pathToFileURL(join(tools, "harness/megaeth/deploy-community-activation.ts")).href);
  artifacts = Object.entries(loadActivationArtifacts(tools)).filter(([, row]) => row.abi.length && /^0x[0-9a-f]{100,}$/i.test(row.creationBytecode)).map(([name]) => name);
} catch (error) { failed.push("loadActivationArtifacts: " + error.message); }
console.log(JSON.stringify({ failed, loaded, stack: bare.size, migrations, artifacts }));`;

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

// The archive is packed only for a release. This finds a changed answer before that, from the checkout.
test("every packaged command gives its stated answer from the checkout", { timeout: 300_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "operator-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // The same variables as in the packed run, where bubblewrap adds PWD.
  const env = { PATH: "/usr/bin:/bin", HOME: home, PWD: root };
  await compareStops(t, path => run(process.execPath, [path], { cwd: root, timeout: 60_000, env })
    .then(o => ({ ...o, code: 0 }), (e: Ended) => e));
});

test("the deep check names every module that a deployment command loads late", async () => {
  const found = async (path: string, pattern: RegExp) =>
    [...new Set([...(await readFile(join(root, path), "utf8")).matchAll(pattern)].map(row => row[1]!))].sort();
  for (const [path, rows] of Object.entries(lazyPackages))
    assert.deepEqual(await found(path, /(?:\bload\(|\bimport\(root \+ )"\/?([^"]+\/[^"]+)"/g), Object.keys(rows).sort(), path);
  assert.deepEqual(await found("harness/managed-package.ts", /\b(?:wizard|cloud)\.resolve\("([^"]+)"/g), [...resolvedPackages].sort());
  assert.deepEqual(await found("harness/launch-managed-login.ts", /new URL\("([^"]+\.ts)", readerDirectory/g),
    Object.keys(lazyModules["harness/launch-managed-login.ts"]!).map(path => path.startsWith("harness/") ? path.slice(8) : "../" + path).sort());
  assert.deepEqual(await found("harness/enrollment-origin-cli.ts", /await import\("\.\/([^"]+)"\)/g), ["enrollment-origin-provider.ts", "enrollment-site.ts"]);
  assert.deepEqual(await found("harness/managed-package.ts", /await import\("\.\.\/([^"]+)"\)/g), Object.keys(lazyModules["harness/managed-package.ts"]!));
  // A command file with a new late import of its own must be added above.
  const known = [...Object.keys(lazyModules), ...Object.keys(lazyPackages)].sort(), late: string[] = [];
  const graph = await importedInputs(root, operatorCommands.map(source => ({ source })), "export {};\n", join(tmpdir(), "operator-late"));
  for (const path of graph.files) if (/^harness\/[^/]+\.ts$/.test(path) &&
    /\bimport\((?!"node:)/.test((await readFile(join(root, path), "utf8")).replace(/: import\(/g, ""))) late.push(path);
  assert.deepEqual(late.sort(), known);
  for (const command of ["harness/enrollment-origin-ledger.ts", "harness/launch-setup.ts", "harness/community-copy.ts",
    "harness/launch-break-rules.ts"]) {
    const targets = (await found(command, /await import\("(\.\.?\/[^"]+)"\)/g)).map(path => join("harness", path)).sort();
    assert.deepEqual(targets, Object.keys(lazyModules[command]!).sort(), command);
    for (const target of targets) assert.ok(graph.files.includes(target), target);
  }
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

  await compareStops(t, path => inside("node", path));

  // Starting is not enough for the parts that load or read files later.
  const succeed = async (label: string, ...args: string[]) => {
    const done = await inside(...args);
    t.diagnostic(JSON.stringify({ check: label, code: done.code }));
    assert.equal(done.code, 0, label + "\n" + done.stderr);
    return done.stdout;
  };
  await succeed("inline script modules", "node", "--input-type=module", "-e",
    `for (const path of ${JSON.stringify(inlineModules)}) await import("/opt/operator-tools/" + path); await import("viem");`);
  // A command has its own file as the first argument, and some modules resolve it on loading.
  const deep = JSON.parse(await succeed("late deployment modules and activation artifacts", "node", "--input-type=module", "-e", deepCheck,
    "SHA256SUMS", JSON.stringify([lazyModules, lazyPackages, resolvedPackages])));
  t.diagnostic(JSON.stringify(deep));
  assert.deepEqual(deep.failed, []);
  const named = [lazyModules, lazyPackages].flatMap(table => Object.values(table)).flatMap(rows => Object.keys(rows)).length;
  assert(deep.stack > 0);
  // Three of the four packages resolved by name are imported. The first only locates the last.
  assert.equal(deep.loaded, named + 3 + deep.stack);
  assert.deepEqual(deep.migrations, ["0001_hosted_enrollment.sql"]);
  assert.deepEqual(deep.artifacts.sort(), ["capturePolicy", "danceVerdictsV2", "learningResultsV5"]);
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
