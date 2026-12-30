import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import { BaseError, ContractFunctionExecutionError, createPublicClient, http, HttpRequestError, TimeoutError, zeroAddress } from "viem";
import { isSharedConfiguration } from "../packages/community/config-manifest.ts";
import { canonical, CommunityError, hashJson } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { loadJob, resumeUncertainJob } from "../packages/community/publication-store.ts";
import { signCanonicalRequest, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { song } from "./fixtures/recognition-songs.ts";
import { rows } from "./recognition-reservation-helpers.ts";

test("the Worker consumes a scoped publisher challenge once, even across restart", { timeout: 60_000 }, async t => {
  const f = await song(t, { secondCommunity: true, named: true });
  const worker = await workerMailbox(t, f.service, f);
  const wire = await worker.signAudio();
  const raw = worker.raw;
  assert.equal((await raw("/open", { "content-type": "application/json" }, canonical(wire))).status, 403);
  assert.equal((await raw("/collect", {})).status, 403);
  const proof = await worker.proof("/collect");
  assert.equal((await raw("/cancel/" + hashJson(wire), proof)).status, 403);
  const expired = await worker.proof("/collect", -1);
  assert.equal((await raw("/collect", expired)).status, 403);
  // A correctly signed expiry chosen by the client is not the service grant.
  const changed = await worker.proof("/collect", 5_000);
  assert.equal((await raw("/collect", changed)).status, 403);
  const replay = await Promise.all([raw("/collect", proof), raw("/collect", proof)]);
  assert.deepEqual(replay.map(r => r.status).sort(), [204, 403]);
  await worker.reopen();
  assert.equal((await raw("/collect", proof)).status, 403);
  for (const role of ["prior", "other", "stale", "recognition"] as const)
    assert.equal((await worker.site(f, 0, role).post("/collect")).status, 403);
  const current = f.host.configuration;
  assert.ok(isSharedConfiguration(current));
  const prior = await worker.proof("/collect");
  f.host.changeConfiguration({ ...current, installationId: hashJson("replacement") });
  assert.equal((await raw("/collect", prior)).status, 403);
  f.host.changeConfiguration(current);
  const pending = await worker.proof("/collect");
  f.host.changeConfiguration({ ...current, publisher: f.service.apps[1]!.f.configuration.publisher });
  assert.equal((await raw("/collect", pending)).status, 403);
  f.host.changeConfiguration(current);
  const live = await worker.proof("/collect");
  await worker.reopen("tampered");
  assert.equal((await raw("/challenge/collect", {})).status, 403);
  assert.equal((await raw("/collect", live)).status, 403);
  await worker.reopen("disabled");
  assert.equal((await raw("/collect", pending)).status, 503);
  assert.equal(f.offline.mock.callCount(), 0);
});

test("a named site collects beside its open reserve and settles once after both collectors restart", { timeout: 120_000 }, async t => {
  let matches = 0;
  const f = await song(t, { named: true, wrapProvider: () => ({
    async request(request) {
      assert.equal(new URL(request.url).pathname, "/v1/identify");
      matches++;
      return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-match" }] } });
    },
  }) });
  const { host, jobId, intent, service } = f;
  const db = host.community.db, central = (table: string) => rows(service.db, "shared_recognition_" + table);
  const step = () => Effect.runPromise(publicationStep(db, jobId, firstSongDriver(host.ports)));
  const worker = await workerMailbox(t, service, f, 2_000);
  const id = reservationId(intent), operation = originalOperationId(id);
  service.communityOverrides.set(intent.communityId, worker.client);
  const seen = new Map<string, CanonicalWireRequest>();
  const generations: number[] = [];
  const authorizations: CanonicalWireRequest[] = [];
  function collect(drop?: "read" | "authorize") {
    const stopped = new AbortController();
    const lost = Promise.withResolvers<CanonicalWireRequest>();
    const done = runRecognitionCollector(host.ports.catalog!, worker.selection, async request => {
      const route = new URL(request.url).pathname.split("/");
      if (route[4] === "answer") {
        const wire = seen.get(route[5]!)!;
        if (wire.payload.action === "authorize") authorizations.push(wire);
        if (wire.payload.action === drop) {
          lost.resolve(wire);
          stopped.abort();
          throw stopped.signal.reason;
        }
      }
      const result = await worker.send(request);
      if (route[4] === "collect" && result.status === 200) {
        const { wire, generation } = await result.clone().json() as { wire: CanonicalWireRequest; generation: number };
        seen.set(hashJson(wire), wire);
        if (wire.payload.action === "read") generations.push(generation);
      }
      return result;
    }, stopped.signal);
    return {
      async stop() { stopped.abort(); await done; },
      watch<T>(task: Promise<T>) {
        return Promise.race([task, done.then<never>(() => { throw Error("collector exited early"); })]);
      },
      lost: lost.promise,
    };
  }
  let site = collect("read");
  try {
    service.flags.loseReserveAck = true;
    const reserve = step();
    const opening = await Promise.race([site.lost, reserve.then<never>(() => assert.fail("reserve returned before collection"))]);
    await site.stop();
    assert.deepEqual(opening.body, { jobId });
    assert.equal((await loadJob(db, jobId)).phase, "catalog_reserve");
    assert.equal(service.responses.length, 0);
    assert.deepEqual(await central("reservations"), []);
    site = collect("authorize");
    assert.equal(await site.watch(reserve), "uncertain");
    assert.deepEqual(generations.slice(0, 2), [1, 2]);
    assert.equal(service.responses[0]!.status, 202);
    const interrupted = service.runShared(id);
    const lost = await Promise.race([site.lost, interrupted.then<never>(() => assert.fail("authorization missing"))]);
    await site.stop();
    assert.deepEqual((await rows(db, "spending_reservations")).map(r => [r.reservation_id, r.amount, r.status]),
      [[operation, "1", "reserved"]]);
    assert.deepEqual(await central("original_calls"), []);
    assert.equal((await worker.cancel(lost)).status, 204);
    await interrupted;
    await worker.reopen();
    service.restart();
    assert.equal((await worker.ask(lost)).status, 409);
    site = collect();
    await site.watch(service.runShared(id));
    assert.notEqual(authorizations[1]!.payload.nonce, lost.payload.nonce);
    assert.deepEqual(authorizations[1]!.body, lost.body);
    for (let i = 0; i < 16 && service.wakes.length; i++) await site.watch(service.deliverShared());
    await resumeUncertainJob(db, jobId, host.session.account_id);
    assert.equal(await site.watch(step()), "failed");
    assert.equal(matches, 1);
    assert.equal(JSON.parse(service.responses.at(-1)!.body).receipt.payload.state, "recognition_music_match");
    assert.deepEqual((await rows(db, "spending_reservations")).filter(r => r.asset === "recognition_requests")
      .map(r => [r.reservation_id, r.request_hash, r.amount, r.status, r.actual]),
      [[operation, hashJson(intent), "1", "settled", "1"]]);
    assert.deepEqual((await central("original_calls")).map(r => [r.operation_id, r.state]), [[operation, "received"]]);
    assert.equal((await central("quota_charges")).filter(r => r.operation_id === operation).length, 2);
    assert.equal(host.posts.broadcasts(), 0);
    assert.equal(f.offline.mock.callCount(), 0);
    t.diagnostic(JSON.stringify({ generations, questions: seen.size, settled: 1, ...service.counts }));
  } finally {
    await site.stop();
  }
});

test("idle collection avoids repeated authority reads, recovers temporary failures and stops promptly",
  { timeout: 60_000 }, async t => {
    const f = await song(t, { named: true });
    let reads = 0;
    const worker = await workerMailbox(t, { ...f.service, collectorConfiguration(id) {
      reads++;
      return f.service.collectorConfiguration(id);
    } }, f);
    const stop = new AbortController();
    const attempts: number[] = [];
    const waiting = Promise.withResolvers<void>();
    let idle = 0;
    const active = new Map<Request, { since: number; settled: Promise<number> }>();
    const started = performance.now();
    const site = runRecognitionCollector(f.host.ports.catalog!, worker.selection, async request => {
      if (request.url.endsWith("/challenge/collect")) {
        attempts.push(performance.now());
        if (attempts.length <= 3) return new Response(null, { status: 503 });
        if (attempts.length <= 6) throw new TypeError("transient transport loss");
      }
      const finished = Promise.withResolvers<number>();
      active.set(request, { since: performance.now(), settled: finished.promise });
      const result = await worker.send(request).finally(() => {
        active.delete(request);
        finished.resolve(performance.now());
      });
      if (result.status === 204 && request.url.endsWith("/collect") && ++idle === 3) waiting.resolve();
      return result;
    }, stop.signal);
    try {
      await Promise.race([waiting.promise, site.then(() => assert.fail("collector stopped while idle"))]);
      const idleMs = performance.now() - started;
      assert.equal(reads, 0);
      assert.ok(attempts[3]! - attempts[0]! >= 150 && attempts[6]! - attempts[3]! >= 350);
      assert.ok(attempts.length <= 12);
      const reading = performance.now();
      assert.deepEqual((await worker.client.read(f.jobId)).intent, f.intent);
      assert.ok(reads >= 3);
      const start = performance.now();
      const outstanding = Array.from(active);
      stop.abort();
      const abortMs = performance.now() - start;
      await site;
      const stopMs = performance.now() - start;
      t.diagnostic(JSON.stringify({ idleMs, readMs: start - reading, abortMs, stopMs,
        attempts: attempts.length, idle, reads, outstanding: outstanding.length, activeAtStop: active.size }));
      // The caller can stop before the underlying adapter finishes. Observe
      // both clocks even when the client misses its deadline.
      for (const [request, { since, settled }] of outstanding) {
        t.diagnostic(JSON.stringify({ phase: new URL(request.url).pathname.split("/")[4],
          pendingMs: start - since, settledMs: (await settled) - start, aborted: request.signal.aborted }));
        assert.ok(request.signal.aborted);
      }
      assert.ok(stopMs < 1_000, `collector stop took ${stopMs} ms`);
    } finally { stop.abort(); await site; }
  });

test("a waiting collector rechecks the active publisher before disclosure and refuses a changed site",
  { timeout: 60_000 }, async t => {
    const f = await song(t, { named: true, secondCommunity: true });
    const worker = await workerMailbox(t, f.service, f);
    const stop = new AbortController();
    const waiting = Promise.withResolvers<void>();
    let disclosed = 0, polls = 0;
    const site = runRecognitionCollector(f.host.ports.catalog!, worker.selection, async request => {
      const result = worker.send(request);
      const collecting = request.url.endsWith("/collect") && !request.url.includes("/challenge/");
      if (collecting && ++polls === 3) waiting.resolve();
      const response = await result;
      if (collecting && response.status === 200) disclosed++;
      return response;
    }, stop.signal);
    const refused = assert.rejects(site, { code: "collector_unavailable" });
    try {
      await waiting.promise;
      const current = f.host.configuration;
      // Let the recognition role open under the original configuration,
      // then return a changed publisher to the waking collectors.
      const read = f.service.collectorConfiguration;
      let opening = true;
      f.service.collectorConfiguration = async id => {
        const config = await read(id);
        if (opening) { opening = false; return config; }
        return { ...config, publisher: f.service.apps[1]!.f.configuration.publisher };
      };
      const wire = await worker.signAudio();
      const pending = worker.ask(wire, 3_000);
      await refused;
      assert.equal(disclosed, 0);
      assert.equal((await pending).status, 504);
      assert.deepEqual(await rows(f.host.community.db, "spending_reservations"), []);
      assert.equal(current.publisher, worker.selection.publisher);
    } finally { stop.abort(); }
  });

test("stopping during a read, signed wait or returning response discards outstanding work", { timeout: 60_000 }, async t => {
  const f = await song(t, { named: true });
  const ports = f.host.ports.catalog!;
  const timings: number[] = [];
  const discarded: number[] = [];
  for (const phase of ["site read", "challenge", "idle wait", "registry after wait", "claim returning", "answer returning"]) {
    const stop = new AbortController();
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let registryReads = 0, sends = 0, answers = 0, late = 0, cancelled = 0;
    const readDone = Promise.withResolvers<number>();
    const waits: Promise<number>[] = [];
    const worker = await workerMailbox(t, { ...f.service, async collectorConfiguration(id) {
      // The opening request reads first. All other reads follow a signed wait.
      if (++registryReads > 1 && phase === "registry after wait" && !stop.signal.aborted) {
        held.resolve();
        await release.promise;
        try { return await f.service.collectorConfiguration(id); }
        finally { readDone.resolve(performance.now()); }
      }
      return f.service.collectorConfiguration(id);
    } }, f);
    const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "read", { jobId: f.jobId });
    const pending = ["site read", "challenge", "idle wait"].includes(phase) ? undefined : worker.ask(wire);
    const started = performance.now();
    const site = runRecognitionCollector({ ...ports, async currentConfiguration() {
      if (phase === "site read") {
        held.resolve();
        await release.promise;
        try { return await ports.currentConfiguration(); }
        finally { readDone.resolve(performance.now()); }
      }
      return ports.currentConfiguration();
    } }, worker.selection, async request => {
      if (stop.signal.aborted) late++;
      sends++;
      const verb = new URL(request.url).pathname.split("/")[4];
      if (verb === "answer") answers++;
      const sending = worker.send(request);
      if (phase === "idle wait" && verb === "collect") {
        const settled = () => performance.now();
        waits.push(sending.then(settled, settled));
        if (waits.length === 3) held.resolve();
      }
      const response = await sending;
      if (phase === "challenge" && verb === "challenge" ||
          phase === "claim returning" && verb === "collect" && response.status === 200 ||
          phase === "answer returning" && verb === "answer") {
        // The peer already returned. Simulate an adapter that cannot be
        // interrupted between receiving the headers and handing off the body.
        held.resolve();
        await release.promise;
        if (response.body) return new Response(new ReadableStream({
          cancel() { cancelled++; return response.body!.cancel(); },
          async pull(controller) {
            controller.enqueue(new Uint8Array(await response.arrayBuffer()));
            controller.close();
          },
        }, { highWaterMark: 0 }));
      }
      return response;
    }, stop.signal);
    try {
      await Promise.race([held.promise, site.then(() => assert.fail("collector exited before " + phase))]);
      if (phase === "idle wait") await delay(50);
      const stopping = performance.now();
      stop.abort();
      const drained = delay(1_300).then(() => { release.resolve(); return performance.now(); });
      await site;
      const stopMs = performance.now() - stopping;
      timings.push(stopMs);
      const released = await drained;
      const readMs = phase === "site read" || phase === "registry after wait"
        ? (await readDone.promise) - stopping : undefined;
      const settledMs = (await Promise.all(waits)).map(time => time - stopping);
      await delay(50);
      t.diagnostic(JSON.stringify({ phase, workMs: stopping - started, stopMs, settledMs,
        heldMs: released - stopping, readMs, sends, answers, late, cancelled }));
      if (phase === "idle wait") assert.equal(settledMs.filter(ms => ms >= 0).length, 3);
      if (phase === "claim returning" || phase === "challenge") discarded.push(cancelled);
      assert.equal(late, 0);
      assert.equal(answers, phase === "answer returning" ? 1 : 0);
      if (pending) {
        if (!answers) await worker.cancel(wire);
        assert.equal((await pending).status, answers ? 200 : 504);
      }
    } finally { release.resolve(); stop.abort(); await site; }
  }
  assert.ok(timings.every(ms => ms < 1_000), JSON.stringify(timings));
  assert.ok(discarded.every(n => n > 0));
});

