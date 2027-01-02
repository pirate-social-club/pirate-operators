// How an outage at the recognition provider could stop posting, written before
// the code:
//  1. a song that only waits for its next lookup keeps every other song waiting
//  2. an outage longer than half an hour ends the lookups for good
//  3. a song that never gets an answer stays pending for ever
//  4. waiting longer sends without bound, or adds a charge
//  5. one lookup whose answer was lost stops every community at once
//  6. that lost lookup is sent a second time without proof
//  7. a song whose owner's permission has ended takes the gate and sends nothing
//  8. one audio file without a fingerprint stops every community
//  9. a repeat takes the gate and then fails before it is sent
// 10. two repeats, or a repeat and a new song, are at the provider together
// 11. an unreachable community keeps its song, or the gate, for ever
// 12. waiting songs of one community use up every wake of the minute
// 13. nobody is told of a long outage, because no song is at the gate
// 14. the service ends a song it cannot record, or one that has a recording
// 15. a song that an earlier version left at the gate stays there after the update
// 16. a song whose queue message was dropped is not woken when its lookup is due
// 17. a late answer revives an ended song, or its creator cannot start again
// 18. a community that goes away after its song's lookup was answered, or after
//     its recording is ready, keeps the gate for ever, or its song is lost
import assert from "node:assert/strict";
import test from "node:test";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { acceptedIntent, originalOperationId } from "../packages/recognition/intent.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

const DAYS = 3 * 86_400;
/** The provider answers 503 until the returned function is called. */
function outage(s: StallFixture) {
  for (let i = 0; i < 500; i++) s.identify.push(() => html(503));
  return () => { s.identify.length = 0; };
}
/** Lets time pass with a run every ten minutes, as the minute cron would. */
async function pass(s: StallFixture, id: string, total: number) {
  for (let spent = 0; spent < total; spent += 10) {
    s.clock.offset += minutes(10);
    await s.f.runShared(id);
  }
}

/** The community shows its creator that the audio could not be checked. */
async function creatorIsTold(s: StallFixture, song: Awaited<ReturnType<StallFixture["song"]>>) {
  const job = await drive(s.f, song.jobId, 0, 5) as Awaited<ReturnType<typeof drive>> & { error_code: string | null };
  assert.deepEqual([job.phase, job.error_code], ["failed", "recognition_original_unresolved"]);
}

test("a song that waits for its next lookup lets another community's song publish", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(html(503));
    const waiting = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(waiting.id);
    assert.equal((await s.reservation(waiting.id)).state, "identification_unknown");
    assert.equal((await drive(s.f, other.jobId, 1, 12)).phase, "published");
    s.clock.offset += minutes(1);
    assert.equal((await drive(s.f, waiting.jobId, 0)).phase, "published");
    assert.equal(s.sent.uploads, 2);
  } finally { await s.f.dispose(); }
});

test("a song goes on by itself after an outage of three hours", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    const over = outage(s), song = await s.song();
    await s.f.runShared(song.id);
    await pass(s, song.id, 180);
    over();
    const charges = await s.read("quota_charges"), asked = s.sent.identifies;
    await pass(s, song.id, 70);
    assert.equal(s.sent.identifies, asked + 1);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
    assert.deepEqual(await s.read("quota_charges"), charges);
  } finally { await s.f.dispose(); }
});

// Failure modes for 10-minute repeats in the first two hours:
// 1. After an hour-long outage ends inside the first two hours, the song waits up to an hour.
// 2. More frequent repeats in the first two hours add a second quota charge.
// 3. The day's schedule becomes unbounded or drifts far from 24 hours.
test("a song recovers within ten minutes after an hour-long outage in the first two hours without a second charge", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    const over = outage(s), song = await s.song();
    await s.f.runShared(song.id);
    for (let m = 0; m < 70; m++) {
      s.clock.offset += minutes(1);
      await s.f.runShared(song.id);
    }
    over();
    const charges = await s.read("quota_charges"), asked = s.sent.identifies;
    await pass(s, song.id, 10);
    assert.equal(s.sent.identifies, asked + 1);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
    assert.deepEqual(await s.read("quota_charges"), charges);
  } finally { await s.f.dispose(); }
});

