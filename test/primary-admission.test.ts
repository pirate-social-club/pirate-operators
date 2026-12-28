// The real listener could open on a stale marker, proxy a different question,
// accept a foreign key, lose an approval on interruption or replay one on return.
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

test("primary admission survives a restart and closes on a move or rollback", { timeout: 60000 }, async t => {
  const run = await lowPortNamespace(t, 50000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts")),
    ["prepared", "challenge", "approved", "restart", "moved", "reapproved", "rollback refused"]);
});

test("the approval watcher cancels a forwarded upload and reopens a fresh phone pool", { timeout: 60000 }, async t => {
  const run = await lowPortNamespace(t, 50000, true);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), "phone-watch"),
    ["prepared", "closed", "cancelled", "reopened"]);
});

for (const mode of ["funded", "unfunded", "recovery"]) {
  test("primary listener uses current proof and durable delivery for " + mode, { timeout: 60000 }, async t => {
    const run = await lowPortNamespace(t, 50000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), mode),
      mode === "recovery" ? ["prepared", "recovered", "read retried", "closed"] :
        ["prepared", "installed", "registered", "opened", "stopped polling"]);
  });
}

test("primary Handshake upgrade and rollback finish through the admitted listener", { timeout: 60000 }, async t => {
  const run = await lowPortNamespace(t, 50000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), "upgrade"),
    ["prepared", "upgraded", "repeated", "rolled back", "wrong leaf refused",
      "cleanup ordinary", "cleanup primary", "cleanup wrong leaf", "cleanup low space"]);
});

for (const mode of ["matching", "newer", "changed", "interrupted", "delayed"]) {
  test("the paired Wizard checks restored status and waits for member access: " + mode, { timeout: 60000 }, async t => {
    const run = await lowPortNamespace(t, 50000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), mode),
      ["prepared", "closed", "requested", "opened", "local restart"]);
  });
}

for (const mode of ["move", "outdated", "lost"]) {
  test("the paired Wizard replaces a saved approval after a move: " + mode, { timeout: 60000 }, async t => {
    const run = await lowPortNamespace(t, 50000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), mode),
      ["prepared", "closed", "requested", "opened", "local restart"]);
  });
}

for (const mode of ["return", "current", "blocked", "first", "slow", "sent", "covered", "advanced",
  "return-write", "unsent-write", "archive-write", "initial-write", "replay-older",
  "read-status", "read-deferred", "read-current"]) {
  test("paired primary recovery across installation and interrupted delivery: " + mode, { timeout: 60000 }, async t => {
    const run = await lowPortNamespace(t, 50000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), mode),
      ["prepared", "closed", "requested", "opened", "local restart"]);
  });
}

// A failed save can shorten Retry-After, delay another item or lose the new
// deadline on reopen. Compare all wakeups, including the first one due.
test("primary retry honors a returned deadline across a transient write failure", { timeout: 60000 }, async t => {
  const run = await lowPortNamespace(t, 50000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/primary-admission.ts"), "retry-clock"),
    ["prepared", "unsaved 0", "delay 120000", "independent 1", "30000 posts 1 saved 120000",
      "119999 posts 1", "120000 posts 2", "reopened 180000", "299999 posts 2", "300000 posts 3"]);
});
