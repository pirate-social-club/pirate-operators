/** How much this server's disk can still take for media. The community itself
 * cannot see the disk, so the host answers on its private service socket. */
export const MEDIA_ROOM_PATH = "/v1/media-room";

/** Never filled with media: the database, its backup and an upgrade need it.
 * An upgrade leaves this much free as well, and setup more. */
export const DISK_RESERVE = 2 * 1024 ** 3;

/** Asks for the room of this server. */
export type MediaRoom = () => Promise<number | undefined>;

/** Whether this many bytes fit. A host that does not say refuses nothing. */
export async function hasMediaRoom(room: MediaRoom | undefined, bytes: number) {
  const free = await room?.();
  return free === undefined || free >= bytes;
}

/** Bytes of room, or nothing if the host does not say. */
export async function mediaRoom(
  host: { fetch(request: Request): Promise<Response> } | undefined,
  origin: string,
): Promise<number | undefined> {
  try {
    const response = await host?.fetch(
      new Request(origin + MEDIA_ROOM_PATH, { signal: AbortSignal.timeout(2_000) }),
    );
    if (response?.status !== 200) return undefined;
    const { bytes } = (await response.json()) as { bytes?: unknown };
    return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0
      ? bytes
      : undefined;
  } catch {
    return undefined;
  }
}
