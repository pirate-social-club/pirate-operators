import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

// The setup program may be killed at any moment: before the opening took
// effect, while the service is open, or after it closed. The network may be
// gone at that time. The program may also hang past the limit. Real processes
// and signals. Only the command that reaches the service is a stand-in.
async function lab(t: TestContext, { closeInMs = 60_000, failures = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "registration-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const harness = join(dir, "harness"), journal = join(dir, "journal"), log = join(dir, "guard.log");
  await mkdir(harness);
  await mkdir(journal);
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await cp(new URL("../harness/launch-registration-guard.ts", import.meta.url), join(harness, "launch-registration-guard.ts"));
  const request = join(dir, "request.json"), calls = join(dir, "calls");
  await writeFile(request, JSON.stringify({ journal }));
  await writeFile(calls, "");
  await writeFile(join(harness, "enrollment-origin-cli.ts"), `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
    const tries = readFileSync(${JSON.stringify(calls)}, "utf8").split("\\n").length - 1;
    const answer = !existsSync(${JSON.stringify(join(journal, "arm-intent.json"))}) ? { error: "missing_arm_intent" }
      : tries <= ${failures} ? { error: "origin_unconfirmed_preserve_journal" } : { phase: "contained" };
    if (answer.phase) writeFileSync(${JSON.stringify(join(journal, "disarmed.json"))}, "{}");
    console.log(JSON.stringify(answer));
    process.exitCode = answer.error ? 2 : 0;
  `);
  // A process group of its own, like a terminal, so that a signal can reach all of it.
  const program = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { startGuard } from ${JSON.stringify(join(harness, "launch-registration-guard.ts"))};
    startGuard({ request: ${JSON.stringify(request)}, review: "review", closeAtMs: Date.now() + ${closeInMs},
      log: ${JSON.stringify(log)}, env: process.env, everyMs: 100 });
    process.stdout.write("started");
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { try { process.kill(-program.pid!, "SIGKILL"); } catch { /* It has ended. */ } });
  await once(program.stdout, "data");
  const results = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line).result);
  return { results, open: () => writeFile(join(journal, "arm-intent.json"), "{}"),
    closed: () => writeFile(join(journal, "disarmed.json"), "{}"),
    asked: async () => (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean),
    async stop(signal: NodeJS.Signals) {
      const ended = once(program, "close");
      process.kill(-program.pid!, signal);
      await ended;
    },
    async end() {
      for (let n = 0; n < 300; n++) {
        const last = (await results()).at(-1);
        if (["closed", "never_opened"].includes(last)) return last;
        await new Promise(done => setTimeout(done, 100));
      }
      throw Error("the guard did not finish: " + await results());
    } };
}

for (const signal of ["SIGKILL", "SIGINT", "SIGHUP"] as const)
  test("registration closes after the program ends by " + signal + ", also when the network is gone at first", async t => {
    const s = await lab(t, { failures: 2 });
    await s.open();
    assert.deepEqual(await s.asked(), [], "a running program closes by itself");
    await s.stop(signal);
    assert.equal(await s.end(), "closed");
    const asked = await s.asked();
    assert.equal(asked.length, 3);
    assert.match(asked[0]!, /^disarm \/.*request\.json review$/);
  });

test("registration closes at the limit while the program hangs", async t => {
  const s = await lab(t, { closeInMs: 500 });
  await s.open();
  assert.equal(await s.end(), "closed");
});

test("the guard ends without a command after the program closed registration", async t => {
  const s = await lab(t);
  await s.open();
  await s.closed();
  assert.equal(await s.end(), "closed");
  assert.deepEqual(await s.asked(), []);
});

test("the guard waits for an opening that was still on its way", async t => {
  const s = await lab(t);
  await s.stop("SIGKILL");
  while (!(await s.asked()).length) await new Promise(done => setTimeout(done, 50));
  await s.open();
  assert.equal(await s.end(), "closed");
  const never = await lab(t);
  await never.stop("SIGKILL");
  assert.equal(await never.end(), "never_opened");
});
