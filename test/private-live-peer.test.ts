// Exercise the installed reader over HTTP on a real Linux socket. Only the
// already verified release and the local playback source are synthetic.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { bindPrivateWriter } from "../services/live-private-writer.ts";

const readback = new URL("../services/application-native-readback.ts", import.meta.url);
const hook = registerHooks({
  load(url, context, next) {
    return url === readback.href ? { shortCircuit: true, format: "module",
      source: "export async function web2ApplicationRelease(env) { return env.release }" } : next(url, context);
  },
});
const { installedLiveRead } = await import("../services/linux-live-writer.ts");
hook.deregister();

const origin = "https://community.invalid", directoryProfile = { communityId: "fixture", installationId: "site" };
const hostInstallationId = "fixture-host", durableScope = "a".repeat(64);
const original = { record: { body: { installationId: hostInstallationId, durableScope,
  draft: { origin, enrollment: directoryProfile, deployment: { origin, directoryProfile } } } } };
const identity = { nodeUrl: "https://writer.invalid", gatewayUrl: "https://playback.invalid:8443/media",
  feedOwner: "b".repeat(40), hostWallet: "0x" + "1".repeat(40), paidOwner: "0x" + "2".repeat(40),
  hostInstallationId, durableScope, generation: 1, originalDigest: nativeDigest(original), bootId: "c".repeat(64) };
const lifetime = "x-pirate-writer-lifetime", probe = "/pirate-writer/identity";
const ref = "d".repeat(64), media = "/bzz/" + ref + "/", chunk = "/chunks/" + ref;
const feed = "/feeds/" + identity.feedOwner + "/" + ref;
const indices = { "swarm-feed-index": "0000000000000001", "swarm-feed-index-next": "0000000000000002" };
type Source = (path: string, signal: AbortSignal) => Promise<Response>;

function fixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpdir(), "peer-"));
  const directory = join(runtime, "private-live");
  mkdirSync(directory, { mode: 0o700 });
  // Model the reader's stable bind mount by holding the parent open.
  const parent = openSync(runtime, "r");
  const socketPath = join("/proc/self/fd", String(parent), "private-live", "community-live-writer.sock");
  const peers: { close(): Promise<void> }[] = [];
  t.after(async () => {
    try {
      for (const peer of peers) await peer.close();
    } finally {
      closeSync(parent);
      rmSync(runtime, { recursive: true, force: true });
    }
  });
  function wire(path: string, method = "GET", headers: Record<string, string> = {}, signal?: AbortSignal) {
    return new Promise<Response>((resolve, reject) => {
      const call = request({ socketPath, path, method, signal, agent: false,
        headers: { host: new URL(identity.nodeUrl).host, ...headers } }, reply => {
        const body = method === "HEAD" ? null : Readable.toWeb(reply) as unknown as BodyInit;
        if (!body) reply.resume();
        resolve(new Response(body, { status: reply.statusCode, headers: reply.headers as HeadersInit }));
      });
      call.on("error", reject).end();
    });
  }
  async function start(installed: unknown, read: Source) {
    const { startPrivateLivePeer } = await import("../deploy/bee-writer/private-live-peer.ts").catch(async error => {
      // Before a peer exists, witness the actual failure at the configured address.
      if (error.code === "ERR_MODULE_NOT_FOUND") await wire(probe, "HEAD");
      throw error;
    });
    const peer = await startPrivateLivePeer(directory, JSON.stringify(installed), read);
    peers.push(peer);
    return peer;
  }
  const sent: string[] = [];
  function client(current = identity) {
    const release = { original, generation: current.generation };
    const env = { release, NATIVE_LIVE_WRITER_JSON: JSON.stringify(current),
      LIVE_SWARM_GATEWAY_URL: current.gatewayUrl, LIVE_PAID_OWNER: current.paidOwner,
      LIVE_HOST_WALLET: current.hostWallet, COMMUNITY_LIVE_WRITER_SERVICE: {
        fetch(read: Request) {
          const url = new URL(read.url);
          assert.equal(url.origin, current.nodeUrl);
          assert.equal(read.headers.has(lifetime), false);
          sent.push(read.method + " " + url.pathname);
          return wire(url.pathname + url.search, read.method, Object.fromEntries(read.headers), read.signal);
        },
      } };
    const live = installedLiveRead(env as unknown as Parameters<typeof installedLiveRead>[0],
      new Request(origin + "/api/public/live/fixture"), release as unknown as Parameters<typeof installedLiveRead>[2]);
    assert(live && "LIVE_PRIVATE_WRITER" in live);
    const bound = bindPrivateWriter(live.LIVE_PRIVATE_WRITER, current);
    return (path: string, signal?: AbortSignal) => bound.fetch(current.nodeUrl + path, { signal });
  }
  return { directory, socketPath, start, wire, client, sent };
}

