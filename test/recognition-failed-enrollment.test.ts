// How ending a song whose recording has failed could go wrong:
//  1. the song waits for ever, and so does every other community
//  2. a request without an answer is taken for a failure
//  3. the author hears nothing, or cannot post the same song again
//  4. the song, posted again, is refused as a copy of its own removed file
//  5. a removal that never succeeds keeps the service closed, or nobody is told
//  6. a file that is not provably ours is used or removed
//  7. a song is ended because the provider is down, or in spite of a finished file
//  8. a file that turns up later, or was left, is used by another song or stands in its way
//  9. a second member with the same audio is stuck, or takes a public song's place
// 10. an older service, which signs only "failed", makes the site give up
// 11. a refusal of the service's own access ends songs, or is charged again and again
import assert from "node:assert/strict";
import test from "node:test";
import { localCanonicalCommunity } from "../packages/recognition/canonical-community.ts";
import { inspectRecognition, resolveRecognition } from "../packages/recognition/operator-recovery.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { reservationClient } from "../packages/recognition/reservation-client.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import type { CommunityFeed } from "../packages/community/application-api.ts";
import { communityQueue } from "../services/community-application.ts";
import { recoverCommunityJobs, type PublicationWakeMessage } from "../services/community-jobs.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

/** The owner's permission outlasts every wait here. */
const DAYS = 3 * 86_400;
type Song = Awaited<ReturnType<StallFixture["song"]>>;
type Row = Record<string, unknown>;
const heard = (id?: string) => Response.json(id ? { status: { code: 0 }, metadata: { custom_files: [{ acrid: id }] } } : { status: { code: 1001 } });
/** Stores these versions of the uploaded file, then answers as told. */
const lands = (s: StallFixture, changes: ((row: Row) => void)[], reply: (row: Row) => Response) => async (request: Request) => {
  const form = await request.formData(), title = String(form.get("title"));
  const stored = changes.map((change, i) => {
    const row: Row = { id: 71 + i, bucket_id: 123, title, acr_id: `custom-${71 + i}`, state: 1, user_defined: JSON.parse(String(form.get("user_defined"))) };
    change(row);
    s.f.files.set(`${title}/${i}`, row as never);
    return row;
  });
  return reply(stored[0]!);
};
const lost = (): Response => { throw Error("simulated lost upload answer"); };
const recording = async (s: StallFixture) => (await s.read("recordings"))[0]!;
/** The song has ended for its author, who is told so and may post again. */
async function ended(s: StallFixture, song: Song) {
  assert.equal((await drive(s.f, song.jobId, 0, 6)).phase, "failed");
  const response = await song.app.call("/api/jobs/" + encodeURIComponent(song.jobId), { headers: { cookie: song.session.cookie } });
  const view = await response.json() as Row;
  assert.deepEqual([view.phase, view.errorCode, view.resumable], ["failed", "recognition_original_unresolved", false]);
  const status = await s.status(song);
  assert.deepEqual([status.state, status.recordingId, status.recordingState], ["recognition_original_unresolved", null, null]);
  assert.equal(song.app.f.posts.broadcasts(), 0);
}
/** The service's own queue, until the ended song's file has had its turn. */
async function removal(s: StallFixture) {
  for (let n = 0; n < 12 && s.f.wakes.length && (await recording(s)).state === "failed"; n++) await s.f.deliverShared();
}
const errorCode = (job: object) => (job as { error_code?: string | null }).error_code;
const resolved = async (s: StallFixture) => (await s.read("gate_events")).filter(e => e.kind === "resolved").map(e => [e.reason, e.actor_role]);

for (const [name, reason, deletes, fail] of [
  ["a file the provider cannot process", "processing_failed", 1, (s: StallFixture) => {
    s.upload.push(lands(s, [row => { row.state = -1; }], row => Response.json({ data: row })));
  }],
  ["a file that is found unprocessable on a later look", "processing_failed", 1, (s: StallFixture) => {
    s.upload.push(lands(s, [row => { row.state = -1; }], row => Response.json({ data: { ...row, state: 0 } })));
  }],
  ["a file that is heard as another song", "verification_rejected", 1, (s: StallFixture) => { s.identify.push(heard(), heard("custom-of-another-song")); }],
  ["an upload the provider refused", "upload_rejected", 0, (s: StallFixture) => { s.upload.push(html(422)); }],
] as const) test(`${name} ends its song at once, the next song goes on and the same song can be posted again`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    fail(s);
    const song = await s.song();
    await s.f.runShared(song.id);
    const other = await s.song(1, "distinct");
    await ended(s, song);
    assert.deepEqual(await resolved(s), [[reason, "service"]]);
    await removal(s);
    const removed = await recording(s);
    assert.deepEqual([removed.state, s.sent.deletes, s.f.files.size], ["deleted", deletes, 0]);
    assert.deepEqual(s.alerts.map(a => [a.status, a.reason]), [["refused", reason]]);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    // The provider can still hear a removed file for a while.
    s.identify.push(heard(removed.provider_match_id === null ? undefined : String(removed.provider_match_id)));
    const again = await s.song();
    assert.equal((await drive(s.f, again.jobId, 0)).phase, "published");
    assert.equal((await s.reservation(song.id)).state, "held");
    assert.equal((await s.status(song)).state, "recognition_original_unresolved", "the answer about the first song stays");
  } finally { await s.f.dispose(); }
});

