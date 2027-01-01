import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const runner = fileURLToPath(
  new URL("../harness/ci/run-root-tests.mjs", import.meta.url),
);

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "pirate-ci-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "test"));
  return root;
}

async function invoke(
  root: string,
  shard: string | undefined,
  options: { watchdogMs?: number; concurrency?: string } = {},
) {
  const watchdogMs = options.watchdogMs ?? 20_000;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.TEST_SHARD;
  delete env.TEST_CONCURRENCY;
  if (shard !== undefined) env.TEST_SHARD = shard;
  if (options.concurrency !== undefined)
    env.TEST_CONCURRENCY = options.concurrency;
  const child = spawn(process.execPath, [runner], {
    cwd: root,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  let timedOut = false,
    closed = false,
    spawnError: Error | undefined;
  const completed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, signal) => {
      closed = true;
      resolve({ code, signal });
    });
  });
  const terminateOwned = () => {
    if (closed || child.pid === undefined) return;
    if (process.platform === "win32") child.kill("SIGKILL");
    else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    terminateOwned();
  }, watchdogMs);
  try {
    const { code, signal } = await completed;
    if (spawnError) throw spawnError;
    assert.equal(timedOut, false, "runner watchdog timeout");
    assert.equal(signal, null, "runner terminated by signal");
    assert.notEqual(code, null, "runner must report a numeric exit code");
    return { code, stdout, stderr, pid: child.pid };
  } finally {
    clearTimeout(timeout);
    if (!closed) {
      terminateOwned();
      await completed;
    }
  }
}

