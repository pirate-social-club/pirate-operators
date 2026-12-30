/** Single-use socket activation. The bearer stays inside this process. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { request } from "node:http";
import { connect, Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exact, hashJson, object } from "../../packages/community/common.ts";
import { hash } from "../linux/backend-state.ts";
import { canonicalDigest } from "../linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../linux/installed-release.ts";
import { allowed, decode, framed, type AuthorIdentity, type Operation, type Result } from "../linux/private-live-author-launcher.ts";
import { checkWriter, isolated, verifyLiveRecords, type Installation } from "../linux/private-live-installed.ts";
import { authorUid } from "../linux/private-live-service.ts";
import { authorPaths, selectsPaidLive, type LiveRecords } from "../linux/web2-live-release.ts";
import { WRITER_PORT } from "../linux/writer-ingress.ts";

export function writerRight(path: string, uid: number, digest: string) {
  let pinned: string | undefined;
  return async () => {
    assert(await realpath(path) === path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const identity = async () => {
        const info = await file.stat({ bigint: true }), here = await lstat(path, { bigint: true });
        assert(info.isFile() && info.uid === BigInt(uid) && info.nlink === 1n && (info.mode & 0o7777n) === 0o600n &&
          info.size >= 32n && info.size <= 1026n && here.ino === info.ino && here.dev === info.dev);
        return [info.dev, info.ino, info.ctimeNs, info.size].join("/");
      };
      const observed = await identity();
      assert(!pinned || observed === pinned);
      const data = Buffer.alloc(1027);
      const count = (await file.read(data)).bytesRead;
      const value = data.toString("latin1", 0, count).replace(/\r?\n$/, "");
      data.fill(0);
      assert(/^[\x21-\x7e]{32,1024}$/.test(value) && hash(value) === digest && await identity() === observed);
      pinned ??= observed;
      assert(pinned === observed);
      return value;
    } finally { await file.close(); }
  };
}

interface Peer {
  identity: AuthorIdentity;
  custody(): Promise<void>;
  forward(op: Operation, signal: AbortSignal): Promise<Response>;
}

async function result(op: Operation, response: Response): Promise<Result> {
  // A read that the node did not answer is complete. After an upload the same
  // answer proves nothing, because the node can have stored it.
  const status = op.method === "GET" && [502, 504].includes(response.status) ? 503 : response.status;
  assert(!response.redirected && !response.headers.has("content-encoding"));
  const limit = op.path.startsWith("/bzz/") ? 16 * 1024 ** 2 : 1024 ** 2;
  const chunks: Uint8Array[] = [];
  let count = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      count += value.length;
      assert(count <= limit);
      chunks.push(value);
    }
  }
  const bytes = Buffer.concat(chunks);
  assert(!response.headers.has("content-length") || Number(response.headers.get("content-length")) === count);
  const headers: Record<string, string> = {};
  if (!response.ok) {
    assert([400, 401, 403, 404, 409, 413, 416, 429, 503].includes(status) && !count);
  } else {
    const upload = op.method === "POST" && op.body !== "";
    assert(count && (status === 200 || (upload && status === 201)));
    const binary = /^\/(feeds|chunks|bzz)\//.test(op.path);
    headers["content-type"] = binary ? "application/octet-stream" : "application/json";
    if (!binary) {
      const data = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (upload) {
        exact(data, ["reference"]);
        assert(typeof data.reference === "string" && /^[a-f0-9]{64}$/.test(data.reference));
      } else if (op.method === "POST") {
        exact(data, ["schema", "writable"]);
        assert(data.schema === "pirate.bee-proxy-bindings-check/1" && data.writable === true);
      }
    }
    if (op.path.startsWith("/feeds/")) for (const name of ["swarm-feed-index", "swarm-feed-index-next"]) {
      const value = response.headers.get(name);
      assert(value && /^[0-9a-f]{16}$/.test(value));
      headers[name] = value;
    }
  }
  return { status, headers, body: bytes.toString("base64") };
}

/** `installed` checks all that needs no record. Setup asks for it before the site has any. */
export function serveAuthor(socket: Socket, admit: (records: LiveRecords) => Promise<Peer>, installed: () => Promise<unknown>, refused = () => {}) {
  const nonce = randomBytes(32).toString("hex");
  const end = new AbortController();
  const operations = new Map<number, AbortController>();
  let peer: Peer | undefined, lifetime = "", last = 0, active = 0, ready = false;
  const stop = () => { end.abort(); socket.destroy(); };
  const first = setTimeout(stop, 10_000);
  socket.once("close", () => { clearTimeout(first); stop(); });
  const send = framed(socket, message => {
    exact(message, ["id", "nonce", "command", "args"]);
    const { id, command, args } = message;
    assert(typeof id === "number" && id === ++last && message.nonce === (id === 1 ? "" : nonce) && ++active <= 32);
    const timeout = setTimeout(stop, id === 1 ? 60_000 : 21_000);
    const run = async () => {
      if (id === 1) {
        clearTimeout(first);
        if (command === "check") {
          assert(args === null);
          await installed();
          return "installed";  // No peer, so this connection can do nothing else.
        }
        assert(command === "bind");
        const data = object(args);
        exact(data, ["records", "bootId"]);
        assert(typeof data.bootId === "string" && /^[0-9a-f]{64}$/.test(data.bootId) && data.bootId !== nonce);
        const verified = await admit(data.records as LiveRecords);
        await verified.custody();
        lifetime = hashJson({ ...verified.identity, bootId: data.bootId, role: "author" });
        peer = verified;
        return lifetime;
      }
      if (command === "cancel") {
        assert(peer && typeof args === "number" && Number.isSafeInteger(args) && args > 1 && args < last);
        operations.get(args)?.abort();
        return null;
      }
      assert(peer && (command === "operation" || args === null));
      const cancel = new AbortController();
      if (command === "operation") operations.set(id, cancel);
      try {
        await peer.custody();
        if (command === "custody") return lifetime;
        assert(command === "ready" || command === "operation");
        const op = command === "ready" ? { method: "GET", path: "/health", headers: {}, body: "" } : args as Operation;
        const size = allowed(op, peer.identity.feedOwner);
        assert(!size || decode(op.body, size).length > 0);
        if (command === "operation" && !ready) return null;
        // A node that accepts and never answers is not ready. The channel stays.
        const signal = AbortSignal.any([end.signal, cancel.signal, ...(command === "ready" ? [AbortSignal.timeout(5000)] : [])]);
        let reply: Result | undefined;
        try {
          signal.throwIfAborted();
          reply = await result(op, await peer.forward(op, signal));
        } catch {
          // Only an authenticated complete response can carry a proof. A failure ends this operation alone.
        }
        await peer.custody();
        if (command === "ready") {
          ready = !signal.aborted && reply?.status === 200;
          return ready ? lifetime : null;
        }
        return signal.aborted ? null : reply ?? null;
      } finally {
        // Detach this operation's AbortSignal.any from the connection-wide end.signal.
        cancel.abort();
      }
    };
    void run().then(result => send({ id, nonce, result })).catch(() => {
      if (id === 1 && !socket.destroyed) refused();
      stop();
    }).finally(() => {
      clearTimeout(timeout);
      operations.delete(id);
      active--;
    });
  });
}