test("a song that gets no usable answer for a day ends, and nothing more is sent for it", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ windowSeconds: DAYS });
  try {
    outage(s);
    const song = await s.song();
    await s.f.runShared(song.id);
    const charges = await s.read("quota_charges");
    await pass(s, song.id, 23 * 60);
    assert.equal((await s.reservation(song.id)).state, "identification_unknown", "not before a day has passed");
    await pass(s, song.id, 3 * 60);
    assert.equal((await s.reservation(song.id)).state, "held");
    assert.equal(await s.gate(), null);
    const asked = s.sent.identifies;
    assert.ok(asked > 20 && asked <= 40, `${asked} lookups in a day`);
    await pass(s, song.id, 3 * 60);
    assert.equal(s.sent.identifies, asked);
    assert.deepEqual(await s.read("quota_charges"), charges);
    assert.deepEqual(await s.read("recordings"), []);
  } finally { await s.f.dispose(); }
});

test("a lookup whose answer was lost is asked again after ten minutes under its charge", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(new Error("simulated lost connection"));
    const lost = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(lost.id);
    assert.equal((await s.call(lost.id))!.state, "unknown");
    const charges = await s.read("quota_charges");
    s.clock.offset += minutes(9);
    await s.f.runShared(lost.id);
    assert.equal(s.sent.identifies, 1, "a reply may still come");
    // Changed: it used to end. It changes nothing at the provider, so it goes on.
    s.identify.push(new Error("simulated lost connection"));
    s.clock.offset += minutes(2);
    await s.f.runShared(lost.id);
    assert.equal(s.sent.identifies, 2);
    s.clock.offset += minutes(11);
    s.f.communities.delete(lost.intent.communityId);
    await s.f.runShared(lost.id).catch(() => {});
    assert.deepEqual([await s.gate(), s.sent.identifies, await s.read("quota_charges")], [null, 2, charges]);
    assert.equal((await s.reservation(lost.id)).state, "identification_unknown");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
  } finally { await s.f.dispose(); }
});

test("a song whose permission has ended sends nothing and stops nobody", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    const ended = await s.song(0), other = await s.song(1, "distinct"), community = ended.intent.communityId;
    s.f.grants.set(community, { ...s.f.grants.get(community)!, expiresAt: Math.floor(s.now() / 1000) });
    await s.f.runShared(ended.id);
    assert.equal(s.failures.at(-1)!.code, "owner_authorization_outside_window");
    assert.equal(s.sent.identifies, 0);
    assert.equal(await s.gate(), null);
    await s.f.runShared(other.id);
    assert.equal((await s.reservation(other.id)).state, "enrollment_pending");
  } finally { await s.f.dispose(); }
});

test("audio without a fingerprint ends its own song and stops nobody", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(Response.json({ status: { code: 2004 } }));
    const silent = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(silent.id);
    assert.equal((await s.reservation(silent.id)).state, "held");
    assert.equal((await s.status(silent)).state, "recognition_original_unresolved");
    await s.f.runShared(other.id);
    assert.equal((await s.reservation(other.id)).state, "enrollment_pending");
    assert.equal(s.sent.identifies, 2);
    await creatorIsTold(s, silent);
  } finally { await s.f.dispose(); }
});

const endPermission = (s: StallFixture, community: `0x${string}`) =>
  s.f.grants.set(community, { ...s.f.grants.get(community)!, expiresAt: Math.floor(s.now() / 1000) });

test("a repeat that cannot be sent leaves the gate free, and its song ends after a week", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(html(503));
    const song = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(song.id);
    endPermission(s, song.intent.communityId);
    s.clock.offset += minutes(1);
    await s.f.runShared(song.id);
    assert.equal(s.failures.at(-1)!.code, "owner_authorization_outside_window");
    assert.deepEqual([s.sent.identifies, await s.gate()], [1, null]);
    await s.f.runShared(other.id);
    assert.equal((await s.reservation(other.id)).state, "enrollment_pending");
    s.clock.offset += minutes(7 * 24 * 60 - 5);
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "identification_unknown");
    s.clock.offset += minutes(5);
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "held");
    assert.equal(s.alerts.at(-1)!.status, "refused");
  } finally { await s.f.dispose(); }
});

