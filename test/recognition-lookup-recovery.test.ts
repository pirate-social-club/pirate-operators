// How repeating an identification lookup could go wrong, written before the code:
//  1. a transient answer is kept and the gate never opens for any community
//  2. the repeat is unbounded, or ignores its waiting time
//  3. the repeat becomes a new operation, authorization or quota charge
//  4. two workers send the same repeat, or one repeats while another is in flight
//  5. a lost repeat is treated as never sent
//  6. the repeat skips the owner window or current authority
//  7. a proven unsent repeat loses the earlier answer or uses up an attempt
//  8. earlier answers are discarded
//  9. a readable, definite or altered answer is repeated
// 10. the answer is judged against the catalog as it was before the repeat
// 11. with many songs waiting, the song at the gate is never woken again
// 12. a match or no-match judged against an older catalog holds the gate for good
// 13. the same answer against an unchanged catalog, or after the song began to
//     enter the catalog, is asked for again
import assert from "node:assert/strict";
import test from "node:test";
import { hashText } from "../packages/community/common.ts";
import { acceptedIntent, reservationId } from "../packages/recognition/intent.ts";
import { inspectRecognition, resolveRecognition } from "../packages/recognition/operator-recovery.ts";
import { LOOKUP_REPEAT_DELAYS_MS, lookupRepeat } from "../packages/recognition/original-identification.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import type { ProviderDeadlineTimer } from "../packages/moderation/provider-http.ts";
import { providerDeadlineTimer } from "../packages/moderation/provider-http.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, unknownMatch } from "./recognition-stall-fixture.ts";

const attempts = (call: Record<string, unknown> | undefined) =>
  (JSON.parse(String(call!.receipt_json)).attempts ?? []) as Array<{ status: number; body: string; bodySha256: string }>;

test("a provider outage in one community delays, but does not block, every community", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(new Response("busy", { status: 503 }));
    const first = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(first.id);
    // Changed: a song that only waits no longer keeps the gate from the others.
    assert.equal(await s.gate(), null);
    const charges = (await s.read("quota_charges")).filter(c => c.operation_id !== undefined);
    const operation = (await s.call(first.id))!.operation_id;
    assert.equal(s.sent.identifies, 1);
    s.clock.offset += 30_000;
    await s.f.runShared(first.id);
    assert.equal(s.sent.identifies, 1, "not before the waiting time");
    s.clock.offset += 31_000;
    await s.f.runShared(first.id);
    assert.equal(s.sent.identifies, 2);
    assert.equal((await drive(s.f, first.jobId, 0)).phase, "published");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    const call = await s.call(first.id);
    assert.equal(call!.operation_id, operation);
    assert.deepEqual(attempts(call).map(a => [a.status, a.body, a.bodySha256]), [[503, "busy", hashText("busy")]]);
    assert.deepEqual((await s.read("quota_charges")).filter(c => c.operation_id === operation),
      charges.filter(c => c.operation_id === operation), "the repeat adds no charge");
    assert.equal(s.sent.uploads, 2);
    const usage = (await first.app.f.community.db.prepare("SELECT amount,status,actual FROM spending_reservations WHERE asset='recognition_requests' AND reservation_id=?")
      .bind(operation).all()).results;
    assert.deepEqual(usage, [{ amount: "1", status: "settled", actual: "1" }]);
  } finally { await s.f.dispose(); }
});

for (const [name, answer] of [
  ["HTTP 429", () => Response.json({ status: { code: 3015 } }, { status: 429 })],
  // Changed: everything but codes 0, 1001 and 2004 used to keep the gate until an
  // operator came, unless it was 429 or 5xx.
  ...[400, 402, 404, 405, 408, 302].map(status => [`HTTP ${status}`, () => html(status)] as const),
  ...[2005, 3000, 3001, 3014, 3015, 9999].map(code => [`code ${code}`, () => Response.json({ status: { code } })] as const),
  ["HTTP 401", () => html(401)],
  ["HTTP 403", () => html(403)],
  ["code 3003", () => Response.json({ status: { code: 3003 } })],
  ["HTTP 502 with a web page", () => html(502)],
  ["a successful web page", () => html(200)],
  ["a truncated JSON body", () => new Response('{"status":{"co', { headers: { "content-type": "application/json" } })],
] as const) test(`${name} is asked again against the current catalog`, { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(answer);
    const song = await s.song();
    await s.f.runShared(song.id);
    assert.equal(await s.gate(), null, "the others go on meanwhile");
    // The catalog may move while the service waits. The repeat reads it afresh.
    await s.f.db.prepare("UPDATE shared_recognition_catalog_revision SET revision=revision+1").run();
    s.clock.offset += minutes(1);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
  } finally { await s.f.dispose(); }
});

