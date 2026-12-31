// An application that was started without the way back to the service answers
// 404. Collection then waits, and nothing that the owner does may wait with it.
import assert from "node:assert/strict";
import test from "node:test";
import { collectorSongService } from "./fixtures/web2-collector-song-service.ts";

for (const [connected, name] of [
  ["none", "neither side of the application"],
  ["startup", "only the application's entrance"],
] as const) test("a change goes through at once while " + name + " can reach the service", { timeout: 240_000 }, async t => {
  const { state, until, start, change, handover, close } = await collectorSongService(t, { connected });
  start();
  await until("the reason", () => state.reasons.length > 0);
  // Again beside a repeated attempt, and after another service took over.
  for (const after of [async () => {}, () => until("another attempt", () => state.exchanges >= 2), handover]) {
    await after();
    const began = performance.now();
    assert.equal(await change(async () => "changed"), "changed");
    assert(performance.now() - began < 10_000);
  }
  assert.deepEqual([...new Set(state.reasons)], ["application_ended_collector_not_connected"]);
  assert.equal(state.polls, 0);
  await close();
});
