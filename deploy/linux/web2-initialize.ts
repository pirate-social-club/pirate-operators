import assert from "node:assert/strict";
import { request } from "node:http";

/** Time to reach the socket, retries included. */
const CONNECT_MS = 20_000;
/** Time to answer once connected. Opening the database replays its log and may
 * migrate it, which can take minutes on a slow disk. */
export const INITIALIZE_ANSWER_MS = 180_000;

/** `exited` settles when the native process ends, so nothing waits for it then. */
export async function initializeWeb2Socket(
  socketPath: string,
  exited?: Promise<unknown>,
) {
  const deadline = Date.now() + CONNECT_MS;
  const ended = new AbortController();
  const processEnded = () => ended.abort(Error("unexpected_web2_native_exit"));
  void exited?.then(processEnded, processEnded);
  for (;;) {
    ended.signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined, stop = () => {};
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = request(
          {
            socketPath,
            path: "/initialize",
            method: "POST",
            agent: false,
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => {
              body += String(chunk);
              if (body.length > 65536)
                req.destroy(Error("web2_initialize_response_limit"));
            });
            res.once("error", reject);
            res.once("end", () => {
              try {
                assert(res.statusCode === 200, "web2_initialize_http_non_200");
                resolve(JSON.parse(body));
              } catch (e) {
                reject(e);
              }
            });
          },
        );
        req.once("error", reject);
        const expire = () =>
          req.destroy(Error("web2_initialize_request_timeout"));
        timer = setTimeout(expire, Math.max(2000, deadline - Date.now()));
        req.once("socket", (connection) =>
          connection.once("connect", () => {
            clearTimeout(timer);
            timer = setTimeout(expire, INITIALIZE_ANSWER_MS);
          }),
        );
        stop = () => {
          reject(ended.signal.reason);
          req.destroy();
        };
        ended.signal.addEventListener("abort", stop, { once: true });
        req.end();
      });
    } catch (error) {
      // The socket name can exist between bind and listen. Only a failed
      // connect to this path proves that no initialization request arrived.
      const cause = error as NodeJS.ErrnoException & { address?: string };
      if (
        cause.syscall !== "connect" ||
        cause.address !== socketPath ||
        (cause.code !== "ENOENT" && cause.code !== "ECONNREFUSED") ||
        Date.now() >= deadline
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      clearTimeout(timer);
      ended.signal.removeEventListener("abort", stop);
    }
  }
}
