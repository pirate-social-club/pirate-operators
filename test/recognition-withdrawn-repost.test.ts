import assert from "node:assert/strict";
import test from "node:test";
import { inspectRecognition, resolveRecognition } from "../packages/recognition/operator-recovery.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

const recording = async (s: StallFixture) => (await s.read("recordings"))[0]!;
const withdraw = async (s: StallFixture, publication: unknown) =>
  new RecognitionStore(s.f.db, s.f.profile.namespace, s.now).withdraw(JSON.parse(String(publication)), `0x${"1".repeat(64)}`);

// Old committed references can block every route out of a failed repost.
// Keep the earlier withdrawal, creator and charges through each resolution.
for (const mode of ["automatic", "reviewed", "release"] as const)
test(`a refused repost after withdrawal frees the next community by ${mode} recovery`, { timeout: 300_000 }, async t => {
  const s = await stallFixture({ second: true, windowSeconds: 3 * 86_400 });
  t.after(() => s.f.dispose());
  const first = await s.song();
  assert.equal((await drive(s.f, first.jobId)).phase, "published");
  const original = await s.reservation(first.id), { db, profile } = s.f;
  const id = await withdraw(s, original.publication_json);
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.f.files.size], ["deleted", 0]);
  const old = await s.read("publications"), history = await s.read("events");
  assert.equal(old[0]!.state, "withdrawn");
  s.f.restart();
  s.upload.push(html(422));
  const repost = await s.enrolled();
  assert.deepEqual([(await s.reservation(repost.id)).recording_id, (await recording(s)).state, await s.gate()], [id, "failed", repost.id]);
  const charges = await s.read("quota_charges"), other = await s.song(1, "distinct");
  assert.notEqual(other.intent.communityId, repost.intent.communityId);
  assert.equal(other.intent.namespace, repost.intent.namespace);
  await s.f.runShared(other.id);
  assert.equal(await s.call(other.id), undefined);
  s.f.restart();
  if (mode === "automatic") await s.f.runShared(repost.id);
  else {
    s.clock.offset += minutes(11);
    const seen = await inspectRecognition(db, profile.namespace, s.now());
    assert.ok(seen.status !== "clear" && seen.reservationId === repost.id);
    const evidenceSha256 = mode === "release" ? seen.releaseSha256 : seen.evidenceSha256;
    assert.ok(evidenceSha256);
    const result = await resolveRecognition(db, profile.namespace, { reservationId: repost.id, evidenceSha256 }, s.now());
    assert.equal(result.alreadyResolved, false);
  }
  assert.deepEqual([await s.gate(), (await s.reservation(repost.id)).state], [null, "held"]);
  await s.f.runRecording(id);
  s.f.restart();
  const status = await s.status(repost);
  assert.deepEqual([status.state, status.recordingId, status.recordingState], ["recognition_original_unresolved", null, null]);
  assert.deepEqual([(await recording(s)).state, s.sent.deletes, s.alerts.filter(a => a.status === "file_left")], ["deleted", 1, []]);
  assert.deepEqual(await s.read("quota_charges"), charges);
  assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
  assert.deepEqual(await s.reservation(first.id), original);
  assert.deepEqual((await s.read("publications"))[0], old[0]);
  assert.deepEqual((await s.read("events")).slice(0, history.length), history);
  assert.equal((await recording(s)).creator_key, first.intent.creatorKey);
});

test("a provisional source survives withdrawal and keeps the file after promotion", { timeout: 180_000 }, async t => {
  const s = await stallFixture();
  t.after(() => s.f.dispose());
  const first = await s.song();
  assert.equal((await drive(s.f, first.jobId)).phase, "published");
  const next = await s.song(0, "alternate");
  s.hear(String((await recording(s)).provider_match_id));
  await s.f.runShared(next.id);
  const id = await withdraw(s, (await s.reservation(first.id)).publication_json);
  const pending = await s.reservation(next.id);
  assert.equal(pending.recording_id, id);
  assert.ok(["enrollment_pending", "ready"].includes(String(pending.state)));
  s.f.restart();
  await s.f.runRecording(id);
  assert.deepEqual([(await recording(s)).state, s.sent.deletes], ["ready", 0]);
  assert.equal((await drive(s.f, next.jobId)).phase, "published");
  await s.f.runRecording(id);
  assert.deepEqual((await s.read("publications")).map(row => row.state), ["withdrawn", "active"]);
  assert.deepEqual([s.f.files.size, s.sent.deletes, s.sent.uploads], [1, 0, 1]);
});
