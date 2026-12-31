// The chain can stay silent or slow for longer than a session may trust its
// last view. Posting then waits, and comes back with the chain.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { collectorSongService } from "./fixtures/web2-collector-song-service.ts";

test("a song posts after the chain was silent for 40 seconds", { timeout: 300_000 }, async t => {
  const { state, until, site, start, post, close } = await collectorSongService(t);
  start();
  await until("polls", () => state.polls >= 3);
  site.chain.delayReplies(120_000);
  await delay(40_000);
  assert(state.reasons.includes("chain_not_answering"), JSON.stringify(state));
  site.chain.delayReplies(0);
  const { polls } = state;
  await until("polls again", () => state.polls > polls + 3);
  await post();
  await close();
});

test("a song posts although the chain is slow at the start", { timeout: 300_000 }, async t => {
  const { state, until, site, start, post, close } = await collectorSongService(t);
  site.chain.delayReplies(8000);
  start();
  await until("a closed answer", () => state.reasons.length > 0);
  assert.equal(state.exchanges, 0);
  site.chain.delayReplies(0);
  await until("polls", () => state.polls >= 3);
  await post();
  await close();
});
