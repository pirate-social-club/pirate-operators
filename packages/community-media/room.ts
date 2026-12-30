/** How much this server's disk can still take for media. The community itself
 * cannot see the disk, so the host answers on its private service socket. */
export const MEDIA_ROOM_PATH = "/v1/media-room";

/** Never filled with media: the database, its backup and an upgrade need it.
 * An upgrade leaves this much free as well, and setup more. */
export const DISK_RESERVE = 2 * 1024 ** 3;

/** Free bytes that a community copy needs: it lays one copy of each database on the disk. */
export const copyNeeds = (databases: number) => DISK_RESERVE + databases;

/** Free room for whole copies of the database that an upgrade asks for, also for the way back.
 * web2-upgrade-space.ts and the command `community-upgrade` take the numbers from here.
 * - maintenance: the backup, what the new version wrote (kept by a restore), and
 *   a trial copy, which a repeated restore makes while both are there.
 * - database: what the migration adds, because it can rewrite the largest table,
 *   and the old database, which a restore lays beside the new one. */
export const UPGRADE_DATABASE_COPIES = { maintenance: 3, database: 2 } as const;
/** What an upgrade lays on the disk before it copies a database: the download, its copy, the
 * image as prepare.py counts it, and the opened release. That was 5.9 GiB on 2026-12-24. */
const UPGRADE_RELEASE = 6.5 * 1024 ** 3;
/** What uploads leave free, so that an upgrade still fits after they filled the disk, with the
 * half GiB that `community-upgrade` wants beside the reserve. The databases grow on after that,
 * and each byte then counts six times: as used room, and in five copies. Three more copies let
 * them grow by half. The daily copy needs less, also once they have doubled. */
export const uploadsLeave = (databases: number) => DISK_RESERVE + 512 * 1024 ** 2 + UPGRADE_RELEASE +
  (UPGRADE_DATABASE_COPIES.maintenance + UPGRADE_DATABASE_COPIES.database + 3) * databases;

/** The owner is told from here on, before new posts and Lives stop. */
export const POST_ROOM_LOW = 5 * 1024 ** 3;
/** Extra margin above POST_ROOM_LOW required before writing fetched published
 * media back to the local cache, so write-backs never fight trimming. */
export const WRITE_BACK_HEADROOM = 256 * 1024 ** 2;
export const WRITE_BACK_ROOM_MIN = POST_ROOM_LOW + WRITE_BACK_HEADROOM;
/** What Status in the Wizard says about it. Without `left`, the disk could not be read and new posts wait. */
export interface PostRoom { left?: number; low: boolean; live: boolean }
export const postRoom = (left: number | undefined, live: boolean): PostRoom =>
  ({ ...(left === undefined ? {} : { left }), low: left === undefined || left < POST_ROOM_LOW, live });

/** When the last complete backup copy left this server. Without `at` and without `unreadable`,
 * none has left yet. */
export interface BackupCopy { at?: number; overdue: boolean; unreadable?: true }

/** Asks for the room of this server. */
export type MediaRoom = () => Promise<number | undefined>;

/** Whether this many bytes fit. Without a host that knows the disk, nothing is refused. */
export async function hasMediaRoom(room: MediaRoom | undefined, bytes: number) {
  const free = await room?.();
  return free === undefined || free >= bytes;
}

/** Whether a fetched published file may be written back to disk. Without a host
 * that reports upload room, writing back stays allowed; when a host reports room
 * or fails to answer, at least 5 GiB + 256 MiB + bytes must remain free. */
export async function hasCacheWriteBackRoom(room: MediaRoom | undefined, bytes: number) {
  if (!room) return true;
  try {
    const free = await room();
    return free === undefined || free >= WRITE_BACK_ROOM_MIN + bytes;
  } catch {
    return false;
  }
}

