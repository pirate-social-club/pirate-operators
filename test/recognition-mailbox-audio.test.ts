import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { canonical } from "../packages/community/common.ts";
import { canonicalPath, signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { isHostTimeout } from "../packages/recognition/failure-diagnostics.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { recognitionMailbox } from "./fixtures/recognition-mailbox.ts";
import { sealSong, song } from "./fixtures/recognition-songs.ts";

const frame = 64 * 1024, maximum = 25 * 1024 * 1024;

function collector(t: TestContext, { host, inputs }: Awaited<ReturnType<typeof song>>, channel = Symbol()) {
  const box = recognitionMailbox(host.configuration, channel);
  t.after(() => box.close());
  const client = canonicalCommunityClient({ ...inputs, transport: box.transport });
  async function collect() {
    await setImmediate();
    const question = box.collect(channel);
    assert.ok(question);
    const response = await communityCanonicalFetch(question.request, host.ports.catalog!);
    assert.equal(response.status, 200);
    return { response, answer: (reply: Response) => question.answer(channel, reply) };
  }
  return { box, channel, client, collect };
}

test("the sealed 25 MiB recording reaches the canonical verifier in bounded frames", async t => {
  const fixture = await song(t);
  // Synthetic MPEG frames, padding the first few by one byte for an exact fit.
  const recording = new Uint8Array(maximum);
  for (let i = 0, offset = 0; offset < maximum; i++) {
    const pad = i < maximum % 417;
    recording.set([0xff, 0xfb, pad ? 0x92 : 0x90, 0, i >> 8, i], offset);
    offset += pad ? 418 : 417;
  }
  const { intent } = await sealSong(fixture.host, true, recording);
  assert.equal(intent.audioBytes, maximum);
  const { box, client, collect } = collector(t, fixture);
  const start = performance.now();
  const pending = client.audio(intent);
  const { response, answer } = await collect();
  assert.ok(answer(response));
  const received = await pending;
  t.diagnostic(`25 MiB including site read and verification in ${Math.round(performance.now() - start)} ms`);
  assert.equal(received.length, maximum);
  assert.ok(recording.every((byte, i) => byte === received[i]));
  assert.partialDeepStrictEqual(box, { stats: {
    sentBytes: maximum, buffers: 0, bytes: 0, peakBuffers: 1, peakBytes: frame, active: 0,
  } });
  assert.equal(fixture.offline.mock.callCount(), 0);
});

test("the relay itself cuts off audio and JSON one byte over, without a trusting reader", async t => {
  const f = await song(t);
  for (const action of ["audio", "read"] as const) {
    const { box, collect } = collector(t, f);
    const limit = action === "audio" ? maximum : 1024 * 1024;
    const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, action,
      action === "audio" ? { source: f.intent } : { jobId: f.jobId });
    const pending = box.transport(new Request(f.host.configuration.app.origin + canonicalPath, {
      method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
    }));
    const { response, answer } = await collect();
    // Neither the receiver's size guard nor a bad receipt should cause this refusal.
    assert.ok(answer(new Response(new Uint8Array(limit + 1), { headers: response.headers })));
    const reader = (await pending).body!.getReader();
    let bytes = 0;
    await assert.rejects(async () => {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
      }
    }, { code: "canonical_response_too_large" });
    assert.equal(bytes, limit);
    assert.partialDeepStrictEqual(box, { stats: { active: 0, buffers: 0, bytes: 0, sentBytes: limit } });
  }
});

test("a stopped reader paces the sender and holds its slot while another read completes", async t => {
  const f = await song(t);
  const { box, collect, client } = collector(t, f);
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "audio", { source: f.intent });
  const pending = box.transport(new Request(f.host.configuration.app.origin + canonicalPath, {
    method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
  }));
  const { answer, response } = await collect();
  let pulls = 0, cancelled = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(f.audio.subarray(pulls * frame, ++pulls * frame)); },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  assert.ok(answer(new Response(source, { headers: response.headers })));
  const reader = (await pending).body!.getReader();
  await setImmediate();
  assert.equal(pulls, 0);
  const first = await reader.read();
  assert.ok(!first.done);
  assert.equal(first.value.buffer.byteLength, frame);
  assert.deepEqual(first.value, f.audio.subarray(0, frame));
  const read = client.read(f.jobId);
  const other = await collect();
  assert.ok(other.answer(other.response));
  assert.deepEqual((await read).intent, f.intent);
  assert.equal(pulls, 1);
  assert.partialDeepStrictEqual(box, { stats: { active: 1, buffers: 0, bytes: 0 } });
  assert.deepEqual((await reader.read()).value, f.audio.subarray(frame, frame * 2));
  assert.equal(pulls, 2);
  await reader.cancel();
  assert.equal(cancelled, 1);
  assert.partialDeepStrictEqual(box, { stats: { active: 0, buffers: 0, bytes: 0 } });
});

for (const stop of ["caller", "restart", "deadline"] as const) {
  test(`the last byte cannot outlive the ${stop}`, { timeout: 60_000 }, async t => {
    const f = await song(t);
    const { box, collect, client, channel } = collector(t, f);
    const caller = new AbortController();
    t.after(() => caller.abort());
    const start = performance.now();
    const pending = client.audio(f.intent, caller.signal);
    const ended = Promise.allSettled([pending]);
    const { answer, response } = await collect();
    const bytes = new Uint8Array(await response.arrayBuffer());
    const stalled = Promise.withResolvers<void>();
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(bytes.subarray(0, -1)); },
      pull() { stalled.resolve(); return new Promise<void>(() => {}); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    assert.ok(answer(new Response(body, { headers: response.headers })));
    await Promise.race([stalled.promise, pending]);
    const reason = new Error("caller left");
    if (stop === "caller") caller.abort(reason);
    if (stop === "restart") {
      box.close();
      await setImmediate();
      assert.equal(cancelled, 1, "shutdown must cancel the pending body read");
    }
    const [result] = await ended;
    assert.equal(result.status, "rejected");
    if (stop === "deadline") {
      assert.ok(isHostTimeout(result.reason));
      assert.ok(performance.now() - start >= 29_900);
    } else if (stop === "caller") assert.equal(result.reason, reason);
    else assert.equal(result.reason.name, "AbortError");
    assert.equal(cancelled, 1);
    assert.partialDeepStrictEqual(box, { stats: {
      active: 0, buffers: 0, bytes: 0, sentBytes: bytes.length - 1,
    } });
    const next = stop === "restart" ? collector(t, f, channel) : { client, collect };
    const retry = next.client.audio(f.intent);
    const fresh = await next.collect();
    const stale = new Response(bytes, { headers: response.headers });
    assert.equal(answer(stale), false);
    assert.equal(fresh.answer(stale), false);
    assert.ok(fresh.answer(fresh.response));
    assert.deepEqual(await retry, f.audio);
  });
}