const acceptWaitMs = 1000, acceptPollMs = 10;
const decimal = /^(?:0|[1-9][0-9]*)$/, positive = /^[1-9][0-9]*$/;
const address = (port: number) => "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");

async function writerProxyUid() {
  const accounts = (await readFile("/etc/passwd", "utf8")).split("\n").filter(row => row.startsWith("pirate-writer-proxy:"));
  const uid = Number(accounts[0]?.split(":")[2]);
  assert(accounts.length === 1 && uid > 0 && uid !== authorUid && uid !== 1000);
  return uid;
}

async function verifyProxyPeer(socket: Socket, port: number, uid: number, signal: AbortSignal,
  readTcp: () => Promise<string>, waitMs: number, pollMs: number) {
  assert(Number.isSafeInteger(uid) && uid > 0 && typeof socket.localPort === "number" && socket.localPort > 0);
  const local = address(port), target = address(socket.localPort);
  const deadline = performance.now() + waitMs;
  for (;;) {
    signal.throwIfAborted();
    assert(!socket.destroyed && socket.writable);
    const table = await readTcp();
    signal.throwIfAborted();
    assert(!socket.destroyed && socket.writable);
    const rows = table.split("\n").map(s => s.trim().split(/\s+/));
    const matches = rows.filter(r => r[1] === local && r[2] === target);
    // /proc/self/net/tcp walks hash buckets in 4 KiB chunks, so concurrent socket
    // churn can skip a row or emit it twice on one read; re-read within the same wait.
    if (matches.length === 1) {
      const row = matches[0]!;
      assert(row[3] === "01" && decimal.test(row[7] ?? "") && decimal.test(row[9] ?? ""));
      const peerUid = Number(row[7]);
      // The deadline only ends further waiting; a proven peer on this read still passes.
      if (peerUid === uid && positive.test(row[9]!)) return;
      // Before accept(), the child sock has sk_socket == NULL (inode 0; uid 0 on
      // Linux <= 6.8 via sock_i_uid, or the listener's uid on newer kernels via sk_uid).
      const unaccepted = row[9] === "0" && (peerUid === 0 || peerUid === uid);
      const listenerOwned = rows.some(r => r[1] === local && r[2] === "00000000:0000" &&
        r[3] === "0A" && decimal.test(r[7] ?? "") && Number(r[7]) === uid && positive.test(r[9] ?? ""));
      assert(unaccepted && listenerOwned);
    }
    const remaining = deadline - performance.now();
    assert(remaining > 0);
    await delay(Math.min(pollMs, remaining), undefined, { signal });
  }
}

