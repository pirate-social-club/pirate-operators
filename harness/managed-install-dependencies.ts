// Adapted from test/fixtures/managed-package-dependencies.ts. Pin the actual
// Wizard Alchemy dependency closure in the reviewed package and recheck it before use.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readPrivateText } from "../deploy/linux/installed-records.ts";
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

// Listing stays serial. Only the reads in digests() run together, eight at a time.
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

// One setup starts about twenty commands, and each needs these digests. The
// first one leaves them in this user's memory folder, which only the user can
// open and which ends with the login. A file counts as unchanged only with the
// same device, inode, size, and change times. No program can set the last of
// these back. Without the folder, every file is read again.
type Reading = Record<string, [identity: string, sha256: string]>;
const readingFile = (modules: string) =>
  `/run/user/${process.getuid?.()}/pirate-dependencies-${digest(Buffer.from(modules)).slice(0, 32)}.json`;
/** A change this shortly before the reading could share its clock tick. */
const SETTLED_NS = 2_000_000_000n;

async function savedReading(file: string): Promise<Reading> {
  try { return object(JSON.parse(await readPrivateText(file, 16 * 1024 ** 2))) as Reading; }
  catch { return {}; }
}

async function saveReading(file: string, reading: Reading) {
  const temporary = `${file}.${process.pid}`;
  try {
    await writeFile(temporary, JSON.stringify(reading), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch { await rm(temporary, { force: true }).catch(() => {}); }
}

// Hash every file, in the order given. Eight reads run at once, the bound of
// the installed release check (deploy/linux/installed-release.ts), so open
// files and buffers stay few. Every read ends before this returns or refuses.
async function digests(paths: string[], modules: string) {
  const found = new Array<string>(paths.length), file = readingFile(modules);
  const saved = await savedReading(file), reading: Reading = {};
  let next = 0, added = false;
  const readers = await Promise.allSettled(Array.from({ length: Math.min(8, paths.length) }, async () => {
    for (let i = next++; i < paths.length; i = next++) {
      const path = paths[i]!, key = relative(modules, path), now = BigInt(Date.now()) * 1_000_000n;
      const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
      const identity = [dev, ino, size, mtimeNs, ctimeNs].join(":"), before = Object.hasOwn(saved, key) ? saved[key]! : undefined;
      const known = before?.[0] === identity && /^[0-9a-f]{64}$/.test(before[1]);
      found[i] = known ? before[1] : digest(await readFile(path));
      if (known || ctimeNs + SETTLED_NS < now) reading[key] = [identity, found[i]!];
      if (!known && reading[key]) added = true;
    }
  }));
  for (const reader of readers) if (reader.status === "rejected") throw reader.reason;
  if (added) await saveReading(file, reading);
  return found;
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
  const hashes = await digests(paths, modules);
  const files = paths.map((path, i) => {
    const sha256 = hashes[i]!;
    insist(!inputs.has(path) || inputs.get(path) === sha256, "owned_dependency_input_changed");
    return { path: relative(directory, path), sha256 };
  });
  edges.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const treeSha256 = digest(Buffer.from(JSON.stringify({ edges, files })));
  const provenance = Object.freeze({ kind: "owned-committed-lock", modules, manifestSha256: inputs.get(manifest)!,
    lockSha256: inputs.get(lock)!, installedLockSha256: inputs.get(installed)!, treeSha256 });

  // Reuse the parsed graph only while the same resolution (including missing
  // optional peers), file set and every file still match the original selection.
  return Object.freeze({ modules, provenance, async verify() {
    try {
      const changed = "owned_dependency_input_changed";
      insist(realpath(join(directory, "node_modules")) === modules, changed);
      for (const { from, name, folder } of lookups) insist(resolveFolder(directory, name, from) === folder, changed);
      const current = inventory(folders, fixed);
      insist(current.length === paths.length && current.every((path, i) => path === paths[i]), changed);
      const hashes = await digests(current, modules);
      insist(hashes.every((sha256, i) => sha256 === files[i]!.sha256), changed);
    } catch { insist(false, "owned_dependency_input_changed"); }
  } });
}
