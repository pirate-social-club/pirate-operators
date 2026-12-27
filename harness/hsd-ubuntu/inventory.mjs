// Keep the script-free tree separate from compilation. Adapted from the
// inventory checks at 8a594b95eea40d264be7fa8672f8ef1736e3303c.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

const read = (path) => fs.readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));
const lines = (path) => read(path).trim().split("\n");
const sha256 = (path) => createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const modules = ["bcrypto", "bdb", "goosig", "unbound"];
const pkg = json("src/package.json");
const lock = json("src/package-lock.json");

assert.equal(process.version, "v24.18.1");
assert.equal(process.versions.modules, "137");
assert.equal(process.arch, "x64");
assert.equal(pkg.name, "hsd");
assert.equal(pkg.version, "8.0.0");
assert.equal(lock.name, pkg.name);
assert.equal(lock.version, pkg.version);
assert.ok([2, 3].includes(lock.lockfileVersion));
assert.equal(lock.packages[""].version, pkg.version);
for (const [path, dep] of Object.entries(lock.packages)) {
  if (!path) continue;
  assert.match(path, /^node_modules\//);
  assert.ok(!dep.link && !dep.inBundle);
  assert.match(dep.resolved, /^https:\/\/registry\.npmjs\.org\/[^?#\\]+\.tgz$/);
  assert.match(dep.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
}
for (const name of modules) assert.ok(lock.packages["node_modules/" + name]);
if (process.argv[2] === "inputs") process.exit(0);
assert.equal(process.argv[2], "pack");

const installed = json("src/node_modules/.package-lock.json").packages;
for (const name of modules) assert.ok(installed["node_modules/" + name]);
const dependencies = Object.keys(installed).sort().map((path) => {
  const { version, integrity } = lock.packages[path];
  assert.equal(installed[path].version, version);
  assert.equal(installed[path].integrity, integrity);
  assert.equal(json(join("src", path, "package.json")).version, version);
  return { path, version, integrity };
});

const files = [];
function include(source, path, mode = 0o644) {
  assert.ok(fs.lstatSync(source).isFile(), source);
  assert.equal(fs.realpathSync(source), join(process.cwd(), source));
  const dest = join("payload", path);
  fs.mkdirSync(dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dest, mode);
  files.push({ path, mode: mode.toString(8), size: fs.statSync(dest).size, sha256: sha256(dest) });
}

const root = "opt/hsd/src";
function includeTree(dir) {
  for (const name of fs.readdirSync(join("src", dir)).sort()) {
    if ([".bin", ".package-lock.json", "prebuilds"].includes(name)) continue;
    const path = join(dir, name);
    const source = join("src", path);
    if (fs.lstatSync(source).isDirectory()) {
      includeTree(path);
    } else {
      assert.doesNotMatch(path, /\.(node|so(\.\d+)*|a|o|dll|dylib)$/i);
      include(source, join(root, path));
    }
  }
}

include("node/bin/node", "opt/node/bin/node", 0o755);
include("node/LICENSE", "opt/node/LICENSE");
for (const path of ["bin/hsd", "LICENSE", "package.json", "package-lock.json"]) {
  include(join("src", path), join(root, path));
}
includeTree("lib");
includeTree("node_modules");
for (const name of modules) {
  const dir = join("node_modules", name, "build/Release");
  const build = join("disposable/compile", dir);
  const objects = fs.readdirSync(build).filter((file) => file.endsWith(".node"));
  assert.equal(objects.length, 1, name);
  const path = join(dir, objects[0]);
  include(join("disposable/compile", path), join(root, path));
}

const [commit, run, image] = lines("run-id");
const [revision, packageBlob, lockBlob] = lines("revision");
const inventory = {
  commit, run, image, platform: "ubuntu-24.04-x64", tools: lines("tools"),
  node: process.version, abi: process.versions.modules, npm: read("npm-version").trim(),
  signer: read("signer").trim(), sources: lines("sources"),
  hsd: pkg.version, revision, packageBlob, lockBlob, dependencies, modules, files,
};
fs.writeFileSync("bundle/inventory.json", JSON.stringify(inventory, null, 2) + "\n", { flag: "wx" });