test("collector shutdown does not wait for oversized claim cleanup", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  const stop = new AbortController(), cleaning = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const site = runRecognitionCollector(f.host.ports.catalog!, worker.selection, async request => {
    if (new URL(request.url).pathname.split("/")[4] !== "collect") return worker.send(request);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(128 * 1024)); },
      cancel() {
        cleaning.resolve();
        return release.promise;
      },
    }));
  }, stop.signal);
  try {
    await Promise.race([cleaning.promise, site.then(() => assert.fail("collector exited before cleanup"))]);
    const start = performance.now();
    stop.abort();
    const timer = setTimeout(() => release.resolve(), 1_300);
    try { await site; } finally { clearTimeout(timer); }
    const stopMs = performance.now() - start;
    t.diagnostic(JSON.stringify({ phase: "oversized claim cleanup", stopMs }));
    assert.ok(stopMs < 1_000, `collector stop took ${stopMs} ms`);
  } finally { release.resolve(); stop.abort(); await site; }
});

for (const boundary of ["stop", "lease expiry", "live claim"]) {
  test("closing configuration read after a local lookup under " + boundary, { timeout: 30_000 }, async t => {
    const f = await song(t, { named: true });
    const worker = await workerMailbox(t, f.service, f, 1_500);
    const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "find_publication",
      { postId: hashJson("absent publication"), revision: 1 });
    const pending = worker.ask(wire);
    const ports = f.host.ports.catalog!, stop = new AbortController();
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let resumed = false, lateReads = 0, answers = 0, leaseUntil = 0;
    // A missing publication goes straight from its real D1 lookup to the
    // closing authority check. Hold the result after all database I/O.
    function holdLookup<T extends object>(target: T): T {
      return new Proxy(target, { get(object, key) {
        const method = Reflect.get(object, key);
        if (typeof method !== "function") return method;
        if (key === "first") return async (...args: unknown[]) => {
          const result = await method.apply(object, args);
          held.resolve();
          await release.promise;
          resumed = true;
          return result;
        };
        if (key === "withSession" || key === "prepare" || key === "bind")
          return (...args: unknown[]) => holdLookup(method.apply(object, args));
        return method.bind(object);
      } });
    }
    const site = runRecognitionCollector({ ...ports, db: holdLookup(ports.db),
      async currentConfiguration() {
        if (resumed) lateReads++;
        return ports.currentConfiguration();
      },
    }, worker.selection, async request => {
      const verb = new URL(request.url).pathname.split("/")[4];
      if (verb === "answer") answers++;
      const result = await worker.send(request);
      if (verb === "collect" && result.status === 200)
        leaseUntil = (await result.clone().json() as { leaseUntil: number }).leaseUntil;
      return result;
    }, stop.signal);
    try {
      await Promise.race([held.promise, site.then(() => assert.fail("collector exited before local read"))]);
      assert.ok(leaseUntil > Date.now());
      if (boundary !== "live claim") {
        // Retire the question so no second collector can reclaim it.
        await worker.cancel(wire);
        assert.equal((await pending).status, 504);
        if (boundary === "stop") stop.abort();
        else await delay(Math.max(0, leaseUntil - Date.now()) + 10);
      }
      release.resolve();
      if (boundary === "live claim") {
        assert.equal((await pending).status, 200);
      } else {
        // Drain the lookup continuation before the next poll's backoff.
        await setImmediate();
      }
      stop.abort();
      await site;
      t.diagnostic(JSON.stringify({ boundary, lateReads, answers }));
      assert.ok(resumed);
      if (boundary === "live claim") {
        assert.ok(lateReads > 0);
        assert.equal(answers, 1);
      } else {
        assert.equal(lateReads, 0);
        assert.equal(answers, 0);
      }
    } finally {
      release.resolve();
      stop.abort();
      await site;
    }
  });
}

