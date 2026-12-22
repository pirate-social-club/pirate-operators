import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { loadJob } from "../packages/community/publication-store.ts";
import type { RecognitionWake } from "../packages/recognition/wake.ts";
import type { SharedRecognitionEnv } from "../services/shared-recognition-configuration.ts";
import recognitionWorker from "../services/shared-recognition-worker.ts";
import { reservationFixture, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

/** A sealed song whose upload the Console has accepted and is still indexing. */
async function indexing(f: ReservationFixture) {
  const song = await submit(f);
  await song.app.deliver(song.jobId);
  await f.deliverShared();
  assert.deepEqual(f.wakes.map(w => w.kind), ["recording"], "the original check hands the recording on");
  f.flags.indexing = true;
  await f.deliverShared();
  assert.equal(f.counts.uploads, 1);
  return song;
}
const state = async (f: ReservationFixture) =>
  (await rows(f.db, "shared_recognition_recordings"))[0] as { recording_id: string; state: string; attempt: number };

test("a song the Console is indexing is looked at again within seconds and published without the minute cron", async () => {
  const f = await reservationFixture();
  try {
    const song = await indexing(f);
    const before = f.sends.length - 1;
    for (let check = 0; check < 5; check++) {
      assert.equal(f.wakes.length, 1, "exactly one re-check is outstanding");
      await f.deliverShared();
    }
    const quick = f.sends.slice(before);
    assert.ok(quick.every(s => s.wake.kind === "recording" && s.delaySeconds >= 5 && s.delaySeconds <= 10), JSON.stringify(quick));
    assert.equal((await state(f)).state, "processing");
    assert.deepEqual([f.counts.uploads, f.counts.identifies], [1, 1], "looking again sends and buys nothing");

    f.flags.indexing = false;
    f.sends.length = 0;
    await f.deliverShared();
    assert.equal((await state(f)).state, "ready");
    const reservation = (await rows(f.db, "shared_recognition_reservations"))[0]!;
    assert.deepEqual(f.sends, [{ wake: { kind: "reservation", reservationId: reservation.reservation_id }, delaySeconds: 0 }],
      "readiness wakes the reservation at once and asks for no more checks");
    await f.deliverShared();
    assert.equal((await rows(f.db, "shared_recognition_reservations"))[0]!.state, "ready");

    // Neither catalog step may depend on the recognition cron from here on.
    const { db } = song.app.f.community;
    let phase = "";
    for (let wake = 0; wake < 30 && phase !== "published"; wake++) {
      song.app.f.posts.mine();
      await song.app.deliver(song.jobId);
      phase = (await loadJob(db, song.jobId)).phase;
    }
    assert.equal(phase, "published");
    assert.equal(f.wakes.length, 0, "catalog_confirm left nothing waiting on the recognition queue");
    assert.deepEqual([f.counts.uploads, f.counts.identifies], [1, 2], "one upload, one original check, one verification");
  } finally { await f.dispose(); }
});

test("cron runs and repeated deliveries never leave more than one chain of quick checks", async () => {
  const f = await reservationFixture();
  try {
    await indexing(f);
    const stale = f.wakes.shift()!;
    assert.equal(stale.kind, "recording");
    await f.recoverShared();
    for (const wake of f.wakes.splice(0)) {
      if (wake.kind !== "recording") continue;
      f.wakes.push(wake);
      await f.deliverShared();
    }
    assert.equal(f.wakes.length, 1, "the cron's own run carries the chain on");
    const live = f.wakes.shift()!;
    const lookups = f.counts.lookups;
    for (const wake of [stale, stale]) { f.wakes.push(wake); await f.deliverShared(); }
    assert.equal(f.counts.lookups, lookups, "a re-check the cron overtook looks at nothing");
    assert.equal(f.wakes.length, 0, "and starts no second chain");
    f.wakes.push(live, live);
    await f.deliverShared();
    await f.deliverShared();
    assert.equal(f.counts.lookups, lookups + 1, "a message delivered twice runs once");
    assert.equal(f.wakes.length, 1);
  } finally { await f.dispose(); }
});

/** The service's own D1, with one hook that runs just before the next claim is made. */
function beforeNextClaim() {
  let hook: (() => Promise<void>) | undefined;
  const bound = (target: object, key: string | symbol): unknown => {
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const claim = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
    get: (target, key) => key === "bind" ? (...values: unknown[]) => claim(target.bind(...values))
      : key === "first" ? async () => {
          const run = hook;
          hook = undefined;
          await run?.();
          return target.first();
        }
      : bound(target, key),
  });
  const prepared = <T extends D1Database | D1DatabaseSession>(source: T): T => new Proxy(source, {
    get: (target, key) => key === "prepare"
      ? (sql: string) => /attempt=attempt\+1/.test(sql) ? claim(target.prepare(sql)) : target.prepare(sql)
      : key === "withSession" && "withSession" in target
        ? (constraint?: D1SessionConstraint) => prepared(target.withSession(constraint))
        : bound(target, key),
  });
  return {
    database: (db: D1Database): D1Database => prepared(db),
    run(next: () => Promise<void>) { hook = next; },
    pending: () => hook !== undefined,
  };
}