test("installed private reader probes its own lifetime on both sides of a socket read and refuses stale peers", async t => {
  const { start, client, sent, socketPath } = fixture(t);
  const calls: string[] = [];
  const read: Source = async path => {
    calls.push(path);
    return new Response("piece", { headers: { ...indices, [lifetime]: "upstream", "set-cookie": "discard" } });
  };
  const first = await start(identity, read);
  const socket = lstatSync(socketPath);
  assert(socket.isSocket());
  assert.equal(socket.uid, process.getuid!());
  assert.equal(socket.mode & 0o777, 0o600);
  const get = client();
  for (const path of [media, chunk, feed]) {
    const reply = await get(path);
    assert.equal(await reply.text(), "piece");
    assert.equal(reply.headers.get(lifetime), hashJson(identity));
    assert.equal(reply.headers.get("set-cookie"), null);
    for (const [key, value] of Object.entries(indices)) assert.equal(reply.headers.get(key), path === feed ? value : null);
    assert.deepEqual(sent.splice(0), ["HEAD " + probe, "GET " + path, "HEAD " + probe]);
  }
  const reboot = { ...identity, bootId: "e".repeat(64) };
  await assert.rejects(client(reboot)(media), /live_paid_writer_invalid/);
  await first.close();
  assert(!existsSync(socketPath));
  const second = await start(reboot, read);
  await assert.rejects(get(media), /live_paid_writer_invalid/);
  assert.equal(await (await client(reboot)(media)).text(), "piece");
  const upgrade = { ...reboot, generation: 2 };
  await assert.rejects(client(upgrade)(media), /live_paid_writer_invalid/);
  await second.close();
  await start(upgrade, read);
  await assert.rejects(client(reboot)(media), /live_paid_writer_invalid/);
  assert.equal(await (await client(upgrade)(media)).text(), "piece");
  assert.deepEqual(calls, [media, chunk, feed, media, media]);
});

test("the private socket accepts only playback, without request credentials or an asserted lifetime", async t => {
  const { start, wire } = fixture(t);
  const reads: string[] = [];
  await start(identity, async path => { reads.push(path); return new Response("data"); });
  const head = await wire(probe, "HEAD");
  assert.equal(head.status, 204);
  assert.equal(head.headers.get(lifetime), hashJson(identity));
  for (const path of [probe, "/health", "/readiness", "/addresses", "/stamps/" + ref,
    "/pirate-writer/bindings-check", "/soc/" + ref, media + "?x", media.slice(0, -1),
    chunk + "/", chunk.toUpperCase(), "/feeds/" + "a".repeat(40) + "/" + ref, feed + "?index=1",
    "https://other.invalid" + media, "//other.invalid" + media, "/bzz/../" + media, media + "%2f"]) {
    assert((await wire(path)).status >= 400, path);
  }
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "HEAD", "PATCH"]) {
    assert((await wire(media, method)).status >= 400, method);
  }
  for (const key of ["authorization", "proxy-authorization", "origin", "cookie", "range",
    "swarm-postage-batch-id", "host", lifetime]) {
    const reply = await wire(media, "GET", { [key]: "untrusted" });
    assert(reply.status >= 400, key);
    assert.equal(reply.headers.get(lifetime), hashJson(identity));
  }
  assert.deepEqual(reads, []);
});

