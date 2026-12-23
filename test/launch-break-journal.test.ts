import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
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
