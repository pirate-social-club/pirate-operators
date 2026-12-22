import assert from "node:assert/strict";
import test from "node:test";
import { afterStorage, openingScreen, SETUP_STEPS } from "../src/setup/setup-order.ts";

// Ways the step order can fail the operator:
// 1. A later step opens without an accepted Filebase key.
// 2. Storage waits for a domain, which it does not use.
// 3. A reload forgets the saved name and asks for it again.
// 4. Replacing the key asks again for an address that is already settled, or a
//    renamed community skips the page that saves the new name with its domain.

const domains = ["none", "unverified", "verified"] as const;

test("storage follows the name and comes before every address", () => {
  assert.deepEqual([...SETUP_STEPS], ["name", "storage", "addresses", "speech", "approve"]);
});

test("without an accepted key a named setup always opens on storage", () => {
  for (const domain of domains)
    for (const speech of [false, true]) {
      assert.equal(openingScreen({ name: true, storage: false, domain, speech }), "storage");
      assert.equal(openingScreen({ name: false, storage: true, domain, speech }), "name");
    }
});

test("a saved key opens the earliest unfinished step", () => {
  const open = (domain: (typeof domains)[number], speech = false) =>
    openingScreen({ name: true, storage: true, domain, speech });
  assert.equal(open("none"), "addresses");
  assert.equal(open("none", true), "addresses");
  assert.equal(open("unverified", true), "records");
  assert.equal(open("verified"), "speech");
  assert.equal(open("verified", true), "wallet");
});

test("saving a key leads to the address only while the address is not settled", () => {
  assert.equal(afterStorage({ address: false, speech: false }), "addresses");
  assert.equal(afterStorage({ address: false, speech: true }), "addresses");
  assert.equal(afterStorage({ address: true, speech: false }), "speech");
  assert.equal(afterStorage({ address: true, speech: true }), "wallet");
});
