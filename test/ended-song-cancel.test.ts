// A song its site has ended while the recognition service still works on it.
// The site, the service and the databases are the actual ones; the provider,
// the chain and the site's ending of the song are simulated.
//
// Ways this can fail:
// - a full page in backoff or new arrivals hide older retries;
// - tied timestamps skip jobs, or a tick sends more than three;
// - the ended song keeps the service closed for every other community;
// - its author cannot post the same song again;
// - a lost answer leaves the song open, or a second request changes something;
// - a song with a post in flight is cancelled;
// - the provider never removes its file, and the service stays closed for all;
// - an older service that refuses the request makes the site change anything,
//   or is asked at every look.
import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG_CANCELLED, endedSongCancels } from "../services/ended-song-cancel.ts";
import { catalogObligationStatement } from "../packages/community/catalog-outbox.ts";
import { hashText } from "../packages/community/common.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { runRetainedBatch } from "./community-runtime.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

type Song = Awaited<ReturnType<StallFixture["song"]>>;
/** One look of the site for its ended songs, through this transport. */
async function site(song: Song, now = Date.now) {
  const { f } = song.app, db = f.community.db, look = endedSongCancels(), config = await f.current(), catalog = f.ports.catalog!, sent: string[] = [];
  let answer = catalog.transport!;
  return {
    sent,
    answers(next: typeof answer) { answer = next; },
    look: (later = 0) => look(db, () => ({ catalog: { ...catalog, transport: async (request) => { sent.push(new URL(request.url).pathname); return answer(request); } } }), config, now() + later),
    end: () => db.prepare("UPDATE publication_jobs SET phase='failed',lease_token=NULL,lease_until=0 WHERE job_id=?").bind(song.jobId).run(),
    step: () => db.prepare("SELECT status,error_code FROM external_operations WHERE job_id=? AND step='catalog_reserve'").bind(song.jobId).first<{ status: string; error_code: string | null }>(),
    transport: catalog.transport!,
  };
}

test("an ended song is cancelled once at the service although the answer was lost, and holds nobody up", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    const song = await s.enrolled(), other = await s.song(1, "distinct"), a = await site(song);
    await a.look();
    assert.deepEqual(a.sent, [], "a song that can still go on is not cancelled");
    await a.end();
    assert.equal(await s.gate(), song.id);
    a.answers(async (request) => { await a.transport(request); throw Error("simulated lost answer"); });
    await a.look();
    const cancelled = await s.reservation(song.id);
    assert.deepEqual([cancelled.state, (await a.step())!.status], ["cancelled", "uncertain"]);
    a.answers(a.transport);
    await a.look(minutes(1.5));
    assert.deepEqual(await s.reservation(song.id), cancelled, "the second request changed nothing");
    assert.deepEqual({ ...(await a.step()) }, { status: "failed", error_code: CATALOG_CANCELLED });
    await a.look(minutes(200));
    assert.equal(a.sent.length, 2, "an answered song is not asked about again");

    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    const again = await s.song();
    assert.equal((await drive(s.f, again.jobId, 0)).phase, "published");
    assert.equal((await loadJob(song.app.f.community.db, song.jobId)).phase, "failed");
    assert.equal((await s.reservation(song.id)).state, "cancelled");
  } finally { await s.f.dispose(); }
});