test("expiry during a valid signed wait is a poll timeout and cannot revive its proof", { timeout: 45_000 }, async t => {
  const f = await song(t, { named: true });
  let reads = 0;
  const worker = await workerMailbox(t, { ...f.service, async collectorConfiguration(id) {
    if (++reads === 2) await delay(10_100);
    return f.service.collectorConfiguration(id);
  } }, f);
  const headers = { ...await worker.proof("/collect"), prefer: "wait=5" };
  const waiting = worker.raw("/collect", headers);
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "read", { jobId: f.jobId });
  const question = worker.ask(wire);
  const expired = await waiting;
  assert.equal((await worker.raw("/collect", headers)).status, 403);
  const fresh = await worker.collect();
  assert.equal(fresh.generation, 1);
  assert.equal(await worker.answer(fresh, await worker.produce(fresh)), 204);
  assert.equal((await question).status, 200);
  assert.equal(expired.status, 408);
});

test("a delayed claim cannot dispatch after lease turnover", { timeout: 45_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f, 1_500);
  const ports = f.host.ports.catalog!, stop = new AbortController();
  const generations: number[] = [], answers: number[] = [];
  let dispatches = 0;
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "authorize",
    { source: f.intent, operationId: originalOperationId(reservationId(f.intent)) });
  const question = worker.ask(wire);
  const site = runRecognitionCollector({ ...ports, async authorizeRecognition(id, hash) {
    dispatches++;
    return ports.authorizeRecognition(id, hash);
  } }, worker.selection, async request => {
    const route = new URL(request.url).pathname.split("/");
    if (route[4] === "answer") answers.push(Number(route[6]));
    const result = await worker.send(request);
    if (route[4] === "collect" && result.status === 200) {
      const { generation } = await result.clone().json() as { generation: number };
      generations.push(generation);
      if (generation === 1) await delay(1_600);
    }
    return result;
  }, stop.signal);
  try {
    const reply = await Promise.race([question, site.then(() => assert.fail("collector exited during turnover"))]);
    assert.equal(reply.status, 200);
    await delay(500);
    assert.deepEqual(generations, [1, 2]);
    assert.deepEqual(answers, [2]);
    assert.equal(dispatches, 1);
    assert.equal((await rows(f.host.community.db, "spending_reservations")).length, 1);
  } finally { stop.abort(); await site; }
});