// A lost reply can cause a second upload under the same charge, premature
// adoption of a title alone, or a song stuck even after its file is identified.
// Retry preparation can forget the first send. On a repost, an incomplete
// marker can make the current file look like one from an earlier enrollment.
// A refusal answers only its own request. A prior Worker can also have stopped
// in pending before the retry. Neither clears the earlier unanswered send.
for (const [name, retry, repost, partial, restored] of [
  ["lost upload with a title alone after restart: the same file reaches the feed", null, false, null, true],
  ["lost upload with a title alone after restart: the author learns it is unresolved", null, false, null, false],
  ["a title appears after the retry cannot read audio", "audio", false, null, true],
  ["a title appears after a pre-send release of the retry", "release", false, null, true],
  ["a title appears after a retry receives 429", "refused", false, null, true],
  ["a title appears after restarting with the retry's saved 429", "saved", false, null, true],
  ["a title appears after the previous Worker left a retry pending", "legacy", false, null, true],
  ["a repost with the preceding end event as enrollment", null, true, "end", true],
  ["a repost with another recording's deletion as enrollment", null, true, "other", true],
  ["a missing enrollment cannot identify even the first upload", null, false, "missing", true],
  ["a repost with a missing enrollment", null, true, "missing", true],
  ["a repost with a malformed enrollment", null, true, "malformed", true],
  ["a repost with a later enrollment", null, true, "later", true],
] as const) test(name, { timeout: 300_000 }, async t => {
  let release = false;
  const s = await stallFixture({ windowSeconds: DAYS, ...(retry === "release" ? {
    providerTimer: {
      set() { if (release) throw Error("simulated failure arming the retry deadline"); },
      clear() {},
    },
  } : {}) });
  t.after(() => s.f.dispose());
  const app = s.f.apps[0]!, db = app.f.community.db;
  let previous: Song | undefined, other: Song | undefined;
  if (partial === "other") {
    s.upload.push(html(422));
    other = await s.song(0, "distinct");
    await ended(s, other);
    assert.equal((await recording(s)).state, "deleted");
    s.f.wakes.length = 0;
  }
  const current = async () => (await s.read("recordings")).at(-1)!;
  if (repost) {
    s.upload.push(html(422));
    previous = await s.song();
    await ended(s, previous);
    await removal(s);
    assert.equal((await current()).state, "deleted");
    s.f.wakes.length = 0;
  }
  const priorUploads = s.sent.uploads, priorCharges = await s.read("quota_charges");
  // Keep the scheduler's revision on every delivery, including after a lost wake.
  const wakes: PublicationWakeMessage[] = [];
  app.env.JOBS.send = async message => {
    assert.ok("jobId" in message);
    wakes.push(message);
    return { metadata: { metrics: { backlogCount: wakes.length, backlogBytes: JSON.stringify(wakes).length } } };
  };
  const deliver = async () => {
    const body = wakes.shift();
    assert.ok(body, "publication needs a queued wake");
    app.f.posts.mine();
    let outcome = "";
    await communityQueue({ messages: [{ body, ack() { outcome = "ack"; }, retry() { outcome = "retry"; } } as unknown as Message<PublicationWakeMessage>] }, app.env, app.ports);
    assert.equal(outcome, "ack");
  };
  const tick = async () => {
    await s.f.recoverShared();
    for (let i = 0; i < 6 && s.f.wakes.length; i++) await s.f.deliverShared();
    if (!wakes.length) await recoverCommunityJobs(db, app.env.JOBS, s.now());
    if (wakes.length) await deliver();
  };
  const song = await submit(s.f);
  const history = await s.read("events");
  const deleted = history.findLast(e => e.kind === "deleted");
  const unrelated = partial === "other" ? history.find(e => e.kind === "deleted")
    : history.find(e => e.kind === "recovery:enrollment_failed");
  if (partial === "end" || partial === "other") {
    assert.ok(unrelated && deleted && Number(unrelated.event_id) < Number(deleted.event_id));
    assert.equal(unrelated.recording_id === deleted.recording_id, partial === "end");
  }
  let marker: Row | undefined;
  s.upload.push(lands(s, [file => {
    marker = file.user_defined as Row;
    if (!partial) delete file.user_defined;
    else {
      const listed = { ...marker };
      if (partial === "missing") delete listed.enrollment;
      else if (partial === "end" || partial === "other") listed.enrollment = unrelated!.event_id;
      else listed.enrollment = partial === "malformed" ? "invalid" : Number(marker.enrollment) + 1;
      file.user_defined = listed;
    }
  }], lost));
  await deliver();
  await s.f.deliverShared();
  await s.f.deliverShared();
  const original = await current(), [file] = s.f.files.values();
  assert.ok(file && marker);
  if (previous) assert.equal(deleted!.recording_id, original.recording_id);
  assert.equal(marker.enrollment, previous ? deleted!.event_id : 0);
  if (previous) assert.ok(Number(marker.enrollment) > 0);
  assert.deepEqual([original.state, s.sent.uploads - priorUploads, s.f.files.size], ["upload_unknown", 1, 1]);
  const charges = await s.read("quota_charges");
  const currentJobs = async () => (await rows(db, "publication_jobs")).filter(j => j.job_id !== previous?.jobId && j.job_id !== other?.jobId);
  const counts = async () => {
    const quota = (await s.read("quota_charges")).slice(priorCharges.length), jobs = await currentJobs();
    const feed = await app.call("/api/feed");
    assert.equal(feed.status, 200);
    const posts = (await feed.json() as CommunityFeed).posts;
    assert.deepEqual(jobs.map(j => [j.job_id, j.submission_id]), [[song.jobId, song.submissionId]]);
    const result = { uploads: s.sent.uploads - priorUploads, operations: new Set(quota.map(q => q.operation_id)).size,
      charges: quota.length, jobs: jobs.length, posts: posts.length, broadcasts: app.f.posts.broadcasts() };
    t.diagnostic(JSON.stringify(result));
    return { result, posts, phase: jobs[0]!.phase };
  };
  // Discard in-flight messages. Both queues have to recover from their journals.
  wakes.length = s.f.wakes.length = 0;
  s.clock.offset += minutes(11);
  const firstListing = async () => {
    const before = s.f.counts.lookups;
    await s.f.recoverShared();
    for (let i = 0; i < 6 && s.f.wakes.length && s.f.counts.lookups === before; i++) await s.f.deliverShared();
    assert.equal(s.f.counts.lookups - before, 1);
  };
  const refused = retry === "refused" || retry === "saved";
  if (refused) {
    s.f.files.clear();
    s.upload.push(() => {
      // Expire the claim. The receipt still commits, but the state change cannot.
      if (retry === "saved") s.clock.offset += minutes(3);
      return html(429);
    });
    await firstListing();
    const answers = (await s.read("events")).filter(e => e.kind === "receipt:upload");
    assert.deepEqual(answers.map(e => JSON.parse(String(e.evidence_json)).receipt.status), [429]);
    assert.equal(s.sent.uploads, 2);
    const lookups = s.f.counts.lookups;
    if (retry === "saved") {
      assert.equal((await current()).state, "upload_unknown");
      s.f.wakes.length = 0;
      s.f.restart();
      await s.f.recoverShared();
      for (let i = 0; i < 6 && s.f.wakes.length && (await current()).state !== "pending"; i++) await s.f.deliverShared();
    }
    assert.equal((await current()).state, "pending");
    s.clock.offset += minutes(1);
    await s.f.recoverShared();
    for (let i = 0; i < 6 && s.f.wakes.length; i++) await s.f.deliverShared();
    assert.deepEqual([s.f.counts.lookups, s.sent.uploads], [lookups, 2], "service pause");
    s.f.files.set("visible", file);
    s.f.wakes.length = 0;
    s.clock.offset += minutes(2);
  } else if (retry) {
    // The provider received the file, but its listing is still empty.
    s.f.files.clear();
    const community = app.f.configuration.communityId;
    let reads = 0;
    if (retry === "audio" || retry === "legacy") {
      const { beginAttempt, ...ports } = localCanonicalCommunity(app.f.canonicalPorts);
      s.f.communityOverrides.set(community, { ...ports, async audio() {
        reads++;
        if (retry === "legacy") {
          // Reproduce the transition main committed immediately before this read.
          const store = new RecognitionStore(s.f.db, s.f.profile.namespace, s.now);
          const claimed = await store.get(String(original.recording_id));
          await store.transition(claimed!, "pending", { reason: "catalog_upload_repeated" });
        }
        throw Error("simulated audio outage");
      } });
    } else release = true;
    await firstListing();
    const released = (await s.read("events")).filter(e => e.kind === "upload_released");
    assert.deepEqual([reads, released.length, s.sent.uploads], [release ? 0 : 1, release ? 1 : 0, 1]);
    if (retry === "legacy") {
      assert.equal((await current()).state, "pending");
      assert.equal((await s.read("events")).filter(e => e.kind === "upload_unknown").length, 1);
    }
    s.f.communityOverrides.delete(community);
    release = false;
    s.f.files.set("visible", file);
    s.f.wakes.length = 0;
    s.clock.offset += minutes(3);
  }
  s.f.restart();
  // Observe the first listing before a later verification can add its charge.
  await firstListing();
  await recoverCommunityJobs(db, app.env.JOBS, s.now());
  await deliver();
  const uploads = refused ? 2 : 1;
  const pending = { uploads, operations: 2, charges: 4, jobs: 1, posts: 0, broadcasts: 0 };
  assert.deepEqual((await counts()).result, pending);
  assert.deepEqual(await s.read("quota_charges"), charges);
  const waiting = await current();
  assert.equal((await s.read("reservations")).length, other ? 3 : previous ? 2 : 1);
  assert.deepEqual([waiting.state, waiting.provider_file_id, waiting.recording_id], [refused || retry === "legacy" ? "pending" : "upload_unknown", null, original.recording_id]);
  if (restored) {
    file.user_defined = previous ? { ...marker, enrollment: String(marker.enrollment) } : marker;
    s.hear(String(file.acr_id));
  } else {
    for (let i = 0; i < 11; i++) {
      s.clock.offset += minutes(5);
      await tick();
    }
    assert.equal((await recording(s)).state, "upload_unknown");
    s.clock.offset += minutes(6);
  }
  for (let i = 0; i < 30; i++) {
    await tick();
    if (["published", "failed"].includes(String((await currentJobs())[0]!.phase))) break;
  }
  const { result, posts, phase } = await counts();
  assert.equal(s.sent.deletes, 0);
  if (restored) {
    const ready = await current();
    assert.deepEqual([ready.recording_id, ready.provider_file_id, ready.state], [original.recording_id, "71", "ready"]);
    assert.equal(phase, "published");
    assert.deepEqual(result, { uploads, operations: 3, charges: 6, jobs: 1, posts: 1, broadcasts: 1 });
    assert.equal(posts[0]!.manifest.postId, song.intent.postId);
  } else {
    assert.deepEqual(result, pending);
    assert.equal(phase, "failed");
    const view = await app.call("/api/jobs/" + encodeURIComponent(song.jobId), { headers: { cookie: song.session.cookie } });
    assert.equal((await view.json() as Row).errorCode, "recognition_original_unresolved");
    assert.deepEqual(await resolved(s), [["catalog_unanswered", "service"]]);
    await removal(s);
    assert.ok(s.alerts.some(a => a.status === "file_left"));
    assert.equal(s.sent.deletes, 0);
  }
});

// A refusal can hide an earlier unanswered send when the last source leaves.
// Cancellation must neither authorize a new upload nor erase another source.
async function cancel(s: StallFixture, song: Song) {
  const { publisher, transport } = song.app.f.ports.catalog!;
  const client = reservationClient({ profile: s.f.profile, publisher, transport, now: s.now, current: async () => {}, beforeSend: async () => {} });
  s.f.wakes.length = 0;
  assert.equal((await client.cancel(song.intent, song.intent.configurationRevision)).state, "cancelled");
  await s.f.deliverShared();
}
const remaining = (s: StallFixture) => [...s.f.files.values()].map(file => file.id);
const notices = (s: StallFixture) => s.alerts.filter(a => a.status === "file_left").map(a => a.reservationId);

for (const saved of [false, true]) for (const late of [false, true])
test(`last source cancels after a ${saved ? "saved" : "direct"} refusal with ${late ? "a late marker" : "a title alone"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), () => {
    if (saved) s.clock.offset += minutes(3);
    return html(429);
  });
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const [file] = s.f.files.values();
  assert.ok(file);
  const charges = await s.read("quota_charges");
  s.f.files.clear();
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  if (saved) {
    assert.equal((await recording(s)).state, "upload_unknown");
    s.f.restart();
    await s.f.runRecording(id);
  }
  assert.deepEqual([(await recording(s)).state, s.sent.uploads, charges.length], ["pending", 2, 4]);
  if (!late) s.f.files.set("title", { ...file, user_defined: undefined });
  await cancel(s, song);
  assert.notEqual((await recording(s)).state, "deleted", "the first send can still turn up");
  s.clock.offset += minutes(8);
  s.f.restart();
  if (late) s.f.files.set("late", file);
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual(notices(s), []);
  if (!late) {
    assert.notEqual((await recording(s)).state, "deleted");
    s.clock.offset += minutes(3);
    s.f.restart();
    await s.f.runRecording(id);
  }
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, remaining(s), notices(s)], ["deleted", late ? [] : [71], late ? [] : [song.id]]);
  assert.deepEqual([s.sent.uploads, s.sent.deletes, song.app.f.posts.broadcasts()], [2, late ? 1 : 0, 0]);
  assert.deepEqual(await s.read("quota_charges"), charges);
  assert.deepEqual((await s.read("gate_events")).filter(e => e.reason === "catalog_file_left").map(e => e.holder), notices(s));
});

// A restart can lose either the acknowledgement or the obligation. Only a
// saved answer followed by a complete listing settles the last known copy.
for (const answer of [204, 404, "lost"] as const)
test(`restart after a late cancellation removal: ${answer}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const [file] = s.f.files.entries();
  s.f.files.clear();
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  assert.equal((await recording(s)).state, "pending");
  await cancel(s, song);
  s.f.files.set(...file!);
  s.removal.answer = () => {
    s.f.files.clear();
    s.f.flags.outage = true; // no confirmation before restart
    if (answer === "lost") throw Error("simulated lost removal answer");
    return new Response(null, { status: answer });
  };
  await s.f.runRecording(id);
  const receipts = (await s.read("events")).filter(e => e.kind === "receipt:delete").map(e => JSON.parse(String(e.evidence_json)));
  assert.deepEqual(receipts.map(e => [e.fileId, e.receipt.status]), answer === "lost" ? [] : [["71", answer]]);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["deleting", null]);
  s.clock.offset += minutes(8);
  s.f.restart();
  s.f.flags.outage = false;
  // Even a saved answer cannot finish cleanup on an incomplete page.
  for (let i = 0; i < 20; i++) s.f.files.set(String(i), { title: file![1].title });
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleting", []]);
  s.f.files.clear();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], [answer === "lost" ? "deleting" : "deleted", []]);
  s.clock.offset += minutes(3);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.sent.deletes, notices(s)], ["deleted", 1, answer === "lost" ? [song.id] : []]);
});