// Changed: the lookups go on for a day instead of half an hour, and then the
// service ends the song, where it used to keep the gate until an operator came.
test("repeats follow their schedule for a day, then the song ends with every answer and the original charges", { timeout: 180_000 }, async () => {
  const s = await stallFixture({ windowSeconds: 3 * 86_400 });
  try {
    const waits = LOOKUP_REPEAT_DELAYS_MS;
    assert.deepEqual(waits.slice(0, 16).map(ms => ms / minutes(1)), [1, 2, 4, 8, ...Array<number>(11).fill(10), 60]);
    assert.ok(Math.abs(waits.reduce((sum, ms) => sum + ms, 0) - minutes(24 * 60)) <= minutes(5));
    for (let i = 0; i <= waits.length + 3; i++) s.identify.push(new Response(`busy ${i}`, { status: 500 + i }));
    const song = await s.song();
    await s.f.runShared(song.id);
    const charges = await s.read("quota_charges");
    for (const [i, wait] of waits.entries()) {
      s.clock.offset += wait - 20_000;
      await s.f.runShared(song.id);
      assert.equal(s.sent.identifies, i + 1, `repeat ${i + 1} waits ${wait / minutes(1)} minutes`);
      s.clock.offset += 20_000;
      await s.f.runShared(song.id);
      assert.equal(s.sent.identifies, i + 2);
      assert.equal(await s.gate(), null);
    }
    const call = await s.call(song.id), asked = waits.length + 1;
    // The run that saves the last answer sends nothing more; the next one ends it.
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "held");
    s.clock.offset += minutes(120);
    s.f.restart();
    for (let i = 0; i < 3; i++) await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, asked);
    assert.deepEqual(await s.call(song.id), call);
    assert.deepEqual(attempts(call).map(a => a.status), waits.map((_, i) => 500 + i));
    assert.deepEqual(attempts(call).map(a => a.bodySha256), waits.map((_, i) => hashText(`busy ${i}`)));
    assert.equal(JSON.parse(String(call!.receipt_json)).status, 500 + waits.length);
    assert.deepEqual(await s.read("quota_charges"), charges);
    assert.deepEqual(s.alerts.map(a => [a.status, a.reason, a.reservationId]), [["refused", "identification_unavailable", song.id]]);
  } finally { await s.f.dispose(); }
});

test("one repeat is sent however many workers run, and a lost one is sent again after ten minutes", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    let lose!: (error: Error) => void, arrived!: () => void;
    const inFlight = new Promise<void>(resolve => { arrived = resolve; });
    s.identify.push(html(503), () => new Promise<Response>((_, reject) => { lose = reject; arrived(); }));
    const song = await s.song();
    await s.f.runShared(song.id);
    s.clock.offset += minutes(1);
    const workers = Promise.all([s.f.runShared(song.id), s.f.runShared(song.id), s.f.runShared(song.id)]);
    await Promise.race([inFlight, workers]);
    assert.equal(s.sent.identifies, 2);
    s.clock.offset += minutes(9);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2);
    lose(new Error("simulated lost reply"));
    await workers;
    s.f.restart();
    const call = await s.call(song.id), charges = await s.read("quota_charges");
    assert.equal(call!.state, "unknown");
    assert.deepEqual(attempts(call).map(a => a.status), [503]);
    // Changed: after ten minutes without an answer the song used to end. A lookup
    // changes nothing at the provider, so it is asked again under its charge.
    s.clock.offset += minutes(2);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 3);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
    assert.deepEqual(attempts(await s.call(song.id)).map(a => a.status), [503, 0]);
    assert.deepEqual(await s.read("quota_charges"), charges);
  } finally { await s.f.dispose(); }
});

