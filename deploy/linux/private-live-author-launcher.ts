/** One connected stream per serve boot. No request may cross a reconnect. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { exact, hashJson, object } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { authorPaths, type LiveRecords } from "./web2-live-release.ts";
import type { startPrivatePlayback } from "./private-live-launcher.ts";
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

export async function openAuthor(connection: Awaited<ReturnType<typeof connectAuthor>>,
  identity: AuthorIdentity & { bootId: string }, records: LiveRecords, current: () => Promise<void>) {
  const { socket } = connection;
  const lifetime = hashJson({ ...identity, role: "author" });
  const stopped = new AbortController();
  let serial = 0, nonce = "";
  let playback: Playback | undefined, pair: ReturnType<Playback["reader"]>;
  let server: ReturnType<typeof createServer> | undefined;
  let withdrawn = false, ready = false;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const fail = () => {
    socket.destroy();
    stopped.abort();
    for (const request of pending.values()) request.reject(Error("private_live_custody_changed"));
    pending.clear();
    playback?.retire();
  };
  socket.once("close", fail);
  const send = framed(socket, frame => {
    exact(frame, ["id", "nonce", "result"]);
    assert(typeof frame.id === "number" && typeof frame.nonce === "string" && hex.test(frame.nonce));
    const slot = pending.get(frame.id);
    assert(slot && (nonce ? frame.nonce === nonce : frame.id === 1 && frame.nonce !== identity.bootId));
    nonce = frame.nonce;
    pending.delete(frame.id);
    slot.resolve(frame.result);
  });
  async function call(command: string, args: unknown, signal = AbortSignal.timeout(10_000)) {
    signal.throwIfAborted();
    stopped.signal.throwIfAborted();
    const id = ++serial;
    assert(pending.size < 64);
    const reply = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
    // An interrupted action must never be resumed. Keep the channel for
    // reader custody checks, even if the reader is being replaced.
    const abort = () => {
      if (command !== "operation") return fail();
      withdrawn = true;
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
  const custody = async () => {
    try {
      await current();
      await connection.check();
      assert(await call("custody", null) === lifetime);
      stopped.signal.throwIfAborted();
    } catch { fail(); throw Error("private_live_custody_changed"); }
  };
  try {
    assert(await call("bind", { records, bootId: identity.bootId }, AbortSignal.timeout(60_000)) === lifetime);
    await custody();
  } catch { fail(); throw Error("private_live_custody_changed"); }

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
    const reader = playback?.reader();
    if (res.destroyed || !reader || withdrawn || !ready || (pair && pair !== reader)) return refuse(503);
    const cancel = new AbortController();
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    const signal = AbortSignal.any([cancel.signal, reader.signal, stopped.signal, AbortSignal.timeout(head ? 1500 : 20_000)]);
    const check = async () => {
      signal.throwIfAborted();
      await reader.check(signal);
      await custody();
      await reader.check(signal);
      signal.throwIfAborted();
      assert(!withdrawn && playback?.reader() === reader && (!pair || pair === reader));
    };
    try {
      await check();
      if (!pair) {
        pair = reader;
        reader.signal.addEventListener("abort", () => { withdrawn = true; }, { once: true });
      }
      if (head) return res.writeHead(204, { [proof]: lifetime }).end();
      const result = await call("operation", op, signal) as Result;
      assert(result && !withdrawn);
      exact(object(result), ["status", "headers", "body"]);
      const bytes = decode(result.body, maxMedia);
      await check();
      res.writeHead(result.status, { ...result.headers, [proof]: lifetime, "content-length": String(bytes.length) }).end(bytes);
    } catch {
      if (pair && !cancel.signal.aborted) withdrawn = true;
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
      server.on("error", fail);
      await once(server.listen(path), "listening");
      await chmod(path, 0o600);
      const info = await lstat(path);
      assert(info.isSocket() && info.uid === process.getuid!() && (info.mode & 0o7777) === 0o600);
      void call("ready", null).then(value => { ready = value === lifetime; }, fail);
    },
    async close() {
      fail();
      if (server?.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    },
  };
}