// A copy first marked during cleanup can disappear after a failed removal.
// Its old marker keeps the work open but cannot authorize another request.
for (const selected of [true, false]) for (const returns of [true, false])
test(`late copy after ${selected ? "verification" : "ambiguous enrollment"} ${returns ? "returns" : "stays hidden"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  const markers = new Map<Row, unknown>();
  const hide = (row: Row) => { markers.set(row, row.user_defined); delete row.user_defined; };
  s.upload.push(lands(s, [selected ? () => {} : hide, hide], lost));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  await s.f.runRecording(id);
  if (selected) {
    s.identify.push(heard("another-song"));
    await s.f.runRecording(id);
  } else s.clock.offset += minutes(61);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["failed", selected ? "71" : null]);
  for (const [row, marker] of markers) row.user_defined = marker;
  const attempts: string[] = [];
  s.removal.answer = file => {
    attempts.push(file);
    return file === "72" ? html(503) : undefined;
  };
  await ended(s, song);
  if (!attempts.includes("72")) await s.f.runRecording(id);
  assert.ok(attempts.includes("72"));
  assert.deepEqual(remaining(s), [72]);
  const [copy] = s.f.files.entries(), before = attempts.length;
  s.f.files.clear();
  delete s.removal.answer;
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  assert.notEqual((await recording(s)).state, "deleted", "the hidden copy has no successful removal");
  assert.deepEqual([s.sent.deletes, notices(s)], [before, []]);
  if (returns) {
    s.f.files.set(...copy!);
    await s.f.runRecording(id);
    await s.f.runRecording(id);
    assert.deepEqual([(await recording(s)).state, remaining(s), s.sent.deletes], ["deleted", [], before + 1]);
  }
  s.clock.offset += minutes(3);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  if (!returns) s.f.files.set(...copy!);
  assert.deepEqual([(await recording(s)).state, remaining(s), notices(s)], ["deleted", returns ? [] : [72], returns ? [] : [song.id]]);
  assert.deepEqual((await s.read("gate_events")).filter(e => e.reason === "catalog_file_left").map(e => e.holder), notices(s));
});

test("a copy seen only on the confirmation listing still needs a receipt", { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const [first, second] = s.f.files.entries();
  s.f.files.clear();
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  await cancel(s, song);
  s.f.files.set(...first!);
  s.removal.answer = file => {
    if (file === "71") s.f.files.set(...second!);
    return file === "72" ? html(503) : undefined;
  };
  await s.f.runRecording(id);
  assert.deepEqual(remaining(s), [72]);
  s.f.files.clear();
  s.f.restart();
  s.clock.offset += minutes(8);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleting", []]);
  s.clock.offset += minutes(3);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleted", [song.id]]);
});

// The fixture supplies withdrawal facts directly to the store. Only the last
// withdrawal should start cleanup, and a failing primary must not stall it.
for (const fails of [false, true])
test(`final withdrawal of two copies with a ${fails ? "failing" : "successful"} primary removal`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], lost));
  s.identify.push(heard(), heard("custom-71"));
  const first = await s.song();
  assert.equal((await drive(s.f, first.jobId)).phase, "published");
  const last = await s.song(0, "alternate");
  s.hear("custom-71");
  assert.equal((await drive(s.f, last.jobId)).phase, "published");
  const store = new RecognitionStore(s.f.db, s.f.profile.namespace, s.now);
  const withdraw = async (song: Song) => store.withdraw(JSON.parse(String((await s.reservation(song.id)).publication_json)), `0x${"1".repeat(64)}`);
  const id = await withdraw(first);
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, remaining(s), s.sent.deletes], ["ready", [71, 72], 0]);
  assert.equal(await withdraw(last), id);
  s.removal.fails = fails;
  await s.f.runRecording(id);
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, remaining(s), notices(s)], [fails ? "deleting" : "deleted", fails ? [71, 72] : [], []]);
  s.clock.offset += minutes(3);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleted", fails ? [last.id] : []]);
  assert.deepEqual((await s.read("gate_events")).filter(e => e.reason === "catalog_file_left").map(e => e.holder), notices(s));
  assert.equal(s.sent.uploads, 1);
});

test("cancelling before a send needs no catalog cleanup", async t => {
  const s = await stallFixture();
  t.after(() => s.f.dispose());
  const song = await s.song();
  await s.f.runShared(song.id);
  assert.equal((await recording(s)).state, "pending");
  const lookups = s.f.counts.lookups;
  await cancel(s, song);
  assert.deepEqual([(await recording(s)).state, s.sent.uploads, s.sent.deletes, s.f.counts.lookups, notices(s)], ["deleted", 0, 0, lookups, []]);
});

test("cancelling another reservation leaves a published source intact", async t => {
  const s = await stallFixture();
  t.after(() => s.f.dispose());
  const first = await s.song();
  assert.equal((await drive(s.f, first.jobId)).phase, "published");
  const publications = await s.read("publications"), files = remaining(s);
  const other = await s.song(0, "alternate");
  s.hear(String((await recording(s)).provider_match_id));
  await s.f.runShared(other.id);
  assert.equal((await s.reservation(other.id)).recording_id, publications[0]!.recording_id);
  await cancel(s, other);
  assert.deepEqual(await s.read("publications"), publications);
  assert.deepEqual([(await recording(s)).state, remaining(s), s.sent.deletes, s.sent.uploads, notices(s)], ["ready", files, 0, 1, []]);
});

// Choosing a file for verification can hide a second confirmed copy. A stop
// after the first removal must not lose it, or expand ownership on restart.
for (const mode of ["ordinary", "interrupted", "hidden", "older", "unproven", "published"] as const)
test(`two current copies after selection and verification: ${mode}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  if (mode === "older") {
    s.upload.push(html(422));
    await ended(s, await s.song());
    assert.equal((await recording(s)).state, "deleted");
    s.f.wakes.length = 0;
  }
  const copies: ((row: Row) => void)[] = [() => {}, () => {}];
  if (mode === "older") copies.push(row => {
    const marker = row.user_defined as Row;
    assert.ok(Number(marker.enrollment) > 0);
    marker.enrollment = 0;
  });
  if (mode === "unproven") copies.push(row => { delete row.user_defined; });
  s.upload.push(lands(s, copies, lost));
  s.identify.push(heard(), heard(mode === "published" ? "custom-71" : "custom-other"));
  const song = await s.enrolled();
  const id = String((await recording(s)).recording_id);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["processing", "71"]);
  // A listing can stop showing a confirmed copy between selection and cleanup.
  const hidden = [...s.f.files.entries()].find(([, file]) => file.id === 72)!;
  if (mode === "hidden") s.f.files.delete(hidden[0]);
  s.f.restart();
  if (mode === "published") {
    assert.equal((await drive(s.f, song.jobId)).phase, "published");
    assert.deepEqual([remaining(s), s.sent.deletes, notices(s)], [[71, 72], 0, []]);
    return;
  }
  s.f.flags.lostDelete = mode === "interrupted";
  await ended(s, song);
  assert.equal((await recording(s)).provider_file_id, "71");
  assert.deepEqual((await resolved(s)).at(-1), ["verification_rejected", "service"]);
  const charges = await s.read("quota_charges");
  if (mode === "interrupted") {
    if (!s.sent.deletes) await s.f.runRecording(id);
    assert.equal(s.f.files.size, 1);
    s.f.flags.lostDelete = false;
    s.f.restart();
  }
  for (let i = 0; i < 4 && (await recording(s)).state !== "deleted"; i++) await s.f.runRecording(id);
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  if (mode === "hidden") s.f.files.set(...hidden);
  const result = { state: (await recording(s)).state, files: remaining(s), notices: notices(s) };
  t.diagnostic(JSON.stringify(result));
  const files = mode === "older" || mode === "unproven" ? [73] : mode === "hidden" ? [72] : [];
  assert.deepEqual(result, { state: "deleted", files, notices: mode === "unproven" || mode === "hidden" ? [song.id] : [] });
  assert.deepEqual(await s.read("quota_charges"), charges);
  assert.equal(s.sent.uploads, mode === "older" ? 2 : 1);
});

