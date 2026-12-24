import { once } from "node:events";
import { createServer } from "node:http";
import { communityPinSocket } from "../../deploy/linux/community-release-path.ts";
import { MEDIA_ROOM_PATH } from "../../packages/community-media/room.ts";

const answer = (bytes: number) => ({ bytes, uploads: bytes, below: 0 });

/** A host service that also says how much the disk can take. A test does not
 * depend on the free space of the machine that runs it. */
export const withMediaRoom = (service: (request: Request) => Promise<Response>, bytes = 2 ** 40) =>
  async (request: Request) => new URL(request.url).pathname === MEDIA_ROOM_PATH
    ? Response.json(answer(bytes)) : service(request);

/** The same on the socket of an installed site whose test opens no storage. It stores nothing. */
export async function listenMediaRoom(readbackKeyFile: string, bytes = 2 ** 40) {
  const server = createServer((request, response) => {
    if (request.url !== MEDIA_ROOM_PATH) return void response.writeHead(503).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(bytes)));
  });
  server.listen(communityPinSocket(readbackKeyFile));
  await once(server, "listening");
  return async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  };
}
