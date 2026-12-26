import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import { publicationStep } from "../packages/community/publication.ts";
import { loadJob, resumeUncertainJob } from "../packages/community/publication-store.ts";
import { signCanonicalRequest, type CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { acceptedIntent, originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { verifyReservation } from "../packages/recognition/reservation-receipt.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { recognitionMailbox } from "./fixtures/recognition-mailbox.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { fullRecording, sealSong, song } from "./fixtures/recognition-songs.ts";
import { rows } from "./recognition-reservation-helpers.ts";

type Fixture = Awaited<ReturnType<typeof song>>;
type Delivery = {
  wire: CanonicalWireRequest;
  response: Response;
  answer(reply: Response): boolean | Promise<boolean>;
  interrupt?(): Promise<void>;
};

function memoryChannel({ service, host, inputs }: Fixture) {
  const channel = Symbol("authenticated site");
  const mailbox = recognitionMailbox(host.configuration, channel);
  service.communityOverrides.set(host.configuration.communityId, canonicalCommunityClient({
    ...inputs, transport: mailbox.transport,
  }));
  async function next() {
    const question = mailbox.collect(channel);
    if (!question) return;
    const wire = await question.request.clone().json() as CanonicalWireRequest;
    // Use the same canonical handler as the single-slot control. The
    // reservation fixture's historical deployment has no Web2 router.
    const response = await communityCanonicalFetch(question.request, host.ports.catalog!);
    assert.equal(response.status, 200, `site refused ${wire.payload.action}`);
    const answer = (reply: Response) => question.answer(channel, reply);
    return { wire, response, answer };
  }
  return { next, close: () => mailbox.close() };
}

type WorkerMailbox = Awaited<ReturnType<typeof workerMailbox>>;

// Miniflare supplies isolated peer identities. The Worker enforces their scope.
function workerChannel({ service, host }: Fixture, worker: WorkerMailbox, streamed = new Set<string>()) {
  // Fetch, queue and reconciliation all resolve this installed community.
  // Route its canonical calls through the signed client even after restart.
  service.communityOverrides.set(host.configuration.communityId, worker.client);
  async function next() {
    const claim = await worker.poll();
    if (!claim) return;
    const { wire } = claim;
    const response = await worker.produce(claim);
    const answer = async (reply: Response) => {
      if (wire.payload.action !== "audio") {
        const status = await worker.answer(claim, reply);
        if (status === 409) return false;
        assert.equal(status, 204);
        return true;
      }
      const source = acceptedIntent(wire.body.source);
      const before = worker.starts.answers;
      const result = await worker.upload(claim, reply);
      assert.equal(result.status, 200);
      assert.equal(worker.starts.answers - before, 1);
      const { offset, peak } = await result.json() as { offset: number; peak: number };
      assert.equal(offset, source.audioBytes);
      assert.ok(peak > 0 && peak <= 65_536);
      streamed.add(source.jobId);
      return true;
    };
    const interrupt = async () => {
      const prefix = new Uint8Array(await response.arrayBuffer()).slice(0, 65_536);
      assert.equal((await worker.upload(claim, response, prefix)).status, 409);
      assert.partialDeepStrictEqual(await worker.progress(claim), { active: 0, sent: 65_536, uploading: false });
      assert.equal((await worker.ask(wire)).status, 409);
    };
    return { wire, response, answer, interrupt };
  }
  return { next };
}

// Keep collecting independently of the site job lease and held answers.
function collectSite(channel: { next(): Promise<Delivery | undefined>; close?(): void }) {
  const failed = Promise.withResolvers<never>();
  const holds = new Map<string, (delivery: Delivery) => void>();
  let stopped = false;
  async function poll() {
    while (!stopped) {
      const delivery = await channel.next();
      if (!delivery) {
        await delay(10);
        continue;
      }
      const action = delivery.wire.payload.action;
      const hold = holds.get(action);
      if (hold) {
        holds.delete(action);
        hold(delivery);
      } else assert.ok(await delivery.answer(delivery.response));
    }
  }
  const polling = poll().catch(failed.reject);
  return {
    async stop() { stopped = true; channel.close?.(); await polling; },
    hold(action: "read" | "audio" | "authorize", run: Promise<unknown>) {
      const next = Promise.withResolvers<Delivery>();
      holds.set(action, next.resolve);
      return Promise.race([next.promise, failed.promise, run.then<never>(() => {
        assert.fail(`caller finished before the site collected ${action}`);
      })]);
    },
    watch<T>(run: Promise<T>) { return Promise.race([run, failed.promise]); },
  };
}

test("Recognition Worker refuses disabled or unadmitted collectors without opening or charging", { timeout: 60_000 }, async t => {
  for (const enabled of [false, true]) {
    const f = await song(t, { named: true });
    const { service, host, jobId } = f;
    const worker = await workerMailbox(t, service, f, 5_000, enabled);
    const caller = enabled ? worker.site(f, 0, "unknown") : worker;
    service.communityOverrides.set(host.configuration.communityId, caller.client);
    const db = host.community.db;
    assert.equal(await Effect.runPromise(publicationStep(db, jobId, firstSongDriver(host.ports))), "uncertain");
    assert.equal(caller.starts.questions, 1);
    assert.equal(service.responses.length, 1);
    assert.ok(service.responses[0]!.status >= 400);
    assert.equal((await caller.post("/collect")).status, enabled ? 403 : 503);
    if (enabled) assert.equal(await worker.poll(), undefined);
    assert.deepEqual(await rows(db, "spending_reservations"), []);
    for (const table of ["reservations", "quota_charges", "original_calls"])
      assert.deepEqual(await rows(service.db, "shared_recognition_" + table), []);
    assert.deepEqual(service.wakes, []);
    assert.deepEqual(service.counts, { identifies: 0, uploads: 0, deletes: 0, lookups: 0 });
    assert.equal(f.offline.mock.callCount(), 0);
    f.offline.mock.restore();
  }
});

test("Recognition Worker checks the installed peer independently of signed questions and replies", { timeout: 60_000 }, async t => {
  const f = await song(t, { named: true, secondCommunity: true });
  const worker = await workerMailbox(t, f.service, f);
  const wire = await worker.signAudio();
  const site = worker.site(f, 0, "site");
  assert.equal((await site.ask(wire)).status, 403);
  assert.equal((await worker.ask({ ...wire, signature: "0x" })).status, 403);
  const foreign = await signCanonicalRequest(f.host.ports.catalog!.publisher, f.host.configuration, "read", { jobId: f.jobId });
  assert.equal((await worker.ask(foreign)).status, 403);
  assert.equal(await worker.poll(), undefined);
  const pending = worker.ask(wire);
  const peers = ["unknown", "recognition", "prior", "stale", "other"] as const;
  for (const peer of peers) {
    const refused = worker.site(f, 0, peer);
    assert.equal((await refused.post("/collect")).status, 403);
  }
  const claim = await worker.collect();
  assert.deepEqual(claim.wire, wire);
  const reply = await worker.produce(claim);
  assert.equal((await site.cancel(wire)).status, 403);
  for (const peer of peers) {
    const refused = worker.site(f, 0, peer);
    assert.equal((await refused.upload(claim, reply, new Uint8Array([1]))).status, 403);
  }
  const changed = reply.clone();
  const header = "x-pirate-canonical-receipt";
  const receipt = JSON.parse(changed.headers.get(header)!);
  receipt.payload.configurationSha256 = hashJson("other configuration");
  changed.headers.set(header, canonical(receipt));
  assert.equal((await worker.upload(claim, changed, new Uint8Array([1]))).status, 409);
  changed.headers.set(header, canonical({ ...JSON.parse(reply.headers.get(header)!), signature: "0x" }));
  assert.equal((await worker.upload(claim, changed, new Uint8Array([1]))).status, 403);
  const receiving = pending.then(response => response.arrayBuffer());
  assert.equal((await worker.upload(claim, reply)).status, 200);
  assert.deepEqual(new Uint8Array(await receiving), f.audio);
  assert.equal((await worker.upload(claim, reply, new Uint8Array([1]))).status, 409);
});

test("two open reserves collect in reverse order and a lost allowance answer recovers once", t => twoSongs(t, false));

test("Worker requests recover two open reserves after truncated audio and lost replies", { timeout: 120_000 },
  t => twoSongs(t, true));

async function twoSongs(t: TestContext, acrossRequests: boolean) {
  // Explicit simulated provider. One commercial match, then the fixture's
  // ordinary no-match, upload and verification for the other recording.
  let matches = 0;
  const a = await song(t, { named: acrossRequests, wrapProvider: inner => ({
    async request(request) {
      if (!matches && new URL(request.url).pathname === "/v1/identify") {
        matches++;
        return Response.json({ status: { code: 0 }, metadata: { music: [{ acrid: "fixture-track" }] } });
      }
      return inner.request(request);
    },
  }) });
  const { service, host, offline } = a;
  const b = await sealSong(host, true, acrossRequests ? fullRecording() : undefined);
  assert.notEqual(a.intent.audioSha256, b.intent.audioSha256);
  const db = host.community.db;
  const step = (id: string) => Effect.runPromise(publicationStep(db, id, firstSongDriver(host.ports)));
  const central = (table: string) => rows(service.db, "shared_recognition_" + table);
  const worker = acrossRequests ? await workerMailbox(t, service, a) : undefined;
  const streamed = new Set<string>();
  const start = () => collectSite(worker ? workerChannel(a, worker, streamed) : memoryChannel(a));
  let site = start();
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
    assert.equal(await opening.answer(overlapping.response.clone()), false);
    service.flags.loseReserveAck = true;
    assert.ok(await overlapping.answer(overlapping.response));
    assert.equal(await second, "uncertain");
    assert.deepEqual((await central("reservations")).map(r => r.job_id), [b.jobId]);
    assert.ok(await opening.answer(opening.response));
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
    if (worker) {
      const partial = service.runShared(id);
      const audio = await site.hold("audio", partial);
      assert.deepEqual(audio.wire.body.source, b.intent);
      assert.ok(audio.interrupt);
      await audio.interrupt();
      await site.watch(partial);
      assert.deepEqual(await central("original_calls"), []);
      assert.deepEqual(await rows(db, "spending_reservations"), []);
      assert.equal((await central("quota_charges")).length, 2);
      assert.equal(matches, 0);
    }
    const interrupted = service.runShared(id);
    const lost = await site.hold("authorize", interrupted);
    assert.equal(lost.wire.body.operationId, operation);
    const reserved = await rows(db, "spending_reservations");
    assert.deepEqual(reserved.map(r => [r.reservation_id, r.request_hash, r.amount, r.status]),
      [[operation, hashJson(b.intent), "1", "reserved"]]);
    const charges = await central("quota_charges");
    assert.equal(charges.length, 2);
    await site.stop();
    if (worker) assert.equal((await worker.cancel(lost.wire)).status, 204);
    await interrupted;
    if (worker) {
      await worker.reopen();
      assert.equal((await worker.ask(lost.wire)).status, 409);
    }
    service.restart();
    site = start();
    const retry = service.runShared(id);
    const fresh = await site.hold("authorize", retry);
    assert.notEqual(fresh.wire.payload.nonce, lost.wire.payload.nonce);
    assert.deepEqual(fresh.wire.body, lost.wire.body);
    assert.equal(await lost.answer(lost.response.clone()), false);
    assert.equal(await fresh.answer(lost.response), false);
    assert.deepEqual(await rows(db, "spending_reservations"), reserved);
    assert.deepEqual(await central("quota_charges"), charges);
    assert.deepEqual(await central("original_calls"), []);
    assert.equal(matches, 0);
    assert.ok(await fresh.answer(fresh.response));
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
    if (worker) {
      assert.deepEqual(streamed, new Set([a.jobId, b.jobId]));
      t.diagnostic(JSON.stringify({ ...worker.starts, originalCalls: calls.length, matches, ...service.counts }));
    }
    assert.equal(host.posts.broadcasts(), 0);
    assert.equal(offline.mock.callCount(), 0);
  } finally {
    await site.stop();
    await Promise.allSettled([first, second]);
  }
}

test("Recognition refuses an invalid Worker reply before reservation or billing", { timeout: 60_000 }, async t => {
  const f = await song(t, { named: true });
  const { service, host, jobId } = f;
  const worker = await workerMailbox(t, service, f);
  const site = collectSite(workerChannel(f, worker));
  const db = host.community.db;
  try {
    const reserve = Effect.runPromise(publicationStep(db, jobId, firstSongDriver(host.ports)));
    const opening = await site.hold("read", reserve);
    const header = "x-pirate-canonical-receipt";
    const signed = JSON.parse(opening.response.headers.get(header)!);
    opening.response.headers.set(header, JSON.stringify({ ...signed, signature: "0x" }));
    assert.ok(await opening.answer(opening.response));
    assert.equal(await reserve, "uncertain");
    assert.equal(service.responses.length, 1);
    assert.equal(service.responses[0]!.status, 403);
    assert.equal(JSON.parse(service.responses[0]!.body).error, "canonical_signature_invalid");
    assert.equal((await catalogObligation(db, jobId)).state, "pending");
    assert.deepEqual(await rows(db, "spending_reservations"), []);
    for (const table of ["reservations", "quota_charges", "original_calls"])
      assert.deepEqual(await rows(service.db, "shared_recognition_" + table), []);
    assert.deepEqual(service.wakes, []);
    assert.deepEqual(service.counts, { identifies: 0, uploads: 0, deletes: 0, lookups: 0 });
    assert.equal(f.offline.mock.callCount(), 0);
  } finally {
    await site.stop();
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