test("temporary site reads back off before polling and abandon an unverified claim", { timeout: 45_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f, 1_500);
  const ports = f.host.ports.catalog!, stop = new AbortController();
  const reads: number[] = [], generations: number[] = [], answers: number[] = [];
  let failed = false;
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "read", { jobId: f.jobId });
  const pending = worker.ask(wire, 8_000);
  const site = runRecognitionCollector({ ...ports, async currentConfiguration() {
    reads.push(performance.now());
    if (reads.length <= 2) throw new TypeError("temporary configuration transport failure");
    if (!failed && generations.length === 1) {
      failed = true;
      throw new CommunityError("configuration_read_timeout", 504);
    }
    return ports.currentConfiguration();
  } }, worker.selection, async request => {
    assert.ok(reads.length >= 3);
    const route = new URL(request.url).pathname.split("/");
    if (route[4] === "answer") answers.push(Number(route[6]));
    const result = await worker.send(request);
    if (route[4] === "collect" && result.status === 200)
      generations.push((await result.clone().json() as { generation: number }).generation);
    return result;
  }, stop.signal);
  try {
    const reply = await Promise.race([pending, site.then(() => assert.fail("collector exited"))]);
    assert.equal(reply.status, 200);
    assert.ok(reads[1] - reads[0] >= 150 && reads[2] - reads[1] >= 350);
    assert.ok(failed);
    assert.deepEqual(generations, [1, 2]);
    assert.deepEqual(answers, [2]);
  } finally {
    stop.abort();
    await worker.cancel(wire);
    await pending;
    await site;
  }
});

