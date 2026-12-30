import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { Effect } from "effect";
import { hashJson } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { resumeUncertainJob } from "../packages/community/publication-store.ts";
import { signCanonicalRequest, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { linuxRecognitionCollector } from "../services/linux-recognition-collector.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { fullRecording, sealSong, song } from "./fixtures/recognition-songs.ts";
import { rows } from "./recognition-reservation-helpers.ts";

test("only a fresh serving lease can start collection after refusal or hold", { timeout: 60_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  const owner = linuxRecognitionCollector();
  const unknown = worker.site(f, 0, "unknown");
  const catalog = f.host.ports.catalog!;
  let reads = 0, sends = 0;
  const ports = { ...catalog, currentConfiguration() { reads++; return catalog.currentConfiguration(); } };
  const admitted = { ports, selection: worker.selection, send(request: Request) { sends++; return unknown.send(request); } };
  const refused = new AbortController(), serving = new AbortController();
  try {
    await owner.start(new AbortController().signal, null);
    await owner.start(AbortSignal.abort(), admitted);
    assert.deepEqual([reads, sends], [0, 0]);

    const failure = owner.start(refused.signal, admitted);
    assert.equal(owner.start(refused.signal, admitted), failure);
    await assert.rejects(failure, { code: "collector_unavailable", status: 403 });
    assert.equal(reads, 1);
    const traffic = sends;
    const live = { ...admitted, send: worker.send };
    assert.equal(owner.start(refused.signal, live), failure);
    const done = owner.start(serving.signal, live);
    assert.equal(owner.start(serving.signal, live), done);
    assert.equal(owner.start(refused.signal, admitted), failure);
    refused.abort();
    const result = await Promise.race([worker.client.read(f.jobId), done.then(() => assert.fail("early exit"))]);
    assert.deepEqual(result.intent, f.intent);
    assert.equal(sends, traffic);
    serving.abort();
    await done;
    assert.equal(owner.start(serving.signal, live), done);
    assert.equal(f.offline.mock.callCount(), 0);
  } finally { await owner.stop(); }
});

test("two songs leave room for status and a replacement drains an interrupted authorization",
  { timeout: 120_000 }, async t => {
    let matches = 0;
    const f = await song(t, { named: true, wrapProvider: () => ({
      async request(request) {
        assert.equal(new URL(request.url).pathname, "/v1/identify");
        matches++;
        return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-match" }] } });
      },
    }) });
    const { service, host, jobId, intent } = f;
    const large = await sealSong(host, true, fullRecording());
    const worker = await workerMailbox(t, service, f);
    service.communityOverrides.set(intent.communityId, worker.client);
    const owner = linuxRecognitionCollector(), catalog = host.ports.catalog!, db = host.community.db;
    const step = () => Effect.runPromise(publicationStep(db, jobId, firstSongDriver(host.ports)));
    const id = reservationId(intent), operation = originalOperationId(id);
    const audio = await signCanonicalRequest(f.inputs.signer, host.configuration, "audio", { source: large.intent });
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const reserved = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const authorizations: CanonicalWireRequest[] = [];
    const answers = new Set<string>();
    let uploads = 0, peak = 0, nested = 0, questions = 0, shortestLeaseMs = Infinity;
    async function send(request: Request) {
      const route = new URL(request.url).pathname.split("/");
      if (route[4] === "upload") {
        peak = Math.max(peak, ++uploads);
        try {
          // Pause the small song at handoff. The large one's recipient stops after its first bytes.
          if (route[5] !== hashJson(audio) && uploads === 2) {
            held.resolve();
            await release.promise;
          }
          return await worker.send(request);
        } finally { uploads--; }
      }
      if (route[4] === "answer") answers.add(route[5]!);
      const response = await worker.send(request);
      if (route[4] === "collect" && response.status === 200) {
        const { wire, leaseUntil } = await response.clone().json() as { wire: CanonicalWireRequest; leaseUntil: number };
        questions++;
        shortestLeaseMs = Math.min(shortestLeaseMs, leaseUntil - Date.now());
        if (wire.payload.action === "read" && wire.body.jobId === jobId && uploads === 2) nested++;
        if (wire.payload.action === "authorize") authorizations.push(wire);
      }
      return response;
    }
    const first = new AbortController();
    const done = owner.start(first.signal, { selection: worker.selection, send, ports: {
      ...catalog,
      async authorizeRecognition(...args) {
        const window = await catalog.authorizeRecognition(...args);
        reserved.resolve();
        await finish.promise;
        return window;
      },
    } });
    const watch = <T>(task: Promise<T>) => Promise.race([task, done.then(() => assert.fail("early exit"))]);
    try {
      service.flags.loseReserveAck = true;
      assert.equal(await watch(step()), "uncertain");
      assert.equal(service.responses[0]!.status, 202);
      const response = await watch(worker.ask(audio));
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.ok((await reader.read()).value?.length);
      const small = worker.client.audio(intent);
      await watch(Promise.race([held.promise, small.then(() => assert.fail("upload escaped hold"))]));
      await resumeUncertainJob(db, jobId, host.session.account_id);
      assert.equal(await watch(step()), "uncertain");
      const status = service.responses.at(-1)!;
      assert.equal(status.path, "/v1/reservations/status");
      assert.equal(status.status, 202);
      assert.equal(JSON.parse(status.body).receipt.payload.reservationId, id);
      assert.ok(nested > 0);
      assert.equal(uploads, 2);
      const partial = await worker.progress({ wire: audio, generation: 1 });
      assert.ok(partial.uploading && partial.sent > 0 && partial.sent < large.audio.length);
      assert.equal((await worker.cancel(audio)).status, 204);
      release.resolve();
      await assert.rejects(async () => {
        while (!(await reader.read()).done) { /* drain bytes already in transit */ }
      });
      assert.deepEqual(await watch(small), f.audio);
      assert.equal((await worker.ask(audio)).status, 409);

      const interrupted = service.runShared(id);
      await watch(Promise.race([reserved.promise, interrupted.then(() => assert.fail("missing authorization"))]));
      const old = authorizations[0]!;
      const started = performance.now();
      let drained = false, queuedReads = 0, freshReads = 0;
      void done.then(() => { drained = true; }, () => { drained = true; });
      const queued = new AbortController();
      const skipped = owner.start(queued.signal, { selection: worker.selection, send, ports: {
        ...catalog, currentConfiguration() { queuedReads++; return catalog.currentConfiguration(); },
      } });
      const hold = owner.stop();
      const fresh = new AbortController();
      const resumed = owner.start(fresh.signal, { selection: worker.selection, send, ports: {
        ...catalog, currentConfiguration() { freshReads++; return catalog.currentConfiguration(); },
      } });
      await setImmediate();
      assert.equal(drained, false);
      assert.equal(freshReads, 0);
      assert.equal((await worker.cancel(old)).status, 204);
      await interrupted;
      assert.equal(matches, 0);
      assert.deepEqual(await rows(service.db, "shared_recognition_original_calls"), []);
      assert.deepEqual((await rows(db, "spending_reservations")).map(r => [r.reservation_id, r.status]),
        [[operation, "reserved"]]);
      finish.resolve();
      await Promise.all([done, skipped, hold]);
      const drainMs = performance.now() - started;
      assert.equal(queuedReads, 0);
      first.abort();
      queued.abort();

      const active = <T>(task: Promise<T>) => Promise.race([task, resumed.then(() => assert.fail("replacement exited"))]);
      const verified = await active(worker.client.audio(large.intent));
      assert.ok(Buffer.from(verified.buffer, verified.byteOffset, verified.byteLength).equals(large.audio));
      await active(service.runShared(id));
      for (let i = 0; i < 16 && service.wakes.length; i++) await active(service.deliverShared());
      await resumeUncertainJob(db, jobId, host.session.account_id);
      assert.equal(await active(step()), "failed");
      assert.equal(JSON.parse(service.responses.at(-1)!.body).receipt.payload.state, "recognition_music_match");
      assert.equal(answers.has(hashJson(old)), false);
      assert.notEqual(authorizations[1]!.payload.nonce, old.payload.nonce);
      assert.deepEqual(authorizations[1]!.body, old.body);
      assert.equal(matches, 1);
      const calls = await rows(service.db, "shared_recognition_original_calls");
      assert.deepEqual(calls.map(r => [r.operation_id, r.state]), [[operation, "received"]]);
      const spending = (await rows(db, "spending_reservations")).filter(r => r.asset === "recognition_requests");
      assert.deepEqual(spending.map(r => [r.reservation_id, r.request_hash, r.status, r.actual]),
        [[operation, hashJson(intent), "settled", "1"]]);
      assert.equal(host.posts.broadcasts(), 0);
      assert.equal(f.offline.mock.callCount(), 0);
      const closing = performance.now();
      await owner.stop();
      await resumed;
      t.diagnostic(JSON.stringify({ peak, nested, questions, shortestLeaseMs, partialBytes: partial.sent,
        verifiedBytes: verified.length, drainMs, stopMs: performance.now() - closing,
        authorizations: authorizations.length, matches, calls: calls.length, settlements: spending.length }));
    } finally {
      release.resolve();
      finish.resolve();
      await owner.stop();
    }
  });
