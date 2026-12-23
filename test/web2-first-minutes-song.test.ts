// A song posted right after setup, while the registration is in a block that
// is not safe yet.
//
// Ways this can fail:
// - the post is refused, so the author has to come back and post again;
// - the job gives up while it waits, or its queue message is used up and
//   nothing starts it afterwards;
// - something is sent, uploaded or pinned before the block is safe;
// - the author reads "Publishing" for minutes and is not told what it waits for,
//   or still reads it after the wait is over;
// - the song is posted twice;
// - the owner's last approval changes the settings before the song has started,
//   and it stays in processing for ever, or its author cannot post it again.
import assert from "node:assert/strict";
import test from "node:test";
import { communityScheduled } from "../services/community-application.ts";
import { loadJob, type PublicationJob } from "../packages/community/publication-store.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const saved = async (db: D1Database, id: string) =>
  await loadJob(db, id) as PublicationJob & { attempts: number; error_code: string | null };

test("a song posted before the registration is safe says what it waits for and appears by itself", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db } = f.application, { chain } = f;
  const sent: string[] = [], queue = env.JOBS;
  env.JOBS = { send: async (job: { jobId: string }) => { sent.push(job.jobId); } } as unknown as typeof queue;
  await chain.holdSafe(BigInt(chain.enrolled.receipt.blockNumber) - 1n);

  const author = await f.login();
  assert.equal(author.session.publisher, true, "the owner may post at once");
  const before = { ...f.effects };
  const answer = async (id: string) => {
    const response = await f.application.fetch(`/api/jobs/${id}`, { headers: { cookie: author.cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { phase: string; errorCode: string | null; resumable: boolean };
  };
  const posts = async () => {
    const response = await f.application.fetch("/api/feed");
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { posts: unknown[] }).posts.length;
  };

  let waited = false;
  const song = await f.publish(author, {
    async deliver(id, run) {
      if (!waited) {
        waited = true;
        assert.deepEqual(sent, [id], "the post started one job");
        const first = await saved(db, id);
        // More deliveries than the installed queue makes for one message.
        for (let n = 0; n < 6; n++) await run();
        await assert.rejects(communityScheduled(env), /community_registration_confirming/);
        const held = await saved(db, id);
        assert.deepEqual([held.phase, held.attempts, held.error_code], [first.phase, 0, null]);
        assert.deepEqual(f.effects, before, "nothing was sent, uploaded or pinned");
        const view = await answer(id);
        assert.deepEqual([view.phase, view.errorCode, view.resumable],
          [first.phase, "community_registration_confirming", false]);
        assert.equal(await posts(), 0);

        // The block becomes safe. The queue message is gone: only the site's own
        // minute tick is left to start the song.
        chain.releaseSafe();
        sent.length = 0;
        assert.notEqual((await answer(id)).errorCode, "community_registration_confirming", "it no longer waits for the block");
        await communityScheduled(env);
        assert.deepEqual(sent, [id], "the tick starts the waiting song");
      }
      await run();
      assert.notEqual((await answer(id)).errorCode, "community_registration_confirming");
    },
  });
  assert.equal(waited, true);
  assert.equal(song.job.phase, "published");
  assert.equal(f.effects.broadcasts - before.broadcasts, 1, "posted once");
  assert.equal(f.effects.catalogUploads - before.catalogUploads, 1);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM media_submissions").first<number>("n");
  assert.equal(count, 1, "nobody posted a second time");
  await f.assertPublicSong(song);
});

test("a song posted before the owner's last approval ends with a reason and can be posted again", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { db } = f.application, { chain } = f;
  await chain.holdSafe(BigInt(chain.enrolled.receipt.blockNumber) - 1n);
  const author = await f.login(), before = { ...f.effects };

  let early = "", rounds = 0;
  await assert.rejects(f.publish(author, {
    async deliver(id, run) {
      if (!early) {
        early = id;
        await run();
        assert.equal((await saved(db, id)).attempts, 0, "it waits for the block");
        // The approval changes the configuration. Then both become safe.
        await chain.nextRevision();
        chain.releaseSafe();
      }
      rounds++;
      await run();
    },
  }), "it is not published");
  assert.equal(rounds, 1, "it ends at the first look");
  const told = await f.application.fetch(`/api/jobs/${early}`, { headers: { cookie: author.cookie } });
  assert.equal(told.status, 200, await told.clone().text());
  const { phase, errorCode, resumable } = await told.json() as Record<string, unknown>;
  // The page tells the author why, and offers Start again, for this very code.
  assert.deepEqual([phase, errorCode, resumable], ["failed", "publication_configuration_outdated", false]);
  assert.deepEqual(f.effects, before, "nothing was sent, uploaded or pinned for it");
  const open = await db.prepare("SELECT COUNT(*) AS n FROM external_operations WHERE job_id=? AND status NOT IN ('confirmed','failed')")
    .bind(early).first<number>("n");
  assert.equal(open, 0, "nothing of it stays open");

  const again = await f.publish(author);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, early);
  assert.equal(f.effects.broadcasts - before.broadcasts, 1, "only the second one is on the chain");
  await f.assertPublicSong(again);
});
