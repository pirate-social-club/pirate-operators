// How the daily number of songs could go wrong:
//  1. a community goes over it, also with songs that are not published
//  2. a song over it ends, is charged, or never goes on
//  3. it stops the songs of another community
//  4. a repeated lookup of the same song counts as a new one
//  5. a deployment cannot raise or lower it
import assert from "node:assert/strict";
import test from "node:test";
import { drive } from "./recognition-reservation-helpers.ts";
import { html, minutes, stallFixture, type StallFixture } from "./recognition-stall-fixture.ts";

const DAYS = 3 * 86_400;
const waits = async (s: StallFixture, id: string) =>
  [(await s.reservation(id)).state, await s.call(id), (await s.gate()) === id];

test("a community's song over the daily number waits, stops nobody else and goes on by itself a day later", { timeout: 300_000 }, async () => {
  const s = await stallFixture({ second: true, windowSeconds: DAYS, dailySongs: () => 1 });
  try {
    const first = await s.song(0), over = await s.song(0, "distinct"), other = await s.song(1, "alternate");
    await s.f.runShared(first.id);
    const charges = (await s.read("quota_charges")).length;
    await s.f.runShared(over.id);
    assert.deepEqual(await waits(s, over.id), ["queued", undefined, false]);
    assert.equal((await s.read("quota_charges")).length, charges);
    assert.equal((await drive(s.f, first.jobId, 0)).phase, "published");
    assert.equal((await drive(s.f, other.jobId, 1)).phase, "published");
    // At its community it waits at the same step, like any song the service has
    // not answered yet: it has not ended, and nothing of it is pinned or posted.
    const waiting = await drive(s.f, over.jobId, 0, 3) as Awaited<ReturnType<typeof drive>> & { error_code: string | null };
    assert.deepEqual([waiting.phase, waiting.error_code, JSON.parse(waiting.progress_json).resumePhase], ["uncertain", "catalog_pending", "catalog_reserve"]);
    assert.deepEqual(await waits(s, over.id), ["queued", undefined, false]);
    // It takes no place among the songs that are woken each minute.
    s.f.wakes.length = 0;
    await s.f.recoverShared();
    assert.deepEqual(s.f.wakes.filter(w => w.kind === "reservation"), []);
    s.clock.offset += minutes(24 * 60 + 1);
    assert.equal((await drive(s.f, over.jobId, 0)).phase, "published");
    assert.equal(s.sent.uploads, 3);
  } finally { await s.f.dispose(); }
});

test("repeats of one song count once, and a deployment raises and lowers the number", { timeout: 300_000 }, async () => {
  let dailySongs: number | undefined = 1;
  const s = await stallFixture({ windowSeconds: DAYS, dailySongs: () => dailySongs });
  try {
    s.identify.push(html(503), html(503));
    const song = await s.song(0), second = await s.song(0, "distinct"), third = await s.song(0, "alternate");
    await s.f.runShared(song.id);
    s.clock.offset += minutes(2);
    await s.f.runShared(song.id);
    assert.equal(s.sent.identifies, 2, "the repeat was sent although the number is used up");
    await s.f.runShared(second.id);
    assert.deepEqual(await waits(s, second.id), ["queued", undefined, false]);
    dailySongs = 2;
    s.f.restart();
    // The repeat did not count: one more song has room, and only one.
    assert.equal((await drive(s.f, second.jobId, 0)).phase, "published");
    await s.f.runShared(third.id);
    assert.deepEqual(await waits(s, third.id), ["queued", undefined, false]);
    dailySongs = undefined;
    s.f.restart();
    assert.equal((await drive(s.f, third.jobId, 0)).phase, "published");
    dailySongs = 1;
    s.f.restart();
    const last = await s.song(0);
    await s.f.runShared(last.id);
    assert.deepEqual(await waits(s, last.id), ["queued", undefined, false]);
  } finally { await s.f.dispose(); }
});
