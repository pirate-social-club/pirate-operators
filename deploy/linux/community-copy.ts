/** Copies what only this server holds while the site runs: its databases, keys,
 * records and media. The bytes go straight into the encrypted stream. Only the
 * databases first need room on the disk, for one copy each. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import type { Writable } from "node:stream";
import { backup, DatabaseSync } from "node:sqlite";
import { DATABASES, FILES, leftOutReason, type CopyRoot } from "./community-copy-files.ts";
import { copyWriter } from "./community-copy-format.ts";
import { privateDirectory } from "./backend-state.ts";
import { readFilesystemSpace, UPGRADE_SPACE_RESERVE, type ReadFilesystemSpace } from "./web2-upgrade-space.ts";

const WORK = /^copy-work-(\d+)$/;
const OBJECTS = "data/objects", STEPS = "setup/steps.json";
/** Holds readable databases while a copy runs. Its name tells whose it is. */
export const copyWork = () => `copy-work-${process.pid}`;
const ROUNDS = 20;

export class CopyRefused extends Error {
  readonly detail: Record<string, unknown>;
  constructor(code: string, detail: Record<string, unknown> = {}) { super(code); this.detail = detail; }
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const size = (path: string) => lstat(path).then(row => row.size, error => { if (absent(error)) return 0; throw error; });

/** Removes readable databases that a killed copy left. The site calls it at each
 * start, also after a power cut. A copy can run at that time, so the folder of a
 * process that is still a copy stays. */
export async function clearCopyWork(state: string) {
  for (const name of await readdir(state)) {
    const pid = WORK.exec(name)?.[1];
    if (!pid) continue;
    const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (!command.includes("community-copy")) await rm(join(state, name), { recursive: true, force: true });
  }
}

/** Nobody stays signed in on a new server. Overwrites the rows in this snapshot. */
function dropSessions(db: DatabaseSync) {
  const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
  db.exec("PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON");
  for (const table of ["community_sessions", "login_challenges"]) if (has(table)) db.exec(`DELETE FROM ${table}`);
}

/** SQLite's own online backup, in one step and so under one read lock: writers of
 * a store in WAL mode go on, and none of their transactions is copied in part.
 * With smaller steps each write by the site would start the copy again. */
export async function snapshotDatabase(source: string, target: string) {
  const from = new DatabaseSync(source, { readOnly: true, timeout: 10_000 });
  try { await backup(from, target, { rate: 0x7fff_ffff }); } finally { from.close(); }
  const db = new DatabaseSync(target);
  try {
    assert((db.prepare("PRAGMA quick_check(1)").get() as { quick_check?: string }).quick_check === "ok", "copy_database_damaged");
    // One file, without a log beside it.
    db.exec("PRAGMA journal_mode=DELETE");
    dropSessions(db);
  } finally { db.close(); }
}

const REMOVED = "removed by the site meanwhile";

/** Opens first, so that a file which the site removes is still read to its end. */
async function opened<T>(path: string, use: (size: number, content: AsyncGenerator<Buffer>) => Promise<T>) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    assert(before.isFile(), "copy_source_changed");
    return await use(Number(before.size), (async function* () {
      const last = Number(before.size) - 1;
      if (last >= 0) for await (const part of file.createReadStream({ autoClose: false, start: 0, end: last, highWaterMark: 256 * 1024 })) yield part as Buffer;
      const after = await file.stat({ bigint: true });
      assert(after.size === before.size && after.mtimeNs === before.mtimeNs, "copy_source_changed");
    })());
  } finally { await file.close(); }
}

/** The files whose bytes the object store's index names, also unfinished uploads. */
function blobIds(index: string) {
  const db = new DatabaseSync(index, { readOnly: true });
  try {
    const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
    const ids = ["_mf_objects", "_mf_multipart_parts"].filter(has).flatMap(table =>
      db.prepare(`SELECT blob_id FROM ${table} WHERE blob_id IS NOT NULL`).all().map(row => String(row.blob_id)));
    assert(ids.every(id => /^[0-9a-f]{1,128}$/.test(id)), "copy_object_index_invalid");
    return ids;
  } finally { db.close(); }
}