for (const holds of [true, false]) test(`a cancelled song ${holds ? "at the gate" : "that had given up the gate"} whose file is never removed holds nobody up after ten minutes`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    Object.assign(s.removal, { fails: true, status: 403 });
    const song = holds ? await s.enrolled() : await s.song(), a = await site(song);
    const service = async () => { await s.f.recoverShared(); for (let n = 0; n < 6 && s.f.wakes.length; n++) await s.f.deliverShared(); };
    for (let n = 0; !holds && n < 20 && (await s.reservation(song.id)).state !== "ready"; n++) { await service(); await s.status(song); }
    assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], holds ? ["enrollment_pending", song.id] : ["ready", null]);
    await a.end();
    await a.look();
    assert.equal((await s.reservation(song.id)).state, "cancelled");
    const other = await s.song(1, "distinct"), state = async () => (await s.read("recordings")).find(r => r.recording_id === recording)!.state,
      recording = (await s.reservation(song.id)).recording_id, left = () => s.alerts.filter(e => e.status === "file_left").map(e => [e.reservationId, e.reason]);
    for (let minute = 0; minute < 7; minute++) { await service(); s.clock.offset += minutes(1); }
    await service();
    assert.deepEqual([await state(), left(), (await s.reservation(other.id)).state], ["deleting", [], "queued"]);
    assert.ok(s.sent.deletes > 1, "the removal is tried again");
    s.clock.offset += minutes(5);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.deepEqual([await state(), left()], ["deleted", [[song.id, "catalog_file_left"]]]);
    // Its author can post it again. The new song has a file of its own.
    const uploads = s.sent.uploads;
    assert.equal((await drive(s.f, (await s.song()).jobId, 0)).phase, "published");
    assert.deepEqual([s.sent.uploads, left().length], [uploads + 1, 1]);
  } finally { await s.f.dispose(); }
});

test("a song with a post in flight is never cancelled", { timeout: 300_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await s.song(), a = await site(song), { posts } = song.app.f;
    for (let n = 0; n < 40 && !posts.broadcasts(); n++) {
      await s.f.recoverShared();
      for (let m = 0; m < 6 && s.f.wakes.length; m++) await s.f.deliverShared();
      await song.app.deliver(song.jobId);
    }
    assert.equal(posts.broadcasts(), 1);
    await a.end();
    await a.look();
    assert.deepEqual([a.sent, (await s.reservation(song.id)).state], [[], "committing"]);
  } finally { await s.f.dispose(); }
});

test("an older service that refuses the request is asked with growing pauses, and nothing changes", { timeout: 300_000 }, async (t) => {
  const s = await stallFixture();
  try {
    t.mock.method(console, "warn", () => {});
    const song = await s.enrolled(), a = await site(song);
    await a.end();
    const before = await s.saved(), step = await a.step(), asked: number[] = [];
    a.answers(async () => Response.json({ error: "recognition_service_unavailable" }, { status: 503 }));
    for (let minute = 0; minute <= 16; minute++) {
      const sent = a.sent.length;
      await a.look(minutes(minute) + minute * 1000);
      if (a.sent.length > sent) asked.push(minute);
    }
    assert.deepEqual(asked, [0, 1, 3, 7, 15]);
    assert.deepEqual([await s.saved(), await a.step()], [before, step]);
    assert.equal((await loadJob(song.app.f.community.db, song.jobId)).phase, "failed");
  } finally { await s.f.dispose(); }
});

// Only the original song goes to the recognition service. Seed the site's
// other failed jobs in groups of three and simulate a refusal for each.
async function addFailures(song: Song, first: number, updated: number) {
  const db = song.app.f.community.db;
  await runRetainedBatch(db, [first, first + 1, first + 2].flatMap(n => {
    const submissionId = `backlog-${n.toString().padStart(3, "0")}`, jobId = `publication:${submissionId}`;
    const intent = { ...song.intent, submissionId, jobId, postId: hashText(jobId), audioObjectKey: `staging/${submissionId}` };
    return [
      db.prepare(`INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,
        captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,object_etag,created_at,sealed_at)
        SELECT ?,account_id,author_id,?,?,request_hash,metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,?,
          upload_state,object_etag,created_at,sealed_at FROM media_submissions WHERE submission_id=?`)
        .bind(submissionId, intent.postId, submissionId, intent.audioObjectKey, song.submissionId),
      db.prepare(`INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
        SELECT ?,?,input_hash,authority_json,'failed',due_at,created_at,? FROM publication_jobs WHERE job_id=?`)
        .bind(jobId, submissionId, updated, song.jobId),
      catalogObligationStatement(db, intent),
      db.prepare(`INSERT INTO external_operations(operation_id,job_id,step,request_hash,request_json,status)
        VALUES(?,?,'catalog_reserve',?,'{}','uncertain')`).bind(jobId, jobId, hashText("{}")),
    ];
  }));
}

