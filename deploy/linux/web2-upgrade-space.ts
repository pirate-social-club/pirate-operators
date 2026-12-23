/** Refuses an upgrade before it changes anything if a filesystem that it writes
 * to is too small. It deletes nothing. */
import { lstat, readdir, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { insist } from "../../packages/community/common.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
/** Left free on each filesystem after the upgrade, as in host setup. */
export const UPGRADE_SPACE_RESERVE = 2 * GIB;

/** Free room for whole copies of the database, also for the way back. The command
 * `community-upgrade` asks for the same numbers through web2-upgrade-host-facts.ts.
 * - maintenance: the backup, what the new version wrote (kept by a restore), and
 *   a trial copy, which a repeated restore makes while both are there.
 * - database: what the migration adds, because it can rewrite the largest table,
 *   and the old database, which a restore lays beside the new one. */
export const UPGRADE_DATABASE_COPIES = { maintenance: 3, database: 2 } as const;

export interface FilesystemSpace {
  device: number;
  free: number;
}
export type ReadFilesystemSpace = (path: string) => Promise<FilesystemSpace>;

const absent = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

/** The filesystem that would hold this path, which may not exist yet. */
export const readFilesystemSpace: ReadFilesystemSpace = async (path) => {
  for (let at = path; ; at = dirname(at)) {
    try {
      const { dev } = await stat(at);
      const { bavail, bsize } = await statfs(at);
      return { device: dev, free: bavail * bsize };
    } catch (error) {
      if (!absent(error) || at === dirname(at)) throw error;
    }
  }
};

async function folderBytes(folder: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) total += await folderBytes(path);
    else if (entry.isFile())
      // The running service can remove a journal between the two reads.
      total += await lstat(path).then((row) => row.size, (error) => {
        if (absent(error)) return 0;
        throw error;
      });
  }
  return total;
}

const words = (bytes: number) =>
  bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GiB` : `${Math.round(bytes / MIB)} MiB`;

/** Folders that `docker info` says hold images and containers. */
export function dockerFolders(info: unknown): string[] {
  const { DockerRootDir, Driver } = (info ?? {}) as Record<string, unknown>;
  const root = typeof DockerRootDir === "string" && DockerRootDir.startsWith("/")
    ? DockerRootDir : "/var/lib/docker";
  return Driver === "overlay2" ? [root] : [root, "/var/lib/containerd"];
}

export async function requireUpgradeSpace(input: {
  prior: Web2RuntimeBindingPolicy;
  successor: Web2RuntimeBindingPolicy;
  dockerFolders: string[];
  readSpace?: ReadFilesystemSpace;
  print?: (line: string) => void;
}): Promise<void> {
  const { prior, successor } = input;
  const readSpace = input.readSpace ?? readFilesystemSpace;
  // Standard output holds only the result of the command.
  const print = input.print ?? ((line: string) => void process.stderr.write(line + "\n"));
  const database = prior.graph.stateRoots.database!;
  const databaseBytes = await folderBytes(database);
  // The successor's release and image are already installed and verified here.
  // What is left are the copies of the database.
  const needs: Array<[folder: string, bytes: number]> = [
    [prior.target.maintenanceDirectory, UPGRADE_DATABASE_COPIES.maintenance * databaseBytes],
    [database, UPGRADE_DATABASE_COPIES.database * databaseBytes],
    [prior.target.stateRoot, 0],
    [successor.bindingDirectory, 0],
    [successor.graph.releaseRoot, 0],
    ...input.dockerFolders.map((folder): [string, number] => [folder, 0]),
  ];
  const found = new Map<number, { folders: string[]; free: number; required: number }>();
  for (const [folder, bytes] of needs) {
    const { device, free } = await readSpace(folder);
    const row = found.get(device) ?? { folders: [], free, required: UPGRADE_SPACE_RESERVE };
    if (!row.folders.includes(folder)) row.folders.push(folder);
    row.required += bytes;
    found.set(device, row);
  }
  let short = false;
  for (const { folders, free, required } of found.values()) {
    const missing = required - free;
    short ||= missing > 0;
    print(`Disk space on ${folders.join(", ")}: ${words(free)} free, ${words(required)} required` +
      (missing > 0 ? `, ${words(missing)} short. Free or add space, then run the upgrade again.` : "."));
  }
  insist(!short, "web2_upgrade_disk_space_insufficient", 409);
}
