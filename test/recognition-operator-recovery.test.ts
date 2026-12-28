// How an operator resolution could go wrong:
//  1. a readable non-answer (2004) or a lost lookup blocks every community for good
//  2. the refused song stays pending in its community, or its creator is locked out
//  3. an uncertain upload, or altered evidence, is treated as harmless
//  4. a worker or second operator moves between the review and the write
//  5. a late reply changes a song that was already refused
//  6. resolution contacts the provider or loses an answer, a charge or an event
//  7. nothing records which role refused the song, when, why and on what evidence
//  8. a late reply is reported as a failure and retried after the song was refused
//  9. the same late reply fails on an installation still without the history table
// 10. a song that the service keeps at the gate can be ended by nobody
import assert from "node:assert/strict";
import test from "node:test";
import { hashText } from "../packages/community/common.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { inspectRecognition, resolveRecognition } from "../packages/recognition/operator-recovery.ts";
import { lookupRepeat } from "../packages/recognition/original-identification.ts";
import { ReservationStore, type OriginalCall } from "../packages/recognition/reservation-store.ts";
import { database } from "../harness/managed-install-cloud.ts";
import { recognitionRecovery } from "../harness/recognition-recovery-cli.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, unknownMatch, type StallFixture } from "./recognition-stall-fixture.ts";

const UNKNOWN = { status: { code: 0 }, metadata: { custom_files: [{ acrid: "missing" }] } };
const wrong = `0x${"1".repeat(64)}`;
/** The operator command over the remote D1 adapter, backed by the local database. */
async function operator(s: StallFixture) {
  const db = database(async wire => {
    const entries = "batch" in wire ? wire.batch : [wire];
    const results = await s.f.db.batch(entries.map(x => s.f.db.prepare(x.sql).bind(...x.params)));
    return results.map(r => ({ ...r, meta: { ...r.meta, served_by_primary: true } }));
  });
  const row = (await s.read("installation"))[0]!;
  const journal = { epoch: String(row.journal_epoch), restoreAnchorSha256: String(row.restore_anchor_sha256) } as Parameters<typeof recognitionRecovery>[2]["journal"];
  const run = (action: string, reviewed: { reservation?: string; evidence?: string } = {}, profile: { namespace: string; sha256: string } = s.f.profile) =>
    recognitionRecovery(action, db, { profile, journal }, reviewed, s.now()) as Promise<Record<string, unknown>>;
  return { run, inspect: () => run("recognition-inspect") };
}
const inspect = async (s: StallFixture) => await inspectRecognition(s.f.db, s.f.profile.namespace, s.now()) as Record<string, string>;
const resolve = (s: StallFixture, seen: Record<string, unknown>, db = s.f.db) =>
  resolveRecognition(db, s.f.profile.namespace, { reservationId: String(seen.reservationId), evidenceSha256: String(seen.evidenceSha256) }, s.now());
const unchangedAfter = async (s: StallFixture, work: () => Promise<unknown>, code: string) => {
  const before = await s.saved();
  await assert.rejects(work, { code });
  assert.deepEqual(await s.saved(), before);
};

