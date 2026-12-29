import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

test("one primary and anonymous phone entrance orders, renews, reports failure and reuses its IP certificate",
  { timeout: 100000 }, async t => {
    const run = await lowPortNamespace(t, 90000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const { large, metrics, ...result } = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"));
    assert.deepEqual(result, { issued: 2, challenges: 2, persisted: true });
    t.diagnostic("Phone transfer " + JSON.stringify(metrics));
    t.diagnostic(JSON.stringify(result));
    t.diagnostic(JSON.stringify({ large }));
  });

test("the phone entrance refuses excess viewers and serves fifty paced Live viewers on time",
  { timeout: 100000 }, async t => {
    const run = await lowPortNamespace(t, 90000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const audience = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "audience");
    t.diagnostic(JSON.stringify({ audience }));
    assert.deepEqual([audience.viewers, audience.pieces], [50, 1000]);
  });

test("paid Live Resume gets one late answer through the phone before the client deadline",
  { timeout: 75000 }, async t => {
    const run = await lowPortNamespace(t, 70000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "resume");
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.state, "live", "Resume lost its response");
    assert.ok(result.elapsed >= 26000 && result.elapsed < 30000);
    assert.deepEqual([result.attempts, result.captures, result.admissions, result.beats], [1, 1, 1, 1]);
    for (const [kind, ms] of Object.entries<number>(result.closed)) {
      const limit = kind === "stuck" ? 30000 : 25000;
      assert.ok(ms >= limit - 500 && ms < limit + 2500, kind + " closed after " + ms + " ms");
    }
  });

test("one Live End waits for a progressing final playlist and reads back the replay",
  { timeout: 60000 }, async t => {
    const run = await lowPortNamespace(t, 55000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "end");
    t.diagnostic(JSON.stringify(result));
    assert.deepEqual(result, { ends: 1, state: "ended", replay: "last piece" });
  });

test("live phone repeats respect ownership, idle time, the total deadline and account capacity",
  { timeout: 30000 }, async t => {
    const run = await lowPortNamespace(t, 25000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "replays");
    assert.deepEqual(result, { stored: 1, bytes: "abcdef" });
  });

test("a lost PUT during repeat authorization restarts only its own upload",
  { timeout: 30000 }, async t => {
    const run = await lowPortNamespace(t, 25000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "restart");
    assert.deepEqual(result, { reservations: 1, stored: 1, seals: 1 });
  });

test("an unknown upload part after a server restart tells old and new pages to restart from byte zero",
  { timeout: 30000 }, async t => {
    const run = await lowPortNamespace(t, 25000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "server-restart");
    assert.deepEqual(result, { reservations: 1, stored: 1, seals: 1 });
  });

test("the Live host finds a place among crawling uploads, which end, while a slow phone gets through",
  { timeout: 60000 }, async t => {
    const run = await lowPortNamespace(t, 55000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"), "places");
    t.diagnostic(JSON.stringify(result));
    assert(result.crawlSeconds < 150 && result.slowPhoneMinutes >= 15);
  });
