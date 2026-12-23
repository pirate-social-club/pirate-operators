import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { comparisons, resourcesFor, assertVacant } from "../harness/launch-break-rules.ts";

test("strict comparisons bind both sources and never record a raw value", () => {
  const a = { scope: { owner: "fixture-value" }, allowed: ["DB", "JOBS"] };
  const log = comparisons();
  log.compare("input", "pinned", a, "file", structuredClone(a));
  assert(!JSON.stringify(log.rows).includes("fixture-value"));
  assert(log.rows.some(row => row.field === "input.scope.owner"));
  for (const wrong of [{ ...a, extra: 1 }, { allowed: a.allowed }, { ...a, scope: { owner: "different" } },
    { ...a, allowed: ["DB", "JOBS", "DB"] }])
    assert.throws(() => log.compare("input", "pinned", a, "file", wrong));
  assert.throws(() => log.compare("input", "file", a, "file", a));
  assert.throws(() => log.compare("input", "pinned", a, "file", a));
});

test("a plan marked create never substitutes for complete live absence checks", () => {
  const plan = resourcesFor("pirate-example");
  assert.equal(plan.resources.length, 9);
  const empty = { workers: [], queues: [], databases: [], buckets: [] };
  assert.doesNotThrow(() => assertVacant(plan, empty));
  for (const item of plan.resources) {
    const key = item.type.includes("Bucket") ? "buckets" : item.type.includes("Database") ? "databases" :
      item.type.endsWith(".Queue") ? "queues" : "workers";
    assert.throws(() => assertVacant(plan, { ...empty, [key]: [item.name] }));
    assert.throws(() => assertVacant(plan, { ...empty, [key]: undefined }));
  }
});

import { lostRead } from "../harness/launch-break-terminal.ts";
test("a read timeout, SSH disconnect or empty reply is retryable, a refusal is not", () => {
  const base = { status: null, signal: "SIGTERM", stdout: "" };
  assert(lostRead({ ...base, error: Object.assign(Error(), { code: "ETIMEDOUT" }) }));
  assert(lostRead({ ...base, status: 255 }));
  assert(lostRead({ ...base, status: 0, signal: null }));
  assert(!lostRead({ ...base, status: 1, signal: null }));
});

test("a refusal that the guide explains keeps its name, any other one does not", () => {
  // The real terminal starts a real command, with the clean environment it asks for.
  const terminal = new URL("../harness/launch-break-terminal.ts", import.meta.url).href;
  const stop = (error: string) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { terminal } = await import(${JSON.stringify(terminal)});
      await terminal.command("../test/fixtures/refusing-command", [${JSON.stringify(error)}])
        .then(row => console.log("answer " + row.error), error => console.log("stop " + error.code));`],
      { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmpdir(), TMPDIR: tmpdir(), INFISICAL_PROFILE: "synthetic" } });
    return result.stdout.trim() || result.stderr;
  };
  assert.equal(stop("enrollment_change_interrupted"), "stop enrollment_change_interrupted");
  assert.equal(stop("enrollment_readback_failed"), "answer enrollment_readback_failed");
  assert.equal(stop("a_code_nobody_explains"), "stop break_child_refused");
});
