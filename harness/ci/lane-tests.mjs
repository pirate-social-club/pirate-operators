// Runs a named list of tests for one lane. draft.yml starts it by hand; see
// docs/draft-runs.md. This is early feedback, never a gate.
//   node harness/ci/lane-tests.mjs select              (reads LANE, TESTS, REPEAT, MACHINE)
//   node harness/ci/lane-tests.mjs run root|apps|browser
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { SOLO_FILES } from "./solo-files.mjs";

const PLAN = ".local/lane-tests.json";
// Kept from run to run by draft.yml: the files that failed last.
const FAILED = ".local/lane-failed";
// draft.yml stops a machine after 60 minutes; its setup and a slow day need the rest.
const LIMIT_SECONDS = 40 * 60;

const WEB = "apps/web";
const WIZARD = "apps/community-wizard";
const PLAYWRIGHT = "node_modules/@playwright/test/cli.js";
const playwright = (config) => [PLAYWRIGHT, "test", "--config", config, "--no-deps"];

// Each kind: where it runs, which files belong to it and what starts them.
// draft.yml starts the browser machine when the list contains "e2e/", ".browser.ts",
// "check-interactions.mjs" or "setup-layout-stories.ts", so every browser kind needs
// one of these in its paths.
const KINDS = {
  root: { group: "root", cwd: ".", files: /^test\/(abi\/)?[^/]+\.test\.ts$/ },
  web: {
    group: "apps", cwd: WEB, runner: "node",
    files: /^apps\/web\/(test\/[^/]+\.test\.ts|src\/shell\/[^/]+\.test\.ts|scripts\/(ui|storybook)\/[^/]+\.test\.mjs)$/,
  },
  components: { group: "apps", cwd: WEB, runner: "vitest", files: /^apps\/web\/test\/[^/]+\.test\.tsx$/ },
  wizard: { group: "apps", cwd: WIZARD, runner: "node", args: ["--import", "tsx"], files: /^apps\/community-wizard\/test\/[^/]+\.test\.ts$/ },
  live: {
    group: "browser", cwd: WEB, runner: "playwright", args: playwright("playwright.live.config.ts"),
    files: /^apps\/web\/live-e2e\/[^/]+\.spec\.ts$/,
  },
  owner_ui: {
    group: "browser", cwd: WEB, runner: "playwright", args: playwright("test/owner-ui.playwright.config.ts"),
    files: /^apps\/web\/test\/owner-ui\.browser\.ts$/,
  },
  wallet: {
    group: "browser", cwd: WEB, runner: "playwright", args: playwright("test/reward-wallet.playwright.config.ts"),
    files: /^apps\/web\/test\/(reward-wallet(-owner-parity|-verification)?|ui-dialog-focus)\.browser\.ts$/,
  },
  setup: {
    group: "browser", cwd: WIZARD, runner: "playwright", args: ["test/run-browser.mjs"],
    files: /^apps\/community-wizard\/test\/[^/]+\.browser\.ts$/,
  },
  stories: {
    group: "browser", cwd: WEB, runner: "script", args: ["storybook-static"],
    files: /^apps\/web\/scripts\/storybook\/check-interactions\.mjs$/,
  },
  setup_stories: {
    group: "browser", cwd: WIZARD, runner: "script", args: ["dist/storybook"],
    files: /^apps\/community-wizard\/test\/setup-layout-stories\.ts$/,
  },
};
// These need a real Docker or a browser that their machine here does not have.
const ELSEWHERE = [
  "test/linux-image-runtime-ca.test.ts",
  "test/web2-upgrade-real-docker.test.ts",
  "apps/web/scripts/storybook/audit-browser.test.mjs",
];

/** One entry per line: files, or one file and a filter as `file :: case`. */
export function parseTests(text) {
  const entries = [];
  for (const line of text.split("\n").map((part) => part.trim()).filter(Boolean)) {
    const at = line.search(/\s::(\s|$)/);
    const files = (at < 0 ? line : line.slice(0, at)).split(/[\s,]+/).filter(Boolean);
    const only = at < 0 ? undefined : line.slice(at + 3).trim();
    if (at >= 0 && (files.length !== 1 || !only))
      throw new Error(`Write one file and one filter as "file :: case": ${line}`);
    if (only) new RegExp(only);
    for (const file of files) {
      const kind = Object.keys(KINDS).find((name) => KINDS[name].files.test(file));
      if (!kind || ELSEWHERE.includes(file)) throw new Error(`Not a test that a lane can run: ${file}`);
      if (only && KINDS[kind].runner === "script") throw new Error(`This check takes no filter: ${file}`);
      if (!entries.some((entry) => entry.file === file && entry.only === only))
        entries.push({ kind, file, named: true, ...(only && { only }) });
    }
  }
  if (entries.length === 0) throw new Error("Name at least one test file");
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...entries.map(({ file }) => file)], {
    encoding: "utf8",
  }).split("\0");
  for (const { file } of entries)
    if (!tracked.includes(file)) throw new Error(`Not a tracked file on this branch: ${file}`);
  return entries;
}

