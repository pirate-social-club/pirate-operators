import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { collectorCallDropped, priorExchangeDrained, web2CollectorLifetime } from "../deploy/linux/web2-collector-lifetime.ts";
import { collectorEnded } from "../services/linux-collector-start.ts";

// A pending restart, stale grant or late read can open on the wrong boot.
// A dropped reply, stalled reader, early EOF or wrong receipt can look like
// drain. A second attempt must never slip past unfinished or uncertain work.
// A package-lock runtime can also differ from the actual release executable.
const bootId = "a".repeat(64);
const mime = "application/x-ndjson";
const applied = (loss = new AbortController()) => ({
  applied: true as const, bootId, generation: 2, expiresAt: Date.now() + 120_000, lost: loss.signal,
});

async function endpoint(t: TestContext, admit: Parameters<typeof web2CollectorLifetime>[0]["admit"]) {
  const root = await mkdtemp(join(tmpdir(), "boot-"));
  const socketPath = join(root, "serve.sock");
  const server = createServer();
  const shutdown = new AbortController();
  const owner = web2CollectorLifetime({ socketPath, bootId, generation: 2, signal: shutdown.signal, admit });
  let requests = 0;
  server.on("request", () => requests++);
  t.after(async () => {
    shutdown.abort();
    server.closeAllConnections();
    server.close();
    await owner.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, "listening");
  async function next() {
    const [req, res] = await once(server, "request") as [IncomingMessage, ServerResponse];
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/collector");
    assert.equal(req.headers["content-type"], mime);
    const lines = req.setEncoding("utf8")[Symbol.asyncIterator]();
    let body = "";
    while (!body.includes("\n")) {
      const chunk = await lines.next();
      assert(!chunk.done);
      body += chunk.value;
    }
    const opening = JSON.stringify({ action: "start", appBootId: bootId }) + "\n";
    assert.equal(body.slice(0, opening.length), opening);
    function accept(id = bootId) {
      res.writeHead(200, { "content-type": mime, "x-pirate-boot": id });
      res.flushHeaders();
    }
    async function stopped() {
      for (;;) {
        const chunk = await lines.next();
        if (chunk.done) break;
        body += chunk.value;
      }
      const row = JSON.parse(body.slice(opening.length));
      assert.match(row.stopId, /^[a-f0-9-]{36}$/);
      assert.equal(body.slice(opening.length), JSON.stringify({ action: "stop", stopId: row.stopId }) + "\n");
      return JSON.stringify({ status: "drained", stopId: row.stopId }) + "\n";
    }
    return { res, accept, stopped };
  }
  return { owner, shutdown, next, count: () => requests };
}

test("pending receipts stay inert, then shutdown waits for matching drain and EOF", async t => {
  let pending = true;
  const { owner, shutdown, next, count } = await endpoint(t, async () => pending ? "pending" : applied());
  assert.equal(await owner.run(), "pending");
  assert.equal(count(), 0);
  pending = false;
  const opening = next();
  const running = owner.run();
  const peer = await opening;
  peer.accept();
  shutdown.abort();
  const receipt = await peer.stopped();
  let closed = false;
  const closing = owner.close().then(() => { closed = true; });
  peer.res.write(receipt);
  await turn();
  assert.equal(closed, false);
  peer.res.end();
  assert.equal(await running, "drained");
  await closing;
  assert.equal(await owner.run(), "cancelled");
  assert.equal(count(), 1);
});

test("shutdown cancels an outstanding admission and ignores its late success", async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const check = Promise.withResolvers<ReturnType<typeof applied>>();
  const { owner, count } = await endpoint(t, signal => {
    started.resolve(signal);
    return check.promise;
  });
  const running = owner.run();
  const checking = await started.promise;
  const closing = owner.close();
  assert(checking.aborted);
  check.resolve(applied());
  await closing;
  assert.equal(await running, "cancelled");
  assert.equal(count(), 0);
});

test("authority loss fences replacement through prior drain, then requires fresh admission", async t => {
  const loss = new AbortController();
  let reads = 0;
  const { owner, next, count } = await endpoint(t, async () => ++reads === 1 ? applied(loss) : "pending");
  const opening = next();
  const first = owner.run();
  const peer = await opening;
  peer.accept();
  loss.abort();
  const receipt = await peer.stopped();
  assert.equal(owner.run(), first);
  assert.equal(reads, 1);
  peer.res.end(receipt);
  assert.equal(await first, "drained");
  assert.equal(await owner.run(), "pending");
  assert.equal(reads, 2);
  assert.equal(count(), 1);
});

