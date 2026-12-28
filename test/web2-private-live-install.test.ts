import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { AUTHOR_SOURCE, authorFiles, authorGraph } from "../harness/linux-full-target/private-live-author-files.ts";

const run = promisify(execFile), root = join(import.meta.dirname, "..");

test("setup installs private Live after a stop at any point and refuses anything changed", async () => {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "test/fixtures/web2-private-live-install.py"], { cwd: root, timeout: 100_000 });
  assert(JSON.parse(stdout).stops > 25, stdout);
});

test("the author loads from a copy that holds only its listed files", async t => {
  const folder = await mkdtemp(join(tmpdir(), "author-files-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const release = join(folder, "release"), copy = join(folder, "copy"), graph = join(folder, "graph.json");
  await mkdir(join(release, "toolchain"), { recursive: true });
  await symlink(root, join(release, "source"));
  await symlink(process.execPath, join(release, "toolchain/node"));
  // Stands in for the release tree, where nothing is a link.
  await run(join(root, "node_modules/@esbuild/linux-x64/bin/esbuild"),
    [...authorGraph(graph, join(folder, "bundle.mjs")), "--preserve-symlinks"], { cwd: release });
  const metafile = JSON.parse(await readFile(graph, "utf8")) as { inputs: Record<string, unknown> };
  const files = await authorFiles(release, metafile, path => existsSync(join(release, path)));
  assert(files.length > Object.keys(metafile.inputs).length && files.length < 3000, String(files.length));
  assert(files.includes(AUTHOR_SOURCE) && files.includes("source/packages/community-names/v4-registry-artifact.json") && files.includes("source/package.json"));
  assert(!files.some(path => path.startsWith("source/test/")));
  for (const path of files.filter(path => path !== "toolchain/node")) {
    await mkdir(dirname(join(copy, path)), { recursive: true });
    await copyFile(join(release, path), join(copy, path));
  }
  const load = () => run(process.execPath, ["-e", `await import(${JSON.stringify(join(copy, AUTHOR_SOURCE))})`], { cwd: folder, env: {} });
  await load();
  // The copy has to stand alone. Without a listed file the author does not start.
  await rm(join(copy, "source/packages/community-names/v4-registry-artifact.json"));
  await assert.rejects(load(), /v4-registry-artifact/);
  await assert.rejects(authorFiles(release, metafile, path => path !== AUTHOR_SOURCE), /private_live_author_files_missing/);
});
