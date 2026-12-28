// Ways in which one fault could cost a paid Live, or the whole site:
// - a slow, failed or cut read closes the reader for every viewer;
// - one failed or cancelled upload withdraws the author until a restart;
// - a new reader, or a new author connection, is never accepted;
// - a missing author, or a node that accepts and never answers, is final;
// - a burst of viewers loses connections, or overruns the author's 32 places.
// The sockets, both launchers, the peer and the author's protocol are real.
// The storage node and the installed records are simulated.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startPrivateLivePeer } from "../deploy/bee-writer/private-live-peer.ts";
import { hash } from "../deploy/linux/backend-state.ts";
import { openAuthor } from "../deploy/linux/private-live-author-launcher.ts";
import { startPrivatePlayback } from "../deploy/linux/private-live-launcher.ts";
import { hashJson } from "../packages/community/common.ts";
import { simulatedAuthor, simulatedRight } from "./fixtures/linux-native-live-author.ts";

const host = "reader.invalid", identityPath = "/pirate-writer/identity";
const identity = { hostInstallationId: "fixture-host", durableScope: "a".repeat(64), generation: 1,
  originalDigest: "b".repeat(64), nodeUrl: "https://" + host, gatewayUrl: "https://gateway.invalid",
  feedOwner: "c".repeat(40), paidOwner: "0x" + "1".repeat(40), hostWallet: "0x" + "2".repeat(40) };
const app = "3".repeat(64), probe = { probeReference: "d".repeat(64), probeSha256: hash("fixture") };
const object = (n: number) => "/bzz/" + n.toString(16).padStart(64, "0") + "/";
const batch = "e".repeat(64), upload = (n: number) => "/bzz?name=segment-" + n + ".m4s";
type Source = (path: string, signal: AbortSignal) => Promise<Response>;

async function fixture(t: TestContext) {
  const parent = process.env.PIRATE_TEST_RUN_PARENT;
  assert(typeof parent === "string" && parent.startsWith("/run/"));
  const root = await mkdtemp(join(parent, "fault-"));
  const scratch = join(root, "app"), directory = join(root, "private-live");
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const node = {
    read: (async () => new Response("piece")) as Source,
    write: (async () => Response.json({ reference: "f".repeat(64) })) as Source,
    health: async () => Response.json({ status: "ok" }),
  };
  const writes: string[] = [];
  // Each accepted connection starts a fresh reader, as its socket unit does.
  let channel: Socket | undefined, peer: Awaited<ReturnType<typeof startPrivateLivePeer>> | undefined;
  const install = async () => {
    await peer?.close();
    const bootId = randomBytes(32).toString("hex");
    const raw = JSON.stringify({ ...identity, bootId });
    await writeFile(join(directory, "reader.json"), raw, { mode: 0o600 });
    peer = await startPrivateLivePeer(directory, raw, async (path, signal) =>
      path === "/bzz/" + probe.probeReference + "/" ? new Response("fixture") : node.read(path, signal));
    return bootId;
  };
  const control = createServer(socket => {
    channel = socket;
    socket.on("error", () => socket.destroy()).resume();
    void install().then(bootId => { if (!socket.destroyed) socket.write(bootId); }, () => socket.destroy());
  });
  await once(control.listen(join(root, "private-live.sock")), "listening");
  const right = join(root, "right"), endpoint = join(root, "author-activation.sock");
  await writeFile(right, simulatedRight, { mode: 0o600 });
  let service: Awaited<ReturnType<typeof simulatedAuthor>> | undefined;
  const startAuthor = async () => {
    service = await simulatedAuthor(endpoint, right, identity, async (path, signal) => {
      writes.push(path);
      return node.write(path, signal);
    }, () => node.health());
  };
  const stopAuthor = async () => { await service?.close(); service = undefined; };
  const author = openAuthor(async () => ({ socket: connect(endpoint), check: async () => {} }),
    { ...identity, bootId: app }, {} as Parameters<typeof openAuthor>[2], async () => {});
  const playback = await startPrivatePlayback(scratch, root, app, identity, probe, author.custody);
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
  const replaceReader = () => { channel!.destroy(); };
  return { node, writes, call, read, send, open, startAuthor, stopAuthor, replaceReader, playback };
}

