import { MEDIA_ROOM_PATH } from "../../packages/community-media/room.ts";

/** A host service that also says how much the disk can take. A test does not
 * depend on the free space of the machine that runs it. */
export const withMediaRoom = (service: (request: Request) => Promise<Response>, bytes = 2 ** 40) =>
  async (request: Request) => new URL(request.url).pathname === MEDIA_ROOM_PATH
    ? Response.json({ bytes, uploads: bytes, below: 0 }) : service(request);