test("a delayed delivery cannot claim the run after the one it follows", async () => {
  const claims = beforeNextClaim(), f = await reservationFixture({ serviceDatabase: claims.database });
  try {
    await indexing(f);
    const wake = f.wakes.shift()!, { attempt } = await state(f), lookups = f.counts.lookups;
    assert.deepEqual([wake.kind, "attempt" in wake && wake.attempt], ["recording", attempt]);
    // Both deliveries of one message have started. The second runs to the end
    // while the first is held just short of its claim.
    claims.run(async () => {
      f.wakes.push(wake);
      await f.deliverShared();
    });
    f.wakes.push(wake);
    await f.deliverShared();
    assert.equal(claims.pending(), false, "the first delivery reached its claim");
    assert.equal(f.counts.lookups, lookups + 1, "only one lookup is made and charged");
    assert.equal((await state(f)).attempt, attempt + 1, "only one run is claimed");
    assert.equal(f.wakes.length, 1, "and one chain goes on");

    // An ordinary run names no attempt and is still free to claim.
    await f.runRecording((await state(f)).recording_id);
    assert.equal((await state(f)).attempt, attempt + 2);
  } finally { await f.dispose(); }
});

test("a recording that never becomes ready stops being checked quickly and is left to the cron", async () => {
  const f = await reservationFixture();
  try {
    await indexing(f);
    let quick = 0;
    for (; f.wakes.length && quick < 60; quick++) await f.deliverShared();
    assert.ok(quick > 5 && quick <= 18, `bounded quick checks, made ${quick}`);
    const total = f.sends.filter(s => s.wake.kind === "recording").reduce((sum, s) => sum + s.delaySeconds, 0);
    assert.ok(total >= 60 && total <= 180, `quick checks cover ${total} seconds`);
    const { recording_id } = await state(f), lookups = f.counts.lookups;
    for (let minute = 0; minute < 3; minute++) await f.runRecording(recording_id);
    assert.equal(f.counts.lookups, lookups + 3, "each cron run still looks once");
    assert.equal(f.wakes.length, 0, "and starts no new quick checks");
    f.flags.indexing = false;
    await f.runRecording(recording_id);
    assert.equal((await state(f)).state, "ready");
  } finally { await f.dispose(); }
});

test("an inconclusive verification is repeated at the quick pace at most five times", async () => {
  const f = await reservationFixture();
  try {
    await indexing(f);
    f.flags.indexing = false;
    f.flags.inconclusive = true;
    f.sends.length = 0;
    await f.deliverShared();
    assert.equal(f.counts.identifies, 2, "the original check and the first verification");
    for (let more = 1; more <= 5; more++) {
      assert.equal((await state(f)).state, "processing");
      assert.equal(f.wakes.length, 1, "exactly one re-check is outstanding");
      await f.deliverShared();
      assert.equal(f.counts.identifies, 2 + more, "each re-check pays for one verification");
    }
    assert.ok(f.sends.every(s => s.delaySeconds >= 5 && s.delaySeconds <= 10), JSON.stringify(f.sends));
    assert.equal(f.wakes.length, 0, "the next paid verification waits for the cron");
    f.flags.inconclusive = false;
    await f.runRecording((await state(f)).recording_id);
    assert.equal((await state(f)).state, "ready");
    assert.equal(f.counts.identifies, 8);
  } finally { await f.dispose(); }
});

test("a re-check that cannot be queued leaves the finished run finished and the cron recovers it", async () => {
  const failures: unknown[] = [];
  const f = await reservationFixture({ diagnostics: event => { failures.push(event); } });
  try {
    await indexing(f);
    failures.length = 0;
    f.flags.queueOutage = true;
    await f.deliverShared();
    assert.equal(f.wakes.length, 0, "the delivery is acknowledged, not repeated");
    assert.equal(failures.length, 1);
    f.flags.queueOutage = f.flags.indexing = false;
    await f.recoverShared();
    for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
    assert.equal((await state(f)).state, "ready");
    assert.equal((await rows(f.db, "shared_recognition_reservations"))[0]!.state, "ready");
    assert.equal(f.counts.uploads, 1);
  } finally { await f.dispose(); }
});

test("the bundled queue entry accepts a quick re-check and refuses a malformed one", async () => {
  const recordingId = `0x${"cd".repeat(32)}`;
  const queue = async (body: unknown) => recognitionWorker.queue(
    { messages: [{ body, ack() {}, retry() {} }] } as unknown as MessageBatch<RecognitionWake>, {} as SharedRecognitionEnv);
  const logged = mock.method(console, "error", () => {});
  try {
    // Past validation, an empty environment is refused for its configuration.
    await assert.rejects(queue({ kind: "recording", recordingId, attempt: 3 }), { code: "recognition_configuration_unavailable" });
    for (const attempt of [0, -1, 1.5, "3", null]) await assert.rejects(queue({ kind: "recording", recordingId, attempt }), { code: "invalid_integer" });
    await assert.rejects(queue({ kind: "recording", recordingId, attempt: 1, extra: true }), { code: "invalid_fields" });
    await assert.rejects(queue({ kind: "reservation", reservationId: recordingId, attempt: 1 }), { code: "invalid_fields" });
  } finally { logged.mock.restore(); }
});