// Check the established reverse endpoint, not just the listener or its
// startup stamp. No header is sent while another account owns the socket.
export async function proxy(op: Operation, signal: AbortSignal, site: { serviceIP: string; writerHost: string },
  right: () => Promise<string>,
  endpoint: { port?: number; uid?: () => Promise<number>; tcp?: () => Promise<string>; waitMs?: number; pollMs?: number } = {}) {
  signal.throwIfAborted();
  const port = endpoint.port ?? WRITER_PORT;
  const socket = connect({ host: "127.0.0.1", port });
  const abortSocket = () => socket.destroy();
  signal.addEventListener("abort", abortSocket, { once: true });
  socket.on("error", () => socket.destroy());
  try {
    await once(socket, "connect", { signal });
    const uid = await (endpoint.uid ?? writerProxyUid)();
    await verifyProxyPeer(socket, port, uid, signal, endpoint.tcp ?? (() => readFile("/proc/self/net/tcp", "utf8")),
      endpoint.waitMs ?? acceptWaitMs, endpoint.pollMs ?? acceptPollMs);
    const secret = await right();
    signal.throwIfAborted();
    assert(!socket.destroyed && socket.writable);
    const body = Buffer.from(op.body, "base64");
    const reply = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      request({ createConnection: () => socket, signal, method: op.method, path: op.path, maxHeaderSize: 16384,
        headers: { ...op.headers, host: site.writerHost, authorization: "Bearer " + secret,
          "x-real-ip": site.serviceIP, "accept-encoding": "identity", "content-length": String(body.length),
          connection: "close" } }, resolve).once("error", reject).end(body);
    });
    const chunks: Buffer[] = [];
    let count = 0;
    for await (const part of reply) {
      count += part.length;
      assert(count <= (op.path.startsWith("/bzz/") ? 16 : 1) * 1024 ** 2);
      chunks.push(part);
    }
    const data = Buffer.concat(chunks);
    assert(reply.complete && !reply.rawTrailers.length && !data.includes(secret) && !reply.headers.location &&
      !reply.headers["content-encoding"] && Object.values(reply.headersDistinct).every(v => v?.length === 1));
    const headers = new Headers();
    for (const k of ["content-length", "swarm-feed-index", "swarm-feed-index-next"]) {
      const value = reply.headers[k];
      if (typeof value === "string") headers.set(k, value);
    }
    return new Response(count ? new Uint8Array(data) : null, { status: reply.statusCode!, headers });
  } finally {
    signal.removeEventListener("abort", abortSocket);
    socket.destroy();
  }
}