test("only one lookup is at the provider at a time", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    let reply!: (response: Response) => void, arrived!: () => void;
    const inFlight = new Promise<void>(done => { arrived = done; });
    s.identify.push(html(503), html(503), () => new Promise<Response>(done => { reply = done; arrived(); }));
    const first = await s.song(0), second = await s.song(1, "distinct");
    await s.f.runShared(first.id);
    await s.f.runShared(second.id);
    s.clock.offset += minutes(1);
    const workers = Promise.all([s.f.runShared(first.id), s.f.runShared(second.id)]);
    await Promise.race([inFlight, workers]);
    await s.f.runShared(first.id);
    await s.f.runShared(second.id);
    assert.equal(s.sent.identifies, 3);
    const calls = [await s.call(first.id), await s.call(second.id)], sending = calls[0]!.state === "unknown" ? first : second;
    assert.deepEqual(calls.map(c => c!.state).sort(), ["received", "unknown"]);
    assert.equal(await s.gate(), sending.id);
    reply(html(503));
    await workers;
    assert.equal(await s.gate(), null);
  } finally { await s.f.dispose(); }
});

for (const ready of [false, true]) test(`a community that goes away ${ready ? "once its recording is ready" : "after the answer to its lookup"} stops nobody, and its song goes on when it is back`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: DAYS });
  try {
    const song = await s.song(), other = await s.song(1, "distinct"), community = song.intent.communityId, ports = s.f.communities.get(community)!;
    const leave = () => { s.f.communities.delete(community); };
    if (!ready) s.identify.push(() => { leave(); return Response.json({ status: { code: 1001 } }); });
    await s.f.runShared(song.id).catch(() => {});
    if (ready) {
      const id = String((await s.read("recordings"))[0]!.recording_id);
      for (let n = 0; n < 4 && (await s.read("recordings"))[0]!.state !== "ready"; n++) await s.f.runRecording(id);
      assert.deepEqual([(await s.read("recordings"))[0]!.state, await s.gate()], ["ready", song.id]);
      leave();
    } else {
      assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], ["identification_unknown", song.id]);
      s.clock.offset += minutes(59);
      await s.f.runShared(song.id).catch(() => {});
      assert.equal(await s.gate(), song.id, "it may come back within the hour");
      s.clock.offset += minutes(1);
    }
    await s.f.runShared(song.id).catch(() => {});
    assert.equal(await s.gate(), null);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.notEqual((await s.reservation(song.id)).state, "held", "the song itself has not ended");
    s.f.communities.set(community, ports);
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.equal(s.sent.uploads, 2, "one for each song");
  } finally { await s.f.dispose(); }
});

// Changed: it used to end after ten minutes. It now waits without the gate.
test("a lost lookup of a community that stays away ends after a week, and only while the history can record it", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    let reply!: (response: Response) => void, arrived!: () => void;
    const inFlight = new Promise<void>(done => { arrived = done; });
    s.identify.push(() => new Promise<Response>(done => { reply = done; arrived(); }));
    const song = await s.song(), worker = s.f.runShared(song.id);
    await Promise.race([inFlight, worker]);
    s.f.communities.delete(song.intent.communityId);
    s.clock.offset += minutes(9);
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "identification_unknown", "a reply may still come");
    s.clock.offset += minutes(1);
    await s.f.runShared(song.id);
    assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], ["identification_unknown", null]);
    const waiting = await s.saved();
    reply(Response.json({ status: { code: 1001 } }));
    await worker;
    assert.deepEqual(await s.saved(), waiting, "a reply after that decides nothing");
    s.clock.offset += minutes(7 * 24 * 60);
    await s.f.db.prepare("ALTER TABLE shared_recognition_gate_events RENAME TO moved").run();
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "identification_unknown");
    await s.f.db.prepare("ALTER TABLE moved RENAME TO shared_recognition_gate_events").run();
    await s.f.runShared(song.id);
    assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], ["held", null]);
    assert.deepEqual((await s.read("gate_events")).map(e => [e.kind, e.actor_role, e.reason]), [["resolved", "service", "identification_unavailable"]]);
  } finally { await s.f.dispose(); }
});

