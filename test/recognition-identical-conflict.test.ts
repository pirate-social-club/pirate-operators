import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { inspectRecognition } from "../packages/recognition/operator-recovery.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { drive, rows } from "./recognition-reservation-helpers.ts";
import { minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

const recording = async (s: StallFixture) => (await s.read("recordings"))[0]!;
const withdraw = async (s: StallFixture, publication: unknown) =>
  new RecognitionStore(s.f.db, s.f.profile.namespace, s.now).withdraw(JSON.parse(String(publication)), `0x${"1".repeat(64)}`);

test("code 1001 on identical audio already published by another creator refuses this submission, survives restart/withdrawal, and lets a second community publish", { timeout: 240_000 }, async t => {
  let armed = false, fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({
    second: true,
    windowSeconds: 86_400,
    serviceDatabase(db) {
      fault ??= journalFault(db, sql => armed && sql.includes("UPDATE shared_recognition_original_calls SET state='received'"));
      return fault.database;
    },
  });
  t.after(() => s.f.dispose());

  const first = await s.song(0, "master");
  assert.equal((await drive(s.f, first.jobId, 0)).phase, "published");
  const original = await s.reservation(first.id);
  const before = await s.saved();
  assert.equal((await recording(s)).state, "ready");

  const duplicate = await s.song(1, "master");
  assert.notEqual(duplicate.intent.creatorKey, first.intent.creatorKey);
  assert.equal(duplicate.intent.audioSha256, first.intent.audioSha256);
  assert.equal(duplicate.intent.audioBytes, first.intent.audioBytes);

  // Stop after the provider's conclusive 1001 is saved, before disposition.
  armed = true;
  s.identify.push(Response.json({ status: { code: 1001 } }));
  await s.f.runShared(duplicate.id);
  assert.ok(fault?.fired());
  const store = new ReservationStore(s.f.db, s.f.profile.namespace);
  const call = await store.call(duplicate.id);
  assert.ok(call?.receipt_json);
  assert.equal(JSON.parse(JSON.parse(call.receipt_json).body).status.code, 1001);
  assert.equal(await s.gate(), duplicate.id);
  const saved = await s.saved(), sent = { ...s.sent };
  assert.equal(saved.quota_charges!.length, before.quota_charges!.length + 2);

  // Restart and run concurrently (repeated delivery) to prove idempotent refusal.
  s.f.restart();
  await Promise.all([s.f.runShared(duplicate.id), s.f.runShared(duplicate.id)]);
  assert.deepEqual([(await s.reservation(duplicate.id)).state, await s.gate()], ["held", null]);
  assert.equal((await s.reservation(duplicate.id)).recording_id, null);

  // Delivery to the duplicate's community fails cleanly and settles its single lookup.
  await duplicate.app.deliver(duplicate.jobId);
  const dupDb = duplicate.app.f.community.db;
  assert.equal((await loadJob(dupDb, duplicate.jobId)).phase, "failed");
  const dupOp = hashJson({ purpose: "original-identification/1", reservationId: duplicate.id });
  assert.deepEqual(
    (await rows(dupDb, "spending_reservations"))
      .filter(r => r.asset === "recognition_requests" && r.reservation_id === dupOp)
      .map(r => [r.amount, r.status, r.actual]),
    [["1", "settled", "1"]],
  );
  const status = await s.status(duplicate);
  assert.deepEqual([status.state, status.recordingId, status.recordingState], ["recognition_original_unresolved", null, null]);
  assert.deepEqual(s.sent, sent);
  const after = await s.saved();
  for (const key of ["recordings", "publications", "events", "catalog_revision", "quota_charges", "original_calls"])
    assert.deepEqual(after[key], saved[key]);

  // A second community's distinct song takes the gate; re-running duplicate must not release it.
  const next = await s.song(0, "distinct");
  assert.notEqual(next.intent.communityId, duplicate.intent.communityId);
  await s.f.runShared(next.id);
  assert.equal(await s.gate(), next.id);
  await s.f.runShared(duplicate.id);
  assert.equal(await s.gate(), next.id);
  assert.equal((await drive(s.f, next.jobId, 0)).phase, "published");
  assert.deepEqual(await s.reservation(first.id), original);
  assert.equal((await recording(s)).creator_key, first.intent.creatorKey);

  // Replay still verifies after the source publication is later withdrawn and deleted.
  await s.f.runRecording(await withdraw(s, original.publication_json));
  assert.equal((await recording(s)).state, "deleted");
  s.f.restart();
  assert.equal((await s.status(duplicate)).state, "recognition_original_unresolved");

  // Altering the saved answer invalidates replay.
  await s.f.db.prepare("UPDATE shared_recognition_original_calls SET receipt_json=? WHERE reservation_id=?")
    .bind(JSON.stringify({ ...JSON.parse(call.receipt_json), requestId: "tampered" }), duplicate.id).run();
  await assert.rejects(s.status(duplicate));
});

test("code 1001 on identical audio held by another creator's provisional ready reservation refuses and survives promotion", { timeout: 240_000 }, async t => {
  const s = await stallFixture({ second: true, windowSeconds: 86_400 });
  t.after(() => s.f.dispose());

  // Enroll Creator A's recording to ready, but do not commit/publish yet (provisional ownership).
  const first = await s.enrolled();
  await s.f.runRecording(String((await recording(s)).recording_id));
  assert.equal((await recording(s)).state, "ready");
  await s.f.runShared(first.id);
  assert.deepEqual([(await s.reservation(first.id)).state, await s.gate()], ["ready", null]);
  assert.equal((await s.read("publications")).length, 0);

  const duplicate = await s.song(1, "master");
  assert.notEqual(duplicate.intent.creatorKey, first.intent.creatorKey);
  s.identify.push(Response.json({ status: { code: 1001 } }));
  await s.f.runShared(duplicate.id);
  assert.deepEqual([(await s.reservation(duplicate.id)).state, await s.gate()], ["held", null]);
  assert.equal((await s.status(duplicate)).state, "recognition_original_unresolved");
  assert.equal((await recording(s)).state, "ready");
  assert.equal((await recording(s)).creator_key, first.intent.creatorKey);

  // Original creator can still promote/publish their provisional reservation,
  // and duplicate's refusal remains verifiable after promotion.
  assert.equal((await drive(s.f, first.jobId, 0)).phase, "published");
  assert.equal((await s.status(duplicate)).state, "recognition_original_unresolved");
  const other = await s.song(0, "distinct");
  assert.equal((await drive(s.f, other.jobId, 0)).phase, "published");
});

for (const mode of ["withdraw_before_write", "cancel", "altered_receipt", "altered_body_hash", "stale_revision", "wrong_namespace", "mismatched_bytes"] as const)
test(`code 1001 live-recording collision stays fenced on ${mode}`, { timeout: 240_000 }, async t => {
  let armed = false, fault: ReturnType<typeof journalFault> | undefined;
  const s = await stallFixture({
    second: true,
    windowSeconds: 86_400,
    serviceDatabase(db) {
      fault ??= journalFault(db, sql => armed && sql.includes("UPDATE shared_recognition_original_calls SET state='received'"));
      return fault.database;
    },
  });
  t.after(() => s.f.dispose());

  const first = await s.song(0, "master");
  assert.equal((await drive(s.f, first.jobId, 0)).phase, "published");
  const original = await s.reservation(first.id);

  const duplicate = await s.song(1, "master");
  armed = true;
  s.identify.push(Response.json({ status: { code: 1001 } }));
  await s.f.runShared(duplicate.id);
  assert.ok(fault?.fired());
  const store = new ReservationStore(s.f.db, s.f.profile.namespace);
  const call = (await store.call(duplicate.id))!;
  assert.equal(await s.gate(), duplicate.id);
  s.f.restart();

  if (mode === "withdraw_before_write") {
    await withdraw(s, original.publication_json);
    assert.equal((await recording(s)).state, "ready");
    const before = await s.saved();
    await assert.rejects(store.disposition(duplicate.intent, call, null));
    assert.deepEqual(await s.saved(), before);
    s.clock.offset += minutes(11);
    const seen = await inspectRecognition(s.f.db, s.f.profile.namespace, s.now());
    assert.ok(seen.status !== "clear");
    assert.deepEqual([seen.status, seen.reason], ["blocked", "match_unresolved"]);
    return;
  }
  if (mode === "cancel") {
    await store.cancel(duplicate.intent, `0x${"2".repeat(64)}`);
    const before = await s.saved();
    await assert.rejects(store.disposition(duplicate.intent, call, null));
    assert.deepEqual(await s.saved(), before);
    assert.equal((await s.status(duplicate)).state, "cancelled");
    return;
  }
  if (mode === "altered_receipt") {
    await s.f.db.prepare("UPDATE shared_recognition_original_calls SET receipt_json=? WHERE reservation_id=?")
      .bind(JSON.stringify({ ...JSON.parse(call.receipt_json!), requestId: "changed" }), duplicate.id).run();
  } else if (mode === "altered_body_hash") {
    await s.f.db.prepare("UPDATE shared_recognition_original_calls SET receipt_json=? WHERE reservation_id=?")
      .bind(JSON.stringify({ ...JSON.parse(call.receipt_json!), bodySha256: hashJson("altered") }), duplicate.id).run();
  } else if (mode === "stale_revision") {
    await s.f.db.prepare("UPDATE shared_recognition_catalog_revision SET revision=revision+1 WHERE namespace=?")
      .bind(s.f.profile.namespace).run();
  } else if (mode === "mismatched_bytes") {
    await s.f.db.prepare("UPDATE shared_recognition_recordings SET audio_bytes=audio_bytes+1 WHERE recording_id=?")
      .bind((await recording(s)).recording_id).run();
    s.clock.offset += minutes(11);
    const seen = await inspectRecognition(s.f.db, s.f.profile.namespace, s.now());
    assert.ok(seen.status === "blocked" && seen.reason === "evidence_invalid", JSON.stringify(seen));
  }
  const before = await s.saved();
  const targetStore = mode === "wrong_namespace" ? new ReservationStore(s.f.db, `0x${"9".repeat(64)}`) : store;
  const freshCall = mode === "altered_body_hash" ? (await store.call(duplicate.id))! : call;
  await assert.rejects(targetStore.disposition(duplicate.intent, freshCall, null));
  assert.deepEqual(await s.saved(), before);
});

test("same-creator code 1001 keeps the hold as blocked match_unresolved, while same-creator match still reuses the recording", { timeout: 240_000 }, async t => {
  const s = await stallFixture({ windowSeconds: 86_400 });
  t.after(() => s.f.dispose());

  const first = await s.song(0, "master");
  assert.equal((await drive(s.f, first.jobId, 0)).phase, "published");
  const rec = await recording(s);
  assert.equal(rec.state, "ready");

  // Same-creator reuse via provider match still succeeds.
  const reuse = await s.song(0, "alternate");
  s.hear(String(rec.provider_match_id));
  assert.equal((await drive(s.f, reuse.jobId, 0)).phase, "published");
  assert.equal((await s.reservation(reuse.id)).recording_id, rec.recording_id);
  assert.equal(s.sent.uploads, 1);

  // Same-creator false no-match (1001) on identical bytes must NOT auto-refuse
  // and must not be labeled automatic forever.
  const drift = await s.song(0, "master");
  assert.equal(drift.intent.creatorKey, first.intent.creatorKey);
  s.identify.push(Response.json({ status: { code: 1001 } }));
  await s.f.runShared(drift.id);
  assert.equal(await s.gate(), drift.id);
  assert.equal((await s.reservation(drift.id)).state, "identification_unknown");
  s.clock.offset += minutes(11);
  const seen = await inspectRecognition(s.f.db, s.f.profile.namespace, s.now());
  assert.ok(seen.status !== "clear");
  assert.deepEqual([seen.status, seen.reason], ["blocked", "match_unresolved"]);
  assert.ok(seen.releaseSha256);
});
