import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { Effect } from "effect";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { hashJson } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { loadJob, resumeUncertainJob } from "../packages/community/publication-store.ts";
import type { CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { verifyReservation } from "../packages/recognition/reservation-receipt.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { recognitionMailbox } from "./fixtures/recognition-mailbox.ts";
import { sealSong, song } from "./fixtures/recognition-songs.ts";
import { rows } from "./recognition-reservation-helpers.ts";

type Fixture = Awaited<ReturnType<typeof song>>;
type Delivery = { wire: CanonicalWireRequest; response: Response; answer(reply: Response): boolean };

// The site polls even while a lease, a handler or an earlier answer is waiting.
// A restart drops all waiters. Only the ordinary databases and queue survive.
function collectSite({ service, host, inputs }: Fixture, channel: symbol) {
  const mailbox = recognitionMailbox(host.configuration, channel);
  const lifetime = new AbortController();
  const failed = Promise.withResolvers<never>();
  const holds = new Map<string, (delivery: Delivery) => void>();
  service.communityOverrides.set(host.configuration.communityId, canonicalCommunityClient({
    ...inputs,
    async transport(request) {
      return mailbox.transport(new Request(request.url, {
        method: request.method, redirect: request.redirect, headers: request.headers,
        signal: AbortSignal.any([request.signal, lifetime.signal]), body: await request.text(),
      }));
    },
  }));
  async function poll() {
    const question = mailbox.collect(channel);
    if (!question) return;
    const wire = await question.request.clone().json() as CanonicalWireRequest;
    // Use the same canonical handler as the single-slot control. The
    // reservation fixture's historical deployment has no Web2 router.
    const response = await communityCanonicalFetch(question.request, host.ports.catalog!);
    assert.equal(response.status, 200, `site refused ${wire.payload.action}`);
    const answer = (reply: Response) => question.answer(channel, reply);
    const hold = holds.get(wire.payload.action);
    if (hold) {
      holds.delete(wire.payload.action);
      hold({ wire, response, answer });
    } else assert.ok(answer(response));
  }
  const timer = setInterval(() => { void poll().catch(failed.reject); }, 2);
  return {
    stop() { clearInterval(timer); lifetime.abort(); },
    hold(action: "read" | "authorize", run: Promise<unknown>) {
      const next = Promise.withResolvers<Delivery>();
      holds.set(action, next.resolve);
      return Promise.race([next.promise, failed.promise, run.then<never>(() => {
        assert.fail(`caller finished before the site collected ${action}`);
      })]);
    },
    watch<T>(run: Promise<T>) { return Promise.race([run, failed.promise]); },
  };
}

test("two open reserves collect in reverse order and a lost allowance answer recovers once", async (t) => {
  // Explicit simulated provider. One commercial match, then the fixture's
  // ordinary no-match, upload and verification for the other recording.
  let matches = 0;
  const a = await song(t, { wrapProvider: inner => ({
    async request(request) {
      if (!matches && new URL(request.url).pathname === "/v1/identify") {
        matches++;
        return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-track" }] } });
      }
      return inner.request(request);
    },
  }) });
  const { service, host, offline } = a;
  const b = await sealSong(host, true);
  assert.notEqual(a.intent.audioSha256, b.intent.audioSha256);
  const db = host.community.db;
  const step = (id: string) => Effect.runPromise(publicationStep(db, id, firstSongDriver(host.ports)));
  const central = (table: string) => rows(service.db, "shared_recognition_" + table);
  const channel = Symbol("authenticated site");
  let site = collectSite(a, channel);
  const first = step(a.jobId);
  let second: ReturnType<typeof step> | undefined;
  try {
    const opening = await site.hold("read", first);
    assert.deepEqual(opening.wire.body, { jobId: a.jobId });
    assert.equal((await loadJob(db, a.jobId)).phase, "catalog_reserve");
    assert.deepEqual(await central("reservations"), []);
    second = step(b.jobId);
    const overlapping = await site.hold("read", second);
    assert.deepEqual(overlapping.wire.body, { jobId: b.jobId });
    assert.deepEqual(service.requests.map(r => new URL(r.url).pathname), ["/v1/reservations", "/v1/reservations"]);
    assert.equal(service.responses.length, 0);
    assert.deepEqual(await central("reservations"), []);
    assert.equal(opening.answer(overlapping.response), false);
    service.flags.loseReserveAck = true;
    assert.ok(overlapping.answer(overlapping.response));
    assert.equal(await second, "uncertain");
    assert.deepEqual((await central("reservations")).map(r => r.job_id), [b.jobId]);
    assert.ok(opening.answer(opening.response));
    assert.equal(await first, "uncertain");
    assert.deepEqual(service.responses.map(r => r.status), [202, 202]);
    for (const [i, { intent }] of [a, b].entries()) {
      const request = service.requests[i]!;
      assert.ok(!request.signal.aborted);
      const payload = await verifyReservation(JSON.parse(service.responses[1 - i]!.body).receipt, service.profile, {
        requestSha256: hashJson(await request.clone().json()), purpose: "accepted_intent",
        intentSha256: hashJson(intent), reservationId: reservationId(intent),
        communityId: intent.communityId, configurationRevision: intent.configurationRevision,
      }, Math.floor(Date.now() / 1000));
      assert.equal(payload.state, "queued");
      assert.equal((await catalogObligation(db, intent.jobId)).state, "pending");
    }
    assert.deepEqual((await central("reservations")).map(r => [r.job_id, r.state]), [[b.jobId, "queued"], [a.jobId, "queued"]]);

    const id = reservationId(b.intent), operation = originalOperationId(id);
    const interrupted = service.runShared(id);
    const lost = await site.hold("authorize", interrupted);
    assert.equal(lost.wire.body.operationId, operation);
    const reserved = await rows(db, "spending_reservations");
    assert.deepEqual(reserved.map(r => [r.reservation_id, r.request_hash, r.amount, r.status]),
      [[operation, hashJson(b.intent), "1", "reserved"]]);
    const charges = await central("quota_charges");
    assert.equal(charges.length, 2);
    site.stop();
    await interrupted;
    service.restart();
    site = collectSite(a, channel);
    const retry = service.runShared(id);
    const fresh = await site.hold("authorize", retry);
    assert.notEqual(fresh.wire.payload.nonce, lost.wire.payload.nonce);
    assert.deepEqual(fresh.wire.body, lost.wire.body);
    assert.equal(lost.answer(lost.response), false);
    assert.equal(fresh.answer(lost.response), false);
    assert.deepEqual(await rows(db, "spending_reservations"), reserved);
    assert.deepEqual(await central("quota_charges"), charges);
    assert.deepEqual(await central("original_calls"), []);
    assert.equal(matches, 0);
    assert.ok(fresh.answer(fresh.response));
    await site.watch(retry);
    assert.equal(matches, 1);
    assert.deepEqual(await central("quota_charges"), charges);

    // Replay queued wakes, including the interrupted job. Stop at the
    // verified catalog decision, before pinning or preparing a transaction.
    for (let i = 0; i < 16 && service.wakes.length; i++) await site.watch(service.deliverShared());
    const calls = await central("original_calls");
    assert.equal(calls.length, 2);
    assert.equal(service.counts.uploads, 1);
    assert.equal(service.counts.identifies, 2); // no-match and its upload verification
    for (const [item, state, phase] of [[b, "recognition_music_match", "failed"], [a, "ready", "pin_audio"]] as const) {
      const { jobId, intent } = item, reservation = reservationId(intent), op = originalOperationId(reservation);
      const intentSha256 = hashJson(intent);
      const call = calls.find(r => r.operation_id === op);
      assert.equal(call?.reservation_id, reservation);
      assert.equal(call?.request_sha256, hashJson({ intent: intentSha256, operation: op }));
      assert.equal(call?.state, "received");
      assert.equal(JSON.parse(String(call?.receipt_json)).status, 200);
      const prefix = "recognition:" + intent.namespace;
      assert.deepEqual((await central("quota_charges")).filter(r => r.operation_id === op).map(r => r.scope).sort(),
        [prefix + ":original", prefix + ":" + intent.communityId + ":original"].sort());
      await resumeUncertainJob(db, jobId, host.session.account_id);
      const start = service.responses.length;
      assert.equal(await site.watch(step(jobId)), phase);
      assert.equal((await loadJob(db, jobId)).phase, phase);
      const status = service.responses.slice(start);
      assert.ok(status.length);
      for (const [i, response] of status.entries()) {
        assert.equal(response.path, "/v1/reservations/status");
        const request = await service.requests[start + i]!.clone().json();
        const payload = await verifyReservation(JSON.parse(response.body).receipt, service.profile, {
          requestSha256: hashJson(request), purpose: "accepted_intent", reservationId: reservation,
          intentSha256, communityId: intent.communityId, configurationRevision: intent.configurationRevision,
        }, Math.floor(Date.now() / 1000));
        assert.equal(payload.state, state);
      }
      const operations = (await rows(db, "external_operations")).filter(r => r.job_id === jobId);
      assert.deepEqual(operations.map(r => [r.step, r.status]), [["catalog_reserve", item === a ? "confirmed" : "failed"]]);
      if (item === a) assert.equal((await catalogObligation(db, jobId)).state, "reserved");
      const saved = JSON.parse(String(operations[0]!.result_json));
      const result = item === a ? saved : saved.value;
      assert.deepEqual([result.state, result.reservationId, result.intentSha256], [state, reservation, intentSha256]);
      assert.deepEqual((await rows(db, "spending_reservations")).filter(r => r.reservation_id === op)
        .map(r => [r.asset, r.request_hash, r.amount, r.status, r.actual]),
        [["recognition_requests", intentSha256, "1", "settled", "1"]]);
    }
    assert.equal((await central("quota_charges")).filter(r => String(r.scope).endsWith(":original")).length, 4);
    assert.equal((await central("quota_charges")).filter(r => String(r.scope).endsWith(":effects")).length, 4);
    assert.equal(host.posts.broadcasts(), 0);
    assert.equal(offline.mock.callCount(), 0);
  } finally {
    site.stop();
    await Promise.allSettled([first, second]);
  }
});

test("two held audio transfers leave six slots for reads and overflow cannot displace them", async t => {
  const { host, inputs, jobId, intent } = await song(t);
  const channel = Symbol("authenticated site");
  const mailbox = recognitionMailbox(host.configuration, channel);
  const client = canonicalCommunityClient({ ...inputs, transport: mailbox.transport });
  const callers = [new AbortController(), new AbortController()];
  const audio = callers.map(c => client.audio(intent, c.signal));
  const ended = Promise.allSettled(audio);
  await setImmediate();
  const one = mailbox.collect(channel), two = mailbox.collect(channel);
  try {
    assert.ok(one && two, "both audio questions must be independently collectable");
    await assert.rejects(client.audio(intent), { code: "mailbox_busy" });
    const reads = Array.from({ length: 6 }, () => client.read(jobId));
    const results = Promise.all(reads);
    await setImmediate();
    await assert.rejects(client.read(jobId), { code: "mailbox_busy" });
    for (const _ of reads) {
      const question = mailbox.collect(channel);
      assert.ok(question);
      assert.ok(question.answer(channel, await communityCanonicalFetch(question.request, host.ports.catalog!)));
    }
    assert.equal(mailbox.collect(channel), undefined);
    for (const snapshot of await results) assert.deepEqual(snapshot.intent, intent);
  } finally {
    for (const caller of callers) caller.abort();
    assert.deepEqual((await ended).map(r => r.status), ["rejected", "rejected"]);
  }
});
