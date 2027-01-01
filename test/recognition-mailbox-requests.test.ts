import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../packages/community/common.ts";
import { authorizeCanonicalRequest, signCanonicalRequest, verifyCanonicalResponse } from "../packages/recognition/canonical-protocol.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { fullRecording, prepareSong, sealSong } from "./fixtures/recognition-songs.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";

async function fixture(t: TestContext, lease = 5_000, secondCommunity = false) {
  const service = await reservationFixture({ named: true, secondCommunity });
  t.after(() => service.dispose());
  const f = await prepareSong(service.apps[0]!.f);
  return { ...f, service, ...await workerMailbox(t, service, f, lease) };
}

test("a question from a clock five seconds ahead crosses collect and the site once", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  assert.equal(await f.poll(), undefined);
  const config = f.host.configuration, now = Math.floor(Date.now() / 1000);
  const wire = await signCanonicalRequest(f.inputs.signer, config, "read", { jobId: f.jobId }, now + 5);
  assert.equal(wire.payload.expiresAt, now + 65);
  for (const at of [now - 1, wire.payload.expiresAt])
    await assert.rejects(authorizeCanonicalRequest(wire, config, at), { code: "canonical_request_scope_changed" });
  assert.deepEqual(await authorizeCanonicalRequest(wire, config, now), wire);

  const pending = f.ask(wire);
  const claim = await f.collect();
  assert.deepEqual(claim.wire, wire);
  // The Worker has already checked the question at collection. Hold the site at the exact boundary.
  t.mock.method(Date, "now", () => now * 1000);
  const reply = await f.produce(claim);
  assert.equal(await f.answer(claim, reply), 204);
  const result = await pending;
  assert.equal(result.status, 200);
  await verifyCanonicalResponse(JSON.parse(result.headers.get("x-pirate-canonical-receipt")!), wire, config,
    new Uint8Array(await result.arrayBuffer()));
  assert.equal((await f.ask(wire)).status, 409);
});

test("open Worker requests receive reversed site replies only in the signed community", { timeout: 60_000 }, async t => {
  const a = await fixture(t, 5_000, true);
  const b = await sealSong(a.host, true);
  const c = await prepareSong(a.service.apps[1]!.f);
  const other = a.site(c);
  let finished = false;
  const first = a.client.read(a.jobId).finally(() => { finished = true; });
  const q = await a.collect();
  assert.deepEqual(q.wire.body, { jobId: a.jobId });
  assert.equal(await other.poll(), undefined);
  assert.equal((await other.ask(q.wire)).status, 403);
  const second = a.client.read(b.jobId);
  const third = other.client.read(c.jobId);
  const [r, s] = await Promise.all([a.collect(), other.collect()]);
  assert.deepEqual(r.wire.body, { jobId: b.jobId });
  assert.deepEqual(s.wire.body, { jobId: c.jobId });
  const [one, two, three] = await Promise.all([a.produce(q), a.produce(r), other.produce(s)]);
  assert.equal(await a.answer(q, two.clone()), 409);
  assert.equal(await other.answer(q, one.clone()), 409);
  assert.equal(await other.answer(s, three), 204);
  assert.deepEqual((await third).intent, c.intent);
  assert.equal(await a.answer(r, two), 204);
  assert.deepEqual((await second).intent, b.intent);
  assert.equal(finished, false);
  assert.equal(await a.answer(q, one.clone()), 204);
  assert.deepEqual((await first).intent, a.intent);
  assert.equal(await a.answer(q, one), 409);
});

