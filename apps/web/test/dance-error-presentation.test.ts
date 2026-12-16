/** Ways this can fail: a confirmation still in progress reads as a generic
 * failure, an existing pending code loses its retry guidance, or an unrelated
 * refusal is presented as a pending confirmation. */
import assert from "node:assert/strict";
import test from "node:test";
import { danceError } from "../src/dance/presentation.ts";

const waiting =
  "Waiting for chain confirmation. Retry the same decision in a moment.";

for (const code of [
  "dance_chain_time_pending",
  "dance_verdict_finality_pending",
  "dance_canonical_tx_pending",
])
  test(`${code} asks the reviewer to wait for chain confirmation`, () => {
    assert.equal(danceError(new Error(code)), waiting);
  });

test("an unrelated refusal is not presented as a pending confirmation", () => {
  assert.equal(
    danceError(new Error("dance_review_target_mismatch")),
    "Couldn’t check your recording",
  );
});
