/** Each supervisor connection owns one disposable reader. The native
 * application has its own stable binding and can outlive many readers. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { addAbortSignal } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../../packages/community/common.ts";
import type { PrivateLiveServiceConfig } from "./private-live-service.ts";
import { privateDirectory } from "./backend-state.ts";
import { readPrivateText } from "./installed-records.ts";
import type { PrivateWriter } from "./web2-live-release.ts";

type Identity = PrivateLiveServiceConfig["identity"];
type Probe = Pick<PrivateWriter, "probeReference" | "probeSha256">;
const writerSocket = "community-live-writer.sock", identityPath = "/pirate-writer/identity";

function localRead(directory: string, host: string, method: string, path: string, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    request({ socketPath: join(directory, writerSocket), agent: false, method, path, signal,
      headers: { host }, maxHeaderSize: 16_384 }, resolve).once("error", reject).end();
  });
}

/** Joins callers of one check. All who ask share the next run, which starts
 * only after they asked, so an older answer never stands in for a new one. */
export function joined<T>(run: () => Promise<T>) {
  let running: Promise<T> | undefined, next: Promise<T> | undefined;
  return () => next ??= (async () => {
    await running?.catch(() => {});
    next = undefined;
    return running = run();
  })();
}

function until<T>(result: Promise<T>, signal?: AbortSignal) {
  if (!signal) return result;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    void result.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export async function openPrivatePlayback(runtime: string, identity: Identity,
  probe: Probe, signal?: AbortSignal) {
  const directory = join(runtime, "private-live");
  const control = connect(join(runtime, "private-live.sock"));
  const lifetime = new AbortController();
  const lost = new Promise<void>(resolve => control.once("close", () => {
    lifetime.abort();
    resolve();
  }));
  const disconnect = () => {
    lifetime.abort();
    control.destroy();
  };
  control.once("end", disconnect);
  control.on("error", disconnect);
  if (signal) addAbortSignal(signal, control);
  const deadline = setTimeout(() => control.destroy(), 15_000);
  control.once("close", () => clearTimeout(deadline));
  const close = async () => {
    disconnect();
    await lost;
  };
  try {
    // The peer sends its own boot nonce only after listen and atomic publication.
    const bootId = await new Promise<string>((resolve, reject) => {
      let value = "";
      control.once("close", () => reject(Error("private_live_peer_lost")));
      control.on("data", chunk => {
        value += chunk.toString("latin1");
        if (value.length > 64 || !/^[a-f0-9]+$/.test(value)) return disconnect();
        if (value.length === 64) {
          clearTimeout(deadline);
          resolve(value);
        }
      });
    });
    const check = await probePrivatePlayback(directory, { ...identity, bootId }, probe, () => {
      assert(!control.destroyed && !control.readableEnded, "private_live_peer_lost");
    }, lifetime.signal);
    // Many viewers ask at once. One caller's cancellation ends only its wait.
    const shared = joined(() => check());
    return { bootId, lost, check: (cancel?: AbortSignal) => until(shared(), cancel), close, signal: lifetime.signal };
  } catch (error) {
    await close();
    throw error;
  }
}

// An upgrade checks the running reader without opening a second control
// connection. Both paths require the same lifetime around the whole GET.
export async function probePrivatePlayback(directory: string, reader: Identity & { bootId: string },
  probe: Probe, connected?: () => void, signal?: AbortSignal) {
  const lifetime = hashJson(reader);
  const current = async () => {
    connected?.();
    const raw = await readPrivateText(join(directory, "reader.json"), 16_384);
    assert.deepEqual(JSON.parse(raw), reader, "private_live_identity_changed");
    connected?.();
  };
  async function read(method: "HEAD" | "GET", cancel?: AbortSignal) {
    await current();
    const timeout = AbortSignal.timeout(5_000);
    const reply = await localRead(directory, new URL(reader.nodeUrl).host, method,
      method === "HEAD" ? identityPath : "/bzz/" + probe.probeReference + "/",
      AbortSignal.any([timeout, ...(signal ? [signal] : []), ...(cancel ? [cancel] : [])]));
    try {
      assert(reply.statusCode === (method === "GET" ? 200 : 204) &&
        reply.headers["x-pirate-writer-lifetime"] === lifetime, "private_live_probe_refused");
      const digest = createHash("sha256");
      let size = 0;
      for await (const chunk of reply) {
        size += chunk.length;
        assert(size <= 16 * 1024 * 1024);
        digest.update(chunk);
      }
      assert(reply.complete && (method === "HEAD" || (size > 0 && digest.digest("hex") === probe.probeSha256)),
        "private_live_probe_changed");
    } finally { reply.destroy(); }
    await current();
  }
  const check = (cancel?: AbortSignal) => read("HEAD", cancel);
  await check();
  await read("GET");
  await check();
  return check;
}

type Reader = Awaited<ReturnType<typeof openPrivatePlayback>>;

/** The answer cannot belong to the checked reader. Any other failure is
 * only that read's own, as long as the reader can still prove itself. */
class ForeignReply extends Error {}
const MAX_READS = 16;

// The immutable application sees only its own boot. A GET belongs to one
// checked reader through EOF. Never resume or replay it on a replacement.
export async function startPrivatePlayback(scratch: string, runtime: string, bootId: string,
  identity: Identity, probe: Probe, custody: () => Promise<boolean | void>) {
  const directory = join(runtime, "private-live"), host = new URL(identity.nodeUrl).host;
  const lifetime = hashJson({ ...identity, bootId });
  const feedPath = new RegExp("^/feeds/" + identity.feedOwner + "/[a-f0-9]{64}$");
  const shutdown = new AbortController();
  let active: Reader | undefined, worker: Promise<void> | undefined, reads = 0;

  // A changed authority retires the selection until a new application
  // boot. False means that the author is away: refuse now, ask again later.
  async function authorized() {
    let held: boolean | void;
    try { held = await custody(); } catch (error) { shutdown.abort(); throw error; }
    assert(held !== false, "private_live_author_unavailable");
  }

  function replace(reader: Reader) {
    if (active !== reader) return;
    active = undefined;
    void reader.close();
  }

  async function supervise(signal: AbortSignal) {
    let backoff = 250, previous: string | undefined;
    while (!signal.aborted) {
      let reader: Reader | undefined;
      try {
        // Do not start a reader that nobody could use yet.
        await authorized();
        signal.throwIfAborted();
        reader = await openPrivatePlayback(runtime, identity, probe, signal);
        assert(reader.bootId !== previous && reader.bootId !== bootId);
        previous = reader.bootId;
        await authorized();
        await reader.check();
        signal.throwIfAborted();
        active = reader;
        backoff = 250;
        await reader.lost;
      } catch {
        // Missing reader, interrupted handshake or unsuccessful whole read.
      } finally {
        active = undefined;
        await reader?.close();
      }
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(5_000, backoff * 2);
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const { headers, method, url = "" } = req;
    res.setHeader("connection", "close");
    res.setHeader("cache-control", "no-store");
    const refuse = (status: number) => res.writeHead(status, { "content-length": "0" }).end();
    if (headers.host !== host || (headers["content-length"] ?? "0") !== "0" ||
        Object.entries(req.headersDistinct).some(([name, values]) => values?.length !== 1 ||
          !["host", "connection", "content-length", "accept", "accept-encoding", "user-agent"].includes(name)))
      return refuse(400);
    const media = /^\/bzz\/[a-f0-9]{64}\/$/.test(url), feed = feedPath.test(url);
    if (method !== "GET" && method !== "HEAD") return refuse(405);
    const watch = method === "GET" && url === "/pirate-writer/lifetime";
    if (method === "HEAD" ? url !== identityPath : !watch && !media && !feed && !/^\/chunks\/[a-f0-9]{64}$/.test(url))
      return refuse(403);
    const reader = active;
    if (!reader || reader.signal.aborted || shutdown.signal.aborted) return refuse(503);
    const caller = new AbortController();
    // Bound even a stalled handshake, allowing the application's two-second
    // decision window. Expiry, like cancellation, belongs only to this caller.
    const expiry = watch ? setTimeout(() => caller.abort(), 3_000) : undefined;
    const signal = AbortSignal.any([reader.signal, caller.signal,
      watch ? shutdown.signal : AbortSignal.timeout(media ? 5_000 : 9_000)]);
    const current = () => {
      signal.throwIfAborted();
      assert(active === reader && !shutdown.signal.aborted);
    };
    const retire = () => {
      if (watch && !res.headersSent && !res.destroyed) refuse(503);
      else if (res.headersSent && !res.writableFinished) res.destroy();
    };
    const loss = watch ? signal : reader.signal;
    loss.addEventListener("abort", retire, { once: true });
    res.once("close", () => {
      clearTimeout(expiry);
      loss.removeEventListener("abort", retire);
      caller.abort();
    });
    const readerLifetime = hashJson({ ...identity, bootId: reader.bootId });
    let reading = false;
    const out: Record<string, string> = {
      "x-pirate-writer-lifetime": lifetime, "x-pirate-reader-lifetime": readerLifetime,
    };
    try {
      await reader.check(signal);
      await authorized();
      current();
      if (method === "HEAD") return res.writeHead(204, out).end();
      if (watch) {
        // Keep this response tied to the captured reader until loss or
        // cancellation. The next read must stay pending after readiness.
        res.writeHead(200, { ...out, "content-type": "application/octet-stream" });
        res.write(Buffer.of(1));
        return;
      }
      // The peer has as many places. Answer with proof, never by dropping
      // the connection, so that the caller keeps its reader and asks again.
      if (reads >= MAX_READS) return res.writeHead(429, { ...out, "content-length": "0" }).end();
      reading = true;
      reads++;
      const reply = await localRead(directory, host, method, url, signal);
      let status = reply.statusCode!;
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        current();
        const own = (held: boolean) => { if (!held) throw new ForeignReply("private_live_reader_changed"); };
        own(reply.headers["x-pirate-writer-lifetime"] === readerLifetime);
        own([200, 400, 401, 403, 404, 409, 413, 416, 429, 502, 503, 504].includes(status) && !reply.headers["content-encoding"]);
        if (status === 200 && feed) for (const name of ["swarm-feed-index", "swarm-feed-index-next"]) {
          const value = reply.headers[name];
          own(typeof value === "string" && /^[a-f0-9]{16}$/.test(value));
          out[name] = String(value);
        }
        for await (const chunk of reply) {
          size += chunk.length;
          own(status === 200 && size <= (media ? 16 : 1) * 1024 * 1024);
          chunks.push(chunk);
        }
        assert(reply.complete && (status !== 200 || size > 0));
      } finally { reply.destroy(); }
      // The peer's own refusal of one slow or failed read.
      if (status > 500) status = 503;
      await reader.check(signal);
      await authorized();
      current();
      if (status !== 200) return res.writeHead(status, { ...out, "content-length": "0" }).end();
      res.writeHead(200, { ...out, "content-type": "application/octet-stream" });
      for (const chunk of chunks) res.write(chunk);
      res.end();
    } catch (error) {
      if (!res.destroyed && !res.headersSent) refuse(503);
      // One failed read never ends playback for the others. Replace the
      // reader only if it sent a foreign answer or cannot prove itself now.
      if (error instanceof ForeignReply) replace(reader);
      else if (!caller.signal.aborted) void reader.check().catch(() => replace(reader));
    } finally { if (reading) reads--; }
  }

  const path = join(scratch, "live.sock");
  assert(dirname(scratch) === runtime && Buffer.byteLength(path) <= 107 &&
    Buffer.byteLength(join(directory, writerSocket)) <= 107, "private_live_runtime_path");
  await privateDirectory(scratch);
  const server = createServer({ maxHeaderSize: 16_384 }, (req, res) => {
    void serve(req, res).catch(() => res.destroy());
  });
  server.on("checkContinue", (_req, res) => res.writeHead(417, { connection: "close" }).end());
  server.on("error", () => shutdown.abort());
  // Every viewer needs a few short connections beside the reads above. They
  // share their checks, so only the reads need the smaller limit.
  server.maxConnections = 512;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(10_000);
  await once(server.listen(path), "listening");
  try {
    await chmod(path, 0o600);
    const info = await lstat(path);
    assert(info.isSocket() && info.uid === process.getuid!() && (info.mode & 0o777) === 0o600);
  } catch (error) { server.close(); throw error; }
  return {
    reader() {
      if (!active || active.signal.aborted || shutdown.signal.aborted) return;
      return active;
    },
    retire() { shutdown.abort(); },
    /** Close the present reader. The supervisor checks a new one in full. */
    renew() { if (active) replace(active); },
    start(signal: AbortSignal) {
      worker = supervise(AbortSignal.any([signal, shutdown.signal]));
    },
    async close() {
      shutdown.abort();
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([worker, closed]);
    },
  };
}