/** Programs watched on the host for repeated restarts or OOM kills. */
export type WatchedProgram = "site" | "web_server" | "dance_renderer" | "storage_node";
export type ProgramRestartReason = "restarting" | "oom";
export interface ProgramRestartNotice {
  readonly program: WatchedProgram;
  readonly reason: ProgramRestartReason;
  readonly since: number;
  readonly day: string;
}
const WATCHED_PROGRAMS = new Set<string>(["site", "web_server", "dance_renderer", "storage_node"]);
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseProgramRestarts(raw: unknown): ProgramRestartNotice[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ProgramRestartNotice[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { program, reason, since, day } = entry as Record<string, unknown>;
    if (
      typeof program === "string" &&
      WATCHED_PROGRAMS.has(program) &&
      (reason === "restarting" || reason === "oom") &&
      typeof since === "number" &&
      Number.isSafeInteger(since) &&
      since > 0 &&
      typeof day === "string" &&
      DAY_PATTERN.test(day)
    ) {
      items.push({
        program: program as WatchedProgram,
        reason,
        since,
        day,
      });
    }
  }
  return items.length ? items : undefined;
}

/** `bytes`: for a Live that is paid or on air, which may use what uploads leave.
 * `uploads`: for everything new. `below`: how much of the reserve itself is used up. `writerFull`: the Swarm
 * writer on this server has no room left on its own disk. `writerUnknown`: one
 * is there, and does not say that it can take a Live. `ensOverdue`: the page at the .eth
 * name was not renewed for two days. `copyOverdue`: no complete backup copy left for two days.
 * `phoneCertificateLateAt`: since when the certificate for phones should have been renewed.
 * `programRestarts`: host programs restarting repeatedly or ended for want of memory. */
export interface MediaDisk { bytes: number; uploads: number; below: number; writerFull?: true; writerUnknown?: true; ensOverdue?: true; copyOverdue?: true; storagePlanFullAt?: number; storageWaitingAt?: number; phoneCertificateLateAt?: number; programRestarts?: readonly ProgramRestartNotice[] }
export const mediaDisk = (free: number, databases: number): MediaDisk =>
  ({ bytes: Math.max(0, free - DISK_RESERVE), uploads: Math.max(0, free - uploadsLeave(databases)), below: Math.max(0, DISK_RESERVE - free) });

type MediaHost = { fetch(request: Request): Promise<Response> } | undefined;
const size = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** What the host says of its disk, or nothing if it does not say in time. A segment of a
 * Live cannot wait long. */
export async function readMediaDisk(host: MediaHost, origin: string, waitMs = 2_000): Promise<MediaDisk | undefined> {
  try {
    const response = await host?.fetch(
      new Request(origin + MEDIA_ROOM_PATH, { signal: AbortSignal.timeout(waitMs) }),
    );
    if (response?.status !== 200) return undefined;
    const { bytes, uploads, below, writerFull, writerUnknown, ensOverdue, copyOverdue, storagePlanFullAt, storageWaitingAt, phoneCertificateLateAt, programRestarts } = (await response.json()) as Record<string, unknown>;
    const parsedRestarts = parseProgramRestarts(programRestarts);
    return size(bytes) ? { bytes, uploads: size(uploads) ? uploads : bytes, below: size(below) ? below : 0, ...(writerFull === true ? { writerFull } : {}),
      ...(writerUnknown === true ? { writerUnknown } : {}), ...(ensOverdue === true ? { ensOverdue } : {}),
      ...(copyOverdue === true ? { copyOverdue } : {}),
      ...(typeof storagePlanFullAt === "number" && Number.isSafeInteger(storagePlanFullAt) && storagePlanFullAt > 0 ? { storagePlanFullAt } : {}),
      ...(typeof storageWaitingAt === "number" && Number.isSafeInteger(storageWaitingAt) && storageWaitingAt > 0 ? { storageWaitingAt } : {}),
      ...(size(phoneCertificateLateAt) && phoneCertificateLateAt > 0 ? { phoneCertificateLateAt } : {}),
      ...(parsedRestarts ? { programRestarts: parsedRestarts } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** Bytes of room for uploads. None while the host does not say, so they wait. Nothing without a
 * host. A disk that stalls for some seconds refuses no post. */
export async function mediaRoom(host: MediaHost, origin: string): Promise<number | undefined> {
  return host && ((await readMediaDisk(host, origin, 10_000))?.uploads ?? 0);
}

/** The same for the check in the background. The site starts a moment before its host listens,
 * so no answer is no fault until it stays away for some seconds. */
export async function settledMediaRoom(host: MediaHost, origin: string, againAfterMs = 3_000): Promise<number | undefined> {
  const disk = await readMediaDisk(host, origin, 10_000);
  if (!host || disk) return disk?.uploads;
  await new Promise((resolve) => setTimeout(resolve, againAfterMs));
  return mediaRoom(host, origin);
}
