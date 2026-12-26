import assert from "node:assert/strict";
import test from "node:test";
import { publicId } from "../packages/community/common.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { runCommunityJob } from "../services/community-jobs.ts";
import { signRecognitionRequest } from "../packages/recognition/authorization.ts";
import { reservationId } from "../packages/recognition/intent.ts";
import { ENOUGH_HEADER, ENOUGH_IDENTIFIED } from "../packages/recognition/reservation-receipt.ts";
import { reservationFixture, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

// Failure cases: a song that becomes ready is reported only at the next
// question; a song that stays unready holds the community's job for good; a
// permission that ends while the question is held still yields "ready"; and
// "not yet" becomes an error because the song moved on while it was signed.

const statusPath = "/v1/reservations/status";
const questions = (f: ReservationFixture) => f.requests.filter((r) => new URL(r.url).pathname === statusPath).length;
const state = async (f: ReservationFixture) => (await rows(f.db, "shared_recognition_reservations"))[0]!.state;

/** A reserved song whose recording is uploaded and still being indexed. */
async function indexing(f: ReservationFixture) {
  const song = await submit(f);
  await song.app.deliver(song.jobId);
  f.flags.indexing = true;
  for (let n = 0; n < 3; n++) await f.deliverShared();
  assert.equal(f.counts.uploads, 1);
  assert.equal(await state(f), "enrollment_pending");
  return song;
}
/** Resolves once the community's next question has reached the service. */
async function asked(f: ReservationFixture, before: number) {
  for (let n = 0; n < 200 && questions(f) === before; n++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(questions(f), before + 1);
}

test("a question held while the recording is indexed is answered by the readiness itself", { timeout: 120000 }, async (t) => {
  const f = await reservationFixture({ statusHoldMs: 30_000 });
  t.after(f.dispose);
  const song = await indexing(f), before = questions(f);
  const delivery = song.app.deliver(song.jobId);
  await asked(f, before);
  f.flags.indexing = false;
  for (let n = 0; n < 4 && f.wakes.length; n++) await f.deliverShared();
  await delivery;
  assert.equal((await loadJob(song.app.f.community.db, song.jobId)).phase, "pin_audio");
  assert.equal(questions(f), before + 1, "one question was enough");
  assert.deepEqual([f.counts.uploads, f.counts.identifies], [1, 2], "holding a question buys nothing");
});

test("a song that is not ready in time is still answered with not yet, and nothing is looked up for it", { timeout: 120000 }, async (t) => {
  const f = await reservationFixture({ statusHoldMs: 1_500 });
  t.after(f.dispose);
  const song = await indexing(f), before = questions(f), lookups = f.counts.lookups;
  await song.app.deliver(song.jobId);
  assert.equal((await loadJob(song.app.f.community.db, song.jobId)).phase, "uncertain");
  assert.equal(questions(f), before + 1);
  assert.equal(f.responses.at(-1)!.status, 202);
  assert.equal(f.counts.lookups, lookups);
});

// A held answer already spent the polling interval. A slow error may look
// similar but cannot earn the earlier wake. No extra provider work in either case.
test("only a long, verified pending catalog answer shortens the next wait", { timeout: 120000 }, async (t) => {
  const f = await reservationFixture();
  t.after(f.dispose);
  const song = await indexing(f), { ports } = song.app.f;
  const original = ports.catalog!.transport!;
  let now = Date.now(), waited = 0, fail = false, questionsSent = 0;
  const measured = {
    ...ports, clock: { now: () => now },
    catalog: { ...ports.catalog!, transport: async (request: Request) => {
      assert.equal(new URL(request.url).pathname, statusPath);
      questionsSent++;
      const response = await original(request);
      assert.equal(response.status, 202);
      now += waited;
      return fail ? new Response(null, { status: 503 }) : response;
    } },
  };
  const sent: { revision?: number; delay?: number }[] = [];
  const jobs = { async send(message: { jobId: string; revision?: number }, options?: QueueSendOptions) {
    assert.equal(message.jobId, song.jobId);
    sent.push({ revision: message.revision, delay: options?.delaySeconds });
  } };
  const before = { ...f.counts };
  for (const [delay, refused, expected] of [[0, false, 5], [8000, true, 5], [8000, false, 1]] as const) {
    waited = delay;
    fail = refused;
    const job = await loadJob(ports.db, song.jobId);
    const previous = sent.length;
    assert.equal(await runCommunityJob(measured, jobs, song.jobId, job.revision), "uncertain");
    assert.equal(sent.length, previous + 1);
    assert.deepEqual(sent.at(-1), { revision: job.revision + 1, delay: expected });
    await runCommunityJob(measured, jobs, song.jobId, job.revision);
    assert.equal(sent.length, previous + 1, "duplicate delivery leaves one wake");
    assert.equal(questionsSent, previous + 1, "one question per new revision");
    assert.deepEqual(f.counts, before);
    now += expected * 1000;
  }
  f.flags.indexing = false;
  for (let n = 0; n < 4 && f.wakes.length; n++) await f.deliverShared();
  await song.app.deliver(song.jobId);
  assert.equal((await loadJob(ports.db, song.jobId)).phase, "pin_audio");
  assert.deepEqual([f.counts.uploads, f.counts.identifies], [1, 2]);
});

test("a permission that ends while the question is held never yields ready", { timeout: 120000 }, async (t) => {
  const f = await reservationFixture({ statusHoldMs: 30_000 });
  t.after(f.dispose);
  const song = await indexing(f), before = questions(f), { configuration } = song.app.f;
  const delivery = song.app.deliver(song.jobId);
  await asked(f, before);
  f.flags.indexing = false;
  // Only the held question signs here, and only once it has seen the song ready.
  f.beforeSign(async () => { song.app.f.changeConfiguration({ ...configuration, configurationRevision: configuration.configurationRevision + 1 }); });
  await f.deliverShared();
  await delivery;
  const answer = f.responses.filter((r) => r.path === statusPath).at(-1)!;
  assert.notEqual(answer.status, 200, answer.body);
  assert.equal((await loadJob(song.app.f.community.db, song.jobId)).phase, "uncertain");
  assert.equal(song.app.f.posts.broadcasts(), 0);
});

test("not yet stays an answer when the song moves on while it is signed", { timeout: 120000 }, async (t) => {
  const f = await reservationFixture();
  t.after(f.dispose);
  const song = await submit(f);
  await song.app.deliver(song.jobId);
  const config = await song.app.f.current(), now = Math.floor(Date.now() / 1000);
  const wire = await signRecognitionRequest(song.app.f.ports.managed.publisher, { namespace: f.profile.namespace as `0x${string}`,
    profileSha256: f.profile.sha256 as `0x${string}`, communityId: config.communityId, communityOrigin: config.app.origin,
    serviceOrigin: f.profile.origin, configurationRevision: config.configurationRevision, action: "intent_status",
    nonce: publicId(), issuedAt: now, expiresAt: now + 120 }, { jobId: song.jobId });
  f.beforeSign(async () => { await f.runShared(reservationId(song.intent)); });
  const response = await f.fetch(new Request(f.profile.origin + statusPath, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(wire) }));
  assert.equal(await state(f), "enrollment_pending", "the song did move on");
  assert.equal(response.status, 202);
  const { receipt } = await response.json() as { receipt: { payload: { state: string } } };
  assert.equal(receipt.payload.state, "queued");
});

test("whoever can go on with an identified song is told so at once, and it is not called ready", { timeout: 120000 }, async (t) => {
  const f = await reservationFixture({ statusHoldMs: 60_000 });
  t.after(f.dispose);
  const song = await indexing(f), config = await song.app.f.current(), now = Math.floor(Date.now() / 1000);
  const wire = await signRecognitionRequest(song.app.f.ports.managed.publisher, { namespace: f.profile.namespace as `0x${string}`,
    profileSha256: f.profile.sha256 as `0x${string}`, communityId: config.communityId, communityOrigin: config.app.origin,
    serviceOrigin: f.profile.origin, configurationRevision: config.configurationRevision, action: "intent_status",
    nonce: publicId(), issuedAt: now, expiresAt: now + 120 }, { jobId: song.jobId });
  const started = Date.now();
  const response = await f.fetch(new Request(f.profile.origin + statusPath, { method: "POST",
    headers: { "content-type": "application/json", [ENOUGH_HEADER]: ENOUGH_IDENTIFIED }, body: JSON.stringify(wire) }));
  assert.ok(Date.now() - started < 30_000, "it was not held");
  assert.equal(response.status, 202);
  const { receipt } = await response.json() as { receipt: { payload: { state: string; recordingId: string | null } } };
  assert.equal(receipt.payload.state, "enrollment_pending");
  assert.ok(receipt.payload.recordingId);
});
