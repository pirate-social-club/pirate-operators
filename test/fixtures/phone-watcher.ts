// Exercise the real approval watcher and its private forwarding sockets.
// The public IP has no certificate in this isolated network namespace.
import assert from "node:assert/strict";
import { open, readdir } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ingressFixture } from "./linux-web2-installation.ts";

export async function watchUpload(f: Awaited<ReturnType<typeof ingressFixture>>, id: string, page: string,
  approve: () => Promise<void>, withdraw: () => Promise<void>, read: () => Promise<number>) {
  const folder = (await readdir(f.lease.directory)).find(name => name.startsWith(".primary-"));
  assert(folder);
  const dir = await open(join(f.lease.directory, folder), "r");
  const accountId = "11111111-1111-4111-8111-111111111111";
  const uploads: import("node:net").Socket[] = [];
  let calls = 0, bytes = 0;
  f.setApplicationHandler((req, res) => {
    if (req.url === "/.well-known/pirate-client.json")
      return void res.end(JSON.stringify({ schema: "pirate.community-client-config/1", communityId: id, canonicalOrigin: "https://upstream.test" }));
    if (!req.url?.startsWith("/api/named/")) return void res.end(JSON.stringify({ communityId: id }));
    calls++;
    res.setHeader("Access-Control-Allow-Origin", page);
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("/profile/owner")) return void res.end(JSON.stringify({ communityId: id, accountId }));
    uploads.push(req.socket);
    req.on("data", data => { bytes += data.length; });
    req.on("end", () => res.end('{"uploaded":true}'));
  });
  function start() {
    const client = request({ socketPath: "/proc/self/fd/" + dir.fd + "/upload.sock", method: "PUT", agent: false,
      path: "/api/named/actions/uploads/" + accountId + "/audio", signal: AbortSignal.timeout(10000),
      headers: { "X-Phone-Peer": "127.0.0.1", Origin: page, Authorization: "Bearer " + "a".repeat(64), "Content-Type": "audio/mpeg" } });
    const result = new Promise<number>(resolve => {
      client.on("error", () => resolve(0));
      client.on("response", res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
    });
    client.write("x");
    return { client, result };
  }
  async function send() {
    const { client, result } = start();
    client.end();
    return result;
  }
  try {
    assert.equal(await read(), 503);
    assert.equal(await send(), 503);
    assert.equal(calls, 0);
    await approve();
    const pending = start();
    for (let i = 0; i < 100 && !bytes; i++) await delay(20);
    assert.equal(bytes, 1);
    const old = uploads[0]!;
    assert(old && !old.destroyed);
    await withdraw();
    for (let i = 0; i < 80 && await read() !== 503; i++) await delay(50);
    assert.equal(await read(), 503);
    for (let i = 0; i < 40 && !old.destroyed; i++) await delay(25);
    assert(old.destroyed, "approval loss left the forwarded upload open");
    assert([0, 502, 503].includes(await pending.result));
    const held = calls;
    assert.equal(await send(), 503);
    assert.equal(calls, held);
    await approve();
    assert.equal(await send(), 200);
    assert.equal(uploads.length, 2);
    assert.notEqual(uploads[1], old);
  } finally { await dir.close(); }
}