test("many waiting songs of one community leave most of a minute to the others", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    const model = await s.song(0), fresh = await s.song(1, "distinct"), store = new ReservationStore(s.f.db, s.f.profile.namespace);
    const answer = canonical({ status: 503, contentType: "text/html", requestId: null, body: "busy", bodySha256: hashText("busy") });
    const waiting: string[] = [];
    for (let i = 0; i < 40; i++) {
      const p = acceptedIntent({ ...model.intent, submissionId: `waiting-${i}`, jobId: `publication:waiting-${i}` });
      const { reservation_id: id } = await store.accept(p), operation = originalOperationId(id);
      waiting.push(id);
      await s.f.db.batch([
        s.f.db.prepare("INSERT INTO shared_recognition_original_calls(operation_id,reservation_id,request_sha256,catalog_revision,state,receipt_json,started_at) VALUES(?,?,?,0,'received',?,?)")
          .bind(operation, id, hashJson({ intent: hashJson(p), operation }), answer, s.now() - minutes(2)),
        s.f.db.prepare("UPDATE shared_recognition_reservations SET state='identification_unknown' WHERE reservation_id=?").bind(id),
      ]);
    }
    const seen = new Set<string>();
    for (let minute = 0; minute < 3; minute++) {
      s.f.wakes.length = 0;
      await s.f.recoverShared();
      const woken = s.f.wakes.flatMap(w => w.kind === "reservation" ? [w.reservationId] : []);
      assert.ok(woken.includes(fresh.id));
      const repeats = woken.filter(id => waiting.includes(id));
      assert.equal(repeats.length, 2);
      for (const id of repeats) seen.add(id);
      s.clock.offset += minutes(1);
    }
    assert.ok(seen.size > 2, "another minute wakes other songs");
  } finally { await s.f.dispose(); }
});

test("consecutive minutes across 29981300..29981302 wake waiting songs from distinct regions of the hash ring", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    const model = await s.song(0), store = new ReservationStore(s.f.db, s.f.profile.namespace);
    const base = minutes(29981300) + 10_000;
    s.clock.offset = base - Date.now();
    const answer = canonical({ status: 503, contentType: "text/html", requestId: null, body: "busy", bodySha256: hashText("busy") });
    const waiting: string[] = [], buckets = new Set<number>();
    for (let i = 0; buckets.size < 32; i++) {
      const p = acceptedIntent({ ...model.intent, submissionId: `ring-${i}`, jobId: `publication:ring-${i}` });
      const { reservation_id: id } = await store.accept(p), operation = originalOperationId(id);
      waiting.push(id);
      buckets.add(Number(BigInt(id.slice(0, 4))) >> 3);
      await s.f.db.batch([
        s.f.db.prepare("INSERT INTO shared_recognition_original_calls(operation_id,reservation_id,request_sha256,catalog_revision,state,receipt_json,started_at) VALUES(?,?,?,0,'received',?,?)")
          .bind(operation, id, hashJson({ intent: hashJson(p), operation }), answer, base - minutes(2)),
        s.f.db.prepare("UPDATE shared_recognition_reservations SET state='identification_unknown' WHERE reservation_id=?").bind(id),
      ]);
    }
    const ringPos = (id: string) => Number(BigInt(id.slice(0, 10))) / 0x1_0000_0000;
    const circularDist = (a: number, b: number) => { const d = Math.abs(a - b); return Math.min(d, 1 - d); };
    const firstPositions: number[] = [], seen = new Set<string>();
    for (let m = 0; m < 3; m++) {
      s.clock.offset = base + minutes(m) - Date.now();
      s.f.wakes.length = 0;
      await s.f.recoverShared();
      const repeats = s.f.wakes.flatMap(w => w.kind === "reservation" && waiting.includes(w.reservationId) ? [w.reservationId] : []);
      assert.equal(repeats.length, 2);
      firstPositions.push(ringPos(repeats[0]!));
      for (const id of repeats) seen.add(id);
    }
    assert.equal(seen.size, 6, "each minute across 29981300..29981302 wakes distinct waiting songs");
    for (let i = 0; i < firstPositions.length; i++) {
      for (let j = i + 1; j < firstPositions.length; j++) {
        assert.ok(circularDist(firstPositions[i]!, firstPositions[j]!) > 0.15,
          `minutes ${29981300 + i} and ${29981300 + j} clustered on the hash ring: ${firstPositions}`);
      }
    }
  } finally { await s.f.dispose(); }
});