async function writeCase(
  root: string,
  relPath: string,
  failure = false,
  gate?: string[],
) {
  const full = join(root, "test", relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(
    full,
    `
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import test from 'node:test';
const name = ${JSON.stringify(relPath)};
const gate = ${JSON.stringify(gate ?? null)};
const mark = kind => appendFileSync('events.jsonl', JSON.stringify({name,kind,pid:process.pid})+'\\n');
test(name, async () => {
  assert.equal(globalThis.pirateSchedulingFixture, undefined);
  globalThis.pirateSchedulingFixture = name;
  mark('start');
  try {
    const deadline = Date.now()+5000;
    while (gate && !gate.every(name => readFileSync('events.jsonl','utf8').trim().split('\\n').map(JSON.parse).some(e => e.name===name && e.kind==='start'))) {
      assert.ok(Date.now()<deadline, 'expected parallel workers to start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(${JSON.stringify(failure)}, false);
  } finally { mark('end'); }
});
`,
  );
}

test(
  "LPT shards balance heavy files, include test/abi checks, execute every file once, and retain process isolation",
  { timeout: 60_000 },
  async (t) => {
    const root = await fixture(t);
    // Four known heavy files from root-test-durations.json plus seven unhinted files and one ABI file.
    const names = [
      "a.test.ts",
      "abi/shared-directory.test.ts",
      "b.test.ts",
      "c.test.ts",
      "d.test.ts",
      "e.test.ts",
      "f.test.ts",
      "g.test.ts",
      "hosted-community-worker.test.ts",
      "managed-publishing-admission.test.ts",
      "recognition-dispatch-deadline.test.ts",
      "web2-first-song.test.ts",
    ];
    for (const name of names) await writeCase(root, name);
    await writeFile(
      join(root, "test", "helper.ts"),
      "throw new Error('not a test');",
    );
    await writeFile(
      join(root, "test", ".hidden.test.ts"),
      "throw new Error('hidden file excluded by original glob');",
    );
    await mkdir(join(root, "test", "nested"));
    await writeFile(
      join(root, "test", "nested", "excluded.test.ts"),
      "throw new Error('nested file excluded by original glob');",
    );

    const heavy = new Set([
      "test/web2-first-song.test.ts",
      "test/recognition-dispatch-deadline.test.ts",
      "test/managed-publishing-admission.test.ts",
      "test/hosted-community-worker.test.ts",
    ]);
    const plannedAll: string[] = [];
    const seen: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const result = await invoke(root, `${i}/4`, { concurrency: "3" });
      assert.equal(result.code, 0, result.stderr + result.stdout);
      const plan = JSON.parse(
        await readFile(
          join(root, ".local", `root-test-plan-${i}.json`),
          "utf8",
        ),
      );
      assert.equal(plan.strategy, "lpt");
      assert.equal(plan.totalShards, 4);
      assert.equal(plan.concurrency, 3);
      assert.equal(plan.isolation, "process");
      // Each of the 4 heavy files lands on a distinct shard under LPT.
      assert.equal(
        plan.files.filter((f: string) => heavy.has(f)).length,
        1,
        `expected exactly one heavy file on shard ${i}, got ${JSON.stringify(plan.files)}`,
      );
      // Heavy file runs first within its shard.
      assert.ok(heavy.has(plan.files[0]), `expected heavy file first on shard ${i}`);
      plannedAll.push(...plan.files);

      const xml = await readFile(
        join(root, ".local", `root-tests-${i}.xml`),
        "utf8",
      );
      assert.match(xml, /<\/testsuites>/);
      for (const file of plan.files) {
        const rel = file.slice("test/".length);
        assert.ok(result.stdout.includes(rel), `spec missing ${rel}`);
        assert.ok(xml.includes(`name="${rel}"`), `JUnit missing ${rel}`);
      }
      const events = (await readFile(join(root, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const shardNames = new Set(
        plan.files.map((f: string) => f.slice("test/".length)),
      );
      const current = events.filter((event) => shardNames.has(event.name));
      for (const event of current) {
        assert.notEqual(event.pid, result.pid);
        if (event.kind === "start") seen.push(event.name);
      }
      assert.equal(
        new Set(current.map((event) => event.pid)).size,
        plan.files.length,
        "every file must execute in its own isolated child process",
      );
    }

    assert.deepEqual(
      plannedAll.sort(),
      names.map((n) => `test/${n}`).sort(),
    );
    assert.deepEqual(seen.sort(), [...names].sort());
  },
);

test(
  "TEST_CONCURRENCY runs the requested worker count in parallel with process isolation",
  { timeout: 30_000 },
  async (t) => {
    const root = await fixture(t);
    const names = ["a.test.ts", "b.test.ts", "c.test.ts"];
    for (const name of names) await writeCase(root, name, false, names);
    const result = await invoke(root, "1/1", { concurrency: "3" });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const events = (await readFile(join(root, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    let active = 0,
      peak = 0;
    for (const event of events) {
      active += event.kind === "start" ? 1 : -1;
      peak = Math.max(peak, active);
    }
    assert.equal(active, 0);
    assert.equal(peak, 3);
    assert.equal(new Set(events.map((e) => e.pid)).size, 3);
  },
);

test(
  "community-live-slow-chain runs without a neighbour file while the rest of its shard stays parallel",
  { timeout: 30_000 },
  async (t) => {
    const root = await fixture(t);
    const parallel = ["a.test.ts", "b.test.ts", "c.test.ts"];
    for (const name of parallel) await writeCase(root, name, false, parallel);
    const solo = "community-live-slow-chain.test.ts";
    await writeCase(root, solo);
    const result = await invoke(root, "1/1", { concurrency: "3" });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const xml = await readFile(join(root, ".local", "root-tests-1.xml"), "utf8");
    assert.match(xml, /<\/testsuites>/);
    for (const name of [...parallel, solo]) {
      assert.ok(result.stdout.includes(name), `spec missing ${name}`);
      assert.ok(xml.includes(`name="${name}"`), `JUnit missing ${name}`);
    }
    const events = (await readFile(join(root, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { name: string; kind: string; pid: number });
    let active = 0,
      peak = 0,
      soloActive = false;
    for (const event of events) {
      if (event.kind === "start") {
        active++;
        if (event.name === solo) {
          assert.equal(active, 1, `${solo} started alongside another test file`);
          soloActive = true;
        } else {
          assert.equal(soloActive, false, `${event.name} started alongside ${solo}`);
        }
        peak = Math.max(peak, active);
      } else {
        if (event.name === solo) soloActive = false;
        active--;
      }
    }
    assert.equal(active, 0);
    assert.equal(peak, 3);
    assert.equal(new Set(events.map((e) => e.pid)).size, 4);
  },
);

test(
  "a file that runs alone takes the time of every worker in the plan, and a file with its own job is in none",
  { timeout: 30_000 },
  async (t) => {
    const root = await fixture(t);
    // Alone, the slow chain takes less time than the packaged upgrade, but it stops both workers.
    const solo = "community-live-slow-chain.test.ts", longer = "web2-upgrade-prepare.test.ts";
    for (const name of [solo, longer, "a.test.ts"]) await writeCase(root, name);
    await writeCase(root, "web2-release-receiver-errors.test.ts", true);
    const plans: string[][] = [];
    for (const shard of [1, 2]) {
      const result = await invoke(root, `${shard}/2`, { concurrency: "2" });
      assert.equal(result.code, 0, result.stderr + result.stdout);
      plans.push(JSON.parse(await readFile(join(root, ".local", `root-test-plan-${shard}.json`), "utf8")).files);
    }
    assert.deepEqual(plans, [[`test/${solo}`], [`test/${longer}`, "test/a.test.ts"]]);
  },
);

test(
  "assertion and load errors fail the process while both reporters retain results",
  { timeout: 30_000 },
  async (t) => {
    const root = await fixture(t);
    for (const letter of "abcd")
      await writeCase(root, `${letter}.test.ts`, letter === "a");
    await writeFile(
      join(root, "test", "z.test.ts"),
      "throw new Error('fixture-load-failure');",
    );
    const result = await invoke(root, "1/1");
    assert.equal(result.code, 1, result.stderr + result.stdout);
    const xml = await readFile(
      join(root, ".local", "root-tests-1.xml"),
      "utf8",
    );
    assert.match(xml, /<failure\b/);
    assert.match(xml, /<\/testsuites>/);
    assert.ok(result.stdout.includes("a.test.ts"));
    assert.ok(xml.includes("a.test.ts"));
    assert.ok(result.stdout.includes("fixture-load-failure"));
  },
);

test(
  "invalid shard, invalid concurrency, empty inventory and unwritable report cannot become green",
  { timeout: 60_000 },
  async (t) => {
    const root = await fixture(t);
    for (const shard of [undefined, "0/4", "5/4", "1/0", "1/17", "1/4x"]) {
      assert.notEqual((await invoke(root, shard)).code, 0);
    }
    assert.notEqual((await invoke(root, "1/4")).code, 0);
    await writeCase(root, "a.test.ts");
    for (const concurrency of ["0", "-1", "9", "abc"]) {
      assert.notEqual((await invoke(root, "1/1", { concurrency })).code, 0);
    }
    assert.notEqual((await invoke(root, "2/4")).code, 0);
    await mkdir(join(root, ".local", "root-tests-1.xml"), { recursive: true });
    assert.notEqual((await invoke(root, "1/1")).code, 0);
  },
);

test(
  "watchdog termination fails and stops the owned worker",
  { timeout: 12_000 },
  async (t) => {
    const root = await fixture(t);
    await writeFile(
      join(root, "test", "a.test.ts"),
      `
import { writeFileSync } from 'node:fs';
writeFileSync('worker.json', JSON.stringify({pid:process.pid}));
setInterval(() => {}, 1000);
`,
    );
    await assert.rejects(
      invoke(root, "1/1", { watchdogMs: 3000 }),
      /watchdog timeout/,
    );
    const { pid } = JSON.parse(
      await readFile(join(root, "worker.json"), "utf8"),
    );
    const deadline = Date.now() + 3000;
    while (true) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
        break;
      }
      assert.ok(
        Date.now() < deadline,
        "owned worker must exit after group termination",
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    t.diagnostic(
      JSON.stringify({
        artifact: "pirate.ci-watchdog/1",
        rejectedTimeout: true,
        ownedWorkerExited: true,
      }),
    );
  },
);
