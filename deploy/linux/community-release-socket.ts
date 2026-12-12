import { VIDEO_PIN_PATH, VIDEO_PIN_LIMIT } from "../../packages/community-media/video-pin.ts";
import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { privateDirectory } from "./backend-state.ts";
import { communityPinSocket } from "./community-release-path.ts";

/** Host listener in the installed read-only-to-container authority mount.
 * Only signed release requests traverse this socket. The token stays in the vault. */
export async function listenCommunityRelease(
  readbackKeyFile: string,
  serviceOrigin: string,
  dispatch: (request: Request) => Promise<Response>,
) {
  const file = communityPinSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(Buffer.byteLength(file) < 108, "community_pin_socket_path_too_long");
  const origin = new URL(serviceOrigin);
  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    async (req, res) => {
      try {
        if (
          req.method !== "POST" ||
          req.headers.host !== origin.host ||
          ![VIDEO_PIN_PATH, "/v1/owner-releases/pin", "/v1/owner-releases/pin/status"].includes(
            req.url ?? "",
          )
        ) {
          res.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > (req.url === VIDEO_PIN_PATH ? VIDEO_PIN_LIMIT : 256 * 1024)) {
            res.writeHead(413).end();
            return;
          }
          chunks.push(part);
        }
        const response = await dispatch(
          new Request(origin.origin + req.url, {
            method: "POST",
            headers: { "content-type": req.headers["content-type"] ?? "" },
            body: Buffer.concat(chunks),
          }),
        );
        const body = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
      } catch {
        res.writeHead(503, { "cache-control": "no-store" }).end();
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    await chmod(file, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