test("a reviewed code 2004 is refused, reopens the service for every community and leaves its creator free to submit again", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true });
  try {
    // Changed: the service now ends such a song by itself, so this one is a row
    // that an earlier version left at the gate, before any new run has seen it.
    const song = await s.stored({ status: { code: 2004 } }), other = await s.song(1, "distinct"), op = await operator(s);
    s.clock.offset += minutes(2);
    await s.f.runShared(other.id);
    assert.equal(s.sent.identifies, 1);
    assert.equal(await s.gate(), song.id);
    const seen = await op.inspect(), before = await s.saved(), sent = { ...s.sent };
    assert.deepEqual([seen.status, seen.reason, seen.reservationId, seen.answerStatus], ["resolvable", "identification_inconclusive", song.id, 200]);
    const reviewed = { reservation: song.id, evidence: String(seen.evidenceSha256) };
    await unchangedAfter(s, () => op.run("recognition-resolve", { ...reviewed, evidence: wrong }), "recognition_recovery_evidence_changed");
    await unchangedAfter(s, () => op.run("recognition-resolve", { ...reviewed, reservation: other.id }), "recognition_recovery_evidence_changed");
    await unchangedAfter(s, () => op.run("recognition-resolve", reviewed, { ...s.f.profile, sha256: wrong }), "recognition_recovery_installation_changed");
    const first = await op.run("recognition-resolve", reviewed);
    s.clock.offset += minutes(1);
    const repeated = await op.run("recognition-resolve", reviewed);
    assert.deepEqual([first.alreadyResolved, repeated.alreadyResolved, repeated.recordedAt], [false, true, first.recordedAt]);
    assert.deepEqual((await s.read("gate_events")).map(e => [e.kind, e.holder, e.reason, e.actor_role, e.evidence_sha256, e.created_at]),
      [["resolved", song.id, "identification_inconclusive", "operator", reviewed.evidence, first.recordedAt]]);
    assert.deepEqual(s.sent, sent, "resolution sends nothing to the provider");
    const after = await s.saved();
    for (const table of ["original_calls", "quota_charges", "recordings", "events", "publications"]) assert.deepEqual(after[table], before[table], table);
    assert.equal((await inspect(s)).status, "clear");
    const status = await s.status(song);
    assert.deepEqual([status.state, status.recordingId, status.postingSha256], ["recognition_original_unresolved", null, null]);
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    const job = await drive(s.f, song.jobId, 0, 5);
    assert.equal(job.phase, "failed");
    const view = await (await song.app.call("/api/jobs/" + encodeURIComponent(song.jobId), { headers: { cookie: song.session.cookie } })).json() as Record<string, unknown>;
    assert.deepEqual([view.phase, view.errorCode, view.resumable, view.catalog], ["failed", "recognition_original_unresolved", false, undefined]);
    const again = await s.song(0);
    assert.notEqual(again.id, song.id);
    assert.equal((await drive(s.f, again.jobId, 0)).phase, "published");
    assert.equal((await s.reservation(song.id)).state, "held");
  } finally { await s.f.dispose(); }
});

test("a lost lookup can be refused only after nothing is in flight, and a late reply cannot change it", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    let reply!: (response: Response) => void, arrived!: () => void;
    const inFlight = new Promise<void>(done => { arrived = done; });
    s.identify.push(() => new Promise<Response>(done => { reply = done; arrived(); }));
    const song = await s.song(), worker = s.f.runShared(song.id);
    await Promise.race([inFlight, worker]);
    const early = await inspect(s);
    assert.deepEqual([early.status, early.reason], ["automatic", "identification_in_flight"]);
    await unchangedAfter(s, () => resolve(s, early), "recognition_recovery_not_resolvable");
    s.clock.offset += minutes(10);
    const seen = await inspect(s);
    assert.deepEqual([seen.status, seen.reason], ["resolvable", "identification_unanswered"]);
    await resolve(s, seen);
    const refused = await s.saved(), failures = s.failures.length;
    reply(Response.json({ status: { code: 1001 } }));
    await worker;
    await s.f.runShared(song.id);
    assert.deepEqual(await s.saved(), refused);
    assert.equal(s.failures.length, failures, "a late reply is not a failure to retry");
    // The same reply can reach the journal again. It is noted once, by hash.
    const body = JSON.stringify({ status: { code: 1001 } }), store = new ReservationStore(s.f.db, s.f.profile.namespace), call = (await s.call(song.id))!;
    for (let i = 0; i < 2; i++) await store.received(song.id, String(call.operation_id),
      { status: 200, contentType: "application/json", requestId: null, body, bodySha256: hashText(body) });
    assert.deepEqual(await s.saved(), refused);
    assert.deepEqual((await s.read("gate_events")).map(e => [e.kind, e.actor_role, e.reason]),
      [["resolved", "operator", "identification_unanswered"], ["late_answer", "service", "identification"]]);
    assert.equal(await s.gate(), null);
    assert.equal(s.sent.uploads, 0);
  } finally { await s.f.dispose(); }
});

