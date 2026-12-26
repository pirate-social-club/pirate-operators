import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import { isSharedConfiguration } from "../packages/community/config-manifest.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { loadJob, resumeUncertainJob } from "../packages/community/publication-store.ts";
import type { CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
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
    const site = runRecognitionCollector(f.host.ports.catalog!, worker.selection, async request => {
      if (request.url.endsWith("/challenge/collect")) {
        attempts.push(performance.now());
        if (attempts.length <= 3) return new Response(null, { status: 503 });
        if (attempts.length <= 6) throw new TypeError("transient transport loss");
      }
      const result = await worker.send(request);
      if (result.status === 204 && request.url.endsWith("/collect") && ++idle === 3) waiting.resolve();
      return result;
    }, stop.signal);
    try {
      await Promise.race([waiting.promise, site.then(() => assert.fail("collector stopped while idle"))]);
      assert.equal(reads, 0);
      assert.ok(attempts[3]! - attempts[0]! >= 150 && attempts[6]! - attempts[3]! >= 350);
      assert.ok(attempts.length <= 12);
      assert.deepEqual((await worker.client.read(f.jobId)).intent, f.intent);
      assert.ok(reads >= 3);
      const start = performance.now();
      stop.abort();
      await site;
      assert.ok(performance.now() - start < 1_000);
      t.diagnostic(JSON.stringify({ attempts: attempts.length, idle, reads, stopMs: performance.now() - start }));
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