test("a slow, failed or cut read ends alone", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.startAuthor();
  await f.open("author");
  const before = await f.open("live"), reader = f.playback.reader();
  // The first never answers: the peer gives up after four seconds. The
  // second breaks off after its headers have left.
  const faults: [string, Source][] = [
    ["slow", (_, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Error()), { once: true }))],
    ["cut", async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1)); c.error(Error()); } }))],
    ["failed", async () => { throw Error("node reply lost"); }],
    ["refused", async () => new Response(null, { status: 503 })],
    ["gateway", async () => new Response(null, { status: 504 })],
  ];
  f.node.read = (path, signal) => faults[Number(path.at(-2))]?.[1](path, signal) ?? Promise.resolve(new Response("piece"));
  const replies = await Promise.all(faults.map((_, i) => f.read(i)));
  assert.deepEqual(replies.map(r => r.status), faults.map(() => 503));
  assert.equal(replies[4]!.reader, before.reader, "a refusal keeps the reader's proof");
  await delay(200);
  assert.equal(f.playback.reader(), reader);
  assert.deepEqual(await f.read(9), { ...before, status: 200, body: "piece" });
  assert.equal((await f.send(1)).status, 200);
});

test("one failed or cancelled upload fails alone and is never repeated here", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.startAuthor();
  const live = await f.open("live"), proof = (await f.open("author")).proof;
  assert.equal(proof, hashJson({ ...identity, bootId: app, role: "author" }));
  const answer = f.node.write;
  f.node.write = async () => { throw Error("reply lost"); };
  const lost = await f.send(1);
  // Without proof the journal cannot take this for a refusal.
  assert.deepEqual([lost.status, lost.proof], [503, undefined]);
  f.node.write = answer;
  assert.equal((await f.open("author")).proof, proof);
  assert.deepEqual([(await f.send(2)).status, (await f.send(1)).status], [200, 200]);

  const entered = Promise.withResolvers<void>(), leave = new AbortController();
  f.node.write = (_, signal) => new Promise((_resolve, reject) => {
    entered.resolve();
    signal.addEventListener("abort", () => reject(Error()), { once: true });
  });
  const left = assert.rejects(f.send(3, leave.signal));
  await entered.promise;
  leave.abort();
  await left;
  f.node.write = answer;
  await f.open("author");
  assert.equal((await f.send(4)).status, 200);
  assert.deepEqual(f.writes, [1, 2, 1, 3, 4].map(upload));
  assert.deepEqual(await f.open("live"), live, "viewers kept their reader");
});

test("a new reader and a new author connection each take over the same boot", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.startAuthor();
  const first = await f.open("live"), author = await f.open("author");
  f.replaceReader();
  while (f.playback.reader()) await delay(5);
  const second = await f.open("live");
  assert.notEqual(second.reader, first.reader);
  assert.equal(second.proof, first.proof);
  assert.deepEqual(await f.open("author"), author);
  assert.equal((await f.send(1)).status, 200);
  await f.stopAuthor();
  for (const socket of ["live", "author"] as const)
    assert.equal((await f.call(socket, "HEAD", identityPath)).status, 503);
  await f.startAuthor();
  assert.deepEqual(await f.open("author", 12_000), author);
  assert.equal((await f.open("live", 12_000)).proof, first.proof);
  assert.equal((await f.send(2)).status, 200);
});

test("Live opens by itself after a missing author and a node that never answers", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  await delay(300);
  assert.equal((await f.call("author", "HEAD", identityPath)).status, 503);
  assert.equal((await f.read(1)).status, 503);
  let asked = 0;
  f.node.health = () => { asked++; return new Promise(() => {}); };
  await f.startAuthor();
  // Viewers do not need the node's health check, only the author's records.
  await f.open("live");
  while (!asked) await delay(25);
  assert.equal((await f.send(1)).status, 503);
  assert.deepEqual(f.writes, []);
  f.node.health = async () => Response.json({ status: "ok" });
  // The author itself gives up the silent check after 21 seconds.
  await f.open("author", 35_000);
  assert.equal((await f.send(1)).status, 200);
});

test("a burst of viewers keeps every connection, the reader and the author", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.startAuthor();
  await f.open("author");
  const before = await f.open("live");
  let active = 0, most = 0;
  f.node.read = async () => {
    most = Math.max(most, ++active);
    await delay(300);
    active--;
    return new Response("piece");
  };
  const burst = await Promise.all([
    ...Array.from({ length: 100 }, (_, i) => f.read(i)),
    ...Array.from({ length: 100 }, () => f.call("live", "HEAD", identityPath)),
    ...Array.from({ length: 16 }, (_, i) => f.send(i + 1)),
  ]);
  const reads = burst.slice(0, 100), heads = burst.slice(100, 200), sent = burst.slice(200);
  assert(reads.every(r => [200, 429].includes(r.status) && r.reader === before.reader));
  assert(reads.filter(r => r.status === 200).length >= 16 && most <= 16);
  assert(heads.every(r => r.status === 204) && sent.every(r => r.status === 200));
  assert.deepEqual(await f.open("live"), before);
});
