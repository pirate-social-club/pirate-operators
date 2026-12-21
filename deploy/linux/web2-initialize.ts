import assert from "node:assert/strict";
import { request } from "node:http";

export async function initializeWeb2Socket(socketPath: string) {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = request(
          {
            socketPath,
            path: "/initialize",
            method: "POST",
            agent: false,
            timeout: Math.max(2000, Math.min(15000, deadline - Date.now())),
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
        req.once("timeout", () =>
          req.destroy(Error("web2_initialize_request_timeout")),
        );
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
    }
  }
}
