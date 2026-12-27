// Disabled Linux trial. The caller supplies a verified installation snapshot
// and a local playback source. There is no URL fetcher or launch entry point.
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync,
  openSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { exact, hashJson, object } from "../../packages/community/common.ts";

type Playback = (path: string, signal: AbortSignal) => Promise<Response>;

function snapshot(raw: string) {
  assert(typeof raw === "string" && raw.length <= 16_384);
  const installed = object(JSON.parse(raw));
  exact(installed, ["bootId", "generation", "originalDigest", "feedOwner", "hostInstallationId",
    "durableScope", "nodeUrl", "gatewayUrl", "paidOwner", "hostWallet"]);
  const { generation, hostInstallationId, paidOwner, hostWallet, feedOwner } = installed;
  assert(typeof generation === "number" && Number.isSafeInteger(generation) && generation > 0);
  assert(typeof hostInstallationId === "string" && hostInstallationId.trim() && !/[\x00-\x1f\x7f]/.test(hostInstallationId));
  for (const word of [installed.bootId, installed.originalDigest, installed.durableScope])
    assert(typeof word === "string" && /^[0-9a-f]{64}$/.test(word));
  for (const address of [paidOwner, hostWallet])
    assert(typeof address === "string" && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(address));
  assert(hostWallet !== paidOwner && typeof feedOwner === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(feedOwner));
  function endpoint(value: unknown) {
    assert(typeof value === "string" && value.length <= 2048 && !/[\x00-\x20\x7f?#\\]/.test(value));
    const url = new URL(value);
    assert(url.protocol === "https:" && url.hostname && !url.username && !url.password);
    return url;
  }
  const writer = endpoint(installed.nodeUrl);
  assert(writer.origin === installed.nodeUrl);
  endpoint(installed.gatewayUrl);
  return { host: writer.host, feed: new RegExp("^/feeds/" + feedOwner + "/[a-f0-9]{64}$"), lifetime: hashJson(installed) };
}

function refuse(res: ServerResponse, status: number) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-length": "0" }).end();
}

// Match the writer proxy's response limits and refusal semantics. Do not
// forward arbitrary headers or a declared length that could signal early EOF.
async function relay(reply: Response, res: ServerResponse, signal: AbortSignal, feed: boolean, limit: number) {
  const { status, headers, body } = reply;
  if (reply.redirected || status !== 200 || !body) {
    const refused = !reply.redirected && [400, 401, 403, 404, 409, 413, 416, 429, 503].includes(status);
    return refuse(res, refused ? status : 502);
  }
  const declared = headers.get("content-length");
  if ((headers.get("content-encoding") ?? "identity") !== "identity" ||
      (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit))) return refuse(res, 502);
  const out: Record<string, string> = { "content-type": "application/octet-stream" };
  if (feed) {
    for (const name of ["swarm-feed-index", "swarm-feed-index-next"]) {
      const index = headers.get(name);
      if (!index || !/^[a-f0-9]{16}$/.test(index)) return refuse(res, 502);
      out[name] = index;
    }
  }
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > limit || (declared !== null && total > Number(declared))) return refuse(res, 502);
      if (!res.headersSent) res.writeHead(200, out);
      if (!res.write(value)) await once(res, "drain", { signal });
    }
    if (declared !== null && total !== Number(declared)) return refuse(res, 502);
    if (!res.headersSent) res.writeHead(200, out);
    res.end();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function listener(identity: ReturnType<typeof snapshot>, read: Playback, owned: () => boolean) {
  let active = 0;
  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("x-pirate-writer-lifetime", identity.lifetime);
    res.setHeader("cache-control", "no-store");
    res.setHeader("connection", "close");
    if (!owned()) return refuse(res, 503);
    const { headers, method, url = "" } = req;
    if (headers.host !== identity.host || (headers["content-length"] ?? "0") !== "0" ||
        Object.entries(req.headersDistinct).some(([name, values]) => values?.length !== 1 ||
          !["host", "connection", "content-length", "accept", "accept-encoding", "user-agent"].includes(name)))
      return refuse(res, 400);
    if (method === "HEAD" && url === "/pirate-writer/identity") {
      res.writeHead(204).end();
      return;
    }
    if (method !== "GET") return refuse(res, 405);
    const media = /^\/bzz\/[a-f0-9]{64}\/$/.test(url), feed = identity.feed.test(url);
    if (!media && !feed && !/^\/chunks\/[a-f0-9]{64}$/.test(url)) return refuse(res, 403);
    if (active >= 16) return refuse(res, 429);
    active++;
    const controller = new AbortController();
    // Release the slot even when a source ignores its signal before headers.
    const abandoned = Promise.withResolvers<undefined>();
    const cancel = () => { controller.abort(); abandoned.resolve(undefined); };
    res.once("close", cancel);
    // The reader shares 8.1 seconds across overlapping feed/slot attempts.
    const timer = setTimeout(() => { cancel(); refuse(res, 504); }, media ? 4_000 : 8_100);
    let reply: Response | undefined;
    try {
      const pending = read(url, controller.signal);
      reply = await Promise.race([pending, abandoned.promise]);
      if (!reply) {
        void pending.then(late => late.body?.cancel()).catch(() => {});
        return;
      }
      if (controller.signal.aborted) return;
      if (!owned()) return refuse(res, 503);
      await relay(reply, res, controller.signal, feed, (media ? 16 : 1) * 1024 * 1024);
    } finally {
      clearTimeout(timer);
      res.off("close", cancel);
      if (reply?.body && !reply.body.locked) void reply.body.cancel().catch(() => {});
      active--;
    }
  }
  const server = createServer({ maxHeaderSize: 16_384 }, (req, res) => {
    void serve(req, res).catch(() => refuse(res, 502));
  });
  function rejectExpectation(_req: IncomingMessage, res: ServerResponse) {
    res.setHeader("x-pirate-writer-lifetime", identity.lifetime);
    res.setHeader("connection", "close");
    refuse(res, 417);
  }
  server.on("checkContinue", rejectExpectation);
  server.on("checkExpectation", rejectExpectation);
  return server;
}

