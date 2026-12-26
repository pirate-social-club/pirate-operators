import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { canonical, hashJson } from "../packages/community/common.ts";
import {
  canonicalPath, signCanonicalRequest, type CanonicalWireRequest,
} from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { collectorFrames } from "../packages/recognition/collector-stream.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { prepareSong, sealSong } from "./fixtures/recognition-songs.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";

type Claim = { wire: CanonicalWireRequest; generation: number };
type Site = Awaited<ReturnType<typeof prepareSong>>;
const receipt = "x-pirate-canonical-receipt";

async function fixture(t: TestContext, lease = 5_000, secondCommunity = false) {
  const compiled = await build({
    entryPoints: ["test/fixtures/recognition-mailbox-worker.ts"],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    external: ["cloudflare:workers", "node:*"],
  });
  const service = await reservationFixture({ secondCommunity });
  t.after(() => service.dispose());
  const f = await prepareSong(service.apps[0]!.f);
  const root = await mkdtemp(join(process.cwd(), ".local/recognition-requests-"));
  const start = () => new Miniflare({
    modules: true, script: compiled.outputFiles[0].text,
    compatibilityDate: "2026-07-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { MAIL: { className: "Mailbox", useSQLite: true } },
    durableObjectsPersist: root,
    bindings: {
      SITES: JSON.stringify(service.apps.map(({ f }) => f.configuration)),
      LEASE_MS: String(lease),
    },
  });
  let runtime = start();
  t.after(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.ready;

  function site({ host, inputs, intent }: Site) {
    const config = host.configuration;
    const post = (path: string, body?: string | Uint8Array<ArrayBuffer>, headers?: Record<string, string>) =>
      runtime.dispatchFetch(config.app.origin + path, { method: "POST", headers, body });
    const ask = (wire: CanonicalWireRequest, limit = 30_000) =>
      post(canonicalPath, canonical(wire), { "content-type": "application/json", "x-wait-ms": String(limit) });
    const client = canonicalCommunityClient({
      ...inputs,
      async transport(request) {
        assert.equal(request.url, config.app.origin + canonicalPath);
        const body = await request.text();
        const stop = () => { void cancel(JSON.parse(body)).catch(() => {}); };
        request.signal.throwIfAborted();
        request.signal.addEventListener("abort", stop, { once: true });
        try {
          const response = await post(canonicalPath, body, { "content-type": "application/json" });
          request.signal.throwIfAborted();
          return new Response(response.body as ReadableStream<Uint8Array> | null, {
            status: response.status, headers: Object.fromEntries(response.headers),
          });
        } finally {
          request.signal.removeEventListener("abort", stop);
        }
      },
    });
    async function poll() {
      const response = await post("/collect");
      if (response.status === 204) return;
      assert.equal(response.status, 200);
      return await response.json() as Claim;
    }
    async function collect() {
      const until = Date.now() + 5_000;
      do {
        const claim = await poll();
        if (claim) {
          assert.equal(claim.wire.payload.communityId, config.communityId);
          return claim;
        }
        await delay(15);
      } while (Date.now() < until);
      assert.fail("no signed question reached the collector");
    }
    async function produce({ wire }: Claim) {
      const reply = await communityCanonicalFetch(new Request(config.app.origin + canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" }, body: canonical(wire),
      }), host.ports.catalog!);
      assert.equal(reply.status, 200);
      return reply;
    }
    async function frame({ wire, generation }: Claim, reply: Response, bytes: Uint8Array<ArrayBuffer>, offset = 0, last = true) {
      const url = `/answer/${hashJson(wire)}/${generation}/${offset}/${Number(last)}`;
      const send = async () => (await post(url, bytes, {
        [receipt]: reply.headers.get(receipt)!, "content-type": reply.headers.get("content-type")!,
        "x-answer-status": String(reply.status),
      })).status;
      // A busy reader has no outstanding pull yet. Retry only this frame.
      const until = Date.now() + 2_000;
      let status = await send();
      while (status === 429 && Date.now() < until) {
        await delay(5);
        status = await send();
      }
      return status;
    }
    async function answer(question: Claim, reply: Response) {
      return frame(question, reply, new Uint8Array(await reply.arrayBuffer()));
    }
    async function stream(question: Claim, full: Response, size: number) {
      const frames = collectorFrames(full.body!);
      let offset = 0;
      for (let bytes; (bytes = await frames.read());) {
        assert.equal(await frame(question, full, bytes, offset, offset + bytes.length === size), 204);
        offset += bytes.length;
      }
      frames.stop();
      assert.equal(offset, size);
    }
    const signAudio = () => signCanonicalRequest(inputs.signer, config, "audio", { source: intent });
    const cancel = (wire: CanonicalWireRequest) => post("/cancel/" + hashJson(wire));
    return { ask, client, poll, collect, produce, frame, answer, stream, signAudio, cancel };
  }
  return { ...f, service, ...site(f), site, async reopen() {
    await runtime.dispose();
    runtime = start();
    await runtime.ready;
  } };
}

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
