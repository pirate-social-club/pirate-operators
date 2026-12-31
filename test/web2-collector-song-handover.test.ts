// Every setup ends like this: the service that installed the site stops, the
// permanent one starts beside the same running application, and then the first
// song arrives. Nothing may still count as the first service's own work.
import assert from "node:assert/strict";
import test from "node:test";
import { collectorSongService } from "./fixtures/web2-collector-song-service.ts";

test("the first song posts after setup's service handed over to the permanent one", { timeout: 240_000 }, async t => {
  const { state, until, start, handover, post, close } = await collectorSongService(t);
  start();
  await until("polls of the first service", () => state.polls >= 3);
  await handover();
  const { polls } = state;
  await until("polls of the permanent service", () => state.polls >= polls + 3);
  await post();
  assert.equal(state.exchanges, 2);
  assert.deepEqual(state.reasons, []);
  await close();
});

test("the first song posts although setup's service stopped before it ever collected", { timeout: 240_000 }, async t => {
  const { state, handover, post, close } = await collectorSongService(t);
  await handover();
  await post();
  assert.equal(state.exchanges, 1);
  assert.deepEqual(state.reasons, []);
  await close();
});
