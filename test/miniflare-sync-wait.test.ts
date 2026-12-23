// Miniflare's helper thread may ring for a call that is already over. Guarded
// here: a waiting call that such a late ring wakes before its value has changed,
// a wait that no longer ends at all, a time limit that is ignored, a flag that
// other tests would see, and a Miniflare upgrade that leaves this repair behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repair = fileURLToPath(new URL("../harness/ci/miniflare-sync-wait.cjs", import.meta.url));

/** One wait whose helper first rings late, then sets the value and rings again. */
const script = `
const { Worker } = require("node:worker_threads");
const flag = new Int32Array(new SharedArrayBuffer(4));
new Worker(\`
  const flag = require("node:worker_threads").workerData;
  while (Atomics.notify(flag, 0) === 0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
\`, { eval: true, workerData: flag });
Atomics.wait(flag, 0, 0);
const seen = Atomics.load(flag, 0);
const limited = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
console.log(JSON.stringify({ seen, limited, flags: process.execArgv.filter((flag) => flag !== "-e") }));
`;
const run = (...flags: string[]) => {
  const { NODE_OPTIONS: _, ...env } = process.env;
  const answer = JSON.parse(execFileSync(process.execPath, [...flags, "-e", script], { encoding: "utf8", timeout: 20_000, env }));
  return { seen: answer.seen, limited: answer.limited, repairShown: JSON.stringify(answer.flags).includes("miniflare-sync-wait") };
};

test("a late ring wakes a plain wait too early, and no longer with the repair", () => {
  assert.deepEqual(run(), { seen: 0, limited: "timed-out", repairShown: false });
  assert.deepEqual(run(`--require=${repair}`), { seen: 1, limited: "timed-out", repairShown: false });
});

test("the repair belongs to the installed Miniflare", () => {
  const { devDependencies } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(devDependencies.miniflare, "4.20260730.0", "check whether harness/ci/miniflare-sync-wait.cjs can go");
});
