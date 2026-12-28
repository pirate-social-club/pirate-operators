/** One connected author at a time. No request may cross a reconnect. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exact, hashJson, object } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { authorPaths, type LiveRecords } from "./web2-live-release.ts";
import { joined, type startPrivatePlayback } from "./private-live-launcher.ts";
import type { PrivateLiveServiceConfig } from "./private-live-service.ts";

type Playback = Awaited<ReturnType<typeof startPrivatePlayback>>;
export type AuthorIdentity = PrivateLiveServiceConfig["identity"];
export interface Operation { method: string; path: string; headers: Record<string, string>; body: string }
export interface Result { status: number; headers: Record<string, string>; body: string }
const maxMedia = 16 * 1024 ** 2, maxFrame = 32 * 1024 ** 2;
const batch = "swarm-postage-batch-id", checkPath = "/pirate-writer/bindings-check";
const proof = "x-pirate-writer-lifetime";
const hex = /^[0-9a-f]{64}$/;

export function allowed(op: Operation, owner: string) {
  exact(object(op), ["method", "path", "headers", "body"]);
  const { method, path, headers, body } = op;
  assert(typeof path === "string" && path.length <= 512 && typeof body === "string");
  assert(/^[a-f0-9]{40}$/.test(owner));
  if (method === "GET" || (method === "POST" && path === checkPath)) {
    exact(object(headers), []);
    assert(!body && (method === "POST" || /^\/(health|readiness|addresses|chainstate|peers|stamps\/[0-9a-f]{64}|chunks\/[0-9a-f]{64}|bzz\/[0-9a-f]{64}\/)$/.test(path) ||
      new RegExp("^/feeds/" + owner + "/[0-9a-f]{64}$").test(path)));
    return 0;
  }
  exact(object(headers), ["content-type", batch]);
  assert(method === "POST" && typeof headers[batch] === "string" && hex.test(headers[batch]));
  const soc = new RegExp("^/soc/" + owner + "/[0-9a-f]{64}[?]sig=[0-9a-f]{130}$").test(path);
  const mime = soc ? "application/octet-stream" :
    /^\/bzz\?name=(init(-r[0-9]+)?|segment-[1-9][0-9]*)\.m4s$/.test(path) ? "video/mp4" :
    /^\/bzz\?name=playlist-[0-9]+\.m3u8$/.test(path) ? "application/vnd.apple.mpegurl" : null;
  assert(mime && headers["content-type"] === mime);
  return soc ? 4104 : maxMedia;
}

export function decode(value: string, limit: number) {
  assert(typeof value === "string" && value.length <= 4 * Math.ceil(limit / 3));
  const bytes = Buffer.from(value, "base64");
  assert(bytes.length <= limit && bytes.toString("base64") === value);
  return bytes;
}

// Both ends enforce the length before allocation, including fragmented headers.
export function framed(socket: Socket, receive: (frame: Record<string, unknown>) => void) {
  let data = Buffer.alloc(4), used = 0, header = true;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => socket.destroy();
  socket.on("error", stop).once("end", stop).once("close", () => clearTimeout(timer));
  socket.on("data", (chunk: Buffer) => {
    try {
      while (chunk.length) {
        if (!timer) timer = setTimeout(stop, 10_000);
        const count = chunk.copy(data, used);
        used += count;
        chunk = chunk.subarray(count);
        if (used !== data.length) continue;
        used = 0;
        if (header) {
          const size = data.readUInt32BE();
          assert(size > 0 && size <= maxFrame);
          data = Buffer.alloc(size);
        } else {
          clearTimeout(timer);
          timer = undefined;
          const raw = new TextDecoder("utf-8", { fatal: true }).decode(data);
          data = Buffer.alloc(4);
          const frame = object(JSON.parse(raw));
          assert(JSON.stringify(frame) === raw);
          receive(frame);
        }
        header = !header;
      }
    } catch { stop(); }
  });
  return (message: object) => {
    const payload = Buffer.from(JSON.stringify(message));
    assert(payload.length <= maxFrame && socket.writable && socket.writableLength + payload.length <= 2 * maxFrame);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(payload.length);
    socket.write(length);
    socket.write(payload);
  };
}

export async function connectAuthor(id: string) {
  const { control, socket: path } = authorPaths(id);
  const inspect = async () => {
    assert(await realpath(path) === path);
    for (const dir of ["/run", dirname(control), control]) {
      const info = await lstat(dir);
      assert(info.isDirectory() && info.uid === 0 && !(info.mode & 0o022));
    }
    const info = await lstat(path);
    assert(info.isSocket() && info.uid === 1000 && process.geteuid!() === 1000 &&
      (info.mode & 0o7777) === 0o600 && info.nlink === 1);
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    assert(mounts.split("\n").some(line => {
      const fields = line.split(" ");
      return fields[4] === control && fields[5]?.split(",").includes("ro");
    }));
    return [info.dev, info.ino, info.ctimeMs].join("/");
  };
  const pinned = await inspect();
  return { socket: connect(path), check: async () => { assert(await inspect() === pinned); } };
}

type Connection = Awaited<ReturnType<typeof connectAuthor>>;

/** One connected author process, until it is lost. */
function openChannel({ socket, check }: Connection, bootId: string) {
  const lost = new AbortController(), operations = new Set<Promise<unknown>>();
  let serial = 0, nonce = "", left = () => {};
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const fail = () => {
    channel.ready = false;
    socket.destroy();
    lost.abort();
    left();
    for (const request of pending.values()) request.reject(Error("private_live_author_lost"));
    pending.clear();
  };
  socket.once("close", fail);
  const send = framed(socket, frame => {
    exact(frame, ["id", "nonce", "result"]);
    assert(typeof frame.id === "number" && typeof frame.nonce === "string" && hex.test(frame.nonce));
    const slot = pending.get(frame.id);
    assert(slot && (nonce ? frame.nonce === nonce : frame.id === 1 && frame.nonce !== bootId));
    nonce = frame.nonce;
    pending.delete(frame.id);
    slot.resolve(frame.result);
  });
  // After a failed or cancelled operation the author takes no other until it
  // has answered ready again. Its whole channel stays.
  const unready = () => { channel.ready = false; left(); };
  async function call(command: string, args: unknown, signal = AbortSignal.timeout(10_000)) {
    signal.throwIfAborted();
    lost.signal.throwIfAborted();
    const id = ++serial;
    assert(pending.size < 64);
    const reply = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
    // An interrupted action must never be resumed. Keep the channel for
    // reader custody checks and for the next action.
    const abort = () => {
      if (command !== "operation") return fail();
      unready();
      void call("cancel", id).catch(fail);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      send({ id, nonce, command, args });
      return await reply;
    } finally {
      pending.delete(id);
      signal.removeEventListener("abort", abort);
    }
  }
  const channel = {
    ready: false, signal: lost.signal, check, call, fail,
    async operation(op: Operation, signal: AbortSignal) {
      const result = call("operation", op, signal);
      operations.add(result);
      try {
        const answer = await result as Result | null;
        if (!answer) unready();
        return answer;
      } finally { operations.delete(result); }
    },
    /** Ask until the author can work, then wait until it no longer can. */
    async attend(lifetime: string, worked: () => void) {
      while (!lost.signal.aborted) {
        // The author gives its node 5 s, and closes a check that hangs for 21 s.
        if (await call("ready", null, AbortSignal.timeout(25_000)) !== lifetime) {
          await delay(1000, undefined, { signal: lost.signal });
          continue;
        }
        lost.signal.throwIfAborted();
        const away = new Promise<void>(resolve => { left = resolve; });
        channel.ready = true;
        worked();
        await away;
        // A failure ends the author's other actions too. Let each settle
        // before asking, so that a late one cannot undo the new answer.
        await Promise.allSettled(operations);
      }
    },
  };
  return channel;
}
type Channel = ReturnType<typeof openChannel>;

