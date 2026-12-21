// Adapted from test/fixtures/managed-package-dependencies.ts. Pin the actual
// Wizard Alchemy dependency closure in the reviewed package and recheck it before use.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { insist, object } from "../packages/community/common.ts";
import type { ManagedPackageDependencyInput } from "./managed-package.ts";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const realpath = realpathSync.native;
const roots = ["alchemy", "@alchemy.run/cloudflare", "@effect/platform-node", "effect"];

function resolveFolder(directory: string, name: string, from: string) {
  insist(/^(@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(name), "owned_dependency_name_invalid");
  for (let base = from; ; base = dirname(base)) {
    const candidate = join(base, "node_modules", name);
    for (const extension of [".js", ".json", ".node"]) {
      insist(!lstatSync(candidate + extension, { throwIfNoEntry: false }), "owned_dependency_unregistered_shadow");
    }
    const info = lstatSync(candidate, { throwIfNoEntry: false });
    if (info) {
      insist((info.isDirectory() || info.isSymbolicLink()) && lstatSync(join(candidate, "package.json"),
        { throwIfNoEntry: false })?.isFile(), "owned_dependency_unregistered_shadow");
      return realpath(candidate);
    }
    if (base === directory || dirname(base) === base) return undefined;
  }
}

// This is a dedicated installer process. Read one file at a time instead of
// issuing tens of thousands of concurrent opens and retaining their buffers.
function inventory(folders: Set<string>, fixed: string[]) {
  const files = new Set(fixed);
  function walk(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (["node_modules", ".bin", ".cache"].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        insist(entry.isFile() && !entry.isSymbolicLink(), "owned_dependency_nonregular");
        files.add(path);
      }
    }
  }
  for (const path of folders) walk(path);
  return [...files].sort();
}

export async function ownedManagedPackageDependencies(directory = resolve("apps/community-wizard")): Promise<ManagedPackageDependencyInput> {
  insist(directory === resolve("apps/community-wizard"), "owned_dependency_directory_required");
  const modules = realpath(join(directory, "node_modules"));
  const manifest = join(directory, "package.json"), lock = join(directory, "package-lock.json"), installed = join(modules, ".package-lock.json");
  const fixed = [manifest, lock, installed];
  const inputs = new Map<string, string>();
  function parse(path: string) {
    const bytes = readFileSync(path);
    inputs.set(path, digest(bytes));
    return object(JSON.parse(bytes.toString()));
  }
  const declared = object(parse(manifest).dependencies);
  const records = object(parse(lock).packages), npmRecords = object(parse(installed).packages);
  const folders = new Set<string>(), edges: Array<{ from: string; name: string; resolved: string }> = [];
  const lookups: Array<{ from: string; name: string; folder?: string }> = [];

  function visit(name: string, from: string, optional = false): void {
    const folder = resolveFolder(directory, name, from);
    lookups.push({ from, name, folder });
    if (!folder && optional) return;
    insist(folder && folder.startsWith(modules + sep), "owned_dependency_missing");
    edges.push({ from: relative(directory, from), name, resolved: relative(directory, folder) });
    if (folders.has(folder)) return;
    folders.add(folder);
    const key = relative(directory, folder).split(sep).join("/");
    const expected = object(records[key]), current = object(npmRecords[key]), info = parse(join(folder, "package.json"));
    insist(info.name === name && info.version === expected.version && current.version === expected.version &&
      current.integrity === expected.integrity && current.resolved === expected.resolved && typeof expected.integrity === "string",
      "owned_dependency_lock_mismatch");
    const deps = object(info.dependencies ?? {}), optionalDeps = object(info.optionalDependencies ?? {});
    for (const dep of Object.keys(deps)) visit(dep, folder, Object.hasOwn(optionalDeps, dep));
    for (const dep of Object.keys(optionalDeps)) if (!Object.hasOwn(deps, dep)) visit(dep, folder, true);
    const peers = object(info.peerDependencies ?? {}), meta = object(info.peerDependenciesMeta ?? {});
    for (const dep of Object.keys(peers)) visit(dep, folder, object(meta[dep] ?? {}).optional === true);
  }
  for (const name of roots) {
    insist(typeof declared[name] === "string", "owned_dependency_root_missing");
    visit(name, directory);
  }
  const paths = inventory(folders, fixed);
  const files = paths.map(path => {
    const sha256 = digest(readFileSync(path));
    insist(!inputs.has(path) || inputs.get(path) === sha256, "owned_dependency_input_changed");
    return { path: relative(directory, path), sha256 };
  });
  edges.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const treeSha256 = digest(Buffer.from(JSON.stringify({ edges, files })));
  const provenance = Object.freeze({ kind: "owned-committed-lock", modules, manifestSha256: inputs.get(manifest)!,
    lockSha256: inputs.get(lock)!, installedLockSha256: inputs.get(installed)!, treeSha256 });

  // Reuse the parsed graph only while the same resolution (including missing
  // optional peers), file set and every byte still match the original selection.
  return Object.freeze({ modules, provenance, async verify() {
    try {
      const changed = "owned_dependency_input_changed";
      insist(realpath(join(directory, "node_modules")) === modules, changed);
      for (const { from, name, folder } of lookups) insist(resolveFolder(directory, name, from) === folder, changed);
      const current = inventory(folders, fixed);
      insist(current.length === paths.length, changed);
      current.forEach((path, i) => {
        insist(path === paths[i] && digest(readFileSync(path)) === files[i]!.sha256, changed);
      });
    } catch { insist(false, "owned_dependency_input_changed"); }
  } });
}
