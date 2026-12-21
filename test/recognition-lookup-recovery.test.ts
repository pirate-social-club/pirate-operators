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
import assert from "node:assert/strict";
import test from "node:test";
import { hashText } from "../packages/community/common.ts";
import { acceptedIntent } from "../packages/recognition/intent.ts";
import { lookupRepeat } from "../packages/recognition/original-identification.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import type { ProviderDeadlineTimer } from "../packages/moderation/provider-http.ts";
import { providerDeadlineTimer } from "../packages/moderation/provider-http.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { assertHeld, html, minutes, stallFixture } from "./recognition-stall-fixture.ts";

const attempts = (call: Record<string, unknown> | undefined) =>
  (JSON.parse(String(call!.receipt_json)).attempts ?? []) as Array<{ status: number; body: string; bodySha256: string }>;

test("a provider outage in one community delays, but does not block, every community", { timeout: 120_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    s.identify.push(new Response("busy", { status: 503 }));
    const first = await s.song(0), other = await s.song(1, "distinct");
    await s.f.runShared(first.id);
    await s.f.runShared(other.id);
    assertHeld(await s.gate(), first.id);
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
  ["HTTP 502 with a web page", () => html(502)],
  ["a successful web page", () => html(200)],
  ["a truncated JSON body", () => new Response('{"status":{"co', { headers: { "content-type": "application/json" } })],
] as const) test(`${name} is asked again against the current catalog`, { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(answer);
    const song = await s.song();
    await s.f.runShared(song.id);
    // The catalog may move while the service waits. The repeat reads it afresh.
    await s.f.db.prepare("UPDATE shared_recognition_catalog_revision SET revision=revision+1").run();
    s.clock.offset += minutes(1);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2);
    assert.equal((await s.reservation(song.id)).state, "enrollment_pending");
  } finally { await s.f.dispose(); }
});

test("repeats stop after five and keep the gate, every answer and the original charges", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    for (let i = 0; i < 20; i++) s.identify.push(new Response(`busy ${i}`, { status: 500 + i }));
    const song = await s.song();
    await s.f.runShared(song.id);
    const charges = await s.read("quota_charges");
    for (const [i, wait] of [1, 2, 4, 8, 16].entries()) {
      s.clock.offset += minutes(wait) - 20_000;
      await s.f.runShared(song.id);
      assert.equal(s.sent.identifies, i + 1, `repeat ${i + 1} waits ${wait} minutes`);
      s.clock.offset += 20_000;
      await s.f.runShared(song.id);
      assert.equal(s.sent.identifies, i + 2);
    }
    const call = await s.call(song.id);
    s.clock.offset += minutes(120);
    s.f.restart();
    for (let i = 0; i < 3; i++) await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 6);
    assert.deepEqual(await s.call(song.id), call);
    assert.deepEqual(attempts(call).map(a => a.status), [500, 501, 502, 503, 504]);
    assert.equal(JSON.parse(String(call!.receipt_json)).status, 505);
    assert.deepEqual(await s.read("quota_charges"), charges);
    assertHeld(await s.gate(), song.id);
    assert.equal(s.failures.at(-1)!.code, "recognition_original_unavailable", "the exhausted lookup stays visible to operators");
  } finally { await s.f.dispose(); }
});

test("one repeat is sent however many workers run, and a lost one is never sent again", { timeout: 60_000 }, async () => {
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
    s.clock.offset += minutes(60);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2);
    lose(new Error("simulated lost reply"));
    await workers;
    s.f.restart();
    s.clock.offset += minutes(60);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2);
    const call = await s.call(song.id);
    assert.equal(call!.state, "unknown");
    assert.deepEqual(attempts(call).map(a => a.status), [503]);
    assertHeld(await s.gate(), song.id);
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
  ["a definite refusal", () => html(403), false],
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

test("the song at the gate is woken even when many earlier-sorted songs wait", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(html(503));
    const song = await s.song();
    await s.f.runShared(song.id);
    const store = new ReservationStore(s.f.db, s.f.profile.namespace);
    for (let i = 0, ahead = 0; ahead < 21; i++) {
      const waiting = await store.accept(acceptedIntent({ ...song.intent, submissionId: `waiting-${i}`, jobId: `publication:waiting-${i}` }));
      if (waiting.reservation_id < song.id) ahead++;
      assert.ok(i < 5000);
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
