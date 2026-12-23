/** How much this server's disk can still take for media. The community itself
 * cannot see the disk, so the host answers on its private service socket. */
export const MEDIA_ROOM_PATH = "/v1/media-room";

/** Never filled with media: the database, its backup and an upgrade need it,
 * and so do the copies that accepted uploads are still converted into. */
export const DISK_RESERVE = 5 * 1024 ** 3;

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