test("waiting songs raise one alert after ten minutes and then each hour, whatever passes the gate", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(html(503));
    const song = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(song.id);
    const waiting = () => s.alerts.filter(a => a.status === "waiting").map(a => a.reservationId);
    s.clock.offset += minutes(9);
    await s.f.recoverShared();
    assert.deepEqual(waiting(), []);
    await s.f.runShared(other.id);
    s.clock.offset += minutes(2);
    await s.f.recoverShared();
    await s.f.recoverShared();
    assert.deepEqual(waiting(), [song.id]);
    s.clock.offset += minutes(59);
    await s.f.recoverShared();
    assert.deepEqual(waiting(), [song.id]);
    s.clock.offset += minutes(2);
    await s.f.recoverShared();
    assert.deepEqual(waiting(), [song.id, song.id]);
  } finally { await s.f.dispose(); }
});

test("the creator of an ended song can submit the same audio again, and a song being posted is never ended", { timeout: 180_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(Response.json({ status: { code: 2004 } }));
    const ended = await s.song();
    await s.f.runShared(ended.id);
    const again = await s.song();
    assert.notEqual(again.id, ended.id);
    assert.equal((await drive(s.f, again.jobId)).phase, "published");
    // As if its confirmation had never arrived.
    await s.f.db.prepare("UPDATE shared_recognition_reservations SET state='committing' WHERE reservation_id=?").bind(again.id).run();
    const before = await s.reservation(again.id);
    s.clock.offset += minutes(8 * 24 * 60);
    await s.f.runShared(again.id);
    assert.deepEqual(await s.reservation(again.id), before);
  } finally { await s.f.dispose(); }
});

for (const [name, answer, status, state] of [
  ["code 2004", { status: { code: 2004 } }, 200, "held"],
  ["a 503", { busy: true }, 503, "identification_unknown"],
] as const) test(`a song left at the gate with ${name} by an earlier version is freed by its next run`, { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    const stuck = await s.stored(answer, status), other = await s.song(1, "distinct");
    await s.f.runShared(other.id);
    assert.deepEqual([(await s.reservation(other.id)).state, await s.gate()], ["queued", stuck.id]);
    await s.f.runShared(stuck.id);
    assert.deepEqual([(await s.reservation(stuck.id)).state, await s.gate()], [state, null]);
    await s.f.runShared(other.id);
    assert.equal((await s.reservation(other.id)).state, "enrollment_pending");
    assert.equal(s.sent.identifies, 2);
  } finally { await s.f.dispose(); }
});

for (const [name, answer, before, after, sent, state] of [
  ["whose lookup is due", () => html(503), 40_000, 30_000, 2, "enrollment_pending"],
  ["whose answer was lost", new Error("simulated lost connection"), minutes(9), minutes(2), 2, "enrollment_pending"],
] as const) test(`a song ${name} goes on from the minute recovery alone, without its old message`, { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(answer);
    const song = await s.song();
    await s.f.runShared(song.id);
    const recovered = async () => {
      s.f.wakes.length = 0;
      await s.f.recoverShared();
      return s.f.wakes.some(w => w.kind === "reservation" && w.reservationId === song.id);
    };
    s.clock.offset += before;
    // A song without an answer still has the gate, so it may be woken early.
    if (await recovered()) await s.f.runShared(song.id);
    assert.deepEqual([s.sent.identifies, (await s.reservation(song.id)).state], [1, "identification_unknown"]);
    s.clock.offset += after;
    assert.equal(await recovered(), true);
    await s.f.runShared(song.id);
    assert.deepEqual([s.sent.identifies, (await s.reservation(song.id)).state], [sent, state]);
  } finally { await s.f.dispose(); }
});