// Node unlinks its listen path unconditionally on close. Listen under a
// disposable directory, then publish a hard link without replacing anything.
// Keep both directory descriptors pinned until libuv has closed the listener.
// One service owns a fresh, unpreserved RuntimeDirectory per start. Only the
// manager removes crash residue, after the previous process is gone.
export async function startPrivateLivePeer(directory: string, raw: string, read: Playback) {
  const identity = snapshot(raw);
  assert(process.platform === "linux" && typeof read === "function" && realpathSync(directory) === directory);
  const name = "community-live-writer.sock";
  assert(Buffer.byteLength(join(directory, name)) <= 107);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const root = openSync(directory, flags);
  const base = "/proc/self/fd/" + root;
  const socket = join(base, name);
  let bound: BigIntStats | undefined;
  function owned(path = socket) {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return !!bound && !!current && current.dev === bound.dev && current.ino === bound.ino;
  }
  const server = listener(identity, read, owned);
  let staging: string | undefined, fd: number | undefined;
  let published = false, closing: Promise<void> | undefined;
  async function stop() {
    if (server.listening) {
      const stopped = once(server, "close");
      server.close();
      server.closeAllConnections();
      await stopped;
    }
    if (fd !== undefined) closeSync(fd);
    try { if (staging) rmdirSync(staging); } finally { closeSync(root); }
  }
  function close() {
    if (closing) return closing;
    // Starters can only add a missing link. Until its owner removes it,
    // no cooperating starter can replace it between the check and unlink.
    try {
      if (published && owned()) unlinkSync(socket);
    } catch (error) {
      // Keep serving and allow another close attempt.
      return Promise.reject(error);
    }
    return closing = stop();
  }
  try {
    const info = fstatSync(root);
    assert(info.uid === process.geteuid!() && (info.mode & 0o777) === 0o700);
    staging = mkdtempSync(join(base, ".live-"));
    fd = openSync(staging, flags);
    const path = "/proc/self/fd/" + fd + "/peer";
    await once(server.listen(path), "listening");
    chmodSync(path, 0o600);
    bound = lstatSync(path, { bigint: true });
    assert(bound.isSocket() && bound.uid === BigInt(info.uid) && (bound.mode & 0o777n) === 0o600n);
    linkSync(path, socket);
    published = true;
    assert(owned(path));
    unlinkSync(path);
    rmdirSync(staging);
    staging = undefined;
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
