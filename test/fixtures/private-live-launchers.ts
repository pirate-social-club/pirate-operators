import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startPrivateLivePeer } from "../../deploy/bee-writer/private-live-peer.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { openAuthor } from "../../deploy/linux/private-live-author-launcher.ts";
import { startPrivatePlayback } from "../../deploy/linux/private-live-launcher.ts";
import { simulatedAuthor, simulatedRight } from "./linux-native-live-author.ts";

export const identityPath = "/pirate-writer/identity";
export const app = "3".repeat(64);
export const identity = { hostInstallationId: "fixture-host", durableScope: "a".repeat(64), generation: 1,
  originalDigest: "b".repeat(64), nodeUrl: "https://reader.invalid", gatewayUrl: "https://gateway.invalid",
  feedOwner: "c".repeat(40), paidOwner: "0x" + "1".repeat(40), hostWallet: "0x" + "2".repeat(40) };
const probe = { probeReference: "d".repeat(64), probeSha256: hash("fixture") };
export const object = (n: number) => "/bzz/" + n.toString(16).padStart(64, "0") + "/";
const batch = "e".repeat(64);
export const upload = (n: number) => "/bzz?name=segment-" + n + ".m4s";
export type Source = (path: string, signal: AbortSignal) => Promise<Response>;

/** The real launchers, the peer and the author's protocol over their sockets.
 * The storage node and the installed records are simulated. */
export async function launchers(t: TestContext, site: typeof identity = identity, bootId = app) {
  const host = new URL(site.nodeUrl).host;
  const parent = process.env.PIRATE_TEST_RUN_PARENT;
  assert(typeof parent === "string" && parent.startsWith("/run/"));
  const root = await mkdtemp(join(parent, "fault-"));
  const scratch = join(root, "app"), directory = join(root, "private-live");
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const node = {
    read: (async () => new Response("piece")) as Source,
    write: (async () => Response.json({ reference: "f".repeat(64) })) as Source,
    health: (async () => Response.json({ status: "ok" })) as (signal: AbortSignal) => Promise<Response>,
  };
  const writes: string[] = [];
  // Each accepted connection starts a fresh reader, as its socket unit does.
  let channel: Socket | undefined, peer: Awaited<ReturnType<typeof startPrivateLivePeer>> | undefined;
  const install = async () => {
    await peer?.close();
    const own = randomBytes(32).toString("hex");
    const raw = JSON.stringify({ ...site, bootId: own });
    await writeFile(join(directory, "reader.json"), raw, { mode: 0o600 });
    peer = await startPrivateLivePeer(directory, raw, async (path, signal) =>
      path === "/bzz/" + probe.probeReference + "/" ? new Response("fixture") : node.read(path, signal));
    return own;
  };
  const control = createServer(socket => {
    channel = socket;
    socket.on("error", () => socket.destroy()).resume();
    void install().then(own => { if (!socket.destroyed) socket.write(own); }, () => socket.destroy());
  });
  await once(control.listen(join(root, "private-live.sock")), "listening");
  const right = join(root, "right"), endpoint = join(root, "author-activation.sock");
  await writeFile(right, simulatedRight, { mode: 0o600 });
  let service: Awaited<ReturnType<typeof simulatedAuthor>> | undefined;
  const startAuthor = async () => {
    service = await simulatedAuthor(endpoint, right, site, async (path, signal) => {
      writes.push(path);
      return node.write(path, signal);
    }, signal => node.health(signal));
  };
  const stopAuthor = async () => { await service?.close(); service = undefined; };
  let connections = 0;
  const author = openAuthor(async () => ({ socket: connect(endpoint).once("connect", () => { connections++; }), check: async () => {} }),
    { ...site, bootId }, {} as Parameters<typeof openAuthor>[2], async () => {});
  const playback = await startPrivatePlayback(scratch, root, bootId, site, probe, author.custody);
  await author.listen(scratch, playback);
  playback.start(t.signal);
  t.after(async () => {
    await Promise.all([author.close(), playback.close()]);
    await stopAuthor();
    await new Promise<void>(resolve => { control.close(() => resolve()); channel?.destroy(); });
    await peer?.close();
    await rm(root, { recursive: true, force: true });
  });
  function call(socket: "live" | "author", method: string, path: string, body?: string, signal?: AbortSignal) {
    return new Promise<{ status: number; body: string; reader?: string; proof?: string }>((resolve, reject) => {
      request({ socketPath: join(scratch, socket + ".sock"), agent: false, method, path, signal, headers: { host,
        ...(body && { "content-type": "video/mp4", "swarm-postage-batch-id": batch, "content-length": String(body.length) }),
      } }, async res => {
        try {
          let text = "";
          for await (const chunk of res) text += chunk;
          resolve({ status: res.statusCode!, body: text, reader: res.headers["x-pirate-reader-lifetime"] as string,
            proof: res.headers["x-pirate-writer-lifetime"] as string });
        } catch (error) { reject(error); }
      }).once("error", reject).end(body);
    });
  }
  const read = (n: number) => call("live", "GET", object(n));
  const send = (n: number, signal?: AbortSignal) => call("author", "POST", upload(n), "segment", signal);
  async function open(socket: "live" | "author", limit = 8000) {
    for (const end = Date.now() + limit; ; await delay(25)) {
      const reply = await call(socket, "HEAD", identityPath);
      if (reply.status === 204) return reply;
      assert.equal(reply.status, 503);
      assert(Date.now() < end, socket + " stayed closed");
    }
  }
  // The identity only proves the author. Its node works once a read gets through.
  async function ready(limit = 8000) {
    for (const end = Date.now() + limit; (await call("author", "GET", "/health")).status !== 200; await delay(25))
      assert(Date.now() < end, "the author stayed away");
  }
  const replaceReader = () => { channel!.destroy(); };
  return { scratch, node, writes, call, read, send, open, ready, startAuthor, stopAuthor, replaceReader, playback,
    connections: () => connections };
}
