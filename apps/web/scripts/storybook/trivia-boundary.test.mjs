import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkApp } from "./check-production-imports.mjs";

// The isolated connection stories must stay outside both production graphs.
test("the web catalog, including the connection screens, passes the real entry-point audit", () => {
  const result = checkApp(fileURLToPath(new URL("../../", import.meta.url)));
  assert.deepEqual(result.violations, []);
});
