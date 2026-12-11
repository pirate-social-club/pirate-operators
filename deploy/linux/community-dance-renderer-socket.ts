import assert from "node:assert/strict";
import { chmod, lstat, rename, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { privateDirectory } from "./backend-state.ts";
import { communityDanceRendererSocket } from "./community-release-path.ts";
import { MAX_DANCE_RENDER_REQUEST_BYTES } from "./community-dance-renderer-service.ts";

const AUDIO_HEAD_PATH = /^\/audio\/[0-9a-f]{64}$/;

/** Verifies that the private community-dance-renderer.sock exists as a mode-0600
 * Unix socket owned by the current service user inside a mode-0700 directory. */
export async function verifyCommunityDanceRendererSocket(
  readbackKeyFile: string,
): Promise<string> {
  const file = communityDanceRendererSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  const info = await lstat(file);
  assert(info.isSocket(), "community_dance_renderer_socket_required");
  assert(
    (info.mode & 0o777) === 0o600,
    `community_dance_renderer_socket_mode_invalid:${(info.mode & 0o777).toString(8)}`,
  );
  if (typeof process.getuid === "function") {
    assert(
      info.uid === process.getuid(),
      `community_dance_renderer_socket_owner_invalid:${info.uid}`,
    );
  }
  return file;
}

/** Host listener on the private community-dance-renderer.sock Unix socket.
 *
 * Only /health (GET), /audio/<sha256> (HEAD), and /render (POST) traverse this
 * mode-0600 socket inside a 0700 directory. Never binds TCP or a public URL. */
export async function listenCommunityDanceRenderer(
  readbackKeyFile: string,
  dispatch: (request: Request) => Promise<Response>,
) {
  const file = communityDanceRendererSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(
    Buffer.byteLength(file) < 108,
    "community_dance_renderer_socket_path_too_long",
  );
  // Closing a listener unlinks the path it was bound to, whoever has that path
  // by then. So bind a path of this process's own and move it into place.
  const bound = join(dirname(file), `renderer-${process.pid}.sock`);
  await rm(bound, { force: true });

  const server = createServer(
    { requestTimeout: 120_000, headersTimeout: 15_000 },
    async (req, res) => {
      try {
        const parsed = new URL(
          req.url ?? "/",
          "https://community-dance-renderer.internal",
        );
        const method = req.method ?? "";
        const allowed =
          (method === "GET" && parsed.pathname === "/health" && parsed.search === "") ||
          (method === "HEAD" &&
            AUDIO_HEAD_PATH.test(parsed.pathname) &&
            parsed.search === "") ||
          (method === "POST" && parsed.pathname === "/render" && parsed.search === "");
        if (!allowed) {
          res
            .writeHead(404, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify({ error: "media_not_found" }));
          return;
        }

        const declaredLength = Number(req.headers["content-length"] ?? "0");
        if (
          method === "POST" &&
          Number.isFinite(declaredLength) &&
          declaredLength > MAX_DANCE_RENDER_REQUEST_BYTES
        ) {
          res
            .writeHead(413, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify({ error: "media_too_large" }));
          req.destroy();
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        if (method === "POST") {
          for await (const part of req) {
            size += part.length;
            if (size > MAX_DANCE_RENDER_REQUEST_BYTES) {
              res
                .writeHead(413, {
                  "content-type": "application/json",
                  "cache-control": "no-store",
                })
                .end(JSON.stringify({ error: "media_too_large" }));
              req.destroy();
              return;
            }
            chunks.push(part);
          }
        }

        const headers = new Headers();
        if (typeof req.headers["content-type"] === "string") {
          headers.set("content-type", req.headers["content-type"]);
        }

        const response = await dispatch(
          new Request(
            `https://community-dance-renderer.internal${parsed.pathname}`,
            {
              method,
              headers,
              ...(method === "POST" && chunks.length > 0
                ? { body: Buffer.concat(chunks) }
                : {}),
            },
          ),
        );
        const replyHeaders = Object.fromEntries(response.headers);
        if (method === "HEAD") {
          res.writeHead(response.status, replyHeaders).end();
          return;
        }
        const body = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, replyHeaders).end(body);
      } catch {
        if (!res.headersSent) {
          res
            .writeHead(503, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify({ error: "media_processing_failed" }));
        } else {
          res.destroy();
        }
      }
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bound, () => {
      server.off("error", reject);
      resolve();
    });
  });
  let own: Awaited<ReturnType<typeof lstat>>;
  try {
    await chmod(bound, 0o600);
    own = await lstat(bound);
    await rename(bound, file);
  } catch (error) {
    server.close();
    throw error;
  }

  return {
    socketPath: file,
    close: async () => {
      // Only this listener's own socket. Its inode cannot be reused while the
      // listener is open, so compare before closing it.
      const current = await lstat(file).catch(() => null);
      if (current?.dev === own.dev && current.ino === own.ino)
        await rm(file, { force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

/** Sends a Fetch API Request over the host's private Unix Dance renderer socket. */
export async function fetchCommunityDanceRendererSocket(
  socketPath: string,
  request: Request,
  timeoutMs = 110_000,
): Promise<Response> {
  const url = new URL(request.url);
  const body =
    request.method === "POST"
      ? Buffer.from(await request.arrayBuffer())
      : Buffer.alloc(0);
  const headers: Record<string, string> = {
    host: "community-dance-renderer.internal",
  };
  if (request.method === "POST") {
    headers["content-length"] = String(body.byteLength);
  }
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;

  return new Promise<Response>((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          const replyHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) {
              replyHeaders.set(k, Array.isArray(v) ? v.join(",") : v);
            }
          }
          resolve(
            new Response(
              request.method === "HEAD" ? null : new Uint8Array(Buffer.concat(parts)),
              {
                status: res.statusCode ?? 503,
                headers: replyHeaders,
              },
            ),
          );
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () =>
      req.destroy(new Error("community_dance_renderer_socket_timeout")),
    );
    if (request.method === "POST" && body.byteLength > 0) {
      req.end(body);
    } else {
      req.end();
    }
  });
}