function whole(name, value, most) {
  if (!/^[1-9][0-9]?$/.test(value) || Number(value) > most)
    throw new Error(`Expected ${name} between 1 and ${most}`);
  return Number(value);
}

// Estimate in request order. The previous failures that may move to the
// front are restored only after selection. A solo round waits for both workers.
function rootSeconds(entries, secondsPerRun, repeat) {
  let first = 0, second = 0;
  for (const { file } of entries) {
    const duration = secondsPerRun(file);
    if (SOLO_FILES.has(file)) {
      first = second = Math.max(first, second) + duration * repeat;
    } else {
      for (let round = 0; round < repeat; round++) {
        if (first <= second) first += duration;
        else second += duration;
      }
    }
  }
  return Math.max(first, second);
}

function select() {
  const { LANE = "", TESTS = "", REPEAT = "1", MACHINE = "1/1" } = process.env;
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(LANE))
    throw new Error("Expected a lane name of small letters, digits and hyphens");
  const repeat = whole("repeat", REPEAT, 20);
  const [machine, machines] = MACHINE.split("/").map((part) => whole("machines", part, 4));
  const entries = parseTests(TESTS);

  // The heaviest file first, each to the machine with the least work.
  const { seconds } = JSON.parse(readFileSync("harness/ci/root-test-durations.json", "utf8"));
  const secondsPerRun = (file) => seconds[file] ?? SOLO_FILES.get(file) ?? 20;
  // A solo round occupies both workers for its duration. Only packing
  // counts both workers. The elapsed time below counts each round once.
  const cost = ({ file }) => secondsPerRun(file) * repeat * (SOLO_FILES.has(file) ? 2 : 1);
  const root = entries.filter(({ kind }) => kind === "root");
  if (machines > Math.max(1, root.length)) throw new Error(`${root.length} root files need no ${machines} machines`);
  const loads = Array.from({ length: machines }, () => 0);
  const assigned = new Map();
  for (const entry of [...root].sort((a, b) => cost(b) - cost(a))) {
    const least = loads.indexOf(Math.min(...loads));
    loads[least] += cost(entry);
    assigned.set(entry, least);
  }
  // Budget for the slowest machine, but show each one its own estimate.
  // A filter makes the file duration unknown.
  const estimates = loads.map((_, index) =>
    rootSeconds(root.filter((entry) => assigned.get(entry) === index), secondsPerRun, repeat));
  const longest = Math.max(...estimates);
  if (longest > LIMIT_SECONDS && !root.some(({ only }) => only))
    throw new Error(`About ${Math.round(longest / 60)} minutes of tests on one machine. Name fewer or ask for more machines`);

  const predicted = Math.round(estimates[machine - 1]);
  const chosen = entries.filter((entry) => entry.kind !== "root" ? machine === 1 : assigned.get(entry) === machine - 1);
  mkdirSync(FAILED, { recursive: true });
  writeFileSync(PLAN, JSON.stringify({ lane: LANE, repeat, entries: chosen }, null, 2) + "\n");
  console.log(`Lane ${LANE}, machine ${machine} of ${machines}, ${repeat} time(s), about ${predicted} s of root tests`);
  for (const { file, only } of chosen) console.log(`  ${file}${only ? ` :: ${only}` : ""}`);
  if (process.env.GITHUB_OUTPUT) {
    for (const kind of Object.keys(KINDS))
      appendFileSync(process.env.GITHUB_OUTPUT, `${kind}=${chosen.some((entry) => entry.kind === kind)}\n`);
    for (const group of ["root", "apps", "browser"])
      appendFileSync(process.env.GITHUB_OUTPUT, `has_${group}=${chosen.some(({ kind }) => KINDS[kind].group === group)}\n`);
  }
}

let reports = 0;
function start(args, { cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = [];
    child.stdout.on("data", (part) => output.push(part));
    child.stderr.on("data", (part) => output.push(part));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, output: Buffer.concat(output).toString() }));
  });
}

