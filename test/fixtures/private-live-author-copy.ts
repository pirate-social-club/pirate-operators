import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { authorFiles, authorGraph } from "../../harness/linux-full-target/private-live-author-files.ts";

const run = promisify(execFile), root = join(import.meta.dirname, "../..");

/** The list of the release build, made from this checkout. */
export async function listedAuthorFiles(folder: string) {
  const release = join(folder, "release"), graph = join(folder, "graph.json");
  await mkdir(join(release, "toolchain"), { recursive: true });
  await symlink(root, join(release, "source"));
  await symlink(process.execPath, join(release, "toolchain/node"));
  // Stands in for the release tree, where nothing is a link.
  await run(join(root, "node_modules/@esbuild/linux-x64/bin/esbuild"),
    [...authorGraph(graph, join(folder, "bundle.mjs")), "--preserve-symlinks"], { cwd: release });
  const metafile = JSON.parse(await readFile(graph, "utf8")) as { inputs: Record<string, unknown> };
  return { release, metafile, files: await authorFiles(release, metafile, path => existsSync(join(release, path))) };
}

export async function copyAuthorFiles(release: string, copy: string, files: string[]) {
  for (const path of files) {
    await mkdir(dirname(join(copy, path)), { recursive: true });
    await copyFile(join(release, path), join(copy, path));
  }
}
