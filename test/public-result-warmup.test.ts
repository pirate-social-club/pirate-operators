import assert from "node:assert/strict";
import test from "node:test";
import { warmPublicResults } from "../services/public-result-warmup.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("one tick asks at once and after 30 s, and ends only when the refreshes have", async () => {
  const asked: string[] = [],
    waits: number[] = [];
  let second!: () => void,
    refreshed!: () => void,
    ended = false;
  const tick = warmPublicResults(
    async (path, waitUntil) => {
      asked.push(path);
      if (asked.length === 2) waitUntil(new Promise<void>((done) => { refreshed = done; }));
      return new Response("{}");
    },
    ["/api/feed"],
    (ms) => {
      waits.push(ms);
      return new Promise((done) => { second = done; });
    },
  ).then(() => { ended = true; });
  await settle();
  assert.deepEqual([asked, waits], [["/api/feed"], [30_000]]);
  second();
  await settle();
  assert.equal(asked.length, 2);
  assert.equal(ended, false);
  refreshed();
  await tick;
});

test("a failing answer or refresh does not fail the tick or stop the second round", async () => {
  let asked = 0;
  await warmPublicResults(
    async (_path, waitUntil) => {
      if (++asked === 1) throw new Error("chain unavailable");
      waitUntil(Promise.reject(new Error("still unavailable")));
      return new Response("{}", { status: 503 });
    },
    ["/api/feed"],
    async () => {},
  );
  assert.equal(asked, 2);
});
