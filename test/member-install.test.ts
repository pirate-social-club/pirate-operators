// A requested member page must never fall back to a listener, use an
// unapproved host, key or release, or lose its origins before registration.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

test("first named installation uses the approved member packer even with a leading dash", async t => {
  const run = await lowPortNamespace(t, 120000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  const result = await run(80, join(import.meta.dirname, "fixtures/member-packer.ts"));
  assert(result.rootCid && result.budget.withinBudget && result.budget.withinBudgetWithChecker);
  t.diagnostic(JSON.stringify(result));
});

test("primary registration retains only approved page origins without hosted allocation", async t => {
  const run = await lowPortNamespace(t, 120000);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/member-registration.ts")),
    ["closed", "pinned", "prepared", "reopened"]);
});

test("a broken publication journal preserves the approved primary and paired owner on restart", async t => {
  const run = await lowPortNamespace(t, 120000, true);
  if (!run) return t.skip("this host does not allow a private network namespace");
  assert.deepEqual(await run(80, join(import.meta.dirname, "fixtures/member-registration.ts"), "restart"),
    ["closed", "pinned", "prepared", "reopened", "approved", "primary and paired owner", "missing page refused"]);
});

test("installed member Publish and renewal read the approved primary over loopback HTTPS", async t => {
  const run = await lowPortNamespace(t, 120000, true);
  if (!run) return t.skip("this host does not allow a private network namespace");
  const results = await run(80, join(import.meta.dirname, "fixtures/member-registration.ts"), "publish");
  assert.deepEqual(results, ["closed", "pinned", "prepared", "reopened", "approved",
    "ordinary CA", "published", "changed leaf refused", "wrong installation refused", "missing approval refused", "renewed",
    "next release published"]);
  t.diagnostic(JSON.stringify(results));
});