test("a refusal or unrelated conflict ends polling without retry", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  const ports = f.host.ports.catalog!;
  for (const status of [403, 409]) {
    let attempts = 0;
    const stop = AbortSignal.timeout(3_000);
    await assert.rejects(runRecognitionCollector(ports, worker.selection, async request => {
      if (request.url.includes("/challenge/")) return worker.send(request);
      attempts++;
      return new Response(null, { status });
    }, stop), { code: "collector_unavailable", status });
    assert.ok(attempts > 0 && attempts <= 3);
    const error = new CommunityError("configuration_changed", status);
    let reads = 0;
    await assert.rejects(runRecognitionCollector({ ...ports, async currentConfiguration() {
      reads++;
      throw error;
    } }, worker.selection, worker.send, stop), e => e === error);
    assert.equal(reads, 1);
  }
});
test("a lost acknowledgement retires the answer or upload and refreshes authority before polling",
  { timeout: 30_000 }, async t => {
    const f = await song(t, { named: true });
    const worker = await workerMailbox(t, f.service, f);
    const ports = f.host.ports.catalog!;
    for (const status of [408, 429, 503]) {
      const stop = new AbortController(), resumed = Promise.withResolvers<void>();
      let polls = 0, deliveries = 0, refreshes = 0, lostAt = 0;
      const site = runRecognitionCollector({ ...ports, async currentConfiguration() {
        if (lostAt && ++refreshes === 1) throw new Error("Network connection lost.");
        return ports.currentConfiguration();
      } }, worker.selection, async request => {
        const route = new URL(request.url).pathname.split("/")[4];
        if (route === "collect" && ++polls <= 2) {
          // Keep the other readers on their initial polls until shutdown.
          return new Promise<Response>((_, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
          });
        }
        if (lostAt && route === "challenge") {
          assert.equal(refreshes, 2);
          assert.ok(performance.now() - lostAt >= 500);
          resumed.resolve();
        }
        const reply = await worker.send(request);
        if (route !== "answer" && route !== "upload") return reply;
        assert.equal(++deliveries, 1);
        assert.equal(reply.status, route === "upload" ? 200 : 204);
        await reply.body?.cancel();
        lostAt = performance.now();
        return new Response(null, { status });
      }, stop.signal);
      try {
        const read = status === 503 ? worker.client.audio(f.intent) : worker.client.read(f.jobId);
        await Promise.race([Promise.all([read, resumed.promise]), site.then(() => assert.fail("early exit"))]);
        assert.equal(deliveries, 1);
      } finally { stop.abort(); await site; }
    }
  });

