// Ways in which one fault could cost a paid Live, or the whole site:
// - a slow, failed or cut read closes the reader for every viewer;
// - one failed or cancelled upload withdraws the author until a restart, or
//   stops it when others overlap and the node's health answer is slow;
// - a new reader, or a new author connection, is never accepted;
// - a missing author, or a node that accepts and never answers, is final;
// - a burst of viewers loses connections, or overruns the author's 32 places.
// The sockets, both launchers, the peer and the author's protocol are real.
// The storage node and the installed records are simulated.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../packages/community/common.ts";
import { app, identity, identityPath, launchers, upload, type Source } from "./fixtures/private-live-launchers.ts";

test("a slow, failed or cut read ends alone", { timeout: 30_000 }, async t => {
  const f = await launchers(t);
  await f.startAuthor();
  await f.ready();
  const before = await f.open("live"), reader = f.playback.reader();
  // The first never answers: the peer gives up after four seconds. The
  // second breaks off after its headers have left.
  const faults: [string, Source][] = [
    ["slow", (_, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Error()), { once: true }))],
    ["cut", async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1)); c.error(Error()); } }))],
    ["failed", async () => { throw Error("node reply lost"); }],
    ["refused", async () => new Response(null, { status: 503 })],
    ["gateway", async () => new Response(null, { status: 504 })],
    ["denied", async () => new Response(null, { status: 401 })],
    ["forbidden", async () => new Response(null, { status: 403 })],
  ];
  f.node.read = (path, signal) => faults[Number(path.at(-2))]?.[1](path, signal) ?? Promise.resolve(new Response("piece"));
  const replies = await Promise.all(faults.map((_, i) => f.read(i)));
  assert.deepEqual(replies.map(r => r.status), [503, 503, 503, 503, 503, 401, 403]);
  for (const refused of replies.slice(4)) assert.equal(refused.reader, before.reader, "a refusal keeps the reader's proof");
  await delay(200);
  assert.equal(f.playback.reader(), reader);
  assert.deepEqual(await f.read(9), { ...before, status: 200, body: "piece" });
  assert.equal((await f.send(1)).status, 200);
});

test("one failed or cancelled upload fails alone and is never repeated here", { timeout: 30_000 }, async t => {
  const f = await launchers(t);
  await f.startAuthor();
  const live = await f.open("live"), proof = (await f.open("author")).proof;
  await f.ready();
  assert.equal(proof, hashJson({ ...identity, bootId: app, role: "author" }));
  const answer = f.node.write;
  f.node.write = async () => { throw Error("reply lost"); };
  const lost = await f.send(1);
  // Without proof the journal cannot take this for a refusal.
  assert.deepEqual([lost.status, lost.proof], [503, undefined]);
  f.node.write = answer;
  await f.ready();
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
  await f.ready();
  assert.equal((await f.send(4)).status, 200);
  assert.deepEqual(f.writes, [1, 2, 1, 3, 4].map(upload));
  assert.deepEqual(await f.open("live"), live, "viewers kept their reader");
});

test("one failed upload among others keeps the author and every viewer's reader", { timeout: 30_000 }, async t => {
  const f = await launchers(t);
  await f.startAuthor();
  await f.ready();
  const live = await f.open("live"), reader = f.playback.reader();
  // The app sends up to eight files side by side, so some are still being
  // checked when the first one fails, and the node is slow to report health.
  const answer = f.node.write;
  f.node.write = async (path, signal) => {
    if (path === upload(1)) throw Error("reply lost");
    await delay(100);
    return answer(path, signal);
  };
  f.node.health = async () => { await delay(300); return Response.json({ status: "ok" }); };
  const sent = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    await delay(i * 8);
    return f.send(i + 1);
  }));
  assert.equal(sent[0]!.status, 503);
  for (const reply of sent) assert([200, 503].includes(reply.status) && (reply.status === 200) === !!reply.proof);
  await f.ready();
  const again = await Promise.all(sent.slice(1).map((_, i) => f.send(i + 2)));
  assert(again.every(reply => reply.status === 200));
  assert.equal(f.connections(), 1);
  assert.equal(f.playback.reader(), reader);
  assert.deepEqual(await f.open("live"), live);
});

test("a new reader and a new author connection each take over the same boot", { timeout: 30_000 }, async t => {
  const f = await launchers(t);
  await f.startAuthor();
  const first = await f.open("live"), author = await f.open("author");
  f.replaceReader();
  while (f.playback.reader()) await delay(5);
  const second = await f.open("live");
  assert.notEqual(second.reader, first.reader);
  assert.equal(second.proof, first.proof);
  assert.deepEqual(await f.open("author"), author);
  await f.ready();
  assert.equal((await f.send(1)).status, 200);
  await f.stopAuthor();
  for (const socket of ["live", "author"] as const)
    assert.equal((await f.call(socket, "HEAD", identityPath)).status, 503);
  await f.startAuthor();
  assert.deepEqual(await f.open("author", 12_000), author);
  assert.equal((await f.open("live", 12_000)).proof, first.proof);
  await f.ready();
  assert.equal((await f.send(2)).status, 200);
});

test("Live opens by itself after a missing author and a node that never answers", { timeout: 60_000 }, async t => {
  const f = await launchers(t);
  await delay(300);
  assert.equal((await f.call("author", "HEAD", identityPath)).status, 503);
  assert.equal((await f.read(1)).status, 503);
  let asked = 0;
  // As over a real connection, only the author's own limit ends the wait.
  f.node.health = signal => new Promise((_resolve, reject) => {
    asked++;
    signal.addEventListener("abort", () => reject(Error()), { once: true });
  });
  await f.startAuthor();
  // Viewers do not need the node's health check, only the author's records.
  await f.open("live");
  while (!asked) await delay(25);
  // A host's page keeps its author. Only what needs the node is refused.
  const { proof } = await f.open("author");
  assert.equal((await f.send(1)).status, 503);
  assert.deepEqual(f.writes, []);
  // The author gives up a silent check after five seconds and asks again.
  while (asked < 2) { await delay(100); assert.equal((await f.call("author", "HEAD", identityPath)).proof, proof); }
  f.node.health = async () => Response.json({ status: "ok" });
  await f.ready(10_000);
  assert.equal((await f.send(1)).status, 200);
  assert.equal(f.connections(), 1);
});

test("a burst of viewers keeps every connection, the reader and the author", { timeout: 30_000 }, async t => {
  const f = await launchers(t);
  await f.startAuthor();
  await f.ready();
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
