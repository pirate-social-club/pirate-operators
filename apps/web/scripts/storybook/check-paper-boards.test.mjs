import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkBoards, readBoards, readCatalog, readStoryFile, storyDirectories } from "./check-paper-boards.mjs";

const known = { catalog: new Map([["Wallet/Flows/Send", new Set(["Sending"])]]) };
const board = (extra) => ({
  id: "1-0",
  board: "Flows/Wallet/Send",
  status: "matches",
  stories: ["Wallet/Flows/Send#Sending"],
  ...extra,
});
const fails = (entry, expected) => assert.match(checkBoards([entry], known).join("\n"), expected);

test("reads the meta title, and counts stories but not exported data", () => {
  const found = readStoryFile(
    "a.stories.tsx",
    `const song = { title: "Harbor Lights" };
     const meta = { title: "Community/Parts/Song" } satisfies Meta;
     export default meta;
     export const SONGS = [song];
     export const LIMIT = 3;
     export const Playing: Story = {};
     export const Paused = () => null;
     export const Passed = verdict("passed");
     export function Stopped() { return null; }`,
  );
  assert.deepEqual(found, {
    title: "Community/Parts/Song",
    stories: ["Playing", "Paused", "Passed", "Stopped"],
  });
});

test("a listed story that exists passes", () => {
  assert.deepEqual(checkBoards([board()], known), []);
});

test("a missing or renamed story fails", () => {
  fails(board({ stories: ["Wallet/Flows/Gone#Sending"] }), /no story file is titled/);
  fails(board({ stories: ["Wallet/Flows/Send#Renamed"] }), /has no story Renamed/);
  fails(board({ stories: ["Wallet/Flows/Send"] }), /does not say which story/);
});

test("an empty list fails", () => {
  assert.match(checkBoards([], known)[0], /empty/);
  assert.match(checkBoards(undefined, known)[0], /empty/);
});

test("a status that is unknown or lacks what it needs fails", () => {
  fails(board({ status: "done" }), /unknown status/);
  fails(board({ status: "differs" }), /needs a note/);
  fails(board({ status: "differs", note: "  " }), /needs a note/);
  fails(board({ status: "differs", note: "x", stories: [] }), /needs a story/);
  fails(board({ status: "waiting for launch" }), /needs a note/);
  fails(board({ stories: [] }), /needs a story/);
  fails(board({ status: "no story yet" }), /cannot list a story/);
  fails(board({ id: "not a node" }), /node id/);
  fails(board({ storys: [] }), /unknown field/);
  assert.match(checkBoards([board(), board()], known).join(), /listed twice/);
});

test("a missing feature is named, and never on a board that matches", () => {
  const lacks = { status: "missing feature", missing: ["comments"] };
  assert.deepEqual(checkBoards([board(lacks)], known), []);
  assert.deepEqual(checkBoards([board({ ...lacks, stories: [] })], known), []);
  assert.deepEqual(checkBoards([board({ status: "differs", note: "x", missing: ["comments"] })], known), []);
  fails(board({ status: "missing feature" }), /has to name it/);
  fails(board({ ...lacks, missing: [] }), /not a list of features/);
  fails(board({ ...lacks, missing: "comments" }), /not a list of features/);
  fails(board({ ...lacks, missing: [" "] }), /not a list of features/);
  fails(board({ missing: ["comments"] }), /does not match/);
  assert.deepEqual(checkBoards([board({ later: ["comments"] })], known), []);
  fails(board({ later: [] }), /later is not a list of features/);
});

test("a story file that cannot be read fails", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "boards-"));
  t.after(() => rmSync(directory, { recursive: true }));
  writeFileSync(join(directory, "broken.stories.tsx"), "export default { title: ;");
  writeFileSync(join(directory, "computed.stories.tsx"), "export default { title: name };");
  const read = readCatalog([directory]);
  assert.equal(read.unreadable.length, 2);
  assert.match(checkBoards([board()], { ...known, unreadable: read.unreadable }).join("\n"), /cannot read/);
});

test("the board map names only stories that exist", () => {
  assert.deepEqual(checkBoards(readBoards(), readCatalog(storyDirectories)), []);
});