test("a late reply after a refusal is harmless on an installation still without the history table", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    let reply!: (response: Response) => void, arrived!: () => void;
    const inFlight = new Promise<void>(done => { arrived = done; });
    s.identify.push(() => new Promise<Response>(done => { reply = done; arrived(); }));
    const song = await s.song(), worker = s.f.runShared(song.id);
    await Promise.race([inFlight, worker]);
    s.clock.offset += minutes(10);
    await resolve(s, await inspect(s));
    const refused = await s.saved(), failures = s.failures.length;
    await s.f.db.prepare("DROP TABLE shared_recognition_gate_events").run();
    reply(Response.json({ status: { code: 1001 } }));
    await worker;
    assert.equal(s.failures.length, failures, "a late reply is not a failure to retry");
    assert.deepEqual(await s.saved(), refused);
    assert.equal(await s.gate(), null);
    // The missing table excuses only the note. A reply that matches no refusal
    // is still a conflict.
    const body = JSON.stringify({ status: { code: 1001 } }), store = new ReservationStore(s.f.db, s.f.profile.namespace);
    await assert.rejects(store.received(song.id, "another-operation",
      { status: 200, contentType: "application/json", requestId: null, body, bodySha256: hashText(body) }), { code: "recognition_original_receipt_conflict" });
  } finally { await s.f.dispose(); }
});

test("a worker or another operator that moves first wins", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    // Changed: a 503 no longer keeps the gate, so this row is one that an earlier
    // version left there. Giving back an unsent repeat frees the gate as well.
    const song = await s.stored({ busy: true }, 503);
    assert.equal((await inspect(s)).reason, "identification_repeating");
    s.clock.offset += minutes(60);
    const seen = await inspect(s);
    assert.equal(seen.reason, "identification_unavailable");
    // A worker journals its repeat after the resolution has read, before it writes.
    const store = new ReservationStore(s.f.db, s.f.profile.namespace), call = await s.call(song.id) as unknown as OriginalCall, due = lookupRepeat(call, s.now());
    assert.ok(due.kind === "due");
    const repeat = store.repeat(song.id, call, due.attempts, s.now());
    const raced = new Proxy(s.f.db, { get(target, key) {
      if (key === "batch") return async (list: D1PreparedStatement[]) => { await repeat.dispatching(); return target.batch(list); };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await assert.rejects(resolve(s, seen, raced), { code: "recognition_recovery_evidence_changed" });
    assert.equal(await s.gate(), song.id);
    assert.equal((await s.reservation(song.id)).state, "identification_unknown");
    await repeat.release();
    assert.equal(await s.gate(), null);
    await s.f.db.prepare("UPDATE shared_recognition_original_gate SET reservation_id=?").bind(song.id).run();
    assert.deepEqual(await s.call(song.id), call);
    const results = await Promise.all([resolve(s, seen), resolve(s, seen)]);
    assert.equal(results[0]!.dispositionSha256, results[1]!.dispositionSha256);
    assert.equal(await s.gate(), null);
  } finally { await s.f.dispose(); }
});

test("an upload the provider definitely refused is resolved without deleting anything, and the same audio can be enrolled later", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(html(422));
    // Changed: the service now ends such a song by itself at its next look, so
    // the operator is asked before that.
    const song = await s.enrolled();
    const recording = (await s.read("recordings"))[0]!, events = await s.read("events"), op = await operator(s);
    assert.equal(recording.state, "failed");
    const seen = await op.inspect();
    assert.deepEqual([seen.status, seen.reason], ["resolvable", "upload_rejected"]);
    const reviewed = { reservation: song.id, evidence: String(seen.evidenceSha256) };
    assert.equal((await op.run("recognition-resolve", reviewed)).alreadyResolved, false);
    assert.equal((await op.run("recognition-resolve", reviewed)).alreadyResolved, true);
    const after = await s.read("events");
    assert.deepEqual(after.slice(0, events.length), events);
    assert.deepEqual(after.slice(events.length).map(e => e.kind), ["recovery:upload_rejected", "deleted"]);
    assert.equal((await s.read("recordings"))[0]!.state, "deleted");
    assert.equal((await s.status(song)).state, "recognition_original_unresolved");
    const job = await drive(s.f, song.jobId, 0, 5);
    assert.equal(job.phase, "failed");
    assert.equal((await drive(s.f, (await s.song()).jobId)).phase, "published");
    assert.deepEqual([s.sent.uploads, s.sent.deletes], [2, 0]);
    assert.equal((await loadJob(song.app.f.community.db, song.jobId)).phase, "failed");
  } finally { await s.f.dispose(); }
});

