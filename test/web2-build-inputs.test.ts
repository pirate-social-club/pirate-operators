import assert from "node:assert/strict";
import test from "node:test";
import { listenerFilesMatch } from "../deploy/linux/web2-build-inputs.ts";

const a = "a".repeat(64), b = "b".repeat(64);
const page = { "wizard/index.html": b, "listener/boot.js": a, "listener/inventory.json": b };
const boot = { path: "boot.js", sha256: a }, inventory = { path: "inventory.json", sha256: b };

// The approver's kit runs the same cases against its two copies of this rule.
test("the list of ENS page files must be exactly the page in the release", () => {
  assert.equal(listenerFilesMatch([inventory, boot], page), true);
  assert.equal(listenerFilesMatch(undefined, { "wizard/index.html": b }), true);
  const wrong: Record<string, unknown> = {
    absent: undefined,
    null: null,
    empty: [],
    "not a list": { 0: boot, 1: inventory, length: 2 },
    "a word": "ab",
    "a file is missing": [boot],
    "another digest": [boot, { ...inventory, sha256: a }],
    "the same path twice": [boot, boot],
    "one file too many": [boot, inventory, { path: "more.js", sha256: a }],
    "a row is null": [boot, null],
    "no path": [boot, { sha256: b }],
    "a digest that is no text": [boot, { path: "inventory.json", sha256: 1 }],
    "a path that leaves the folder": [boot, { path: "../listener/inventory.json", sha256: b }],
    "a path from the root": [boot, { path: "/inventory.json", sha256: b }],
  };
  for (const [name, listed] of Object.entries(wrong)) assert.equal(listenerFilesMatch(listed, page), false, name);
  // Without the page only an absent list is right. An empty one changes the digest.
  for (const listed of [null, [], [boot]]) assert.equal(listenerFilesMatch(listed, { "wizard/index.html": b }), false);
});

test("a member package has independent release pins even when paths coincide", () => {
  const files = { ...page, "member/boot.js": b, "member/inventory.json": a };
  const member = [{ path: "boot.js", sha256: b }, { path: "inventory.json", sha256: a }];
  const matches = (listed: unknown, archive = files) =>
    Reflect.apply(listenerFilesMatch, undefined, [listed, archive, "member"]);
  assert.equal(listenerFilesMatch([inventory, boot], files), true);
  assert.equal(matches(member), true);
  assert.equal(matches([inventory, boot]), false);
  assert.equal(matches(undefined), false);
  assert.equal(matches([member[0], member[0]]), false);
  assert.equal(matches(member, { ...files, "member/boot.js": a }), false);
});
