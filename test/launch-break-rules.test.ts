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

test("a refusal reaches the operator by its own name, and nothing else that a command says does", () => {
  const private_ = ["sk_" + "4f9a".repeat(12), "0x" + "ab12".repeat(16), "cfut_" + "Ab3dEf".repeat(7), "AKIAIOSFODNN7EXAMPLE", "eyJhbGciOi.eyJzdWIi.c2ln",
    "st.1b2c.3d4e", "https://user:pass@host.example/", "/home/operator/keys/service.key", "operator@host.example", "11111111-1111-4111-8111-111111111111"];
  const refusal = (error: string, more = {}) => JSON.stringify({ error, ...more });
  const cases: [said: string, end: string, notice: string][] = [
    [refusal("enrollment_readback_failed"), "answer enrollment_readback_failed", ""],
    // A person can do nothing about this one. The program waits.
    [refusal("managed_registration_not_safe"), "answer managed_registration_not_safe", ""],
    [refusal("managed_canonical_unavailable"), "answer managed_canonical_unavailable", ""],
    // Waiting does not repair a wrong clock.
    [refusal("install_clock_behind_chain"), "stop install_clock_behind_chain", "refused: install_clock_behind_chain."],
    [refusal("enrollment_change_interrupted"), "stop enrollment_change_interrupted", "refused: enrollment_change_interrupted."],
    [refusal("a_code_nobody_explains"), "stop a_code_nobody_explains", "refused: a_code_nobody_explains."],
    // A command of ours that ran another one gives both names.
    [refusal("custody_command_failed", { stockCode: "recognition_sign_input_refused" }), "stop custody_command_failed",
      "refused: custody_command_failed, recognition_sign_input_refused."],
    // Warnings before the reply do not hide it.
    ["(node) a warning\n" + refusal("bootstrap_readback_unconfirmed"), "stop bootstrap_readback_unconfirmed", "refused: bootstrap_readback_unconfirmed."],
    ...private_.flatMap(value => [refusal(value, { stockCode: value }), "refused " + value]
      .map((said): [string, string, string] => [said, "stop break_child_refused", "gave no reason that can be shown."])),
  ];
  // The real terminal starts a real command for each, with the clean environment it asks for.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { terminal } = await import(${JSON.stringify(new URL("../harness/launch-break-terminal.ts", import.meta.url).href)});
    const rows = [];
    for (const said of ${JSON.stringify(cases.map(([said]) => said))}) {
      const end = await terminal.command("../test/fixtures/refusing-command", [said])
        .then(row => "answer " + row.error, error => "stop " + error.code);
      console.error("END");
      rows.push(end);
    }
    console.log(JSON.stringify(rows));`],
    { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmpdir(), TMPDIR: tmpdir(), INFISICAL_PROFILE: "synthetic" } });
  assert.equal(result.status, 0, result.stderr);
  const ends: string[] = JSON.parse(result.stdout), notices = result.stderr.split("END\n");
  for (const [n, [said, end, notice]] of cases.entries()) {
    assert.equal(ends[n], end, said);
    assert(notice ? notices[n]!.includes(notice) : notices[n] === "", said + " " + notices[n]);
  }
  for (const value of private_) assert(!(result.stdout + result.stderr).includes(value), value);
});