for (const [name, answer, alter] of [
  ["an upload with no answer", () => new Error("simulated lost upload"), null],
  ["an upload answered with a server error", () => html(502), null],
  ["an upload answered with a conflict", () => html(409), null],
  ["a refused upload whose saved answer was altered", () => html(422),
    "UPDATE shared_recognition_events SET evidence_json=json_set(evidence_json,'$.receipt.body','changed') WHERE kind='receipt:upload'"],
  ["a refused upload with an earlier unanswered one", () => html(422),
    `UPDATE shared_recognition_events SET kind='upload_unknown',evidence_json='{"attempt":0}' WHERE kind='receipt:lookup'`],
] as const) test(`${name} stays closed`, { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.upload.push(answer());
    // Changed: an unaltered refusal ends at the service's next look.
    const song = alter ? await s.enrolled() : await s.song();
    if (!alter) await drive(s.f, song.jobId, 0, 3);
    if (alter) await s.f.db.prepare(alter).run();
    s.clock.offset += minutes(120);
    const seen = await inspect(s);
    assert.deepEqual([seen.status, seen.reason, seen.reservationId], ["blocked", "catalog_effect_uncertain", song.id]);
    await unchangedAfter(s, () => resolve(s, seen), "recognition_recovery_not_resolvable");
    assert.equal(s.sent.uploads, 1);
    if (!alter) return;
    // The operator cannot decide it. The service ends it, an hour after the failure.
    await s.f.runShared(song.id);
    assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], ["held", null]);
    assert.ok((await s.read("gate_events")).some(e => e.kind === "resolved" && e.reason === "catalog_unclear" && e.holder === song.id));
  } finally { await s.f.dispose(); }
});

for (const [name, status, answer, alter, reason] of [
  ["an ambiguous match", 200, { status: { code: 0 }, metadata: { music: [{}] } }, null, "match_unresolved"],
  // Changed: HTTP 400 no longer keeps a song at the gate either; a match nobody knows does.
  ["an altered answer", 200, UNKNOWN, "UPDATE shared_recognition_original_calls SET receipt_json=json_set(receipt_json,'$.body','changed')", "evidence_invalid"],
  ["an answer from another request", 200, UNKNOWN, `UPDATE shared_recognition_original_calls SET request_sha256='${wrong}'`, "evidence_invalid"],
] as const) test(`${name} stays closed`, { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    s.identify.push(Response.json(answer, { status }));
    const song = await s.song();
    await s.f.runShared(song.id);
    if (alter) await s.f.db.prepare(alter).run();
    s.clock.offset += minutes(120);
    const seen = await inspect(s);
    assert.deepEqual([seen.status, seen.reason], ["blocked", reason]);
    await unchangedAfter(s, () => resolve(s, seen), "recognition_recovery_not_resolvable");
  } finally { await s.f.dispose(); }
});

