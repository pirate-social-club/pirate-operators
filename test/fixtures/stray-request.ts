import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

/** The process at the other end of a loopback connection, as its command line. */
function sender(req: IncomingMessage) {
  const hex = (port = 0) => ":" + port.toString(16).toUpperCase().padStart(4, "0"),
    { remotePort, localPort } = req.socket;
  try {
    const row = ["/proc/net/tcp", "/proc/net/tcp6"]
      .flatMap((table) => readFileSync(table, "utf8").split("\n"))
      .map((line) => line.trim().split(/\s+/))
      .find(([, from, to]) => from?.endsWith(hex(remotePort)) && to?.endsWith(hex(localPort)));
    for (const pid of row ? readdirSync("/proc").filter((name) => /^\d+$/.test(name)) : [])
      try {
        if (readdirSync(`/proc/${pid}/fd`).some((fd) => {
          try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${row![9]}]`; } catch { return false; }
        }))
          return `${pid} ${readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim().slice(-300)}`;
      } catch {} // It ended, or belongs to another user.
  } catch {} // No /proc here.
  return "unknown process";
}

/** Tests that run side by side share one loopback, so a request meant for a
 * port that was just given back can reach a JSON-RPC stand-in. It has no body.
 * Answer it and name it here, or its parse fails the whole file without a word
 * about who sent it. A body that is not JSON still fails. */
export function refuseBodyless(req: IncomingMessage, res: ServerResponse, body: Uint8Array) {
  if (body.byteLength > 0) return false;
  const stray = `stray request without a body: ${req.method} ${req.url} from ${req.socket.remoteAddress}:${req.socket.remotePort}, ${sender(req)}`;
  console.error(stray);
  res.writeHead(400, { "content-type": "text/plain" }).end(stray);
  return true;
}
