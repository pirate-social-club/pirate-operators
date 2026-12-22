import assert from "node:assert/strict";
import test from "node:test";
import { checkBoards, readBoards, readCatalog, readStoryFile, storyDirectories } from "./check-paper-boards.mjs";

const catalog = new Map([["Wallet/Flows/Send", new Set(["Sending"])]]);
const board = (extra) => ({ id: "1-0", board: "Flows/Wallet/Send", status: "matches", stories: ["Wallet/Flows/Send#Sending"], ...extra });

test("reads the meta title rather than a fixture's title, and the story names", () => {
  const found = readStoryFile(
    "a.stories.tsx",
    `const song = { title: "Harbor Lights" };
     const meta = { title: "Community/Parts/Song" } satisfies Meta;
     export default meta;
     export const Playing: Story = {};`,
  );
  assert.deepEqual(found, { title: "Community/Parts/Song", stories: ["Playing"] });
});

test("a listed story that exists passes", () => {
  assert.deepEqual(checkBoards([board()], catalog), []);
});

test("a listed title or story that does not exist fails", () => {
  assert.match(checkBoards([board({ stories: ["Wallet/Flows/Gone"] })], catalog)[0], /no story file is titled/);
  assert.match(checkBoards([board({ stories: ["Wallet/Flows/Send#Gone"] })], catalog)[0], /has no story Gone/);
});

test("a difference or a wait needs to say what, and a match needs a story", () => {
  assert.match(checkBoards([board({ status: "differs" })], catalog)[0], /needs a note/);
  assert.match(checkBoards([board({ status: "waiting for launch" })], catalog)[0], /needs a note/);
  assert.match(checkBoards([board({ stories: [] })], catalog)[0], /needs a story/);
  assert.match(checkBoards([board({ status: "done" })], catalog)[0], /unknown status/);
  assert.match(checkBoards([board(), board()], catalog)[0], /listed twice/);
});

test("the board map names only stories that exist", () => {
  assert.deepEqual(checkBoards(readBoards(), readCatalog(storyDirectories)), []);
});
