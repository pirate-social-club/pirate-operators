// A refusal or a lost connection once ended posting until somebody restarted
// the service. Each of these songs has to post without that.
import assert from "node:assert/strict";
import test from "node:test";
import { collectorSongService } from "./fixtures/web2-collector-song-service.ts";

test("a song posts after the managed service refused one poll", { timeout: 240_000 }, async t => {
  const { state, until, start, post, close } = await collectorSongService(t);
  start();
  await until("polls", () => state.polls >= 3);
  let refused = 0;
  state.refuse = request => request.url.endsWith("/collect") && !request.url.includes("/challenge/") && !refused++
    ? new Response(null, { status: 403 }) : undefined;
  await until("a second exchange", () => state.exchanges >= 2);
  await post();
  assert.equal(refused > 0, true);
  assert.deepEqual(state.reasons, ["application_ended_collector_unavailable_403"]);
  await close();
});

test("a song posts after the managed service refused one answer", { timeout: 240_000 }, async t => {
  const { state, start, post, close } = await collectorSongService(t);
  let refused = 0;
  state.refuse = request => /\/(?:answer|upload)\//.test(request.url) && !request.url.includes("/challenge/") && !refused++
    ? new Response(null, { status: 403 }) : undefined;
  start();
  await post();
  assert.equal(refused > 0, true);
  assert(state.exchanges >= 2);
  assert.deepEqual(state.reasons, ["application_ended_collector_answer_failed_403"]);
  await close();
});

test("a song posts although the connection was cut in the middle", { timeout: 240_000 }, async t => {
  const { state, until, start, cut, post, close } = await collectorSongService(t);
  let answers = 0;
  state.refuse = request => {
    if (/\/answer\//.test(request.url) && !request.url.includes("/challenge/") && ++answers === 2) cut();
    return undefined;
  };
  start();
  const posting = post();
  await Promise.race([posting, until("a second exchange", () => state.exchanges >= 2)]);
  await posting;
  assert(state.exchanges >= 2 && answers > 2);
  await close();
});
