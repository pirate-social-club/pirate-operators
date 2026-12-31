import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { checkLaunchWorkers } from "../harness/launch-break-terminal.ts";
import { packageInputs } from "../harness/workers-update.ts";
import { hashText } from "../packages/community/common.ts";
import {
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
} from "./fixtures/alchemy-d1-migrations.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { lockedPackageDependencyInput } from "./fixtures/managed-package-dependencies.ts";

const pin = (data: string) => createHash("sha256").update(data).digest("hex");
const write = (path: string, data: unknown) =>
  writeFile(path, JSON.stringify(data) + "\n", { mode: 0o600 });

test("managed dependencies verify under a small fd limit, preserving lock, resolution and content checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-closure-"));
  try {
    const wizard = join(dir, "apps/community-wizard");
    const modules = join(wizard, "node_modules");
    const roots = ["alchemy", "@alchemy.run/cloudflare", "@effect/platform-node", "effect"];
    const packages: Record<string, object> = {};
    for (const name of roots) {
      const target = join(modules, name);
      await mkdir(target, { recursive: true });
      await write(join(target, "package.json"), { name, version: "1.0.0",
        optionalDependencies: name === "alchemy" ? { optional: "*" } : {} });
      packages["node_modules/" + name] = { version: "1.0.0", integrity: "sha512-fixture" };
    }
    await write(join(wizard, "package.json"), { dependencies: Object.fromEntries(roots.map(k => [k, "*"])) });
    await write(join(wizard, "package-lock.json"), { packages });
    await write(join(modules, ".package-lock.json"), { packages });
    for (let n = 0; n < 150; n++) await writeFile(join(modules, "effect", n + ".js"), "original");
    const reference = await lockedPackageDependencyInput(wizard, roots);
    const entry = pathToFileURL(resolve("harness/managed-install-dependencies.ts")).href;
    const child = spawnSync("bash", ["-c", 'ulimit -n 64 && exec "$@"', "test",
      process.execPath, "--input-type=module"], { cwd: dir, encoding: "utf8", input: `
      import assert from "node:assert/strict";
      import { rename, rm, symlink, writeFile } from "node:fs/promises";
      import { ownedManagedPackageDependencies } from ${JSON.stringify(entry)};
      const selected = await ownedManagedPackageDependencies();
      await selected.verify();
      const file = selected.modules + "/effect/0.js";
      const shadow = selected.modules + "/optional.js";
      await writeFile(file, "replaced");
      await assert.rejects(selected.verify(), /owned_dependency_input_changed/);
      await writeFile(file, "original");
      await writeFile(shadow, "shadow");
      await assert.rejects(selected.verify(), /owned_dependency_input_changed/);
      await rm(shadow);
      await rename(file, file + ".moved");
      await symlink(file + ".moved", file);
      await assert.rejects(selected.verify(), /owned_dependency_input_changed/);
      await rm(file);
      await rename(file + ".moved", file);
      await selected.verify();
      await writeFile(selected.modules + "/.package-lock.json", "{}");
      await assert.rejects(selected.verify(), /owned_dependency_input_changed/);
      console.log(JSON.stringify(selected.provenance));
    ` });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), reference.provenance);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Failure modes of hashing several files at once: a file that no reader takes,