// Changed: two files that both carry the marker used to end their song. An
// upload is now sent again after a lost answer, so both can be its own.
for (const [name, second] of [["the one with the recording's own marker", (row: Row) => { delete row.user_defined; }], ["either, if both carry the marker,", () => {}]] as const)
test(`of two listed files ${name} is used`, { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(lands(s, [() => {}, second], lost));
    s.identify.push(heard(), heard("custom-71"));
    const song = await s.song();
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.deepEqual([(await recording(s)).provider_file_id, s.sent.uploads, s.sent.deletes], ["71", 1, 0]);
  } finally { await s.f.dispose(); }
});

for (const [name, reason, deletes, removed, answer] of [
  ["two files that are not provably ours", "catalog_ambiguous", 0, 11, (s: StallFixture) => lands(s, [row => { delete row.user_defined; }, row => { delete row.user_defined; }], lost)],
  ["an upload answered with a conflict", "catalog_unclear", 0, 0, () => () => html(409)],
  ["an upload answered with a conflict that left two files", "catalog_unclear", 2, 0, (s: StallFixture) => lands(s, [() => {}, () => {}], () => html(409))],
] as const) test(`${name} end the song after an hour, not before`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: DAYS });
  try {
    s.upload.push(answer(s));
    const song = await s.song();
    await s.f.runShared(song.id);
    const other = await s.song(1, "distinct");
    await drive(s.f, song.jobId, 0, 3);
    s.clock.offset += minutes(58);
    assert.notEqual((await drive(s.f, song.jobId, 0, 2)).phase, "failed");
    assert.deepEqual([await s.gate(), (await recording(s)).state, s.sent.deletes], [song.id, "failed", 0]);
    s.clock.offset += minutes(3);
    await ended(s, song);
    assert.deepEqual(await resolved(s), [[reason, "service"]]);
    s.clock.offset += minutes(removed);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.equal(s.sent.deletes, deletes);
    assert.ok(s.alerts.some(a => a.status === "file_left"), "a file that may still be there is noted");
    s.f.files.clear();
    assert.equal((await drive(s.f, (await s.song()).jobId, 0)).phase, "published");
  } finally { await s.f.dispose(); }
});

test("a file that cannot be removed is noted for the operator, holds nobody up after ten minutes and is no copy of its own song", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.removal.fails = true;
    s.identify.push(heard(), heard("custom-of-another-song"));
    const song = await s.song();
    await s.f.runShared(song.id);
    const other = await s.song(1, "distinct");
    await ended(s, song);
    await removal(s);
    assert.equal((await recording(s)).state, "deleting");
    assert.ok(!s.alerts.some(a => a.status === "file_left"));
    s.clock.offset += minutes(11);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.deepEqual(s.alerts.filter(a => a.status === "file_left").map(a => [a.reservationId, a.reason]), [[song.id, "catalog_file_left"]]);
    assert.deepEqual((await s.read("gate_events")).filter(e => e.reason === "catalog_file_left").map(e => [e.kind, e.holder, e.actor_role]), [["alert", song.id, "service"]]);
    assert.equal(s.f.files.size, 2);
    // The file is still there and still heard. It is this same recording.
    const match = String((await recording(s)).provider_match_id), uploads = s.sent.uploads;
    s.identify.push(heard(match));
    // Changed: the file that was left is not used. The song has one of its own.
    assert.equal((await drive(s.f, (await s.song()).jobId, 0)).phase, "published");
    assert.equal(s.sent.uploads, uploads + 1);
    assert.notEqual((await recording(s)).provider_match_id, match);
  } finally { await s.f.dispose(); }
});

/** The provider's listing, and the check of a stored file, as told. */
const own = (match: string, title: string) => Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: match, title }] } });

// Changed: such a song used to end after an hour. No answer is the service's
// fault, so the upload is sent again once the provider answers and lists nothing.
test("an upload without an answer waits while the provider is down and is then sent again, and a late file stands in nobody's way", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: DAYS });
  try {
    let late: Row | undefined;
    s.upload.push(lands(s, [row => { late = row; }], () => { s.f.files.clear(); return lost(); }));
    const song = await s.song();
    await s.f.runShared(song.id);
    const other = await s.song(1, "distinct");
    await drive(s.f, song.jobId, 0, 3);
    assert.equal(s.sent.uploads, 1, "not sent again at once");
    s.f.flags.outage = true;
    s.clock.offset += minutes(180);
    assert.notEqual((await drive(s.f, song.jobId, 0, 3)).phase, "failed");
    assert.deepEqual([(await recording(s)).state, await s.gate(), await resolved(s), s.sent.uploads], ["upload_unknown", song.id, [], 1]);
    s.f.flags.outage = false;
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    // The other song's upload may have started too, so only this song's count.
    const { recording_id: id } = await recording(s);
    assert.equal((await s.read("events")).filter(e => e.recording_id === id && e.kind === "upload_unknown").length, 2);
    // The file of the first upload turns up now, and is heard beside the new one.
    s.f.files.set("late", late as never);
    assert.notEqual((await recording(s)).provider_match_id, "custom-71");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    s.identify.push(own("custom-71", String(late!.title)));
    const copy = await drive(s.f, (await s.song(1, "alternate")).jobId, 1, 6);
    assert.deepEqual([copy.phase, errorCode(copy)], ["failed", "recognition_music_match"], "it counts as the public song");
  } finally { await s.f.dispose(); }
});

test("a file that turns up after its song was posted again is told apart from the new one", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: DAYS });
  try {
    let late: Row | undefined;
    s.upload.push(lands(s, [row => { late = row; }], () => { s.f.files.clear(); return html(409); }));
    const song = await s.song();
    await drive(s.f, song.jobId, 0, 3);
    s.clock.offset += minutes(61);
    await ended(s, song);
    const again = await s.song();
    await s.f.runShared(again.id);
    // Both files of this one recording are heard at the check, then by others.
    const both = (id: string) => Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: id }, { acrid: "custom-71", title: late!.title }] } });
    await s.f.runRecording(String((await recording(s)).recording_id));
    const match = String((await recording(s)).provider_match_id);
    assert.notEqual(match, "custom-71");
    s.f.files.set("late", late as never);
    s.identify.push(both(match));
    assert.equal((await drive(s.f, again.jobId, 0)).phase, "published");
    s.identify.push(both(match));
    const copy = await s.song(1, "alternate");
    const refused = await drive(s.f, copy.jobId, 1, 6);
    assert.deepEqual([refused.phase, errorCode(refused)], ["failed", "recognition_music_match"], "a public song keeps its place");
    assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_match_id, s.sent.deletes], ["ready", match, 0]);
  } finally { await s.f.dispose(); }
});

test("a song posted again waits while its check hears only its own older file, and is published", { timeout: 300_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(heard(), heard("custom-of-another-song"));
    await ended(s, await s.song());
    await removal(s);
    const old = await recording(s);
    // The removed file is still heard, and the new one is not in the index yet.
    const older = () => own(String(old.provider_match_id), `pirate-${String(old.recording_id).slice(2)}`);
    s.identify.push(heard(), older(), older());
    const again = await s.song();
    assert.equal((await drive(s.f, again.jobId, 0)).phase, "published");
    assert.notEqual((await recording(s)).provider_match_id, old.provider_match_id);
    assert.deepEqual([s.identify.length, s.sent.uploads], [0, 2]);
  } finally { await s.f.dispose(); }
});

test("a file that the provider still processes after an outage does not end its song", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    let file: Row | undefined;
    s.upload.push(lands(s, [row => { file = row; row.state = 0; }], lost));
    const song = await s.song();
    await s.f.runShared(song.id);
    await s.f.runRecording(String((await recording(s)).recording_id));
    assert.equal((await recording(s)).state, "upload_unknown");
    const outage = async () => {
      s.f.flags.outage = true;
      s.clock.offset += minutes(90);
      await drive(s.f, song.jobId, 0, 2);
      s.f.flags.outage = false;
      assert.notEqual((await drive(s.f, song.jobId, 0, 4)).phase, "failed");
      assert.deepEqual([(await recording(s)).state, await resolved(s)], ["processing", []]);
    };
    // The first one hides the upload's result, the second one a file seen before.
    await outage();
    await outage();
    file!.state = 1;
    s.hear("custom-71");
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.deepEqual([s.sent.uploads, s.sent.deletes], [1, 0]);
  } finally { await s.f.dispose(); }
});

test("a file that the provider does not finish in an hour of looks ends its song, not before", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    s.upload.push(lands(s, [row => { row.state = 0; }], lost));
    const song = await s.song();
    await drive(s.f, song.jobId, 0, 3);
    for (let n = 0; n < 11; n++) {
      s.clock.offset += minutes(5);
      assert.notEqual((await drive(s.f, song.jobId, 0, 1)).phase, "failed");
    }
    assert.deepEqual([(await recording(s)).state, await resolved(s)], ["processing", []]);
    s.clock.offset += minutes(6);
    await ended(s, song);
    assert.deepEqual(await resolved(s), [["catalog_unanswered", "service"]]);
  } finally { await s.f.dispose(); }
});

// Changed: such a file used to be taken over by the next song. A conflict is
// what still ends a song whose upload may have been stored.
for (const [name, state] of [["still processes", 0], ["cannot process", -1], ["has finished", 1]] as const) test(`a late file of an earlier song that the provider ${name} is left alone, and the new song stores its own`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    let late: Row | undefined;
    s.upload.push(lands(s, [row => { late = row; row.state = state; }], () => { s.f.files.clear(); return html(409); }));
    const song = await s.song();
    await drive(s.f, song.jobId, 0, 3);
    s.clock.offset += minutes(61);
    await ended(s, song);
    await removal(s);
    assert.equal((await recording(s)).state, "deleted");
    s.f.files.set("late", late as never);
    const again = await s.song();
    assert.equal((await drive(s.f, again.jobId, 0)).phase, "published");
    assert.notEqual((await recording(s)).provider_match_id, "custom-71");
    assert.deepEqual([s.sent.uploads, s.sent.deletes], [2, 0]);
  } finally { await s.f.dispose(); }
});