test("an answer conflict never repeats the same reservation or answer", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f, 1_500);
  const ports = f.host.ports.catalog!, stop = new AbortController();
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "authorize",
    { source: f.intent, operationId: originalOperationId(reservationId(f.intent)) });
  let reservations = 0, answers = 0;
  const pending = worker.ask(wire, 3_500);
  const site = runRecognitionCollector({ ...ports, async authorizeRecognition(id, hash) {
    reservations++;
    return ports.authorizeRecognition(id, hash);
  } }, worker.selection, async request => {
    if (new URL(request.url).pathname.split("/")[4] === "answer") {
      answers++;
      await request.body?.cancel();
      return new Response(null, { status: 409 });
    }
    return worker.send(request);
  }, stop.signal);
  try {
    assert.equal((await Promise.race([pending, site.then(() => assert.fail("collector exited"))])).status, 504);
    assert.equal(reservations, 1);
    assert.equal(answers, 1);
    assert.equal((await rows(f.host.community.db, "spending_reservations")).length, 1);
  } finally { stop.abort(); await site; }
});

// Capture real Node fetch and viem failures before song() blocks fetch.
// Loopback is the only interface in the hosted root test network.
// The name localhost can mean ::1 to listen and 127.0.0.1 to connect while
// another test holds an extra address there, so both sides use the address.
async function interruptedRead(t: TestContext, contract: boolean, reset = true) {
  let cuts = 0;
  const listener = createServer(socket => {
    socket.once("data", () => {
      cuts++;
      if (reset) socket.resetAndDestroy();
      else socket.destroy();
    });
  }).listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    const client = createPublicClient({
      transport: http("http://127.0.0.1:" + address.port, { retryCount: 0, timeout: 3_000 }),
    });
    const failure = await (contract ? client.readContract({
      address: zeroAddress, functionName: "configuration",
      abi: [{ type: "function", name: "configuration", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }],
    }) : client.getChainId()).then(() => assert.fail("received a response"), (error: unknown) => error);
    assert.equal(cuts, 1);
    assert.ok(failure instanceof BaseError);
    const transport = failure.walk(error => error instanceof HttpRequestError);
    assert.ok(transport instanceof HttpRequestError);
    assert.equal(transport.status, undefined);
    assert.ok(transport.cause instanceof TypeError);
    const socket = transport.cause.cause;
    assert.ok(socket instanceof Error && "code" in socket);
    t.diagnostic(JSON.stringify({ cut: failure.name, reset, socketCode: socket.code, cuts,
      cause: failure.cause instanceof Error ? failure.cause.name : undefined }));
    assert.ok(contract ? failure instanceof ContractFunctionExecutionError : failure instanceof HttpRequestError);
    return failure;
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
}

