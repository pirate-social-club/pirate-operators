import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

test("packed named Live chat crosses the phone entrance with one room and a manual retry", { timeout: 240000 }, async t => {
  const run = await lowPortNamespace(t, 230000, true);
  if (!run) return t.skip("this host does not allow a private network namespace");
  const result = await run(80, join(import.meta.dirname, "fixtures/member-chat.ts"));
  t.diagnostic(JSON.stringify(result));
  assert.deepEqual(result.posts, ["host", "member", "member"]);
  assert.equal(result.ids, 2);
  assert.ok(result.deltas > 0 && result.ended && result.replay);
});
