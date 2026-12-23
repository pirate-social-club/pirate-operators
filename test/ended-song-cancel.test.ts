// A song its site has ended while the recognition service still works on it.
// The site, the service and the databases are the actual ones; the provider,
// the chain and the site's ending of the song are simulated.
//
// Ways this can fail:
// - the ended song keeps the service closed for every other community;
// - its author cannot post the same song again;
// - a lost answer leaves the song open, or a second request changes something;
// - a song with a post in flight is cancelled;
// - an older service that refuses the request makes the site change anything,
//   or is asked at every look.
import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG_CANCELLED, endedSongCancels } from "../services/ended-song-cancel.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { drive } from "./recognition-reservation-helpers.ts";
import { minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

type Song = Awaited<ReturnType<StallFixture["song"]>>;
/** One look of the site for its ended songs, through this transport. */
async function site(song: Song) {
  const { f } = song.app, db = f.community.db, look = endedSongCancels(), config = await f.current(), catalog = f.ports.catalog!, sent: string[] = [];
  let answer = catalog.transport!;
  return {
    sent,
    answers(next: typeof answer) { answer = next; },
    look: (later = 0) => look(db, () => ({ catalog: { ...catalog, transport: async (request) => { sent.push(new URL(request.url).pathname); return answer(request); } } }), config, Date.now() + later),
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