test("an end that the application reports is asked to confirm like any other", async t => {
  const ended = collectorEnded("poll_refused_403");
  for (const pieces of [1, 2]) for (const crossed of [undefined, "service", "dropped call"]) {
    const loss = new AbortController(), { owner, next } = await endpoint(t, async () => applied(loss));
    const opening = next(), running = owner.run(), peer = await opening;
    peer.accept();
    if (crossed) loss.abort(crossed === "dropped call" ? collectorCallDropped : undefined);
    const receipt = peer.stopped();
    if (crossed) await receipt;
    const cut = pieces === 1 ? ended.length : 13;
    peer.res.write(ended.slice(0, cut));
    if (cut < ended.length) {
      await new Promise(resolve => setTimeout(resolve, 20));
      peer.res.write(ended.slice(cut));
    }
    peer.res.end(await receipt);
    assert.equal(await running, crossed === "service" ? "drained" : "ended:poll_refused_403");
  }
  // The report without the receipt, or twice, leaves the end unproven.
  for (const tail of ["", ended]) {
    const { owner, next } = await endpoint(t, async () => applied());
    const opening = next(), running = owner.run(), peer = await opening;
    peer.accept();
    peer.res.write(ended);
    const receipt = await peer.stopped();
    peer.res.end(tail && tail + receipt);
    await assert.rejects(running, /drain_unconfirmed/);
    await assert.rejects(owner.run(), /drain_unconfirmed/);
  }
});

test("only a receipt from the same boot proves the end of an earlier exchange", async t => {
  for (const answer of ["receipt", "refused", "another boot", "no receipt", "silence", "gone"]) {
    const root = await mkdtemp(join(tmpdir(), "prior-")), directory = await mkdtemp(join(root, "boot-"));
    const socketPath = join(directory, "serve.sock"), sent: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      sent.push(body);
      const [opening, stop] = body.trimEnd().split("\n");
      assert.equal(opening, JSON.stringify({ action: "start", appBootId: bootId }));
      if (answer === "silence") return;
      res.writeHead(answer === "refused" ? 503 : 200, { "content-type": mime, "x-pirate-boot": answer === "another boot" ? "b".repeat(64) : bootId });
      res.end(answer === "no receipt" ? "" : JSON.stringify({ status: "drained", stopId: JSON.parse(stop!).stopId }) + "\n");
    });
    t.after(async () => { server.closeAllConnections(); server.close(); await rm(root, { recursive: true, force: true }); });
    if (answer !== "gone") {
      server.listen(socketPath);
      await once(server, "listening");
    }
    if (answer === "silence") t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const proof = priorExchangeDrained(socketPath, bootId, new AbortController().signal);
    if (answer === "silence") {
      while (!sent.length) await turn();
      t.mock.timers.tick(15_001);
    }
    assert.equal(await proof, answer === "receipt", answer);
    if (answer === "silence") t.mock.timers.reset();
  }
});

test("expired authority stops even a silent open stream", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { owner, next } = await endpoint(t, async () => ({ ...applied(), expiresAt: Date.now() + 500 }));
  const opening = next();
  const running = owner.run();
  const peer = await opening;
  peer.accept();
  t.mock.timers.tick(500);
  peer.res.end(await peer.stopped());
  assert.equal(await running, "drained");
});

test("expired, revoked, wrong-generation and wrong-boot decisions cannot open", async t => {
  const revoked = new AbortController();
  revoked.abort();
  for (const decision of [applied(revoked), { ...applied(), generation: 3 },
    { ...applied(), bootId: "b".repeat(64) }, { ...applied(), expiresAt: Date.now() }]) {
    const { owner, count } = await endpoint(t, async () => decision);
    await assert.rejects(owner.run(), /admission/);
    assert.equal(count(), 0);
  }
});

for (const failure of ["denial", "wrong boot", "disconnect", "early EOF", "wrong stop", "extra data",
  "opening stall", "drain stall"]) {
  test("uncertain collector cannot reopen after " + failure, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    let reads = 0;
    const loss = new AbortController();
    const { owner, next, count } = await endpoint(t, async () => { reads++; return applied(loss); });
    const opening = next();
    const failed = assert.rejects(owner.run(), /collector/);
    const peer = await opening;
    if (failure === "denial") peer.res.writeHead(403).end();
    else if (failure === "disconnect") peer.res.destroy();
    else if (failure === "wrong boot") peer.accept("b".repeat(64));
    else if (failure === "opening stall") t.mock.timers.tick(15_001);
    else {
      peer.accept();
      if (failure === "early EOF") peer.res.end();
      else {
        loss.abort();
        const receipt = await peer.stopped();
        if (failure === "drain stall") t.mock.timers.tick(15_001);
        else peer.res.end(failure === "wrong stop" ? receipt.replace(/[a-f0-9-]{36}/, "0".repeat(36)) : receipt + "\n");
      }
    }
    await failed;
    await assert.rejects(owner.run(), /collector/);
    await assert.rejects(owner.close(), /collector/);
    assert.equal(count(), 1);
    assert.equal(reads, 1);
  });
}

test("release workerd is available for collector qualification", async t => {
  if (process.platform !== "linux" || process.arch !== "x64") return t.skip("requires Linux x64");
  const require = createRequire(import.meta.url);
  const pins = JSON.parse(await readFile(new URL("../deploy/linux/backend-pins.json", import.meta.url), "utf8")).nativeWorkerd;
  const installed = require("@cloudflare/workerd-linux-64/package.json").version;
  if (installed !== pins.version) return t.skip("unqualified workerd " + installed + ", need " + pins.version);
  const file = require.resolve("@cloudflare/workerd-linux-64/bin/workerd");
  const info = await stat(file);
  assert(info.isFile() && (info.mode & 0o111) !== 0);
  assert.equal(info.size, pins.bytes);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  assert.equal(hash.digest("hex"), pins.sha256);
});
