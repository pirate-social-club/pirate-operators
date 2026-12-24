import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Runs the real draft check in a repository of its own: one commit as the base, one
// that edits test/edited.test.ts and carries the Draft-Tests lines.
function draftCheck(lines: string[]) {
  const root = mkdtempSync(join(tmpdir(), "pirate-draft-checks-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  // The inner runner must not report to the one that runs this file.
  for (const name of ["NODE_TEST_CONTEXT", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY"]) delete env[name];
  const commit = (message: string) => {
    execFileSync("git", ["add", "-A"], { cwd: root, env });
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: root, env });
  };
  const source = (edit: string) => `import { appendFileSync } from "node:fs";
import test, { describe } from "node:test";
const ran = (name) => appendFileSync("ran.log", name + "\\n");
test("first case", async (t) => { ran("first"); await t.test("a step inside", () => {}); });
describe("a group", () => { test("second case", () => ran("second")); });
test("left out", { skip: "not here" }, () => ran("left out"));
${edit}`;
  try {
    mkdirSync(join(root, "test"));
    cpSync("harness/ci", join(root, "harness/ci"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
    writeFileSync(join(root, ".gitignore"), ".local\nran.log\n");
    writeFileSync(join(root, "test/edited.test.ts"), source(""));
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    commit("base");
    writeFileSync(join(root, "test/edited.test.ts"), source("// edited\n"));
    commit(["edit", "", ...lines.map((line) => `Draft-Tests: ${line}`)].join("\n"));
    execFileSync(process.execPath, ["harness/ci/draft-tests.mjs", "select"], { cwd: root, env });
    const run = spawnSync(process.execPath, ["harness/ci/draft-tests.mjs", "run"], { cwd: root, env, encoding: "utf8" });
    return { status: run.status, output: run.stdout, ran: readFileSync(join(root, "ran.log"), "utf8").trim().split("\n").sort() };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a draft check is red for a named case that an edited file does not have, and still runs each case once", () => {
  const { status, output, ran } = draftCheck(["test/edited.test.ts :: mistyped case", "test/edited.test.ts :: first"]);
  assert.equal(status, 1);
  assert.match(output, /FAILED test\/edited\.test\.ts :: mistyped case: no case ran/);
  assert.deepEqual(ran, ["first", "second"]);
});

test("a draft check accepts the names that a filter alone would run in an edited file", () => {
  const { status, output, ran } = draftCheck(["test/edited.test.ts :: a group second", "test/edited.test.ts :: ^first case$"]);
  assert.equal(status, 0, output);
  assert.deepEqual(ran, ["first", "second"]);
});

test("a draft check is red for a named case that is skipped or only a step inside a case", () => {
  for (const name of ["left out", "a step inside"]) assert.equal(draftCheck([`test/edited.test.ts :: ${name}`]).status, 1, name);
});