test("eight waiting questions fill the mailbox until one caller cancels", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const sign = () => signCanonicalRequest(f.inputs.signer, f.host.configuration, "read", { jobId: f.jobId });
  const wires = await Promise.all(Array.from({ length: 8 }, sign));
  const pending = wires.map(wire => f.ask(wire));
  const ids = new Set<string>();
  for (const _ of wires) ids.add(hashJson((await f.collect()).wire));
  assert.deepEqual(ids, new Set(wires.map(wire => hashJson(wire))));
  const retry = await sign();
  assert.equal((await f.ask(retry)).status, 503);
  assert.equal((await f.cancel(wires[0]!)).status, 204);
  assert.equal((await pending[0]!).status, 504);
  const admitted = f.ask(retry);
  const fresh = await f.collect();
  assert.deepEqual(fresh.wire, retry);
  assert.equal(await f.answer(fresh, await f.produce(fresh)), 204);
  assert.equal((await admitted).status, 200);
  for (const wire of wires.slice(1)) await f.cancel(wire);
  assert.deepEqual((await Promise.all(pending.slice(1))).map(r => r.status), Array(7).fill(504));

  const caller = new AbortController();
  const audio = f.client.audio(f.intent, caller.signal);
  const lost = await f.collect();
  const reason = new Error("caller left before headers");
  caller.abort(reason);
  await assert.rejects(audio, error => error === reason);
  assert.equal(await f.frame(lost, await f.produce(lost), f.audio.slice(0, 65_536), 0, false), 409);
});

test("a lease expires once, a racing collector wins once, and the question deadline still wins", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 1_000);
  const pending = f.client.read(f.jobId);
  const old = await f.collect();
  const reply = await f.produce(old);
  await delay(1_050);
  assert.equal(await f.answer(old, reply.clone()), 409);
  const claims = (await Promise.all([f.poll(), f.poll()])).filter(c => c !== undefined);
  assert.equal(claims.length, 1);
  const fresh = claims[0]!;
  assert.deepEqual(fresh.wire, old.wire);
  assert.equal(fresh.generation, old.generation + 1);
  assert.equal(await f.answer(old, reply.clone()), 409);
  const results = await Promise.all([f.answer(fresh, reply.clone()), f.answer(fresh, reply.clone())]);
  assert.deepEqual(results.sort(), [204, 409]);
  assert.deepEqual((await pending).intent, f.intent);
  const silent = f.ask(await f.signAudio(), 800);
  const orphan = await f.collect();
  const late = await f.produce(orphan);
  assert.equal((await silent).status, 504);
  assert.equal(await f.frame(orphan, late, new Uint8Array([1])), 409);
  assert.equal(await f.frame(orphan, late, f.audio.slice(0, 65_536), 0, false), 409);
  assert.equal(await f.poll(), undefined);
});

test("two audio slots stay bounded through cancellation while a read and a full stream finish", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const wire = await f.signAudio();
  const open = f.ask(wire);
  const q = await f.collect();
  const reply = await f.produce(q);
  const audio = f.client.audio(f.intent);
  const r = await f.collect();
  const part = f.audio.slice(0, 65_536);
  assert.equal(await f.frame(q, reply, f.audio.slice(0, 65_537), 0, false), 413);
  assert.equal(await f.frame(q, reply, part, 1, false), 409);
  assert.equal(await f.frame(q, reply, part, 0, true), 409);
  assert.equal(await f.frame(q, reply, part, 0, false), 204);
  const response = await open;
  assert.equal(response.headers.get("content-length"), String(f.intent.audioBytes));
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.ok(first.value?.length);
  assert.deepEqual(new Uint8Array(first.value), part.slice(0, first.value.length));
  assert.equal(await f.frame(q, reply, part, 0, false), 409);
  assert.equal((await f.ask(await f.signAudio())).status, 503);
  const reading = f.client.read(f.jobId);
  const read = await f.collect();
  assert.equal(await f.answer(read, await f.produce(read)), 204);
  assert.deepEqual((await reading).intent, f.intent);
  const interrupted = assert.rejects(async () => {
    while (!(await reader.read()).done) { /* drain the first frame */ }
  });
  assert.equal((await f.cancel(wire)).status, 204);
  await interrupted;
  assert.equal(await f.frame(q, reply, part, part.length), 409);
  assert.equal(await f.frame(q, reply, f.audio.slice(part.length, 2 * part.length), part.length, false), 409);
  const full = await f.produce(r);
  await f.stream(r, full, f.audio.length);
  assert.deepEqual(await audio, f.audio);
});

