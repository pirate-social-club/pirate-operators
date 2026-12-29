import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

test("a phone opens a packed name, signs in, posts across an outage, plays both posts and signs out",
  { timeout: 360000 }, async t => {
    const run = await lowPortNamespace(t, 350000, true);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const result = await run(80, join(import.meta.dirname, "fixtures/member-path.ts"));
    t.diagnostic(JSON.stringify(result));
    assert(result.proofs > 0 && result.outageMs >= 20000 && result.refusals > 0);
    assert.deepEqual(result.posts, { songs: 1, videos: 1 });
    assert(result.audio > 10 && result.video > 2 && result.signedOut);
  });

for (const feature of ["live", "all"]) test("an approved named phone page keeps its first verified upvote across a store restart with " + feature,
  { timeout: 360000 }, async t => {
    const run = await lowPortNamespace(t, 350000, true);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const report = await run(80, "--test", "--test-reporter=tap", `--test-name-pattern=with ${feature}$`,
      join(import.meta.dirname, "fixtures/member-vote.ts"));
    t.diagnostic(report);
    assert.match(report, /^# pass 1$/m);
  });

test("Linux discussion preserves enrollment and receipts through restart and a generation change",
  { timeout: 240000 }, async t => {
    const run = await lowPortNamespace(t, 230000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const report = await run(80, "--test", "--test-reporter=tap", join(import.meta.dirname, "fixtures/linux-song-engagement.ts"));
    t.diagnostic(report);
    assert.match(report, /^# pass 1$/m);
  });
