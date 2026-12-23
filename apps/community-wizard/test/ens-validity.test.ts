import assert from "node:assert/strict";
import test from "node:test";
import { ensValidity } from "../src/setup/ens-mirror-model.ts";

test("the ENS validity text warns from three days down and never promises too much", () => {
  const hour = 3600;
  const cases: [number, string, boolean][] = [
    [167 * hour, "Valid for 6 more days", false],
    [72 * hour, "Valid for 3 more days", false],
    [72 * hour - 1, "This name stops working in 2 days if it is not renewed.", true],
    [24 * hour, "This name stops working in 1 day if it is not renewed.", true],
    [24 * hour - 1, "This name stops working in 23 hours if it is not renewed.", true],
    [90, "This name stops working in 1 hour if it is not renewed.", true],
    [0, "This name may have stopped working.", true],
  ];
  for (const [seconds, text, urgent] of cases) assert.deepEqual(ensValidity(seconds), { text, urgent });
  assert.equal(ensValidity(undefined), undefined);
});