test("a new Miniflare refuses a partial replay from disk and accepts only a fresh signed attempt", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const wire = await f.signAudio();
  const pending = f.ask(wire);
  const old = await f.collect();
  const lost = await f.produce(old);
  const part = f.audio.slice(0, 65_536);
  assert.equal(await f.frame(old, lost, part, 0, false), 204);
  const reader = (await pending).body!.getReader();
  assert.ok((await reader.read()).value?.length);
  const interrupted = assert.rejects(async () => {
    while (!(await reader.read()).done) { /* drain the first frame */ }
  });
  await f.reopen();
  await interrupted;
  assert.equal(await f.poll(), undefined);
  assert.equal((await f.ask(wire)).status, 409);
  assert.equal(await f.frame(old, lost, part, part.length), 409);
  assert.equal(await f.frame(old, lost, f.audio.slice(part.length, 2 * part.length), part.length, false), 409);
  const fresh = f.client.audio(f.intent);
  const q = await f.collect();
  assert.notEqual(q.wire.payload.nonce, wire.payload.nonce);
  assert.equal(await f.frame(q, lost, part, 0, false), 409);
  const response = await f.produce(q);
  await f.stream(q, response, f.audio.length);
  assert.deepEqual(await fresh, f.audio);
  assert.equal(await f.frame(q, response, part), 409);
  await f.reopen();
  assert.equal((await f.ask(q.wire)).status, 409);
});

const maximum = 25 * 1024 * 1024;
const roundTrips = [50, 75, 100];

function released(state: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["progress"]>>, sent: number) {
  assert.deepEqual(state, { active: 0, sent, reading: false, uploading: false, pending: 0, waits: 0 });
}

test("25 MiB frame control counts sequential HTTP starts without sleeping per frame", { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  const song = await sealSong(f.host, true, fullRecording());
  const start = performance.now();
  const pending = f.client.audio(song.intent);
  const q = await f.collect();
  const collected = performance.now();
  await f.stream(q, await f.produce(q), maximum);
  const verified = await pending;
  const elapsed = Math.round(performance.now() - start);
  assert.equal(verified.length, maximum);
  assert.ok(Buffer.from(verified.buffer).equals(song.audio));
  const { questions, polls, answers, busy, peakFrame, headersAt } = f.starts;
  assert.equal(questions, 1);
  assert.equal(answers - busy, 400);
  assert.equal(peakFrame, 65_536);
  released(await f.progress(q), maximum);
  const floor = roundTrips.map(ms => (answers - busy) * ms);
  assert.deepEqual(floor, [20_000, 30_000, 40_000]);
  t.diagnostic(JSON.stringify({ mode: "frames", injectedMs: 0, questions, polls, answers, busy, peakFrame,
    collectMs: Math.round(collected - start), headersMs: Math.round(headersAt - start), verifiedMs: elapsed,
    bytes: verified.length, answerOnlyFloorMs: floor }));
});