// The cases of one TAP report that ran, each with the names that lead to it. As in
// Node's own filter, a step inside a case is not a case.
function ranCases(tap) {
  const open = [];
  const seen = [];
  for (const line of tap.split("\n")) {
    const [, indent, name] = /^( *)# Subtest: (.*)$/.exec(line) ?? [];
    if (name !== undefined) {
      open.length = indent.length / 4;
      open.push({ name: name.replace(/\\([\\#])/g, "$1") });
      continue;
    }
    const [, end, skipped] = /^( *)(?:not )?ok \d+ - .*?( # SKIP.*)?$/.exec(line) ?? [];
    if (end !== undefined) seen.push({ path: open.slice(0, end.length / 4 + 1), skipped: Boolean(skipped) });
    else if (/^ *type: 'suite'$/.test(line) && seen.length > 0) seen.at(-1).path.at(-1).suite = true;
  }
  return seen
    .filter(({ path, skipped }) => !skipped && !path.at(-1).suite && path.slice(0, -1).every(({ suite }) => suite))
    .map(({ path }) => path.map(({ name }) => name));
}
const matches = (pattern, path) => path.some((name, at) =>
  pattern.test(name) || pattern.test(path.slice(0, at + 1).join(" ")));

// Each runner returns the number of cases that really ran in each file, and which
// files failed. A filter that matches nothing exits 0 in Node and in Vitest.
const RUNNERS = {
  async node({ cwd, args = [] }, [{ file, only, expects = [] }]) {
    const path = relative(cwd, file);
    const report = join(tmpdir(), `lane-${process.pid}-${reports++}.tap`);
    const { code, output } = await start([
      `--require=${join(import.meta.dirname, "miniflare-sync-wait.cjs")}`, ...args, "--test",
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      "--test-reporter=tap", `--test-reporter-destination=${report}`,
      ...(only ? [`--test-name-pattern=${only}`] : []), path,
    ], { cwd });
    const tap = existsSync(report) ? readFileSync(report, "utf8") : "";
    const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(tap)?.[1] ?? 0);
    // Node reports a file without a matching case as one passed test with its path as name.
    const empty = tap.split("\n").some((line) => /^ok \d+ - /.test(line) && line.replace(/^ok \d+ - /, "") === path);
    const cases = empty ? 0 : count("pass") + count("fail") + count("cancelled");
    // Cases that somebody named in a file that runs whole.
    const names = expects.length > 0 && !empty ? ranCases(tap) : [];
    const missing = expects.filter((text) => !names.some((path) => matches(new RegExp(text), path)));
    return { output, results: [
      { file, cases, failed: code !== 0 },
      ...missing.map((text) => ({ file, only: text, named: true, cases: 0, failed: false })),
    ] };
  },
  async vitest({ cwd }, entries, repeat) {
    const report = join(tmpdir(), `lane-${process.pid}-${reports++}.json`);
    const results = new Map(entries.map(({ file }) => [file, { file, cases: 0, failed: false }]));
    let output = "";
    for (let round = 0; round < repeat; round++) {
      const { code, output: text } = await start([
        "node_modules/vitest/vitest.mjs", "run", "--config", "test/components.vitest.config.ts",
        "--reporter=default", "--reporter=json", `--outputFile.json=${report}`,
        ...(entries[0].only ? ["-t", entries[0].only] : []),
        ...entries.map(({ file }) => relative(cwd, file)),
      ], { cwd });
      output += text;
      const { testResults = [] } = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : {};
      for (const { name, status, assertionResults } of testResults) {
        const result = results.get(relative(process.cwd(), name));
        if (!result) continue;
        result.cases += assertionResults.filter((one) => ["passed", "failed"].includes(one.status)).length;
        result.failed ||= status === "failed";
      }
      if (code !== 0 && ![...results.values()].some(({ failed }) => failed))
        for (const result of results.values()) result.failed = true;
    }
    return { output, results: [...results.values()] };
  },
  async playwright({ cwd, args }, entries, repeat) {
    const report = join(tmpdir(), `lane-${process.pid}-${reports++}.json`);
    const { code, output } = await start([
      ...args, "--reporter=list,json", `--repeat-each=${repeat}`,
      ...(entries[0].only ? ["-g", entries[0].only] : []),
      // Playwright reads these as patterns on the whole path.
      ...entries.map(({ file }) => `/${file.replaceAll(".", "\\.")}$`),
    ], { cwd, env: { PLAYWRIGHT_JSON_OUTPUT_FILE: report } });
    const { config, suites = [] } = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : {};
    const results = new Map(entries.map(({ file }) => [file, { file, cases: 0, failed: false }]));
    const visit = (suite) => {
      for (const { tests } of suite.specs ?? [])
        for (const { status } of tests) {
          const result = results.get(relative(process.cwd(), join(config.rootDir, suite.file)));
          if (!result || status === "skipped") continue;
          result.cases++;
          result.failed ||= status !== "expected";
        }
      for (const inner of suite.suites ?? []) visit(inner);
    };
    for (const suite of suites) visit(suite);
    if (code !== 0 && ![...results.values()].some(({ failed }) => failed))
      for (const result of results.values()) result.failed = true;
    return { output, results: [...results.values()] };
  },
  async script({ cwd, args }, [{ file }]) {
    const { code, output } = await start([relative(cwd, file), ...args], { cwd });
    return { output, results: [{ file, cases: 1, failed: code !== 0 }] };
  },
};

/**
 * Runs entries, the ones that failed last first. Returns whether all passed. An entry
 * that somebody named must run a case; one chosen for being near may run none.
 */
export async function runTests(entries, { repeat = 1, memory } = {}) {
  const before = memory && existsSync(memory) ? JSON.parse(readFileSync(memory, "utf8")) : [];
  const failedLast = ({ file }) => before.includes(file);
  const batches = [];
  for (const entry of [...entries.filter(failedLast), ...entries.filter((one) => !failedLast(one))]) {
    const runner = KINDS[entry.kind].runner ?? "node";
    if (runner === "node" || runner === "script") {
      for (let round = 0; round < repeat; round++) batches.push({ runner, kind: entry.kind, entries: [entry] });
      continue;
    }
    // Files of one kind share a start, unless one has a filter or failed last.
    const open = batches.find((batch) => !entry.only && batch.kind === entry.kind &&
      !batch.entries[0].only && failedLast(batch.entries[0]) === failedLast(entry));
    if (open) open.entries.push(entry);
    else batches.push({ runner, kind: entry.kind, entries: [entry] });
  }

  const rows = [];
  const next = async (queue) => {
    for (let batch = queue.shift(); batch; batch = queue.shift()) {
      const began = Date.now();
      console.log(`started ${batch.entries.map(({ file }) => file).join(" ")}`);
      const { output, results } = await RUNNERS[batch.runner](KINDS[batch.kind], batch.entries, repeat);
      const seconds = Math.round((Date.now() - began) / 1000);
      const { only, named } = batch.entries[0];
      const good = (result) => !result.failed && (result.cases > 0 || !(result.named ?? named));
      const bad = !results.every(good);
      const title = batch.entries.map(({ file }) => file).join(" ") + (only ? ` :: ${only}` : "");
      console.log(`${bad ? "" : "::group::"}${bad ? "FAILED" : "passed"} ${title} (${seconds} s)`);
      console.log(output);
      if (!bad) console.log("::endgroup::");
      for (const result of results) {
        const { file, cases, failed } = result;
        const filter = result.only ?? only;
        const verdict = failed ? "failed" : cases > 0 ? "passed" : "no case ran";
        const ok = good(result);
        if (!ok) console.log(`FAILED ${file}${filter ? ` :: ${filter}` : ""}: ${verdict}`);
        rows.push({ file, only: filter, cases, seconds, verdict, ok });
      }
      if (memory) {
        const failed = rows.filter(({ ok }) => !ok).map(({ file }) => file);
        const open = before.filter((file) => !rows.some((row) => row.file === file));
        writeFileSync(memory, JSON.stringify([...new Set([...failed, ...open])]) + "\n");
      }
    }
  };
  // Two root files at a time, as in the full suites. A browser start fills the machine itself.
  const width = batches.every(({ runner }) => runner === "node") ? 2 : 1;
  // Drain both workers before a real-time test, including each repetition.
  // Keep failed-first ordering and ordinary parallelism on either side.
  const parallel = [];
  const drain = async () => {
    if (parallel.length) await Promise.all(Array.from({ length: width }, () => next(parallel)));
  };
  for (const batch of batches) {
    if (batch.entries.some(({ file }) => SOLO_FILES.has(file))) {
      await drain();
      await next([batch]);
    } else parallel.push(batch);
  }
  await drain();

  const table = rows.map(({ file, only, cases, seconds, verdict }) =>
    `| \`${file}\`${only ? ` :: \`${only.replaceAll("|", "\\|")}\`` : ""} | ${verdict} | ${cases} | ${seconds} |\n`);
  const summary = `| Test | Result | Cases | Seconds |\n| --- | --- | --- | --- |\n${table.join("")}\n`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  return rows.length > 0 && rows.every(({ ok }) => ok);
}

if (import.meta.main) {
  const [mode, group] = process.argv.slice(2);
  if (mode === "select") select();
  else if (mode === "run" && ["root", "apps", "browser"].includes(group)) {
    const { repeat, entries } = JSON.parse(readFileSync(PLAN, "utf8"));
    const chosen = entries.filter(({ kind }) => KINDS[kind].group === group);
    if (chosen.length === 0) throw new Error(`No ${group} test was selected`);
    if (!(await runTests(chosen, { repeat, memory: `${FAILED}/${group}.json` }))) process.exitCode = 1;
  } else throw new Error("Expected select, or run with root, apps or browser");
}
