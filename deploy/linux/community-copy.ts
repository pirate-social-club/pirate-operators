/** Copies what only this server holds while the site runs: its databases, keys,
 * records and media. The bytes go straight into the encrypted stream. Only the
 * databases first need room on the disk, for one copy each. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import type { Writable } from "node:stream";
import { backup, DatabaseSync } from "node:sqlite";
import { copyWriter } from "./community-copy-format.ts";
import { privateDirectory } from "./backend-state.ts";
import { readFilesystemSpace, UPGRADE_SPACE_RESERVE, type ReadFilesystemSpace } from "./web2-upgrade-space.ts";

/** A folder that only one copy uses. The caller holds the lock of the installation. */
export const COPY_WORK = "copy-work";
/** Paths below the state folder that a copy leaves out, and why. A person enters
 * new tokens on a new server, which also shuts the old server out. */
const LEFT_OUT: [pattern: RegExp, reason: string][] = [
  [/^wizard\/telegram-bot\/.*\.secret$/, "token"],
  [/^wizard\/community-(media|speech)-vault$/, "token"],
  [/^inputs\/swarm-auth\.txt$/, "token"],
  [/^maintenance\/(backups|restore-preserved)$/, "older database of an upgrade"],
];
const OBJECTS = "data/objects";
const SQLITE = Buffer.from("SQLite format 3\0");
const ROUNDS = 20;

export class CopyRefused extends Error {
  readonly detail: Record<string, unknown>;
  constructor(code: string, detail: Record<string, unknown> = {}) { super(code); this.detail = detail; }
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const size = (path: string) => lstat(path).then(row => row.size, error => { if (absent(error)) return 0; throw error; });

async function isDatabase(path: string) {
  // A new store can have an empty main file while its rows are still in its log.
  if (/\.(sqlite3?|db)$/.test(path)) return true;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const start = Buffer.alloc(SQLITE.length);
    return (await file.read(start, 0, start.length, 0)).bytesRead === start.length && start.equals(SQLITE);
  } finally { await file.close(); }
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
  /** The folder with `data`, `inputs`, `wizard` and the records. */
  state: string;
  /** Other private folders, by their name in the copy. */
  folders: Record<string, string>;
  /** Small files that the caller read, by their name in the copy. */
  extra?: Record<string, Buffer>;
  readSpace?: ReadFilesystemSpace;
}) {
  const { state } = input, work = join(state, COPY_WORK);
  await privateDirectory(state);
  await rm(work, { recursive: true, force: true }); // From a copy that was killed.
  const databases: { path: string; name: string }[] = [], files: { path: string; name: string }[] = [], blobFolders: string[] = [];
  const leftOut: { path: string; reason: string }[] = [];

  /** `name` is the folder's name in the copy, `inside` its path below the state folder. */
  async function visit(folder: string, name: string, inside?: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name), at = `${name}/${entry.name}`;
      const below = inside === undefined ? undefined : inside + entry.name;
      const reason = below && LEFT_OUT.find(([pattern]) => pattern.test(below))?.[1];
      if (reason) leftOut.push({ path: at, reason });
      else if (entry.isDirectory()) {
        // The index says which of these belong to an object. See below.
        if (entry.name === "blobs" && below?.startsWith(OBJECTS + "/")) blobFolders.push(path);
        else await visit(path, at, below && below + "/");
      } else if (!entry.isFile()) leftOut.push({ path: at, reason: entry.isSymbolicLink() ? "link" : "socket or device" });
      else if (/-(wal|shm|journal)$/.test(entry.name)) continue; // Part of the database beside it.
      else try {
        (await isDatabase(path) ? databases : files).push({ path, name: at });
      } catch (error) {
        if (!absent(error)) throw error;
        leftOut.push({ path: at, reason: REMOVED });
      }
    }
  }
  await visit(state, "state", "");
  for (const [name, folder] of Object.entries(input.folders)) {
    await privateDirectory(folder);
    await visit(folder, name);
  }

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
    for (const [name, body] of Object.entries(input.extra ?? {})) { await writer.file(name, body.length, [body]); count++; }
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