test("a repeat refused before sending keeps the earlier answer and its place in the schedule", { timeout: 60_000 }, async () => {
  let broken = false;
  const providerTimer: ProviderDeadlineTimer = {
    set(expire, ms) { if (broken) { broken = false; throw Error("simulated timer failure"); } return providerDeadlineTimer.set(expire, ms); },
    clear: handle => providerDeadlineTimer.clear(handle),
  };
  const s = await stallFixture({ providerTimer });
  try {
    s.identify.push(html(503));
    const song = await s.song();
    await s.f.runShared(song.id);
    const call = await s.call(song.id), community = song.intent.communityId, grant = s.f.grants.get(community)!;
    s.clock.offset += minutes(1);
    s.f.grants.set(community, { ...grant, expiresAt: Math.floor(s.now() / 1000) });
    await s.f.runShared(song.id);
    assert.equal(s.failures.at(-1)!.code, "owner_authorization_outside_window");
    assert.deepEqual(await s.call(song.id), call);
    s.f.grants.set(community, grant);
    broken = true;
    await s.f.runShared(song.id);
    assert.equal(broken, false);
    assert.deepEqual(await s.call(song.id), call);
    assert.equal(s.sent.identifies, 1);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
  } finally { await s.f.dispose(); }
});

for (const [name, answer, forge] of [
  // Changed: HTTP 400 is asked again.
  ["audio without a fingerprint", () => Response.json({ status: { code: 2004 } }), false],
  ["a match nobody knows", unknownMatch, false],
  ["an altered answer", () => html(503), true],
] as const) test(`${name} is never repeated`, { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(answer);
    const song = await s.song();
    await s.f.runShared(song.id);
    if (forge) await s.f.db.prepare("UPDATE shared_recognition_original_calls SET receipt_json=json_set(receipt_json,'$.body','changed')").run();
    const saved = await s.saved();
    s.clock.offset += minutes(60);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 1);
    assert.deepEqual(await s.saved(), saved);
  } finally { await s.f.dispose(); }
});

for (const [name, metadata] of [
  ["names nothing", {}], ["lists nothing", { music: [], custom_files: null }],
  ["names only video sound", { music: [{ acrid: "excluded", user_defined: { content_type: "video_audio" } }] }],
] as const) test(`a match that ${name} is no match, and the song publishes`, { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(Response.json({ status: { code: 0 }, metadata }));
    assert.equal((await drive(s.f, (await s.song()).jobId)).phase, "published");
    assert.equal(s.sent.uploads, 1);
  } finally { await s.f.dispose(); }
});

test("the song at the gate is woken even when many earlier-sorted songs wait", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    // Changed: HTTP 400 no longer keeps a song at the gate either; a match nobody knows does.
    s.identify.push(unknownMatch());
    const song = await s.song();
    await s.f.runShared(song.id);
    const store = new ReservationStore(s.f.db, s.f.profile.namespace);
    // The gate song's id is random. Only songs that sort before it are stored, so
    // there are always 21 of them, however early its own id sorts.
    for (let i = 0, ahead = 0; ahead < 21; i++) {
      const intent = acceptedIntent({ ...song.intent, submissionId: `waiting-${i}`, jobId: `publication:waiting-${i}` });
      if (reservationId(intent) >= song.id) continue;
      assert.ok((await store.accept(intent)).reservation_id < song.id);
      ahead++;
    }
    s.f.wakes.length = 0;
    await s.f.recoverShared();
    assert.ok(s.f.wakes.some(w => w.kind === "reservation" && w.reservationId === song.id));
  } finally { await s.f.dispose(); }
});

test("a repeat's answer recovered from the journal keeps the earlier answers", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(html(503));
    const song = await s.song();
    await s.f.runShared(song.id);
    s.clock.offset += minutes(1);
    const store = new ReservationStore(s.f.db, s.f.profile.namespace), before = await store.call(song.id), due = lookupRepeat(before!, s.now());
    assert.ok(due.kind === "due");
    await store.repeat(song.id, before!, due.attempts, s.now()).dispatching();
    const body = JSON.stringify({ status: { code: 1001 } });
    const answer = { status: 200, contentType: "application/json", requestId: null, body, bodySha256: hashText(body) };
    // The recovery path saves by operation only; saving it twice is harmless.
    await store.received(song.id, before!.operation_id, answer);
    await store.received(song.id, before!.operation_id, answer);
    await assert.rejects(store.received(song.id, before!.operation_id, { ...answer, status: 201 }), { code: "recognition_original_receipt_conflict" });
    const call = await s.call(song.id);
    assert.equal(call!.state, "received");
    assert.deepEqual(attempts(call).map(a => a.status), [503]);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 1);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
  } finally { await s.f.dispose(); }
});

