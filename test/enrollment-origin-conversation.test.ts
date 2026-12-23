// One process plans a registration, waits for the review and then opens the
// service. How it could fail: it opens without the review, with another one,
// with a line that was cut off, or after the program that asked has died; it
// lets another command in while it waits; or Ctrl-C ends it while it opens.
// The real command, its lock and its pipes. Only the service is a stand-in.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { conversation } from "../harness/launch-break-terminal.ts";

const cli = join(import.meta.dirname, "../harness/enrollment-origin-cli.ts"), review = "0x" + "a".repeat(64);

async function lab(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "origin-conversation-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = (name: string) => join(dir, name);
  for (const name of ["service", "journal"]) await mkdir(at(name), { mode: 0o700 });
  await writeFile(at("request.json"), JSON.stringify({ deployment: at("service"), journal: at("journal"), target: {}, selection: {} }), { mode: 0o600 });
  await writeFile(at("calls"), "");
  await writeFile(at("service.mjs"), `
    import { appendFileSync, existsSync } from "node:fs";
    import { CommunityError } from ${JSON.stringify(new URL("../packages/community/common.ts", import.meta.url).href)};
    const note = text => appendFileSync(${JSON.stringify(at("calls"))}, text + "\\n");
    export const originProvider = async () => { note("login"); return {}; };
    export const settledService = async () => ({ armed: false });
    export async function runOrigin(journal, selection, provider, action) {
      note(action);
      if (existsSync(${JSON.stringify(at("refuse"))})) throw new CommunityError("service_already_armed");
      if (action === "arm-service") { await new Promise(done => setTimeout(done, 500)); note("opened"); }
      return { phase: action === "plan" ? "disarmed" : "armed", review: "${review}" };
    }`);
  await writeFile(at("hooks.mjs"), `
    import { registerHooks } from "node:module";
    registerHooks({ resolve: (name, context, next) => /\\/enrollment-origin(-provider)?\\.ts$/.test(name)
      ? { url: ${JSON.stringify("file://" + at("service.mjs"))}, shortCircuit: true } : next(name, context) });`);
  const args = (action: string) => ["--import", at("hooks.mjs"), cli, action, at("request.json")];
  const env = { PATH: "/usr/bin:/bin", TMPDIR: dir };
  return { args, env, refuse: () => writeFile(at("refuse"), ""), calls: async () => (await readFile(at("calls"), "utf8")).trim().split("\n") };
}

test("the process that planned opens with its review, after one login", async t => {
  const s = await lab(t), held = conversation(s.args("plan-and-arm"), s.env);
  assert.deepEqual(await held.planned, { phase: "disarmed", review });
  assert.deepEqual(await s.calls(), ["login", "plan"]);
  // Nobody else changes the service between the plan and the opening.
  assert.deepEqual(await conversation(s.args("plan"), s.env).planned, { error: "enrollment_service_lock_unavailable" });
  assert.deepEqual(await held.arm(review), { phase: "armed", review });
  assert.deepEqual(await s.calls(), ["login", "plan", "arm-service", "opened"]);
});

test("a refused plan gives its own reason", async t => {
  const s = await lab(t);
  await s.refuse();
  await assert.rejects(conversation(s.args("plan-and-arm"), s.env).planned, { code: "service_already_armed" });
  assert.deepEqual(await s.calls(), ["login", "plan"]);
});

test("it never opens with another review, and says that asking again is safe", async t => {
  const s = await lab(t), held = conversation(s.args("plan-and-arm"), s.env);
  await held.planned;
  assert.deepEqual(await held.arm("0x" + "b".repeat(64)), { error: "opening_not_confirmed" });
  assert.deepEqual(await s.calls(), ["login", "plan"]);
});

for (const [how, text] of [["dropped", ""], ["cut off", review]] as const)
  test("it ends without opening when the answer is " + how, async t => {
    const s = await lab(t), child = spawn(process.execPath, s.args("plan-and-arm"), { env: s.env, stdio: ["pipe", "pipe", "inherit"] });
    await new Promise(done => child.stdout.once("data", done));
    // A program that dies closes the pipe in the same way.
    child.stdin.end(text);
    assert.equal(await new Promise(done => child.once("exit", done)), 2);
    assert.deepEqual(await s.calls(), ["login", "plan"]);
  });

test("Ctrl-C ends the waiting process, but not one that is opening", async t => {
  for (const opening of [false, true]) {
    const s = await lab(t), child = spawn(process.execPath, s.args("plan-and-arm"), { env: s.env, stdio: ["pipe", "pipe", "inherit"] });
    await new Promise(done => child.stdout.once("data", done));
    const ended = new Promise(done => child.once("exit", (code, signal) => done(signal ?? code)));
    if (opening) {
      child.stdin.write(review + "\n");
      while (!(await s.calls()).includes("arm-service")) await new Promise(done => setTimeout(done, 20));
    }
    child.kill("SIGINT");
    assert.equal(await ended, opening ? 0 : "SIGINT");
    assert.equal((await s.calls()).includes("opened"), opening);
  }
});
