// The author program over a real socket pair. Accounts, records and the node are stood in for.
// Ways this can fail:
// 1. One failed, unclear or cancelled operation ends the others or the connection.
// 2. An unclear answer to an upload looks like a proven one, so the journal does not read back.
// 3. A node that accepts and never answers ends the author, or keeps the question open for good.
// 4. An operation that arrives too early ends the connection.
// 5. A changed custody, or a request outside the fixed list, no longer ends it.
// 6. Programs of a release that is neither setup's nor the last approved one are taken.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixedErrors, requireListed, serveAuthor } from "../deploy/bee-writer/private-live-author.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { framed, type Operation } from "../deploy/linux/private-live-author-launcher.ts";

const owner = "5".repeat(40), bootId = "1".repeat(64), hex = (c: string) => c.repeat(64);
const read = (path: string): Operation => ({ method: "GET", path, headers: {}, body: "" });
const upload: Operation = { method: "POST", path: `/soc/${owner}/${hex("b")}?sig=${"c".repeat(130)}`, body: Buffer.from("piece").toString("base64"),
  headers: { "content-type": "application/octet-stream", "swarm-postage-batch-id": hex("b") } };
type Forward = (op: Operation, signal: AbortSignal) => Promise<Response>;
const hang: Forward = (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
const health = () => Response.json({ status: "ok" });

async function author(t: TestContext, forward: Forward, bind = true) {
  const folder = await mkdtemp(join(tmpdir(), "author-")), state = { custody: true, refused: 0 };
  const server = createServer(socket => serveAuthor(socket, async () => ({ identity: { feedOwner: owner } as never,
    async custody() { assert(state.custody); }, forward }), async () => { assert(state.custody, "secret"); }, () => { state.refused++; }));
  await once(server.listen(join(folder, "s")), "listening");
  const socket: Socket = connect(join(folder, "s"));
  t.after(async () => { socket.destroy(); server.close(); await rm(folder, { recursive: true, force: true }); });
  let id = 0, nonce = "";
  const waiting = new Map<number, (value: unknown) => void>();
  const send = framed(socket, frame => { nonce = String(frame.nonce); waiting.get(Number(frame.id))!(frame.result); });
  const call = (command: string, args: unknown = null) => {
    const mine = ++id, reply = new Promise<unknown>(resolve => waiting.set(mine, resolve));
    send({ id: mine, nonce, command, args });
    return Object.assign(reply, { id: mine });
  };
  const lifetime = bind ? await call("bind", { records: {}, bootId }) : undefined;
  if (bind) assert.match(String(lifetime), /^0x[0-9a-f]{64}$/);
  return { call, socket, state, lifetime };
}

test("a failed, unclear or cancelled operation ends alone", async t => {
  const release = Promise.withResolvers<void>();
  const { call, socket, lifetime } = await author(t, async (op, signal) => {
    if (op.path === "/health") return health();
    if (op.path === "/peers") { await release.promise; signal.throwIfAborted(); return Response.json({ peers: [] }); }
    if (op.path === "/addresses") throw Error("lost");
    if (op.path === "/chainstate") return new Response(null, { status: 504 });
    if (op.method === "POST") return new Response(null, { status: 502 });
    return hang(op, signal);
  });
  assert.equal(await call("ready"), lifetime);
  const slow = call("operation", read("/peers")), stalled = call("operation", read("/readiness"));
  assert.equal(await call("operation", read("/addresses")), null);
  assert.equal(await call("operation", upload), null, "an upload without a clear answer has no proof");
  assert.deepEqual(await call("operation", read("/chainstate")), { status: 503, headers: {}, body: "" });
  assert.equal(await call("cancel", stalled.id), null);
  assert.equal(await stalled, null);
  release.resolve();
  assert.equal((await slow as { status: number }).status, 200);
  assert.equal(await call("custody"), lifetime);
  assert.equal(socket.destroyed, false);
});

test("a node that never answers is not ready, and the same connection works once it answers", { timeout: 20_000 }, async t => {
  let answers = false;
  const { call, socket, lifetime } = await author(t, (op, signal) => answers ? Promise.resolve(health()) : hang(op, signal));
  const began = Date.now();
  assert.equal(await call("ready"), null);
  assert(Date.now() - began < 8000);
  assert.equal(await call("operation", read("/health")), null, "too early");
  answers = true;
  assert.equal(await call("ready"), lifetime);
  assert.equal((await call("operation", read("/health")) as { status: number }).status, 200);
  assert.equal(socket.destroyed, false);
});

test("a changed custody or a request outside the list ends the connection", async t => {
  for (const change of ["custody", "path", "owner"]) {
    const { call, socket, state, lifetime } = await author(t, async () => health());
    assert.equal(await call("ready"), lifetime);
    const closed = once(socket, "close");
    if (change === "custody") state.custody = false;
    void call("operation", change === "path" ? read("/wallet") : change === "owner" ? read(`/feeds/${"6".repeat(40)}/${hex("b")}`) : read("/health"));
    await closed;
  }
});

test("setup can ask what needs no record, and gets nothing else on that connection", async t => {
  for (const next of ["custody", "ready", "operation", "check", "bind"]) {
    const { call, socket } = await author(t, async () => assert.fail("no request may leave"), false);
    assert.equal(await call("check"), "installed");
    const closed = once(socket, "close");
    void call(next, next === "operation" ? read("/health") : next === "bind" ? { records: {}, bootId } : null);
    await closed;
  }
  const { call, socket, state } = await author(t, async () => health(), false), closed = once(socket, "close");
  state.custody = false;
  void call("check").then(() => assert.fail("a failed check has no answer"));
  await closed;
  assert.equal(state.refused, 1);
});

test("only a refused first message says so, once, and never why", async t => {
  const bound = await author(t, async () => health()), closed = once(bound.socket, "close");
  bound.state.custody = false;
  void bound.call("custody");
  await closed;
  assert.equal(bound.state.refused, 0, "a lost connection is not a refused start");
  const { promise, resolve } = Promise.withResolvers<string>();
  const child = execFile(process.execPath, ["--input-type=module", "-e", `
    const { fixedErrors } = await import(${JSON.stringify(import.meta.resolve("../deploy/bee-writer/private-live-author.ts"))});
    fixedErrors();
    process.emitWarning("secret");
    setTimeout(() => ${"Promise.reject(Error('secret /var/lib/pirate-live-author/x/token'))"}, 20);
    setTimeout(() => {}, 5000);
  `], (_, stdout, stderr) => resolve(stdout + stderr));
  assert.equal(await promise, "private_live_author_refused\n");
  assert.equal(child.exitCode, 1);
});

test("only setup's release or the one approved last supplies the programs", () => {
  const release = (word: string) => {
    const files = { program: hex(word) }, sourceHashes = { source: hex(word) };
    return { root: "/srv/" + word, files, sourceHashes, artifactDigest: "0x" + canonicalDigest(files), sourceDigest: "0x" + canonicalDigest(sourceHashes) };
  };
  const first = release("a"), later = release("b");
  const policy = { graph: { releaseRoot: first.root }, bootstrapArtifactDigest: first.artifactDigest, bootstrapSourceDigest: first.sourceDigest };
  const check = (bootstrap: object, approved?: string) => () => requireListed({ policy, bootstrap, ...(approved && { approved }) } as never);
  check(first)();
  check(later, later.artifactDigest)();
  assert.throws(check(later));
  assert.throws(check(later, first.artifactDigest));
  assert.throws(check({ ...later, files: first.files }, later.artifactDigest));
  assert.throws(check({ ...first, root: later.root }));
});