test("an overdue cancellation gets a turn past a full page in backoff and continuing arrivals", { timeout: 300_000 }, async (t) => {
  const s = await stallFixture();
  try {
    t.mock.method(console, "warn", () => {});
    const song = await s.enrolled(), start = Date.now(), a = await site(song, () => start), sent: string[] = [];
    await a.end();
    a.answers(async request => {
      const { body } = await request.clone().json() as { body: { jobId: string } };
      sent.push(body.jobId);
      if (body.jobId !== song.jobId) return new Response(null, { status: 503 });
      const answer = await a.transport(request);
      if (sent.length === 1) throw Error("simulated lost answer");
      return answer;
    });
    await a.look();
    const cancelled = await s.reservation(song.id);
    assert.deepEqual([sent, cancelled.state, (await a.step())!.status], [[song.jobId], "cancelled", "uncertain"]);

    // Equal timestamps across the page boundary. Requests within a tick run concurrently.
    const group = (first: number) => [first, first + 1, first + 2].map(n => `publication:backlog-${n.toString().padStart(3, "0")}`);
    for (let first = 1; first <= 105; first += 3) await addFailures(song, first, start + 1);
    for (let first = 103; first > 0; first -= 3) {
      const before = sent.length;
      await a.look(minutes(0.5));
      assert.deepEqual(sent.slice(before).sort(), group(first));
    }

    // Wrap to the newest three. The next 100 are all waiting until 90 seconds.
    const beforeWrap = sent.length;
    await addFailures(song, 106, start + 2);
    await a.look(minutes(0.5));
    assert.deepEqual(sent.slice(beforeWrap).sort(), group(106));
    const retries = sent.length, waiting = new Set(sent.slice(1));
    for (let tick = 0; tick < 4; tick++) {
      await addFailures(song, 109 + 3 * tick, start + 3 + tick);
      const before = sent.length;
      await a.look(minutes(1) + tick);
      assert.ok(sent.length - before <= 3);
      if (tick === 1) assert.equal((await a.step())!.error_code, CATALOG_CANCELLED);
    }
    const later = sent.slice(retries);
    assert.equal(later.filter(id => id === song.jobId).length, 1);
    assert.ok(later.every(id => !waiting.has(id)), "no early retries");
    assert.ok(group(109).every(id => later.includes(id)), "new arrivals also get a turn");
    assert.deepEqual(await s.reservation(song.id), cancelled);
  } finally { await s.f.dispose(); }
});

test("a publication that starts while signing the cancellation prevents dispatch", { timeout: 300_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await s.enrolled(), a = await site(song), { f } = song.app, db = f.community.db;
    await a.end();
    const catalog = f.ports.catalog!, config = await f.current();
    let started = false, sends = 0;
    const publisher: typeof catalog.publisher = {
      ...catalog.publisher,
      async signTypedData(parameters) {
        const signature = await catalog.publisher.signTypedData(parameters);
        await db.prepare(`INSERT INTO external_operations(operation_id,job_id,step,request_hash,request_json,status)
          VALUES(?,?,'publication',?,'{}','uncertain')`).bind("in-flight", song.jobId, hashText("{}")).run();
        started = true;
        return signature;
      },
    };
    await endedSongCancels()(db, () => ({ catalog: { ...catalog, publisher,
      transport: async () => { sends++; return new Response(null, { status: 503 }); } } }), config);
    assert.deepEqual([started, sends, (await a.step())!.status], [true, 0, "uncertain"]);
  } finally { await s.f.dispose(); }
});
