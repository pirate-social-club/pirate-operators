// Picks and runs the root tests nearest to a draft pull request's change.
//   node harness/ci/draft-tests.mjs select   (reads HEAD^1..HEAD, writes the plan)
//   node harness/ci/draft-tests.mjs run      (runs the plan)
// This is early feedback, never a gate: release-ready needs every root shard.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize } from "node:path";
import { parseTests, runTests } from "./lane-tests.mjs";

const PLAN = ".local/draft-tests.json";
// Summed seconds of the tests chosen for being near. Two run at a time, so this
// is about five minutes. Edited and named tests come on top.
const BUDGET_SECONDS = 600;

function select() {
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 })
      .split("\0")
      .filter(Boolean);
  // A pull request is checked out as its merge with its base, so the first parent is that base.
  const changed = git("diff", "--name-only", "-z", "HEAD^1", "HEAD");

  const importers = new Map();
  for (const file of git("ls-files", "-z", "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs")) {
    if (!existsSync(file)) continue;
    // Imports, new URL(...) and repository paths handed to a child process.
    for (const [, path] of readFileSync(file, "utf8").matchAll(
      /["'`]([\w@./-]+\.\w+)["'`]/g,
    )) {
      const target = normalize(/^\.\.?\//.test(path) ? join(dirname(file), path) : path);
      if (target === file) continue;
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
    }
  }

  const distance = new Map(changed.map((file) => [file, 0]));
  if (changed.some(file => [
    "packages/recognition/collector-channel.ts", "packages/recognition/canonical-protocol.ts",
    "services/recognition-mailbox.ts", "services/shared-recognition-collector.ts", "services/community-recognition-collector.ts",
  ].includes(file))) distance.set("test/recognition-mailbox-clock.test.ts", 0);
  for (const file of distance.keys())
    for (const importer of importers.get(file) ?? [])
      if (!distance.has(importer)) distance.set(importer, distance.get(file) + 1);

  const { seconds } = JSON.parse(
    readFileSync("harness/ci/root-test-durations.json", "utf8"),
  );
  // The image probe has its own job, which also runs on drafts. The upgrade with a
  // real Docker has one in local.yml.
  const inventory = globSync(["test/*.test.ts", "test/abi/*.test.ts"])
    .filter((file) =>
      file !== "test/linux-image-runtime-ca.test.ts" &&
      file !== "test/web2-upgrade-real-docker.test.ts")
    .filter((file) => statSync(file).isFile());
  // Name a long test, or the one that failed last, in the newest commit message:
  //   Draft-Tests: test/web2-upgrade-stuck.test.ts test/early-song-pins.test.ts
  //   Draft-Tests: test/managed-configuration-delivery.test.ts :: part of a case name
  const parents = git("log", "-1", "-z", "--format=%P", "HEAD").join("").trim().split(" ");
  const message = git("log", "-1", "-z", "--format=%B", parents[1] ?? "HEAD").join("");
  const lines = [...message.matchAll(/^Draft-Tests:(.*)$/gm)].map(([, list]) => list.trim());
  const named = lines.some(Boolean) ? parseTests(lines.join("\n")) : [];
  for (const { file, only } of named) {
    if (!inventory.includes(file)) throw new Error(`Draft-Tests names no root test: ${file}`);
    if (!only) distance.set(file, 0);
  }
  const near = inventory
    .filter((file) => distance.has(file))
    .map((file) => ({ file, distance: distance.get(file), seconds: seconds[file] ?? 20 }))
    .sort(
      (a, b) =>
        a.distance - b.distance || a.seconds - b.seconds || (a.file < b.file ? -1 : 1),
    );
  let used = 0;
  let total = 0;
  const files = [];
  const left = [];
  for (const test of near) {
    // A test that the change edits or the commit message names always runs.
    if (test.distance > 0) {
      if (used + test.seconds > BUDGET_SECONDS) {
        left.push(test.file);
        continue;
      }
      used += test.seconds;
    }
    total += test.seconds;
    files.push(test.file);
  }
  const whole = named.filter(({ only }) => !only).map(({ file }) => file);
  // A file that runs whole keeps all its cases; the run then looks for the named ones.
  const filtered = named.filter(({ file, only }) => only && !files.includes(file));
  const expected = {};
  for (const { file, only } of named)
    if (only && files.includes(file)) (expected[file] ??= []).push(only);
  const touches = (pattern) => changed.some((file) => pattern.test(file));
  const outputs = {
    root: files.length + filtered.length > 0,
    solidity: touches(/^(contracts\/|test\/solidity\/|foundry\.toml$)/),
    web: touches(/^apps\/web\//),
    wizard: touches(/^apps\/community-wizard\//),
    creator: touches(/^apps\/creator-spike\//),
  };
  mkdirSync(".local", { recursive: true });
  writeFileSync(PLAN, JSON.stringify({ changed, files, whole, expected, filtered, left, outputs }, null, 2) + "\n");
  console.log(`${changed.length} changed files, ${files.length} root tests, ~${Math.round(total)} test seconds`);
  for (const file of files) console.log(`  run  ${file}`);
  for (const { file, only } of filtered) console.log(`  run  ${file} :: ${only}`);
  for (const file of left) console.log(`  full suites only  ${file}`);
  if (process.env.GITHUB_STEP_SUMMARY && left.length > 0)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${left.length} root tests near this change were left out, over ${BUDGET_SECONDS} test seconds. ` +
        "To run one, name it in the newest commit message after `Draft-Tests:`.\n\n" +
        "<details><summary>Left out, nearest first</summary>\n\n" +
        left.map((file) => `- \`${file}\` (${Math.round(seconds[file] ?? 20)} s)\n`).join("") +
        "\n</details>\n",
    );
  if (process.env.GITHUB_OUTPUT)
    for (const [name, value] of Object.entries(outputs))
      appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function run() {
  const { files, whole, expected, filtered } = JSON.parse(readFileSync(PLAN, "utf8"));
  const entries = [
    ...files.map((file) => ({ kind: "root", file, named: whole.includes(file), expects: expected[file] })),
    ...filtered,
  ];
  if (entries.length === 0) throw new Error("No root test was selected");
  if (!(await runTests(entries))) process.exitCode = 1;
}

const mode = process.argv[2];
if (mode === "select") select();
else if (mode === "run") await run();
else throw new Error("Expected select or run");
