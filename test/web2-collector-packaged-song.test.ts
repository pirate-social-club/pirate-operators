// The other songs run the application's code in this process. Only here do its
// own bundle, the launcher's configuration and the server's workerd meet.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runFolder } from "./fixtures/run-folder.ts";
import { packagedApplication, packagedStorage, releaseWorkerd } from "./fixtures/web2-collector-packaged.ts";
import { collectorSongService } from "./fixtures/web2-collector-song-service.ts";

// The fixture's host admission is signed for 180 seconds. On a busy computer two
// songs do not fit into that, so each has its own server.
async function packaged(t: TestContext, updated: boolean, mailboxLeadMs = 0) {
  const workerd = await releaseWorkerd();
  process.env.TMPDIR = runFolder;
  const runtime = packagedStorage();
  let service: Awaited<ReturnType<typeof collectorSongService>> | undefined;
  t.after(async () => {
    await service?.close().catch(() => {});
    await runtime.dispose();
  });
  service = await collectorSongService(t, { runtime, updated, mailboxLeadMs, application: packagedApplication(workerd, runtime) });
  return service;
}

for (const [updated, site] of [[false, ""], [true, ", on a site after a finished update"]] as const) {
test("the packaged application posts after a handover to the permanent service" + site, { timeout: 240_000 }, async t => {
  const { state, until, start, handover, post, close } = await packaged(t, updated);
  start();
  await until("polls of the first service", () => state.polls >= 3);
  await handover();
  const { polls } = state;
  await until("polls of the permanent service", () => state.polls >= polls + 3);
  await post();
  assert.deepEqual(state.reasons, []);
  await close();
});

test("the packaged application posts after a refused answer" + site, { timeout: 240_000 }, async t => {
  const { state, start, post, close } = await packaged(t, updated);
  let refused = 0;
  state.refuse = request => /\/(?:answer|upload)\//.test(request.url) && !request.url.includes("/challenge/") && !refused++
    ? new Response(null, { status: 403 }) : undefined;
  start();
  await post();
  assert(refused > 0);
  assert.deepEqual(state.reasons, ["application_ended_collector_answer_failed_403"]);
  await close();
});
}

test("the packaged application publishes once with the Mailbox 100 ms ahead", { timeout: 240_000 }, async t => {
  const { state, start, post, close } = await packaged(t, false, 100);
  start();
  await post();
  assert.deepEqual(state.reasons, []);
  await close();
});
