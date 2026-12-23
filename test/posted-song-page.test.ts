// What the page shows for a song from its confirmed receipt on, from the
// server's own answers and not from invented ones.
//
// Ways this can fail:
// - the page refuses an answer that says "posted", so that every read errors;
// - it says posted before the receipt, when the server leaves the field out;
// - between the receipt and the catalogue entry it shows a spinner, a failure
//   or a link, offers a resume, or sends something;
// - the link does not appear once the community lists the song.
import assert from "node:assert/strict";
import test from "node:test";
import { songPosted } from "../apps/web/src/media/reference/src/features/posts/song-submission/song-failure.ts";
import { page } from "./fixtures/song-page.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

interface Answer { phase: string; posted?: unknown; errorCode: string | null; resumable: boolean }

test("the page says posted from the confirmed receipt on, and links the song once it is listed", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db } = f.application, author = await f.login(), transport = env.CATALOG_TRANSPORT!;
  const answer = async (jobId: string) =>
    await (await f.application.fetch(`/api/jobs/${jobId}`, { headers: { cookie: author.cookie } })).json() as Answer;
  // One page, held open from the first read to the last.
  let held: Awaited<ReturnType<typeof page>> | undefined, submissionId = "";
  const open = async (jobId: string) => {
    if (held) return held;
    submissionId = (await db.prepare("SELECT submission_id FROM publication_jobs WHERE job_id=?")
      .bind(jobId).first<string>("submission_id"))!;
    // With a job, the page checks its saved recording only against itself.
    return held = await page(f, author, { jobId, submissionId, audio: new Uint8Array(417) });
  };
  const posted = () => ({ status: "processing", submissionId, phase: "publish", reasonCode: "publication_posted" });
  const seen = { before: 0, open: 0 };

  const song = await f.publish(author, {
    async deliver(jobId, run) {
      const now = await answer(jobId), { controller } = await open(jobId), view = await controller.observe();
      if (!("posted" in now)) {
        seen.before++;
        assert.equal(songPosted(view), false, `${now.phase}: not posted before the receipt`);
        assert.notEqual(view.status, "published", now.phase);
        return run();
      }
      // The whole view: it carries no link and nothing to resume.
      assert.deepEqual(view, posted(), now.phase);
      if (now.phase !== "catalog_confirm" || seen.open) return run();
      seen.open++;
      // The catalogue entry fails once. The server then answers "uncertain",
      // and the page still says posted.
      env.CATALOG_TRANSPORT = async () => { throw new Error("connection lost"); };
      await run().finally(() => { env.CATALOG_TRANSPORT = transport; });
      const after = await answer(jobId);
      assert.deepEqual([after.phase, after.posted, after.errorCode], ["uncertain", true, "catalog_pending"], "the case this test is about");
      assert.deepEqual(await controller.observe(), posted());
      await assert.rejects(controller.resume(), /cannot be resumed/);
    },
  });
  assert.ok(seen.before > 0 && seen.open === 1, JSON.stringify(seen));

  const { controller, asked } = await open(song.jobId), view = await controller.observe();
  assert.equal(view.status, "published");
  const postId = await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
    .bind(submissionId).first<string>("post_id");
  assert.equal(view.status === "published" && view.postHref, `/#song-${postId}`);
  assert.deepEqual(asked.filter((line) => !line.startsWith("GET ")), [], "the page sends nothing for it");
});