test("25 MiB single upload timing trials include collection in the canonical audio attempt", { timeout: 150_000 }, async t => {
  const f = await fixture(t);
  const song = await sealSong(f.host, true, fullRecording());
  for (const rtt of roundTrips) {
    const trial = f.site(f, rtt);
    const start = performance.now();
    const pending = trial.client.audio(song.intent).then(bytes => ({ bytes, verifiedAt: performance.now() }));
    const send = async () => {
      const q = await trial.collect();
      const collected = performance.now();
      const result = await trial.upload(q, await trial.produce(q));
      assert.equal(result.status, 200, await result.clone().text());
      const stats = await result.json() as { offset: number; peak: number; chunks: number; waits: number };
      return { q, stats, collected };
    };
    const [{ bytes, verifiedAt }, { q, stats, collected }] = await Promise.all([pending, send()]);
    assert.equal(bytes.length, maximum);
    assert.ok(Buffer.from(bytes.buffer).equals(song.audio));
    const { questions, polls, answers, busy, headersAt } = trial.starts;
    assert.equal(questions, 1);
    assert.equal(answers, 1);
    assert.equal(busy, 0);
    assert.equal(stats.offset, maximum);
    assert.ok(stats.peak > 0 && stats.peak <= 65_536);
    assert.ok(stats.chunks >= 400);
    released(await trial.progress(q), maximum);
    t.diagnostic(JSON.stringify({ mode: "upload", rtt, injectedMs: rtt * (polls + answers), questions, polls, answers,
      collectMs: Math.round(collected - start), headersMs: Math.round(headersAt - start),
      verifiedMs: Math.round(verifiedAt - start), ...stats }));
  }
});

test("a paused 25 MiB reader backpressures one upload while a second song verifies, then aborts", { timeout: 90_000 }, async t => {
  const f = await fixture(t, 15_000);
  const song = await sealSong(f.host, true, fullRecording());
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "audio", { source: song.intent });
  const open = f.ask(wire);
  const q = await f.collect();
  const reply = await f.produce(q);
  const sending = f.upload(q, reply);
  const reader = (await open).body!.getReader();
  assert.ok((await reader.read()).value?.length);
  // Leave the HTTP reader idle until demand actually stalls in the object.
  let state = await f.progress(q);
  const until = Date.now() + 5_000;
  while (Date.now() < until) {
    await delay(50);
    const next = await f.progress(q);
    if (state.pending && next.pending && next.sent === state.sent && next.waits > 0) break;
    state = next;
  }
  assert.ok(state.sent > 0 && state.sent < maximum && state.pending > 0 && state.pending <= 65_536);
  assert.equal((await f.upload(q, reply, new Uint8Array([1]))).status, 409);
  const other = f.client.audio(f.intent);
  const r = await f.collect();
  assert.equal((await f.upload(r, await f.produce(r))).status, 200);
  assert.deepEqual(await other, f.audio);
  released(await f.progress(r), f.audio.length);
  const paused = await f.progress(q);
  assert.ok(paused.uploading && paused.pending > 0 && paused.sent < maximum);
  t.diagnostic(JSON.stringify({ mode: "paused", before: state, after: paused }));
  assert.equal((await f.cancel(wire)).status, 204);
  const interrupted = assert.rejects(async () => {
    while (!(await reader.read()).done) { /* drain any bytes already in transit */ }
  });
  assert.equal((await sending).status, 409);
  await interrupted;
  const end = await f.progress(q);
  assert.ok(end.sent < maximum);
  released(end, end.sent);
  assert.equal((await f.ask(wire)).status, 409);
});

test("upload admission rejects lost leases and withholds the final byte until exact EOF", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 1_000);
  const pending = f.client.audio(f.intent);
  const old = await f.collect();
  const reply = await f.produce(old);
  await delay(1_050);
  const fresh = await f.collect();
  assert.equal(fresh.generation, old.generation + 1);
  assert.equal((await f.upload(old, reply, new Uint8Array([1]))).status, 409);
  assert.equal((await f.upload(fresh, reply)).status, 200);
  assert.deepEqual(await pending, f.audio);
  released(await f.progress(fresh), f.audio.length);
  for (const extra of [-1, 1]) {
    const failed = assert.rejects(f.client.audio(f.intent));
    const q = await f.collect();
    const bytes = new Uint8Array(f.audio.length + extra);
    bytes.set(f.audio.subarray(0, bytes.length));
    assert.equal((await f.upload(q, await f.produce(q), bytes)).status, extra < 0 ? 409 : 413);
    await failed;
    const state = await f.progress(q);
    assert.ok(state.sent < f.audio.length);
    released(state, state.sent);
  }
});
