import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { installationEntryPoints, isShippedSource } from "../harness/linux-full-target/build-local-installation.ts";
import { contractArtifacts, inlineModules, installLocked, operatorCommands, operatorToolFiles, verifiedNode, workerEntries }
  from "../harness/linux-full-target/operator-tools.ts";

const root = join(import.meta.dirname, "..");
async function walk(folder: string): Promise<string[]> {
  const rows = await readdir(join(root, folder), { withFileTypes: true });
  return (await Promise.all(rows.map(row => {
    const path = folder ? `${folder}/${row.name}` : row.name;
    return ["node_modules", ".git", "out"].includes(row.name) ? [] : row.isDirectory() ? walk(path) : [path];
  }))).flat();
}

test("the operator tools hold every guide command, its imports and the files it reads by path", async t => {
  const analysis = await mkdtemp(join(tmpdir(), "operator-tools-")), tracked = await walk("");
  t.after(() => rm(analysis, { recursive: true, force: true }));
  // Only the selection is tested here, so the checkout's own packages will do.
  const folder = async (path: string) => dirname(await realpath(join(root, path, "node_modules")));
  const packages = { modules: await folder(""), wizard: await folder("apps/community-wizard"), node: "/pinned/node" };
  const rows = await operatorToolFiles(root, tracked, "/contracts", analysis, packages);
  const files = new Map(rows.map(row => [row.output, row.source]));
  assert.equal(files.size, rows.length);
  for (const path of [...operatorCommands, ...workerEntries, ...inlineModules, "harness/managed-worker-prebundle.ts",
    "harness/launch-evidence-capture.ts", "harness/launch-journal-values.ts", "harness/enrollment-bootstrap-review.ts",
    "docs/self-hosting/shared-contracts-6343.v1.json",
    "harness/managed-install-dependencies.ts", "apps/managed-moderation/alchemy.run.ts", "apps/managed-moderation/encrypted-state.ts",
    "apps/managed-moderation/package-lock.json", "apps/community-wizard/package-lock.json", "package-lock.json",
    "contracts/LearningResultsV5.sol", "contracts/dance/DanceVerdictsV2.sol", "packages/community/schema/hosted-enrollment.sql",
    "docs/self-hosting/launch-contracts.md"]) assert.equal(files.get(path), join(root, path), path);
  for (const path of contractArtifacts) assert.equal(files.get("out/" + path), "/contracts/" + path);
  for (const path of ["node_modules/viem/package.json", "node_modules/esbuild/package.json", "apps/community-wizard/node_modules/@infisical/sdk/package.json",
    "apps/community-wizard/node_modules/.package-lock.json", "apps/community-wizard/node_modules/alchemy/package.json"])
    assert(files.has(path), path);
  // esbuild runs on the operator machine, and the copy keeps this mode.
  assert((await stat(files.get("node_modules/@esbuild/linux-x64/bin/esbuild")!)).mode & 0o111);
  assert.equal(files.get("bin/node"), "/pinned/node");
  // The operator of a signing site runs this one from a source checkout.
  assert(!files.has("harness/operator-signing-helper-cli.ts"));
  assert(!rows.some(row => /^(test|\.git)\//.test(row.output)));
  // An import of a command, and one that only a Worker reaches.
  for (const missing of ["harness/launch-cli.ts", "services/hosted-community-worker.ts"])
    await assert.rejects(operatorToolFiles(root, tracked.filter(path => path !== missing), "/contracts", analysis, packages),
      { code: "operator_tools_untracked_input" });
});

test("the server release does not select the operator commands", () => {
  const entries = installationEntryPoints("web2-first-song/1").map(row => row.source);
  assert(operatorCommands.every(path => !entries.includes(path) && !isShippedSource(path)));
});

test("only the pinned Node binary is accepted, and no other program is started", async t => {
  const base = await mkdtemp(join(tmpdir(), "operator-node-")), mark = join(base, "ran");
  t.after(() => rm(base, { recursive: true, force: true }));
  const other = join(base, "node"), link = join(base, "link");
  await writeFile(other, `#!/bin/sh\ntouch ${mark}\necho v24.18.1\n`);
  await assert.rejects(verifiedNode(other), { code: "operator_tools_node_file_required" });
  await chmod(other, 0o755);
  await assert.rejects(verifiedNode(other), { code: "operator_tools_node_digest_mismatch" });
  await assert.rejects(lstat(mark), { code: "ENOENT" });
  await symlink(other, link);
  for (const path of [link, base, join(base, "absent")])
    await assert.rejects(verifiedNode(path), { code: "operator_tools_node_file_required" });
  await assert.rejects(verifiedNode("bin/node"), { code: "operator_tools_absolute_path_required" });
});

test("the packages come from a new folder and the committed locks, never from the checkout's node_modules", async t => {
  const base = await mkdtemp(join(tmpdir(), "operator-install-")), source = join(base, "checkout");
  t.after(() => rm(base, { recursive: true, force: true }));
  const save = async (path: string, value: unknown) => {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  const row = { version: "1.0.0", resolved: "https://registry.npmjs.org/a.tgz", integrity: "sha512-a" };
  const tracked = ["package.json", "package-lock.json", "apps/community-wizard/package.json", "apps/community-wizard/package-lock.json",
    "apps/web/vendor/local.tgz", "apps/web/vendor/PROVENANCE.json"];
  for (const path of tracked) await save(path, path.endsWith("lock.json") ? { packages: { "": {}, "node_modules/a": row } } : "{}");
  await save("node_modules/a/index.js", "changed by a developer");
  await save("apps/community-wizard/node_modules/a/index.js", "changed by a developer");
  // Stands in for npm: records how it was started and installs one package.
  const npm = join(base, "npm.mjs"), log = join(base, "npm.jsonl"), installed = join(base, "installed.json");
  await writeFile(npm, `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env, dirty: existsSync("node_modules") }) + "\\n");
if (!existsSync(${JSON.stringify(installed)})) { console.error("npm error"); process.exit(1); }
mkdirSync("node_modules/a", { recursive: true });
writeFileSync("node_modules/a/index.js", "from the lock");
writeFileSync("node_modules/.package-lock.json", readFileSync(${JSON.stringify(installed)}));
`);
  const install = (name: string, more: object = {}) => installLocked({ root: source, tracked, target: join(base, name), node: process.execPath, npm, ...more });
  const record = (change: object) => writeFile(installed, JSON.stringify({ packages: { "node_modules/a": { ...row, ...change } } }));

  await assert.rejects(install("miss"), { code: "operator_tools_locked_install_failed" });
  await record({});
  await rm(log);
  const { modules, wizard } = await install("clean");
  assert.deepEqual([modules, wizard], [join(base, "clean/source"), join(base, "clean/source/apps/community-wizard")]);
  const starts = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(starts.map(start => start.cwd), [modules, wizard]);
  for (const start of starts) {
    assert.deepEqual(start.args, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
    assert.equal(start.dirty, false);
    assert.equal(start.env.HOME, join(base, "clean/home"));
    assert.equal(start.env.npm_config_cache, join(base, "clean/home/cache"));
    assert.deepEqual(Object.keys(start.env).sort(), ["HOME", "PATH", "npm_config_cache", "npm_config_globalconfig", "npm_config_update_notifier", "npm_config_userconfig"]);
  }
  for (const folder of [modules, wizard]) assert.equal(await readFile(join(folder, "node_modules/a/index.js"), "utf8"), "from the lock");
  assert.deepEqual(await readdir(join(modules, "apps/web/vendor")), ["local.tgz"]);

  // A folder that exists is refused, whatever it holds.
  await assert.rejects(install("clean"), { code: "operator_tools_install_folder_exists" });
  for (const change of [{ version: "1.0.1" }, { integrity: "sha512-b" }, { resolved: "https://elsewhere.example/a.tgz" }]) {
    await record(change);
    await assert.rejects(install(JSON.stringify(change).replace(/\W/g, "")), { code: "operator_tools_install_differs_from_lock" });
  }
  await assert.rejects(install("untracked", { tracked: tracked.slice(1) }), { code: "operator_tools_untracked_input" });
  await assert.rejects(install("relative", { npm: "npm-cli.js" }), { code: "operator_tools_absolute_path_required" });
});