function contractReadFailure(cause: BaseError) {
  return new ContractFunctionExecutionError(cause, {
    abi: [{ type: "function", name: "configuration", stateMutability: "view", inputs: [], outputs: [] }],
    functionName: "configuration",
  });
}

for (const [phase, wrapped] of [["startup", false], ["claim", false], ["startup", true], ["claim", true],
  ["startup", "socket"], ["claim", "socket"]] as const) {
  const label = wrapped === "socket" ? " after a loopback reset" : wrapped ? " after a dropped connection or wrapped failure" : "";
  test("viem transport failures at " + phase + label + " require backoff and fresh authority before reservation",
    { timeout: 45_000 }, async t => {
      const cuts = wrapped === "socket" ? [
        await interruptedRead(t, phase === "claim"), await interruptedRead(t, phase === "claim", false),
      ] : undefined;
      const f = await song(t, { named: true });
      const worker = await workerMailbox(t, f.service, f, 2_000);
      const ports = f.host.ports.catalog!, stop = new AbortController();
      const url = "https://registry.invalid";
      const unavailable = new HttpRequestError({ url, status: 503 });
      const timeout = new TimeoutError({ url, body: {} });
      const dropped = new HttpRequestError({ url, cause: new TypeError("fetch failed") });
      const failures = phase === "startup" ? [unavailable, timeout] : [timeout, unavailable];
      const wrappedFailures = phase === "startup" ? [dropped, contractReadFailure(unavailable)]
        : [contractReadFailure(dropped), contractReadFailure(timeout)];
      const faults = cuts ?? (wrapped ? wrappedFailures : failures);
      const attempts: number[] = [], generations: number[] = [], answers: number[] = [];
      let confirmed = -1, reservations = 0;
      const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "authorize",
        { source: f.intent, operationId: originalOperationId(reservationId(f.intent)) });
      const question = worker.ask(wire, 10_000);
      const site = runRecognitionCollector({ ...ports,
        async currentConfiguration() {
          const generation = generations.at(-1) ?? 0;
          if (phase === "startup" || generation > 0) {
            attempts.push(performance.now());
            if (faults.length) {
              confirmed = -1;
              throw faults.shift();
            }
          }
          const config = await ports.currentConfiguration();
          confirmed = generation;
          return config;
        },
        async authorizeRecognition(id, hash) {
          assert.equal(confirmed, phase === "startup" ? 1 : 2);
          reservations++;
          return ports.authorizeRecognition(id, hash);
        },
      }, worker.selection, async request => {
        const route = new URL(request.url).pathname.split("/");
        if (phase === "startup") assert.ok(confirmed >= 0);
        if (route[4] === "answer") answers.push(Number(route[6]));
        const result = await worker.send(request);
        if (route[4] === "collect" && result.status === 200)
          generations.push((await result.clone().json() as { generation: number }).generation);
        return result;
      }, stop.signal);
      try {
        const reply = await Promise.race([question, site.then(() => assert.fail("collector exited"))]);
        const start = performance.now();
        stop.abort();
        await site;
        const stopMs = performance.now() - start;
        const gaps = [attempts[1] - attempts[0], attempts[2] - attempts[1]];
        t.diagnostic(JSON.stringify({ phase, wrapped, gaps, generations, answers, reservations, stopMs }));
        assert.ok(stopMs < 1_000);
        assert.ok(gaps[0] >= 150 && gaps[1] >= 350);
        assert.equal(reply.status, 200);
        assert.deepEqual(generations, phase === "startup" ? [1] : [1, 2]);
        assert.deepEqual(answers, phase === "startup" ? [1] : [2]);
        assert.equal(reservations, 1);
        assert.equal((await rows(f.host.community.db, "spending_reservations")).length, 1);
      } finally {
        stop.abort();
        await worker.cancel(wire);
        await question;
        await site;
      }
    });
}