test("upstream refusal, redirects, invalid feed metadata, truncation and byte ceilings stay closed", async t => {
  const { start, wire } = fixture(t);
  let source = new Response();
  await start(identity, async () => source);
  for (const status of [404, 429, 503, 302, 203, 206]) {
    source = new Response("private", { status, headers: { location: "https://other.invalid", [lifetime]: "forged" } });
    const reply = await wire(media);
    assert.equal(reply.status, [404, 429, 503].includes(status) ? status : 502);
    assert.equal(reply.headers.get("location"), null);
    assert.equal(reply.headers.get(lifetime), hashJson(identity));
    assert.equal(await reply.text(), "");
  }
  source = new Response("missing indices");
  assert.equal((await wire(feed)).status, 502);
  source = new Response("data", { headers: { "content-encoding": "gzip" } });
  assert.equal((await wire(media)).status, 502);
  source = new Response("data", { headers: { "content-length": String(16 * 1024 * 1024 + 1) } });
  assert.equal((await wire(media)).status, 502);
  for (const body of [new Response("short", { headers: { "content-length": "9" } }),
    new Response(new Uint8Array(1024 * 1024 + 1))]) {
    source = body;
    const result = await wire(chunk).then(async reply => {
      await reply.arrayBuffer();
      return reply.status;
    }).catch(() => "interrupted");
    assert(result === 502 || result === "interrupted");
  }
});

test("cancelling a read or replacing a socket interrupts the old stream and preserves the new listener",
  { timeout: 10_000 }, async t => {
  const { start, wire, client, socketPath } = fixture(t);
  let cancelled = Promise.withResolvers<void>();
  const old = await start(identity, async (_, signal) => {
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } }));
  });
  const controller = new AbortController();
  const first = (await client()(media, controller.signal)).body!.getReader();
  assert.equal((await first.read()).done, false);
  controller.abort();
  await assert.rejects(first.read());
  await cancelled.promise;
  cancelled = Promise.withResolvers<void>();
  const ongoing = (await client()(media)).body!.getReader();
  assert.equal((await ongoing.read()).done, false);
  unlinkSync(socketPath);
  const next = { ...identity, bootId: "f".repeat(64) };
  await start(next, async () => new Response("replacement"));
  await old.close();
  await assert.rejects(ongoing.read());
  await cancelled.promise;
  assert.equal((await wire(probe, "HEAD")).headers.get(lifetime), hashJson(next));
  assert.equal(await (await client(next)(media)).text(), "replacement");
});

test("a malformed installation, shared directory or existing endpoint cannot be claimed", async t => {
  const { directory, start, wire, socketPath } = fixture(t);
  const read: Source = async () => new Response("data");
  for (const change of [{ bootId: "" }, { generation: 0 }, { generation: 1.5 }, { feedOwner: ref },
    { originalDigest: "0x" + ref }, { durableScope: "bad" }, { hostInstallationId: "" },
    { hostWallet: identity.paidOwner }, { paidOwner: "0x" + "0".repeat(40) },
    { nodeUrl: identity.nodeUrl + "/path" }, { gatewayUrl: "http://other.invalid" }, { extra: true }]) {
    await assert.rejects(start({ ...identity, ...change }, read));
    assert(!existsSync(socketPath));
  }
  chmodSync(directory, 0o755);
  await assert.rejects(start(identity, read));
  chmodSync(directory, 0o700);
  writeFileSync(socketPath, "occupied");
  await assert.rejects(start(identity, read));
  assert(lstatSync(socketPath).isFile());
  unlinkSync(socketPath);
  await start(identity, read);
  await assert.rejects(start(identity, read));
  assert.equal((await wire(probe, "HEAD")).status, 204);
});

