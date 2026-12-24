/** How much room this server has for new posts. The site's own socket, Status in the
 * Wizard and `community-upgrade` all ask here. */
import { mediaDisk, postRoom, uploadsLeave, type MediaDisk, type PostRoom } from "../../packages/community-media/room.ts";
import { databaseBytes } from "./community-copy-files.ts";
import { readFilesystemSpace, type ReadFilesystemSpace } from "./web2-upgrade-space.ts";

/** Named once for each start of the host, not at every upload. */
const named = new Set<string>();
function name(folder: string) {
  if (named.has(folder)) return;
  named.add(folder);
  process.stderr.write(JSON.stringify({ level: "warn", event: "folder_not_of_the_site_passed_over", folder }) + "\n");
}

export async function readPostDisk(media: string, state: string | undefined): Promise<MediaDisk> {
  const { free } = await readFilesystemSpace(media);
  return mediaDisk(free, state ? await databaseBytes(state, name) : 0);
}

/** Never throws: Status opens also when the disk cannot be read. */
export async function readPostRoom(media: string, state: string, live: boolean): Promise<PostRoom> {
  return postRoom(await readPostDisk(media, state).then(disk => disk.uploads, () => undefined), live);
}

/** The same once an upgrade is done, asked when its release is already on the disk. The
 * backup of the database stays. `left` is below zero by what is missing. */
export async function postRoomAfterUpgrade(folders: { media: string; state: string; maintenance: string },
  readSpace: ReadFilesystemSpace = readFilesystemSpace) {
  const databases = await databaseBytes(folders.state), media = await readSpace(folders.media);
  const backup = (await readSpace(folders.maintenance)).device === media.device ? databases : 0;
  const left = media.free - backup - uploadsLeave(databases);
  return { left, low: postRoom(left, false).low };
}
