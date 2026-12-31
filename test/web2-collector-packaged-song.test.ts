// The other songs run the application's code in this process. Only here do its
// own bundle, the launcher's configuration and the server's workerd meet.
import assert from "node:assert/strict";
import test from "node:test";
import { runFolder } from "./fixtures/run-folder.ts";
import { packagedApplication, packagedStorage, releaseWorkerd } from "./fixtures/web2-collector-packaged.ts";
import { collectorSongService } from "./fixtures/web2-collector-song-service.ts";

for (const updated of [false, true]) test("the packaged application posts across a handover and after a refused answer" +
  (updated ? ", on a site after a finished update" : ""), { timeout: 420_000 }, async t => {
  const workerd = await releaseWorkerd();
  process.env.TMPDIR = runFolder;
  const runtime = packagedStorage();
  t.after(() => runtime.dispose());
  const { state, until, start, handover, post, close } = await collectorSongService(t,
    { runtime, updated, application: packagedApplication(workerd, runtime) });
  start();
  await until("polls of the first service", () => state.polls >= 3);
  await handover();
  const { polls } = state;
  await until("polls of the permanent service", () => state.polls >= polls + 3);
  await post();
  assert.deepEqual(state.reasons, []);

  let refused = 0;
  state.refuse = request => /\/(?:answer|upload)\//.test(request.url) && !request.url.includes("/challenge/") && !refused++
    ? new Response(null, { status: 403 }) : undefined;
  await post();
  assert(refused > 0);
  assert.deepEqual(state.reasons, ["application_ended_collector_answer_failed_403"]);
  await close();
});
