import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, lstat, rename } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_AUDIO_BYTES } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { communityTelegramSocket } from "./community-release-path.ts";

/** A song of the largest size the site takes, with room for the form around it. */
const MAX_TELEGRAM_BODY_BYTES = MAX_AUDIO_BYTES + 1024 * 1024;

/** Verifies that the private community-telegram.sock exists as a mode-0600
 * Unix socket owned by the current service user inside a mode-0700 directory. */
export async function verifyCommunityTelegramSocket(
  readbackKeyFile: string,
): Promise<string> {
  const file = communityTelegramSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  const info = await lstat(file);
  assert(info.isSocket(), "community_telegram_socket_required");
  assert(
    (info.mode & 0o777) === 0o600,
    `community_telegram_socket_mode_invalid:${(info.mode & 0o777).toString(8)}`,
  );
  if (typeof process.getuid === "function") {
    assert(
      info.uid === process.getuid(),
      `community_telegram_socket_owner_invalid:${info.uid}`,
    );
  }
  return file;
}

function isRetryableTelegramSocketError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? String(error.code) : undefined;
  if (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE"
  ) {
    return true;
  }
  return error.message === "community_telegram_socket_timeout";
}

/** Bounded stale-safe wait for the host's private community-telegram.sock.
 *
 * Retries up to timeoutMs only while the socket file is momentarily absent
 * (ENOENT) or stale/unlistening (transport error on GET /v1/active). Any
 * custody violation (non-0700 parent, symlink, non-socket, wrong UID, loose
 * mode) fails closed immediately without waiting. */
export async function waitForCommunityTelegramSocket(
  readbackKeyFile: string,
  options?: { timeoutMs?: number; intervalMs?: number },
): Promise<string> {
  const file = communityTelegramSocket(readbackKeyFile);
  const parentDir = dirname(file);
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const intervalMs = options?.intervalMs ?? 50;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const stepMs = Math.max(1, intervalMs);

  for (;;) {
    // Parent directory custody is never retried.
    await privateDirectory(parentDir);

    let socketPath: string;
    try {
      socketPath = await verifyCommunityTelegramSocket(readbackKeyFile);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? String(error.code)
          : undefined;
      if (code !== "ENOENT") {
        throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("community_telegram_socket_required");
      }
      await delay(Math.min(stepMs, remaining));
      continue;
    }

    const remainingBeforeProbe = deadline - Date.now();
    const probeTimeoutMs = Math.min(2_000, Math.max(50, remainingBeforeProbe));
    let response: Response;
    try {
      response = await fetchCommunityTelegramSocket(
        socketPath,
        new Request("https://telegram.internal/v1/active", { method: "GET" }),
        probeTimeoutMs,
      );
    } catch (error) {
      if (!isRetryableTelegramSocketError(error)) {
        throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("community_telegram_socket_required");
      }
      await delay(Math.min(stepMs, remaining));
      continue;
    }

    assert(
      response.status === 200 || response.status === 404,
      `community_telegram_socket_status_invalid:${response.status}`,
    );
    return socketPath;
  }
}

/** Host listener on the private community-telegram.sock Unix socket.
 *
 * Mediates Wizard-managed Telegram webhook secret verification and Bot API
 * delivery without exposing bot tokens or webhook secrets into workerd. */
export async function listenCommunityTelegram(
  readbackKeyFile: string,
  dispatch: (request: Request) => Promise<Response>,
) {
  const file = communityTelegramSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(
    Buffer.byteLength(file) < 108,
    "community_telegram_socket_path_too_long",
  );
  // Closing a listener unlinks the path it was bound to, whoever has that path
  // by then. So bind a path of its own and move it into place. Nothing ever
  // unlinks the shared path, because a replacement could take it first: a dead
  // socket stays there, refusing connections, until the next listener does.
  const bound = join(
    dirname(file),
    `tg-${randomBytes(6).toString("hex")}.sock`,
  );

  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 15_000 },
    async (req, res) => {
      try {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "POST") {
          res.writeHead(405, { "cache-control": "no-store" }).end();
          return;
        }
        const parsed = new URL(req.url ?? "/", "https://telegram.internal");
        const chunks: Buffer[] = [];
        let size = 0;
        if (method === "POST") {
          for await (const part of req) {
            size += part.length;
            if (size > MAX_TELEGRAM_BODY_BYTES) {
              res.writeHead(413, { "cache-control": "no-store" }).end();
              return;
            }
            chunks.push(part);
          }
        }
        const headers = new Headers();
        for (const name of [
          "content-type",
          "accept",
          "x-telegram-bot-api-secret-token",
          "x-pirate-telegram-bot-id",
          "x-pirate-telegram-generation",
        ] as const) {
          const val = req.headers[name];
          if (typeof val === "string") headers.set(name, val);
        }
        const response = await dispatch(
          new Request(
            `https://telegram.internal${parsed.pathname}${parsed.search}`,
            {
              method,
              headers,
              ...(method === "POST" && chunks.length > 0
                ? { body: Buffer.concat(chunks) }
                : {}),
            },
          ),
        );
        const body = Buffer.from(await response.arrayBuffer());
        res
          .writeHead(response.status, Object.fromEntries(response.headers))
          .end(body);
      } catch {
        res.writeHead(503, { "cache-control": "no-store" }).end();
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

  return {
    socketPath: file,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

/** Sends a Fetch API Request over the host's private Unix Telegram socket. */
export async function fetchCommunityTelegramSocket(
  socketPath: string,
  request: Request,
  timeoutMs = 30_000,
): Promise<Response> {
  const url = new URL(request.url);
  const body =
    request.method === "POST"
      ? Buffer.from(await request.arrayBuffer())
      : Buffer.alloc(0);
  const headers: Record<string, string> = {
    host: "telegram.internal",
  };
  if (request.method === "POST") {
    headers["content-length"] = String(body.byteLength);
  }
  for (const name of [
    "content-type",
    "accept",
    "x-telegram-bot-api-secret-token",
    "x-pirate-telegram-bot-id",
    "x-pirate-telegram-generation",
  ] as const) {
    const val = request.headers.get(name);
    if (val) headers[name] = val;
  }

  return new Promise<Response>((resolve, reject) => {
    const req = httpRequest(
      {
        // A replacement can take over this path between probes. Connect
        // to its current listener instead of reusing the prior process.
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
          const replyHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") replyHeaders.set(k, v);
            else if (Array.isArray(v)) replyHeaders.set(k, v.join(", "));
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 502,
              headers: replyHeaders,
            }),
          );
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("community_telegram_socket_timeout"));
    });
    if (request.method === "POST" && body.byteLength > 0) {
      req.end(body);
    } else {
      req.end();
    }
  });
}