const elsewhere = `UPDATE shared_recognition_original_calls SET request_sha256='${wrong}'`;
for (const [name, upload, answer, alter] of [
  ["whose upload always gets a server error", true, null, null],
  ["whose upload always gets a server error and whose lookup was altered", true, null, elsewhere],
  ["with a match nobody can read", false, { status: { code: 0 }, metadata: { music: [{}] } }, null],
  ["whose saved answer was altered", false, { status: { code: 1001 } }, "UPDATE shared_recognition_original_calls SET receipt_json=json_set(receipt_json,'$.body','changed')"],
  ["whose saved lookup belongs to another request", false, { status: { code: 1001 } }, elsewhere],
] as const) test(`an operator can release a song ${name}, and nothing of it becomes public`, { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: 86_400 });
  try {
    if (upload) for (let n = 0; n < 50; n++) s.upload.push(html(502));
    else s.identify.push(() => { if (alter) s.f.communities.delete(community); return Response.json(answer); });
    const song = await s.song(), community = song.intent.communityId, ports = s.f.communities.get(community)!, op = await operator(s);
    await s.f.runShared(song.id).catch(() => {});
    if (alter) await s.f.db.prepare(alter).run();
    s.f.communities.set(community, ports);
    const look = async () => { await s.f.recoverShared(); for (let n = 0; n < 6 && s.f.wakes.length; n++) await s.f.deliverShared(); };
    if (upload) await look();
    assert.equal((await op.inspect()).releaseSha256, undefined, "not in its first ten minutes");
    s.clock.offset += minutes(11);
    const seen = await op.inspect(), reviewed = { reservation: song.id, evidence: String(seen.releaseSha256) };
    assert.notEqual(seen.status, "resolvable");
    await unchangedAfter(s, () => op.run("recognition-resolve", { ...reviewed, evidence: String(seen.evidenceSha256) }), "recognition_recovery_not_resolvable");
    // The service goes on in the meantime, and the reviewed value still holds.
    if (upload) for (let n = 0; n < 3; n++) { s.clock.offset += minutes(11); await look(); }
    assert.equal(await s.gate(), song.id);
    const sent = { ...s.sent };
    assert.equal((await op.run("recognition-resolve", reviewed)).alreadyResolved, false);
    assert.equal((await op.run("recognition-resolve", reviewed)).alreadyResolved, true);
    assert.deepEqual(s.sent, sent, "it sends nothing to the provider");
    assert.deepEqual([(await s.reservation(song.id)).state, await s.gate()], ["held", null]);
    assert.deepEqual((await s.read("gate_events")).filter(e => e.kind === "resolved").map(e => [e.actor_role, e.reason]), [["operator", "operator_released"]]);
    assert.equal((await s.status(song)).state, "recognition_original_unresolved");
    s.upload.length = 0;
    const other = await s.song(1, "distinct");
    if (upload) {
      // Changed: each of its uploads may have left a file. The next song waits
      // for the removal, at most ten minutes, and nothing is sent meanwhile.
      await look();
      assert.equal((await s.read("recordings"))[0]!.state, "deleting");
      assert.equal((await s.reservation(other.id)).state, "queued");
      assert.deepEqual(s.sent, sent);
      s.clock.offset += minutes(11);
    }
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    assert.equal((await drive(s.f, song.jobId, 0, 5)).phase, "failed");
    assert.equal((await s.read("publications")).length, 1, "only the other song is public");
    assert.equal(s.alerts.some(a => a.status === "file_left"), upload, "a file that may be there is noted");
    assert.equal((await drive(s.f, (await s.song()).jobId, 0)).phase, "published", "its author can post it again");
  } finally { await s.f.dispose(); }
});

test("an operator can release a cancelled song whose file cannot be removed", { timeout: 180_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: 86_400 });
  try {
    const song = await s.enrolled(), other = await s.song(1, "distinct"), op = await operator(s), id = String((await s.read("recordings"))[0]!.recording_id);
    await s.f.db.prepare("UPDATE shared_recognition_reservations SET state='cancelled',disposition_sha256=? WHERE reservation_id=?").bind(wrong, song.id).run();
    s.removal.fails = true;
    // Changed: the service itself now gives up ten minutes after its first try.
    // Until then an operator can already release the song.
    s.clock.offset += minutes(11);
    await s.f.runRecording(id);
    assert.equal((await s.read("recordings"))[0]!.state, "deleting");
    const reviewed = { reservation: song.id, evidence: String((await op.inspect()).releaseSha256) };
    assert.equal((await op.run("recognition-resolve", reviewed)).alreadyResolved, false);
    assert.equal((await op.run("recognition-resolve", reviewed)).alreadyResolved, true);
    assert.equal(await s.gate(), null);
    s.clock.offset += minutes(11);
    await s.f.runRecording(id);
    assert.equal((await s.read("recordings"))[0]!.state, "deleted");
    assert.deepEqual(s.alerts.filter(a => a.status === "file_left").map(a => a.reservationId), [song.id]);
    s.f.files.clear();
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
  } finally { await s.f.dispose(); }
});

test("a database without the audit table refuses every resolution", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    // Changed: HTTP 400 no longer keeps a song at the gate either; a match nobody knows does.
    s.identify.push(unknownMatch());
    const song = await s.song();
    await s.f.runShared(song.id);
    const seen = await inspect(s);
    await s.f.db.prepare("DROP TABLE shared_recognition_gate_events").run();
    await unchangedAfter(s, () => resolve(s, seen), "recognition_recovery_audit_unavailable");
    assert.equal(await s.gate(), song.id);
  } finally { await s.f.dispose(); }
});
