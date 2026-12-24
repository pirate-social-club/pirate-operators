/** How much room this server has for new posts. The site's own socket, Status in the
 * Wizard and `community-upgrade` all ask here. */
import { mediaDisk, postRoom, uploadsLeave, type MediaDisk, type PostRoom } from "../../packages/community-media/room.ts";
import { databaseBytes } from "./community-copy-files.ts";
import { readFilesystemSpace, type ReadFilesystemSpace } from "./web2-upgrade-space.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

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
export async function readPostRoom({ graph, target, live }: Pick<Web2RuntimeBindingPolicy, "graph" | "target" | "live">): Promise<PostRoom> {
  let left: number | undefined;
  try { left = (await readPostDisk(graph.stateRoots.objects!, target.stateRoot)).uploads; } catch { /* Said as unknown. */ }
  return postRoom(left, live?.enabled === true);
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
