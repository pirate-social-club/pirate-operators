// Offline: the real job runner and store over SQLite. A step fails before any
// external call because this database holds no submission for the job.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { runCommunityJob } from "../services/community-jobs.ts";
import { videoAwaitsReceipt } from "../services/community-video-publication.ts";
import type { FirstSongDriverPorts } from "../services/first-song-driver.ts";
import {
  reportPostTiming,
  StageTimes,
  timingCode,
  type PostTimingEvent,
} from "../services/post-timing.ts";

const ID = "publication:speed";
async function failingJob(t: TestContext) {
  const db = openSqliteD1(":memory:");
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE media_submissions(submission_id TEXT PRIMARY KEY, account_id TEXT, sealed_at INTEGER);
    CREATE TABLE publication_jobs(
      job_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL, input_hash TEXT NOT NULL,
      authority_json TEXT NOT NULL, phase TEXT NOT NULL, progress_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
      error_code TEXT, updated_at INTEGER NOT NULL DEFAULT 0);
    INSERT INTO media_submissions VALUES('sub','account',1000);
  `);
  await db
    .prepare(
      "INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,progress_json) VALUES(?,'sub','hash',?,'pin_audio','{}')",
    )
    .bind(
      ID,
      JSON.stringify({
        policy: {
          version: CATALOG_OWNER_POLICY_VERSION,
          sha256: CATALOG_OWNER_POLICY_HASH,
        },
      }),
    )
    .run();
  const events: PostTimingEvent[] = [];
  const jobs = { async send() {} };
  const ports = {
    db: db as unknown as D1Database,
    postTiming: (event: PostTimingEvent) => events.push(event),
    release: {},
    managed: {},
  } as unknown as FirstSongDriverPorts;
  return {
    db,
    events,
    run: () => runCommunityJob(ports, jobs, ID, 0),
  };
}

test("each leased run writes one timing line and a losing wake writes none", async (t) => {
  const f = await failingJob(t);
  await assert.rejects(f.run());
  assert.equal(f.events.length, 1);
  const [event] = f.events;
  assert.equal(event!.event, "community_post_timing");
  assert.equal(event!.step, "pin_audio");
  assert.equal(event!.outcome, "threw");
  assert.equal(event!.nextWakeSeconds, null);
  assert.ok(event!.sincePostMs! > 0);
  assert.ok("pin_audio.request" in event!.stages);
  await f.db.exec("UPDATE publication_jobs SET lease_token='other',lease_until=9000000000000");
  await f.run();
  assert.equal(f.events.length, 1);
});

test("timing names only this repository's codes and cannot break a post", async () => {
  assert.equal(timingCode(Object.assign(new Error("x"), { code: "catalog_pending" })), "catalog_pending");
  assert.equal(timingCode(new Error("https://private.example/token")), "unknown_error");
  assert.equal(timingCode("text"), "unknown_error");
  let now = 0;
  const times = new StageTimes(() => now);
  await assert.rejects(
    times.measure("step", async () => {
      now += 5;
      throw new Error("lost");
    }),
  );
  await times.measure("step", async () => void (now += 7));
  assert.deepEqual(times.stages, { step: 12 });
  assert.equal(times.elapsed(), 12);
  reportPostTiming(
    () => assert.fail("sink"),
    () => {
      throw new Error("build");
    },
  );
});

test("only a sent video inside its resend deadline is watched for a receipt", () => {
  const record = (retryAt: number | null | undefined, state = "publishing") =>
    ({ state, videoPost: { operation: { retryAt } } }) as unknown as MediaRecord;
  assert.equal(videoAwaitsReceipt(record(2000), 1000), true);
  assert.equal(videoAwaitsReceipt(record(2000), 2000), false);
  assert.equal(videoAwaitsReceipt(record(null), 1000), false);
  assert.equal(videoAwaitsReceipt(record(undefined), 1000), false);
  assert.equal(videoAwaitsReceipt(record(2000, "withdrawn"), 1000), false);
  assert.equal(videoAwaitsReceipt({ state: "publishing" } as MediaRecord, 1000), false);
});