for (const status of [401, 403]) test(`an upload refused with ${status} is about the service's access: the song waits for hours, is charged once and is published`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    for (let n = 0; n < 4; n++) s.upload.push(html(status));
    const song = await s.song();
    await drive(s.f, song.jobId, 0, 3);
    assert.equal(s.sent.uploads, 1, "not sent again at once");
    for (const sent of [2, 3, 4]) {
      s.clock.offset += minutes(61);
      assert.notEqual((await drive(s.f, song.jobId, 0, 3)).phase, "failed");
      assert.deepEqual([(await recording(s)).state, await s.gate(), s.sent.uploads, await resolved(s)], ["pending", song.id, sent, []]);
    }
    await s.f.recoverShared();
    assert.ok(s.alerts.some(a => a.reservationId === song.id && a.reason === "catalog_service_failing"), "the operator is told");
    const operations = (await s.read("events")).filter(e => e.kind === "upload_unknown").map(e => (JSON.parse(String(e.evidence_json)) as Row).operationId);
    assert.deepEqual([operations.length, new Set(operations).size], [4, 1]);
    s.clock.offset += minutes(11);
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.equal(s.sent.uploads, 5);
  } finally { await s.f.dispose(); }
});

test("a check without an answer ends its song after an hour when no file of it is listed", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    s.identify.push(heard(), new Error("simulated lost check"));
    const song = await s.song();
    await drive(s.f, song.jobId, 0, 3);
    assert.equal((await recording(s)).state, "verification_unknown");
    s.f.files.clear();
    // Changed: looks are counted, and one gap of an hour is no hour of looks.
    for (let n = 0; n < 12; n++) {
      s.clock.offset += minutes(5);
      assert.notEqual((await drive(s.f, song.jobId, 0, 1)).phase, "failed");
    }
    s.clock.offset += minutes(6);
    await ended(s, song);
    assert.equal(s.sent.identifies, 2, "nothing is checked without a file");
  } finally { await s.f.dispose(); }
});

for (const [name, first] of [
  ["no answer", () => new Error("simulated lost check")],
  ["a server error", () => html(503)],
  ["an answer about our own access", () => Response.json({ status: { code: 3003 } })],
] as const) test(`a check with ${name} is asked again after some minutes while the file is listed, and the song is published`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(heard(), first(), first());
    const song = await s.song();
    await s.f.runShared(song.id);
    const other = await s.song(1, "distinct");
    await drive(s.f, song.jobId, 0, 4);
    assert.deepEqual([(await recording(s)).state, s.sent.identifies], ["verification_unknown", 2]);
    s.clock.offset += minutes(3);
    await drive(s.f, song.jobId, 0, 3);
    assert.deepEqual([(await recording(s)).state, s.sent.identifies], ["verification_unknown", 3], "once, then a longer pause");
    s.clock.offset += minutes(5);
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.deepEqual([s.sent.uploads, s.sent.deletes, await resolved(s)], [2, 0, []]);
  } finally { await s.f.dispose(); }
});

test("a song whose own community has no permission any more ends after its hour, and another community's song goes on", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: DAYS });
  try {
    const song = await s.song(), community = song.intent.communityId, grant = s.f.grants.get(community)!;
    await s.f.runShared(song.id);
    const other = await s.song(1, "distinct"), charges = (await s.read("quota_charges")).length;
    s.f.grants.set(community, { ...grant, expiresAt: Math.floor(s.now() / 1000) });
    const look = async () => { await s.f.recoverShared(); for (let n = 0; n < 6 && s.f.wakes.length; n++) await s.f.deliverShared(); };
    await look();
    for (let n = 0; n < 11; n++) { s.clock.offset += minutes(5); await look(); }
    assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], ["enrollment_pending", song.id]);
    assert.ok((await s.read("quota_charges")).length <= charges + 2, "waiting costs nothing");
    for (let n = 0; n < 2; n++) { s.clock.offset += minutes(5); await look(); }
    assert.equal((await s.reservation(song.id)).state, "held");
    assert.deepEqual([await resolved(s), s.sent.uploads], [[["catalog_unanswered", "service"]], 0]);
    assert.ok(!s.alerts.some(a => a.status === "file_left"), "nothing was ever sent");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
  } finally { await s.f.dispose(); }
});

for (const [name, status, left] of [["stored nothing", 422, false], ["may have stored a file", 409, true]] as const)
test(`a song cancelled after an upload that ${name} had failed stops nobody`, { timeout: 180_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.upload.push(html(status));
    const song = await s.enrolled(), other = await s.song(1, "distinct");
    assert.equal((await recording(s)).state, "failed");
    await s.f.db.prepare("UPDATE shared_recognition_reservations SET state='cancelled',disposition_sha256=? WHERE reservation_id=?").bind(`0x${"1".repeat(64)}`, song.id).run();
    await s.f.runRecording(String((await recording(s)).recording_id));
    assert.equal((await recording(s)).state, "deleted");
    assert.equal(s.alerts.some(a => a.status === "file_left"), left);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
  } finally { await s.f.dispose(); }
});

test("a second member can post the same audio once the first song has ended without being public", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.upload.push(html(422));
    const first = await s.song();
    await ended(s, first);
    const second = await s.song(1);
    assert.equal(second.intent.audioSha256, first.intent.audioSha256);
    assert.notEqual(second.intent.creatorKey, first.intent.creatorKey);
    assert.equal((await drive(s.f, second.jobId, 1)).phase, "published");
    assert.equal((await s.status(first)).state, "recognition_original_unresolved");
    // Now it is public, and the first member meets it like any other song.
    s.identify.push(heard(String((await recording(s)).provider_match_id)));
    const back = await s.song(), job = await drive(s.f, back.jobId, 0, 6);
    assert.deepEqual([job.phase, errorCode(job)], ["failed", "recognition_music_match"]);
    assert.equal((await recording(s)).creator_key, second.intent.creatorKey);
  } finally { await s.f.dispose(); }
});

test("a service that signs only a failed recording leaves the song waiting, as before", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    // Without its history the service ends nothing, which is what an older one does.
    await s.f.db.prepare("DROP TABLE shared_recognition_gate_events").run();
    s.upload.push(html(422));
    const song = await s.song(), job = await drive(s.f, song.jobId, 0, 5), status = await s.status(song);
    assert.deepEqual([status.state, status.recordingState], ["enrollment_pending", "failed"]);
    assert.notEqual(job.phase, "failed");
  } finally { await s.f.dispose(); }
});

test("a song the service has cancelled ends on the site and can be posted again", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await s.song();
    await new ReservationStore(s.f.db, s.f.profile.namespace).cancel(song.intent, `0x${"1".repeat(64)}`);
    assert.equal((await s.status(song)).state, "cancelled");
    const job = await drive(s.f, song.jobId, 0, 5);
    assert.deepEqual([job.phase, errorCode(job)], ["failed", "recognition_original_unresolved"]);
    assert.equal((await drive(s.f, (await s.song()).jobId, 0)).phase, "published");
  } finally { await s.f.dispose(); }
});

const removals = async (s: StallFixture) => (await s.read("events")).filter(e => e.kind === "receipt:delete").map(e => {
  const { fileId, receipt } = JSON.parse(String(e.evidence_json));
  return [fileId, receipt.status];
});
const savedNotices = async (s: StallFixture) => (await s.read("gate_events")).filter(e => e.reason === "catalog_file_left").map(e => e.holder);

