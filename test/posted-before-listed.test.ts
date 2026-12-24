// "Posted" and shown as soon as the chain has the post, from the server's own answers.
//
// Ways this can fail:
// - the author reads it before the receipt is confirmed;
// - it goes away again while the catalogue entry is open or has failed once;
// - the community does not show the song until its catalogue entry is closed.
import assert from "node:assert/strict";
import test from "node:test";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

interface Answer { phase: string; posted?: unknown; errorCode: string | null; resumable: boolean }

test("a song reads as posted and is shown from its confirmed receipt on", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db } = f.application, author = await f.login(), transport = env.CATALOG_TRANSPORT!;
  const confirmed = async (jobId: string) =>
    !!(await db.prepare("SELECT 1 AS yes FROM external_operations WHERE job_id=? AND step='publication' AND status='confirmed'").bind(jobId).first());
  const answer = async (jobId: string) => {
    const response = await f.application.fetch(`/api/jobs/${jobId}`, { headers: { cookie: author.cookie } });
    assert.equal(response.status, 200);
    return await response.json() as Answer;
  };
  const listed = async (jobId: string) => {
    const postId = await db.prepare("SELECT s.post_id FROM media_submissions s JOIN publication_jobs j ON j.submission_id=s.submission_id WHERE j.job_id=?")
      .bind(jobId).first<string>("post_id");
    const response = await f.application.fetch("/api/feed");
    assert.equal(response.status, 200);
    return (await response.json() as { posts: { manifest: { postId: string } }[] }).posts.some((post) => post.manifest.postId === postId);
  };
  const seen = { before: 0, open: 0, failedOnce: 0 };
  const { job, jobId } = await f.publish(author, {
    async deliver(id, run) {
      const now = await answer(id);
      if (!(await confirmed(id))) {
        seen.before++;
        assert.equal("posted" in now, false, `${now.phase}: absent before the receipt`);
        assert.equal(await listed(id), false, `${now.phase}: not shown before the receipt`);
        return run();
      }
      assert.equal(now.posted, true, `${now.phase}: stays posted`);
      if (now.phase !== "catalog_confirm" || seen.failedOnce) return run();
      seen.open++;
      assert.equal(await listed(id), true, "shown while its catalogue entry is open");
      env.CATALOG_TRANSPORT = async () => { throw new Error("connection lost"); };
      await run().finally(() => { env.CATALOG_TRANSPORT = transport; });
      const after = await answer(id);
      assert.deepEqual([after.phase, after.posted, after.errorCode], ["uncertain", true, "catalog_pending"]);
      assert.equal(await listed(id), true, "still shown after a failure");
      seen.failedOnce++;
    },
  });
  assert.ok(seen.before > 0 && seen.open === 1 && seen.failedOnce === 1, JSON.stringify(seen));
  assert.equal(job.phase, "published");
  const end = await answer(jobId);
  assert.deepEqual([end.phase, end.posted, end.errorCode], ["published", true, null]);
  assert.equal(await listed(jobId), true);
});
