import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { supersededAnswers } from "../packages/recognition/original-identification.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { signReservation, type ReservationReceipt } from "../packages/recognition/reservation-receipt.ts";
import { otherOwner, reservationFixture, reservationSigner } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";
import { minutes, stallFixture } from "./recognition-stall-fixture.ts";

const music = { status: { code: 0 }, metadata: { music: [{ acrid: "external-track" }] } };

// Stop after the provider response is saved, before the service decides what to
// do with it. Recovery must use this answer even if the provider later changes.
async function retainedAnswer(answer: unknown, prior = 0, sameCreator = false) {
  let fault: ReturnType<typeof journalFault> | undefined;
  let calls = 0, armed = false;
  let verify: string | undefined;
  const f = await reservationFixture({
    ...(prior ? { secondCommunity: true, ...(!sameCreator && { secondCreator: otherOwner }) } : {}),
    serviceDatabase(db) {
      fault ??= journalFault(db, sql => armed && /UPDATE shared_recognition_original_calls SET state='received'/.test(sql));
      return fault.database;
    },
    wrapProvider: inner => ({
      async request(req) {
        if (new URL(req.url).pathname === "/v1/identify") {
          if (armed && ++calls === 1) return Response.json(answer);
          if (prior) {
            // The other original tracks have distinct fingerprints. On
            // verification the provider returns the ID from its last upload.
            const id = verify;
            verify = undefined;
            return Response.json(id ? { status: { code: 0 }, metadata: { custom_files: [{ acrid: id }] } }
              : { status: { code: 1001 } });
          }
        }
        const response = await inner.request(req);
        if (prior && req.method === "POST")
          verify = (await response.clone().json() as {data: {acr_id: string}}).data.acr_id;
        return response;
      },
    }),
  });
  try {
    for (let i = 0; i < prior; i++) {
      const original = await submit(f, 1, i === 0 ? "master" : "alternate");
      assert.equal((await drive(f, original.jobId, 1)).phase, "published");
    }
    const catalog = await rows(f.db, "shared_recognition_recordings");
    assert.deepEqual(catalog.map(r => [r.provider_match_id, r.state]),
      Array.from({ length: prior }, (_, i) => ["custom-" + (i+1), "ready"]));
    const baseline = (await rows(f.db, "shared_recognition_quota_charges")).length;
    armed = true;
    const song = await submit(f);
    await song.app.deliver(song.jobId);
    const { reservation_id: id } = await catalogObligation(song.app.f.community.db, song.jobId);
    await f.runShared(id);
    assert.ok(fault?.fired());
    const receipts = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(receipts.length, prior + 1);
    assert.equal(receipts[prior]!.state, "received");
    assert.equal((await rows(f.db, "shared_recognition_reservations"))[prior]!.state, "identification_unknown");
    assert.equal((await rows(f.db, "shared_recognition_original_gate"))[0]!.reservation_id, id);
    const charges = await rows(f.db, "shared_recognition_quota_charges");
    assert.equal(charges.length, baseline + 2);
    f.restart();
    return { f, song, id, receipts, charges, catalog, calls: () => calls };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

const mixed = { status: { code: 0 }, metadata: { music: [{ acrid: "m" }], custom_files: [{ acrid: "custom-1" }] } };
const privatePair = { status: { code: 0 }, metadata: { custom_files: [{ acrid: "custom-1" }, { acrid: "custom-2" }] } };

for (const [kind, answer, prior] of [
  ["music match", music, 0],
  ["set of music matches", { status: { code: 0 }, metadata: { music: [{ acrid: "m1" }, { acrid: "m2" }] } }, 0],
  ["mixed match", mixed, 1],
  ["set of private matches", privatePair, 2],
] as const) test(`a retained ${kind} refuses only this song and releases the next original without another identification`, async () => {
  const { f, song, id, receipts, charges, catalog, calls } = await retainedAnswer(answer, prior);
  try {
    const db = song.app.f.community.db;
    const lookup = async (reservationId: string) => {
      const operation = hashJson({ purpose: "original-identification/1", reservationId });
      return (await rows(db, "spending_reservations"))
        .filter(r => r.asset === "recognition_requests" && r.reservation_id === operation)
        .map(r => [r.amount, r.status, r.actual]);
    };
    assert.deepEqual(await lookup(id), [["1", "reserved", null]]);
    await Promise.all([f.runShared(id), f.runShared(id)]);
    const first = await drive(f, song.jobId, 0, 5);
    assert.equal(first.phase, "failed");
    assert.deepEqual(await lookup(id), [["1", "settled", "1"]]);
    const path = "/api/jobs/" + encodeURIComponent(song.jobId);
    const headers = { cookie: song.session.cookie };
    const view = await song.app.call(path, { headers });
    assert.equal(view.status, 200);
    const result = await view.json() as Record<string, unknown>;
    assert.equal(result.phase, "failed");
    assert.equal(result.errorCode, "recognition_music_match");
    assert.equal(result.resumable, false);
    assert.equal(result.catalog, undefined);
    assert.doesNotMatch(JSON.stringify(result), /external-track|custom-[12]/);
    assert.equal((await song.session.write(path + "/resume", "POST", "{}", { "content-type": "application/json" })).status, 409);
    const entry = (await rows(f.db, "shared_recognition_reservations"))[prior];
    assert.equal(entry!.state, "held");
    assert.equal(entry!.disposition_sha256, hashJson({
      reason: prior ? "recognition_original_creator_conflict" : "recognition_music_match",
      request: receipts[prior]!.request_sha256,
      receipt: JSON.parse(String(receipts[prior]!.receipt_json)),
    }));
    for (const key of ["posting_json", "publication_json", "recording_id"]) assert.equal(entry![key], null);
    assert.equal((await rows(f.db, "shared_recognition_original_gate"))[0]!.reservation_id, null);
    assert.deepEqual(await rows(f.db, "shared_recognition_original_calls"), receipts);
    assert.deepEqual(await rows(f.db, "shared_recognition_quota_charges"), charges);
    assert.equal(calls(), 1);
    assert.equal(f.counts.uploads, prior);
    assert.equal(song.app.f.posts.broadcasts(), 0);
    assert.deepEqual(await rows(f.db, "shared_recognition_recordings"), catalog);
    assert.deepEqual((await rows(db, "external_operations")).map(r => [r.step,r.status]), [["catalog_reserve","failed"]]);
    f.restart();
    const next = await submit(f, 0, prior === 2 ? "distinct" : "alternate");
    assert.equal((await drive(f, next.jobId)).phase, "published");
    const nextId = (await catalogObligation(db, next.jobId)).reservation_id;
    assert.deepEqual(await lookup(nextId), [["1", "settled", "1"]]);
    assert.equal(f.counts.uploads, prior + 1);
    assert.equal(song.app.f.posts.broadcasts(), 1);
    const before = calls();
    await f.runShared(id);
    await song.app.deliver(song.jobId);
    assert.equal((await loadJob(db, song.jobId)).phase, "failed");
    assert.equal((await rows(f.db, "shared_recognition_reservations"))[prior]!.disposition_sha256, entry!.disposition_sha256);
    assert.equal(calls(), before);
    assert.deepEqual(await lookup(id), [["1", "settled", "1"]]);
    assert.deepEqual((await rows(f.db, "shared_recognition_original_calls")).slice(0, prior+1), receipts);
    assert.equal((await rows(f.db, "shared_recognition_publications")).length, prior + 1);
  } finally { await f.dispose(); }
});

for (const [scenario, answer, prior = 0, sameCreator = false, withdraw = false] of [
  ["a malformed music candidate", { status: { code: 0 }, metadata: { music: [{}] } }],
  ["a blank music identifier", { status: { code: 0 }, metadata: { music: [{ acrid: "   " }] } }],
  ["a duplicate across result lists", { status: { code: 0 }, metadata: { music: [{ acrid: "m" }], custom_files: [{ acrid: "m" }] } }],
  ["a blank second identifier", { status: { code: 0 }, metadata: { music: [{ acrid: "m" }, { acrid: "  " }] } }],
  // Changed: code 2004 now ends its song; every other inconclusive code still waits for an operator.
  ["an inconclusive response", { status: { code: 3000 } }],
  ["a private match missing from the active catalog", { status: { code: 0 }, metadata: { custom_files: [{ acrid: "missing" }] } }],
  ["a mixed result without a local recording", mixed],
  ["a mixed result with the same creator", mixed, 1, true],
  ["a partly missing private match", privatePair, 1],
  ["two possible same-creator recordings", privatePair, 2, true],
  ["a private match withdrawn before disposition", mixed, 1, false, true],
  ["a video-only result", { status: { code: 0 }, metadata: { music: [{ acrid: "excluded", user_defined: { content_type: "video_audio" } }] } }],
] as const) test(scenario + " keeps the unresolved original fenced", async () => {
  const { f, song, id, calls, receipts, catalog, charges } = await retainedAnswer(answer, prior, sameCreator);
  try {
    if (withdraw) {
      const [source] = await rows(f.db, "shared_recognition_publications");
      const store = new RecognitionStore(f.db, f.profile.namespace);
      await store.withdraw(JSON.parse(String(source!.publication_json)), hashJson({ reason: "withdrawn" }));
      assert.equal((await rows(f.db, "shared_recognition_publications"))[0]!.state, "withdrawn");
    }
    await f.runShared(id);
    await song.app.deliver(song.jobId);
    assert.equal((await rows(f.db, "shared_recognition_original_gate"))[0]!.reservation_id, id);
    assert.equal((await rows(f.db, "shared_recognition_reservations"))[prior]!.state, "identification_unknown");
    assert.deepEqual(await rows(f.db, "shared_recognition_original_calls"), receipts);
    assert.deepEqual(await rows(f.db, "shared_recognition_quota_charges"), charges);
    assert.deepEqual(await rows(f.db, "shared_recognition_recordings"), catalog);
    assert.equal(calls(), 1);
    assert.equal(f.counts.uploads, prior);
    assert.equal(song.app.f.posts.broadcasts(), 0);
    assert.notEqual((await loadJob(song.app.f.community.db, song.jobId)).phase, "failed");
    const usage = await rows(song.app.f.community.db, "spending_reservations");
    assert.deepEqual(usage.filter(r => r.asset === "recognition_requests").map(r => r.status), ["reserved"]);
  } finally { await f.dispose(); }
});

// Changed: this was "a changed catalog revision keeps the unresolved original
// fenced". Such an answer is asked for again, and a song that only waits for
// that gives the gate up. Everything else it proved is still here.
test("a match from before a catalog change waits without the gate, and a fresh match still refuses its song", async () => {
  const s = await stallFixture();
  try {
    const { f } = s;
    // Looked up ahead of time, so its repeat is not due while the other song runs.
    s.clock.offset = minutes(20);
    const song = await s.stored(music), db = song.app.f.community.db;
    s.clock.offset = 0;
    const call = (await s.call(song.id))!, receipts = await s.read("original_calls");
    const charged = async () => (await s.read("quota_charges")).filter(c => c.operation_id === call.operation_id);
    const charges = await charged();
    assert.equal(charges.length, 2);
    const operation = hashJson({ purpose: "original-identification/1", reservationId: song.id });
    const lookup = async () => (await rows(db, "spending_reservations"))
      .filter(r => r.asset === "recognition_requests" && r.reservation_id === operation).map(r => [r.amount, r.status, r.actual]);
    await f.db.prepare("UPDATE shared_recognition_catalog_revision SET revision=revision+1").run();
    await f.runShared(song.id);
    await song.app.deliver(song.jobId);
    assert.equal(await s.gate(), null);
    assert.equal((await s.reservation(song.id)).state, "identification_unknown");
    assert.deepEqual(await s.read("original_calls"), receipts);
    assert.deepEqual(await s.read("quota_charges"), charges);
    assert.deepEqual(await s.read("recordings"), []);
    assert.deepEqual([s.sent.identifies, s.sent.uploads], [1, 0]);
    assert.equal(song.app.f.posts.broadcasts(), 0);
    assert.notEqual((await loadJob(db, song.jobId)).phase, "failed");
    assert.deepEqual(await lookup(), [["1", "reserved", null]]);

    // Meanwhile another song takes the gate and is published.
    const other = await s.song(0, "distinct");
    assert.equal((await drive(f, other.jobId)).phase, "published");
    assert.equal((await s.reservation(song.id)).state, "identification_unknown");
    assert.deepEqual(await s.call(song.id), call);
    assert.deepEqual([s.sent.uploads, song.app.f.posts.broadcasts()], [1, 1]);

    // The repeat asks about the catalog of now, and the match counts again.
    const asked = s.sent.identifies;
    s.clock.offset = minutes(22);
    s.identify.push(Response.json(music));
    await f.runShared(song.id);
    assert.equal(s.sent.identifies, asked + 1);
    assert.equal((await s.reservation(song.id)).state, "held");
    assert.equal(await s.gate(), null);
    assert.equal((await s.status(song)).state, "recognition_music_match");
    assert.equal((await drive(f, song.jobId, 0, 5)).phase, "failed");
    const again = (await s.call(song.id))!, first = JSON.parse(String(call.receipt_json));
    assert.equal(again.operation_id, call.operation_id);
    assert.deepEqual(supersededAnswers(JSON.parse(String(again.receipt_json))).map(a => a.bodySha256), [first.bodySha256]);
    assert.deepEqual(await charged(), charges, "the repeat is not charged again");
    assert.deepEqual(await lookup(), [["1", "settled", "1"]]);
    assert.equal(s.sent.identifies, asked + 1);
    assert.deepEqual([s.sent.uploads, song.app.f.posts.broadcasts()], [1, 1]);
  } finally { await s.f.dispose(); }
});

test("a recorded catalog rejection survives a crash before the host job is parked", async () => {
  const { f, song, id, calls } = await retainedAnswer(music);
  try {
    await f.runShared(id);
    const { ports, community: { db } } = song.app.f;
    const crash = journalFault(db, /UPDATE external_operations SET status='failed'/);
    assert.ok(ports.catalog);
    ports.db = ports.catalog.db = crash.database;
    let offset = 0;
    ports.clock = { now: () => Date.now() + offset };
    await song.app.deliver(song.jobId);
    ports.db = ports.catalog.db = db;
    assert.ok(crash.fired());
    const [failed] = await rows(db, "external_operations");
    assert.equal(failed!.status, "failed");
    offset = 180001; // Allow the interrupted worker's lease to expire.
    f.restart();
    // Even a valid signature for a changed outcome cannot advance the outbox
    // once a rejection has been durably saved for this operation.
    let replies = 0;
    const transport = ports.catalog.transport!;
    ports.catalog.transport = async request => {
      assert.equal(new URL(request.url).pathname, "/v1/reservations/status");
      const response = await transport(request);
      const { receipt } = await response.json() as { receipt: { payload: ReservationReceipt } };
      const changed = await signReservation(reservationSigner, {
        ...receipt.payload, state: "ready", recordingState: "ready", recordingId: hashJson("other"),
      });
      replies++;
      return Response.json({ receipt: changed });
    };
    await song.app.deliver(song.jobId);
    assert.equal(replies, 1);
    assert.equal((await catalogObligation(db, song.jobId)).state, "pending");
    assert.deepEqual(await rows(db, "external_operations"), [failed]);
    ports.catalog.transport = transport;
    offset += 180001;
    assert.equal((await drive(f, song.jobId, 0, 4)).phase, "failed");
    assert.deepEqual(await rows(db, "external_operations"), [failed]);
    assert.equal(calls(), 1);
    assert.equal(f.counts.uploads, 0);
    assert.equal(song.app.f.posts.broadcasts(), 0);
  } finally { await f.dispose(); }
});

test("a received refusal settles its one authorized lookup after the spending window closes", async t => {
  const { f, song, id, calls, charges } = await retainedAnswer(music);
  try {
    const realTime = Date.now;
    const offset = song.app.f.grant.expiresAt * 1000 - realTime() + 1000;
    assert.ok(offset > 0);
    const clock = t.mock.method(Date, "now", () => realTime() + offset);
    try {
      f.restart();
      await f.runShared(id);
      assert.equal((await drive(f, song.jobId, 0, 3)).phase, "failed");
      const usage = await rows(song.app.f.community.db, "spending_reservations");
      assert.deepEqual(usage.filter(r => r.asset === "recognition_requests").map(r => [r.status, r.actual]), [["settled", "1"]]);
      assert.deepEqual(await rows(f.db, "shared_recognition_quota_charges"), charges);
      assert.equal(calls(), 1);
      assert.equal(f.counts.uploads, 0);
      assert.equal(song.app.f.posts.broadcasts(), 0);
    } finally { clock.mock.restore(); }
  } finally { await f.dispose(); }
});