// A refusal on the third send and a receipt for the second can hide the first.
// Only a distinct file with the current marker can account for the other send.
for (const late of [true, false])
test(`two unanswered uploads before cancellation, first file ${late ? "appears late" : "never appears"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), lands(s, [row => { row.id = 72; row.acr_id = "custom-72"; }], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const hidden: Row[] = [];
  for (const expected of [71, 72]) {
    assert.deepEqual(remaining(s), [expected]);
    hidden.push([...s.f.files.values()][0]!);
    s.f.files.clear();
    s.clock.offset += minutes(11);
    s.f.restart();
    await s.f.runRecording(id);
  }
  assert.deepEqual([(await recording(s)).state, s.sent.uploads], ["pending", 3]);
  const charges = await s.read("quota_charges");
  await cancel(s, song);
  s.f.files.set("second", hidden[1]!);
  s.removal.answer = () => {
    s.f.files.delete("second");
    s.f.flags.outage = true;
    return new Response(null, { status: 204 });
  };
  await s.f.runRecording(id);
  assert.deepEqual(await removals(s), [["72", 204]]);
  delete s.removal.answer;
  s.f.flags.outage = false;
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  const atEight = (await recording(s)).state;
  s.clock.offset += minutes(1);
  s.f.restart();
  const first = hidden[0]!;
  s.f.files.set("unrelated", { ...first, user_defined: { ...first.user_defined as Row, enrollment: 999999 } });
  await s.f.runRecording(id);
  assert.equal(s.sent.deletes, 1);
  s.f.files.clear();
  if (late) s.f.files.set("first", first);
  await s.f.runRecording(id);
  const atNine = [(await recording(s)).state, remaining(s), notices(s)];
  s.clock.offset += minutes(2);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([atEight, atNine, await removals(s), notices(s)],
    ["deleting", [late ? "deleted" : "deleting", [], []], late ? [["72", 204], ["71", 204]] : [["72", 204]], late ? [] : [song.id]]);
  assert.deepEqual([(await recording(s)).state, await savedNotices(s), s.sent.uploads, s.sent.deletes],
    ["deleted", notices(s), 3, late ? 2 : 1]);
  assert.deepEqual(await s.read("quota_charges"), charges);
});

// A persistent 503 must leave its own ID open without starving another file.
// Run once with the selected file first and once without a selection.
for (const primary of [true, false])
test(`failed ${primary ? "primary" : "first listed"} removal still allows the second receipt`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], primary ? lost : () => html(409)));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  if (primary) {
    await s.f.runRecording(id);
    s.identify.push(heard("another-song"));
    await s.f.runRecording(id);
  } else s.clock.offset += minutes(61);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["failed", primary ? "71" : null]);
  s.removal.answer = file => file === "71" ? html(503) : undefined;
  const charges = await s.read("quota_charges");
  await s.f.runShared(song.id);
  await s.f.runRecording(id);
  const firstPass = await removals(s);
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleting", []]);
  const before = await removals(s);
  s.clock.offset += minutes(3);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([firstPass, before, remaining(s)], [[["71", 503], ["72", 204]], [["71", 503], ["72", 204], ["71", 503]], [71]]);
  assert.deepEqual([(await recording(s)).state, await removals(s), notices(s), await savedNotices(s)], ["deleted", before, [song.id], [song.id]]);
  assert.deepEqual(await s.read("quota_charges"), charges);
});

test("a failed first removal cannot extend a lease to remove another copy", { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], () => html(409)));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  s.clock.offset += minutes(61);
  await s.f.runShared(song.id);
  s.removal.answer = () => {
    s.clock.offset += minutes(4);
    return html(503);
  };
  await s.f.runRecording(id);
  assert.deepEqual([s.sent.deletes, remaining(s)], [1, [71, 72]]);
  const second = [...s.f.files.values()][1]!;
  (second.user_defined as Row).enrollment = 999999;
  delete s.removal.answer;
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([s.sent.deletes, remaining(s), notices(s)], [2, [72], []]);
  s.clock.offset += minutes(7);
  await s.f.runRecording(id);
  assert.deepEqual([s.sent.deletes, remaining(s), notices(s), await savedNotices(s)], [2, [72], [song.id], [song.id]]);
});

// Two IDs from one dispatch do not account for an earlier unanswered upload.
// A provider that retained only the old enrollment marker cannot tell sends apart.
for (const mode of ["hidden", "late", "legacy"] as const)
test(`two copies from the second send after cancellation: ${mode}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), lands(s, [72, 73].map(id => row => {
    row.id = id;
    row.acr_id = `custom-${id}`;
    if (mode === "legacy") {
      const { namespace, recording_id, audio_sha256, enrollment } = row.user_defined as Row;
      row.user_defined = { namespace, recording_id, audio_sha256, enrollment };
    }
  }), lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const [first] = s.f.files.values();
  s.f.files.clear();
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  const copies = [...s.f.files.entries()];
  s.f.files.clear();
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.sent.uploads], ["pending", 3]);
  const charges = await s.read("quota_charges");
  await cancel(s, song);
  for (const copy of copies) s.f.files.set(...copy);
  s.removal.answer = file => {
    if (file !== "73") return;
    s.f.files.clear();
    s.f.flags.outage = true;
    return new Response(null, { status: 204 });
  };
  await s.f.runRecording(id);
  assert.deepEqual(await removals(s), [["72", 204], ["73", 204]]);
  s.f.flags.outage = false;
  delete s.removal.answer;
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleting", []]);
  s.clock.offset += minutes(1);
  if (mode === "late") s.f.files.set("first", first!);
  await s.f.runRecording(id);
  assert.equal((await recording(s)).state, mode === "late" ? "deleted" : "deleting");
  s.clock.offset += minutes(2);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, remaining(s), s.sent.deletes], ["deleted", [], mode === "late" ? 3 : 2]);
  assert.deepEqual(notices(s), mode === "late" ? [] : [song.id]);
  assert.deepEqual(await savedNotices(s), notices(s));
  assert.deepEqual(await s.read("quota_charges"), charges);
});

for (const returns of [false, true])
test(`stop after saving a confirmation listing, copy ${returns ? "returns" : "stays hidden"}`, { timeout: 180_000 }, async t => {
  let armed = false, fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({ windowSeconds: DAYS, serviceDatabase(db) {
    fault ??= journalFault(db, (_, values) => armed && values.includes("receipt:lookup"));
    return fault.database;
  } });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges");
  const [first, second] = s.f.files.entries();
  s.f.files.clear();
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  await cancel(s, song);
  s.f.files.set(...first!);
  s.removal.answer = () => {
    s.f.files.set(...second!);
    armed = true;
    return undefined;
  };
  await s.f.runRecording(id);
  assert.ok(fault?.fired());
  assert.deepEqual(remaining(s), [72]);
  delete s.removal.answer;
  s.f.files.clear();
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s)], ["deleting", []]);
  const copy = second![1];
  s.f.files.set("other", { ...copy, user_defined: { ...copy.user_defined as Row, enrollment: 999999 } });
  await s.f.runRecording(id);
  assert.equal(s.sent.deletes, 1);
  s.f.files.set("other", { ...copy, user_defined: { ...copy.user_defined as Row, namespace: `0x${"f".repeat(64)}` } });
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.sent.deletes, remaining(s)], ["deleting", 1, [72]]);
  s.f.files.clear();
  if (returns) s.f.files.set(...second!);
  await s.f.runRecording(id);
  s.clock.offset += minutes(3);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([s.sent.deletes, notices(s), remaining(s)], returns ? [2, [], []] : [1, [song.id], []]);
  assert.deepEqual(await savedNotices(s), notices(s));
  await checkSends(s, charges, 2);
});

for (const loss of [false, true])
test(`a later copy gets a turn after ${loss ? "transport loss" : "six slow failures"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  const count = loss ? 2 : 7, last = String(70 + count);
  s.upload.push(lands(s, Array.from({ length: count }, () => () => {}), () => html(409)));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  s.clock.offset += minutes(61);
  await s.f.runShared(song.id);
  const charges = await s.read("quota_charges"), attempts: string[] = [];
  s.removal.answer = file => {
    attempts.push(file);
    if (file === last) return;
    if (loss) throw Error("simulated lost transport");
    s.clock.offset += 21_000;
    return html(503);
  };
  await s.f.runRecording(id);
  assert.deepEqual(attempts, loss ? ["71"] : ["71", "72", "73", "74", "75", "76"]);
  s.f.restart();
  await s.f.runRecording(id);
  assert.equal(attempts[count - 1], last);
  assert.deepEqual((await removals(s)).filter(([file]) => file === last), [[last, 204]]);
  assert.deepEqual([remaining(s).length, notices(s)], [count - 1, []]);
  s.clock.offset += minutes(11);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([notices(s), await savedNotices(s)], [[song.id], [song.id]]);
  assert.deepEqual(await s.read("quota_charges"), charges);
});

// The original lookup and the upload each reserve two scopes. Retries must
// keep the first upload operation even when their dispatch attempts differ.
async function checkSends(s: StallFixture, charges: Row[], count: number) {
  const sends = (await s.read("events")).filter(e => e.kind === "upload_unknown").map(e => JSON.parse(String(e.evidence_json)));
  assert.deepEqual([s.sent.uploads, sends.length, new Set(sends.map(e => e.attempt)).size], [count, count, count]);
  assert.equal(new Set(sends.map(e => e.operationId)).size, 1);
  assert.deepEqual([charges.length, charges.filter(q => q.operation_id === sends[0].operationId).length], [4, 2]);
  assert.deepEqual(await s.read("quota_charges"), charges);
}

async function finishCleanup(s: StallFixture, id: string, warnings: string[]) {
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s), await savedNotices(s)], ["deleted", warnings, warnings]);
}

const page = (...data: Row[]) => Response.json({ data, next_page_url: null });

// A saved answer names a copy the next listing omits. Remember it without
// using its old marker as permission to remove a secondary file.
for (const echo of [true, false]) for (const visible of [true, false])
test(`saved upload${echo ? "" : " without enrollment"} before selection, hidden file ${visible ? "returns" : "stays hidden"}`, { timeout: 180_000 }, async t => {
  let fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({ windowSeconds: DAYS, serviceDatabase(db) {
    fault ??= journalFault(db, (_, values) => values.includes("receipt:upload"));
    return fault.database;
  } });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], row => {
    const meta = { ...row.user_defined as Row };
    if (!echo) delete meta.enrollment;
    return Response.json({ data: { ...row, user_defined: meta } });
  }));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first, second] = s.f.files.values();
  assert.ok(fault?.fired() && first && second);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["upload_unknown", null]);
  const answer = (await s.read("events")).find(e => e.kind === "receipt:upload")!;
  const saved = JSON.parse(JSON.parse(String(answer.evidence_json)).receipt.body).data;
  assert.deepEqual([saved.id, saved.user_defined.enrollment], [71, echo ? 0 : undefined]);
  s.f.restart();
  s.lookup.push(page(second), page(), page());
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["processing", "72"]);
  await cancel(s, song);
  s.clock.offset += minutes(8);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, remaining(s), await removals(s), notices(s)], ["deleting", [71], [["72", 204]], []]);
  s.clock.offset += minutes(1);
  if (!visible) s.lookup.push(page());
  await s.f.runRecording(id);
  assert.equal((await recording(s)).state, visible ? "deleted" : "deleting");
  s.clock.offset += minutes(2);
  await finishCleanup(s, id, visible ? [] : [song.id]);
  assert.deepEqual([remaining(s), s.sent.deletes, await removals(s)], visible
    ? [[], 2, [["72", 204], ["71", 204]]] : [[71], 1, [["72", 204]]]);
  await checkSends(s, charges, 1);
});

// The receipt is saved before processing fields are decoded. Its ID is
// still owed, but only a fresh complete match can authorize removal.
for (const field of ["acr_id", "state"]) for (const returns of [true, false])
test(`saved upload without ${field} before selection, hidden file ${returns ? "returns" : "has a foreign marker"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], row => {
    const partial = { ...row };
    delete partial[field];
    return Response.json({ data: partial });
  }));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first, second] = s.f.files.values();
  assert.ok(first && second);
  const answer = (await s.read("events")).find(e => e.kind === "receipt:upload")!;
  const { receipt, attempt } = JSON.parse(String(answer.evidence_json));
  const saved = JSON.parse(receipt.body).data;
  assert.deepEqual([receipt.status, saved.id, saved[field], saved.user_defined.enrollment, saved.user_defined.upload_attempt],
    [200, 71, undefined, 0, attempt]);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["upload_unknown", null]);
  s.f.restart();
  s.lookup.push(page(second), page(), page());
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id], ["processing", "72"]);
  await cancel(s, song);
  s.clock.offset += minutes(9);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([remaining(s), await removals(s), notices(s)], [[71], [["72", 204]], []]);
  assert.deepEqual([(await recording(s)).state, s.lookup.length], ["deleting", 0]);
  if (!returns) s.lookup.push(page({ ...first, user_defined: { ...first.user_defined as Row, namespace: `0x${"f".repeat(64)}` } }));
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.lookup.length], [returns ? "deleted" : "deleting", 0]);
  s.clock.offset += minutes(1);
  await finishCleanup(s, id, returns ? [] : [song.id]);
  assert.deepEqual([remaining(s), s.sent.deletes, await removals(s)], returns
    ? [[], 2, [["72", 204], ["71", 204]]] : [[71], 1, [["72", 204]]]);
  await checkSends(s, charges, 1);
});