/** The answer was saved, then the worker died before acting on it. */
async function answeredThenDied(s: Awaited<ReturnType<typeof stallFixture>>, answer: unknown) {
  const song = await s.song(), store = new ReservationStore(s.f.db, s.f.profile.namespace), start = await store.begin(song.intent, { service: 100, community: 60 });
  await store.dispatch(song.id, start.operation_id, start.request_sha256, s.now());
  const body = JSON.stringify(answer);
  await store.received(song.id, start.operation_id, { status: 200, contentType: "application/json", requestId: null, body, bodySha256: hashText(body) });
  return song;
}
const moveCatalog = (s: Awaited<ReturnType<typeof stallFixture>>) => s.f.db.prepare("UPDATE shared_recognition_catalog_revision SET revision=revision+1").run();
const recovery = (s: Awaited<ReturnType<typeof stallFixture>>) => inspectRecognition(s.f.db, s.f.profile.namespace, s.now());

for (const [name, answer] of [
  ["no match", { status: { code: 1001 } }],
  ["a match with a recording that has since left the catalog", { status: { code: 0 }, metadata: { custom_files: [{ acrid: "custom-gone" }] } }],
] as const) test(`${name}, saved before the catalog changed, is looked up again and the song publishes`, { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await answeredThenDied(s, answer);
    await moveCatalog(s);
    const charges = await s.read("quota_charges"), before = (await s.call(song.id))!;
    assert.deepEqual([(await recovery(s)).status], ["automatic"]);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 0, "not before the waiting time");
    s.clock.offset += minutes(1);
    await Promise.all([s.f.runShared(song.id), s.f.runShared(song.id)]);
    assert.equal(s.sent.identifies, 1);
    const call = (await s.call(song.id))!;
    assert.deepEqual([call.operation_id, Number(call.catalog_revision)], [before.operation_id, Number(before.catalog_revision) + 1]);
    assert.deepEqual(attempts(call).map(a => a.body), [JSON.stringify(answer)]);
    assert.deepEqual(await s.read("quota_charges"), charges);
    assert.equal((await drive(s.f, song.jobId, 0)).phase, "published");
    assert.equal(s.sent.uploads, 1);
  } finally { await s.f.dispose(); }
});

test("an answer about the current catalog, or a song already entering it, is not looked up again", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(Response.json({ status: { code: 0 }, metadata: { custom_files: [{ acrid: "custom-unknown" }] } }));
    const song = await s.song();
    await s.f.runShared(song.id);
    s.clock.offset += minutes(30);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 1);
    await moveCatalog(s);
    s.upload.push(html(502));
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
    await s.f.runRecording(String((await s.read("recordings"))[0]!.recording_id));
    const identified = s.sent.identifies;
    for (let i = 0; i < 3; i++) { await moveCatalog(s); s.clock.offset += minutes(5); await s.f.runShared(song.id); }
    assert.deepEqual([s.sent.identifies, s.sent.uploads], [identified, 1]);
  } finally { await s.f.dispose(); }
});

test("a current no-match stays automatic beside a ready recording of the same length with different audio", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ windowSeconds: 86_400 });
  try {
    const first = await s.song(0, "distinct");
    assert.equal((await drive(s.f, first.jobId)).phase, "published");
    const song = await answeredThenDied(s, { status: { code: 1001 } });
    assert.equal(song.intent.audioBytes, first.intent.audioBytes);
    assert.notEqual(song.intent.audioSha256, first.intent.audioSha256);
    const before = await s.saved(), sent = { ...s.sent };
    s.clock.offset += minutes(120);
    const seen = await recovery(s);
    assert.ok(seen.status === "automatic" && seen.reason === "identification_answered", JSON.stringify(seen));
    await assert.rejects(resolveRecognition(s.f.db, s.f.profile.namespace, seen, s.now()), { code: "recognition_recovery_not_resolvable" });
    assert.deepEqual(await s.saved(), before);
    await s.f.runShared(song.id);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
    assert.deepEqual(s.sent, sent);
  } finally { await s.f.dispose(); }
});

test("a song whose outdated answer the service can no longer repeat may be refused, and nothing was ever stored for it", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await answeredThenDied(s, { status: { code: 1001 } });
    s.clock.offset += minutes(120);
    assert.equal((await recovery(s)).status, "automatic", "an answer about the current catalog belongs to the service");
    await moveCatalog(s);
    const seen = await recovery(s);
    assert.ok(seen.status === "resolvable" && seen.reason === "identification_superseded", JSON.stringify(seen));
    await resolveRecognition(s.f.db, s.f.profile.namespace, seen, s.now());
    assert.equal(await s.gate(), null);
    assert.equal((await s.status(song)).state, "recognition_original_unresolved");
    assert.deepEqual([s.sent, await s.read("recordings")], [{ identifies: 0, uploads: 0, deletes: 0 }, []]);
  } finally { await s.f.dispose(); }
});