/** Never waits for the author. While it, the proxy or the node is away, Live
 * is refused and the rest of the site stays open. No request may cross from
 * one connection to the next, and each connection verifies all records again. */
export function openAuthor(connection: () => Promise<Connection>,
  identity: AuthorIdentity & { bootId: string }, records: LiveRecords, current: () => Promise<void>) {
  const lifetime = hashJson({ ...identity, role: "author" });
  const stopped = new AbortController();
  let playback: Playback | undefined, active: Channel | undefined, worker: Promise<void> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  const stop = () => {
    stopped.abort();
    active?.fail();
    playback?.retire();
  };
  async function verified(channel: Channel) {
    await channel.check();
    assert(await channel.call("custody", null) === lifetime);
    channel.signal.throwIfAborted();
  }
  /** False while the author is away. A change of the site's own records is
   * final for this boot and rejects. */
  const custody = joined(async () => {
    try {
      stopped.signal.throwIfAborted();
      await current();
    } catch { stop(); throw Error("private_live_custody_changed"); }
    const channel = active;
    if (!channel) return false;
    try { await verified(channel); } catch { channel.fail(); }
    return active === channel && !channel.signal.aborted;
  });

  async function supervise() {
    let backoff = 250;
    while (!stopped.signal.aborted) {
      let channel: Channel | undefined;
      try {
        channel = openChannel(await connection(), identity.bootId);
        stopped.signal.addEventListener("abort", channel.fail, { once: true });
        stopped.signal.throwIfAborted();
        assert(await channel.call("bind", { records, bootId: identity.bootId }, AbortSignal.timeout(60_000)) === lifetime);
        await verified(channel);
        active = channel;
        await channel.attend(lifetime, () => { backoff = 250; });
      } catch {
        // Not installed yet, refused, or lost. Only a new connection can help.
      } finally {
        active = undefined;
        if (channel) {
          channel.fail();
          stopped.signal.removeEventListener("abort", channel.fail);
          playback?.renew();
        }
      }
      await delay(backoff, undefined, { signal: stopped.signal }).catch(() => {});
      backoff = Math.min(10_000, backoff * 2);
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("connection", "close");
    res.setHeader("cache-control", "no-store");
    const refuse = (status: number) => res.writeHead(status, { "content-length": "0" }).end();
    const { method = "", url: path = "", headers: h } = req;
    const head = method === "HEAD" && path === "/pirate-writer/identity";
    if (h.host !== new URL(identity.nodeUrl).host || Object.entries(req.headersDistinct).some(([k, v]) =>
      v?.length !== 1 || !["host", "accept", "accept-encoding", "user-agent", "connection", "content-length",
        "content-type", batch, "transfer-encoding"].includes(k))) return refuse(400);
    const op: Operation = { method, path, headers: {}, body: "" };
    for (const k of ["content-type", batch]) if (h[k] !== undefined) op.headers[k] = String(h[k]);
    try {
      if (head) exact(op.headers, []);
      const limit = head ? 0 : allowed(op, identity.feedOwner);
      const size = Number(h["content-length"] ?? 0);
      assert(Number.isSafeInteger(size) && size >= 0 && size <= limit);
      assert(!h["transfer-encoding"] || (limit && h["transfer-encoding"] === "chunked" && !h["content-length"]));
      const chunks: Buffer[] = [];
      let count = 0;
      for await (const chunk of req) {
        count += chunk.length;
        assert(count <= limit);
        chunks.push(chunk);
      }
      assert(req.complete && !req.rawTrailers.length && (!limit || count > 0) && (h["transfer-encoding"] || count === size));
      op.body = Buffer.concat(chunks).toString("base64");
    } catch { return refuse(403); }
    // This request belongs to one checked reader and one author connection.
    const reader = playback?.reader(), channel = active;
    if (res.destroyed || !reader || !channel) return refuse(503);
    // The identity proves the installed author, not that its node works. A
    // host's heartbeat, upload and End need no more, so that a node which is
    // away for a while cannot end a Live on air.
    if (!head && !channel.ready) return refuse(503);
    const cancel = new AbortController();
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    const signal = AbortSignal.any([cancel.signal, reader.signal, channel.signal, AbortSignal.timeout(head ? 1500 : 20_000)]);
    const check = async () => {
      signal.throwIfAborted();
      await reader.check(signal);
      assert(await custody());
      await reader.check(signal);
      signal.throwIfAborted();
      assert(active === channel && playback?.reader() === reader);
    };
    try {
      await check();
      if (head) return res.writeHead(204, { [proof]: lifetime }).end();
      // Another operation can have failed during these checks. Nothing waits
      // between here and sending. A later failure cannot take this answer.
      assert(channel.ready);
      const result = await channel.operation(op, signal);
      assert(result);
      exact(object(result), ["status", "headers", "body"]);
      const bytes = decode(result.body, maxMedia);
      await check();
      res.writeHead(result.status, { ...result.headers, [proof]: lifetime, "content-length": String(bytes.length) }).end(bytes);
    } catch {
      // Without a proof, a lost reply stays uncertain. The journal reads back
      // before it repeats. The next request starts afresh.
      if (!res.destroyed && !res.headersSent) refuse(503);
    }
  }
  return {
    custody,
    async listen(boot: string, supervisor: Playback) {
      playback = supervisor;
      const path = join(boot, "author.sock");
      assert(Buffer.byteLength(path) <= 107, "private_live_runtime_path");
      await privateDirectory(boot);
      server = createServer({ maxHeaderSize: 16384, requestTimeout: 20_000, connectionsCheckingInterval: 1000 },
        (req, res) => { void serve(req, res).catch(() => res.destroy()); });
      server.maxHeadersCount = 0;
      server.maxConnections = 16;
      server.maxRequestsPerSocket = 1;
      server.setTimeout(21_000, s => s.destroy());
      server.on("checkContinue", (_, res) => res.writeHead(417, { connection: "close" }).end());
      server.on("error", stop);
      await once(server.listen(path), "listening");
      await chmod(path, 0o600);
      const info = await lstat(path);
      assert(info.isSocket() && info.uid === process.getuid!() && (info.mode & 0o7777) === 0o600);
      worker = supervise();
    },
    async close() {
      stop();
      await worker;
      if (server?.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    },
  };
}