// The retry is selected and removed before a listing ever names it. An old
// answer or one contradicting its own dispatch cannot settle both sends.
for (const marker of ["matching", "legacy", "contradictory"] as const)
test(`directly selected retry removed before listing with ${marker} attempt`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS, second: marker === "matching" });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first] = s.f.files.values();
  s.f.files.clear();
  s.f.files.set("first", first!);
  s.lookup.push(page());
  s.upload.push(lands(s, [row => {
    row.id = 72;
    row.acr_id = "custom-72";
    row.state = -1;
    const meta = row.user_defined as Row;
    if (marker === "legacy") delete meta.upload_attempt;
    if (marker === "contradictory") {
      const previous = first!.user_defined as Row;
      [meta.upload_attempt, previous.upload_attempt] = [previous.upload_attempt, meta.upload_attempt];
    }
  }], row => Response.json({ data: row })));
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, (await recording(s)).provider_file_id, remaining(s)], ["failed", "72", [71, 72]]);
  await s.f.runShared(song.id);
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([remaining(s), await removals(s)], [[], [["72", 204], ["71", 204]]]);
  const proven = marker === "matching";
  assert.deepEqual([(await recording(s)).state, notices(s)], [proven ? "deleted" : "deleting", []]);
  if (!proven) s.clock.offset += minutes(11);
  await finishCleanup(s, id, proven ? [] : [song.id]);
  assert.equal(s.sent.deletes, 2);
  await checkSends(s, charges, 2);
  if (proven) assert.equal((await drive(s.f, (await s.song(1, "distinct")).jobId, 1)).phase, "published");
});

// The trying entry survives a stop before transport. A failed GET cannot
// prove absence or confer authority after the claim or installation is lost.
for (const failure of ["transport", "malformed", "503", "lease", "installation", "deadline"] as const)
test(`retry selected removal after interrupted turn and lookup failure: ${failure}`, { timeout: 180_000 }, async t => {
  let fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({ windowSeconds: DAYS, serviceDatabase(db) {
    fault ??= journalFault(db, (_, values) => values.includes(JSON.stringify({ trying: "71" })));
    return fault.database;
  } });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], row => Response.json({ data: row })));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges");
  await cancel(s, song);
  assert.ok(fault?.fired());
  assert.deepEqual([(await recording(s)).state, s.sent.deletes, remaining(s)], ["deleting", 0, [71]]);
  s.clock.offset += minutes(failure === "lease" ? 6 : 9);
  s.f.restart();
  s.lookup.push(async () => {
    if (failure === "503") return html(503);
    if (failure === "malformed") return Response.json({ data: {} });
    if (failure === "lease") s.clock.offset += minutes(3);
    if (failure === "deadline") s.clock.offset += minutes(1);
    if (failure === "installation") await s.f.db.prepare("UPDATE shared_recognition_installation SET profile_sha256=?")
      .bind(`0x${"0".repeat(64)}`).run();
    throw Error("simulated listing loss");
  });
  if (failure === "503") s.lookup.push(html(503));
  await s.f.runRecording(id);
  assert.equal(s.lookup.length, 0);
  const authorized = failure === "transport" || failure === "malformed" || failure === "503";
  assert.deepEqual([s.sent.deletes, remaining(s), await removals(s)], authorized ? [1, [], [["71", 204]]] : [0, [71], []]);
  if (failure === "installation") await s.f.db.prepare("UPDATE shared_recognition_installation SET profile_sha256=?").bind(s.f.profile.sha256).run();
  if (authorized) assert.deepEqual([(await recording(s)).state, notices(s)], ["deleting", []]);
  else s.clock.offset += minutes(2);
  await finishCleanup(s, id, authorized ? [] : [song.id]);
  assert.equal(s.sent.deletes, authorized ? 1 : 0);
  await checkSends(s, charges, 1);
});

