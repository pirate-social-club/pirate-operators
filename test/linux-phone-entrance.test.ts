import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

test("one primary and anonymous phone entrance orders, renews, reports failure and reuses its IP certificate",
  { timeout: 100000 }, async t => {
    const run = await lowPortNamespace(t, 90000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const { large, audience, metrics, ...result } = await run(80, join(import.meta.dirname, "fixtures/phone-entrance.ts"));
    assert.deepEqual(result, { issued: 2, challenges: 2, persisted: true });
    t.diagnostic("Phone transfer " + JSON.stringify(metrics));
    t.diagnostic(JSON.stringify(result));
    t.diagnostic(JSON.stringify({ large, audience }));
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
