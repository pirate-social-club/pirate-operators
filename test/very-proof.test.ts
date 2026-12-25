import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASE_FIELD,
  SCALAR_FIELD,
  boundSubject,
} from "../packages/rewards/very-proof.ts";
import { proofFixture } from "./very-fixture.ts";

// The asked-for credential must still be valid at this time, rounded up to a second.
const EXPIRES_AT = 1_800_000_000_500;
function boundProof(scope: string, binding: string) {
  const value = JSON.parse(proofFixture(scope, binding));
  value.publicSignals[5] = "1800000001";
  return value;
}

test("Very proof shape and every request-bound signal fail closed", () => {
  const raw = JSON.stringify(boundProof("1000001", "17"));
  assert.equal(boundSubject(raw, "1000001", "17", EXPIRES_AT), "12345");
  for (const index of [0, 1, 3, 4, 5, 8, 9]) {
    const altered = JSON.parse(raw);
    altered.publicSignals[index] = "999";
    assert.throws(() =>
      boundSubject(JSON.stringify(altered), "1000001", "17", EXPIRES_AT),
    );
  }
  for (const subject of [
    "0",
    "01",
    "-1",
    "1.0",
    SCALAR_FIELD.toString(),
    "9".repeat(78),
    4,
  ]) {
    const altered = JSON.parse(raw);
    altered.publicSignals[2] = subject;
    assert.throws(() =>
      boundSubject(JSON.stringify(altered), "1000001", "17", EXPIRES_AT),
    );
  }
  for (const mutate of [
    (v: any) => v.publicSignals.push("1"),
    (v: any) => v.proof.pi_b.pop(),
    (v: any) => v.proof.pi_a.push("1"),
    (v: any) => (v.proof.protocol = "other"),
    (v: any) => (v.proof.curve = "other"),
    (v: any) => (v.extra = true),
    (v: any) => (v.publicSignals[7] = "2"),
  ]) {
    const altered = JSON.parse(raw);
    mutate(altered);
    assert.throws(() =>
      boundSubject(JSON.stringify(altered), "1000001", "17", EXPIRES_AT),
    );
  }
});

test("proof coordinates use the base field; signals use the scalar field", () => {
  const proof = boundProof("1000001", "17");
  proof.proof.pi_a[0] = SCALAR_FIELD.toString();
  assert.equal(
    boundSubject(JSON.stringify(proof), "1000001", "17", EXPIRES_AT),
    "12345",
  );
  proof.proof.pi_a[0] = BASE_FIELD.toString();
  assert.throws(() =>
    boundSubject(JSON.stringify(proof), "1000001", "17", EXPIRES_AT),
  );
  assert.throws(() =>
    boundSubject(" ".repeat(1_048_577), "1000001", "17", EXPIRES_AT),
  );
});
