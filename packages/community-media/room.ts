/** How much this server's disk can still take for media. The community itself
 * cannot see the disk, so the host answers on its private service socket. */
export const MEDIA_ROOM_PATH = "/v1/media-room";

/** Never filled with media: the database, its backup and an upgrade need it.
 * An upgrade leaves this much free as well, and setup more. */
export const DISK_RESERVE = 2 * 1024 ** 3;

/** Free bytes that a community copy needs: it lays one copy of each database on the disk. */
export const copyNeeds = (databases: number) => DISK_RESERVE + databases;
/** What uploads leave free, so that the daily copy still fits after they filled the disk.
 * A database that grows takes the room twice, on the disk and in the copy. So this lets the
 * databases double, and new ones, which are small, grow by a quarter of a GiB. */
export const uploadsLeave = (databases: number) => copyNeeds(3 * databases) + 512 * 1024 ** 2;

/** Asks for the room of this server. */
export type MediaRoom = () => Promise<number | undefined>;

/** Whether this many bytes fit. A host that does not say refuses nothing. */
export async function hasMediaRoom(room: MediaRoom | undefined, bytes: number) {
  const free = await room?.();
  return free === undefined || free >= bytes;
}

/** `bytes`: for a Live that is paid or on air, which may use what uploads leave.
 * `uploads`: for everything new. `below`: how much of the reserve itself is used up. `writerFull`: the Swarm
 * writer on this server has no room left on its own disk. `writerUnknown`: one
 * is there, and does not say that it can take a Live. */
export interface MediaDisk { bytes: number; uploads: number; below: number; writerFull?: true; writerUnknown?: true }
export const mediaDisk = (free: number, databases: number): MediaDisk =>
  ({ bytes: Math.max(0, free - DISK_RESERVE), uploads: Math.max(0, free - uploadsLeave(databases)), below: Math.max(0, DISK_RESERVE - free) });

type MediaHost = { fetch(request: Request): Promise<Response> } | undefined;
const size = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** What the host says of its disk, or nothing if it does not say. */
export async function readMediaDisk(host: MediaHost, origin: string): Promise<MediaDisk | undefined> {
  try {
    const response = await host?.fetch(
      new Request(origin + MEDIA_ROOM_PATH, { signal: AbortSignal.timeout(2_000) }),
    );
    if (response?.status !== 200) return undefined;
    const { bytes, uploads, below, writerFull, writerUnknown } = (await response.json()) as Record<string, unknown>;
    return size(bytes) ? { bytes, uploads: size(uploads) ? uploads : bytes, below: size(below) ? below : 0, ...(writerFull === true ? { writerFull } : {}),
      ...(writerUnknown === true ? { writerUnknown } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** Bytes of room for uploads, or nothing if the host does not say. */
export async function mediaRoom(host: MediaHost, origin: string): Promise<number | undefined> {
  return (await readMediaDisk(host, origin))?.uploads;
}
