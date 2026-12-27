import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { privateDirectory } from "./backend-state.ts";
import { reclaimDeadSocket } from "./community-dead-socket.ts";
import { communityGeniusSocket } from "./community-release-path.ts";
import { openCommunityGenius } from "./community-genius.ts";

/** Private transport only. Neither the caller nor a search result gets to
 * choose an outbound URL or supply headers. */
export async function listenCommunityGenius(
  readbackKeyFile: string,
  input: Parameters<typeof openCommunityGenius>[0],
) {
  const file = communityGeniusSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(Buffer.byteLength(file) < 108, "genius_socket_path_too_long");
  await reclaimDeadSocket(file, () => input.lease.assertHeld());
  const setup = await openCommunityGenius(input);
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.method !== "POST" || (req.url !== "/status" && req.url !== "/generate")) {
        res.writeHead(404).end();
        return;
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 4096) {
          res.writeHead(413).end();
          return;
        }
        parts.push(part);
      }
      const response = await setup.fetch(new Request("https://trivia.internal" + req.url, {
        method: "POST", body: Buffer.concat(parts),
      }));
      const bytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" }).end(bytes);
    } catch {
      res.writeHead(503).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => { server.off("error", reject); resolve(); });
  });
  try {
    await chmod(file, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    setup,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
