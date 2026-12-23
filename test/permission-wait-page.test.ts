// What the page does with a song that waits on the publishing permission, from
// the server's own answers and not from invented ones.
//
// Ways this can fail:
// - the page refuses the server's answer, so that every read of the song errors;
// - a waiting song is called failed or already saved, or its reason is lost;
// - the page offers a resume that the server refuses, or gives up its saved
//   copy, after which the same song could be sent a second time.
import assert from "node:assert/strict";
import test from "node:test";
import { songFailureMessage, songPaused, songSaved } from "../apps/web/src/media/reference/src/features/posts/song-submission/song-failure.ts";
import { page } from "./fixtures/song-page.ts";
import { permissionFixture, waitingSong, waitingStates } from "./publication-permission-helpers.ts";

for (const state of waitingStates) {
  const [code, phase] = state;
  test(`the page is right about a song that waits at ${phase} with ${code}`, { timeout: 240_000 }, async (t) => {
    const f = await permissionFixture();
    try {
      const { jobId, submissionId, author, answer } = await waitingSong(t, f, state);
      assert.deepEqual([answer.phase, answer.errorCode, answer.resumable], [phase, code, false], "the case this test is about");

      const app = f.apps[0]!,
        session = (await (await app.call("/api/session", { headers: { cookie: author.cookie } })).json()) as
          { mossAddress: string; csrf: string };
      const { controller, asked, saved } = await page(
        { application: { db: app.f.community.db, fetch: app.call } },
        { cookie: author.cookie, session },
        { jobId, submissionId, audio: new Uint8Array(app.f.managed.audio) },
      );
      const view = await controller.observe();
      assert.equal("submissionId" in view && view.submissionId, submissionId);
      const seen = {
        status: view.status,
        reasonCode: "reasonCode" in view ? view.reasonCode : null,
        failure: songFailureMessage(view),
        saved: songSaved(view),
        paused: songPaused(view),
        resume: await controller.resume().then(() => "taken", (error: Error) => error.message),
      };
      // Printed before it is judged, so that a failing case still says all of it.
      t.diagnostic(`${phase} ${code} ${JSON.stringify(seen)}`);
      assert.deepEqual(seen, {
        status: "processing",
        reasonCode: code,
        failure: null,
        saved: false,
        paused: code === "publication_permission_ended",
        resume: "This job cannot be resumed by this action.",
      });
      await assert.rejects(controller.close(), /has not reached a known closure point/);
      assert.notEqual(saved(), null, "the saved copy stays");
      assert.deepEqual(asked.filter((line) => !line.startsWith("GET ")), [], "the page sends nothing for it");

      // What the server says to a resume that is asked for all the same.
      if (phase === "uncertain") {
        const refused = await author.write(`/api/jobs/${jobId}/resume`, "POST", "{}", { "content-type": "application/json" });
        assert.deepEqual([refused.status, ((await refused.json()) as { error: string }).error], [409, code]);
      }
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });
}
