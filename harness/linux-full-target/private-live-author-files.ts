import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";

export const AUTHOR_SOURCE = "source/deploy/bee-writer/private-live-author.ts";
const READER_SOURCE = "source/deploy/bee-writer/private-live-service.ts";

/** The import graph as Node sees it. It has no "module" condition, and an import
 * that names only types still loads its file. */
export const authorGraph = (metafile: string, bundles: string) => [
  AUTHOR_SOURCE, READER_SOURCE, "--bundle", "--platform=node", "--format=esm", "--conditions=", "--main-fields=main", "--tree-shaking=false",
  '--tsconfig-raw={"compilerOptions":{"verbatimModuleSyntax":true}}', "--log-level=error", "--outdir=" + bundles, "--metafile=" + metafile];

/** Every release file that the author of private Live can load. Setup copies only
 * these for its own account, so a missing one stops the author. After an upgrade
 * the reader runs from the same copy. */
export async function authorFiles(release: string, graph: { inputs: Record<string, unknown> }, has: (path: string) => boolean) {
  const found = new Set(["toolchain/node", ...Object.keys(graph.inputs)]);
  for (const path of [...found].filter(path => path.startsWith("source/") && !path.includes("/node_modules/"))) {
    // A file that is read by its address, or started from it, is no import.
    const text = await readFile(join(release, path), "utf8");
    for (const [, address] of text.matchAll(/new URL\(\s*"(\.{1,2}\/[^"]+)",\s*import\.meta\.url/g)) {
      const file = posix.join(posix.dirname(path), address!);
      if (has(file)) found.add(file);
    }
  }
  // Node reads these to find a package and to tell the kind of a module.
  for (const path of [...found])
    for (let folder = posix.dirname(path); folder !== "."; folder = posix.dirname(folder))
      if (has(folder + "/package.json")) found.add(folder + "/package.json");
  assert(found.has(AUTHOR_SOURCE) && found.has(READER_SOURCE) && [...found].every(has), "private_live_author_files_missing");
  return [...found].sort();
}