// A definite refusal accounts for its own request only. Even two removed
// copies of the second send leave the first open until the original deadline.
for (const [count, operator, status] of [[1, false, 422], [2, false, 422], [1, true, 422], [1, true, 429]] as const) for (const late of [true, false])
test(`${operator ? "operator release, " : ""}${status} after ${count} unanswered sends, first file ${late ? "appears late" : "stays hidden"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS, second: count === 2 && late });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first] = s.f.files.values();
  s.f.files.clear();
  s.f.files.set("first", first!);
  if (count === 2) s.upload.push(lands(s, [72, 73].map(id => row => {
    row.id = id;
    row.acr_id = `custom-${id}`;
  }), lost));
  s.upload.push(html(status));
  for (let i = 0; i < count; i++) {
    s.lookup.push(page());
    s.clock.offset += minutes(11);
    s.f.restart();
    await s.f.runRecording(id);
  }
  assert.deepEqual([(await recording(s)).state, s.sent.uploads], [status === 429 ? "pending" : "failed", count + 1]);
  if (operator) {
    await releaseSong(s, song);
    // A delayed first cleanup cannot move the deadline set by release.
    if (status === 429) s.clock.offset += minutes(2);
  } else {
    s.clock.offset += minutes(61);
    await s.f.runShared(song.id);
    assert.deepEqual(await resolved(s), [["catalog_unclear", "service"]]);
  }
  const copies = [...s.f.files.values()].slice(1);
  s.lookup.push(page(...copies));
  if (count === 2) s.lookup.push(page());
  await s.f.runRecording(id);
  const prior = count === 2 ? [["72", 204], ["73", 204]] : [];
  assert.deepEqual([remaining(s), await removals(s)], [[71], prior]);
  const other = count === 2 && late ? await s.song(1, "distinct") : null;
  if (other) {
    await s.f.runShared(other.id);
    assert.equal(await s.call(other.id), undefined);
  }
  if (operator) assert.equal(await s.gate(), null);
  s.clock.offset += minutes(status === 429 ? 6 : 8);
  s.f.restart();
  s.lookup.push(page());
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s), await savedNotices(s)], ["deleting", [], []]);
  s.clock.offset += minutes(1);
  if (!late) s.lookup.push(page());
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, notices(s), await savedNotices(s)], [late ? "deleted" : "deleting", [], []]);
  s.clock.offset += minutes(1);
  await finishCleanup(s, id, late ? [] : [song.id]);
  assert.deepEqual([remaining(s), await removals(s), s.sent.deletes], late
    ? [[], [...prior, ["71", 204]], prior.length + 1] : [[71], prior, prior.length]);
  await checkSends(s, charges, count + 1);
  if (other) assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
});

// Releasing the gate before the service's hour must not settle any upload.
async function releaseSong(s: StallFixture, song: Song) {
  const { db, profile } = s.f, sent = { ...s.sent };
  assert.equal(await s.gate(), song.id);
  const seen = await inspectRecognition(db, profile.namespace, s.now());
  assert.ok(seen.status !== "clear" && seen.releaseSha256);
  const reviewed = { reservationId: song.id, evidenceSha256: seen.releaseSha256 };
  assert.equal((await resolveRecognition(db, profile.namespace, reviewed, s.now())).alreadyResolved, false);
  assert.deepEqual([await s.gate(), (await s.reservation(song.id)).state, await resolved(s)], [null, "held", [["operator_released", "operator"]]]);
  assert.deepEqual(s.sent, sent);
  s.f.restart();
}

test("operator release after 409 warns even after removing both visible copies", { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], () => html(409)));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges");
  assert.deepEqual([(await recording(s)).state, remaining(s)], ["failed", [71, 72]]);
  s.clock.offset += minutes(11);
  await releaseSong(s, song);
  await s.f.runRecording(id);
  assert.deepEqual([remaining(s), await removals(s)], [[], [["71", 204], ["72", 204]]]);
  assert.deepEqual([(await recording(s)).state, notices(s), await savedNotices(s)], ["deleted", [song.id], [song.id]]);
  s.clock.offset += minutes(11);
  await finishCleanup(s, id, [song.id]);
  assert.equal(s.sent.deletes, 2);
  await checkSends(s, charges, 1);
});

// A sibling can disappear from confirmation with only a title and ID saved.
// Neither that nor an attempt alone authorizes removal or settles a send.
for (const [status, missing] of [[422, "enrollment"], [422, "metadata"], [429, "metadata"]] as const) for (const late of [true, false])
test(`mixed listing after ${status}, ${missing === "metadata" ? "unmarked" : "ambiguous"} sibling ${late ? "returns marked" : "stays hidden"}`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], lost), html(status));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first, sibling] = s.f.files.values();
  assert.ok(first && sibling);
  s.lookup.push(page());
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  const meta = { ...sibling.user_defined as Row };
  delete meta.enrollment;
  const mixed = page(first, { ...sibling, user_defined: missing === "metadata" ? undefined : meta });
  const body = await mixed.clone().text();
  s.lookup.push(mixed, page());
  if (status === 429) {
    assert.equal((await recording(s)).state, "pending");
    await cancel(s, song);
  } else {
    s.clock.offset += minutes(61);
    await s.f.runShared(song.id);
    assert.deepEqual(await resolved(s), [["catalog_unclear", "service"]]);
    await s.f.runRecording(id);
  }
  assert.deepEqual([remaining(s), await removals(s), s.lookup.length], [[72], [["71", 204]], 0]);
  const pages = (await s.read("events")).filter(e => e.kind === "receipt:lookup").map(e => JSON.parse(String(e.evidence_json)).receipt.body);
  assert.deepEqual(pages.slice(-2), [body, await page().text()]);
  s.clock.offset += minutes(9);
  s.f.restart();
  s.lookup.push(page());
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.sent.deletes, notices(s), await savedNotices(s)], ["deleting", 1, [], []]);
  if (late) await s.f.runRecording(id);
  assert.equal((await recording(s)).state, late ? "deleted" : "deleting");
  s.clock.offset += minutes(1);
  await finishCleanup(s, id, late ? [] : [song.id]);
  assert.deepEqual([remaining(s), await removals(s), s.sent.deletes], late
    ? [[], [["71", 204], ["72", 204]], 2] : [[72], [["71", 204]], 1]);
  await checkSends(s, charges, 2);
});

// Explicitly foreign rows must not create a cleanup obligation.
test("mixed listing after 429 ignores another namespace, bucket and title", { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first] = s.f.files.values();
  assert.ok(first);
  s.lookup.push(page());
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  const foreign = { ...first.user_defined as Row, namespace: `0x${"f".repeat(64)}` };
  assert.notEqual(foreign.namespace, s.f.profile.namespace);
  s.lookup.push(page(first, { ...first, id: 72, user_defined: foreign },
    { ...first, id: 73, bucket_id: 456, user_defined: undefined },
    { ...first, id: 74, title: "unrelated", user_defined: undefined }), page());
  await cancel(s, song);
  assert.deepEqual([(await recording(s)).state, s.lookup.length], ["deleted", 0]);
  await finishCleanup(s, id, []);
  assert.deepEqual([s.sent.deletes, await removals(s), remaining(s)], [1, [["71", 204]], []]);
  await checkSends(s, charges, 2);
});

for (const [field, initiallyMarked, interrupt] of [
  ["namespace", true, false], ["recording_id", false, false], ["audio_sha256", false, true],
] as const)
test(`persistent foreign ${field} after 429${interrupt ? " and a stop after confirmation" : ""}`, { timeout: 180_000 }, async t => {
  let armed = false, fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({ windowSeconds: DAYS, serviceDatabase(db) {
    fault ??= journalFault(db, (_, values) => armed && values.includes("receipt:lookup"));
    return fault.database;
  } });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first] = s.f.files.values();
  assert.ok(first);
  s.lookup.push(page());
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  const meta = first.user_defined as Row, different = `0x${"f".repeat(64)}`;
  assert.notEqual(meta[field], different);
  const foreign = { ...first, id: 72, acr_id: "custom-72", user_defined: { ...meta, [field]: different } };
  s.f.files.set("foreign", foreign);
  const mixed = page(first, initiallyMarked ? foreign : { ...foreign, user_defined: undefined });
  const body = await mixed.clone().text();
  s.lookup.push(mixed);
  s.removal.answer = () => { armed = interrupt; return undefined; };
  await cancel(s, song);
  const pages = (await s.read("events")).filter(e => e.kind === "receipt:lookup").map(e => JSON.parse(String(e.evidence_json)).receipt.body);
  assert.deepEqual(pages.slice(-2), [body, await page(foreign).text()]);
  if (interrupt) {
    assert.ok(fault?.fired());
    assert.equal((await recording(s)).state, "deleting");
    s.f.restart();
    s.lookup.push(page());
    await s.f.runRecording(id);
    assert.equal(s.lookup.length, 0);
  }
  const prompt = (await recording(s)).state;
  s.clock.offset += minutes(10);
  s.f.restart();
  await s.f.runRecording(id);
  await s.f.runRecording(id);
  assert.deepEqual([remaining(s), await removals(s), s.sent.deletes], [[72], [["71", 204]], 1]);
  await checkSends(s, charges, 2);
  assert.deepEqual([prompt, (await recording(s)).state, notices(s), await savedNotices(s)], ["deleted", "deleted", [], []]);
});

// A complete ownership marker survives a contradictory page in either order.
// Neither page alone supplies fresh authority to remove 72.
for (const field of ["acr_id", "state"]) for (const foreignFirst of [false, true])
test(`current sibling without ${field}, foreign listing ${foreignFirst ? "first" : "last"} after 429`, { timeout: 180_000 }, async t => {
  const s = await stallFixture({ windowSeconds: DAYS });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}, () => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first, sibling] = s.f.files.values();
  assert.ok(first && sibling);
  s.lookup.push(page());
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  const partial: Row = { ...sibling };
  delete partial[field];
  const foreign = { ...sibling, user_defined: { ...sibling.user_defined as Row, namespace: `0x${"f".repeat(64)}` } };
  s.lookup.push(page(first, foreignFirst ? foreign : partial), page(foreignFirst ? partial : foreign));
  await cancel(s, song);
  assert.deepEqual([s.lookup.length, remaining(s), await removals(s)], [0, [72], [["71", 204]]]);
  s.clock.offset += minutes(9);
  s.f.restart();
  s.lookup.push(page());
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.lookup.length, s.sent.deletes, notices(s)], ["deleting", 0, 1, []]);
  const returns = field === "acr_id";
  if (returns) await s.f.runRecording(id);
  assert.equal((await recording(s)).state, returns ? "deleted" : "deleting");
  s.clock.offset += minutes(1);
  await finishCleanup(s, id, returns ? [] : [song.id]);
  assert.deepEqual([remaining(s), await removals(s), s.sent.deletes], returns
    ? [[], [["71", 204], ["72", 204]], 2] : [[72], [["71", 204]], 1]);
  await checkSends(s, charges, 2);
});

for (const confirmation of ["complete", "paginated", "missing"])
test(`first restart at expiry after 204 with ${confirmation} confirmation`, { timeout: 180_000 }, async t => {
  let armed = false, fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({ windowSeconds: DAYS, serviceDatabase(db) {
    fault ??= journalFault(db, (_, values) => armed && values.includes(confirmation === "missing" ? "receipt:delete" : "receipt:lookup"));
    return fault.database;
  } });
  t.after(() => s.f.dispose());
  s.upload.push(lands(s, [() => {}], lost), html(429));
  const song = await s.enrolled(), id = String((await recording(s)).recording_id);
  const charges = await s.read("quota_charges"), [first] = s.f.files.values();
  assert.ok(first);
  s.lookup.push(page());
  s.clock.offset += minutes(11);
  await s.f.runRecording(id);
  const foreign = { ...first, id: 72, acr_id: "custom-72",
    user_defined: { ...first.user_defined as Row, audio_sha256: `0x${"f".repeat(64)}` } };
  s.f.files.set("foreign", foreign);
  const mixed = page(first, { ...foreign, user_defined: undefined });
  const last = Response.json({ data: [foreign], next_page_url: confirmation === "paginated" ? "page-2" : null });
  const body = await (confirmation === "missing" ? mixed : last).clone().text();
  s.lookup.push(mixed);
  if (confirmation !== "missing") s.lookup.push(last);
  s.removal.answer = () => { armed = true; return undefined; };
  await cancel(s, song);
  assert.ok(fault?.fired());
  const pages = (await s.read("events")).filter(e => e.kind === "receipt:lookup");
  assert.deepEqual([(await recording(s)).state, s.lookup.length, JSON.parse(String(pages.at(-1)!.evidence_json)).receipt.body],
    ["deleting", 0, body]);
  s.clock.offset += minutes(10);
  s.lookup.push(page());
  await finishCleanup(s, id, confirmation === "complete" ? [] : [song.id]);
  assert.deepEqual([s.lookup.length, remaining(s), await removals(s), s.sent.deletes], [1, [72], [["71", 204]], 1]);
  await checkSends(s, charges, 2);
});