// a digest stored for another file, and a refusal lost in one of the readers.
// The file count is not a multiple of the reader count.
test("every selected dependency file is checked again, wherever it is in the list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-closure-each-"));
  try {
    const wizard = join(dir, "apps/community-wizard"), modules = join(wizard, "node_modules");
    const roots = ["alchemy", "@alchemy.run/cloudflare", "@effect/platform-node", "effect"];
    const packages: Record<string, object> = {};
    for (const name of roots) {
      await mkdir(join(modules, name), { recursive: true });
      await write(join(modules, name, "package.json"), { name, version: "1.0.0" });
      packages["node_modules/" + name] = { version: "1.0.0", integrity: "sha512-fixture" };
    }
    await write(join(wizard, "package.json"), { dependencies: Object.fromEntries(roots.map(k => [k, "*"])) });
    for (const path of [join(wizard, "package-lock.json"), join(modules, ".package-lock.json")]) await write(path, { packages });
    for (let n = 0; n < 12; n++) await writeFile(join(modules, "effect", n + ".js"), "file " + n);
    const entry = pathToFileURL(resolve("harness/managed-install-dependencies.ts")).href;
    const child = spawnSync(process.execPath, ["--input-type=module"], { cwd: dir, encoding: "utf8", input: `
      import assert from "node:assert/strict";
      import { readFile, readdir, rename, writeFile } from "node:fs/promises";
      import { ownedManagedPackageDependencies } from ${JSON.stringify(entry)};
      const { modules, provenance, verify } = await ownedManagedPackageDependencies();
      const lists = [modules + "/../package.json", modules + "/../package-lock.json"];
      const files = [...lists, ...(await readdir(modules, { recursive: true, withFileTypes: true }))
        .filter(f => f.isFile()).map(f => f.parentPath + "/" + f.name)];
      assert.equal(files.length, 19);
      for (const file of files) {
        const original = await readFile(file);
        await writeFile(file, original + " ");
        await assert.rejects(verify(), /owned_dependency_input_changed/, file);
        await writeFile(file, original);
      }
      await verify();
      // The same bytes under each other's names are still a change.
      const [a, b] = [modules + "/effect/3.js", modules + "/effect/4.js"];
      await rename(a, a + ".held");
      await rename(b, a);
      await rename(a + ".held", b);
      await assert.rejects(verify(), /owned_dependency_input_changed/);
      assert.notDeepEqual((await ownedManagedPackageDependencies()).provenance, provenance);
    ` });
    assert.equal(child.status, 0, child.stderr);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Failure modes of using an earlier reading: a changed file that kept its size
// and times, another folder's reading, and a reading that nothing ever uses.
test("a second command reads no unchanged dependency file again and still finds a changed one", async t => {
  if (!existsSync("/run/user/" + process.getuid!())) return t.skip("this login has no memory folder");
  const dir = await mkdtemp(join(tmpdir(), "managed-closure-once-"));
  try {
    const wizard = join(dir, "apps/community-wizard"), modules = join(wizard, "node_modules");
    const roots = ["alchemy", "@alchemy.run/cloudflare", "@effect/platform-node", "effect"];
    const packages: Record<string, object> = {};
    for (const name of roots) {
      await mkdir(join(modules, name), { recursive: true });
      await write(join(modules, name, "package.json"), { name, version: "1.0.0" });
      packages["node_modules/" + name] = { version: "1.0.0", integrity: "sha512-fixture" };
    }
    await write(join(wizard, "package.json"), { dependencies: Object.fromEntries(roots.map(k => [k, "*"])) });
    for (const path of [join(wizard, "package-lock.json"), join(modules, ".package-lock.json")]) await write(path, { packages });
    const large = join(modules, "effect/large.js"), size = 20_000_000;
    await writeFile(large, Buffer.alloc(size, "a"));
    const entry = pathToFileURL(resolve("harness/managed-install-dependencies.ts")).href;
    const command = () => {
      const child = spawnSync(process.execPath, ["--input-type=module"], { cwd: dir, encoding: "utf8", input: `
        import { readFileSync } from "node:fs";
        import { ownedManagedPackageDependencies } from ${JSON.stringify(entry)};
        const bytes = () => Number(/rchar: ([0-9]+)/.exec(readFileSync("/proc/self/io", "utf8"))[1]);
        const start = bytes(), { provenance } = await ownedManagedPackageDependencies();
        console.log(JSON.stringify({ read: bytes() - start, tree: provenance.treeSha256 }));
      ` });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout) as { read: number; tree: string };
    };
    await delay(2_100);
    const first = command(), second = command();
    assert(first.read >= size && second.read < size / 10, JSON.stringify([first, second]));
    assert.equal(second.tree, first.tree);
    const { atime, mtime } = await stat(large);
    await writeFile(large, Buffer.alloc(size, "b"));
    await utimes(large, atime, mtime);
    const changed = command();
    assert(changed.read >= size);
    assert.notEqual(changed.tree, first.tree);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a pinned release prebundle produces the same community package without a compiler subprocess and rejects stale bytes", {timeout: 150_000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-worker-build-"));
  const cli = (args: string[], restricted = false) => spawnSync(process.execPath, [
    ...(restricted ? ["--permission", "--allow-fs-read=*", "--allow-fs-write=*"] : []),
    "harness/managed-install-cli.ts", ...args,
  ], { encoding: "utf8" });
  try {
    const path = join(dir, "workers.json");
    const prepare = ["--action", "prebundle", "--workers", path];
    const built = cli(prepare);
    assert.equal(built.status, 0, built.stderr);
    const artifact = await readFile(path, "utf8");
    assert.equal(JSON.parse(built.stdout).sha256, pin(artifact));
    await checkLaunchWorkers({ path, sha256: pin(artifact) });
    for (const source of ["package-lock.json", "packages/community/common.ts"]) {
      const changed = JSON.parse(artifact), copy = join(dir, "changed.json");
      assert(Object.hasOwn(changed.sourceHashes, source));
      changed.sourceHashes[source] = hashText("stale");
      await write(copy, changed);
      await assert.rejects(checkLaunchWorkers({ path: copy, sha256: pin(await readFile(copy, "utf8")) }),
        /install_prebundle_source_changed/, source);
    }
    assert.notEqual(cli(prepare).status, 0);
    const config = join(dir, "input.json");
    const service = await managedServicesFixture();
    try {
      const inputs = { ...service.packageInputs(), prefix: "pirate-prebundle-test",
        planId: hashText("managed-worker-prebundle"),
        admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
        admissionWindowRotationMigrationName: LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
        recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME };
      const command = ["--action", "package", "--config", config];
      const fromBundle = (digest: string) => cli([...command, "--workers", path, "--workers-sha256", digest], true);
      await write(config, { directory: join(dir, "fresh"), inputs });
      const fresh = cli(command);
      assert.equal(fresh.status, 0, fresh.stderr);
      await write(config, { directory: join(dir, "offline"), inputs });
      const reused = fromBundle(pin(artifact));
      assert.equal(reused.status, 0, reused.stderr);
      assert.deepEqual(JSON.parse(reused.stdout), JSON.parse(fresh.stdout));
      for (const file of ["managed-web2-package.json", "worker/worker.mjs", "worker/recognition.mjs"]) {
        assert.deepEqual(await readFile(join(dir, "offline/deployment", file)),
          await readFile(join(dir, "fresh/deployment", file)));
      }
      // workers-update.ts has only the installed package. The values in it must give the same Workers again.
      const installed = JSON.parse(await readFile(join(dir, "fresh/deployment/managed-web2-package.json"), "utf8"));
      await write(config, { directory: join(dir, "again"), inputs: packageInputs(installed) });
      const again = fromBundle(pin(artifact));
      assert.equal(again.status, 0, again.stderr);
      assert.equal(JSON.parse(again.stdout).profileHash, JSON.parse(fresh.stdout).profileHash);
      await write(config, { directory: join(dir, "refused"), inputs });
      assert.match(fromBundle("0".repeat(64)).stderr, /install_prebundle_changed/);
      const stale = JSON.parse(artifact);
      stale.sourceHashes["services/managed-publishing-worker.ts"] = "0x" + "0".repeat(64);
      await write(path, stale);
      assert.match(fromBundle(pin(await readFile(path, "utf8"))).stderr, /install_prebundle_source_changed/);
      const wrong = JSON.parse(artifact);
      wrong.workers.publishing += "\n";
      await write(path, wrong);
      assert.match(fromBundle(pin(await readFile(path, "utf8"))).stderr, /reviewed_application_bundle_changed/);
    } finally { await service.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