test("permanent viem refusals and malformed configuration reads stop before polling", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  const url = "https://registry.invalid";
  for (const error of [
    new HttpRequestError({ url, status: 403 }), new HttpRequestError({ url, status: 409 }),
    new HttpRequestError({ url, status: 200, cause: new SyntaxError("invalid response") }),
    new BaseError("unexpected reader failure"), new SyntaxError("invalid configuration"),
    new HttpRequestError({ url }),
    new HttpRequestError({ url, cause: new DOMException("interrupted", "AbortError") }),
    new HttpRequestError({ url, cause: new TypeError("fetch failed", { cause: new Error("ECONNRESET") }) }),
    contractReadFailure(new HttpRequestError({ url, cause: new TypeError("fetch failed", {
      cause: Object.assign(new Error("bad configuration"), { code: "ERR_INVALID_URL" }),
    }) })),
    contractReadFailure(new HttpRequestError({ url, status: 403, cause: new TimeoutError({ url, body: {} }) })),
    contractReadFailure(new HttpRequestError({ url, status: 200, cause: new TypeError("invalid response") })),
    contractReadFailure(new HttpRequestError({ url, cause: new SyntaxError("invalid response") })),
  ]) {
    let reads = 0, sends = 0;
    await assert.rejects(runRecognitionCollector({ ...f.host.ports.catalog!, async currentConfiguration() {
      reads++;
      throw error;
    } }, worker.selection, async request => {
      sends++;
      return worker.send(request);
    }, AbortSignal.timeout(3_000)), e => e === error);
    assert.equal(reads, 1);
    assert.equal(sends, 0);
  }
});

test("stopping during wrapped configuration backoff does not start a poll", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  const stop = new AbortController(), fourth = Promise.withResolvers<void>();
  let reads = 0, sends = 0;
  const site = runRecognitionCollector({ ...f.host.ports.catalog!, async currentConfiguration() {
    if (++reads === 4) fourth.resolve();
    throw contractReadFailure(new TimeoutError({ url: "https://registry.invalid", body: {} }));
  } }, worker.selection, async request => {
    sends++;
    return worker.send(request);
  }, stop.signal);
  try {
    await Promise.race([fourth.promise, site.then(() => assert.fail("collector exited before backoff"))]);
    const waiting = performance.now();
    await delay(25);
    const start = performance.now();
    stop.abort();
    await site;
    const stopMs = performance.now() - start;
    t.diagnostic(JSON.stringify({ phase: "configuration backoff", waitMs: start - waiting, stopMs, reads, sends }));
    assert.ok(stopMs < 1_000);
    assert.equal(reads, 4);
    assert.equal(sends, 0);
  } finally { stop.abort(); await site; }
});

test("a fresh configuration mismatch ends recovery before a poll", { timeout: 30_000 }, async t => {
  const f = await song(t, { named: true });
  const worker = await workerMailbox(t, f.service, f);
  let reads = 0, sends = 0;
  await assert.rejects(runRecognitionCollector({ ...f.host.ports.catalog!, async currentConfiguration() {
    if (++reads === 1) throw contractReadFailure(new TimeoutError({ url: "https://registry.invalid", body: {} }));
    const config = f.host.configuration;
    assert.ok(isSharedConfiguration(config));
    return { ...config, installationId: hashJson("replaced") };
  } }, worker.selection, async request => {
    sends++;
    return worker.send(request);
  }, AbortSignal.timeout(3_000)), { code: "collector_installation_changed" });
  assert.equal(reads, 2);
  assert.equal(sends, 0);
});

test("a disconnected configuration read after reservation cannot retry dispatch", { timeout: 30_000 }, async t => {
  const failure = await interruptedRead(t, true);
  const f = await song(t, { named: true });
  const ports = f.host.ports.catalog!, worker = await workerMailbox(t, f.service, f);
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "authorize",
    { source: f.intent, operationId: originalOperationId(reservationId(f.intent)) });
  let reservations = 0, answers = 0;
  const question = worker.ask(wire, 8_000);
  try {
    await assert.rejects(runRecognitionCollector({ ...ports,
      async currentConfiguration() {
        if (reservations) throw failure;
        return ports.currentConfiguration();
      },
      async authorizeRecognition(id, hash) {
        const window = await ports.authorizeRecognition(id, hash);
        reservations++;
        return window;
      },
    }, worker.selection, async request => {
      if (new URL(request.url).pathname.split("/")[4] === "answer") answers++;
      return worker.send(request);
    }, AbortSignal.timeout(6_000)), e => e === failure);
    assert.equal(reservations, 1);
    assert.equal(answers, 0);
    assert.equal((await rows(f.host.community.db, "spending_reservations")).length, 1);
  } finally {
    await worker.cancel(wire);
    await question;
  }
});
