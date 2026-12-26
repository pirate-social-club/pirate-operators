import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, lstat, rename } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { privateDirectory } from "./backend-state.ts";
import { communityCoinSocket } from "./community-release-path.ts";

/** Narrow JSON site-socket body limit (coin pictures are served via GET). */
export const MAX_COIN_BODY_BYTES = 64 * 1024;

/** Verifies that the private community-coin.sock exists as a mode-0600 Unix
 * socket owned by the current service user inside a mode-0700 directory. */
export async function verifyCommunityCoinSocket(
  readbackKeyFile: string,
): Promise<string> {
  const file = communityCoinSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  const info = await lstat(file);
  assert(info.isSocket(), "community_coin_socket_required");
  assert(
    (info.mode & 0o777) === 0o600,
    `community_coin_socket_mode_invalid:${(info.mode & 0o777).toString(8)}`,
  );
  if (typeof process.getuid === "function") {
    assert(
      info.uid === process.getuid(),
      `community_coin_socket_owner_invalid:${info.uid}`,
    );
  }
  return file;
}

/** Host listener on the private community-coin.sock Unix socket.
 *
 * Mediates authenticated Worker requests (activity credits, member wallet
 * views, verified palm bindings, deliveries, and unsigned Send/Swap call
 * preparation) without exposing owner actions, the signer key, or SQLite into
 * workerd. Binds a unique temp socket and renames atomically into place so a
 * restarting control service replaces the listener without unlinking a
 * successor's socket. */
export async function listenCommunityCoin(
  readbackKeyFile: string,
  dispatch: (request: Request) => Promise<Response>,
) {
  const file = communityCoinSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(
    Buffer.byteLength(file) < 108,
    "community_coin_socket_path_too_long",
  );
  const bound = join(
    dirname(file),
    `coin-${randomBytes(6).toString("hex")}.sock`,
  );

  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 15_000 },
    async (req, res) => {
      const jsonError = (status: number, error: string) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res
          .writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end(JSON.stringify({ error }));
      };
      try {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "POST") {
          jsonError(405, "method_not_allowed");
          return;
        }
        const parsed = new URL(req.url ?? "/", "https://coin.internal");
        if (parsed.search !== "") {
          jsonError(404, "not_found");
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        if (method === "POST") {
          const contentType = req.headers["content-type"] ?? "";
          if (
            typeof contentType !== "string" ||
            !/^application\/json(?:\s*;|$)/i.test(contentType.trim())
          ) {
            jsonError(400, "invalid_json");
            return;
          }
          const declaredLength = Number(req.headers["content-length"] ?? "0");
          if (
            Number.isFinite(declaredLength) &&
            declaredLength > MAX_COIN_BODY_BYTES
          ) {
            jsonError(413, "payload_too_large");
            req.destroy();
            return;
          }
          for await (const part of req) {
            size += part.length;
            if (size > MAX_COIN_BODY_BYTES) {
              jsonError(413, "payload_too_large");
              req.destroy();
              return;
            }
            chunks.push(part);
          }
        }
        const headers = new Headers();
        for (const name of ["content-type", "accept"] as const) {
          const val = req.headers[name];
          if (typeof val === "string") headers.set(name, val);
        }
        const reqAbort = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) reqAbort.abort();
        };
        req.on("aborted", onClientClose);
        res.on("close", onClientClose);
        if (res.destroyed || req.aborted) reqAbort.abort();
        let response: Response;
        try {
          response = await dispatch(
            new Request(`https://coin.internal${parsed.pathname}`, {
              method,
              headers,
              signal: reqAbort.signal,
              ...(method === "POST" && chunks.length > 0
                ? { body: Buffer.concat(chunks) }
                : {}),
            }),
          );
        } finally {
          req.off("aborted", onClientClose);
          res.off("close", onClientClose);
        }
        if (res.writableEnded || res.destroyed || reqAbort.signal.aborted) {
          return;
        }
        const replyHeaders: Record<string, string> = Object.fromEntries(
          response.headers,
        );
        if (!replyHeaders["cache-control"]) {
          replyHeaders["cache-control"] = "no-store";
        }
        replyHeaders["x-content-type-options"] = "nosniff";
        const body = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, replyHeaders).end(body);
      } catch {
        jsonError(503, "coin_unavailable");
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
  try {
    await chmod(bound, 0o600);
    await rename(bound, file);
  } catch (error) {
    server.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    socketPath: file,
    close: () => {
      closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}

/** Sends a Fetch API Request over the host's private Unix coin socket. */
export async function fetchCommunityCoinSocket(
  socketPath: string,
  request: Request,
  timeoutMs = 15_000,
): Promise<Response> {
  const url = new URL(request.url);
  const body =
    request.method === "POST"
      ? Buffer.from(await request.arrayBuffer())
      : Buffer.alloc(0);
  const headers: Record<string, string> = {
    host: "coin.internal",
  };
  if (request.method === "POST") {
    headers["content-length"] = String(body.byteLength);
  }
  for (const name of ["content-type", "accept"] as const) {
    const val = request.headers.get(name);
    if (val) headers[name] = val;
  }

  if (request.signal?.aborted) {
    return Promise.reject(new Error("community_coin_socket_aborted"));
  }
  return new Promise<Response>((resolve, reject) => {
    const cleanupSignal = () => {
      request.signal?.removeEventListener("abort", onAbort);
    };
    const req = httpRequest(
      {
        // A replacement listener can take over this path between requests.
        // Connect fresh instead of reusing a closed socket from a prior process.
        agent: false,
        socketPath,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          cleanupSignal();
          const replyHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") replyHeaders.set(k, v);
            else if (Array.isArray(v)) replyHeaders.set(k, v.join(", "));
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 503,
              headers: replyHeaders,
            }),
          );
        });
        res.on("error", (err) => {
          cleanupSignal();
          reject(err);
        });
      },
    );
    const onAbort = () => {
      cleanupSignal();
      req.destroy(new Error("community_coin_socket_aborted"));
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      cleanupSignal();
      reject(err);
    });
    req.on("timeout", () => {
      cleanupSignal();
      req.destroy(new Error("community_coin_socket_timeout"));
    });
    if (request.method === "POST" && body.byteLength > 0) {
      req.end(body);
    } else {
      req.end();
    }
  });
}
