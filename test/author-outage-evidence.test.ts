import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const cases = [
  ["restart", 55, "closes only Live across application startup, reader loss and restart"],
  ["replacement", 55, "protects reader continuity across release and feed reads"],
  ["custody", 55, "protects custody after a successful probe"],
  ["during", 55, "protects custody during a media response"],
  ["short", 56, "protects 56 runtime bytes"],
  ["long", 67, "protects 67 runtime bytes"],
  ["limit", 68, "protects 68 runtime bytes"],
] as const;

for (const [scenario, bytes, title] of cases) {
  test("author outage evidence " + title, { timeout: 160000 }, async t => {
    assert(process.env.TMPDIR);
    const root = await mkdtemp(join(process.env.TMPDIR, "outage-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const trace = join(root, "observations");
    const name = "private playback outage " + title;
    const env: NodeJS.ProcessEnv = { ...process.env, OUTAGE_TRACE: trace, OUTAGE_BYTES: String(bytes), OUTAGE_CASE: scenario,
      OUTAGE_ARM: "early" };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [
      "--test", "--test-isolation=none", "--test-reporter=tap", "--test-name-pattern=^" + name + "$",
      "test/fixtures/author-outage-evidence-driver.ts",
    ], { env, timeout: 155000 });
    // Keep raw nested diagnostics private. Never echo signed inputs or data URLs.
    let tap = "";
    child.stdout.on("data", chunk => { tap += chunk; });
    child.stderr.resume();
    const [code, signal] = await once(child, "close");
    const steps = (await readFile(trace + ".steps", "utf8")).trim().split("\n");
    t.diagnostic(steps.join(", "));
    if (code !== 0) {
      const location = tap.match(/\b(?:web2-live-release|web2-playback-outage|web2-launch|linux-native-live-author)\.ts:\d+:\d+\b/);
      if (location) t.diagnostic("First reported fixture or launcher frame " + location[0]);
    }
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert(tap.split("\n").includes("ok 1 - " + name));
    for (const summary of ["tests 1", "pass 1", "fail 0", "cancelled 0", "skipped 0", "todo 0"])
      assert(tap.split("\n").includes("# " + summary), summary);
    assert.deepEqual(steps, bytes === 68 ? ["setup", "path refused"] :
      ["setup", "CLI observed", scenario === "restart" ? "two paired boots" : "one paired boot",
        "registration before resolution with one bind per boot", "installed lookup",
        "resolved before registration with zero connections", "absent endpoint"]);
  });
}
