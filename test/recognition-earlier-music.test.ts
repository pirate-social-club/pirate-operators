// A commercial match saved for a song refuses it whatever a later answer says.
// Failure modes, all of which would post or enroll a known commercial track:
// 1. the catalog moves, the repeat hears no match, and the song is enrolled
// 2. the repeat hears the creator's own recording, and the song reuses it
// 3. the earlier answer was too large to keep, so the match is forgotten
// 4. several unusable answers used up the kept bodies before the match came
// And the rule must not reach further:
// 5. a private match that left the catalog refuses the song for good
// 6. a song refused before this rule existed can no longer prove its refusal
import assert from "node:assert/strict";
import test from "node:test";
import { hashJson, hashText } from "../packages/community/common.ts";
import { earlierCommercialMatch, lookupRepeat, LOOKUP_REPEAT_DELAYS_MS, supersededAnswers } from "../packages/recognition/original-identification.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { minutes, stallFixture } from "./recognition-stall-fixture.ts";

const music = { status: { code: 0 }, metadata: { music: [{ acrid: "external-track" }] } };
const own = (id: string) => ({ status: { code: 0 }, metadata: { custom_files: [{ acrid: id }] } });
const none = { status: { code: 1001 } };
const moveCatalog = (s: Awaited<ReturnType<typeof stallFixture>>) =>
  s.f.db.prepare("UPDATE shared_recognition_catalog_revision SET revision=revision+1").run();
const answered = (answer: unknown, status = 200) => {
  const body = typeof answer === "string" ? answer : JSON.stringify(answer);
  return { status, contentType: "application/json", requestId: null, body, bodySha256: hashText(body) };
};

for (const [name, first, later] of [
  ["no match", music, none],
  ["no match, the first answer being too large to keep", { ...music, note: "x".repeat(17_000) }, none],
  ["the creator's own recording", music, own("custom-1")],
] as const) test(`a commercial match refuses its song although the repeat hears ${name}`, { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    const prior = later === none ? 0 : 1;
    if (prior) {
      const earlier = await s.song(0, "alternate");
      assert.equal((await drive(s.f, earlier.jobId)).phase, "published");
      assert.deepEqual((await s.read("recordings")).map(r => [r.provider_match_id, r.state]), [["custom-1", "ready"]]);
    }
    const song = await s.stored(first), charges = await s.read("quota_charges"), recordings = await s.read("recordings");
    await moveCatalog(s);
    s.clock.offset += minutes(1);
    s.identify.push(Response.json(later));
    const asked = s.sent.identifies;
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, asked + 1);
    const call = (await s.call(song.id))!, [kept] = supersededAnswers(JSON.parse(String(call.receipt_json)));
    assert.equal(kept!.music, true);
    assert.equal(kept!.body === null, "note" in first);
    const row = await s.reservation(song.id);
    assert.deepEqual([row.state, row.recording_id, await s.gate()], ["held", null, null]);
    s.f.restart();
    assert.equal((await s.status(song)).state, "recognition_music_match");
    assert.equal((await drive(s.f, song.jobId, 0, 5)).phase, "failed");
    assert.equal(s.sent.identifies, asked + 1);
    assert.deepEqual(await s.read("quota_charges"), charges);
    assert.deepEqual(await s.read("recordings"), recordings);
    assert.deepEqual([s.sent.uploads, song.app.f.posts.broadcasts()], [prior, prior]);
  } finally { await s.f.dispose(); }
});

test("a private match that is no longer in the catalog does not refuse the song when the repeat hears no match", { timeout: 120_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await s.stored(own("custom-deleted"));
    await moveCatalog(s);
    s.clock.offset += minutes(1);
    s.identify.push(Response.json(none));
    assert.equal((await drive(s.f, song.jobId)).phase, "published");
    const [kept] = supersededAnswers(JSON.parse(String((await s.call(song.id))!.receipt_json)));
    assert.equal(kept!.music, undefined);
    assert.deepEqual([s.sent.uploads, song.app.f.posts.broadcasts()], [1, 1]);
  } finally { await s.f.dispose(); }
});

test("the mark survives when earlier answers used up the kept bodies, and only a usable commercial match sets it", () => {
  const next = (saved: object, revision = 1) => {
    const repeat = lookupRepeat({ state: "received", receipt_json: JSON.stringify(saved), started_at: 0, catalog_revision: 1 },
      Math.max(...LOOKUP_REPEAT_DELAYS_MS), revision);
    assert.equal(repeat.kind, "due");
    return repeat.kind === "due" ? repeat.attempts : [];
  };
  let attempts: ReturnType<typeof next> = [];
  for (let i = 0; i < 5; i++) attempts = next({ ...answered("busy", 503), attempts });
  attempts = next({ ...answered(music), attempts }, 2);
  assert.deepEqual([attempts.length, attempts[5]!.body, attempts[5]!.music], [6, null, true]);
  assert.equal(earlierCommercialMatch({ ...answered(none), attempts }), true);
  // A row written before the mark existed still shows the match by its body.
  const [{ music: _mark, ...unmarked }] = next({ ...answered(music) }, 2) as [ReturnType<typeof next>[number]];
  assert.equal(earlierCommercialMatch({ ...answered(none), attempts: [unmarked] }), true);
  for (const answer of [none, own("custom-1"),
    { status: { code: 0 }, metadata: { music: [{ acrid: "m", user_defined: { content_type: "video_audio" } }] } }])
    assert.equal(earlierCommercialMatch({ ...answered(none), attempts: next(answered(answer), 2) }), false);
  assert.equal(earlierCommercialMatch(answered(music)), false, "the latest answer is judged by the rule for the current catalog");
});

test("a song refused before earlier matches counted still proves its refusal", { timeout: 60_000 }, async () => {
  const s = await stallFixture();
  try {
    const song = await s.stored(music), store = new ReservationStore(s.f.db, s.f.profile.namespace);
    await moveCatalog(s);
    s.clock.offset += minutes(1);
    const call = (await store.call(song.id))!, due = lookupRepeat(call, s.now(), call.catalog_revision + 1);
    assert.ok(due.kind === "due");
    await store.repeat(song.id, call, due.attempts, s.now()).dispatching();
    await store.received(song.id, call.operation_id, answered(own("custom-other")));
    const saved = (await store.call(song.id))!;
    // As the earlier version wrote it for another creator's recording.
    const disposition = hashJson({ reason: "recognition_original_creator_conflict", request: saved.request_sha256, receipt: JSON.parse(saved.receipt_json!) });
    await s.f.db.prepare("UPDATE shared_recognition_reservations SET state='held',disposition_sha256=? WHERE reservation_id=?").bind(disposition, song.id).run();
    assert.equal((await s.status(song)).state, "recognition_music_match");
  } finally { await s.f.dispose(); }
});
