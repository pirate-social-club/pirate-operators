import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../packages/community/common.ts";
import { signCanonicalRequest, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { collectorProof, collectorUrl, proofHeader, verifyCollectorProof } from "../packages/recognition/collector-channel.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { collectorFetch } from "../services/shared-recognition-collector.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { song } from "./fixtures/recognition-songs.ts";
import { reservationSigner } from "./recognition-reservation-fixture.ts";

test("only open proof refusals log the step and clock difference without proof material", async t => {
  const selection = {
    schema: "pirate.recognition-collector/1" as const, communityId: hashJson("community"),
    configurationSha256: hashJson("config"), installationId: hashJson("installation"),
    siteOrigin: "https://site.invalid", serviceOrigin: "https://recognition.invalid",
    signer: reservationSigner.address.toLowerCase(), publisher: reservationSigner.address.toLowerCase(),
  };
  const now = Date.now(), lines: unknown[][] = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "error", (...args: unknown[]) => { lines.push(args); });
  for (const [step, leadMs, status] of [
    ["beginProof", -20, 403], ["verify", 5001, 403], ["consume", 100, 403], ["consume", 1, 429],
  ] as const) {
    const box = { beginProof: () => step !== "beginProof", consume: () => status === 429 ? null : false };
    const namespace = { getByName: () => box } as unknown as Parameters<typeof collectorFetch>[1];
    for (const path of ["/open", "/collect"]) {
      const headers = new Headers();
      headers.set(proofHeader, await collectorProof(selection, reservationSigner, path, headers,
        { nonce: hashJson(crypto.randomUUID()), expiresAt: now + 10_000 + leadMs }));
      const request = new Request(collectorUrl(selection, path), { method: "POST", headers });
      const response = await collectorFetch(request, namespace, new Map([[selection.communityId, selection]]),
        async () => assert.fail("unexpected configuration read"));
      assert.equal(response.status, status);
      assert.equal(await response.text(), "");
    }
    assert.deepEqual(lines.splice(0), [[JSON.stringify({ verb: "open", step, leadMs })]]);
  }
});

test("open and cancel accept at most five seconds of Mailbox clock lead", async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const path of ["/open", "/cancel/" + hashJson(f.intent)]) {
    for (const lead of [1, 100, 5_000, 5_001, -10_000, -10_001]) {
      const challenge = { nonce: hashJson(crypto.randomUUID()), expiresAt: now + 10_000 + lead };
      const headers = new Headers();
      headers.set(proofHeader, await collectorProof(worker.selection, f.inputs.signer, path, headers, challenge));
      assert.deepEqual(await verifyCollectorProof(worker.selection, path, headers),
        lead > 0 && lead <= 5_000 ? challenge : null, path + " lead " + lead);
    }
    const wrong = await worker.site(f, 0, "site").proof(path);
    assert.equal((await worker.raw(path, wrong)).status, 403);
  }
  const cancel = "/cancel/" + hashJson(f.intent);
  const proof = await worker.proof(cancel);
  assert.equal((await worker.raw(cancel, proof)).status, 204);
  assert.equal((await worker.raw(cancel, proof)).status, 403);
});

test("a named site answers a signed read through a workerd Mailbox two seconds ahead", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f, 5_000, true, 2_000);
  const stop = new AbortController();
  const site = runRecognitionCollector(f.host.ports.catalog!, worker.selection, worker.send, stop.signal);
  try {
    const exited = site.then(() => assert.fail("collector exited early"));
    assert.deepEqual((await Promise.race([worker.client.read(f.jobId), exited])).intent, f.intent);
    assert.equal(f.offline.mock.callCount(), 0);
  } finally {
    stop.abort();
    await site;
  }
});