export async function writeCommunityCopy(input: {
  site: string; publicKey: KeyObject; out: Writable;
  /** The installation's folders. community-copy-files.ts names what is taken. */
  state: string; keys: string; setup: string;
  /** Files at paths that only the signed policy names. */
  policy: { keys: string[]; tokens: string[] };
  /** The setup record that only root can read. */
  steps: Buffer;
  readSpace?: ReadFilesystemSpace;
}) {
  const { state, keys, setup } = input, work = join(state, copyWork());
  await privateDirectory(state);
  await privateDirectory(keys);
  await clearCopyWork(state);
  const wantedKeys = new Set(input.policy.keys), tokens = new Set(input.policy.tokens);
  const databases: { path: string; name: string }[] = [], files: { path: string; name: string }[] = [], blobFolders: string[] = [];
  const leftOut: { path: string; reason: string }[] = [];

  async function visit(root: CopyRoot, top: string, inside = "") {
    for (const entry of await readdir(join(top, inside), { withFileTypes: true })) {
      const below = inside + entry.name, path = join(top, below), name = `${root}/${below}`;
      const taken = (patterns: RegExp[]) => patterns.some(pattern => pattern.test(below));
      const isDatabase = (at: string) => root === "state" && DATABASES.some(pattern => pattern.test(at));
      const reason = tokens.has(path) ? "token" : leftOutReason(root, below);
      if (name === STEPS) continue; // The caller read it.
      if (reason) leftOut.push({ path: name, reason });
      else if (entry.isDirectory()) {
        // The index says which of these belong to an object. See below.
        if (entry.name === "blobs" && name.startsWith(`state/${OBJECTS}/`)) blobFolders.push(path);
        else await visit(root, top, below + "/");
      } else if (!entry.isFile()) leftOut.push({ path: name, reason: entry.isSymbolicLink() ? "link" : "socket or device" });
      else if (isDatabase(below)) databases.push({ path, name });
      else if (isDatabase(below.replace(/-(wal|shm|journal)$/, ""))) continue; // Part of the database beside it.
      else if (wantedKeys.delete(path) || taken(FILES[root])) files.push({ path, name });
      else leftOut.push({ path: name, reason: "unknown" });
    }
  }
  await visit("state", state);
  await visit("keys", keys);
  await visit("setup", setup);
  // Without it the copy would look whole and could not bring the community back.
  for (const path of wantedKeys) throw new CopyRefused("copy_key_outside_folders", { path });

  async function room(rows: typeof databases) {
    let needed = UPGRADE_SPACE_RESERVE;
    for (const { path } of rows) needed += await size(path) + await size(path + "-wal");
    const { free } = await (input.readSpace ?? readFilesystemSpace)(state);
    if (free < needed) throw new CopyRefused("copy_space_insufficient", { freeBytes: free, neededBytes: needed });
  }
  await room(databases);

  const writer = copyWriter(input.out, input.site, input.publicKey);
  let count = 0;
  const add = (name: string, path: string) => opened(path, async (length, content) => {
    await writer.file(name, length, content);
    count++;
  });
  /** A small file that the site writes in place can change while it is read. */
  async function addFile(name: string, path: string) {
    if ((await size(path)) > 16 * 1024 ** 2) return add(name, path);
    for (let attempt = 1; ; attempt++) {
      let body: Buffer;
      try {
        body = await opened(path, async (_, content) => {
          const parts: Buffer[] = [];
          for await (const part of content) parts.push(part);
          return Buffer.concat(parts);
        });
      } catch (error) {
        if (absent(error)) { leftOut.push({ path: name, reason: REMOVED }); return; }
        if (attempt === 5 || (error as Error).message !== "copy_source_changed") throw error;
        continue;
      }
      await writer.file(name, body.length, [body]);
      count++;
      return;
    }
  }

  await mkdir(work, { mode: 0o700 });
  try {
    // All databases first and close together, because each names rows of others.
    const isIndex = (row: { name: string }) => row.name.startsWith(`state/${OBJECTS}/`);
    const plain = databases.filter(row => !isIndex(row)), indexes = databases.filter(isIndex);
    for (const [number, row] of plain.entries()) await snapshotDatabase(row.path, join(work, String(number)));
    for (const [number, row] of plain.entries()) {
      const copy = join(work, String(number));
      await add(row.name, copy);
      await rm(copy);
    }
    await writer.file(STEPS, input.steps.length, [input.steps]); count++;
    for (const row of files) await addFile(row.name, row.path);

    // The store writes an object's bytes before its row, removes them after it and
    // never changes them. So an index is whole once every file that it names is
    // copied, whatever the site adds meanwhile. Only a file that the site removed
    // before its turn asks for a newer index, and each round has less to copy.
    const copied = new Set<string>();
    for (let round = 1; ; round++) {
      const wanted = new Set<string>();
      await room(indexes);
      for (const [number, row] of indexes.entries()) {
        const copy = join(work, `index-${number}`);
        await rm(copy, { force: true });
        await snapshotDatabase(row.path, copy);
        for (const id of blobIds(copy)) if (!copied.has(id)) wanted.add(id);
      }
      for (const id of wanted) {
        for (const folder of blobFolders) {
          try { await add(`state/${folder.slice(state.length + 1)}/${id}`, join(folder, id)); }
          catch (error) { if (absent(error)) continue; throw error; }
          copied.add(id);
          wanted.delete(id);
          break;
        }
      }
      if (!wanted.size) break;
      if (round === ROUNDS) throw new CopyRefused("copy_media_unsettled", { objects: wanted.size });
    }
    for (const [number, row] of indexes.entries()) await add(row.name, join(work, `index-${number}`));
    return await writer.finish({ files: count, databases: databases.length, objects: copied.size, leftOut });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
