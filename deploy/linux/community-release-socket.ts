import { FILES_LOST_PATH } from "../../packages/community/lost-files.ts";
import { OWNER_PIN_REMOVE_PATH } from "../../packages/release/artifacts.ts";
import { VIDEO_HELD_PATH, VIDEO_PIN_PATH, VIDEO_PIN_LIMIT } from "../../packages/community-media/video-pin.ts";
import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { MEDIA_ROOM_PATH, type ProgramRestartNotice } from "../../packages/community-media/room.ts";
import { readPostDisk } from "./community-post-room.ts";
import { privateDirectory } from "./backend-state.ts";
import { reclaimDeadSocket } from "./community-dead-socket.ts";
import { communityPinSocket } from "./community-release-path.ts";
import { writerRoom } from "./writer-ingress.ts";

/** Host listener in the installed read-only-to-container authority mount.
 * Only signed release requests traverse this socket. The token stays in the vault.
 * With the foreground lease, takes over from a host that was killed. */
export async function listenCommunityRelease(
  readbackKeyFile: string,
  serviceOrigin: string,
  dispatch: (request: Request) => Promise<Response>,
  assertHeld?: () => Promise<void>,
  /** Folder on the disk that holds the community's media. */
  mediaFolder?: string,
  /** Whether the signed policy names a writer on this server. Without one, silence about it means nothing. */
  writerBeside = false,
  writerRoomFile?: string,
  /** The installation's state folder, whose databases a community copy needs room for. */
  state?: string,
  /** Whether the page at the .eth name is overdue. Absent without such a page. */
  ensOverdue?: () => Promise<boolean>,
  /** Whether no complete backup copy left this server for two days. */
  copyOverdue?: () => Promise<boolean>,
  /** When Filebase began returning HTTP 402 while posts still wait. */
  storagePlanFullAt?: () => Promise<number | null>,
  /** Earliest time posts began waiting on unreachable or refusing storage. */
  storageWaitingAt?: () => Promise<number | null>,
  /** When the certificate for phones became late. Absent without phones. */
  phoneCertificateLateAt?: () => Promise<number | null>,
  /** Cached host program restart/OOM notices (never spawns subprocesses on request). */
  programRestarts?: () => readonly ProgramRestartNotice[],
) {
  const file = communityPinSocket(readbackKeyFile);
  await privateDirectory(dirname(file));
  assert(Buffer.byteLength(file) < 108, "community_pin_socket_path_too_long");
  if (assertHeld) await reclaimDeadSocket(file, assertHeld);
  const origin = new URL(serviceOrigin);
  // A disconnected client can leave a pin journal write in flight after
  // server.close() finishes. Keep the journal and vault alive until it settles.
  const pending = new Set<Promise<Response>>();
  let closing: Promise<void> | undefined;
  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    async (req, res) => {
      try {
        if (
          mediaFolder &&
          req.method === "GET" &&
          req.headers.host === origin.host &&
          req.url === MEDIA_ROOM_PATH
        ) {
          const disk = await readPostDisk(mediaFolder, state);
          const writer = await writerRoom(origin.hostname, writerRoomFile);
          const fullAt = await storagePlanFullAt?.();
          const waitAt = await storageWaitingAt?.();
          const lateAt = await phoneCertificateLateAt?.();
          const restarts = programRestarts?.();
          res
            .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify({ ...disk, ...(writer === "full" ? { writerFull: true } : {}),
              ...(writerBeside && writer === "unknown" ? { writerUnknown: true } : {}),
              ...(await ensOverdue?.() ? { ensOverdue: true } : {}),
              ...(await copyOverdue?.() ? { copyOverdue: true } : {}),
              ...(typeof fullAt === "number" && Number.isSafeInteger(fullAt) && fullAt > 0 ? { storagePlanFullAt: fullAt } : {}),
              ...(typeof waitAt === "number" && Number.isSafeInteger(waitAt) && waitAt > 0 ? { storageWaitingAt: waitAt } : {}),
              ...(typeof lateAt === "number" ? { phoneCertificateLateAt: lateAt } : {}),
              ...(restarts?.length ? { programRestarts: restarts } : {}) }));
          return;
        }
        if (
          req.method !== "POST" ||
          req.headers.host !== origin.host ||
          ![VIDEO_PIN_PATH, VIDEO_HELD_PATH, "/v1/owner-releases/pin", "/v1/owner-releases/pin/status", OWNER_PIN_REMOVE_PATH, FILES_LOST_PATH].includes(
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
        if (closing) {
          res.writeHead(503, { "cache-control": "no-store" }).end();
          return;
        }
        // Only a question may stop when nobody waits for it any more. The rest
        // finishes what it has begun.
        const left = new AbortController();
        if (req.url === VIDEO_HELD_PATH) res.once("close", () => left.abort());
        const task = dispatch(
          new Request(origin.origin + req.url, {
            method: "POST",
            headers: { "content-type": req.headers["content-type"] ?? "" },
            body: Buffer.concat(chunks),
            signal: left.signal,
          }),
        );
        pending.add(task);
        const response = await task.finally(() => pending.delete(task));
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
  function close() {
    return (closing ??= new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    ).finally(() => Promise.allSettled(pending)));
  }
  try {
    await chmod(file, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
