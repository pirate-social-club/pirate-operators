// Exercise only disposable Unix sockets. The reader's source and installed
// authority are simulated, with no author service or external connection.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startPrivateLivePeer } from "../deploy/bee-writer/private-live-peer.ts";
import { hash } from "../deploy/linux/backend-state.ts";
import { startPrivatePlayback } from "../deploy/linux/private-live-launcher.ts";
import { hashJson } from "../packages/community/common.ts";

const host = "reader.invalid", path = "/pirate-writer/lifetime";
const identity = { hostInstallationId: "fixture-host", durableScope: "a".repeat(64), generation: 1,
  originalDigest: "b".repeat(64), nodeUrl: "https://" + host, gatewayUrl: "https://gateway.invalid",
  feedOwner: "c".repeat(40), paidOwner: "0x" + "1".repeat(40), hostWallet: "0x" + "2".repeat(40) };
const app = "3".repeat(64), first = "4".repeat(64), next = "5".repeat(64);
const probe = { probeReference: "d".repeat(64), probeSha256: hash("fixture") };
const writerProof = "x-pirate-writer-lifetime", readerProof = "x-pirate-reader-lifetime";

async function fixture(t: TestContext) {
  const parent = process.env.PIRATE_TEST_RUN_PARENT;
  assert(typeof parent === "string" && parent.startsWith("/run/"));
  const root = await mkdtemp(join(parent, "watch-"));
  const scratch = join(root, "app"), directory = join(root, "private-live");
  const record = join(directory, "reader.json");
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const reads: string[] = [];
  let bootId = first, channel: Socket;
  async function install() {
    const raw = JSON.stringify({ ...identity, bootId });
    await writeFile(record, raw, { mode: 0o600 });
    return startPrivateLivePeer(directory, raw, async url => {
      reads.push(url);
      return new Response("fixture");
    });
  }
  let peer = await install();
  const control = createServer(socket => {
    channel = socket;
    socket.on("error", () => socket.destroy());
    socket.resume();
    socket.write(bootId);
  });
  await once(control.listen(join(root, "private-live.sock")), "listening");
  const authority = { check: async (): Promise<void> => {} };
  const playback = await startPrivatePlayback(scratch, root, app, identity, probe, () => authority.check());
  t.after(async () => {
    await playback.close();
    await new Promise<void>(resolve => control.close(() => resolve()));
    await peer.close();
    await rm(root, { recursive: true, force: true });
  });
  const selected = async () => {
    while (playback.reader()?.bootId !== bootId) await delay(10, undefined, { signal: t.signal });
  };
  async function replace() {
    await peer.close();
    bootId = next;
    peer = await install();
    channel.destroy();
    await selected();
  }
  function call(url = path, method = "GET", headers: Record<string, string> = {}, body = "") {
    return new Promise<IncomingMessage>((resolve, reject) => {
      request({ socketPath: join(scratch, "live.sock"), agent: false, method, path: url,
        headers: { host, ...headers }, signal: t.signal }, resolve).on("error", reject).end(body);
    });
  }
  async function watch() {
    const res = await call(path, "GET", { "accept-encoding": "gzip" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["content-encoding"], undefined);
    assert.equal(res.headers["content-length"], undefined);
    assert.equal(res.headers[writerProof], hashJson({ ...identity, bootId: app }));
    assert.equal(res.headers[readerProof], hashJson({ ...identity, bootId }));
    const closed = new Promise<void>(resolve => res.once("close", resolve));
    res.on("error", () => {}); // Loss can reset an unfinished HTTP response.
    const bytes: Buffer[] = [];
    res.on("data", chunk => bytes.push(chunk));
    await once(res, "data", { signal: t.signal });
    assert.deepEqual(Buffer.concat(bytes), Buffer.of(1));
    // Ordinary loss must reach the caller well before the idle deadline.
    async function lost(limit = 1000) {
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(() => timeout.reject(Error("watch stayed open")), limit);
      try { await Promise.race([closed, timeout.promise]); }
      finally { clearTimeout(timer); }
      assert.deepEqual(Buffer.concat(bytes), Buffer.of(1));
    }
    return { res, lost };
  }
  const stop = new AbortController();
  playback.start(stop.signal);
  await selected();
  return { call, watch, authority, playback, replace, reads, record, stop };
}

test("only a bodyless playback GET may watch the selected reader", { timeout: 8000 }, async t => {
  const { call, watch, reads, playback } = await fixture(t);
  assert.equal((await call(path, "HEAD")).statusCode, 403);
  assert.equal((await call(path, "POST")).statusCode, 405);
  assert.equal((await call(path + "?other")).statusCode, 403);
  assert.equal((await call(path, "GET", { host: "other.invalid" })).statusCode, 400);
  assert.equal((await call(path, "GET", { [readerProof]: "untrusted" })).statusCode, 400);
  assert.equal((await call(path, "GET", { "content-length": "1" }, "x")).statusCode, 400);
  const reader = playback.reader();
  const keep = await watch(), cancel = await watch();
  cancel.res.destroy();
  await cancel.lost();
  const head = await call("/pirate-writer/identity", "HEAD");
  assert.equal(head.statusCode, 204);
  for (const name of [writerProof, readerProof]) assert.equal(head.headers[name], keep.res.headers[name]);
  assert.equal(playback.reader(), reader);
  assert(!keep.res.destroyed);
  assert.deepEqual(reads, ["/bzz/" + probe.probeReference + "/"]);
  playback.retire();
  await keep.lost();
  assert.equal((await call()).statusCode, 503);
});

test("control loss ends the old watch even during a pending custody check", { timeout: 8000 }, async t => {
  const { watch, call, replace, authority, stop } = await fixture(t);
  const old = await watch();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  authority.check = async () => {
    authority.check = async () => {};
    entered.resolve();
    await release.promise;
  };
  const pending = call().then(res => res.statusCode);
  try {
    await entered.promise;
    assert(!old.res.destroyed);
    await replace();
    await old.lost();
    assert.equal(await pending, 503);
  } finally { release.resolve(); }
  const fresh = await watch();
  assert.notEqual(old.res.headers[readerProof], fresh.res.headers[readerProof]);
  assert.equal(old.res.headers[writerProof], fresh.res.headers[writerProof]);
  stop.abort();
  await fresh.lost();
});

test("a failed installed authority check refuses readiness and ends existing watches", { timeout: 8000 }, async t => {
  const { watch, call, authority } = await fixture(t);
  const open = await watch();
  authority.check = async () => { throw Error("fixture authority lost"); };
  assert.equal((await call()).statusCode, 503);
  await open.lost();
});

test("a different installed reader cannot supply readiness", { timeout: 8000 }, async t => {
  const { watch, call, record } = await fixture(t);
  const open = await watch();
  await writeFile(record, JSON.stringify({ ...identity, bootId: next }));
  assert.equal((await call()).statusCode, 503);
  await open.lost();
});

test("an idle watch spans the final decision budget then expires without retiring the reader",
  { timeout: 8000 }, async t => {
    const { watch, playback } = await fixture(t);
    const reader = playback.reader(), open = await watch();
    await delay(2000);
    assert(!open.res.destroyed);
    await open.lost(3000);
    assert.equal(playback.reader(), reader);
    const again = await watch();
    again.res.destroy();
    await again.lost();
  });
