// What the page shows for a song from its confirmed receipt on, from the
// server's own answers and not from invented ones.
//
// Ways this can fail:
// - the page refuses an answer that says "posted", so that every read errors;
// - it says posted before the receipt, when the server leaves the field out;
// - between the receipt and the catalogue entry it shows a spinner or a failure,
//   offers a resume, or sends something;
// - the link is there before the community lists the song, or is missing or goes
//   away once it does.
import assert from "node:assert/strict";
import test from "node:test";
import { songSaved } from "../apps/web/src/media/reference/src/features/posts/song-submission/song-failure.ts";
import { page } from "./fixtures/song-page.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

interface Answer { phase: string; posted?: unknown; errorCode: string | null; resumable: boolean }

// Changed: the community now lists a posted song while its catalogue entry is still
// open. So the link is there then, and no longer waits for the end of the job.
test("the page says posted from the confirmed receipt on, and links the song as soon as it is listed", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db } = f.application, author = await f.login(), transport = env.CATALOG_TRANSPORT!;
  const answer = async (jobId: string) =>
    await (await f.application.fetch(`/api/jobs/${jobId}`, { headers: { cookie: author.cookie } })).json() as Answer;
  // One page, held open from the first read to the last.
  let held: Awaited<ReturnType<typeof page>> | undefined, submissionId = "", postId = "";
  const open = async (jobId: string) => {
    if (held) return held;
    submissionId = (await db.prepare("SELECT submission_id FROM publication_jobs WHERE job_id=?")
      .bind(jobId).first<string>("submission_id"))!;
    postId = (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId).first<string>("post_id"))!;
    // With a job, the page checks its saved recording only against itself.
    return held = await page(f, author, { jobId, submissionId, audio: new Uint8Array(417) });
  };
  const posted = () => ({ status: "processing", submissionId, phase: "publish", reasonCode: "publication_posted" });
  const linked = () => ({ status: "published", submissionId, postId, postHref: `/#song-${postId}` });
  const listed = async () => (await (await f.application.fetch("/api/feed")).json() as { posts: { manifest: { postId: string } }[] })
    .posts.some((post) => post.manifest.postId === postId);
  const seen = { before: 0, open: 0 };

  const song = await f.publish(author, {
    async deliver(jobId, run) {
      const now = await answer(jobId), { controller } = await open(jobId), view = await controller.observe();
      if (!("posted" in now)) {
        seen.before++;
        assert.equal(songSaved(view), false, `${now.phase}: not posted before the receipt`);
        assert.notEqual(view.status, "published", now.phase);
        return run();
      }
      // The whole view: nothing to resume, and a link only to a song that is listed.
      assert.deepEqual(view, view.status === "published" ? linked() : posted(), now.phase);
      if (view.status === "published") assert.equal(await listed(), true, now.phase);
      if (now.phase !== "catalog_confirm" || seen.open) return run();
      seen.open++;
      assert.deepEqual(view, linked(), "the link does not wait for the catalogue entry");
      // The continuing page follows the catalogue as well as keeping the
      // verified link. A one-off receipt above stays usable on its own.
      const watching = await controller.source().refresh();
      assert.ok(watching?.status === "processing");
      assert.equal(watching.postHref, linked().postHref);
      assert.equal(watching.steps?.find(step => step.key === "publishing")?.state, "current");
      // The catalogue entry fails once. The server then answers "uncertain",
      // and the page keeps the link.
      env.CATALOG_TRANSPORT = async () => { throw new Error("connection lost"); };
      await run().finally(() => { env.CATALOG_TRANSPORT = transport; });
      const after = await answer(jobId);
      assert.deepEqual([after.phase, after.posted, after.errorCode], ["uncertain", true, "catalog_pending"], "the case this test is about");
      assert.deepEqual(await controller.observe(), linked());
      const paused = await controller.source().refresh();
      assert.ok(paused?.status === "processing");
      assert.equal(paused.postHref, linked().postHref);
      assert.equal(paused.steps?.find(step => step.key === "publishing")?.state, "current");
      await assert.rejects(controller.resume(), /cannot be resumed/);
      // A catalogue outage cannot keep the author in the form forever.
      await db.prepare("UPDATE external_operations SET completed_at=? WHERE job_id=? AND step='publication'")
        .bind(Date.now() - 61_000, jobId).run();
      const reopened = await page(f, author, { jobId, submissionId, audio: new Uint8Array(417) });
      assert.deepEqual(await reopened.controller.source().refresh(), linked());
    },
  });
  assert.ok(seen.before > 0 && seen.open === 1, JSON.stringify(seen));

  const { controller, asked } = await open(song.jobId), view = await controller.observe();
  assert.deepEqual(view, linked());
  assert.deepEqual(asked.filter((line) => !line.startsWith("GET ")), [], "the page sends nothing for it");
});