async function installed() {
  assert(process.argv.length === 5 && process.argv[4] === "--installed" && process.geteuid!() === authorUid);
  const path = process.argv[2]!, digest = process.argv[3]!;
  assert(/^\/etc\/pirate-live-author\/[a-z0-9-]+\/private-author\.json$/.test(path));
  const bytes = await readFile(path);
  assert(bytes.length <= 32 * 1024 ** 2 && hash(bytes) === digest);
  const selected = JSON.parse(bytes.toString("utf8")) as Installation & {
    role: string; schema: string; installationId: string; uid: number; bootstrap: Web2BootstrapRelease; site: object;
    files: Record<string, string>;
  };
  exact(object(selected), ["schema", "role", "installationId", "uid", "policy", "identities", "trust", "writerFiles", "bootstrap", "files", "site"]);
  const { installationId, policy, bootstrap } = selected;
  const { live } = policy;
  const paths = authorPaths(installationId);
  assert(selected.schema === "pirate.private-live-author/1" && selected.role === "author" && selected.uid === authorUid &&
    paths.config === path && policy.installationId === installationId && selectsPaidLive(live) && live.privateWriter);
  assert(bootstrap.root === policy.graph.releaseRoot && bootstrap.artifactDigest === policy.bootstrapArtifactDigest &&
    bootstrap.sourceDigest === policy.bootstrapSourceDigest && bootstrap.artifactDigest === "0x" + canonicalDigest(bootstrap.files) &&
    bootstrap.sourceDigest === "0x" + canonicalDigest(bootstrap.sourceHashes));
  for (const [key, pin] of Object.entries(selected.writerFiles))
    assert(bootstrap.files["source/deploy/bee-writer/" + key] === pin);
  for (const [key, pin] of Object.entries(object(selected.files))) assert(bootstrap.files[key] === pin);
  const site = { writerHost: new URL(live.swarmNodeUrl).host, gatewayHost: new URL(live.swarmGatewayUrl).host,
    paidOwner: live.paidOwner, privateWriter: live.privateWriter };
  assert.deepEqual(selected.site, site);
  const { serviceIP, serviceHash } = live.privateWriter;
  const right = writerRight(paths.token, authorUid, serviceHash);
  const trusted = async () => {
    for (let dir = dirname(paths.token); dir !== "/"; dir = dirname(dir)) {
      const info = await lstat(dir);
      assert(info.isDirectory() && info.uid === 0 && !(info.mode & 0o022));
    }
    assert(await realpath(path) === path && hash(await readFile(path)) === digest);
  };
  const socket = new Socket({ fd: 0, readable: true, writable: true });
  serveAuthor(socket, async records => {
    await isolated(policy, "author");
    const verified = await verifyLiveRecords(selected, records);
    return { identity: verified.identity, async custody() {
      await trusted();
      await verified.current();
      await right();
    }, forward: (op, signal) => proxy(op, signal, { serviceIP, writerHost: site.writerHost }, right) };
  }, async () => {
    await isolated(policy, "author");
    await checkWriter(selected.writerFiles);
    await trusted();
    await right();
  }, refuse);
}

// The journal gets this one line. An error's own text could name a path or a value.
const refuse = () => { process.stderr.write("private_live_author_refused\n"); };
export function fixedErrors() {
  process.removeAllListeners("warning");
  process.on("uncaughtException", () => { refuse(); process.exit(1); });
}

if (import.meta.main) {
  fixedErrors();
  void installed().catch(() => { refuse(); process.exitCode = 1; });
}
