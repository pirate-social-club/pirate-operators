import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withBreakJournal } from "../harness/launch-break-journal.ts";

// A lost response, two terminals, a changed input, a partial tail or a
// missing earlier operation must never turn a resume into a second send.
test("only the same run can resume, and an uncertain deployment can only recover", async t => {
  const dir = await mkdtemp(join(tmpdir(), "break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = join(dir, "break.jsonl");
  const calls: string[] = [];
  const run = (pin = "a") => withBreakJournal(dir, pin.repeat(64), async step => {
    await step("disarm", "repeat", async () => { calls.push("disarm"); });
    await step("deploy", "recover", async recovering => {
      calls.push(recovering ? "recover" : "deploy");
      if (!recovering) {
        assert.equal((await stat(journal)).mode & 0o777, 0o600);
        assert.match(await readFile(journal, "utf8"), /deploy/);
        await assert.rejects(withBreakJournal(dir, pin.repeat(64), async () => {}));
        throw Error("lost private reply");
      }
    });
    await step("init", "repeat", async () => { calls.push("init"); });
  });
  await assert.rejects(run(), /lost private reply/);
  await assert.rejects(run("b"));
  await run();
  await run();
  assert.deepEqual(calls, ["disarm", "deploy", "recover", "init"]);
  assert(!(await readFile(journal, "utf8")).includes("private reply"));
  await appendFile(journal, "{");
  await assert.rejects(run());
  assert.equal(calls.length, 4);
});

// The computer may stop while the very first line is written. Nothing has begun
// then. The same file after a step that began is a lost history, and refused.
test("a first line that is empty or cut off counts as not begun, unless a step began", async t => {
  const dir = await mkdtemp(join(tmpdir(), "break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = join(dir, "break.jsonl");
  let sent = 0;
  const run = () => withBreakJournal(dir, "e".repeat(64), async step => { await step("send", "once", async () => { sent++; }); });
  for (const left of ["", '{"name":"break","pha']) {
    await writeFile(journal, left, { mode: 0o600 });
    await withBreakJournal(dir, "e".repeat(64), async () => {});
    assert.equal((await readFile(journal, "utf8")).split("\n").length, 2);
  }
  await run();
  await run();
  assert.equal(sent, 1);
  for (const left of ["", '{"name":"break","pha']) {
    await writeFile(journal, left);
    await assert.rejects(run(), /break_torn_journal/);
  }
  assert.equal(sent, 1);
});

test("an interrupted disarm can repeat but a lost signature cannot", async t => {
  const dir = await mkdtemp(join(tmpdir(), "break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let disarms = 0, signatures = 0;
  const run = () => withBreakJournal(dir, "d".repeat(64), async step => {
    await step("disarm", "repeat", async () => {
      if (++disarms === 1) throw Error("lost");
    });
    await step("sign-registration", "once", async () => {
      signatures++;
      throw Error("lost");
    });
  });
  await assert.rejects(run(), /lost/);
  await assert.rejects(run(), /lost/);
  await assert.rejects(run(), /break_uncertain/);
  assert.equal(disarms, 2);
  assert.equal(signatures, 1);
});

// Repaired tools may arrive at any point. Before the package is done, or with a
// changed history, they must not go on. Taking over must not make an uncertain
// single call repeatable, and a power cut may follow the line of the takeover.
test("successor tools go on only after the package, and turn no uncertain call into a second one", async t => {
  const dir = await mkdtemp(join(tmpdir(), "break-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = join(dir, "break.jsonl"), one = "1".repeat(64), two = "2".repeat(64);
  const calls: string[] = [];
  let stop = "package";
  const act = (name: string) => async () => {
    calls.push(name);
    if (stop === name) throw Error("stopped");
  };
  const run = (successor?: string) => withBreakJournal(dir, "c".repeat(64), async step => {
    for (const name of ["registration", "package"]) await step(name, "repeat", act(name));
    await step("send", "once", act("send"));
  }, successor);
  await assert.rejects(run(one), /break_successor_too_early/);
  await assert.rejects(stat(journal), { code: "ENOENT" });
  await assert.rejects(run(), /stopped/);
  const early = await readFile(journal, "utf8");
  await assert.rejects(run(one), /break_successor_too_early/);
  assert.equal(await readFile(journal, "utf8"), early);
  stop = "send";
  await assert.rejects(run(), /stopped/);
  const uncertain = await readFile(journal, "utf8");
  // A changed line before the takeover is found before the takeover is written.
  await writeFile(journal, uncertain.replace('"name":"registration"', '"name":"registratiom"'));
  await assert.rejects(run(one), /break_evidence_changed/);
  await writeFile(journal, uncertain);
  stop = "";
  await assert.rejects(run(one), /break_uncertain/);
  const taken = await readFile(journal, "utf8");
  assert(taken.startsWith(uncertain) && taken.trimEnd().split("\n").length === uncertain.trimEnd().split("\n").length + 1);
  await assert.rejects(run(one), /break_uncertain/);
  await assert.rejects(run(two), /break_successor_changed/);
  await assert.rejects(run(), /break_successor_required/);
  await appendFile(journal, taken.trimEnd().split("\n").at(-1)! + "\n");
  await assert.rejects(run(one), /break_evidence_changed/);
  await writeFile(journal, taken);
  assert.deepEqual(calls, ["registration", "package", "package", "send"]);
});