for (const mode of ["stall", "nonfinal chunk"]) {
  test("the short answer challenge releases a loop after a " + mode, { timeout: 30_000 }, async t => {
    const f = await song(t, { named: true });
    const config = f.host.configuration, ports = f.host.ports.catalog!;
    const sign = () => signCanonicalRequest(f.inputs.signer, config, "read", { jobId: f.jobId });
    const first = await sign(), later = await sign();
    const { selection } = await workerMailbox(t, f.service, f);
    const stop = new AbortController(), started = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    let polls = 0, leaseUntil = 0, pulls = 0, cancelled = 0, proofs = 0, challenging = false;
    const answers: string[] = [];
    const publisher = new Proxy(ports.publisher, { get(target, key) {
      const method = Reflect.get(target, key);
      if (key !== "signTypedData") return method;
      return (...args: unknown[]) => {
        if (challenging) proofs++;
        return method.apply(target, args);
      };
    } });
    const site = runRecognitionCollector({ ...ports, publisher }, selection, async request => {
      const [, , , , verb, path, id] = new URL(request.url).pathname.split("/");
      if (verb === "challenge") {
        if (path === "answer" && id === hashJson(first)) {
          challenging = true;
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              if (++pulls === 1) {
                started.resolve();
                if (mode === "nonfinal chunk") {
                  // Expire between read and delivery, before the next timer turn.
                  const now = Date.now;
                  t.mock.method(Date, "now", () => Math.max(leaseUntil, now()));
                  controller.enqueue(new Uint8Array([123]));
                }
              }
            },
            cancel() { cancelled++; return cleanup.promise; },
          }, { highWaterMark: 0 }));
        }
        if (polls >= 3) challenging = false;
        return Response.json({ nonce: hashJson(crypto.randomUUID()), expiresAt: Date.now() + 5_000 });
      }
      if (verb === "collect") {
        polls++;
        if (polls === 1) {
          leaseUntil = Date.now() + 1_500;
          return Response.json({ wire: first, generation: 1, leaseUntil });
        }
        // Both siblings remain in their original long polls. Only the
        // abandoned loop can collect this distinct question in time.
        if (polls === 4) return Response.json({ wire: later, generation: 1, leaseUntil: Date.now() + 3_000 });
        return new Promise<Response>(resolve => request.signal.addEventListener("abort",
          () => resolve(new Response(null, { status: 204 })), { once: true }));
      }
      await request.arrayBuffer();
      answers.push(path!);
      answered.resolve();
      return new Response(null, { status: 204 });
    }, stop.signal);
    try {
      const exited = site.then(() => assert.fail("collector exited early"));
      await Promise.race([started.promise, exited]);
      await Promise.race([answered.promise, exited, delay(3_500)]);
      t.diagnostic(JSON.stringify({ mode, pulls, cancelled, proofs, polls, answers: answers.length }));
      assert.deepEqual({ pulls, cancelled, proofs, answers }, { pulls: 1, cancelled: 1, proofs: 0, answers: [hashJson(later)] });
    } finally {
      cleanup.resolve();
      stop.abort();
      await site;
    }
    assert.equal(f.offline.mock.callCount(), 0);
  });
}

test("a single collector upload renews on accepted frames beyond the first lease", { timeout: 45_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f, 1_600);
  type Claim = { wire: CanonicalWireRequest; generation: number; leaseUntil: number };
  const claimed = Promise.withResolvers<Claim>(), finished = Promise.withResolvers<number>();
  const stop = new AbortController();
  let uploads = 0, chunks = 0, beyond = false;
  const site = runRecognitionCollector(f.host.ports.catalog!, worker.selection, async request => {
    const verb = new URL(request.url).pathname.split("/")[4];
    if (verb === "upload") {
      uploads++;
      const claim = await claimed.promise;
      const paced = request.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          if (++chunks === 2 || chunks === 3) await delay(900);
          if (Date.now() > claim.leaseUntil) beyond = true;
          controller.enqueue(chunk);
        },
      }));
      const result = await worker.send(new Request(request, { body: paced, duplex: "half" } as RequestInit));
      finished.resolve(result.status);
      return result;
    }
    const result = await worker.send(request);
    if (verb === "collect" && result.status === 200) claimed.resolve(await result.clone().json() as Claim);
    return result;
  }, stop.signal);
  try {
    const exited = site.then(() => assert.fail("collector exited early"));
    const audio = await Promise.race([worker.client.audio(f.intent), exited]);
    assert.deepEqual(audio, f.audio);
    assert.equal(await Promise.race([finished.promise, exited]), 200);
    assert.equal(uploads, 1);
    assert.ok(beyond);
    const state = await worker.progress(await claimed.promise);
    t.diagnostic(JSON.stringify({ chunks, uploads, beyond, state }));
    assert.deepEqual(state, { active: 0, sent: f.audio.length, reading: false, uploading: false, pending: 0, waits: 0 });
    assert.equal(f.offline.mock.callCount(), 0);
  } finally {
    stop.abort();
    await site;
  }
});
