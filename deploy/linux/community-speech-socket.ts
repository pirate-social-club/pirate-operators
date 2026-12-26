import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { dirname } from "node:path";
import { privateDirectory } from "./backend-state.ts";
import { reclaimDeadSocket } from "./community-dead-socket.ts";
import { communitySpeechSocket } from "./community-release-path.ts";

const MAX_SPEECH_BODY_BYTES = 32 * 1024 * 1024;
const ALLOWED_PATHS = new Set([
  "/ready",
  "/status",
  "/upgrade",
  "/v1/speech-to-text",
  "/v1/forced-alignment",
  "/v1/single-use-token/realtime_scribe",
]);

/** Host listener on the private community-speech.sock Unix socket.
 *
 * Only allowlisted ElevenLabs POST paths traverse this socket; the encrypted
 * API key stays inside the host speech vault and is never returned to workerd.
 * With the foreground lease, takes over from a host that was killed. */
export async function listenCommunitySpeech(
  readbackKeyFile: string,
  dispatch: (request: Request) => Promise<Response>,
  assertHeld?: () => Promise<void>,
) {
  const file = communitySpeechSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(Buffer.byteLength(file) < 108, "community_speech_socket_path_too_long");
  if (assertHeld) await reclaimDeadSocket(file, assertHeld);

  const server = createServer(
    { requestTimeout: 120_000, headersTimeout: 15_000 },
    async (req, res) => {
      try {
        const parsed = new URL(req.url ?? "/", "https://api.elevenlabs.io");
        if (req.method !== "POST" || !ALLOWED_PATHS.has(parsed.pathname)) {
          res.writeHead(404, { "cache-control": "no-store" }).end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > MAX_SPEECH_BODY_BYTES) {
            res.writeHead(413, { "cache-control": "no-store" }).end();
            return;
          }
          chunks.push(part);
        }
        const headers = new Headers();
        if (typeof req.headers["content-type"] === "string") {
          headers.set("content-type", req.headers["content-type"]);
        }
        if (typeof req.headers["accept"] === "string") {
          headers.set("accept", req.headers["accept"]);
        }
        const response = await dispatch(
          new Request(`https://api.elevenlabs.io${parsed.pathname}${parsed.search}`, {
            method: "POST",
            headers,
            body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
          }),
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
    socketPath: file,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

/** Sends a Fetch API Request over the host's private Unix speech socket. */
export async function fetchCommunitySpeechSocket(
  socketPath: string,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const body = Buffer.from(await request.arrayBuffer());
  const headers: Record<string, string> = {
    host: "api.elevenlabs.io",
    "content-length": String(body.byteLength),
  };
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  const accept = request.headers.get("accept");
  if (accept) headers["accept"] = accept;

  return new Promise<Response>((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers,
        timeout: 60_000,
        signal: request.signal,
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
            new Response(new Uint8Array(Buffer.concat(parts)), {
              status: res.statusCode ?? 503,
              headers: replyHeaders,
            }),
          );
        });
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("community_speech_socket_timeout")));
    req.end(body);
  });
}