async function starter(t: TestContext, directory: string, pause = false) {
  const gate = join(directory, "..", "publish");
  const child = fork(new URL("./fixtures/private-live-peer-child.ts", import.meta.url),
    [directory, JSON.stringify(identity), ...(pause ? [gate] : [])], { execArgv: [] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const events = on(child, "message", { close: ["exit"], signal: t.signal });
  async function next() {
    const message = await events.next();
    assert(!message.done, "starter exited unexpectedly");
    return message.value[0] as string;
  }
  assert.equal(await next(), "ready");
  return {
    pid: String(child.pid),
    start() { child.send("start"); return next(); },
    resume() { writeFileSync(gate, ""); return next(); },
    async kill() {
      assert(child.kill("SIGKILL"));
      assert.deepEqual(await exited, [null, "SIGKILL"]);
    },
    async close() {
      child.send("close");
      assert.equal(await next(), "closed");
      assert.deepEqual(await exited, [0, null]);
    },
  };
}

for (const during of [false, true]) {
  test("reader recovers from SIGKILL " + (during ? "during publication" : "while serving"),
    { timeout: 20_000 }, async t => {
    const { directory, client, start, socketPath } = fixture(t);
    const get = client();
    const child = await starter(t, directory, during);
    assert.equal(await child.start(), during ? "publishing" : "serving");
    if (!during) assert.equal(await (await get(media)).text(), child.pid);
    await child.kill();
    assert(readdirSync(directory).length > 0);
    assert.equal(existsSync(socketPath), !during);
    const restart = () => start(identity, async () => new Response("restarted"));
    if (!during) await assert.rejects(restart(), { code: "EEXIST" });
    // Emulate RuntimeDirectoryPreserve=no. The container keeps the parent.
    rmSync(directory, { recursive: true });
    mkdirSync(directory, { mode: 0o700 });
    await restart();
    assert.equal(await (await get(media)).text(), "restarted");
  });
}

test("simultaneous starters publish exactly one listener and allow a later restart", { timeout: 20_000 }, async t => {
  const { directory, client, start } = fixture(t);
  const children = await Promise.all([starter(t, directory), starter(t, directory)]);
  const states = await Promise.all(children.map(child => child.start()));
  assert.deepEqual([...states].sort(), ["occupied", "serving"]);
  const winner = children[states.indexOf("serving")]!;
  const get = client();
  assert.equal(await (await get(media)).text(), winner.pid);
  await winner.close();
  await start(identity, async () => new Response("next"));
  assert.equal(await (await get(media)).text(), "next");
});

test("an owner can close while a contender is publishing and neither blocks restart", { timeout: 20_000 }, async t => {
  const { directory, start, client } = fixture(t);
  const owner = await start(identity, async () => new Response("owner"));
  const contender = await starter(t, directory, true);
  assert.equal(await contender.start(), "publishing");
  const get = client();
  assert.equal(await (await get(media)).text(), "owner");
  await owner.close();
  assert.equal(await contender.resume(), "serving");
  assert.equal(await (await get(media)).text(), contender.pid);
  await contender.close();
  await start(identity, async () => new Response("next"));
  assert.equal(await (await get(media)).text(), "next");
});

test("failed removal reports the error and leaves a serving owner that can retry close",
  { skip: process.geteuid!() === 0 && "root bypasses directory write permissions" }, async t => {
  const { directory, start, client, socketPath } = fixture(t);
  const owner = await start(identity, async () => new Response("owner"));
  chmodSync(directory, 0o500);
  try {
    await assert.rejects(owner.close(), { code: "EACCES" });
    assert.equal(await (await client()(media)).text(), "owner");
  } finally {
    chmodSync(directory, 0o700);
  }
  await owner.close();
  assert(!existsSync(socketPath));
});

test("aborting sixteen reads releases capacity even if the source never settles", { timeout: 10_000 }, async t => {
  const { start, wire } = fixture(t);
  const full = Promise.withResolvers<void>(), empty = Promise.withResolvers<void>();
  let active = 0;
  await start(identity, async (path, signal) => {
    if (path === chunk) return new Response("available");
    if (++active === 16) full.resolve();
    signal.addEventListener("abort", () => { if (--active === 0) empty.resolve(); }, { once: true });
    return new Promise<Response>(() => {});
  });
  const stop = new AbortController();
  const pending = Promise.allSettled(Array.from({ length: 16 }, () => wire(media, "GET", {}, stop.signal)));
  await full.promise;
  assert.equal((await wire(chunk)).status, 429);
  stop.abort();
  await pending;
  await empty.promise;
  assert.equal((await wire(chunk)).status, 200);
});
