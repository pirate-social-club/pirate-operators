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
// - the song is posted twice.
import assert from "node:assert/strict";
import test from "node:test";
import { communityScheduled } from "../services/community-application.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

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
        const first = await loadJob(db, id);
        // More deliveries than the installed queue makes for one message.
        for (let n = 0; n < 6; n++) await run();
        await assert.rejects(communityScheduled(env), /community_registration_confirming/);
        const held = await loadJob(db, id);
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
        assert.equal((await answer(id)).errorCode, null, "it no longer waits for the block");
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
